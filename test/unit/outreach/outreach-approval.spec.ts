/* eslint-disable @typescript-eslint/no-explicit-any */
import mongoose from 'mongoose';
import type { Request } from 'express';

const sendMail = vi.fn(() => Promise.resolve({ messageId: 'mid-123' }));
vi.mock('#src/lib/mailer.js', () => ({
  sendMail,
  default: { sendMail },
}));

const {
  default: controller,
  computeDraftFingerprint,
  validateVenueIds,
  resolveBatchIdentification,
  normalizeDraftFingerprints,
  isExactVenueSetMatch,
  dueApprovedVenueIds,
  extractApprovedFingerprints,
  dueApprovedFingerprints,
  wrapDarkEmail,
} = await import('#src/model/outreach/outreach-controller.js');
const { default: userModel } = await import('#src/model/user/user-facade.js');
const { default: venueModel } = await import('#src/model/venue/venue-facade.js');
const { default: templateModel } = await import('#src/model/template/template-facade.js');
const { default: venueApprovalModel } = await import('#src/model/outreach/outreach-venue-approval-facade.js');
const { default: draftApprovalModel } = await import('#src/model/outreach/outreach-draft-approval-facade.js');
const { default: gigModel } = await import('#src/model/gig/gig-facade.js');

const c = controller as any;
const oid = () => new mongoose.Types.ObjectId().toString();

describe('Outreach Batch Approvals — Gate 1 & Gate 2 (web-jam-back#1078)', () => {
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

  beforeEach(() => {
    status = 0;
    payload = undefined;
    vi.restoreAllMocks();
    (gigModel as any).find = vi.fn(() => Promise.resolve([]));
    (gigModel as any).findOne = vi.fn(() => Promise.resolve(null));
    // findLatestOne is the deterministic (sorted) weekend-fallback lookup. It
    // is stubbed HERE, in the test, rather than production branching on the
    // presence of a vitest `.mock` property (web-jam-back#1082 review) — that
    // branch meant no test ever ran the real sorted query. The default
    // delegates to whatever findOne the individual test installs; the tests
    // that care about ordering override it, and the sort itself is asserted
    // against the real Schema.findOne(...).sort(...) chain below.
    (venueApprovalModel as any).findLatestOne = vi.fn((q: any) => (venueApprovalModel as any).findOne(q));
    (draftApprovalModel as any).findLatestOne = vi.fn((q: any) => (draftApprovalModel as any).findOne(q));
  });

  const asAgent = (privileges = ['outreach:create', 'outreach:edit']) => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges }));
  };

  const asApprover = () => asAgent(['outreach:approve']);

  const asNonOutreach = () => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges: ['venue:view'] }));
  };

  describe('Gate 1: recordVenueApproval (POST /outreach/approval/venue-set)', () => {
    it('rejects unauthenticated requests (401)', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), body: { batchId: 'b1', venueIds: [oid()] } };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(401);
      expect(payload.message).toContain('user not found');
    });

    it('rejects unauthorized users without send capabilities (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid(), body: { batchId: 'b1', venueIds: [oid()] } };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(403);
    });

    it('rejects empty or missing venueIds (400)', async () => {
      asAgent();
      const req1: any = { user: oid(), body: { batchId: 'b1' } };
      await c.recordVenueApproval(req1, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('venueIds (non-empty array) is required');

      const req2: any = { user: oid(), body: { batchId: 'b1', venueIds: [] } };
      await c.recordVenueApproval(req2, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('venueIds (non-empty array) is required');
    });

    it('rejects invalid ObjectId strings in venueIds (400)', async () => {
      asAgent();
      const req: any = { user: oid(), body: { batchId: 'b1', venueIds: ['not-an-oid'] } };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('invalid venueId');
    });

    it('rejects when no batch identification is provided (400)', async () => {
      asAgent();
      const req: any = { user: oid(), body: { venueIds: [oid()] } };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('batchId, weekend, or targetWeekend is required');
    });

    it('creates a new Gate 1 venue approval record (201)', async () => {
      asApprover();
      const vId1 = oid();
      const vId2 = oid();
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (venueApprovalModel as any).create = vi.fn((doc) => Promise.resolve({ _id: oid(), ...doc }));

      const req: any = {
        user: oid(),
        body: {
          batchId: 'batch-oct-16',
          weekend: '2026-10-16-to-2026-10-18',
          venueIds: [vId1, vId2],
          approver: 'Josh',
          notes: 'Approved all candidates',
        },
      };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(201);
      expect(payload.batchId).toBe('batch-oct-16');
      expect(payload.venueIds).toEqual([vId1, vId2]);
      expect(payload.approver).toBe('Josh');
      expect(payload.notes).toBe('Approved all candidates');
      expect(venueApprovalModel.create).toHaveBeenCalled();
    });

    it('updates an existing Gate 1 record on re-approval (200)', async () => {
      asApprover();
      const existingId = oid();
      const vId = oid();
      vi.spyOn(venueApprovalModel, 'findOne').mockResolvedValue({ _id: existingId, batchId: 'batch-oct-16', venueIds: [vId] });
      vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockImplementation(async (query, update) => ({
        _id: (query as { _id: string })._id, ...(update as Record<string, unknown>),
      }));

      const req: any = {
        user: oid(),
        body: {
          batchId: 'batch-oct-16',
          venueIds: [vId],
          approver: 'Josh',
        },
      };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(200);
      expect(payload._id).toBe(existingId);
      expect(payload.venueIds).toEqual([vId]);
      // A legacy record has no revision: the write is conditional on it still having none.
      expect(venueApprovalModel.findOneAndUpdate).toHaveBeenCalledWith({ _id: existingId, revision: null }, expect.any(Object));
      expect(payload.revision).toEqual(expect.any(String));
      expect(payload.previousRevision).toBeNull();
    });

    it('derives batchId from targetWeekend when batchId is not explicitly given', async () => {
      asApprover();
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (venueApprovalModel as any).create = vi.fn((doc) => Promise.resolve({ _id: oid(), ...doc }));

      const req: any = {
        user: oid(),
        body: {
          targetWeekend: { start: '2026-10-16', end: '2026-10-18' },
          venueIds: [oid()],
          approver: 'Josh',
        },
      };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(201);
      expect(payload.batchId).toBe('2026-10-16-to-2026-10-18');
      expect(payload.weekend).toBe('2026-10-16-to-2026-10-18');
    });

    it('returns 500 when database error occurs during record', async () => {
      asApprover();
      vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValue(new Error('PRIVATE-X'));
      const req: any = { user: oid(), body: { batchId: 'b1', venueIds: [oid()], approver: 'Josh' } };
      await c.recordVenueApproval(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'The Gate 1 venue approval could not be saved.' });
    });
  });

  describe('Gate 1: getVenueApproval (GET /outreach/approval/venue-set/:batchId)', () => {
    it('rejects unauthorized users without any outreach caps (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid(), params: { batchId: 'b1' } };
      await c.getVenueApproval(req, resStub);
      expect(status).toBe(403);
    });

    it('rejects missing or empty batchId (400)', async () => {
      asAgent();
      const req: any = { user: oid(), params: { batchId: '   ' } };
      await c.getVenueApproval(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('batchId parameter is required');
    });

    it('returns 404 when venue approval record does not exist', async () => {
      asAgent();
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), params: { batchId: 'missing-batch' } };
      await c.getVenueApproval(req, resStub);
      expect(status).toBe(404);
      expect(payload.message).toContain("Gate 1 venue-set approval for batch 'missing-batch' not found");
    });

    it('returns 200 with the approval document when found', async () => {
      asAgent();
      const mockDoc = { batchId: 'batch-1', venueIds: [oid()], approver: 'Josh' };
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(mockDoc));
      const req: any = { user: oid(), params: { batchId: 'batch-1' } };
      await c.getVenueApproval(req, resStub);
      expect(status).toBe(200);
      expect(payload.batchId).toBe('batch-1');
      expect(payload.approver).toBe('Josh');
    });

    it('returns 500 when database error occurs during find', async () => {
      asAgent();
      vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValue(new Error('PRIVATE-X'));
      const req: any = { user: oid(), params: { batchId: 'batch-1' } };
      await c.getVenueApproval(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'The Gate 1 venue approval could not be read.' });
    });
  });

  describe('Gate 2: recordDraftApproval (POST /outreach/approval/draft-fingerprints)', () => {
    // No Gate 1 record: the copy approval is recorded unbound, as before #1299.
    beforeEach(() => {
      (venueApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve(null));
    });

    it('rejects unauthenticated requests (401)', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), body: { batchId: 'b1', draftFingerprints: [{ venueId: oid(), fingerprint: 'fp' }] } };
      await c.recordDraftApproval(req, resStub);
      expect(status).toBe(401);
    });

    it('rejects unauthorized users without send capabilities (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid(), body: { batchId: 'b1', draftFingerprints: [{ venueId: oid(), fingerprint: 'fp' }] } };
      await c.recordDraftApproval(req, resStub);
      expect(status).toBe(403);
    });

    it('rejects missing or empty draftFingerprints (400)', async () => {
      asAgent();
      const req1: any = { user: oid(), body: { batchId: 'b1' } };
      await c.recordDraftApproval(req1, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('draftFingerprints (non-empty array or map) is required');

      const req2: any = { user: oid(), body: { batchId: 'b1', draftFingerprints: [] } };
      await c.recordDraftApproval(req2, resStub);
      expect(status).toBe(400);
    });

    it('rejects invalid items in draftFingerprints (400)', async () => {
      asAgent();
      const reqNonObj: any = { user: oid(), body: { batchId: 'b1', draftFingerprints: ['bad-item'] } };
      await c.recordDraftApproval(reqNonObj, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('each item in draftFingerprints must be an object');

      const reqBadVid: any = { user: oid(), body: { batchId: 'b1', draftFingerprints: [{ venueId: 'invalid-id', fingerprint: 'f1' }] } };
      await c.recordDraftApproval(reqBadVid, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('invalid venueId in draftFingerprints');

      const reqEmptyFp: any = { user: oid(), body: { batchId: 'b1', draftFingerprints: [{ venueId: oid(), fingerprint: '  ' }] } };
      await c.recordDraftApproval(reqEmptyFp, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('fingerprint is required');
    });

    it('creates a new Gate 2 draft approval record from array (201)', async () => {
      asApprover();
      const vId = oid();
      const fp = computeDraftFingerprint('Hello booking contact, would love to play on Oct 16');
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (draftApprovalModel as any).create = vi.fn((doc) => Promise.resolve({ _id: oid(), ...doc }));

      const req: any = {
        user: oid(),
        body: {
          batchId: 'batch-oct-16',
          weekend: '2026-10-16-to-2026-10-18',
          draftFingerprints: [{ venueId: vId, fingerprint: fp, subject: 'Josh & Maria Music Performance Inquiry' }],
          approver: 'Josh',
        },
      };
      await c.recordDraftApproval(req, resStub);
      expect(status).toBe(201);
      expect(payload.batchId).toBe('batch-oct-16');
      expect(payload.draftFingerprints).toHaveLength(1);
      expect(payload.draftFingerprints[0].venueId).toBe(vId);
      expect(payload.draftFingerprints[0].fingerprint).toBe(fp);
      expect(draftApprovalModel.create).toHaveBeenCalled();
    });

    it('creates a Gate 2 draft approval record from dictionary/map input (201)', async () => {
      asApprover();
      const vId = oid();
      const fp = computeDraftFingerprint('Map test body');
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (draftApprovalModel as any).create = vi.fn((doc) => Promise.resolve({ _id: oid(), ...doc }));

      const req: any = {
        user: oid(),
        body: {
          batchId: 'batch-map-1',
          fingerprints: { [vId]: fp },
          approver: 'Josh',
        },
      };
      await c.recordDraftApproval(req, resStub);
      expect(status).toBe(201);
      expect(payload.draftFingerprints[0].venueId).toBe(vId);
      expect(payload.draftFingerprints[0].fingerprint).toBe(fp);
    });

    it('updates an existing Gate 2 record on re-approval (200)', async () => {
      asApprover();
      const existingId = oid();
      const vId = oid();
      const fp = computeDraftFingerprint('Updated copy');
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ _id: existingId, batchId: 'batch-oct-16' }));
      vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockImplementation(async (conditions, update) => ({
        _id: (conditions as { _id: string })._id, ...(update as Record<string, unknown>),
      }));

      const req: any = {
        user: oid(),
        body: {
          batchId: 'batch-oct-16',
          draftFingerprints: [{ venueId: vId, fingerprint: fp }],
          approver: 'Josh',
        },
      };
      await c.recordDraftApproval(req, resStub);
      expect(status).toBe(200);
      expect(payload._id).toBe(existingId);
      expect(payload.draftFingerprints[0].fingerprint).toBe(fp);
    });

    it('returns 500 when database error occurs during draft record', async () => {
      asApprover();
      vi.spyOn(draftApprovalModel, 'findOne').mockRejectedValue(new Error('PRIVATE-X'));
      const req: any = {
        user: oid(),
        body: { batchId: 'b1', draftFingerprints: [{ venueId: oid(), fingerprint: 'f1' }], approver: 'Josh' },
      };
      await c.recordDraftApproval(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'The Gate 2 draft approval could not be saved.' });
    });
  });

  describe('Gate 2: getDraftApproval (GET /outreach/approval/draft-fingerprints/:batchId)', () => {
    it('returns 404 when draft approval does not exist', async () => {
      asAgent();
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), params: { batchId: 'missing-batch' } };
      await c.getDraftApproval(req, resStub);
      expect(status).toBe(404);
      expect(payload.message).toContain("Gate 2 draft fingerprint approval for batch 'missing-batch' not found");
    });

    it('returns 200 with the draft approval document when found', async () => {
      asAgent();
      const mockDoc = { batchId: 'batch-1', draftFingerprints: [{ venueId: oid(), fingerprint: 'fp1' }], approver: 'Josh' };
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(mockDoc));
      const req: any = { user: oid(), params: { batchId: 'batch-1' } };
      await c.getDraftApproval(req, resStub);
      expect(status).toBe(200);
      expect(payload.batchId).toBe('batch-1');
      expect(payload.draftFingerprints).toHaveLength(1);
    });

    it('returns 500 on database error during draft read', async () => {
      asAgent();
      vi.spyOn(draftApprovalModel, 'findOne').mockRejectedValue(new Error('PRIVATE-X'));
      const req: any = { user: oid(), params: { batchId: 'batch-1' } };
      await c.getDraftApproval(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'The Gate 2 draft approval could not be read.' });
    });
  });

  describe('Combined read-back: getBatchApproval (GET /outreach/approval/:batchId)', () => {
    it('returns 404 when neither approval exists', async () => {
      asAgent();
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));

      const req: any = { user: oid(), params: { batchId: 'batch-none' } };
      await c.getBatchApproval(req, resStub);
      expect(status).toBe(404);
      expect(payload.message).toContain("No approval records found for batch 'batch-none'");
    });

    it('returns partial status with complete: false when only Gate 1 exists', async () => {
      asAgent();
      const gate1Doc = { batchId: 'b1', venueIds: [oid()], approver: 'Josh' };
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate1Doc));
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));

      const req: any = { user: oid(), params: { batchId: 'b1' } };
      await c.getBatchApproval(req, resStub);
      expect(status).toBe(200);
      expect(payload.batchId).toBe('b1');
      expect(payload.gate1).toEqual(gate1Doc);
      expect(payload.gate2).toBeNull();
      expect(payload.complete).toBe(false);
    });

    it('returns partial status with complete: false when only Gate 2 exists', async () => {
      asAgent();
      const gate2Doc = { batchId: 'b1', draftFingerprints: [{ venueId: oid(), fingerprint: 'fp' }], approver: 'Josh' };
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate2Doc));

      const req: any = { user: oid(), params: { batchId: 'b1' } };
      await c.getBatchApproval(req, resStub);
      expect(status).toBe(200);
      expect(payload.gate1).toBeNull();
      expect(payload.gate2).toEqual(gate2Doc);
      expect(payload.complete).toBe(false);
    });

    it('returns complete: true when both Gate 1 and Gate 2 approvals exist', async () => {
      asAgent();
      const gate1Doc = { batchId: 'b1', venueIds: [oid()], approver: 'Josh' };
      const gate2Doc = { batchId: 'b1', draftFingerprints: [{ venueId: oid(), fingerprint: 'fp' }], approver: 'Josh' };
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate1Doc));
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate2Doc));

      const req: any = { user: oid(), params: { batchId: 'b1' } };
      await c.getBatchApproval(req, resStub);
      expect(status).toBe(200);
      expect(payload.gate1).toEqual(gate1Doc);
      expect(payload.gate2).toEqual(gate2Doc);
      expect(payload.complete).toBe(true);
    });

    it('returns 500 when database error occurs during combined read', async () => {
      asAgent();
      vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValue(new Error('PRIVATE-X'));
      const req: any = { user: oid(), params: { batchId: 'b1' } };
      await c.getBatchApproval(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'The batch approvals could not be checked.' });
    });
  });

  describe('Model Helpers & Utilities', () => {
    it('computeDraftFingerprint returns SHA-256 hex string for string content', () => {
      const hash1 = computeDraftFingerprint('Hello World');
      const hash2 = computeDraftFingerprint('Hello World');
      const hash3 = computeDraftFingerprint('Different Content');
      expect(hash1).toHaveLength(64);
      expect(hash1).toBe(hash2);
      expect(hash1).not.toBe(hash3);
    });

    it('computeDraftFingerprint returns SHA-256 hex string for { subject, body } object', () => {
      const hash = computeDraftFingerprint({ subject: 'Inquiry', body: 'Performance copy' });
      expect(hash).toHaveLength(64);
      const expected = computeDraftFingerprint('Inquiry\n\nPerformance copy');
      expect(hash).toBe(expected);
    });

    it('validateVenueIds validates arrays properly', () => {
      expect(validateVenueIds(null)).toEqual({ error: 'venueIds (non-empty array) is required' });
      expect(validateVenueIds([])).toEqual({ error: 'venueIds (non-empty array) is required' });
      expect(validateVenueIds(['invalid'])).toEqual({ error: "invalid venueId in venueIds: 'invalid'" });
      const valid = [oid(), oid()];
      expect(validateVenueIds(valid)).toEqual({ venueIds: valid });
    });

    it('resolveBatchIdentification derives from weekend, batchId, or targetWeekend', () => {
      expect(resolveBatchIdentification({})).toEqual({
        error: 'batchId, weekend, or targetWeekend is required to identify the batch',
      });
      expect(resolveBatchIdentification({ batchId: 'b-123' })).toEqual({
        batchId: 'b-123',
        weekend: undefined,
        tw: null,
      });
      expect(resolveBatchIdentification({ weekend: '2026-10-16-to-2026-10-18' })).toEqual({
        batchId: '2026-10-16-to-2026-10-18',
        weekend: '2026-10-16-to-2026-10-18',
        tw: null,
      });
    });

    it('normalizeDraftFingerprints handles array and dictionary inputs', () => {
      const vId = oid();
      expect(normalizeDraftFingerprints({})).toEqual({
        error: 'draftFingerprints (non-empty array or map) is required',
      });
      const arr = [{ venueId: vId, fingerprint: 'fp123', subject: 'Subj' }];
      expect(normalizeDraftFingerprints({ draftFingerprints: arr })).toEqual({
        fingerprints: arr,
      });
      expect(normalizeDraftFingerprints({ fingerprints: { [vId]: 'fp123' } })).toEqual({
        fingerprints: [{ venueId: vId, fingerprint: 'fp123' }],
      });
    });

    it('controller getVenueSetApproval and getDraftFingerprintsApproval query models', async () => {
      const venueDoc = { batchId: 'b-1' };
      const draftDoc = { batchId: 'b-1' };
      (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(venueDoc));
      (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(draftDoc));

      const vRes = await c.getVenueSetApproval('b-1');
      const dRes = await c.getDraftFingerprintsApproval('b-1');
      expect(vRes).toEqual(venueDoc);
      expect(dRes).toEqual(draftDoc);
    });

    it('facades support findOneAndDelete', async () => {
      const mockExec = vi.fn(() => Promise.resolve({ batchId: 'b-del' }));
      const mockLean = vi.fn(() => ({ exec: mockExec }));
      (venueApprovalModel.Schema as any).findOneAndDelete = vi.fn(() => ({ lean: mockLean }));
      (draftApprovalModel.Schema as any).findOneAndDelete = vi.fn(() => ({ lean: mockLean }));

      const vRes = await venueApprovalModel.findOneAndDelete({ batchId: 'b-del' });
      const dRes = await draftApprovalModel.findOneAndDelete({ batchId: 'b-del' });
      expect(vRes).toEqual({ batchId: 'b-del' });
      expect(dRes).toEqual({ batchId: 'b-del' });
    });

    // web-jam-back#1082 review — assert the REAL findLatestOne against the
    // Schema.findOne(...).sort(...).lean().exec() chain. Production no longer
    // degrades to an unsorted findOne under test, so this is the query that
    // actually runs against Mongo.
    it('facades run findLatestOne as a deterministically sorted query', async () => {
      const mockExec = vi.fn(() => Promise.resolve({ batchId: 'b-latest' }));
      const mockLean = vi.fn(() => ({ exec: mockExec }));
      const vSort = vi.fn(() => ({ lean: mockLean }));
      const dSort = vi.fn(() => ({ lean: mockLean }));
      (venueApprovalModel.Schema as any).findOne = vi.fn(() => ({ sort: vSort }));
      (draftApprovalModel.Schema as any).findOne = vi.fn(() => ({ sort: dSort }));

      // Drop the beforeEach convenience stub so the real facade method runs.
      delete (venueApprovalModel as any).findLatestOne;
      delete (draftApprovalModel as any).findLatestOne;

      const query = { $or: [{ weekend: 'w-1' }] };
      const vRes = await venueApprovalModel.findLatestOne(query);
      const dRes = await draftApprovalModel.findLatestOne(query);

      expect(vRes).toEqual({ batchId: 'b-latest' });
      expect(dRes).toEqual({ batchId: 'b-latest' });
      expect((venueApprovalModel.Schema as any).findOne).toHaveBeenCalledWith(query);
      expect((draftApprovalModel.Schema as any).findOne).toHaveBeenCalledWith(query);
      expect(vSort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
      expect(dSort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
    });
  });

  describe('Batch Dispatch Approval Guard (web-jam-back#1079, D-39, D-40, D-41, D-42, Step 6)', () => {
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

    beforeEach(() => {
      sendMail.mockClear();
      sendMail.mockResolvedValue({ messageId: 'mid-123' });
      c.model.create = vi.fn((doc: any) => Promise.resolve({ _id: oid(), ...doc }));
      c.model.findOne = vi.fn(() => Promise.resolve(null)); // dedup guard
      c.model.find = vi.fn(() => Promise.resolve([])); // venues already pitched for the weekend (D-60, D-61)
      (venueModel as any).findByIdAndUpdate = vi.fn(() => Promise.resolve({}));
      (templateModel as any).findOne = vi.fn(() => Promise.resolve(validTemplate()));
    });

    describe('Helper Functions: isExactVenueSetMatch & extractApprovedFingerprints', () => {
      it('isExactVenueSetMatch handles exact match regardless of order', () => {
        const id1 = oid();
        const id2 = oid();
        expect(isExactVenueSetMatch([id1, id2], [id1, id2])).toBe(true);
        expect(isExactVenueSetMatch([id1, id2], [id2, id1])).toBe(true);
      });

      it('isExactVenueSetMatch rejects duplicate or mismatched ids', () => {
        const id1 = oid();
        const id2 = oid();
        const id3 = oid();
        expect(isExactVenueSetMatch([id1, id2], [id1])).toBe(false);
        expect(isExactVenueSetMatch([id1], [id1, id2])).toBe(false);
        expect(isExactVenueSetMatch([id1, id2], [id1, id3])).toBe(false);
        expect(isExactVenueSetMatch([id1], [id1, id1])).toBe(false);
      });

      it('dueApprovedVenueIds excludes venues not due and keeps approval order', () => {
        const id1 = oid();
        const id2 = oid();
        const id3 = oid();
        expect(dueApprovedVenueIds([id1, ` ${id2} `, id3], new Set([id2]))).toEqual([id1, id3]);
        expect(dueApprovedVenueIds([id1, id2], new Set())).toEqual([id1, id2]);
        expect(dueApprovedVenueIds([id1], new Set([id1]))).toEqual([]);
      });

      it('extractApprovedFingerprints extracts map from array and object formats', () => {
        const id1 = oid();
        const id2 = oid();
        const fromArray = extractApprovedFingerprints({
          draftFingerprints: [
            { venueId: id1, fingerprint: 'fp1' },
            null,
            { venueId: id2, fingerprint: 'fp2' },
          ],
        });
        expect(fromArray.get(id1)).toBe('fp1');
        expect(fromArray.get(id2)).toBe('fp2');
        expect(fromArray.size).toBe(2);

        const fromMap = extractApprovedFingerprints({
          fingerprints: { [id1]: 'fp1', [id2]: 'fp2' },
        });
        expect(fromMap.get(id1)).toBe('fp1');
        expect(fromMap.get(id2)).toBe('fp2');
      });

      it('dueApprovedFingerprints excludes venues not due and preserves the other fingerprints', () => {
        const id1 = oid();
        const id2 = oid();
        const id3 = oid();
        const approvedFps = new Map([
          [id1, 'fp1'],
          [id2, 'fp2'],
          [id3, 'fp3'],
        ]);
        const pitched = new Set([id2]);
        const result = dueApprovedFingerprints(approvedFps, pitched);
        expect(Array.from(result.entries())).toEqual([
          [id1, 'fp1'],
          [id3, 'fp3'],
        ]);
        expect(dueApprovedFingerprints(approvedFps, new Set())).toEqual(approvedFps);
        expect(dueApprovedFingerprints(approvedFps, new Set([id1, id2, id3]))).toEqual(new Map());
      });
    });

    describe('Outcome 1: Both approvals present and matching (dispatch proceeds)', () => {
      it('dispatches emails and returns 200 when Gate 1 and Gate 2 match the batch exactly', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Alpha' });
        const v2 = validVenue({ _id: v2Id, name: 'Venue Beta' });

        (venueModel as any).findById = vi.fn((id: string) => {
          if (id === v1Id) return Promise.resolve(v1);
          if (id === v2Id) return Promise.resolve(v2);
          return Promise.resolve(null);
        });

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Alpha',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Beta',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        const gate1Doc = { batchId: 'batch-1', weekend: WEEKEND_STR, venueIds: [v1Id, v2Id], approver: 'Josh' };
        const gate2Doc = {
          batchId: 'batch-1',
          weekend: WEEKEND_STR,
          draftFingerprints: [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ],
          approver: 'Josh',
        };

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate1Doc));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(gate2Doc));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'batch-1',
            venueIds: [v1Id, v2Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(200);
        expect(sendMail).toHaveBeenCalledTimes(2);
        expect(payload.sent).toBe(2);
        expect(payload.requested).toBe(2);
        expect(payload.records).toHaveLength(2);
      });

      it('dispatches when batchId is derived from targetWeekend without explicit batchId', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Single Venue' });
        (venueModel as any).findById = vi.fn(() => Promise.resolve(v1));

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Single Venue',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: WEEKEND_STR, weekend: WEEKEND_STR, venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: WEEKEND_STR, weekend: WEEKEND_STR, draftFingerprints: [{ venueId: v1Id, fingerprint: fp1 }],
        }));

        const req: any = {
          user: oid(),
          body: {
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);
        expect(status).toBe(200);
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(payload.sent).toBe(1);
      });

      it('reuses verified rendered copy in performSend while still re-running the sendability guards', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Alpha' });
        (venueModel as any).findById = vi.fn(() => Promise.resolve(v1));

        const fp1 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Alpha',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-single-pass',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-single-pass',
          draftFingerprints: [{ venueId: v1Id, fingerprint: fp1 }],
        }));

        const resolvePitchSpy = vi.spyOn(c, 'resolvePitch');
        const performSendSpy = vi.spyOn(c, 'performSend');

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-single-pass',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(200);
        expect(sendMail).toHaveBeenCalledTimes(1);
        // web-jam-back#1082 review — this used to assert ONE resolvePitch call
        // (verification only). That shape silently disabled the #844
        // eligibility gate and the #923 dedup guard for every approved batch,
        // because verification resolves with { skipDedup: true,
        // requireEligible: false }. The correct contract is TWO resolves: the
        // verification render, then a fully-guarded resolve in the send loop.
        // Since #1299 the whole-batch verification also rechecks the venue
        // record's eligibility, so a venue that dropped out refuses the batch.
        expect(resolvePitchSpy).toHaveBeenCalledTimes(2);
        expect(resolvePitchSpy.mock.calls[0][1]).toEqual({ skipDedup: true, requireEligible: true });
        // Production sendability defaults apply, with the per-venue Gate 1 time.
        expect(resolvePitchSpy.mock.calls[1][1]).toEqual({ approvedAt: null });
        // performSend was called with preRendered argument
        expect(performSendSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({
            subject: 'Inquiry: Venue Alpha',
            html: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
          }),
        );
      });
    });

    describe('Outcome 2: Either approval absent or non-matching (refused in full, no partial send)', () => {
      it('refuses dispatch (403) when Gate 1 venue-set approval is missing', async () => {
        asApprover();
        const v1Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-missing-gate1',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'fp-any' }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-missing-gate1',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 1 venue-set approval is missing');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch (403) when Gate 2 draft fingerprint approval is missing', async () => {
        asApprover();
        const v1Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-missing-gate2',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-missing-gate2',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprint approval is missing');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch in full (403) when batch has extra venue not approved in Gate 1', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid(); // not in Gate 1
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-gate1-mismatch',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-gate1-mismatch',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'fp1' }, { venueId: v2Id, fingerprint: 'fp2' }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-gate1-mismatch',
            venueIds: [v1Id, v2Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 1 venue-set approval does not match batch venueIds');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch in full (403) on a silently shrunk batch (missing venue from Gate 1)', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-gate1-shrunk',
          venueIds: [v1Id, v2Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-gate1-shrunk',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'fp1' }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-gate1-shrunk',
            venueIds: [v1Id], // silently dropped v2
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 1 venue-set approval does not match batch venueIds');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch in full (403) when Gate 2 fingerprints venue set does not match batch venues', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-gate2-venue-mismatch',
          venueIds: [v1Id, v2Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-gate2-venue-mismatch',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'fp1' }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-gate2-venue-mismatch',
            venueIds: [v1Id, v2Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprints venue set does not match batch venues');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch in full (403) when rendered copy fingerprint diverges from Gate 2 approval', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Alpha' });
        (venueModel as any).findById = vi.fn(() => Promise.resolve(v1));

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-copy-mismatch',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-copy-mismatch',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'stale-or-tampered-fingerprint' }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-copy-mismatch',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprint mismatch for venue');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch (403) when Gate 2 fingerprint was recorded pre-change (unwrapped body, D-72)', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Alpha' });
        (venueModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn(() => Promise.resolve(v1));

        // Pre-change fingerprint without wrapDarkEmail
        const preChangeFp = computeDraftFingerprint({
          subject: 'Inquiry: Venue Alpha',
          body: `<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`,
        });

        (venueApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-prechange-mismatch',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-prechange-mismatch',
          draftFingerprints: [{ venueId: v1Id, fingerprint: preChangeFp }],
        }));

        const req = {
          user: oid(),
          body: {
            batchId: 'b-prechange-mismatch',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        } as unknown as Request;

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprint mismatch for venue');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch (403) when Gate 2 fingerprint matches body only but diverges on { subject, body }', async () => {
        asApprover();
        const v1Id = oid();
        const v1 = validVenue({ _id: v1Id, name: 'Venue Alpha' });
        (venueModel as any).findById = vi.fn(() => Promise.resolve(v1));

        // Stored Gate 2 fingerprint was created with body-only string hash:
        const renderedHtml = '<p>Hi Pat, we are booking our October run and want Oct 16-18 at Venue Alpha.</p>';
        const bodyOnlyFingerprint = computeDraftFingerprint(renderedHtml);

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-body-only-hash',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-body-only-hash',
          draftFingerprints: [{ venueId: v1Id, fingerprint: bodyOnlyFingerprint }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-body-only-hash',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
            bookingPeriod: 'October',
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 2 draft fingerprint mismatch for venue');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch (403) when draft email cannot be rendered due to unresolvable venue/template', async () => {
        asApprover();
        const v1Id = oid();
        (venueModel as any).findById = vi.fn(() => Promise.resolve(null)); // venue not found

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-unresolvable',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-unresolvable',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'some-fp' }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-unresolvable',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('cannot render draft for venue');
        expect(sendMail).not.toHaveBeenCalled();
      });
    });

    describe('Outcome 3: Indeterminate check (fails closed, refuses)', () => {
      it('refuses dispatch (500) when Gate 1 / Gate 2 approval records cannot be read from DB', async () => {
        asApprover();
        const v1Id = oid();
        vi.spyOn(venueApprovalModel, 'findOne').mockRejectedValue(new Error('PRIVATE-X'));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-db-error',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(500);
        expect(payload).toEqual({ message: 'The batch approvals could not be checked.' });
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch (500) when the venue lookup fails during draft verification', async () => {
        asApprover();
        const v1Id = oid();
        vi.spyOn(venueModel, 'findById').mockRejectedValue(new Error('PRIVATE-X'));

        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-render-err',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-render-err',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'fp' }],
        }));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-render-err',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(500);
        expect(payload.message).toBe(`dispatch refused: re-rendering draft failed for venue '${v1Id}': The venue could not be loaded.`);
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses dispatch (500) when an unexpected comparison error throws during check', async () => {
        asApprover();
        const v1Id = oid();
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-comp-err',
          venueIds: [v1Id],
        }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({
          batchId: 'b-comp-err',
          draftFingerprints: [{ venueId: v1Id, fingerprint: 'fp' }],
        }));

        vi.spyOn(c, 'verifyVenueRenderedCopy').mockRejectedValueOnce(new Error('PRIVATE-X'));

        const req: any = {
          user: oid(),
          body: {
            batchId: 'b-comp-err',
            venueIds: [v1Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          },
        };

        await c.sendBatch(req, resStub);

        expect(status).toBe(500);
        expect(payload).toEqual({ message: 'The approved drafts could not be verified.' });
        expect(sendMail).not.toHaveBeenCalled();
      });
    });

    describe('Widened Gate 1 set: dispatch matches only unpitched approved venues (D-54, D-60, D-61)', () => {
      const approvals = (batchId: string, venueIds: string[], fps: { venueId: string; fingerprint: string }[]) => {
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ batchId, weekend: WEEKEND_STR, venueIds }));
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve({ batchId, weekend: WEEKEND_STR, draftFingerprints: fps }));
      };
      const batchReq = (batchId: string, venueIds: string[]): any => ({
        user: oid(),
        body: { batchId, venueIds, targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
      });

      it('sends exactly the added venues after a widening (200)', async () => {
        asApprover();
        const v1Id = oid(); // pitched in the first send
        const v2Id = oid(); // added by the widening
        (venueModel as any).findById = vi.fn((id: string) => Promise.resolve(
          id === v2Id ? validVenue({ _id: v2Id, name: 'Venue Beta' }) : null,
        ));
        const fp2 = computeDraftFingerprint({
          subject: 'Inquiry: Venue Beta',
          body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
        });
        approvals('b-widened', [v1Id, v2Id], [{ venueId: v2Id, fingerprint: fp2 }]);
        c.model.find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'no-response' }]));

        await c.sendBatch(batchReq('b-widened', [v2Id]), resStub);

        expect(status).toBe(200);
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(payload.sent).toBe(1);
      });

      it('refuses in full (403) when the batch includes an already-pitched approved venue', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        approvals('b-repitch', [v1Id, v2Id], [{ venueId: v1Id, fingerprint: 'fp1' }, { venueId: v2Id, fingerprint: 'fp2' }]);
        c.model.find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

        await c.sendBatch(batchReq('b-repitch', [v1Id, v2Id]), resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 1 venue-set approval does not match batch venueIds');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses in full (403) when the batch omits an unpitched approved venue', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        const v3Id = oid();
        approvals('b-omit', [v1Id, v2Id, v3Id], [{ venueId: v2Id, fingerprint: 'fp2' }]);
        c.model.find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

        await c.sendBatch(batchReq('b-omit', [v2Id]), resStub);

        expect(status).toBe(403);
        expect(payload.message).toContain('Gate 1 venue-set approval does not match batch venueIds');
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('looks up pitched venues by approved id and weekend overlap only, with no status or date filter', async () => {
        asApprover();
        const v1Id = oid();
        const v2Id = oid();
        approvals('b-query', [v1Id, v2Id], [{ venueId: v1Id, fingerprint: 'fp1' }]);

        await c.sendBatch(batchReq('b-query', [v1Id]), resStub);

        const query = (c.model.find as any).mock.calls[0][0];
        expect(query.venueId).toEqual({ $in: [v1Id, v2Id] });
        expect(query['targetWeekend.start']).toEqual({ $exists: true, $lte: new Date(VALID_WEEKEND.end) });
        expect(query['targetWeekend.end']).toEqual({ $exists: true, $gte: new Date(VALID_WEEKEND.start) });
        expect(Object.keys(query).sort()).toEqual(['targetWeekend.end', 'targetWeekend.start', 'venueId']);
      });

      it('refuses (500) when the pitched-venue lookup fails', async () => {
        asApprover();
        const v1Id = oid();
        approvals('b-lookup-err', [v1Id], [{ venueId: v1Id, fingerprint: 'fp1' }]);
        c.model.find = vi.fn(() => Promise.reject(new Error('PRIVATE-X')));

        await c.sendBatch(batchReq('b-lookup-err', [v1Id]), resStub);

        expect(status).toBe(500);
        expect(payload).toEqual({ message: 'Pitch history for this weekend could not be checked.' });
        expect(sendMail).not.toHaveBeenCalled();
      });

      it('refuses (400) without a targetWeekend to key the pitched lookup on', async () => {
        const v1Id = oid();
        approvals('b-no-tw', [v1Id], [{ venueId: v1Id, fingerprint: 'fp1' }]);

        const result = await c.verifyBatchDispatch({ batchId: 'b-no-tw', venueIds: [v1Id] });

        expect(result).toEqual({ ok: false, status: 400, message: expect.stringContaining('targetWeekend') });
        expect(c.model.find).not.toHaveBeenCalled();
      });
    });

    describe('Gate 2 Draft Fingerprint Filtering for Unpitched Candidates (web-jam-back#1114)', () => {
      const approvals = (batchId: string, venueIds: string[], fps: { venueId: string; fingerprint: string }[]) => {
        (venueApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({ batchId, weekend: WEEKEND_STR, venueIds }));
        (draftApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({ batchId, weekend: WEEKEND_STR, draftFingerprints: fps }));
      };
      const batchReq = (batchId: string, venueIds: string[]): Request => ({
        user: oid(),
        body: { batchId, venueIds, targetDates: 'Oct 16-18', targetWeekend: VALID_WEEKEND },
      } as unknown as Request);

      describe('Outcome 1: Condition Holds (unpitched subset matches and fingerprints match)', () => {
        it('succeeds (200) and sends unpitched candidates when Gate 2 approval contains both pitched and unpitched venues', async () => {
          asApprover();
          const v1Id = oid(); // already pitched
          const v2Id = oid(); // unpitched candidate
          const v2 = validVenue({ _id: v2Id, name: 'Venue Beta' });
          (venueModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn((id: string) => Promise.resolve(id === v2Id ? v2 : null));

          const fp1 = 'stored-fp-for-v1';
          const fp2 = computeDraftFingerprint({
            subject: 'Inquiry: Venue Beta',
            body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
          });
          approvals('b-partial-1', [v1Id, v2Id], [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ]);
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

          await c.sendBatch(batchReq('b-partial-1', [v2Id]), resStub);

          expect(status).toBe(200);
          expect(sendMail).toHaveBeenCalledTimes(1);
          expect(payload.sent).toBe(1);
          expect(payload.requested).toBe(1);
        });

        it('verifyBatchDispatch returns { ok: true, verifiedRenderings } for unpitched subset when draft approval covers both', async () => {
          const v1Id = oid();
          const v2Id = oid();
          const v2 = validVenue({ _id: v2Id, name: 'Venue Beta' });
          (venueModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn((id: string) => Promise.resolve(id === v2Id ? v2 : null));

          const fp1 = 'stored-fp-for-v1';
          const fp2 = computeDraftFingerprint({
            subject: 'Inquiry: Venue Beta',
            body: wrapDarkEmail(`<p>Hi Pat, booking for Oct 16-18.</p>${FOOTER_HTML}`),
          });
          approvals('b-partial-verify', [v1Id, v2Id], [
            { venueId: v1Id, fingerprint: fp1 },
            { venueId: v2Id, fingerprint: fp2 },
          ]);
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

          const result = await c.verifyBatchDispatch({
            batchId: 'b-partial-verify',
            venueIds: [v2Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          });

          expect(result.ok).toBe(true);
          if (result.ok) {
            expect(result.verifiedRenderings.size).toBe(1);
            expect(result.verifiedRenderings.has(v2Id)).toBe(true);
          }
        });
      });

      describe('Outcome 2: Condition Does Not Hold (mismatch or set difference)', () => {
        it('refuses in full (403) when an unpitched venue fingerprint diverges from Gate 2 approval', async () => {
          asApprover();
          const v1Id = oid();
          const v2Id = oid();
          const v2 = validVenue({ _id: v2Id, name: 'Venue Beta' });
          (venueModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn((id: string) => Promise.resolve(id === v2Id ? v2 : null));

          approvals('b-mismatch', [v1Id, v2Id], [
            { venueId: v1Id, fingerprint: 'fp1' },
            { venueId: v2Id, fingerprint: 'divergent-fingerprint' },
          ]);
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

          await c.sendBatch(batchReq('b-mismatch', [v2Id]), resStub);

          expect(status).toBe(403);
          expect(payload.message).toContain(`Gate 2 draft fingerprint mismatch for venue '${v2Id}'`);
          expect(sendMail).not.toHaveBeenCalled();
        });

        it('refuses in full (403) when an unpitched venue is missing from Gate 2 draft fingerprints', async () => {
          asApprover();
          const v1Id = oid();
          const v2Id = oid();
          approvals('b-missing-gate2', [v1Id, v2Id], [
            { venueId: v1Id, fingerprint: 'fp1' },
          ]);
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

          await c.sendBatch(batchReq('b-missing-gate2', [v2Id]), resStub);

          expect(status).toBe(403);
          expect(payload.message).toContain('Gate 2 draft fingerprints venue set does not match batch venues');
          expect(sendMail).not.toHaveBeenCalled();
        });

        it('refuses in full (403) when Gate 2 draft fingerprints has extra unpitched venue omitted from batch', async () => {
          const v1Id = oid();
          const v2Id = oid();
          const v3Id = oid();
          (venueApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({
            batchId: 'b-extra-gate2', weekend: WEEKEND_STR, venueIds: [v1Id, v2Id],
          }));
          (draftApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({
            batchId: 'b-extra-gate2', weekend: WEEKEND_STR, draftFingerprints: [
              { venueId: v1Id, fingerprint: 'fp1' },
              { venueId: v2Id, fingerprint: 'fp2' },
              { venueId: v3Id, fingerprint: 'fp3' },
            ],
          }));
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

          const result = await c.verifyBatchDispatch({
            batchId: 'b-extra-gate2',
            venueIds: [v2Id],
            targetDates: 'Oct 16-18',
            targetWeekend: VALID_WEEKEND,
          });

          expect(result).toEqual({
            ok: false,
            status: 403,
            message: "dispatch refused: Gate 2 draft fingerprints venue set does not match batch venues for batch 'b-extra-gate2'",
          });
        });

        it('refuses in full (403) when batch omits an unpitched approved venue', async () => {
          asApprover();
          const v1Id = oid(); // pitched
          const v2Id = oid(); // unpitched
          const v3Id = oid(); // unpitched
          approvals('b-omit-unpitched', [v1Id, v2Id, v3Id], [
            { venueId: v1Id, fingerprint: 'fp1' },
            { venueId: v2Id, fingerprint: 'fp2' },
            { venueId: v3Id, fingerprint: 'fp3' },
          ]);
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

          await c.sendBatch(batchReq('b-omit-unpitched', [v2Id]), resStub);

          expect(status).toBe(403);
          expect(payload.message).toContain('Gate 1 venue-set approval does not match batch venueIds');
          expect(sendMail).not.toHaveBeenCalled();
        });

        it('refuses in full (403) when batch attempts to re-pitch an already-pitched venue', async () => {
          asApprover();
          const v1Id = oid(); // pitched
          const v2Id = oid(); // unpitched
          approvals('b-repitch', [v1Id, v2Id], [
            { venueId: v1Id, fingerprint: 'fp1' },
            { venueId: v2Id, fingerprint: 'fp2' },
          ]);
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.resolve([{ venueId: v1Id, status: 'sent' }]));

          await c.sendBatch(batchReq('b-repitch', [v1Id, v2Id]), resStub);

          expect(status).toBe(403);
          expect(payload.message).toContain('Gate 1 venue-set approval does not match batch venueIds');
          expect(sendMail).not.toHaveBeenCalled();
        });
      });

      describe('Outcome 3: Indeterminate check (database error / connection failure -> 500)', () => {
        it('refuses (500) when reading Gate 2 draft approval fails during dispatch verification', async () => {
          asApprover();
          const v1Id = oid();
          (venueApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.resolve({ batchId: 'b-err', weekend: WEEKEND_STR, venueIds: [v1Id] }));
          (draftApprovalModel as unknown as { findOne: ReturnType<typeof vi.fn> }).findOne = vi.fn(() => Promise.reject(new Error('PRIVATE-X')));

          await c.sendBatch(batchReq('b-err', [v1Id]), resStub);

          expect(status).toBe(500);
          expect(payload).toEqual({ message: 'The batch approvals could not be checked.' });
          expect(sendMail).not.toHaveBeenCalled();
        });

        it('refuses (500) when reading existing outreach records for pitched check fails', async () => {
          asApprover();
          const v1Id = oid();
          approvals('b-err-pitched', [v1Id], [{ venueId: v1Id, fingerprint: 'fp1' }]);
          (c.model as unknown as { find: ReturnType<typeof vi.fn> }).find = vi.fn(() => Promise.reject(new Error('PRIVATE-X')));

          await c.sendBatch(batchReq('b-err-pitched', [v1Id]), resStub);

          expect(status).toBe(500);
          expect(payload).toEqual({ message: 'Pitch history for this weekend could not be checked.' });
          expect(sendMail).not.toHaveBeenCalled();
        });
      });
    });

    describe('Deterministic Approval Lookups on Multi-Batch Weekends (web-jam-back#1082)', () => {
      it('prefers exact batchId match first on multi-batch weekends for Gate 1', async () => {
        const b2Doc = { batchId: 'batch-2', weekend: WEEKEND_STR, venueIds: [oid()] };
        (venueApprovalModel as any).findOne = vi.fn((q: any) => {
          if (q.batchId === 'batch-2') return Promise.resolve(b2Doc);
          return Promise.resolve(null);
        });

        const res = await c.getVenueSetApproval('batch-2', WEEKEND_STR);
        expect(res).toBe(b2Doc);
        expect(venueApprovalModel.findOne).toHaveBeenCalledWith({ batchId: 'batch-2' });
      });

      it('prefers exact batchId match first on multi-batch weekends for Gate 2', async () => {
        const b2Doc = { batchId: 'batch-2', weekend: WEEKEND_STR, draftFingerprints: [] };
        (draftApprovalModel as any).findOne = vi.fn((q: any) => {
          if (q.batchId === 'batch-2') return Promise.resolve(b2Doc);
          return Promise.resolve(null);
        });

        const res = await c.getDraftFingerprintsApproval('batch-2', WEEKEND_STR);
        expect(res).toBe(b2Doc);
        expect(draftApprovalModel.findOne).toHaveBeenCalledWith({ batchId: 'batch-2' });
      });

      it('falls back to weekend clauses with deterministic sorting when batchId does not match directly', async () => {
        const latestDoc = { batchId: 'batch-latest', weekend: WEEKEND_STR, venueIds: [oid()] };
        (venueApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
        (venueApprovalModel as any).findLatestOne = vi.fn(() => Promise.resolve(latestDoc));

        const res = await c.getVenueSetApproval('derived-batch-id', WEEKEND_STR);
        expect(res).toBe(latestDoc);
        expect(venueApprovalModel.findLatestOne).toHaveBeenCalledWith(
          { $or: [{ weekend: 'derived-batch-id' }, { weekend: WEEKEND_STR }, { batchId: WEEKEND_STR }] },
          { createdAt: -1, _id: -1 },
        );
      });

      it('falls back to weekend clauses with deterministic sorting for Gate 2', async () => {
        const latestDoc = { batchId: 'batch-latest', weekend: WEEKEND_STR, draftFingerprints: [] };
        (draftApprovalModel as any).findOne = vi.fn(() => Promise.resolve(null));
        (draftApprovalModel as any).findLatestOne = vi.fn(() => Promise.resolve(latestDoc));

        const res = await c.getDraftFingerprintsApproval('derived-batch-id', WEEKEND_STR);
        expect(res).toBe(latestDoc);
        expect(draftApprovalModel.findLatestOne).toHaveBeenCalledWith(
          { $or: [{ weekend: 'derived-batch-id' }, { weekend: WEEKEND_STR }, { batchId: WEEKEND_STR }] },
          { createdAt: -1, _id: -1 },
        );
      });
    });
  });
});

