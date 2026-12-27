// The April run (web-jam-back#1299) through the real routes on the Mongo test DB:
// both approval aliases, both preview shapes, preflight and both batch paths,
// with isolated records and a fake mail transport. Kept small because the
// shared test DB may be remote; the April counts run in-memory in
// outreach-april-run.spec.ts.
import mongoose from 'mongoose';

const sendMail = vi.fn((_input: { to: string; subject: string; html: string }) => Promise.resolve({ messageId: 'fake-transport' }));
vi.mock('#src/lib/mailer.js', () => ({ sendMail, default: { sendMail } }));

const { default: app } = await import('#src/index.js');
const { default: authUtils } = await import('#src/auth/authUtils.js');
const { default: userModel } = await import('#src/model/user/user-facade.js');
const { default: venueModel } = await import('#src/model/venue/venue-facade.js');
const { default: gigModel } = await import('#src/model/gig/gig-facade.js');
const { default: templateModel } = await import('#src/model/template/template-facade.js');
const { default: outreachModel } = await import('#src/model/outreach/outreach-facade.js');
const { default: venueApprovalModel } = await import('#src/model/outreach/outreach-venue-approval-facade.js');
const { default: draftApprovalModel } = await import('#src/model/outreach/outreach-draft-approval-facade.js');
const { default: dispatchModel } = await import('#src/model/outreach/outreach-dispatch-facade.js');
const { default: request } = await import('../../helpers/api.js');
const { buildRun, defineAprilRun, templateFor } = await import('./april-run-scenario.js');

const data = buildRun({ silent: 8, returning: 2, upcoming: 2, dropped: 3, first: 3 });
const venueIds = data.venues.map((venue) => venue.id);
const origin = JSON.parse(process.env.AllowUrl || '{}').urls[0];
let userId = '';
const auth = () => ({ origin, Authorization: `Bearer ${authUtils.createJWT({ _id: userId })}` });
const reply = (res: { status: number; body: unknown }) => ({ status: res.status, body: res.body });

beforeAll(async () => {
  const user = await userModel.create({ name: 'April run test', email: `${data.runKey}@example.com`, privileges: ['outreach:approve'] });
  userId = String(user._id);
  await venueModel.Schema.insertMany(data.venueDocs);
  await gigModel.Schema.insertMany(data.gigs);
  await outreachModel.Schema.insertMany(data.records);
  // Written straight to the collection, as a record from before #1299 would be.
  const { legacyApproval } = data;
  await venueApprovalModel.Schema.collection.insertOne({
    ...legacyApproval,
    venueIds: legacyApproval.venueIds.map((id) => new mongoose.Types.ObjectId(id)),
    venueApprovals: legacyApproval.venueApprovals.map((entry) => ({ ...entry, venueId: new mongoose.Types.ObjectId(entry.venueId) })),
  });
}, 60000);

beforeEach(() => {
  sendMail.mockClear();
  // Templates are unique per type and stage across the shared test DB, so the
  // stored copy comes from the fixture; everything else is persisted.
  vi.spyOn(templateModel, 'findOne').mockImplementation((async (query: Record<string, unknown>) => templateFor(query)) as never);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await outreachModel.deleteMany({ venueId: { $in: venueIds } });
  await gigModel.deleteMany({ venueId: { $in: venueIds } });
  await venueModel.deleteMany({ _id: { $in: venueIds } });
  await venueApprovalModel.deleteMany({ batchId: data.runKey });
  await draftApprovalModel.deleteMany({ batchId: data.runKey });
  await dispatchModel.deleteMany({ batchId: data.runKey });
  await userModel.deleteMany({ _id: userId });
}, 60000);

describe('the April eligible list through both approvals on the real routes (web-jam-back#1299)', () => {
  defineAprilRun(data, () => ({
    client: {
      get: async (path, query = {}) => reply(await request(app).get(path).set(auth()).query(query)),
      post: async (path, body) => reply(await request(app).post(path).set(auth()).send(body)),
    },
    setEligible: async (venueId, outreachEligible) => { await venueModel.findByIdAndUpdate(venueId, { outreachEligible }); },
    findDispatch: (dispatchId) => dispatchModel.findOne({ dispatchId }),
    findDraftApproval: (batchId) => draftApprovalModel.findOne({ batchId }),
  }), sendMail, 60000);
});

describe('a failed approval lookup refuses the write on the real routes (web-jam-back#1299)', () => {
  const stored = () => venueApprovalModel.findOne({ batchId: data.runKey });
  const storedCopy = () => draftApprovalModel.findOne({ batchId: data.runKey });

  it('Gate 1 answers 500 and leaves the stored approval as it was', async () => {
    const before = await stored();
    vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValueOnce(new Error('PRIVATE-X'));
    const res = await request(app).post('/outreach/approval/gate1').set(auth()).send({
      batchId: data.runKey, weekend: data.runKey, approver: 'Josh', venueIds: before!.venueIds, expectedRevision: before!.revision,
    });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'The Gate 1 venue approval could not be saved.' });
    const after = await stored();
    expect(after!.revision).toBe(before!.revision);
    expect(after!.updated_at).toEqual(before!.updated_at);
  });

  it('Gate 2 answers 500 and leaves the approved copy as it was', async () => {
    const before = await storedCopy();
    const { revision } = (await stored())!;
    vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValueOnce(new Error('PRIVATE-X'));
    const res = await request(app).post('/outreach/approval/draft-fingerprints').set(auth()).send({
      batchId: data.runKey, weekend: data.runKey, approver: 'Josh',
      venueApprovalRevision: revision, draftFingerprints: [{ venueId: venueIds[0], fingerprint: 'other-copy' }],
    });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'The Gate 1 venue approval could not be read.' });
    const after = await storedCopy();
    expect(after!.revision).toBe(before!.revision);
    expect(after!.draftFingerprints).toEqual(before!.draftFingerprints);
  });
});

describe('concurrent approvals on the real routes converge on one record (web-jam-back#1299)', () => {
  const batchIds: string[] = [];
  const fresh = () => {
    const batchId = `race-${new mongoose.Types.ObjectId().toString()}`;
    batchIds.push(batchId);
    return { batchId, weekend: batchId, approver: 'Josh' };
  };
  const post = (path: string, body: Record<string, unknown>) => request(app).post(path).set(auth()).send(body);

  beforeAll(async () => {
    await venueApprovalModel.Schema.createIndexes();
    await draftApprovalModel.Schema.createIndexes();
  });

  afterAll(async () => {
    await venueApprovalModel.deleteMany({ batchId: { $in: batchIds } });
    await draftApprovalModel.deleteMany({ batchId: { $in: batchIds } });
  });

  it('two identical first Gate 1 writes create one approval and answer with the same revision', async () => {
    const body = { ...fresh(), venueIds: venueIds.slice(0, 2), expectedRevision: null };
    const replies = await Promise.all([post('/outreach/approval/gate1', body), post('/outreach/approval/gate1', body)]);
    expect(replies.map((res) => res.status).sort()).toEqual([200, 201]);
    expect(replies[0].body.revision).toBe(replies[1].body.revision);
    expect(await venueApprovalModel.find({ batchId: body.batchId })).toHaveLength(1);
  });

  it('two different first Gate 1 writes create one approval and refuse the other (409)', async () => {
    const ids = fresh();
    const replies = await Promise.all([
      post('/outreach/approval/gate1', { ...ids, venueIds: venueIds.slice(0, 2), expectedRevision: null }),
      post('/outreach/approval/gate1', { ...ids, venueIds: venueIds.slice(0, 3), expectedRevision: null }),
    ]);
    expect(replies.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await venueApprovalModel.find({ batchId: ids.batchId })).toHaveLength(1);
  });

  it('first Gate 1 writes for one batch, with and without a weekend, create one approval', async () => {
    const { batchId } = fresh();
    const replies = await Promise.all([
      post('/outreach/approval/gate1', { batchId, weekend: `${batchId}-weekend`, approver: 'Josh', venueIds: venueIds.slice(0, 2), expectedRevision: null }),
      post('/outreach/approval/gate1', { batchId, approver: 'Josh', venueIds: venueIds.slice(0, 2), expectedRevision: null }),
    ]);
    expect(replies.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await venueApprovalModel.find({ batchId })).toHaveLength(1);
  });

  it('first Gate 2 writes for one batch, with and without a weekend, create one copy approval', async () => {
    const ids = fresh();
    const gate1 = await post('/outreach/approval/gate1', { ...ids, venueIds: venueIds.slice(0, 1), expectedRevision: null });
    const copy = { venueApprovalRevision: gate1.body.revision, draftFingerprints: [{ venueId: venueIds[0], fingerprint: 'mixed-copy' }] };
    const replies = await Promise.all([
      post('/outreach/approval/gate2', { ...ids, ...copy }),
      post('/outreach/approval/gate2', { batchId: ids.batchId, approver: 'Josh', ...copy }),
    ]);
    expect(replies.every((res) => [200, 201].includes(res.status))).toBe(true);
    expect(await draftApprovalModel.find({ batchId: ids.batchId })).toHaveLength(1);
  });

  it('two identical first Gate 2 writes create one copy approval with one revision', async () => {
    const ids = fresh();
    const gate1 = await post('/outreach/approval/gate1', { ...ids, venueIds: venueIds.slice(0, 1), expectedRevision: null });
    expect(gate1.status).toBe(201);
    const body = {
      ...ids, venueApprovalRevision: gate1.body.revision, draftFingerprints: [{ venueId: venueIds[0], fingerprint: 'race-copy' }],
    };
    const replies = await Promise.all([post('/outreach/approval/gate2', body), post('/outreach/approval/gate2', body)]);
    expect(replies.map((res) => res.status).sort()).toEqual([200, 201]);
    expect(replies[0].body.revision).toBe(replies[1].body.revision);
    expect(await draftApprovalModel.find({ batchId: ids.batchId })).toHaveLength(1);
  });

  it('an approval re-recorded through a weekend match releases its old batch and reserves the new one', async () => {
    const a = fresh();
    const b = `${a.batchId}-b`;
    batchIds.push(b);
    const created = await post('/outreach/approval/gate1', { ...a, venueIds: venueIds.slice(0, 1), expectedRevision: null });
    expect(created.status).toBe(201);
    // Batch b is new, so the lookup resolves the request by its weekend to the record created as a.
    const moved = await post('/outreach/approval/gate1', {
      batchId: b, weekend: a.weekend, approver: 'Josh', venueIds: venueIds.slice(0, 1), expectedRevision: created.body.revision,
    });
    expect(moved.status).toBe(200);
    expect(moved.body._id).toBe(created.body._id);
    const stored = await venueApprovalModel.Schema.findById(created.body._id).lean();
    expect(stored!.createKeys).toEqual([`batch:${b}`, `weekend:${a.weekend}`]);
    // Batch a is free again for a different weekend.
    const reused = await post('/outreach/approval/gate1', {
      batchId: a.batchId, weekend: `${a.weekend}-later`, approver: 'Josh', venueIds: venueIds.slice(0, 1), expectedRevision: null,
    });
    expect(reused.status).toBe(201);
    // A first write for batch b now finds the moved record instead of creating a second one.
    const again = await post('/outreach/approval/gate1', { batchId: b, approver: 'Josh', venueIds: venueIds.slice(0, 2), expectedRevision: null });
    expect(again.status).toBe(409);
    expect(await venueApprovalModel.find({ batchId: b })).toHaveLength(1);
  });

  it('a Gate 1 update naming only the batch keeps its weekend reserved, so another approval cannot move onto it (409)', async () => {
    const a = fresh();
    const b = fresh();
    const created = await post('/outreach/approval/gate1', { ...a, venueIds: venueIds.slice(0, 1), expectedRevision: null });
    expect(created.status).toBe(201);
    const batchOnly = await post('/outreach/approval/gate1', {
      batchId: a.batchId, approver: 'Josh', venueIds: venueIds.slice(0, 2), expectedRevision: created.body.revision,
    });
    expect(batchOnly.status).toBe(200);
    const stored = await venueApprovalModel.Schema.findById(created.body._id).lean();
    expect(stored!.weekend).toBe(a.weekend);
    expect(stored!.createKeys).toEqual([`batch:${a.batchId}`, `weekend:${a.weekend}`]);
    const other = await post('/outreach/approval/gate1', { ...b, venueIds: venueIds.slice(0, 1), expectedRevision: null });
    expect(other.status).toBe(201);
    const moved = await post('/outreach/approval/gate1', {
      batchId: b.batchId, weekend: a.weekend, approver: 'Josh', venueIds: venueIds.slice(0, 1), expectedRevision: other.body.revision,
    });
    expect(moved.status).toBe(409);
    expect(await venueApprovalModel.find({ weekend: a.weekend })).toHaveLength(1);
  });

  it('a Gate 2 update naming only the batch keeps its weekend reserved', async () => {
    const ids = fresh();
    const gate1 = await post('/outreach/approval/gate1', { ...ids, venueIds: venueIds.slice(0, 1), expectedRevision: null });
    const copy = (fingerprint: string) => ({ venueApprovalRevision: gate1.body.revision, draftFingerprints: [{ venueId: venueIds[0], fingerprint }] });
    const first = await post('/outreach/approval/gate2', { ...ids, ...copy('first-copy') });
    expect(first.status).toBe(201);
    const batchOnly = await post('/outreach/approval/gate2', { batchId: ids.batchId, approver: 'Josh', ...copy('batch-only-copy') });
    expect(batchOnly.status).toBe(200);
    const stored = await draftApprovalModel.Schema.findById(first.body._id).lean();
    expect(stored!.weekend).toBe(ids.weekend);
    expect(stored!.createKeys).toEqual([`batch:${ids.batchId}`, `weekend:${ids.weekend}`]);
  });

  it('copy reviewed against a replaced Gate 1 revision never replaces the newer copy (409)', async () => {
    const ids = fresh();
    const first = await post('/outreach/approval/gate1', { ...ids, venueIds: venueIds.slice(0, 1), expectedRevision: null });
    const second = await post('/outreach/approval/gate1', { ...ids, venueIds: venueIds.slice(0, 1), expectedRevision: first.body.revision });
    expect(second.status).toBe(200);
    const newer = await post('/outreach/approval/gate2', {
      ...ids, venueApprovalRevision: second.body.revision, draftFingerprints: [{ venueId: venueIds[0], fingerprint: 'newer-copy' }],
    });
    expect(newer.status).toBe(201);
    const stale = await post('/outreach/approval/gate2', {
      ...ids, venueApprovalRevision: first.body.revision, draftFingerprints: [{ venueId: venueIds[0], fingerprint: 'stale-copy' }],
    });
    expect(stale.status).toBe(409);
    const stored = await draftApprovalModel.findOne({ batchId: ids.batchId });
    expect(stored!.revision).toBe(newer.body.revision);
  });
});
