/* eslint-disable @typescript-eslint/no-explicit-any */
import mongoose from 'mongoose';

const sendMail = vi.fn(() => Promise.resolve({ messageId: 'mid-123' }));
vi.mock('#src/lib/mailer.js', () => ({
  sendMail,
  default: { sendMail },
}));

const {
  default: controller,
  computeDraftFingerprint,
  wrapDarkEmail,
  checkApprovalsChanged,
  getUnsentVenueNames,
  UNKNOWN_VENUE_NAME,
  DISPATCH_VERIFY_CONCURRENCY,
} = await import('#src/model/outreach/outreach-controller.js');
const { default: userModel } = await import('#src/model/user/user-facade.js');
const { default: venueModel } = await import('#src/model/venue/venue-facade.js');
const { default: templateModel } = await import('#src/model/template/template-facade.js');
const { default: venueApprovalModel } = await import('#src/model/outreach/outreach-venue-approval-facade.js');
const { default: draftApprovalModel } = await import('#src/model/outreach/outreach-draft-approval-facade.js');
const { default: outreachDispatchModel } = await import('#src/model/outreach/outreach-dispatch-facade.js');
const { default: gigModel } = await import('#src/model/gig/gig-facade.js');

const c = controller as any;
const oid = () => new mongoose.Types.ObjectId().toString();

describe('Outreach Batch Dispatch — Preflight, Stored State & Time-Limited Sends (web-jam-back#1120)', () => {
  let status = 0;
  let payload: any;

  const resStub: any = {
    status: (s: number) => {
      status = s;
      return {
        json: (obj: any) => { payload = obj; return obj; },
      };
    },
  };

  const VALID_WEEKEND = { start: '2026-10-16', end: '2026-10-18' };
  const WEEKEND_STR = '2026-10-16-to-2026-10-18';

  const validVenue = (over = {}) => ({
    _id: oid(),
    name: 'The Spot on Kirk',
    email: 'booking@spotonkirk.com',
    contactName: 'Pat',
    venueType: 'Originals',
    status: 'active',
    outreachEligible: true,
    ...over,
  });

  const FOOTER_HTML = '\n<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin-top:16px;">'
    + '<tr><td style="text-align:center;">'
    + '<img src="cid:footerphoto" width="320" alt="Josh and Maria performing" '
    + 'style="width:320px;max-width:100%;height:auto;border-radius:8px;display:block;margin:0 auto;"></td></tr></table>';

  const validTemplate = (over = {}) => ({
    type: 'Originals',
    subject: 'Inquiry: [Venue Name]',
    bodyHtml: '<p>Hi [Contact Name], booking for [Target Dates].</p>',
    footerPhotoRef: 'footer-josh-maria',
    ...over,
  });

  const asApprover = () => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges: ['outreach:approve'] }));
  };

  const asAgent = (privileges = ['outreach:create', 'outreach:edit']) => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges, isAgent: true }));
  };

  const asNonOutreach = () => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges: ['venue:view'] }));
  };

  beforeEach(() => {
    status = 0;
    payload = undefined;
    vi.restoreAllMocks();
    sendMail.mockClear();
    sendMail.mockResolvedValue({ messageId: 'mid-123' });
    c.nowFn = () => Date.now();
    (gigModel as any).find = vi.fn(() => Promise.resolve([]));
    (gigModel as any).findOne = vi.fn(() => Promise.resolve(null));
    (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
    (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
    (venueApprovalModel as any).findLatestOne = vi.fn((q: any) => (venueApprovalModel as any).findOne(q));
    (draftApprovalModel as any).findLatestOne = vi.fn((q: any) => (draftApprovalModel as any).findOne(q));
    (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(null));
    (outreachDispatchModel as any).create = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
    (outreachDispatchModel as any).findOneAndUpdate = vi.fn(() => Promise.resolve({}));
    (templateModel as any).find = vi.fn(() => Promise.resolve([validTemplate()]));
    (templateModel as any).findOne = vi.fn(() => Promise.resolve(validTemplate()));
    (venueModel as any).findByIdAndUpdate = vi.fn(() => Promise.resolve({}));
    c.model.create = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
    c.model.findOne = vi.fn(() => Promise.resolve(null));
    c.model.find = vi.fn(() => Promise.resolve([]));
  });

  describe('Helper Functions: checkApprovalsChanged and getUnsentVenueNames', () => {
    it('checkApprovalsChanged returns true when approval IDs differ', () => {
      const vId = oid();
      const dId = oid();
      const dispatch = { venueApprovalId: vId, draftApprovalId: dId, venueIds: ['v1'] };
      const venueApproval = { _id: oid(), venueIds: ['v1'] };
      const draftApproval = { _id: dId };
      expect(checkApprovalsChanged(dispatch, venueApproval, draftApproval, ['v1'])).toBe(true);
    });

    it('checkApprovalsChanged returns true when updated_at timestamps differ', () => {
      const vId = oid();
      const dId = oid();
      const t1 = new Date('2026-10-01T12:00:00Z');
      const t2 = new Date('2026-10-01T12:05:00Z');
      const dispatch = {
        venueApprovalId: vId,
        draftApprovalId: dId,
        venueApprovalUpdatedAt: t1,
        draftApprovalUpdatedAt: t1,
        venueIds: ['v1'],
      };
      const venueApproval = { _id: vId, updated_at: t2, venueIds: ['v1'] };
      const draftApproval = { _id: dId, updated_at: t1 };
      expect(checkApprovalsChanged(dispatch, venueApproval, draftApproval, ['v1'])).toBe(true);
    });

    it('checkApprovalsChanged returns true when venueIds array differs', () => {
      const vId = oid();
      const dId = oid();
      const t1 = new Date('2026-10-01T12:00:00Z');
      const dispatch = {
        venueApprovalId: vId,
        draftApprovalId: dId,
        venueApprovalUpdatedAt: t1,
        draftApprovalUpdatedAt: t1,
        venueIds: ['v1', 'v2'],
      };
      const venueApproval = { _id: vId, updated_at: t1, venueIds: ['v1', 'v3'] };
      const draftApproval = { _id: dId, updated_at: t1 };
      expect(checkApprovalsChanged(dispatch, venueApproval, draftApproval, ['v1', 'v2'])).toBe(true);
    });

    it('checkApprovalsChanged returns false when approvals match dispatch records exactly', () => {
      const vId = oid();
      const dId = oid();
      const t1 = new Date('2026-10-01T12:00:00Z');
      const dispatch = {
        venueApprovalId: vId,
        draftApprovalId: dId,
        venueApprovalUpdatedAt: t1,
        draftApprovalUpdatedAt: t1,
        venueIds: ['v1', 'v2'],
      };
      const venueApproval = { _id: vId, updated_at: t1, venueIds: ['v1', 'v2'] };
      const draftApproval = { _id: dId, updated_at: t1 };
      expect(checkApprovalsChanged(dispatch, venueApproval, draftApproval, ['v1', 'v2'])).toBe(false);
    });

    it('checkApprovalsChanged returns false when the stored set is the unpitched part of the approval, in another order', () => {
      const vId = oid();
      const dId = oid();
      const t1 = new Date('2026-10-01T12:00:00Z');
      const dispatch = {
        venueApprovalId: vId,
        draftApprovalId: dId,
        venueApprovalUpdatedAt: t1,
        draftApprovalUpdatedAt: t1,
      };
      // v1 was already pitched at preflight, so the batch held only v3 and v2.
      const venueApproval = { _id: vId, updated_at: t1, venueIds: ['v1', 'v2', 'v3'] };
      const draftApproval = { _id: dId, updated_at: t1 };
      expect(checkApprovalsChanged(dispatch, venueApproval, draftApproval, ['v3', 'v2'])).toBe(false);
    });

    it('getUnsentVenueNames looks up names and falls back to UNKNOWN_VENUE_NAME on DB failure', async () => {
      const id1 = oid();
      const id2 = oid();
      (venueModel as any).find = vi.fn(() => Promise.resolve([
        { _id: id1, name: 'The Mill' },
      ]));
      const names = await getUnsentVenueNames([id1, id2]);
      expect(names).toEqual(['The Mill', UNKNOWN_VENUE_NAME]);

      (venueModel as any).find = vi.fn(() => Promise.reject(new Error('DB disconnect')));
      const fallbackNames = await getUnsentVenueNames([id1, id2]);
      expect(fallbackNames).toEqual([id1, id2]);
    });
  });

  describe('POST /outreach/batch/preflight (web-jam-back#1120, D-74, D-75)', () => {
    it('rejects unauthenticated requests (401)', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), body: { venueIds: [oid()] } };
      await c.preflightBatch(req, resStub);
      expect(status).toBe(401);
    });

    it('rejects unauthorized users without outreach capabilities (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid(), body: { venueIds: [oid()] } };
      await c.preflightBatch(req, resStub);
      expect(status).toBe(403);
    });

    it('rejects empty or missing venueIds (400)', async () => {
      asApprover();
      const req: any = { user: oid(), body: { venueIds: [], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND } };
      await c.preflightBatch(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('venueIds (non-empty array) is required');
    });

    it('rejects invalid ObjectId strings in venueIds (400)', async () => {
      asApprover();
      const req: any = { user: oid(), body: { venueIds: ['not-an-oid'], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND } };
      await c.preflightBatch(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('invalid venueId');
    });

    it('rejects missing targetDates (400)', async () => {
      asApprover();
      const req: any = { user: oid(), body: { venueIds: [oid()], targetWeekend: VALID_WEEKEND } };
      await c.preflightBatch(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('targetDates is required');
    });

    it('rejects missing or malformed targetWeekend (400)', async () => {
      asApprover();
      const req: any = { user: oid(), body: { venueIds: [oid()], targetDates: 'Oct 16-18', targetWeekend: { start: 'bad' } } };
      await c.preflightBatch(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('targetWeekend {start, end} is required');
    });

    describe('Condition 1: Full batch vetted and matching Gate 1 + Gate 2', () => {
      it('stores dispatch record under dispatchId, returns 200 { dispatchId, venueCount }, and sends NO emails', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue 1' });
        const v2 = validVenue({ _id: v2Id, name: 'Venue 2' });

        (venueModel as any).findById = vi.fn((id: string) => {
          if (id === v1Id) return Promise.resolve(v1);
          if (id === v2Id) return Promise.resolve(v2);
          return Promise.resolve(null);
        });

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue 1',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue 2',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        const gate1Id = oid();
        const gate2Id = oid();
        const updatedAt = new Date('2026-10-01T12:00:00Z');
        const gate1Doc = { _id: gate1Id, batchId: 'batch-1', weekend: WEEKEND_STR, venueIds: [v1Id, v2Id], updated_at: updatedAt };
        const gate2Doc = {
          _id: gate2Id,
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          draftFingerprints: [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ],
          updated_at: updatedAt,
        };

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate1Doc));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate2Doc));

        let storedDispatchDoc: any = null;
        (outreachDispatchModel as any).create = vi.fn((doc: any) => {
          storedDispatchDoc = { _id: oid(), ...doc };
          return Promise.resolve(storedDispatchDoc);
        });

        const req: any = {
          user: oid(),
          body: {
            batchId: 'batch-1',
            venueIds: [v1Id, v2Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
            templateType: 'Originals',
          },
        };

        await c.preflightBatch(req, resStub);

        expect(status).toBe(200);
        expect(payload.dispatchId).toBeDefined();
        expect(typeof payload.dispatchId).toBe('string');
        expect(payload.venueCount).toBe(2);
        expect(sendMail).not.toHaveBeenCalled();

        expect(storedDispatchDoc).not.toBeNull();
        expect(storedDispatchDoc.dispatchId).toBe(payload.dispatchId);
        expect(storedDispatchDoc.batchId).toBe('batch-1');
        expect(storedDispatchDoc.venueIds).toEqual([v1Id, v2Id]);
        expect(storedDispatchDoc.venueCount).toBe(2);
        expect(storedDispatchDoc.attemptedVenueIds).toEqual([]);
        expect(storedDispatchDoc.venueApprovalId).toBe(gate1Id);
        expect(storedDispatchDoc.draftApprovalId).toBe(gate2Id);
        expect(storedDispatchDoc.status).toBe('pending');
        expect(storedDispatchDoc.createdBy).toBe(req.user);
      });
    });

    describe('Condition 2: Condition does not hold (refused with 403, nothing stored, nothing sent)', () => {
      it('refuses (403) when Gate 1 approval is missing', async () => {
        asApprover();
        const v1Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ draftFingerprints: [] }));

        const req: any = {
          user: oid(),
          body: { batchId: 'batch-1', venueIds: [v1Id], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
        };

        const createMock = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
        (outreachDispatchModel as any).create = createMock;
        await c.preflightBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 1 venue-set approval is missing');
        expect(createMock).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses (403) when Gate 2 draft approval is missing', async () => {
        asApprover();
        const v1Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ venueIds: [v1Id] }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));

        const req: any = {
          user: oid(),
          body: { batchId: 'batch-1', venueIds: [v1Id], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
        };

        const createMock = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
        (outreachDispatchModel as any).create = createMock;
        await c.preflightBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprint approval is missing');
        expect(createMock).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses (403) when batch venue set does not match Gate 1 approval', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ venueIds: [v1Id] }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ draftFingerprints: [] }));

        const req: any = {
          user: oid(),
          body: { batchId: 'batch-1', venueIds: [v1Id, v2Id], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
        };

        const createMock = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
        (outreachDispatchModel as any).create = createMock;
        await c.preflightBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 1 venue-set approval does not match batch venueIds');
        expect(createMock).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses (403) when draft copy fingerprint diverges', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue 1' });
        (venueModel as any).findById = vi.fn(() => Promise.resolve(v1));

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ venueIds: [v1Id] }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'different-hash' }],
        }));

        const req: any = {
          user: oid(),
          body: { batchId: 'batch-1', venueIds: [v1Id], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
        };

        const createMock = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
        (outreachDispatchModel as any).create = createMock;
        await c.preflightBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprint mismatch');
        expect(createMock).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
      });
    });

    describe('Condition 3: Indeterminate check (fails closed, 500)', () => {
      it('refuses (500) when database error occurs during approval read', async () => {
        asApprover();
        const v1Id = oid();
        vi.mocked(venueApprovalModel.findOne).mockRejectedValueOnce(new Error('PRIVATE-X'));

        const req: any = {
          user: oid(),
          body: { batchId: 'batch-1', venueIds: [v1Id], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
        };

        const createMock = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
        (outreachDispatchModel as any).create = createMock;
        await c.preflightBatch(req, resStub);

        expect(status).toBe(500);
        expect(payload).toEqual({ message: 'The batch approvals could not be checked.' });
        expect(createMock).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses (500) when storing dispatch doc throws database error', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue 1' });
        (venueModel as any).findById = vi.fn(() => Promise.resolve(v1));

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue 1',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ _id: oid(), venueIds: [v1Id] }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: oid(),
          draftFingerprints: [{ venueId: v1Id, fingerprint: fp1 }],
        }));

        vi.mocked(outreachDispatchModel.create).mockRejectedValueOnce(new Error('PRIVATE-X'));

        const req: any = {
          user: oid(),
          body: { batchId: 'batch-1', venueIds: [v1Id], targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
        };

        await c.preflightBatch(req, resStub);

        expect(status).toBe(500);
        expect(payload).toEqual({ message: 'The dispatch record could not be saved.' });
        expect(sendMail).not.toHaveBeenCalled();
      });
    });
  });

  describe('POST /outreach/batch with dispatchId (web-jam-back#1120, D-74, D-75, D-76)', () => {
    it('rejects unauthenticated requests (401)', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
      await c.sendBatch(req, resStub);
      expect(status).toBe(401);
    });

    it('rejects unauthorized users without outreach capabilities (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
      await c.sendBatch(req, resStub);
      expect(status).toBe(403);
    });

    it('allows agent accounts with outreach capabilities to pass the door gate', async () => {
      asAgent(['outreach:create', 'outreach:edit']);
      const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
      await c.sendBatch(req, resStub);
      // Passes authz, fails on unknown dispatchId (404)
      expect(status).toBe(404);
      expect(payload.message).toContain("unknown dispatchId 'disp-1'");
    });

    it('rejects empty or non-string dispatchId (400)', async () => {
      asApprover();
      const req1: any = { user: oid(), body: { dispatchId: '' } };
      await c.sendBatch(req1, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('dispatchId must be a non-empty string');

      const req2: any = { user: oid(), body: { dispatchId: '   ' } };
      await c.sendBatch(req2, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('dispatchId must be a non-empty string');
    });

    it('returns 404 when dispatchId is not found', async () => {
      asApprover();
      (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), body: { dispatchId: 'unknown-uuid' } };
      await c.sendBatch(req, resStub);
      expect(status).toBe(404);
      expect(payload.message).toContain("unknown dispatchId 'unknown-uuid'");
      expect(sendMail).not.toHaveBeenCalled();
    });

    it('returns 500 when reading dispatch record fails with database error', async () => {
      asApprover();
      vi.mocked(outreachDispatchModel.findOne).mockRejectedValueOnce(new Error('PRIVATE-X'));
      const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
      await c.sendBatch(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'The dispatch record could not be read.' });
      expect(sendMail).not.toHaveBeenCalled();
    });

    describe('Condition 2: Approvals changed or missing since preflight', () => {
      it('refuses (403), aborts dispatch, and reports unsent venues when Gate 1 approval was modified', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Alpha' });
        const v2 = validVenue({ _id: v2Id, name: 'Venue Beta' });
        (venueModel as any).find = vi.fn(() => Promise.resolve([v1, v2]));

        const g1Id = oid();
        const g2Id = oid();
        const tPre = new Date('2026-10-01T12:00:00Z');
        const tPost = new Date('2026-10-01T12:10:00Z');

        const dispatchDoc = {
          dispatchId: 'disp-1',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          venueIds: [v1Id, v2Id],
          attemptedVenueIds: [],
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tPre,
          draftApprovalUpdatedAt: tPre,
          status: 'pending',
        };
        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        const updateSpy = vi.fn(() => Promise.resolve({}));
        (outreachDispatchModel as any).findOneAndUpdate = updateSpy;

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id,
          venueIds: [v1Id, v2Id],
          updated_at: tPost, // modified!
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id,
          draftFingerprints: [],
          updated_at: tPre,
        }));

        const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('approval records changed since preflight check');
        expect(payload.unsentVenues).toEqual(['Venue Alpha', 'Venue Beta']);
        expect(updateSpy).toHaveBeenCalledWith({ dispatchId: 'disp-1' }, { $set: { status: 'aborted', abortReason: 'approval records changed since preflight check' } });
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses (403), aborts dispatch, and reports unsent venues when Gate 1 approval is deleted', async () => {
        asApprover();
        const v1Id = oid();
        (venueModel as any).find = vi.fn(() => Promise.resolve([validVenue({ _id: v1Id, name: 'Venue Alpha' })]));

        const dispatchDoc = {
          dispatchId: 'disp-1',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          venueIds: [v1Id],
          attemptedVenueIds: [],
          venueApprovalId: oid(),
          draftApprovalId: oid(),
          status: 'pending',
        };
        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        (outreachDispatchModel as any).findOneAndUpdate = vi.fn(() => Promise.resolve({}));

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null)); // deleted!
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ _id: oid(), draftFingerprints: [] }));

        const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('approval records missing since preflight check');
        expect(payload.unsentVenues).toEqual(['Venue Alpha']);
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses (403), aborts dispatch, and reports unsent venues when re-rendered copy diverges from fingerprint', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Alpha' });
        (venueModel as any).findById = vi.fn(() => Promise.resolve(v1));
        (venueModel as any).find = vi.fn(() => Promise.resolve([v1]));

        const g1Id = oid();
        const g2Id = oid();
        const tDate = new Date('2026-10-01T12:00:00Z');

        const dispatchDoc = {
          dispatchId: 'disp-1',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          venueIds: [v1Id],
          attemptedVenueIds: [],
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tDate,
          draftApprovalUpdatedAt: tDate,
          status: 'pending',
        };
        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        const updateSpy = vi.fn(() => Promise.resolve({}));
        (outreachDispatchModel as any).findOneAndUpdate = updateSpy;

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id, venueIds: [v1Id], updated_at: tDate,
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id, draftFingerprints: [{ venueId: v1Id, fingerprint: 'diverged-fp' }], updated_at: tDate,
        }));

        const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprint mismatch for venue');
        expect(payload.unsentVenues).toEqual(['Venue Alpha']);
        expect(updateSpy).toHaveBeenCalledWith({ dispatchId: 'disp-1' }, { $set: { status: 'aborted' } });
        expect(sendMail).not.toHaveBeenCalled();
      });
    });

    describe('Condition 1: Time-limited sends, progress tracking, and remaining count', () => {
      it('sends all venues and completes dispatch when within time limit', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue One' });
        const v2 = validVenue({ _id: v2Id, name: 'Venue Two' });

        (venueModel as any).findById = vi.fn((id: string) => {
          if (id === v1Id) return Promise.resolve(v1);
          if (id === v2Id) return Promise.resolve(v2);
          return Promise.resolve(null);
        });

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue One',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Two',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        const g1Id = oid();
        const g2Id = oid();
        const tDate = new Date('2026-10-01T12:00:00Z');

        const dispatchDoc = {
          dispatchId: 'disp-1',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          targetDates: 'Oct 16-18',
          templateType: 'Originals',
          venueIds: [v1Id, v2Id],
          attemptedVenueIds: [],
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tDate,
          draftApprovalUpdatedAt: tDate,
          status: 'pending',
        };
        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        const updateSpy = vi.fn(() => Promise.resolve({}));
        (outreachDispatchModel as any).findOneAndUpdate = updateSpy;

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id, venueIds: [v1Id, v2Id], updated_at: tDate,
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id,
          draftFingerprints: [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ],
          updated_at: tDate,
        }));

        const req: any = { user: oid(), body: { dispatchId: 'disp-1' } };
        await c.sendBatch(req, resStub);

        expect(status).toBe(200);
        expect(payload.sent).toBe(2);
        expect(payload.skipped).toEqual([]);
        expect(payload.records).toHaveLength(2);
        expect(payload.remaining).toBe(0);
        expect(sendMail).toHaveBeenCalledTimes(2);

        expect(updateSpy).toHaveBeenCalledWith(
          { dispatchId: 'disp-1' },
          { $addToSet: { attemptedVenueIds: v1Id }, $set: { status: 'in_progress' } },
        );
        expect(updateSpy).toHaveBeenCalledWith(
          { dispatchId: 'disp-1' },
          { $addToSet: { attemptedVenueIds: v2Id }, $set: { status: 'in_progress' } },
        );
        expect(updateSpy).toHaveBeenCalledWith(
          { dispatchId: 'disp-1' },
          { $set: { status: 'completed' } },
        );
      });

      it('enforces 12-second time limit stop and enables resumption on subsequent call', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue One' });
        const v2 = validVenue({ _id: v2Id, name: 'Venue Two' });

        (venueModel as any).findById = vi.fn((id: string) => {
          if (id === v1Id) return Promise.resolve(v1);
          if (id === v2Id) return Promise.resolve(v2);
          return Promise.resolve(null);
        });

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue One',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Two',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        const g1Id = oid();
        const g2Id = oid();
        const tDate = new Date('2026-10-01T12:00:00Z');

        // Setup clock control:
        // call 1 starts at t=1000.
        // venue 1 sends.
        // before venue 2 is checked, clock advances to t=13001 (12001 ms elapsed >= 12000).
        let currentClock = 1000;
        c.nowFn = () => currentClock;

        const dispatchDoc: any = {
          dispatchId: 'disp-timed',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          targetDates: 'Oct 16-18',
          templateType: 'Originals',
          venueIds: [v1Id, v2Id],
          attemptedVenueIds: [],
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tDate,
          draftApprovalUpdatedAt: tDate,
          status: 'pending',
        };

        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        (outreachDispatchModel as any).findOneAndUpdate = vi.fn((_q: any, update: any) => {
          if (update.$addToSet?.attemptedVenueIds) {
            dispatchDoc.attemptedVenueIds.push(update.$addToSet.attemptedVenueIds);
          }
          if (update.$set?.status) {
            dispatchDoc.status = update.$set.status;
          }
          return Promise.resolve(dispatchDoc);
        });

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id, venueIds: [v1Id, v2Id], updated_at: tDate,
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id,
          draftFingerprints: [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ],
          updated_at: tDate,
        }));

        sendMail.mockImplementationOnce(() => {
          currentClock += 12_001; // simulate send taking 12 seconds
          return Promise.resolve({ messageId: 'mid-1' });
        });

        // First call: should send venue 1, stop before venue 2, report remaining: 1
        const req1: any = { user: oid(), body: { dispatchId: 'disp-timed' } };
        await c.sendBatch(req1, resStub);

        expect(status).toBe(200);
        expect(payload.sent).toBe(1);
        expect(payload.remaining).toBe(1);
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(dispatchDoc.attemptedVenueIds).toContain(v1Id);
        expect(dispatchDoc.status).toBe('in_progress');

        // Reset clock for call 2
        currentClock = 20_000;
        sendMail.mockImplementationOnce(() => {
          currentClock += 500;
          return Promise.resolve({ messageId: 'mid-2' });
        });

        // Second call with same dispatchId: should pick up venue 2, send it, report remaining: 0
        const req2: any = { user: oid(), body: { dispatchId: 'disp-timed' } };
        await c.sendBatch(req2, resStub);

        expect(status).toBe(200);
        expect(payload.sent).toBe(1);
        expect(payload.remaining).toBe(0);
        expect(sendMail).toHaveBeenCalledTimes(2);
        expect(dispatchDoc.attemptedVenueIds).toContain(v2Id);
        expect(dispatchDoc.status).toBe('completed');
      });

      it('handles skipped venues without retrying them on subsequent calls', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        // v1 is not outreach-eligible -> resolveBatchPitchItem fails at send time -> skipped
        const v1 = validVenue({ _id: v1Id, name: 'Venue Ineligible', outreachEligible: false });
        const v2 = validVenue({ _id: v2Id, name: 'Venue Two' });

        (venueModel as any).findById = vi.fn((id: string) => {
          if (id === v1Id) return Promise.resolve(v1);
          if (id === v2Id) return Promise.resolve(v2);
          return Promise.resolve(null);
        });

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Ineligible',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Two',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        const g1Id = oid();
        const g2Id = oid();
        const tDate = new Date('2026-10-01T12:00:00Z');

        const dispatchDoc: any = {
          dispatchId: 'disp-skip',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          targetDates: 'Oct 16-18',
          templateType: 'Originals',
          venueIds: [v1Id, v2Id],
          attemptedVenueIds: [],
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tDate,
          draftApprovalUpdatedAt: tDate,
          status: 'pending',
        };

        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        (outreachDispatchModel as any).findOneAndUpdate = vi.fn((_q: any, update: any) => {
          if (update.$addToSet?.attemptedVenueIds) {
            dispatchDoc.attemptedVenueIds.push(update.$addToSet.attemptedVenueIds);
          }
          if (update.$set?.status) {
            dispatchDoc.status = update.$set.status;
          }
          return Promise.resolve(dispatchDoc);
        });

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id, venueIds: [v1Id, v2Id], updated_at: tDate,
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id,
          draftFingerprints: [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ],
          updated_at: tDate,
        }));

        const req: any = { user: oid(), body: { dispatchId: 'disp-skip' } };
        await c.sendBatch(req, resStub);

        expect(status).toBe(200);
        expect(payload.sent).toBe(1);
        expect(payload.skipped).toHaveLength(1);
        expect(payload.skipped[0].venueId).toBe(v1Id);
        expect(payload.skipped[0].reason).toContain('not outreach-eligible');
        expect(payload.remaining).toBe(0);
        expect(dispatchDoc.attemptedVenueIds).toContain(v1Id);
        expect(dispatchDoc.attemptedVenueIds).toContain(v2Id);
        expect(dispatchDoc.status).toBe('completed');
      });

      it('parallelizes verifyDispatchRenderings across all unsent venues', async () => {
        const v1Id = oid();
        const v2Id = oid();
        const v3Id = oid();
        const fps = new Map([
          [v1Id, 'fp1'],
          [v2Id, 'fp2'],
          [v3Id, 'fp3'],
        ]);

        let activeConcurrency = 0;
        let peakConcurrency = 0;

        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async (_venueId: string, _fp: string, _batchParams: any) => {
          activeConcurrency += 1;
          peakConcurrency = Math.max(peakConcurrency, activeConcurrency);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeConcurrency -= 1;
          return { ok: true, verified: { venueId: _venueId, email: 'a@b.com' } };
        });

        try {
          const res = await c.verifyDispatchRenderings([v1Id, v2Id, v3Id], fps, {} as any);
          expect(res.ok).toBe(true);
          expect(peakConcurrency).toBe(3);
          expect(c.verifyVenueRenderedCopy).toHaveBeenCalledTimes(3);
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('caps verifyDispatchRenderings concurrency at DISPATCH_VERIFY_CONCURRENCY and verifies every venue', async () => {
        const ids = Array.from({ length: DISPATCH_VERIFY_CONCURRENCY + 5 }, () => oid());
        const fps = new Map(ids.map((id) => [id, `fp-${id}`]));

        let activeConcurrency = 0;
        let peakConcurrency = 0;

        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async (venueId: string) => {
          activeConcurrency += 1;
          peakConcurrency = Math.max(peakConcurrency, activeConcurrency);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeConcurrency -= 1;
          return { ok: true, verified: { venueId, email: 'a@b.com' } };
        });

        try {
          const res = await c.verifyDispatchRenderings(ids, fps, {} as any);
          expect(res.ok).toBe(true);
          expect(peakConcurrency).toBe(DISPATCH_VERIFY_CONCURRENCY);
          expect(c.verifyVenueRenderedCopy).toHaveBeenCalledTimes(ids.length);
          expect(res.verifiedMap.size).toBe(ids.length);
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('does not verify later groups when a venue in the first group fails', async () => {
        const ids = Array.from({ length: DISPATCH_VERIFY_CONCURRENCY + 5 }, () => oid());
        const fps = new Map(ids.map((id) => [id, `fp-${id}`]));

        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async (venueId: string) => {
          if (venueId === ids[2]) return { ok: false, status: 403, message: 'fingerprint mismatch' };
          return { ok: true, verified: { venueId, email: 'a@b.com' } };
        });

        try {
          const res = await c.verifyDispatchRenderings(ids, fps, {} as any);
          expect(res.ok).toBe(false);
          expect(res.status).toBe(403);
          expect(c.verifyVenueRenderedCopy).toHaveBeenCalledTimes(DISPATCH_VERIFY_CONCURRENCY);
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('returns the first failure in unsentIds order when a 500 precedes a 403', async () => {
        const v1Id = oid();
        const v2Id = oid();
        const fps = new Map([[v1Id, 'fp1'], [v2Id, 'fp2']]);
        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async (venueId: string) => (
          venueId === v1Id
            ? { ok: false, status: 500, message: 'transient' }
            : { ok: false, status: 403, message: 'mismatch' }));
        try {
          const res = await c.verifyDispatchRenderings([v1Id, v2Id], fps, {} as any);
          expect(res.ok).toBe(false);
          expect(res.status).toBe(500);
          expect(res.message).toBe('transient');
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('returns the first failure in unsentIds order when a 403 precedes a 500', async () => {
        const v1Id = oid();
        const v2Id = oid();
        const fps = new Map([[v1Id, 'fp1'], [v2Id, 'fp2']]);
        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async (venueId: string) => (
          venueId === v1Id
            ? { ok: false, status: 403, message: 'mismatch' }
            : { ok: false, status: 500, message: 'transient' }));
        try {
          const res = await c.verifyDispatchRenderings([v1Id, v2Id], fps, {} as any);
          expect(res.ok).toBe(false);
          expect(res.status).toBe(403);
          expect(res.message).toBe('mismatch');
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('guarantees forward progress even if elapsed time reached the limit before the send loop', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Slow One' });
        const v2 = validVenue({ _id: v2Id, name: 'Venue Slow Two' });

        (venueModel as any).findById = vi.fn((id: string) => {
          if (id === v1Id) return Promise.resolve(v1);
          if (id === v2Id) return Promise.resolve(v2);
          return Promise.resolve(null);
        });

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Slow One',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Slow Two',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        const g1Id = oid();
        const g2Id = oid();
        const tDate = new Date('2026-10-01T12:00:00Z');

        let currentClock = 1000;
        c.nowFn = () => currentClock;

        const dispatchDoc: any = {
          dispatchId: 'disp-progress-guaranteed',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          targetDates: 'Oct 16-18',
          templateType: 'Originals',
          venueIds: [v1Id, v2Id],
          attemptedVenueIds: [],
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tDate,
          draftApprovalUpdatedAt: tDate,
          status: 'pending',
        };

        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        (outreachDispatchModel as any).findOneAndUpdate = vi.fn((_q: any, update: any) => {
          if (update.$addToSet?.attemptedVenueIds) {
            dispatchDoc.attemptedVenueIds.push(update.$addToSet.attemptedVenueIds);
          }
          if (update.$set?.status) {
            dispatchDoc.status = update.$set.status;
          }
          return Promise.resolve(dispatchDoc);
        });

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id, venueIds: [v1Id, v2Id], updated_at: tDate,
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id,
          draftFingerprints: [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ],
          updated_at: tDate,
        }));

        // Advance clock during the verification pass to exceed 12s BEFORE send loop starts
        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async (venueId: string, expectedFp: string, params: any) => {
          currentClock += 13_000; // already past the 12000ms limit!
          return origVerify.call(c, venueId, expectedFp, params);
        });

        try {
          const req: any = { user: oid(), body: { dispatchId: 'disp-progress-guaranteed' } };
          await c.sendBatch(req, resStub);

          expect(status).toBe(200);
          expect(payload.sent).toBe(1);
          expect(payload.remaining).toBe(1);
          expect(sendMail).toHaveBeenCalledTimes(1);
          expect(dispatchDoc.attemptedVenueIds).toContain(v1Id);
          expect(dispatchDoc.attemptedVenueIds).not.toContain(v2Id);
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('stops after skipping the first venue when the time limit passed before the send loop', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Slow One', outreachEligible: false });
        const v2 = validVenue({ _id: v2Id, name: 'Venue Slow Two' });

        (venueModel as any).findById = vi.fn((id: string) => {
          if (id === v1Id) return Promise.resolve(v1);
          if (id === v2Id) return Promise.resolve(v2);
          return Promise.resolve(null);
        });

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Slow One',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Slow Two',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        const g1Id = oid();
        const g2Id = oid();
        const tDate = new Date('2026-10-01T12:00:00Z');

        let currentClock = 1000;
        c.nowFn = () => currentClock;

        const dispatchDoc: any = {
          dispatchId: 'disp-progress-skipped',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          targetDates: 'Oct 16-18',
          templateType: 'Originals',
          venueIds: [v1Id, v2Id],
          attemptedVenueIds: [],
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tDate,
          draftApprovalUpdatedAt: tDate,
          status: 'pending',
        };

        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        (outreachDispatchModel as any).findOneAndUpdate = vi.fn((_q: any, update: any) => {
          if (update.$addToSet?.attemptedVenueIds) {
            dispatchDoc.attemptedVenueIds.push(update.$addToSet.attemptedVenueIds);
          }
          if (update.$set?.status) {
            dispatchDoc.status = update.$set.status;
          }
          return Promise.resolve(dispatchDoc);
        });

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id, venueIds: [v1Id, v2Id], updated_at: tDate,
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id,
          draftFingerprints: [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ],
          updated_at: tDate,
        }));

        // Advance clock during the verification pass to exceed 12s BEFORE send loop starts
        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async (venueId: string, expectedFp: string, params: any) => {
          currentClock += 13_000; // already past the 12000ms limit!
          return origVerify.call(c, venueId, expectedFp, params);
        });

        try {
          const req: any = { user: oid(), body: { dispatchId: 'disp-progress-skipped' } };
          await c.sendBatch(req, resStub);

          expect(status).toBe(200);
          expect(payload.sent).toBe(0);
          expect(payload.skipped).toHaveLength(1);
          expect(payload.skipped[0].venueId).toBe(v1Id);
          expect(payload.skipped[0].reason).toContain('not outreach-eligible');
          expect(payload.remaining).toBe(1);
          expect(sendMail).not.toHaveBeenCalled();
          expect(dispatchDoc.attemptedVenueIds).toContain(v1Id);
          expect(dispatchDoc.attemptedVenueIds).not.toContain(v2Id);
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('returns error when Gate 2 fingerprint is missing or verification throws', async () => {
        const v1Id = oid();
        const fps = new Map(); // v1Id missing

        const res1 = await c.verifyDispatchRenderings([v1Id], fps, {} as any);
        expect(res1.ok).toBe(false);
        expect(res1.status).toBe(403);
        expect(res1.message).toContain(`Gate 2 draft fingerprint is missing for venue '${v1Id}'`);

        const origVerify = c.verifyVenueRenderedCopy;
        c.verifyVenueRenderedCopy = vi.fn(async () => {
          throw new Error('PRIVATE-X');
        });
        try {
          const res2 = await c.verifyDispatchRenderings([v1Id], new Map([[v1Id, 'fp1']]), {} as any);
          expect(res2.ok).toBe(false);
          expect(res2.status).toBe(500);
          expect(res2.message).toBe('The approved drafts could not be verified.');
        } finally {
          c.verifyVenueRenderedCopy = origVerify;
        }
      });

      it('returns remaining: 0 and sent: 0 when all venues were already attempted or pitched', async () => {
        asApprover();
        const v1Id = oid();
        const g1Id = oid();
        const g2Id = oid();
        const tDate = new Date('2026-10-01T12:00:00Z');

        const dispatchDoc = {
          dispatchId: 'disp-done',
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          targetWeekend: VALID_WEEKEND,
          targetDates: 'Oct 16-18',
          templateType: 'Originals',
          venueIds: [v1Id],
          attemptedVenueIds: [v1Id], // already attempted
          venueApprovalId: g1Id,
          draftApprovalId: g2Id,
          venueApprovalUpdatedAt: tDate,
          draftApprovalUpdatedAt: tDate,
          status: 'completed',
        };

        (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g1Id, venueIds: [v1Id], updated_at: tDate,
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          _id: g2Id,
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'fp1' }],
          updated_at: tDate,
        }));

        const req: any = { user: oid(), body: { dispatchId: 'disp-done' } };
        await c.sendBatch(req, resStub);

        expect(status).toBe(200);
        expect(payload.sent).toBe(0);
        expect(payload.skipped).toEqual([]);
        expect(payload.records).toEqual([]);
        expect(payload.remaining).toBe(0);
        expect(sendMail).not.toHaveBeenCalled();
      });
    });
  });
  describe('POST /outreach/batch with dispatchId — stop on a mail account or connection failure (web-jam-back#1136)', () => {
    const EAUTH = { code: 'EAUTH', responseCode: 454, message: 'PRIVATE-X' };

    interface DispatchDocStub {
      dispatchId: string;
      batchId: string;
      weekend: string;
      targetWeekend: { start: string; end: string };
      targetDates: string;
      templateType: string;
      venueIds: string[];
      attemptedVenueIds: string[];
      venueApprovalId: string;
      draftApprovalId: string;
      venueApprovalUpdatedAt: Date;
      draftApprovalUpdatedAt: Date;
      status: string;
    }

    // Three approved, unsent venues; the dispatch model records attempts like the real one.
    const setupThree = () => {
      asApprover();
      const ids = [oid(), oid(), oid()];
      const names = ['Venue One', 'Venue Two', 'Venue Three'];
      const venues = ids.map((id, i) => validVenue({ _id: id, name: names[i] }));
      (venueModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn((id: string) => Promise.resolve(venues.find((v) => v._id === id) || null));
      (venueModel as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve(venues));
      const g1Id = oid();
      const g2Id = oid();
      const tDate = new Date('2026-10-01T12:00:00Z');
      const dispatchDoc: DispatchDocStub = {
        dispatchId: 'disp-stop',
        batchId: 'batch-1',
        weekend: WEEKEND_STR,
        targetWeekend: VALID_WEEKEND,
        targetDates: 'Oct 16-18',
        templateType: 'Originals',
        venueIds: ids,
        attemptedVenueIds: [],
        venueApprovalId: g1Id,
        draftApprovalId: g2Id,
        venueApprovalUpdatedAt: tDate,
        draftApprovalUpdatedAt: tDate,
        status: 'pending',
      };
      (outreachDispatchModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
      (outreachDispatchModel as unknown as { findOneAndUpdate: ReturnType<typeof vi.fn> }).findOneAndUpdate = vi.fn((_q: unknown, update: { $addToSet?: { attemptedVenueIds?: string }; $set?: { status?: string } }) => {
        if (update.$addToSet?.attemptedVenueIds) dispatchDoc.attemptedVenueIds.push(update.$addToSet.attemptedVenueIds);
        if (update.$set?.status) dispatchDoc.status = update.$set.status;
        return Promise.resolve(dispatchDoc);
      });
      (venueApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({ _id: g1Id, venueIds: ids, updated_at: tDate }));
      (draftApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({
        _id: g2Id,
        draftFingerprints: names.map((n, i) => ({
          venueId: ids[i],
          fingerprint: computeDraftFingerprint({
            subject: `Inquiry: ${n}`,
            body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
          }),
        })),
        updated_at: tDate,
      }));
      return { ids, dispatchDoc };
    };

    const callBatch = () => c.sendBatch({ user: oid(), body: { dispatchId: 'disp-stop' } }, resStub);

    it('returns 502 "dispatch paused" and marks nothing attempted when the first venue hits a login failure', async () => {
      const { ids, dispatchDoc } = setupThree();
      sendMail.mockRejectedValueOnce(EAUTH as never);
      await callBatch();
      expect(status).toBe(502);
      expect(payload.message.startsWith('dispatch paused:')).toBe(true);
      expect(payload.message).toContain('Venue One');
      expect(payload.message).toContain('3 venue(s) remain');
      expect(JSON.stringify(payload)).not.toContain('PRIVATE-X');
      expect(payload.unsentVenues).toEqual(['Venue One', 'Venue Two', 'Venue Three']);
      expect(sendMail).toHaveBeenCalledTimes(1);
      for (const id of ids) expect(dispatchDoc.attemptedVenueIds).not.toContain(id);
      expect(dispatchDoc.status).not.toBe('aborted');
      expect(dispatchDoc.status).not.toBe('completed');
    });

    it('returns 200 with stopped for a connection failure after progress and leaves the rest unattempted', async () => {
      const { ids, dispatchDoc } = setupThree();
      sendMail.mockResolvedValueOnce({ messageId: 'mid-1' }).mockRejectedValueOnce({ code: 'ECONNECTION', message: 'PRIVATE-X' });
      await callBatch();
      expect(status).toBe(200);
      expect(payload.sent).toBe(1);
      expect(payload.remaining).toBe(2);
      expect(payload.skipped).toEqual([]);
      expect(payload.stopped.venueId).toBe(ids[1]);
      expect(payload.stopped.venueName).toBe('Venue Two');
      expect(payload.stopped.reason).toBe('Mail delivery failed');
      expect(sendMail).toHaveBeenCalledTimes(2);
      expect(dispatchDoc.attemptedVenueIds).toEqual([ids[0]]);
      expect(dispatchDoc.status).toBe('in_progress');
    });

    it('still skips and marks attempted a venue-specific failure (EENVELOPE 550) and sends the rest, with no stopped field', async () => {
      const { ids, dispatchDoc } = setupThree();
      sendMail.mockRejectedValueOnce({ code: 'EENVELOPE', responseCode: 550, message: 'PRIVATE-X' });
      await callBatch();
      expect(status).toBe(200);
      expect(payload.sent).toBe(2);
      expect(payload.skipped).toHaveLength(1);
      expect(payload.skipped[0].venueId).toBe(ids[0]);
      expect(payload.skipped[0].reason).toBe('Mail delivery failed');
      expect(sendMail).toHaveBeenCalledTimes(3);
      expect(payload.remaining).toBe(0);
      expect(payload.stopped).toBeUndefined();
      expect(dispatchDoc.attemptedVenueIds).toEqual(ids);
    });

    it.each([
      ['approvals', 'The batch approvals could not be checked.'],
      ['history', 'Pitch history for this weekend could not be checked.'],
    ])('refuses before sending when the stored dispatch cannot check %s', async (lookup, message) => {
      const { dispatchDoc } = setupThree();
      const failure = new Error('PRIVATE-X');
      if (lookup === 'approvals') vi.mocked(draftApprovalModel.findOne).mockRejectedValueOnce(failure);
      else c.model.find.mockRejectedValueOnce(failure);
      await callBatch();
      expect(status).toBe(500);
      expect(payload).toEqual({ message });
      expect(dispatchDoc.attemptedVenueIds).toEqual([]);
      expect(sendMail).not.toHaveBeenCalled();
    });

    it('refuses all sends when a footer becomes unavailable after preflight', async () => {
      const { dispatchDoc } = setupThree();
      vi.mocked(templateModel.findOne).mockResolvedValueOnce(validTemplate({ footerPhotoRef: '' }));
      await callBatch();
      expect(status).toBe(403);
      expect(payload.message).toContain("missing photo footer for template 'Originals' (stage: cold)");
      expect(dispatchDoc.attemptedVenueIds).toEqual([]);
      expect(sendMail).not.toHaveBeenCalled();
    });

    it('stops after progress when the next approval read rejects, even with a non-Error', async () => {
      const { ids, dispatchDoc } = setupThree();
      sendMail.mockImplementationOnce(async () => {
        vi.mocked(venueApprovalModel.findOne).mockRejectedValueOnce('PRIVATE-X');
        return { messageId: 'mock-mail' };
      });
      await callBatch();
      expect(status).toBe(200);
      expect(payload.stopped).toEqual({ venueId: ids[1], venueName: 'Venue Two', reason: 'The batch approvals could not be checked.' });
      expect(payload).toMatchObject({ sent: 1, skipped: [], remaining: 2 });
      expect(payload.records).toHaveLength(1);
      expect(dispatchDoc.attemptedVenueIds).toEqual([ids[0]]);
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('keeps a failed venue lookup out of the skipped reason after verification', async () => {
      const { ids, dispatchDoc } = setupThree();
      sendMail.mockImplementationOnce(async () => {
        vi.mocked(venueModel.findById).mockRejectedValueOnce(new Error('PRIVATE-X'));
        return { messageId: 'mock-mail' };
      });
      await callBatch();
      expect(status).toBe(200);
      expect(payload.skipped).toEqual([{ venueId: ids[1], venueName: UNKNOWN_VENUE_NAME, reason: 'The venue could not be loaded.' }]);
      expect(payload).toMatchObject({ sent: 2, remaining: 0 });
      expect(dispatchDoc.attemptedVenueIds).toEqual(ids);
      expect(sendMail).toHaveBeenCalledTimes(2);
    });

    it('stops on a failed attempt update and preserves the accepted pitch warning', async () => {
      const { ids } = setupThree();
      c.model.create.mockRejectedValueOnce(new Error('PRIVATE-X'));
      vi.mocked(outreachDispatchModel.findOneAndUpdate).mockRejectedValueOnce(new Error('PRIVATE-X'));
      await callBatch();
      expect(status).toBe(500);
      expect(payload.message).toBe('Dispatch progress could not be saved. Check Sent mail before any resend.');
      expect(payload.skipped[0].venueId).toBe(ids[0]);
      expect(payload.skipped[0].reason).toContain('The mail service accepted this pitch');
      expect(JSON.stringify(payload)).not.toContain('PRIVATE-X');
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('stops if the dispatch record disappears instead of losing track of an attempted send', async () => {
      setupThree();
      vi.mocked(outreachDispatchModel.findOneAndUpdate).mockResolvedValueOnce(null);
      await callBatch();
      expect(status).toBe(500);
      expect(payload.message).toContain('Dispatch progress could not be saved');
      expect(payload.sent).toBe(1);
      expect(payload.records).toHaveLength(1);
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('fails closed: a plain Error from sendMail returns 502 and marks nothing attempted', async () => {
      const { dispatchDoc } = setupThree();
      sendMail.mockRejectedValueOnce(new Error('boom'));
      await callBatch();
      expect(status).toBe(502);
      expect(dispatchDoc.attemptedVenueIds).toEqual([]);
    });

    it('still skips and marks attempted a venue whose email was sent but whose record could not be written, and continues', async () => {
      const { ids, dispatchDoc } = setupThree();
      c.model.create = vi.fn()
        .mockRejectedValueOnce(new Error('PRIVATE-X'))
        .mockImplementation((doc: Record<string, unknown>) => Promise.resolve({ _id: oid(), ...doc }));
      await callBatch();
      expect(status).toBe(200);
      expect(payload.sent).toBe(2);
      expect(payload.skipped).toHaveLength(1);
      expect(payload.skipped[0].venueId).toBe(ids[0]);
      expect(payload.skipped[0].reason).toBe(
        'The mail service accepted this pitch, but its outreach record could not be saved. Check Sent mail before any resend.',
      );
      expect(payload.records).toHaveLength(2);
      expect(payload.remaining).toBe(0);
      await callBatch();
      expect(sendMail).toHaveBeenCalledTimes(3);
      expect(payload.stopped).toBeUndefined();
      expect(dispatchDoc.attemptedVenueIds).toEqual(ids);
    });
  });

  describe('POST /outreach/batch with dispatchId — ended dispatches and record-only parameters', () => {
    const setupTwoVenueDispatch = (over: Record<string, unknown> = {}) => {
      const v1Id = oid();
      const v2Id = oid();
      const v1 = validVenue({ _id: v1Id, name: 'Venue One' });
      const v2 = validVenue({ _id: v2Id, name: 'Venue Two' });
      (venueModel as any).findById = vi.fn((id: string) => {
        if (id === v1Id) return Promise.resolve(v1);
        if (id === v2Id) return Promise.resolve(v2);
        return Promise.resolve(null);
      });
      const fp = (name: string) => computeDraftFingerprint({
        subject: `Inquiry: ${name}`,
        body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
      });
      const g1Id = oid();
      const g2Id = oid();
      const tDate = new Date('2026-10-01T12:00:00Z');
      const dispatchDoc: any = {
        dispatchId: 'disp-x',
        batchId: 'batch-1',
        weekend: WEEKEND_STR,
        targetWeekend: VALID_WEEKEND,
        targetDates: 'Oct 16-18',
        templateType: 'Originals',
        venueIds: [v1Id, v2Id],
        attemptedVenueIds: [],
        venueApprovalId: g1Id,
        draftApprovalId: g2Id,
        venueApprovalUpdatedAt: tDate,
        draftApprovalUpdatedAt: tDate,
        status: 'pending',
        ...over,
      };
      (outreachDispatchModel as any).findOne = vi.fn(() => Promise.resolve(dispatchDoc));
      // An already-pitched venue (v0) sits in the approval but not in the dispatch.
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
        _id: g1Id, venueIds: [oid(), v2Id, v1Id], updated_at: tDate,
      }));
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
        _id: g2Id,
        draftFingerprints: [
          { venueId: v1Id, fingerprint: fp('Venue One') },
          { venueId: v2Id, fingerprint: fp('Venue Two') },
        ],
        updated_at: tDate,
      }));
      return dispatchDoc;
    };

    it('refuses an aborted dispatch (403) and sends nothing, even when the checks would pass now', async () => {
      asApprover();
      setupTwoVenueDispatch({ status: 'aborted' });
      const req: any = { user: oid(), body: { dispatchId: 'disp-x' } };
      await c.sendBatch(req, resStub);
      expect(status).toBe(403);
      expect(payload.message).toContain("dispatch 'disp-x' has ended");
      expect(sendMail).not.toHaveBeenCalled();
    });

    it('returns an empty result for a completed dispatch and sends nothing', async () => {
      asApprover();
      setupTwoVenueDispatch({ status: 'completed' });
      const req: any = { user: oid(), body: { dispatchId: 'disp-x' } };
      await c.sendBatch(req, resStub);
      expect(status).toBe(200);
      expect(payload).toEqual({ sent: 0, skipped: [], records: [], remaining: 0 });
      expect(sendMail).not.toHaveBeenCalled();
    });

    it('sends a batch whose approval also holds an already-pitched venue, listed in another order', async () => {
      asApprover();
      setupTwoVenueDispatch();
      const req: any = { user: oid(), body: { dispatchId: 'disp-x' } };
      await c.sendBatch(req, resStub);
      expect(status).toBe(200);
      expect(payload.sent).toBe(2);
      expect(payload.remaining).toBe(0);
    });

    it('ignores send parameters in the request body and uses only the dispatch record', async () => {
      asApprover();
      setupTwoVenueDispatch();
      const req: any = {
        user: oid(),
        body: { dispatchId: 'disp-x', customIntro: 'INJECTED', targetDates: 'Dec 1-3', templateType: 'Covers' },
      };
      await c.sendBatch(req, resStub);
      expect(status).toBe(200);
      expect(payload.sent).toBe(2);
      const html = (sendMail.mock.calls[0] as any[])[0].html as string;
      expect(html).toContain('Oct 16-18');
      expect(html).not.toContain('INJECTED');
    });
  });
});
