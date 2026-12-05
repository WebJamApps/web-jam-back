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
    vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValueOnce(new Error('approval lookup failed'));
    const res = await request(app).post('/outreach/approval/gate1').set(auth()).send({
      batchId: data.runKey, weekend: data.runKey, approver: 'Josh', venueIds: before!.venueIds, expectedRevision: before!.revision,
    });
    expect(res.status).toBe(500);
    expect(res.body.message).toContain('approval lookup failed');
    const after = await stored();
    expect(after!.revision).toBe(before!.revision);
    expect(after!.updated_at).toEqual(before!.updated_at);
  });

  it('Gate 2 answers 500 and leaves the approved copy as it was', async () => {
    const before = await storedCopy();
    const { revision } = (await stored())!;
    vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValueOnce(new Error('approval lookup failed'));
    const res = await request(app).post('/outreach/approval/draft-fingerprints').set(auth()).send({
      batchId: data.runKey, weekend: data.runKey, approver: 'Josh',
      venueApprovalRevision: revision, draftFingerprints: [{ venueId: venueIds[0], fingerprint: 'other-copy' }],
    });
    expect(res.status).toBe(500);
    expect(res.body.message).toContain('approval lookup failed');
    const after = await storedCopy();
    expect(after!.revision).toBe(before!.revision);
    expect(after!.draftFingerprints).toEqual(before!.draftFingerprints);
  });
});
