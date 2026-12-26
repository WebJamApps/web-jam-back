// Edges of the run revision and the run's own venue list (web-jam-back#1299)
// that the April run does not reach.
import type { Request, Response } from 'express';
import mongoose from 'mongoose';

const sendMail = vi.fn(() => Promise.resolve({ messageId: 'fake-transport' }));
vi.mock('#src/lib/mailer.js', () => ({ sendMail, default: { sendMail } }));

const {
  default: controller, checkApprovalsChanged, parseCalendarDate, parseExplicitWeekend, parseTargetWeekend, runRevisionError,
} = await import('#src/model/outreach/outreach-controller.js');
const { default: userModel } = await import('#src/model/user/user-facade.js');
const { default: venueModel } = await import('#src/model/venue/venue-facade.js');
const { default: gigModel } = await import('#src/model/gig/gig-facade.js');
const { default: templateModel } = await import('#src/model/template/template-facade.js');
const { default: outreachModel } = await import('#src/model/outreach/outreach-facade.js');
const {
  default: venueApprovalModel, runVenueIds, venueApprovalRequestHash,
} = await import('#src/model/outreach/outreach-venue-approval-facade.js');
const { default: draftApprovalModel } = await import('#src/model/outreach/outreach-draft-approval-facade.js');
const { default: dispatchModel } = await import('#src/model/outreach/outreach-dispatch-facade.js');
const { computeDraftFingerprint } = await import('#src/model/outreach/outreach-controller.js');

type Handler = (req: Request, res: Response) => Promise<unknown>;
const c = controller as unknown as Record<string, Handler>;
interface Payload { message: string; revision?: string; previousRevision?: string | null; activeVenueIds?: string[]; draftFingerprints?: unknown[]; subject: string; html: string }
type Doc = Record<string, unknown>;
const oid = () => new mongoose.Types.ObjectId().toString();
const weekend = { start: '2027-04-02', end: '2027-04-04' };
const run = { batchId: 'april', targetDates: 'April 2–4, 2027', targetWeekend: weekend };

async function invoke(action: string, body: Record<string, unknown> = {}, query: Record<string, unknown> = {}) {
  let status = 0;
  let payload = {} as Payload;
  const res = {
    status: (code: number) => { status = code; return res; },
    json: (data: unknown) => { payload = data as Payload; return res; },
  } as unknown as Response;
  await c[action].call(controller, { user: oid(), body, query, params: {} } as unknown as Request, res);
  return { status, payload };
}

beforeEach(() => {
  vi.restoreAllMocks();
  sendMail.mockClear();
  vi.spyOn(userModel, 'findById').mockResolvedValue({ privileges: ['outreach:approve'] });
});

describe('Gate 1 input', () => {
  const ids = [oid(), oid()];
  it.each([
    ['activeVenueIds outside venueIds', { activeVenueIds: [oid()] }, 'activeVenueIds must be'],
    ['empty activeVenueIds', { activeVenueIds: [] }, 'activeVenueIds must be'],
    ['renewal outside the run', { activeVenueIds: [ids[0]], reapproveVenueIds: [ids[1]] }, 'reapproveVenueIds must be'],
    ['a blank expectedRevision', { expectedRevision: ' ' }, 'expectedRevision must be'],
    ['a non-string expectedRevision', { expectedRevision: 7 }, 'expectedRevision must be'],
  ])('refuses %s (400) without reading or writing', async (_name, extra, message) => {
    const findOne = vi.spyOn(venueApprovalModel, 'findOne');
    const result = await invoke('recordVenueApproval', { ...run, approver: 'Josh', venueIds: ids, ...extra });
    expect(result.status).toBe(400);
    expect(result.payload.message).toContain(message);
    expect(findOne).not.toHaveBeenCalled();
  });

  it('refuses a revision when no approval exists (409), creating nothing', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue(null);
    vi.spyOn(venueApprovalModel, 'findLatestOne').mockResolvedValue(null);
    const create = vi.spyOn(venueApprovalModel, 'create');
    const result = await invoke('recordVenueApproval', { ...run, approver: 'Josh', venueIds: ids, expectedRevision: 'r1' });
    expect(result.status).toBe(409);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the whole set as the run when activeVenueIds is omitted', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue(null);
    vi.spyOn(venueApprovalModel, 'findLatestOne').mockResolvedValue(null);
    vi.spyOn(venueApprovalModel, 'create').mockImplementation(async (doc) => ({ _id: oid(), ...doc }) as never);
    const result = await invoke('recordVenueApproval', { ...run, approver: 'Josh', venueIds: ids });
    expect(result.status).toBe(201);
    expect(result.payload.activeVenueIds).toEqual(ids);
    expect(result.payload.previousRevision).toBeNull();
  });
});

describe('Gate 1 from a client released before run revisions', () => {
  it('writes conditionally on the revision read here when expectedRevision is omitted', async () => {
    const ids = [oid()];
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: 'v', batchId: 'april', venueIds: ids, revision: 'r1' });
    const update = vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockImplementation(async (_query, doc) => ({ _id: 'v', ...(doc as Doc) }));
    const result = await invoke('recordVenueApproval', { ...run, approver: 'Josh', venueIds: ids });
    expect(result.status).toBe(200);
    expect(update).toHaveBeenCalledWith({ _id: 'v', revision: 'r1' }, expect.objectContaining({ previousRevision: 'r1', revisionRequired: false }));
    expect(result.payload.revision).not.toBe('r1');
  });
});

describe('Gate 1 when two requests both find no approval', () => {
  const ids = [oid()];
  const body = { ...run, approver: 'Josh', venueIds: ids, expectedRevision: null };
  const duplicateKey = Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });

  beforeEach(() => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValueOnce(null);
    vi.spyOn(venueApprovalModel, 'findLatestOne').mockResolvedValue(null);
  });

  it('creates with a key unique to the batch or weekend', async () => {
    const create = vi.spyOn(venueApprovalModel, 'create').mockImplementation(async (doc) => ({ _id: oid(), ...doc }) as never);
    expect((await invoke('recordVenueApproval', body)).status).toBe(201);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      createKeys: ['batch:april', 'weekend:2027-04-02-to-2027-04-04'], revisionRequired: true,
    }));
  });

  it('answers the losing identical request with the winner (200)', async () => {
    vi.spyOn(venueApprovalModel, 'create').mockImplementation(async (doc) => {
      vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ ...(doc as Doc), _id: 'winner' });
      throw duplicateKey;
    });
    const result = await invoke('recordVenueApproval', body);
    expect(result.status).toBe(200);
    expect(result.payload).toEqual(expect.objectContaining({ _id: 'winner' }));
  });

  it('refuses (409) the losing request when the winner was a different approval', async () => {
    vi.spyOn(venueApprovalModel, 'create').mockImplementation(async (doc) => {
      vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ ...(doc as Doc), _id: 'winner', requestHash: 'other' });
      throw duplicateKey;
    });
    const result = await invoke('recordVenueApproval', body);
    expect(result.status).toBe(409);
    expect(result.payload.message).toContain('changed since it was read');
  });

  it('answers 500 for any other create failure', async () => {
    vi.spyOn(venueApprovalModel, 'create').mockRejectedValue(new Error('disk full'));
    expect((await invoke('recordVenueApproval', body)).status).toBe(500);
  });
});

describe('Gate 1 keys follow the record when it is re-recorded', () => {
  const ids = [oid()];
  const stored = { _id: 'v', batchId: 'old-batch', weekend: '2027-04-02-to-2027-04-04', venueIds: ids, revision: 'r1' };
  const body = { ...run, approver: 'Josh', venueIds: ids, expectedRevision: 'r1' };

  it('writes the keys of the batch and weekend it now carries', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue(null);
    vi.spyOn(venueApprovalModel, 'findLatestOne').mockResolvedValue({ ...stored });
    const update = vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockImplementation(async (_query, doc) => ({ _id: 'v', ...(doc as Doc) }));
    expect((await invoke('recordVenueApproval', body)).status).toBe(200);
    expect(update).toHaveBeenCalledWith({ _id: 'v', revision: 'r1' }, expect.objectContaining({
      batchId: 'april', createKeys: ['batch:april', 'weekend:2027-04-02-to-2027-04-04'],
    }));
  });

  it('keeps the stored weekend\'s key when the request names only the batch', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ ...stored, batchId: 'april' });
    const update = vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockImplementation(async (_query, doc) => ({ _id: 'v', ...(doc as Doc) }));
    const { targetWeekend: _omitted, ...batchOnly } = body;
    expect((await invoke('recordVenueApproval', { ...batchOnly, targetDates: undefined })).status).toBe(200);
    expect(update).toHaveBeenCalledWith({ _id: 'v', revision: 'r1' }, expect.objectContaining({
      createKeys: ['batch:april', 'weekend:2027-04-02-to-2027-04-04'],
    }));
    expect(update.mock.calls[0][1]).not.toHaveProperty('weekend');
  });

  it('refuses (409) a move onto a batch or weekend another approval holds', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValueOnce(null).mockResolvedValue({ _id: 'other', batchId: 'april', revision: 'o1' });
    vi.spyOn(venueApprovalModel, 'findLatestOne').mockResolvedValue({ ...stored });
    vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockRejectedValue(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
    const result = await invoke('recordVenueApproval', body);
    expect(result.status).toBe(409);
    expect(result.payload.message).toContain("batch 'april' changed since it was read (current revision 'o1')");
  });

  it('answers 500 for any other update failure', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ ...stored });
    vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockRejectedValue(new Error('disk full'));
    expect((await invoke('recordVenueApproval', body)).status).toBe(500);
  });
});

describe('Gate 1 when another write lands between the read and the write', () => {
  const ids = [oid()];
  const stored = { _id: oid(), batchId: 'april', venueIds: ids, revision: 'r1' };
  const body = { ...run, approver: 'Josh', venueIds: ids, expectedRevision: 'r1' };

  it('refuses (409) when the other write was a different approval', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ ...stored });
    vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockResolvedValue(null);
    vi.spyOn(venueApprovalModel, 'findById').mockResolvedValue({ ...stored, revision: 'r2', previousRevision: 'r1', requestHash: 'other' });
    const result = await invoke('recordVenueApproval', body);
    expect(result.status).toBe(409);
    expect(result.payload.message).toContain("current revision 'r2'");
  });

  it('answers with the stored approval when the other write was this same request', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ ...stored });
    vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockImplementation(async (_query, doc) => {
      // Capture the hash this request carries, then report the race.
      vi.spyOn(venueApprovalModel, 'findById').mockResolvedValue({ ...stored, revision: 'r2', previousRevision: 'r1', requestHash: (doc as Doc).requestHash });
      return null;
    });
    const result = await invoke('recordVenueApproval', body);
    expect(result.status).toBe(200);
    expect(result.payload.revision).toBe('r2');
  });

  it('refuses (409) when the approval was deleted in between', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ ...stored });
    vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockResolvedValue(null);
    vi.spyOn(venueApprovalModel, 'findById').mockResolvedValue(null);
    const result = await invoke('recordVenueApproval', body);
    expect(result.status).toBe(409);
    expect(result.payload.message).toContain('no longer exists');
  });

  it('hashes the request independently of id order', () => {
    const doc = { batchId: 'a', approver: 'Josh', venueIds: ['1', '2'], activeVenueIds: ['2', '1'] };
    expect(venueApprovalRequestHash(doc, ['2', '1'])).toBe(venueApprovalRequestHash({ ...doc, venueIds: ['2', '1'] }, ['1', '2']));
    expect(venueApprovalRequestHash(doc, [])).not.toBe(venueApprovalRequestHash(doc, ['1']));
  });
});

describe('Gate 2 binding to the run', () => {
  const venueId = oid();
  const body = { ...run, approver: 'Josh', draftFingerprints: [{ venueId, fingerprint: 'fp' }] };

  it('refuses (500) when the Gate 1 lookup fails, writing nothing', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValue(new Error('PRIVATE-X'));
    const write = vi.spyOn(draftApprovalModel, 'findOne');
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(500);
    expect(result.payload).toEqual({ message: 'The Gate 1 venue approval could not be read.' });
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses (409) a revision when there is no Gate 1 approval', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue(null);
    vi.spyOn(venueApprovalModel, 'findLatestOne').mockResolvedValue(null);
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(409);
  });

  it('refuses (400) a blank revision', async () => {
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: '' });
    expect(result.status).toBe(400);
  });

  it('refuses (409) copy that says it read no revision once Gate 1 carries one', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: null });
    expect(result.status).toBe(409);
  });

  it('binds copy from a client released before run revisions to the current Gate 1 revision', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue(null);
    const create = vi.spyOn(draftApprovalModel, 'create').mockImplementation(async (doc) => ({ _id: 'd', ...doc }) as never);
    const result = await invoke('recordDraftApproval', body);
    expect(result.status).toBe(201);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      venueApprovalRevision: 'r1', createKeys: ['batch:april', 'weekend:2027-04-02-to-2027-04-04'],
    }));
  });

  it('refuses (400) copy that omits the revision for a run opened by a client that sends revisions', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({
      _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1', revisionRequired: true,
    });
    const write = vi.spyOn(draftApprovalModel, 'findOne');
    const result = await invoke('recordDraftApproval', body);
    expect(result.status).toBe(400);
    expect(result.payload.message).toContain('venueApprovalRevision is required');
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses (409) a repeated approval once Gate 1 has moved on, instead of reporting the old copy current', async () => {
    vi.spyOn(venueApprovalModel, 'findOne')
      .mockResolvedValueOnce({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r1' })
      .mockResolvedValue({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r2' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1', draftFingerprints: [{ venueId, fingerprint: 'fp' }],
    });
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(409);
  });

  it('refuses (409) when Gate 1 changes between the copy write and the check after it', async () => {
    const gate1 = { _id: 'v', batchId: 'april', venueIds: [venueId] };
    vi.spyOn(venueApprovalModel, 'findOne')
      .mockResolvedValueOnce({ ...gate1, revision: 'r1' })
      .mockResolvedValueOnce({ ...gate1, revision: 'r1' })
      .mockResolvedValue({ ...gate1, revision: 'r2' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue(null);
    const create = vi.spyOn(draftApprovalModel, 'create').mockImplementation(async (doc) => ({ _id: 'd', ...doc }) as never);
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(create).toHaveBeenCalled();
    expect(result.status).toBe(409);
    expect(result.payload.message).toContain('changed since these drafts were reviewed');
  });

  it('refuses (409) a stale write when Gate 1 changed after the binding was checked, writing nothing', async () => {
    vi.spyOn(venueApprovalModel, 'findOne')
      .mockResolvedValueOnce({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r1' })
      .mockResolvedValue({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r2' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd2', venueApprovalRevision: 'r2', draftFingerprints: [{ venueId, fingerprint: 'newer' }],
    });
    const update = vi.spyOn(draftApprovalModel, 'findOneAndUpdate');
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(409);
    expect(result.payload.message).toContain('changed since these drafts were reviewed');
    expect(update).not.toHaveBeenCalled();
  });

  it('an identical approval that lost the race converges on the winner\'s copy revision', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r1' });
    const winner = { _id: 'd', batchId: 'april', revision: 'd2', venueApprovalRevision: 'r1', draftFingerprints: [{ venueId, fingerprint: 'fp' }] };
    vi.spyOn(draftApprovalModel, 'findOne')
      .mockResolvedValueOnce({ ...winner, revision: 'd1', draftFingerprints: [{ venueId, fingerprint: 'old' }] })
      .mockResolvedValue(winner);
    const update = vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockResolvedValue(null);
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(200);
    expect(result.payload.revision).toBe('d2');
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ _id: 'd', revision: 'd1' }, expect.anything());
  });

  it('an identical first approval that lost the create race converges on the winner', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r1' });
    const winner = { _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1', draftFingerprints: [{ venueId, fingerprint: 'fp' }] };
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValueOnce(null).mockResolvedValue(winner);
    vi.spyOn(draftApprovalModel, 'create').mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000 }));
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(200);
    expect(result.payload.revision).toBe('d1');
  });

  it('refuses (409) when the copy keeps changing on every attempt', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1', draftFingerprints: [{ venueId, fingerprint: 'old' }],
    });
    const update = vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockResolvedValue(null);
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(409);
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('answers 500 for a create failure other than a lost race', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: 'v', batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue(null);
    vi.spyOn(draftApprovalModel, 'create').mockRejectedValue(new Error('disk full'));
    expect((await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' })).status).toBe(500);
  });

  it('a new copy approval for the same revision replaces the fingerprints with a new revision', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1', draftFingerprints: [{ venueId, fingerprint: 'old' }],
    });
    const update = vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockImplementation(async (_query, doc) => ({ _id: 'd', ...(doc as Doc) }));
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(200);
    expect(update).toHaveBeenCalled();
    expect(result.payload.revision).not.toBe('d1');
    expect(result.payload.draftFingerprints).toEqual([{ venueId, fingerprint: 'fp' }]);
  });

  it('writes the keys of the batch and weekend the copy approval now carries', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'old-batch', revision: 'd1', venueApprovalRevision: 'r0', draftFingerprints: [{ venueId, fingerprint: 'old' }],
    });
    const update = vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockImplementation(async (_query, doc) => ({ _id: 'd', ...(doc as Doc) }));
    expect((await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' })).status).toBe(200);
    expect(update).toHaveBeenCalledWith({ _id: 'd', revision: 'd1' }, expect.objectContaining({
      batchId: 'april', createKeys: ['batch:april', 'weekend:2027-04-02-to-2027-04-04'],
    }));
  });

  it('refuses (409) a move onto a batch or weekend another copy approval holds', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'old-batch', revision: 'd1', venueApprovalRevision: 'r0', draftFingerprints: [{ venueId, fingerprint: 'old' }],
    });
    vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockRejectedValue(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(409);
    expect(result.payload.message).toContain("another Gate 2 copy approval already holds batch 'april'");
  });

  it('answers 500 for an update failure other than a held key', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r0', draftFingerprints: [{ venueId, fingerprint: 'old' }],
    });
    vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockRejectedValue(new Error('disk full'));
    expect((await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' })).status).toBe(500);
  });
});

describe('the run\'s own list decides batch membership', () => {
  it('a stored, never-pitched venue left out of this run neither joins nor refuses the batch', async () => {
    const [inRun, leftOut] = [oid(), oid()];
    const venues = [inRun, leftOut].map((_id) => ({
      _id, name: `Venue ${_id}`, email: 'booking@example.com', venueType: 'Originals', status: 'active', outreachEligible: true,
    }));
    const template = { type: 'Originals', stage: 'cold', subject: 'Hi [Venue Name]', bodyHtml: '<p>[Target Dates]</p>', footerPhotoRef: 'footer-josh-maria' };
    vi.spyOn(venueModel, 'findById').mockImplementation(async (id) => venues.find((venue) => venue._id === id) || null);
    vi.spyOn(gigModel, 'find').mockResolvedValue([]);
    vi.spyOn(templateModel, 'findOne').mockResolvedValue(template);
    vi.spyOn(outreachModel, 'find').mockResolvedValue([]);
    const preview = await invoke('previewByVenue', {}, { venueId: inRun, targetDates: run.targetDates, targetWeekend: '2027-04-02 to 2027-04-04' });
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({
      _id: 'v', batchId: 'april', revision: 'r1', venueIds: [inRun, leftOut], activeVenueIds: [inRun],
      venueApprovals: [{ venueId: inRun, approvedAt: new Date() }, { venueId: leftOut, approvedAt: new Date() }],
    });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1',
      draftFingerprints: [{ venueId: inRun, fingerprint: computeDraftFingerprint({ subject: preview.payload.subject, body: preview.payload.html }) }],
    });
    vi.spyOn(dispatchModel, 'create').mockImplementation(async (doc) => doc as never);
    const body = { ...run, venueApprovalRevision: 'r1' };
    expect((await invoke('preflightBatch', { ...body, venueIds: [inRun, leftOut] })).status).toBe(403);
    const ok = await invoke('preflightBatch', { ...body, venueIds: [inRun] });
    expect(ok.status).toBe(200);
    expect(dispatchModel.create).toHaveBeenCalledWith(expect.objectContaining({ venueApprovalRevision: 'r1', draftApprovalRevision: 'd1' }));
  });

  it('a legacy approval keeps its whole venue set as the run', () => {
    expect(runVenueIds({ venueIds: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(runVenueIds({ venueIds: ['a', 'b'], activeVenueIds: ['b'] })).toEqual(['b']);
    expect(runVenueIds({})).toEqual([]);
  });
});

describe('revision checks on dispatch', () => {
  it('runRevisionError leaves legacy approvals alone and refuses a claimed revision they lack', () => {
    expect(runRevisionError({ batchId: 'a' }, {}, undefined)).toBeNull();
    expect(runRevisionError({ batchId: 'a' }, {}, 'r1')!.status).toBe(409);
    expect(runRevisionError({ batchId: 'a', revision: 'r1' }, { venueApprovalRevision: 'r1' }, 'r1')).toBeNull();
    expect(runRevisionError({ batchId: 'a', revision: 'r1' }, { venueApprovalRevision: 'r0' }, 'r1')!.status).toBe(403);
  });

  it('runRevisionError requires the revision for a run opened by a client that sends revisions', () => {
    const result = runRevisionError({ batchId: 'a', revision: 'r1', revisionRequired: true }, { venueApprovalRevision: 'r1' }, undefined);
    expect(result!.status).toBe(400);
    expect(result!.message).toContain('venueApprovalRevision is required');
  });

  it('runRevisionError checks a client that omits the revision by the copy binding alone', () => {
    expect(runRevisionError({ batchId: 'a', revision: 'r1' }, { venueApprovalRevision: 'r1' }, undefined)).toBeNull();
    expect(runRevisionError({ batchId: 'a', revision: 'r1' }, { venueApprovalRevision: 'r0' }, undefined)!.status).toBe(403);
    expect(runRevisionError({ batchId: 'a', revision: 'r1' }, { venueApprovalRevision: 'r1' }, null)!.status).toBe(409);
  });

  it('checkApprovalsChanged sees a new revision of either approval', () => {
    const venueApproval = { _id: 'v', revision: 'r1', venueIds: ['a'] };
    const draftApproval = { _id: 'd', revision: 'd1' };
    const dispatch = { venueApprovalId: 'v', draftApprovalId: 'd', venueApprovalRevision: 'r1', draftApprovalRevision: 'd1' };
    expect(checkApprovalsChanged(dispatch, venueApproval, draftApproval, ['a'])).toBe(false);
    expect(checkApprovalsChanged(dispatch, { ...venueApproval, revision: 'r2' }, draftApproval, ['a'])).toBe(true);
    expect(checkApprovalsChanged(dispatch, venueApproval, { ...draftApproval, revision: 'd2' }, ['a'])).toBe(true);
    expect(checkApprovalsChanged(dispatch, { ...venueApproval, activeVenueIds: ['b'] }, draftApproval, ['a'])).toBe(true);
  });
});

describe('a venue that drops out of the run before preflight', () => {
  const [a, b] = [oid(), oid()];
  const approvedAt = new Date(Date.now() - 2 * 86400000);
  const template = { type: 'Originals', stage: 'cold', subject: 'Hi [Venue Name]', bodyHtml: '<p>[Target Dates]</p>', footerPhotoRef: 'footer-josh-maria' };
  const pitchedAt = (status: string, sentAt: Date) => [{ venueId: a, status, sentAt, step: 1, targetWeekend: { start: new Date(weekend.start), end: new Date(weekend.end) } }];
  let fingerprintB = '';

  beforeEach(async () => {
    const venues = [a, b].map((_id) => ({
      _id, name: `Venue ${_id}`, email: 'booking@example.com', venueType: 'Originals', status: 'active', outreachEligible: true,
    }));
    vi.spyOn(venueModel, 'findById').mockImplementation(async (id) => venues.find((venue) => venue._id === id) || null);
    vi.spyOn(venueModel, 'find').mockImplementation(async () => venues);
    vi.spyOn(gigModel, 'find').mockResolvedValue([]);
    vi.spyOn(templateModel, 'findOne').mockResolvedValue(template);
    vi.spyOn(outreachModel, 'find').mockResolvedValue([]);
    const preview = await invoke('previewByVenue', {}, { venueId: b, targetDates: run.targetDates, targetWeekend: '2027-04-02 to 2027-04-04' });
    fingerprintB = computeDraftFingerprint({ subject: preview.payload.subject, body: preview.payload.html });
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({
      _id: 'v', batchId: 'april', revision: 'r1', venueIds: [a, b], activeVenueIds: [a, b],
      venueApprovals: [{ venueId: a, approvedAt }, { venueId: b, approvedAt }],
    });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1',
      draftFingerprints: [{ venueId: a, fingerprint: 'a-copy' }, { venueId: b, fingerprint: fingerprintB }],
    });
    vi.spyOn(dispatchModel, 'create').mockImplementation(async (doc) => doc as never);
  });

  it('refuses (409) the remaining venues when one replied to an earlier pitch, on both paths', async () => {
    vi.spyOn(outreachModel, 'find').mockResolvedValue(pitchedAt('replied', new Date(approvedAt.getTime() - 20 * 86400000)));
    for (const action of ['preflightBatch', 'sendBatch']) {
      // eslint-disable-next-line no-await-in-loop
      const result = await invoke(action, { ...run, venueApprovalRevision: 'r1', venueIds: [b] });
      expect(result.status).toBe(409);
      expect(result.payload.message).toContain(`Venue ${a}`);
      expect(result.payload.message).toContain('approve the venues again');
    }
    expect(dispatchModel.create).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('lets a run resume without a venue already pitched under this approval', async () => {
    vi.spyOn(outreachModel, 'find').mockResolvedValue(pitchedAt('sent', new Date(approvedAt.getTime() + 60000)));
    const result = await invoke('preflightBatch', { ...run, venueApprovalRevision: 'r1', venueIds: [b] });
    expect(result.status).toBe(200);
  });

  it('a legacy approval with no run list keeps the earlier behaviour', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({
      _id: 'v', batchId: 'april', venueIds: [a, b], venueApprovals: [{ venueId: a, approvedAt }, { venueId: b, approvedAt }],
    });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({ _id: 'd', batchId: 'april', draftFingerprints: [{ venueId: b, fingerprint: fingerprintB }] });
    vi.spyOn(outreachModel, 'find').mockResolvedValue(pitchedAt('replied', new Date(approvedAt.getTime() - 20 * 86400000)));
    expect((await invoke('preflightBatch', { ...run, venueIds: [b] })).status).toBe(200);
  });
});

describe('a dispatch whose approval changes before a send', () => {
  type Method = (...args: unknown[]) => Promise<unknown>;
  const methods = controller as unknown as Record<string, Method>;
  let approval: Doc;
  let venueIds: string[];

  beforeEach(async () => {
    venueIds = [oid(), oid()];
    const venues = venueIds.map((_id, index) => ({
      _id, name: `Venue ${index}`, email: `booking-${index}@example.com`, venueType: 'Originals', status: 'active', outreachEligible: true,
    }));
    vi.spyOn(venueModel, 'findById').mockImplementation(async (id) => venues.find((venue) => venue._id === id) || null);
    vi.spyOn(venueModel, 'find').mockResolvedValue(venues);
    vi.spyOn(venueModel, 'findByIdAndUpdate').mockResolvedValue({});
    vi.spyOn(gigModel, 'find').mockResolvedValue([]);
    vi.spyOn(templateModel, 'findOne').mockResolvedValue({
      type: 'Originals', stage: 'cold', subject: 'Hi [Venue Name]', bodyHtml: '<p>[Target Dates]</p>', footerPhotoRef: 'footer-josh-maria',
    });
    vi.spyOn(outreachModel, 'find').mockResolvedValue([]);
    vi.spyOn(outreachModel, 'create').mockImplementation(async (doc) => ({ _id: oid(), ...doc }) as never);
    const fingerprints = [];
    for (const venueId of venueIds) {
      // eslint-disable-next-line no-await-in-loop
      const preview = await invoke('previewByVenue', {}, { venueId, targetDates: run.targetDates, targetWeekend: '2027-04-02 to 2027-04-04' });
      fingerprints.push({ venueId, fingerprint: computeDraftFingerprint({ subject: preview.payload.subject, body: preview.payload.html }) });
    }
    approval = {
      _id: 'v', batchId: 'april', revision: 'r1', venueIds, venueApprovals: venueIds.map((venueId) => ({ venueId, approvedAt: new Date() })),
    };
    vi.spyOn(venueApprovalModel, 'findOne').mockImplementation(async () => ({ ...approval }));
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1', draftFingerprints: fingerprints,
    });
    vi.spyOn(dispatchModel, 'findOne').mockResolvedValue({
      dispatchId: 'x', batchId: 'april', targetWeekend: weekend, targetDates: run.targetDates, venueIds, attemptedVenueIds: [],
      venueApprovalId: 'v', draftApprovalId: 'd', venueApprovalRevision: 'r1', draftApprovalRevision: 'd1', status: 'pending',
    });
    vi.spyOn(dispatchModel, 'findOneAndUpdate').mockResolvedValue({});
  });

  it('sends nothing when the approval changes while the first recipient is resolved', async () => {
    const resolve = methods.resolveBatchPitchItem;
    vi.spyOn(methods, 'resolveBatchPitchItem').mockImplementation(async (...args) => {
      const item = await resolve.apply(controller, args);
      approval = { ...approval, revision: 'r2' };
      return item;
    });
    const result = await invoke('sendBatch', { dispatchId: 'x' });
    expect(result.status).toBe(403);
    expect(result.payload.message).toContain('approval records changed');
    expect(result.payload.message).toContain('Sent before the change: 0');
    expect(dispatchModel.findOneAndUpdate).toHaveBeenCalledWith(
      { dispatchId: 'x' }, { $set: { status: 'aborted', abortReason: 'approval records changed since preflight check' } },
    );
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('reports the send that preceded the change in the usual reply, ends the dispatch, and refuses the next call with the reason', async () => {
    sendMail.mockImplementationOnce(async () => {
      approval = { ...approval, revision: 'r2' };
      return { messageId: 'fake-transport' };
    });
    const result = await invoke('sendBatch', { dispatchId: 'x' });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(200);
    expect(result.payload).toEqual(expect.objectContaining({
      sent: 1,
      skipped: [],
      remaining: 1,
      superseded: { reason: 'approval records changed since preflight check', unsentVenues: ['Venue 1'] },
    }));
    expect((result.payload as unknown as { records: unknown[] }).records).toHaveLength(1);
    expect(dispatchModel.findOneAndUpdate).toHaveBeenCalledWith(
      { dispatchId: 'x' }, { $set: { status: 'aborted', abortReason: 'approval records changed since preflight check' } },
    );

    vi.spyOn(dispatchModel, 'findOne').mockResolvedValue({
      dispatchId: 'x', status: 'aborted', abortReason: 'approval records changed since preflight check',
    });
    const next = await invoke('sendBatch', { dispatchId: 'x' });
    expect(next.status).toBe(403);
    expect(next.payload.message).toBe("dispatch refused: dispatch 'x' has ended (aborted) because approval records changed "
      + 'since preflight check; run a new preflight');
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('pauses (502) without sending when the approvals cannot be read before the first send', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValueOnce({ ...approval }).mockRejectedValue(new Error('PRIVATE-X'));
    const result = await invoke('sendBatch', { dispatchId: 'x' });
    expect(result.status).toBe(502);
    expect(result.payload.message).toContain('The batch approvals could not be checked.');
    expect(JSON.stringify(result.payload)).not.toContain('PRIVATE-X');
    expect(dispatchModel.findOneAndUpdate).not.toHaveBeenCalledWith({ dispatchId: 'x' }, { $set: expect.objectContaining({ status: 'aborted' }) });
    expect(sendMail).not.toHaveBeenCalled();
  });
});

describe('impossible calendar dates', () => {
  it('refuses a YYYY-MM-DD date JavaScript would roll into the next month', () => {
    for (const value of ['2027-02-30', '2027-02-29', '2027-04-31', '2027-13-01', '2027-00-10', '2027-02-30T00:00:00Z']) {
      expect(parseCalendarDate(value)).toBeNull();
    }
    expect(parseCalendarDate('2028-02-29')!.toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(parseCalendarDate(new Date('2027-04-02'))).not.toBeNull();
    expect(parseTargetWeekend('2027-02-30 to 2027-03-04')).toBeNull();
    expect(parseTargetWeekend({ start: '2027-02-30', end: '2027-03-04' })).toBeNull();
    expect(parseTargetWeekend('2027-04-02 to 2027-04-04')).not.toBeNull();
  });

  it('accepts only YYYY-MM-DD calendar days in an explicit weekend', () => {
    expect(parseExplicitWeekend('2027-04-02 to 2027-04-04')).not.toBeNull();
    expect(parseExplicitWeekend({ start: '2027-04-02', end: '2027-04-04T23:59:59.000Z' })).not.toBeNull();
    for (const raw of [
      'February 30, 2027 to March 4, 2027', 'April 2, 2027 to April 4, 2027', '2027-04-02 - 2027-04-04', '2027-04-02',
      { start: 'February 30, 2027', end: '2027-03-04' }, ['2027-04-02', '2027-04-04'], undefined,
    ]) expect(parseExplicitWeekend(raw)).toBeNull();
  });

  it('refuses (400) an impossible explicit preview weekend in both shapes', async () => {
    for (const targetWeekend of [
      '2027-02-30 to 2027-03-04', { start: '2027-02-30', end: '2027-03-04' },
      'February 30, 2027 to March 4, 2027', { start: 'February 30, 2027', end: 'March 4, 2027' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await invoke('previewByVenue', {}, { venueId: oid(), targetDates: 'April 2–4, 2027', targetWeekend })).status).toBe(400);
    }
  });
});

describe('preview weekend', () => {
  it('reads an explicit weekend given as an object, and refuses a repeated or partial one', async () => {
    const venueId = oid();
    vi.spyOn(venueModel, 'findById').mockResolvedValue({
      _id: venueId, name: 'Venue', email: 'booking@example.com', venueType: 'Originals', status: 'active',
    });
    vi.spyOn(gigModel, 'find').mockResolvedValue([]);
    vi.spyOn(templateModel, 'findOne').mockResolvedValue({
      type: 'Originals', stage: 'cold', subject: 'Hi', bodyHtml: '<p>[Target Dates]</p>', footerPhotoRef: 'footer-josh-maria',
    });
    const find = vi.spyOn(outreachModel, 'find').mockResolvedValue([]);
    const ok = await invoke('previewByVenue', {}, { venueId, targetDates: 'April 2–4, 2027', targetWeekend: weekend });
    expect(ok.status).toBe(200);
    expect(ok.payload.html).toContain('April 2–4, 2027');
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ 'targetWeekend.start': expect.objectContaining({ $lte: new Date(weekend.end) }) }));
    for (const targetWeekend of [['2027-04-02 to 2027-04-04', '2027-04-02 to 2027-04-04'], { start: '2027-04-02' }, '']) {
      expect((await invoke('previewByVenue', {}, { venueId, targetWeekend })).status).toBe(400);
    }
  });
});
