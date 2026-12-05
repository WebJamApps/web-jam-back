// Edges of the run revision and the run's own venue list (web-jam-back#1299)
// that the April run does not reach.
import type { Request, Response } from 'express';
import mongoose from 'mongoose';

const sendMail = vi.fn(() => Promise.resolve({ messageId: 'fake-transport' }));
vi.mock('#src/lib/mailer.js', () => ({ sendMail, default: { sendMail } }));

const { default: controller, checkApprovalsChanged, runRevisionError } = await import('#src/model/outreach/outreach-controller.js');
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
    vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValue(new Error('connection reset'));
    const write = vi.spyOn(draftApprovalModel, 'findOne');
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(500);
    expect(result.payload.message).toContain('connection reset');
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

  it('refuses (409) copy without a revision once Gate 1 carries one', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    const result = await invoke('recordDraftApproval', body);
    expect(result.status).toBe(409);
  });

  it('a new copy approval for the same revision replaces the fingerprints with a new revision', async () => {
    vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: oid(), batchId: 'april', venueIds: [venueId], revision: 'r1' });
    vi.spyOn(draftApprovalModel, 'findOne').mockResolvedValue({
      _id: 'd', batchId: 'april', revision: 'd1', venueApprovalRevision: 'r1', draftFingerprints: [{ venueId, fingerprint: 'old' }],
    });
    const update = vi.spyOn(draftApprovalModel, 'findByIdAndUpdate').mockImplementation(async (_id, doc) => ({ _id: 'd', ...(doc as Doc) }));
    const result = await invoke('recordDraftApproval', { ...body, venueApprovalRevision: 'r1' });
    expect(result.status).toBe(200);
    expect(update).toHaveBeenCalled();
    expect(result.payload.revision).not.toBe('d1');
    expect(result.payload.draftFingerprints).toEqual([{ venueId, fingerprint: 'fp' }]);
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
