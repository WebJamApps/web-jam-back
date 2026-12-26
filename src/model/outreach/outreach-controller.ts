import { Request, Response } from 'express';
import mongoose from 'mongoose';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import Controller from '#src/lib/controller.js';
import { Icontroller } from '#src/lib/routeUtils.js';
import { sendMail } from '#src/lib/mailer.js';
import { MailDeliveryError } from '#src/lib/mail-failure.js';
import { EMAIL_RE, isValidEmail } from '#src/lib/email.js';
import { isAiAgentAccount } from '#src/auth/capabilities.js';
import outreachModel from './outreach-facade.js';
import outreachReportModel from './outreach-report-facade.js';
import { cleanReportHtml } from './outreach-report-privacy.js';
import outreachVenueApprovalModel, {
  preserveVenueApprovalTimes, runVenueIds, VenueApprovalConflictError, VenueApprovalRevisionError, venueApprovalRequestHash,
} from './outreach-venue-approval-facade.js';
import outreachDraftApprovalModel from './outreach-draft-approval-facade.js';
import outreachDispatchModel from './outreach-dispatch-facade.js';
import venueModel from '../venue/venue-facade.js';
import templateModel from '../template/template-facade.js';
import { formatTemplate, sanitizeTemplateText } from '../template/template-controller.js';
import userModel from '../user/user-facade.js';
import gigModel from '../gig/gig-facade.js';
import {
  JOSH_GIGS_FILTER, groupGigsByVenue, type LinkableGig, type LinkableVenue,
} from '#src/lib/gig-venue-link.js';
import { nextTouchDueAfter } from './cadence.js';
import {
  dueFromApproval, PITCH_COOLDOWN_DAYS, pitchedSinceApproval, pitchEligibility, venueApprovalTime,
  type PitchEligibility, type PitchRecord,
} from './pitch-eligibility.js';

// Every gig pitch CCs Josh + Maria so they see each send land (mirrors the
// InquiryController CC precedent). Maria's address is the same one inquiries CC.
const PITCH_CC = ['joshua.v.sherman@gmail.com', 'chemmariasherman@gmail.com'];

// JaMmusic#1250 — a 29-venue batch silently skipped 6 venues with no
// venueType/templateOverride/templateType because resolvePitch hard-400'd
// instead of sending. Rather than drop a venue on the floor for a missing
// tag (the real gap is web-jam-back#843's venueType backfill), fall back to
// this safest-for-an-unknown-venue template type. Prod carries both a `cold`
// and a `returning` stage for it, so findTemplate always resolves. Kept as
// one exported constant so it's changeable in a single place.
export const DEFAULT_TEMPLATE_TYPE = 'MidRangeCafeBar';

// #1036 — default gig spacing in months when a venue's gigInterval is 0 or unset.
export const DEFAULT_GIG_SPACING_MONTHS = 2;

// Silence must exceed this many days before a second pitch for the same weekend (#1170).
export const OUTREACH_COOLDOWN_DAYS = PITCH_COOLDOWN_DAYS;

// #1120 (D-76) — time limit in milliseconds on starting new sends during a chunked batch dispatch call.
export const BATCH_DISPATCH_TIME_LIMIT_MS = 12_000;

// web-jam-back#1132 — number of venues whose rendered drafts are verified at the same time during dispatch verification.
export const DISPATCH_VERIFY_CONCURRENCY = 15;

// JaMmusic#1250 — placeholder venueName for a skipped-batch entry where no
// venue doc could even be loaded (invalid id, or venue not found). The
// frontend always renders venueName, so this field is never omitted.
export const UNKNOWN_VENUE_NAME = '(unknown venue)';

const PITCH_HISTORY_FAILURE = 'The venue’s pitch history could not be checked.';
const RENDER_FAILURE = 'The pitch could not be rendered.';
const APPROVAL_FAILURE = 'The batch approvals could not be checked.';
const VERIFICATION_FAILURE = 'The approved drafts could not be verified.';
const WEEKEND_HISTORY_FAILURE = 'Pitch history for this weekend could not be checked.';
const GATE_ONE_READ_FAILURE = 'The Gate 1 venue approval could not be read.';
const UNRECORDED_PITCH = 'The mail service accepted this pitch, but its outreach record could not be saved. Check Sent mail before any resend.';
const PERMISSION_CHECK_FAILED = 'Outreach permissions could not be checked.';
const RECORD_READ_FAILED = 'The outreach record could not be read.';

const ALLOWED_ROLES = ['JaM-admin', 'Developer'];
// Read/list endpoints: any outreach capability (incl. a pure approver) gets in.
const OUTREACH_ANY_CAPS = ['outreach:create', 'outreach:edit', 'outreach:delete', 'outreach:approve'];
// Door gate for the send paths: a creator OR an approver may attempt. For
// sendPitch, canSend() then decides whether it actually goes out (approver
// only — #1080 retired the standing autoApprove switch that used to let a
// creator-only agent through here). sendBatch does not call canSend() at all:
// dispatch there is gated by Gate 1 + Gate 2 (web-jam-back#1079), which admits
// no caller — human or agent — exempt from either approval record (D-46).
const OUTREACH_SEND_CAPS = ['outreach:create', 'outreach:approve'];

interface AuthedUser { userType?: string; userStatus?: string; privileges?: string[] }
type AuthRequest = Request & { user?: string };
type AuthIdRequest = Request<{ id: string }> & { user?: string };
// venueName (JaMmusic#1250) — carried alongside every resolvePitch error so
// sendBatch's skipped report can name the venue instead of just its
// ObjectId. Always set by resolvePitch (UNKNOWN_VENUE_NAME when no venue doc
// could be loaded at all), never left undefined for a batch-originated error.
type AuthzError = { status: number; message: string; outreach?: unknown; venueName?: string };
type AuthzResult = AuthzError | null;
interface PitchContext {
  error?: AuthzError; venue?: VenueDoc; template?: TemplateDoc; type?: string; nextGigDate?: string; firstPitchDate?: string;
}
// refuseRepeatPitch: the single-send path sends first pitches only. Every repeat
// pitch must pass Gate 1 and Gate 2 (D-84, D-100), which only the batch path checks.
interface ResolveOpts { skipDedup?: boolean; requireEligible?: boolean; approvedAt?: number | null; refuseRepeatPitch?: boolean }
// `stop` is set only when sendMail threw and the failure is the mail account or connection
// (MailDeliveryError.stop), so a dispatch loop stops instead of skipping every remaining venue.
type SendResult = { ok: true; record: unknown } | { ok: false; status: number; message: string; stop?: boolean };

// #923 — the canonical target-weekend identity a pitch is sent against. Raw
// wire shape (strings from JSON); parseTargetWeekend below validates + turns
// it into real Dates. Required on every NEW send (sendPitch/sendBatch) going
// forward — enforced at the controller layer so legacy records (schema field
// left optional) are unaffected.
interface RawTargetWeekend { start?: string | Date; end?: string | Date }

// MongoDB's $centerSphere takes [longitude, latitude] and a radius in radians.
function candidateRadiusFilter(query: Record<string, unknown>): { location?: Record<string, unknown>; error?: string } {
  const values = [query.lat, query.lng, query.radiusMiles];
  if (values.every((value) => value === undefined)) return {};
  if (values.some((value) => typeof value !== 'string' || !value.trim() || !Number.isFinite(Number(value)))) {
    return { error: 'lat, lng and radiusMiles must all be provided as finite numbers' };
  }
  const [lat, lng, radiusMiles] = values.map(Number);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || radiusMiles <= 0) {
    return { error: 'lat must be between -90 and 90, lng between -180 and 180, and radiusMiles greater than 0' };
  }
  // Equatorial Earth radius in miles, as in MongoDB's $centerSphere example.
  // A radius covering the whole globe need not exceed pi radians.
  return { location: { $geoWithin: { $centerSphere: [[lng, lat], Math.min(radiusMiles / 3963.2, Math.PI)] } } };
}

// #980 — per-candidate qualifying context, attached to every GET
// /outreach/candidates result so JaMmusic#1238's Find-Eligible UI can show
// "why did this venue qualify" without re-deriving eligibility client-side.
// Every returned candidate already passed the outreachEligible/email/
// archived/resumeBooking query filter and the gigInterval spacing check —
// this is display context, not a second eligibility test.
interface CandidateReason {
  lastGigDate: string | null;
  gigIntervalMonths: number;
  nearestGigMonthsAway: number | null;
  spacingNote: string;
  resumeBookingExpired: boolean;
}

interface SendBody {
  venueId?: string;
  templateType?: string;
  targetDates?: string;
  targetWeekend?: RawTargetWeekend;
  bookingPeriod?: string;
  actor?: string;
  cc?: string | string[];
  // #903 — two optional, independent one-off slots (supersedes #900's single
  // prepended customBody, which caused a double-greeting):
  //   customIntro — REPLACES the template's own intro (greeting + opening
  //     line) when present; the default intro is not emitted alongside it.
  //   customBody  — INSERTED at the template's [Custom Body] marker; the rest
  //     of the body is unchanged. Absent => the marker renders to nothing.
  customIntro?: string;
  customBody?: string;
  // Server-set only (never read from a request): the formatted date of the
  // venue's earliest linked upcoming gig, for the [Next Gig Date] token.
  nextGigDate?: string;
  // Formatted date of the first pitch for this venue and target weekend.
  firstPitchDate?: string;
}

interface VenueCustomization {
  venueId: string;
  customIntro?: string;
  customBody?: string;
}

// #844 — batch target-list approval. The approval gate is the TARGET SELECTION
// (which vetted venues are in the batch), NOT individual emails. Dispatch is
// gated by Gate 1 + Gate 2 (#1079), not by capability — a human holding
// outreach:approve and an agent (outreach:create only) both dispatch through
// the same verifyBatchDispatch check (#1080 retired the standing autoApprove
// switch that used to gate the agent path here).
interface BatchBody {
  dispatchId?: string;
  batchId?: string;
  weekend?: string;
  venueIds?: string[];
  templateType?: string;
  targetDates?: string;
  targetWeekend?: RawTargetWeekend;
  bookingPeriod?: string;
  actor?: string;
  cc?: string | string[];
  // #903 — same customIntro/customBody as SendBody, applied to every venue in the batch.
  customIntro?: string;
  customBody?: string;
  // Per-venue slots are checked together with the whole approved set and persisted at preflight.
  venueCustomizations?: VenueCustomization[];
  // The Gate 1 revision the client read and reviewed this run's copy against (web-jam-back#1299).
  venueApprovalRevision?: string;
}

function customSlotsForVenue(body: BatchBody, venueId: string): Pick<SendBody, 'customIntro' | 'customBody'> {
  const custom = body.venueCustomizations?.find((entry) => entry.venueId === venueId);
  return {
    customIntro: custom?.customIntro ?? body.customIntro,
    customBody: custom?.customBody ?? body.customBody,
  };
}

function validateVenueCustomizations(body: BatchBody): string | undefined {
  if (body.venueCustomizations === undefined) return undefined;
  if (!Array.isArray(body.venueCustomizations)) return 'venueCustomizations must be an array';
  const venueIds = new Set(body.venueIds);
  const seen = new Set<string>();
  for (const entry of body.venueCustomizations) {
    if (!entry || typeof entry !== 'object' || !venueIds.has(entry.venueId) || seen.has(entry.venueId)) {
      return 'venueCustomizations must name each customized batch venue at most once';
    }
    if ((entry.customIntro !== undefined && typeof entry.customIntro !== 'string')
      || (entry.customBody !== undefined && typeof entry.customBody !== 'string')) {
      return 'venueCustomizations customIntro and customBody must be strings';
    }
    seen.add(entry.venueId);
  }
  return undefined;
}

interface UpdateBody { status?: string; gmailThreadId?: string; actor?: string }

interface VenueDoc {
  _id?: unknown; name?: string; email?: string; secondaryEmail?: string; contactName?: string; phone?: string;
  venueType?: string; status?: string; outreachEligible?: boolean;
  bookingStatus?: string; templateOverride?: string; nextGig?: { datetime?: Date | string } | null;
}
// introHtml (#903) is the template's addressable intro (greeting + opening
// line), split out from bodyHtml so customIntro can replace it independently.
// A template authored before the #903 migration simply has no introHtml (it
// defaults to '' at render time) — its whole copy lives in bodyHtml, unchanged.
interface TemplateDoc {
  type?: string; stage?: string; subject?: string; introHtml?: string; bodyHtml?: string; footerPhotoRef?: string;
}
export interface VerifiedPitchRender {
  venue: VenueDoc;
  template: TemplateDoc;
  type: string;
  rendered: {
    subject: string;
    html: string;
    attachments: { filename: string; path: string; cid: string }[];
  };
}
// Both approval facades define findLatestOne unconditionally — it is REQUIRED
// here on purpose. An optional probe with an unsorted findOne fallback would
// quietly return an arbitrary document in natural order the day the method
// went missing, which is exactly the non-determinism this lookup exists to fix.
type ApprovalModelWithLatest = {
  findLatestOne: (query: Record<string, unknown>, sort?: Record<string, 1 | -1>) => Promise<Record<string, unknown> | null>;
  findOne: (query: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
};
interface FollowUp { sentAt?: Date; type?: string; messageId?: string; eventId?: string; step?: number }
export interface OutreachDoc {
  _id?: unknown; venueId?: unknown; sentAt?: Date; step?: number; targetDates?: string; followUps?: FollowUp[];
  status?: string; templateUsed?: string; bookingPeriod?: string; targetWeekend?: TargetWeekend;
  replyKind?: 'bounce' | null; outcomeAt?: Date; outcomeBy?: string;
}

// #923 — extends the enum with the outcome values a human (or #898's
// auto-flip) records against a pitch: interested/not-interested/booked/
// target-filled, alongside the existing sent/replied/no-response lifecycle.
const OUTREACH_STATUSES = ['sent', 'replied', 'no-response', 'interested', 'not-interested', 'booked', 'target-filled'];
// Valid venue bookingStatus values (mirror the venue schema enum) — validated
// when applySuggestion writes one onto a venue.
const OUTREACH_BOOKING_STATUSES = ['booking', 'not-booking', 'booked'];

// An explicit `actor` (stamped by the MCP server / agent) wins; otherwise fall
// back to the authenticated token subject.
function resolveActor(req: AuthRequest, body: { actor?: string }): string {
  return (body.actor || '').trim() || req.user || '';
}

interface TargetWeekend { start: Date; end: Date }

type ApprovalState = 'current' | 'missing' | 'changed';

// JavaScript rolls an impossible date such as 2027-02-30 into the next month,
// so a date written as YYYY-MM-DD must name a real calendar day (web-jam-back#1299).
export function parseCalendarDate(value: unknown): Date | null {
  const date = new Date(value as string);
  if (Number.isNaN(date.getTime())) return null;
  const iso = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim()) : null;
  if (iso) {
    const [year, month, day] = iso.slice(1).map(Number);
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  }
  return date;
}

// #1036 — parse start and end dates from a targetDates string (e.g. "2026-10-16 to 2026-10-18",
// "2026-10-16 - 2026-10-18", or single ISO date "2026-10-16").
export function parseTargetDates(raw: string | undefined): TargetWeekend | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let startStr = '';
  let endStr = '';
  const toIdx = trimmed.toLowerCase().indexOf(' to ');
  if (toIdx !== -1) {
    startStr = trimmed.slice(0, toIdx).trim();
    endStr = trimmed.slice(toIdx + 4).trim();
  } else {
    const dashIdx = trimmed.indexOf(' - ');
    if (dashIdx !== -1) {
      startStr = trimmed.slice(0, dashIdx).trim();
      endStr = trimmed.slice(dashIdx + 3).trim();
    } else {
      const slashIdx = trimmed.indexOf('/');
      if (slashIdx !== -1) {
        startStr = trimmed.slice(0, slashIdx).trim();
        endStr = trimmed.slice(slashIdx + 1).trim();
      } else if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
        startStr = trimmed;
        endStr = trimmed;
      }
    }
  }
  if (!startStr || !endStr) return null;
  if (!/\b\d{4}\b/.test(startStr) || !/\b\d{4}\b/.test(endStr)) return null;
  const start = parseCalendarDate(startStr);
  const end = parseCalendarDate(endStr);
  if (!start || !end) return null;
  if (start.getTime() > end.getTime()) return null;
  return { start, end };
}

// #923/#1036 — validate + parse the wire-shape targetWeekend into real Dates. Returns
// null for anything malformed (missing either bound, unparseable, or an
// inverted range) so the caller can 400 with one consistent check.
export function parseTargetWeekend(raw: RawTargetWeekend | string | undefined): TargetWeekend | null {
  if (!raw) return null;
  if (typeof raw === 'string') return parseTargetDates(raw);
  if (!raw.start || !raw.end) return null;
  const start = parseCalendarDate(raw.start);
  const end = parseCalendarDate(raw.end);
  if (!start || !end) return null;
  if (start.getTime() > end.getTime()) return null;
  return { start, end };
}

// The explicit targetWeekend of a preview must name real calendar days as
// YYYY-MM-DD, either as "start to end" or as { start, end } (web-jam-back#1299).
// A prose date such as "February 30, 2027" would be rolled into March.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export function parseExplicitWeekend(raw: unknown): TargetWeekend | null {
  let parts: unknown[] = [];
  if (typeof raw === 'string') parts = raw.trim().split(/\s+to\s+/i);
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) parts = [(raw as RawTargetWeekend).start, (raw as RawTargetWeekend).end];
  if (parts.length !== 2 || !parts.every((part) => typeof part === 'string' && ISO_DATE_RE.test(part.trim()))) return null;
  return parseTargetWeekend({ start: (parts[0] as string).trim(), end: (parts[1] as string).trim() });
}

export function targetWeekendsDiffer(a: TargetWeekend, b: TargetWeekend): boolean {
  return a.start.getTime() !== b.start.getTime() || a.end.getTime() !== b.end.getTime();
}

// #1036 — resolve targetWeekend from targetWeekend object or targetDates string fallback for getCandidates.
export function resolveCandidateWeekend(query: { targetWeekend?: RawTargetWeekend; targetDates?: string }): {
  tw: TargetWeekend | null;
  error?: string;
} {
  let tw: TargetWeekend | null = null;
  if (query.targetWeekend !== undefined && (query.targetWeekend.start || query.targetWeekend.end)) {
    tw = parseTargetWeekend(query.targetWeekend);
  }
  if (!tw && query.targetDates) {
    tw = parseTargetDates(query.targetDates);
  }
  if (query.targetWeekend !== undefined && !tw && !query.targetDates) {
    return { tw: null, error: 'targetWeekend must include valid start and end' };
  }
  return { tw };
}

// Gate 2: Compute SHA-256 draft content fingerprint (web-jam-back#1078, D-39, D-41).
export function computeDraftFingerprint(content: string | { subject?: string; body?: string }): string {
  const normalized = typeof content === 'string'
    ? content.trim()
    : `${(content.subject || '').trim()}\n\n${(content.body || '').trim()}`;
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export interface DraftFingerprintItem {
  venueId: string;
  fingerprint: string;
  subject?: string;
}

export function validateVenueIds(venueIds: unknown): { venueIds: string[] } | { error: string } {
  if (!Array.isArray(venueIds) || venueIds.length === 0) {
    return { error: 'venueIds (non-empty array) is required' };
  }
  const invalidId = venueIds.find((id) => typeof id !== 'string' || !mongoose.Types.ObjectId.isValid(id));
  if (invalidId !== undefined) {
    return { error: `invalid venueId in venueIds: '${invalidId}'` };
  }
  return { venueIds: venueIds as string[] };
}

export function isUniqueSubset(ids: unknown, of: string[]): boolean {
  return Array.isArray(ids) && new Set(ids).size === ids.length
    && ids.every((id) => typeof id === 'string' && of.includes(id));
}

export function resolveBatchIdentification(body: {
  batchId?: string;
  weekend?: string;
  targetWeekend?: RawTargetWeekend;
}): { batchId: string; weekend?: string; tw: TargetWeekend | null } | { error: string } {
  const tw = parseTargetWeekend(body.targetWeekend);
  let weekend = typeof body.weekend === 'string' && body.weekend.trim() ? body.weekend.trim() : undefined;
  if (!weekend && tw) {
    weekend = `${tw.start.toISOString().slice(0, 10)}-to-${tw.end.toISOString().slice(0, 10)}`;
  }
  const batchId = (typeof body.batchId === 'string' && body.batchId.trim())
    ? body.batchId.trim()
    : weekend;
  if (!batchId) {
    return { error: 'batchId, weekend, or targetWeekend is required to identify the batch' };
  }
  return { batchId, weekend, tw };
}

export function resolveApprover(req: AuthRequest, body: { approver?: string; actor?: string }): string | null {
  const explicit = typeof body.approver === 'string' && body.approver.trim();
  if (explicit) return explicit;
  const actor = resolveActor(req, body);
  return (actor || '').trim() || null;
}

function extractRawFingerprints(body: Record<string, unknown>): unknown[] {
  if (Array.isArray(body.draftFingerprints)) return body.draftFingerprints;
  if (Array.isArray(body.fingerprints)) return body.fingerprints;
  const obj = (body.draftFingerprints || body.fingerprints) as Record<string, unknown> | undefined;
  if (obj && typeof obj === 'object') {
    return Object.entries(obj).map(([venueId, fingerprint]) => ({ venueId, fingerprint }));
  }
  return [];
}

function validateFingerprintItem(item: unknown): DraftFingerprintItem | string {
  if (!item || typeof item !== 'object') {
    return 'each item in draftFingerprints must be an object';
  }
  const rec = item as Record<string, unknown>;
  const vid = typeof rec.venueId === 'string' ? rec.venueId.trim() : '';
  if (!vid || !mongoose.Types.ObjectId.isValid(vid)) {
    return `invalid venueId in draftFingerprints: '${rec.venueId}'`;
  }
  const fp = typeof rec.fingerprint === 'string' ? rec.fingerprint.trim() : '';
  if (!fp) {
    return `fingerprint is required for venueId '${vid}'`;
  }
  const subj = typeof rec.subject === 'string' && rec.subject.trim() ? rec.subject.trim() : undefined;
  return { venueId: vid, fingerprint: fp, ...(subj ? { subject: subj } : {}) };
}

export function normalizeDraftFingerprints(
  body: Record<string, unknown>,
): { fingerprints: DraftFingerprintItem[] } | { error: string } {
  const raw = extractRawFingerprints(body);
  if (raw.length === 0) {
    return { error: 'draftFingerprints (non-empty array or map) is required' };
  }
  const normalized: DraftFingerprintItem[] = [];
  for (const item of raw) {
    const res = validateFingerprintItem(item);
    if (typeof res === 'string') return { error: res };
    normalized.push(res);
  }
  return { fingerprints: normalized };
}

function buildVenueApprovalDoc(
  bResult: { batchId: string; weekend?: string; tw: TargetWeekend | null },
  venueIds: string[],
  approver: string,
  body: Record<string, unknown>,
) {
  return {
    batchId: bResult.batchId,
    ...(bResult.weekend ? { weekend: bResult.weekend } : {}),
    ...(bResult.tw ? { targetWeekend: bResult.tw } : {}),
    venueIds,
    approver,
    approvedAt: new Date(),
    ...(typeof body.notes === 'string' && body.notes.trim() ? { notes: body.notes.trim() } : {}),
    metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
  };
}

function storedRevision(doc: Record<string, unknown> | null, field: 'revision' | 'previousRevision'): string | null {
  const value = doc?.[field];
  return typeof value === 'string' && value ? value : null;
}

// The same request repeated after a lost response: the stored record was
// written against the revision this request read, from identical input.
function isRetriedVenueApproval(stored: Record<string, unknown> | null, expectedRevision: string | null, requestHash: string): boolean {
  return Boolean(stored) && storedRevision(stored, 'previousRevision') === expectedRevision && stored!.requestHash === requestHash;
}

// Every identity a lookup would resolve a record by: its batch, and its weekend
// when it has one. Records written since web-jam-back#1299 carry these keys,
// each unique, and every write sets them again, so two first writes for the same
// approval create one, whether or not each named the weekend, and a re-recorded
// approval reserves exactly the batch and weekend it can now be found by.
function approvalCreateKeys(docData: Record<string, unknown>): string[] {
  return [`batch:${docData.batchId}`, ...(docData.weekend ? [`weekend:${docData.weekend}`] : [])];
}

// The keys of the record as an update leaves it: a request that names only the
// batch sets no weekend, so the stored weekend stays on the record and stays reserved.
function persistedCreateKeys(docData: Record<string, unknown>, existing: Record<string, unknown> | null): string[] {
  return approvalCreateKeys({ batchId: docData.batchId, weekend: docData.weekend ?? existing?.weekend });
}

function isDuplicateKeyError(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === 11000;
}

function venueApprovalConflict(stored: Record<string, unknown> | null): VenueApprovalConflictError {
  return new VenueApprovalConflictError(stored
    ? `Gate 1 venue approval for batch '${stored.batchId}' changed since it was read (current revision `
      + `'${storedRevision(stored, 'revision') ?? 'none'}'); read it again and approve the venues again`
    : 'Gate 1 venue approval no longer exists; read it again and approve the venues again');
}

// Gate 1 writes are conditional on the revision the client read
// (web-jam-back#1299). A legacy record has no revision; it is read as null.
// claimedRevision is undefined when a client released before run revisions
// omits expectedRevision. Until both updated clients are deployed, such a write
// is conditional on the revision read here, so that client keeps working.
async function upsertVenueApproval(docData: Record<string, unknown>, renewedIds: string[], claimedRevision: string | null | undefined) {
  const exact = await outreachVenueApprovalModel.findOne({ batchId: docData.batchId });
  const existing = exact || (docData.weekend ? await outreachVenueApprovalModel.findLatestOne({ weekend: docData.weekend }) : null);
  const expectedRevision = claimedRevision === undefined ? storedRevision(existing, 'revision') : claimedRevision;
  docData.revisionRequired = claimedRevision !== undefined;
  const requestHash = venueApprovalRequestHash(docData, renewedIds);
  if (!existing && expectedRevision !== null) throw venueApprovalConflict(null);
  if (existing && storedRevision(existing, 'revision') !== expectedRevision) {
    if (isRetriedVenueApproval(existing, expectedRevision, requestHash)) return { status: 200, doc: existing };
    throw venueApprovalConflict(existing);
  }
  Object.assign(docData, {
    venueApprovals: preserveVenueApprovalTimes(docData.venueIds as string[], existing, renewedIds, docData.approvedAt as Date),
    revision: crypto.randomUUID(),
    previousRevision: expectedRevision,
    requestHash,
  });
  if (existing && existing._id) {
    // The update may move the record to another batch or weekend, so its keys
    // move with it: what it is looked up by is always what it reserves.
    const createKeys = persistedCreateKeys(docData, existing);
    let updated: Record<string, unknown> | null;
    try {
      updated = await outreachVenueApprovalModel.findOneAndUpdate({ _id: existing._id, revision: expectedRevision }, { ...docData, createKeys });
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      // Another approval already holds the batch or weekend this one would move to.
      throw venueApprovalConflict(await outreachVenueApprovalModel.findOne({ createKeys: { $in: createKeys }, _id: { $ne: existing._id } }));
    }
    if (updated) return { status: 200, doc: updated };
    // Another write landed between the read and this one.
    const current = await outreachVenueApprovalModel.findById(String(existing._id));
    if (isRetriedVenueApproval(current, expectedRevision, requestHash)) return { status: 200, doc: current };
    throw venueApprovalConflict(current);
  }
  const createKeys = approvalCreateKeys(docData);
  try {
    const created = await outreachVenueApprovalModel.create({ ...docData, createKeys });
    return { status: 201, doc: created };
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
    // A concurrent request created the approval first.
    const winner = await outreachVenueApprovalModel.findOne({ createKeys: { $in: createKeys } });
    if (isRetriedVenueApproval(winner, expectedRevision, requestHash)) return { status: 200, doc: winner };
    throw venueApprovalConflict(winner);
  }
}

function buildDraftApprovalDoc(
  bResult: { batchId: string; weekend?: string; tw: TargetWeekend | null },
  draftFingerprints: DraftFingerprintItem[],
  approver: string,
  body: Record<string, unknown>,
) {
  return {
    batchId: bResult.batchId,
    ...(bResult.weekend ? { weekend: bResult.weekend } : {}),
    ...(bResult.tw ? { targetWeekend: bResult.tw } : {}),
    draftFingerprints,
    approver,
    approvedAt: new Date(),
    ...(typeof body.notes === 'string' && body.notes.trim() ? { notes: body.notes.trim() } : {}),
    metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
  };
}

function sameFingerprints(stored: Record<string, unknown>, fingerprints: DraftFingerprintItem[]): boolean {
  const current = extractApprovedFingerprints(stored);
  return current.size === fingerprints.length && fingerprints.every((item) => current.get(item.venueId) === item.fingerprint);
}

export class DraftApprovalConflictError extends Error {}

function approvalChangeReason(reason: 'missing' | 'changed'): string {
  return `approval records ${reason} since preflight check`;
}

const DRAFT_APPROVAL_WRITE_ATTEMPTS = 3;

function staleCopyConflict(batchId: unknown): DraftApprovalConflictError {
  return new DraftApprovalConflictError(`Gate 1 venue approval for batch '${batchId}' changed since these drafts were `
    + 'reviewed; read it again and review the drafts again');
}

// One conditional Gate 2 write: the result, or null when another write won
// the race and the caller must read again.
async function attemptDraftApprovalWrite(
  query: Record<string, unknown>,
  docData: Record<string, unknown>,
  currentGate1Revision: () => Promise<string | null>,
): Promise<{ status: number; doc: unknown } | null> {
  const bound = typeof docData.venueApprovalRevision === 'string' ? docData.venueApprovalRevision : null;
  const existing = await outreachDraftApprovalModel.findOne(query);
  // Read after the copy this write may replace, so a newer Gate 1 revision
  // recorded before that copy is always seen here, retries included.
  if (await currentGate1Revision() !== bound) throw staleCopyConflict(docData.batchId);
  // Repeating the same approval for the same Gate 1 revision changes nothing,
  // so a retry after a lost response cannot invalidate a dispatch it began.
  if (existing && existing.revision && (existing.venueApprovalRevision ?? null) === bound
    && sameFingerprints(existing, docData.draftFingerprints as DraftFingerprintItem[])) {
    return { status: 200, doc: existing };
  }
  // The keys follow the record's batch and weekend on every write, as on Gate 1.
  const write = { ...docData, revision: crypto.randomUUID(), createKeys: persistedCreateKeys(docData, existing) };
  let written: { status: number; doc: unknown } | null = null;
  if (existing && existing._id) {
    let updated: unknown;
    try {
      updated = await outreachDraftApprovalModel.findOneAndUpdate(
        { _id: existing._id, revision: storedRevision(existing, 'revision') },
        write,
      );
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      throw new DraftApprovalConflictError(`another Gate 2 copy approval already holds batch '${docData.batchId}'`
        + `${docData.weekend ? ` or weekend '${docData.weekend}'` : ''}; read it again and approve the drafts again`);
    }
    written = updated ? { status: 200, doc: updated } : null;
  } else {
    try {
      written = { status: 201, doc: await outreachDraftApprovalModel.create(write) };
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
    }
  }
  if (!written) return null;
  // Gate 1 revisions never repeat, so the same revision before and after the
  // write means it was current when the copy was committed. A change in between
  // leaves this copy bound to the replaced revision, where no dispatch can use it.
  if (await currentGate1Revision() !== bound) throw staleCopyConflict(docData.batchId);
  return written;
}

// Gate 2 writes are conditional on the copy approval they read and on the Gate 1
// revision still being the one the copy was reviewed against (web-jam-back#1299),
// so a stale request can never replace a newer run's copy. A write that loses a
// race reads again: an identical concurrent approval converges on one revision.
async function upsertDraftApproval(
  query: Record<string, unknown>,
  docData: Record<string, unknown>,
  currentGate1Revision: () => Promise<string | null>,
): Promise<{ status: number; doc: unknown }> {
  for (let attempt = 0; attempt < DRAFT_APPROVAL_WRITE_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const result = await attemptDraftApprovalWrite(query, docData, currentGate1Revision);
    if (result) return result;
  }
  throw new DraftApprovalConflictError(`Gate 2 copy approval for batch '${docData.batchId}' kept changing during this write; `
    + 'read it again and approve the drafts again');
}

export function isExactVenueSetMatch(approvedRaw: unknown[], batchVenues: string[]): boolean {
  const approvedIds = approvedRaw.map((id) => String(id).trim());
  const approvedSet = new Set(approvedIds);
  const batchSet = new Set(batchVenues);
  return (
    batchVenues.length === approvedIds.length &&
    batchSet.size === approvedSet.size &&
    batchVenues.every((id) => approvedSet.has(id)) &&
    approvedIds.every((id) => batchSet.has(id))
  );
}

// Keep the approved order while excluding venues not due from Gate 1.
// Widening alone never renews a carried venue's permission to send again.
export function dueApprovedVenueIds(approvedRaw: unknown[], notDue: Set<string>): string[] {
  return approvedRaw.map((id) => String(id).trim()).filter((id) => !notDue.has(id));
}

export function extractApprovedFingerprints(draftApproval: Record<string, unknown>): Map<string, string> {
  const raw = extractRawFingerprints(draftApproval);
  const map = new Map<string, string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const vId = String(rec.venueId || '').trim();
    const fp = String(rec.fingerprint || '').trim();
    if (vId && fp) map.set(vId, fp);
  }
  return map;
}

export function dueApprovedFingerprints(
  approvedFps: Map<string, string>,
  notDue: Set<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const [venueId, fp] of approvedFps) {
    if (!notDue.has(venueId)) {
      map.set(venueId, fp);
    }
  }
  return map;
}

// The Mongo overlap clause for "an outreach whose targetWeekend range overlaps
// `tw`" — shared by the dedup guard, the #898 target-filled auto-flip, and the
// #898 candidates target-weekend filter, so the three stay in lockstep instead
// of drifting into subtly different date-overlap logic. A legacy record with
// no targetWeekend can never match (both clauses require the field to exist).
function targetWeekendOverlapClause(tw: TargetWeekend): Record<string, unknown> {
  return {
    'targetWeekend.start': { $exists: true, $lte: tw.end },
    'targetWeekend.end': { $exists: true, $gte: tw.start },
  };
}

// Ordinary silence stays on updateOutreach. Only a confirmed bounce is an outcome.
export const OUTCOME_VALUES = OUTREACH_STATUSES.filter(status => status !== 'sent');

export interface OutcomeBody {
  status?: string;
  reason?: string;
  bookedDate?: string;
  actor?: string;
  targetWeekend?: RawTargetWeekend;
}
interface TouchRecord {
  date: Date; type: string; note?: string; templateType?: string; targetWeekend?: TargetWeekend;
  outcome?: string; bookedDate?: Date; outreachId?: string; actor?: string;
}

function checkAccess(user: AuthedUser, required: string[]): AuthzResult {
  const privileges = user.privileges || [];
  if (privileges.length) {
    if (!privileges.some((p) => required.indexOf(p) !== -1)) {
      return { status: 403, message: `missing ${required.join('/')} capability` };
    }
    return null;
  }
  if (ALLOWED_ROLES.indexOf(user.userType || '') === -1) {
    return { status: 403, message: 'not authorized for outreach' };
  }
  return null;
}

// Extract the first word of a contact name for greetings (D-69, web-jam-back#1098).
// Degrading to empty string allows the caller to fall back to 'there'.
export function contactFirstName(name?: string): string {
  if (!name) return '';
  const trimmed = name.trim();
  if (!trimmed) return '';
  return trimmed.split(/\s+/)[0];
}

// Fill the pitch tokens. Missing contact name degrades to "there" so a pitch
// never goes out addressed to "[Contact Name]". Per D-69 (web-jam-back#1098),
// greet only the first word of the contact name.
function personalize(text: string, venue: VenueDoc, body: SendBody): string {
  const contact = contactFirstName(venue.contactName) || 'there';
  return (text || '')
    .split('[Contact Name]').join(contact)
    .split('[Venue Name]').join(venue.name || 'your venue')
    .split('[Booking Period]').join(body.bookingPeriod || 'upcoming')
    .split('[Target Dates]').join(body.targetDates || 'flexible dates')
    .split('[Next Gig Date]').join(body.nextGigDate || 'our upcoming show')
    .split('[First Pitch Date]').join(body.firstPitchDate || 'earlier this season');
}

// Format a gig datetime like "Saturday, October 17" (America/New_York).
export function formatNextGigDate(datetime: Date | string): string {
  return new Date(datetime).toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/New_York',
  });
}

// Render dates come from the resolved context, overriding request values.
// Undefined clears a supplied date, so a caller cannot invent pitch history.
function withPitchDates(body: SendBody, nextGigDate?: string, firstPitchDate?: string): SendBody {
  return { ...body, nextGigDate, firstPitchDate };
}

export class MissingFooterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingFooterError';
  }
}

// Resolve a template's footerPhotoRef key to the bundled asset on disk. The
// compiled controller runs from build/, where copy:assets places the jpg; fall
// back to the source tree so an un-copied dev build (or a forgotten copy step)
// still finds it.
export function resolveFooterAsset(ref: string): string | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, '../template/assets', `${ref}.jpg`),
      path.resolve(process.cwd(), 'src/model/template/assets', `${ref}.jpg`),
    ];
    return candidates.find((p) => fs.existsSync(p)) || null;
  } catch {
    return null;
  }
}

// The inline-CID footer photo block appended after the pitch body (the seed
// templates carry no <img>, so the footer photo is added here at send).
function footerHtml(): string {
  return '\n<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin-top:16px;">'
    + '<tr><td style="text-align:center;">'
    + '<img src="cid:footerphoto" width="320" alt="Josh and Maria performing" '
    + 'style="width:320px;max-width:100%;height:auto;border-radius:8px;display:block;margin:0 auto;"></td></tr></table>';
}

// customIntro / customBody are free text (may come from a form, a phone paste,
// or an AI draft upstream — #899) and are never trusted as HTML, unlike the
// vetted template copy. Escape the five HTML-significant characters before
// either ever reaches buildPitchEmail's output.
function escapeHtml(text: string): string {
  return text
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;')
    .split("'").join('&#39;');
}

// GET /outreach/report/:weekend?v=<token> (D-113): a link names one /book-gig
// publish. It is honoured only when `v` is a single non-empty string whose
// trimmed value equals the stored, non-empty publishToken. An empty or repeated
// `v`, or a report stored without a token, never matches.
function publishTokenMatches(v: unknown, stored: unknown): boolean {
  if (typeof v !== 'string' || typeof stored !== 'string' || !stored) return false;
  const token = v.trim();
  return token !== '' && token === stored;
}

// The page a superseded report link gets instead of a newer run's emails (D-113).
// Self-contained and script-free: the Helmet CSP blocks inline scripts.
function replacedReportHtml(weekend: string): string {
  const href = escapeHtml(`/outreach/report/${encodeURIComponent(weekend)}`);
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<meta name="color-scheme" content="dark"><title>Report link replaced</title>'
    + '<style>body{background:#121212;color:#f0f0f0;font-family:sans-serif;margin:0;padding:2rem;line-height:1.5}'
    + 'a{color:#4fc3f7}</style></head><body>'
    + '<h1>This report link has been replaced</h1>'
    + `<p>A newer outreach run replaced the report this link pointed to for ${escapeHtml(weekend)}. `
    + 'Its emails are no longer the ones this link was shared for.</p>'
    + `<p><a href="${href}">Open the current report</a></p>`
    + '</body></html>';
}

// Render one-off custom text (either slot) as its own HTML paragraph(s):
// escape first, then turn blank-line breaks into paragraph breaks and single
// newlines into <br>, so a multi-line note reads the way it was typed.
function renderCustomHtml(customText: string): string {
  const escaped = escapeHtml(customText.trim());
  const paragraphs = escaped.split(/\n{2,}/).map((para) => para.split('\n').join('<br>'));
  return paragraphs.map((para) => `<p>${para}</p>`).join('\n');
}

// #903 — the token a body template carries at the exact spot a customBody
// should land. Kept out of the schema (it's copy authored into bodyHtml, not
// a separate field) so an editor can move it per template.
const CUSTOM_BODY_MARKER = '[Custom Body]';

// #903 — customIntro (when present) REPLACES the template's own intro
// (greeting + opening line) rather than being woven in alongside it — this is
// what kills the double-greeting #900's prepend caused. Absent => the
// template's own introHtml renders exactly as authored (personalized).
function resolveIntroHtml(template: TemplateDoc, venue: VenueDoc, body: SendBody): string {
  if (body.customIntro && body.customIntro.trim()) return renderCustomHtml(body.customIntro);
  return personalize(template.introHtml || '', venue, body);
}

// #903 — customBody (when present) is INSERTED at the body's [Custom Body]
// marker; the rest of the body is untouched (an insert, not a replace).
// Absent => the marker renders to nothing. A body that predates the #903
// template migration carries no marker at all — rather than silently
// dropping a supplied customBody in that case, append it after the body so
// the note is never lost, just less precisely placed.
function fillCustomBodyMarker(bodyHtml: string, customBody?: string): string {
  const custom = customBody && customBody.trim() ? renderCustomHtml(customBody) : '';
  if (bodyHtml.indexOf(CUSTOM_BODY_MARKER) !== -1) return bodyHtml.split(CUSTOM_BODY_MARKER).join(custom);
  return custom ? `${bodyHtml}\n${custom}` : bodyHtml;
}

// #917 — Josh's CC copy of every outreach email is otherwise indistinguishable
// from every other one, so the subject must always name the target venue. A
// template author may already wire the [Venue Name] token into their subject
// (personalize() fills it same as it does in the body) — in that case the
// name is already present and nothing further is needed. When it isn't
// (an un-tokenized subject, or the hardcoded fallback below), prepend it at
// the front so Gmail's inbox view doesn't truncate it. This is the single
// choke point every send path's subject passes through so the guarantee holds
// everywhere without string-concatenating in each caller.
function ensureVenueInSubject(subject: string, venueName: string): string {
  if (!venueName || subject.indexOf(venueName) !== -1) return subject;
  return `${venueName} — ${subject}`;
}

function appendFooterPhoto(
  baseHtml: string,
  templateType: string,
  templateStage: string,
  photoRef?: string,
): { html: string; attachments: { filename: string; path: string; cid: string }[] } {
  const assetPath = photoRef ? resolveFooterAsset(photoRef) : null;
  if (!assetPath) {
    throw new MissingFooterError(
      `missing photo footer for template '${templateType}' (stage: ${templateStage})`,
    );
  }
  return {
    html: baseHtml + footerHtml(),
    attachments: [{ filename: 'josh-maria.jpg', path: assetPath, cid: 'footerphoto' }],
  };
}

export const DARK_WRAPPER_BG = '#121212';
export const DARK_WRAPPER_TEXT = '#f0f0f0';
export const DARK_WRAPPER_LINK = '#4fc3f7';

export const DARK_WRAPPER_START = '<meta name="color-scheme" content="dark">\n'
  + '<meta name="supported-color-schemes" content="dark">\n'
  + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${DARK_WRAPPER_BG}" `
  + `style="background-color:${DARK_WRAPPER_BG};color:${DARK_WRAPPER_TEXT};">\n`
  + `<tr><td style="color:${DARK_WRAPPER_TEXT};">\n`;

export const DARK_WRAPPER_END = '\n</td></tr></table>';

// Apply inline light link color to ensure contrast >= 4.5:1 against dark background (D-72, #1094).
function applyInlineLinkColor(html: string): string {
  return html.replace(/<a\b([^>]*)>/gi, (match, attrs) => {
    if (!attrs) return `<a style="color:${DARK_WRAPPER_LINK};">`;
    const styleMatch = attrs.match(/\bstyle="([^"]*)"/i);
    if (styleMatch) {
      if (/(?:^|;)\s*color\s*:/i.test(styleMatch[1])) return match;
      const newStyle = `style="color:${DARK_WRAPPER_LINK};${styleMatch[1]}"`;
      return `<a${attrs.replace(styleMatch[0], () => newStyle)}>`;
    }
    const singleStyleMatch = attrs.match(/\bstyle='([^']*)'/i);
    if (singleStyleMatch) {
      if (/(?:^|;)\s*color\s*:/i.test(singleStyleMatch[1])) return match;
      const newStyle = `style='color:${DARK_WRAPPER_LINK};${singleStyleMatch[1]}'`;
      return `<a${attrs.replace(singleStyleMatch[0], () => newStyle)}>`;
    }
    return `<a style="color:${DARK_WRAPPER_LINK};"${attrs}>`;
  });
}

// Wrap finished email HTML in a presentation table with dark background and light text
// (D-72, web-jam-back#1094). Uses only inline styles and HTML attributes; no <style> block
// and no CSS variables. Declares dark intent with <meta> tags.
export function wrapDarkEmail(html: string): string {
  return `${DARK_WRAPPER_START}${applyInlineLinkColor(html)}${DARK_WRAPPER_END}`;
}

// Render a template into a ready-to-send email: token-filled subject + intro +
// body, with the footer photo appended as an inline-CID attachment when the
// template names one (and the asset is on disk).
//
// #903 — customIntro/customBody are two independent optional slots (see the
// resolveIntroHtml / fillCustomBodyMarker docs above); when both are absent,
// this renders byte-for-byte identically to the pre-#903 template render.
export function buildPitchEmail(venue: VenueDoc, template: TemplateDoc, body: SendBody): {
  subject: string; html: string; attachments: { filename: string; path: string; cid: string }[];
} {
  const sanitizedTemplate = formatTemplate(template as unknown as Record<string, unknown>) as unknown as TemplateDoc;
  const rawSubject = ensureVenueInSubject(
    personalize(sanitizedTemplate.subject || 'Performance Inquiry: Josh and Maria', venue, body),
    venue.name || 'your venue',
  );
  const subject = sanitizeTemplateText(rawSubject);
  const introHtml = sanitizeTemplateText(resolveIntroHtml(sanitizedTemplate, venue, body));
  const rawBodyHtml = fillCustomBodyMarker(personalize(sanitizedTemplate.bodyHtml || '', venue, body), body.customBody);
  const bodyHtml = sanitizeTemplateText(rawBodyHtml);
  const templateType = sanitizedTemplate.type || 'unknown';
  const templateStage = sanitizedTemplate.stage || 'cold';
  const footer = appendFooterPhoto(introHtml + bodyHtml, templateType, templateStage, sanitizedTemplate.footerPhotoRef);
  return { subject, html: wrapDarkEmail(footer.html), attachments: footer.attachments };
}

// #974 (reshaped 2026-07-18 per Josh — secondary goes in Cc, not To): every
// outreach pitch, single or batch, addresses `To`
// to the primary `email` ONLY. When a venue carries a secondaryEmail (and it
// looks like a real address), it's APPENDED to the Cc list instead — the base
// Cc (either the caller's own `body.cc` override, or the default PITCH_CC) is
// otherwise unchanged. Falls back to the base Cc unmodified when there's no
// secondary, or when the secondary on file doesn't validate (defense-in-depth
// — the venue write path already validates format at save time). The caller
// is expected to have already confirmed the PRIMARY is valid (the #974
// sendability guard, see resolvePitch) before this ever runs.
function resolveCc(venue: VenueDoc, baseCc: string | string[]): string | string[] {
  if (!isValidEmail(venue.secondaryEmail)) return baseCc;
  const base = Array.isArray(baseCc) ? baseCc : [baseCc];
  return [...base, venue.secondaryEmail as string];
}

export const TABLE_SORT_JS = `function copyPitch(id, btn) {
  var el = document.getElementById(id);
  if (!el) return;
  navigator.clipboard.writeText(el.innerText);
  btn.innerText = 'Copied!';
  setTimeout(function() { btn.innerText = 'Copy Email'; }, 2000);
}

function initTableSorting() {
  document.querySelectorAll('table.candidate-table').forEach(function(table) {
    var headers = table.querySelectorAll('thead th');
    headers.forEach(function(th, colIdx) {
      th.classList.add('sortable-th');
      var indicator = document.createElement('span');
      indicator.className = 'sort-indicator';
      indicator.textContent = ' ⇅';
      th.appendChild(indicator);

      th.addEventListener('click', function() {
        var currentDir = th.getAttribute('data-sort-dir');
        var newDir = currentDir === 'asc' ? 'desc' : 'asc';

        headers.forEach(function(h) {
          h.removeAttribute('data-sort-dir');
          var ind = h.querySelector('.sort-indicator');
          if (ind) ind.textContent = ' ⇅';
        });

        th.setAttribute('data-sort-dir', newDir);
        indicator.textContent = newDir === 'asc' ? ' ▲' : ' ▼';

        var tbody = table.querySelector('tbody');
        if (!tbody) return;
        var rows = Array.from(tbody.querySelectorAll('tr'));
        if (rows.length <= 1) return;

        if (rows.length === 1 && rows[0].querySelector('td[colspan]')) return;

        rows.sort(function(rowA, rowB) {
          var cellA = rowA.children[colIdx] ? (rowA.children[colIdx].innerText || rowA.children[colIdx].textContent || '').trim() : '';
          var cellB = rowB.children[colIdx] ? (rowB.children[colIdx].innerText || rowB.children[colIdx].textContent || '').trim() : '';

          var numA = parseFloat(cellA.replace(/[^0-9.-]/g, ''));
          var numB = parseFloat(cellB.replace(/[^0-9.-]/g, ''));
          var isNumeric = !isNaN(numA) && !isNaN(numB) && /^#?[0-9.-]+$/.test(cellA) && /^#?[0-9.-]+$/.test(cellB);

          var cmp = 0;
          if (isNumeric) {
            cmp = numA - numB;
          } else {
            cmp = cellA.localeCompare(cellB, undefined, { numeric: true, sensitivity: 'base' });
          }
          return newDir === 'asc' ? cmp : -cmp;
        });

        rows.forEach(function(r, idx) {
          tbody.appendChild(r);
          var numCell = r.querySelector('.num-col');
          if (numCell) {
            numCell.textContent = String(idx + 1);
          }
        });
      });
    });
  });
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initTableSorting);
} else {
  initTableSorting();
}
`;

function hasAttachedPastGig(venueRecord: Record<string, unknown>): boolean {
  const lastGig = venueRecord.lastGig as { datetime?: unknown; date?: unknown } | undefined;
  if (lastGig && (lastGig.datetime || lastGig.date)) {
    return true;
  }
  const priorGigs = venueRecord.priorGigs;
  if (priorGigs && (Array.isArray(priorGigs) ? priorGigs.length > 0 : Boolean(priorGigs))) {
    return true;
  }
  const reason = venueRecord.reason as { lastGigDate?: unknown } | undefined;
  return Boolean(reason?.lastGigDate && reason.lastGigDate !== 'never');
}

// Shared by the past and upcoming lookups: the nearest linked gig on one side of
// now. The upcoming lookup considers id-linked and name-matched gigs together
// (venueId: null gigs grouped by groupGigsByVenue) so the earliest wins. The past
// lookup stops at an id-linked gig because its result is only used as yes or no.
// A venue with no name matches by venueId only.
// A throwing query counts as "no gig found" (fails closed).
type RelationshipStage =
  | 'cold'
  | 'returning'
  | 'upcoming'
  | 'second-pitch'
  | 'second-pitch-returning'
  | 'second-pitch-upcoming';
const SECOND_PITCH_STAGES = new Set<RelationshipStage>([
  'second-pitch',
  'second-pitch-returning',
  'second-pitch-upcoming',
]);
const FOLLOW_UP_STAGE: Record<RelationshipStage, RelationshipStage> = {
  cold: 'second-pitch',
  returning: 'second-pitch-returning',
  upcoming: 'second-pitch-upcoming',
  'second-pitch': 'second-pitch',
  'second-pitch-returning': 'second-pitch-returning',
  'second-pitch-upcoming': 'second-pitch-upcoming',
};
type LinkedGig = { datetime?: Date | string };
const gigTime = (g: LinkedGig): number => new Date(g.datetime as string).getTime();
const queryLinkableGigs = async (filter: Record<string, unknown>): Promise<LinkableGig[]> => {
  const gigs = await gigModel.find({ ...JOSH_GIGS_FILTER, ...filter }) as unknown as LinkableGig[];
  return Array.isArray(gigs) ? gigs : [];
};

async function findLinkedGig(
  venue: VenueDoc,
  when: 'past' | 'upcoming',
  throwOnError = false,
): Promise<LinkedGig | null> {
  const datetime = { [when === 'past' ? '$lt' : '$gte']: new Date() };
  const dir = when === 'past' ? -1 : 1;
  const nearest = (gigs: LinkedGig[]): LinkedGig | null => {
    const valid = gigs.filter((g) => g.datetime && !Number.isNaN(gigTime(g)));
    return valid.length > 0 ? [...valid].sort((x, y) => dir * (gigTime(x) - gigTime(y)))[0] : null;
  };
  try {
    const venueId = String(venue._id);
    const byIdGigs = await queryLinkableGigs({ venueId, datetime });
    const byId = nearest(byIdGigs);
    if (!venue.name || (when === 'past' && byId)) return byId;
    const unlinked = await queryLinkableGigs({ venueId: null, datetime });
    const byNameGigs = unlinked.length > 0
      ? (groupGigsByVenue(unlinked, [venue as unknown as LinkableVenue]).get(venueId) || [])
      : [];
    return nearest([...byIdGigs, ...byNameGigs]);
  } catch (err) {
    if (throwOnError) throw err;
    // Indeterminate / lookup failure: fail closed rather than hallucinating gigs
    return null;
  }
}

async function queryLinkedPastGig(venue: VenueDoc, throwOnError = false): Promise<boolean> {
  return Boolean(await findLinkedGig(venue, 'past', throwOnError));
}

// Datetime of the venue's earliest linked upcoming gig (attached nextGig, else
// venueId match, else name match), or undefined when none is found.
export async function findNextGigDatetime(venue: VenueDoc, throwOnError = false): Promise<Date | string | undefined> {
  const attached = venue.nextGig?.datetime;
  if (attached) {
    const time = new Date(attached).getTime();
    if (!Number.isNaN(time) && time >= Date.now()) return attached;
  }
  return (await findLinkedGig(venue, 'upcoming', throwOnError))?.datetime || undefined;
}

export async function hasLinkedPastGig(venue: VenueDoc, throwOnError = false): Promise<boolean> {
  if (hasAttachedPastGig(venue as Record<string, unknown>)) return true;
  return queryLinkedPastGig(venue, throwOnError);
}

export function checkApprovalsChanged(
  dispatch: Record<string, unknown>,
  venueApproval: Record<string, unknown>,
  draftApproval: Record<string, unknown>,
  storedVenueIds: string[],
): boolean {
  const vPrevId = String(dispatch.venueApprovalId || '');
  const dPrevId = String(dispatch.draftApprovalId || '');
  const vCurrentId = String(venueApproval._id || '');
  const dCurrentId = String(draftApproval._id || '');

  if ((vPrevId && vCurrentId && vPrevId !== vCurrentId) || (dPrevId && dCurrentId && dPrevId !== dCurrentId)) {
    return true;
  }

  const vPrevUpdated = dispatch.venueApprovalUpdatedAt ? new Date(dispatch.venueApprovalUpdatedAt as string | Date).getTime() : null;
  const dPrevUpdated = dispatch.draftApprovalUpdatedAt ? new Date(dispatch.draftApprovalUpdatedAt as string | Date).getTime() : null;
  const vCurDate = venueApproval.updated_at || venueApproval.updatedAt || venueApproval.created_at;
  const dCurDate = draftApproval.updated_at || draftApproval.updatedAt || draftApproval.created_at;
  const vCurUpdated = vCurDate ? new Date(vCurDate as string | Date).getTime() : null;
  const dCurUpdated = dCurDate ? new Date(dCurDate as string | Date).getTime() : null;

  if ((vPrevUpdated !== null && vCurUpdated !== null && vPrevUpdated !== vCurUpdated)
    || (dPrevUpdated !== null && dCurUpdated !== null && dPrevUpdated !== dCurUpdated)) {
    return true;
  }

  // A new venue or copy approval for the run invalidates every dispatch checked
  // against the earlier one (web-jam-back#1299).
  const revisionOf = (doc: Record<string, unknown>, field: string) => (typeof doc[field] === 'string' ? doc[field] : '');
  if (revisionOf(dispatch, 'venueApprovalRevision') !== revisionOf(venueApproval, 'revision')
    || revisionOf(dispatch, 'draftApprovalRevision') !== revisionOf(draftApproval, 'revision')) {
    return true;
  }

  // The stored set is the approved venues NOT YET PITCHED at preflight, in the
  // request's order — a subset of the approval, not a copy of it — so this is an
  // order-free membership check: every checked venue must still be in the run.
  const currentApproved = new Set(runVenueIds(venueApproval));
  return !storedVenueIds.every((id) => currentApproved.has(id));
}

// The batch must carry the Gate 1 revision it was reviewed against, and the
// copy approval must belong to that same revision (web-jam-back#1299). A copy
// approved under an earlier venue approval never passes, however its text
// compares. Legacy records with no revision keep the earlier behaviour.
export function runRevisionError(
  venueApproval: Record<string, unknown>,
  draftApproval: Record<string, unknown>,
  bodyRevision: unknown,
): { status: number; message: string } | null {
  const current = typeof venueApproval.revision === 'string' && venueApproval.revision ? venueApproval.revision : null;
  const claimed = typeof bodyRevision === 'string' && bodyRevision.trim() ? bodyRevision.trim() : null;
  if (bodyRevision === undefined && venueApproval.revisionRequired === true) {
    return {
      status: 400,
      message: `dispatch refused: venueApprovalRevision is required, because batch '${venueApproval.batchId}' `
        + 'was approved by a client that sends revisions',
    };
  }
  // A client released before run revisions omits the field. Until both updated
  // clients are deployed, a run it opened is checked by the copy approval's binding alone.
  if (bodyRevision !== undefined && claimed !== current) {
    return {
      status: 409,
      message: `dispatch refused: Gate 1 venue approval for batch '${venueApproval.batchId}' changed since it was read; `
        + 'read it again and review the drafts again',
    };
  }
  if (current !== null && draftApproval.venueApprovalRevision !== current) {
    return {
      status: 403,
      message: `dispatch refused: Gate 2 copy approval for batch '${venueApproval.batchId}' belongs to an earlier venue approval; `
        + 'approve the drafts for this run again',
    };
  }
  return null;
}

export async function getUnsentVenueNames(unsentIds: string[]): Promise<string[]> {
  try {
    const docs = await venueModel.find({ _id: { $in: unsentIds } }) as unknown as { _id?: unknown; name?: string }[];
    const docMap = new Map(docs.map((d) => [String(d._id), d.name || UNKNOWN_VENUE_NAME]));
    return unsentIds.map((id) => docMap.get(id) || UNKNOWN_VENUE_NAME);
  } catch {
    return unsentIds;
  }
}

async function updateDispatch(dispatchId: string, change: Parameters<typeof outreachDispatchModel.findOneAndUpdate>[1]): Promise<boolean> {
  try {
    return Boolean(await outreachDispatchModel.findOneAndUpdate({ dispatchId }, change));
  } catch {
    return false;
  }
}

// The mailer may already have accepted a pitch. Keep this call's results even
// when the dispatch record can no longer reliably identify attempted venues.
function dispatchUpdateFailed(res: Response, progress?: { sent: number; skipped: unknown[]; records: unknown[] }): unknown {
  return res.status(500).json({
    message: 'Dispatch progress could not be saved. Check Sent mail before any resend.',
    ...(progress && { sent: progress.sent, skipped: progress.skipped, records: progress.records }),
  });
}

function validateVenueSendability(venue: VenueDoc, requireEligible: boolean): AuthzError | null {
  const venueName = venue.name || UNKNOWN_VENUE_NAME;
  if (venue.status === 'archived') return { status: 400, message: 'venue is archived', venueName };
  if (requireEligible && !venue.outreachEligible) {
    return { status: 400, message: 'venue is not outreach-eligible (not vetted)', venueName };
  }
  // #974 — sendability precondition, ADDITIONAL to (never a replacement for)
  // the outreachEligible vetting gate just above: a venue with no VALID
  // primary email is never sendable. Format-checked, not just presence —
  // `contactVerified` is gone; a real, present primary email IS the
  // verification now.
  if (!isValidEmail(venue.email)) return { status: 400, message: 'venue has no valid primary email to pitch', venueName };
  return null;
}

class OutreachController extends Controller {
  static readonly DEFAULT_GIG_SPACING_MONTHS = DEFAULT_GIG_SPACING_MONTHS;
  static readonly BATCH_DISPATCH_TIME_LIMIT_MS = BATCH_DISPATCH_TIME_LIMIT_MS;

  nowFn: () => number = () => Date.now();

  // refuseAgents: also refuse an AI-agent account whatever its privileges say
  // (web-jam-back#1109) — used by the send gate, never by read/draft paths.
  async authorize(req: AuthRequest, required: string[], refuseAgents = false): Promise<AuthzResult> { // eslint-disable-line class-methods-use-this
    let user: AuthedUser | null;
    try { user = await userModel.findById(req.user || '') as unknown as AuthedUser | null; } catch {
      return { status: 500, message: PERMISSION_CHECK_FAILED };
    }
    if (!user) return { status: 401, message: 'user not found' };
    if (refuseAgents && isAiAgentAccount(user)) return { status: 403, message: 'AI agents may draft but never send' };
    return checkAccess(user, required);
  }

  // Administrator-only gate for the stored-report index (web-jam-back#1084,
  // D-52). Deliberately NOT `authorize`/`checkAccess` above: those are
  // privilege-first (an outreach:* capability — including the AI agent's own
  // service identity — passes without ever consulting userType), which is
  // exactly the "outreach:* capability" the design distinguishes from "an
  // administrator login". This checks userType alone, against the same
  // ALLOWED_ROLES admin fallback venue/template/gig/promo controllers use.
  async authorizeAdmin(req: AuthRequest): Promise<AuthzResult> { // eslint-disable-line class-methods-use-this
    let user: AuthedUser | null;
    try { user = await userModel.findById(req.user || '') as unknown as AuthedUser | null; } catch {
      return { status: 500, message: PERMISSION_CHECK_FAILED };
    }
    if (!user) return { status: 401, message: 'user not found' };
    if (ALLOWED_ROLES.indexOf(user.userType || '') === -1) {
      return { status: 403, message: 'administrator login required' };
    }
    return null;
  }

  // Send authorization for the immediate single-pitch path (#844, retired
  // autoApprove branch removed by #1080): only a human holding outreach:approve
  // may send here. There is no gate flow for a single ad hoc pitch, so unlike
  // sendBatch there is no gate-satisfied path for an agent to use instead. An
  // AI-agent account is refused even if outreach:approve was somehow stored on
  // it (web-jam-back#1109).
  async canSend(req: AuthRequest): Promise<AuthzResult> {
    return this.authorize(req, ['outreach:approve'], true);
  }

  static buildListFilter(query: Record<string, unknown>): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    if (typeof query.venueId === 'string') filter.venueId = query.venueId;
    if (typeof query.status === 'string') filter.status = query.status;
    return filter;
  }

  // GET /outreach — list outreach records (filters: venueId, status).
  async listOutreach(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const query = (req.query || {}) as Record<string, unknown>;
    let records: Record<string, unknown>[];
    try { records = await this.model.find(OutreachController.buildListFilter(query)); } catch {
      return res.status(500).json({ message: 'Outreach records could not be listed.' });
    }
    return res.status(200).json(records);
  }

  // GET /outreach/:id
  async getOutreach(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Find id is invalid' });
    let doc;
    try { doc = await this.model.findById(req.params.id); } catch {
      return res.status(500).json({ message: RECORD_READ_FAILED });
    }
    if (!doc) return res.status(400).json({ message: 'nothing found with id provided' });
    return res.status(200).json(doc);
  }

  // PUT /outreach/:id — update campaign lifecycle (status) or backfill the
  // gmailThreadId. Used to mark replied/interested/not-interested/booked by
  // hand or by the reply-detection job (#825). #923 note: this is a generic
  // status/thread update, NOT the outcome-recording endpoint — it does not
  // stamp outcomeAt/outcomeBy/bookedDate or run the target-filled auto-flip;
  // that single choke point lands with #898.
  async updateOutreach(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, ['outreach:edit']);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Update id is invalid' });
    }
    const body = (req.body || {}) as UpdateBody;
    if (body.status !== undefined && OUTREACH_STATUSES.indexOf(body.status) === -1) {
      return res.status(400).json({ message: 'status not valid' });
    }
    const update: Record<string, unknown> = { lastModifiedBy: resolveActor(req, body) };
    if (body.status !== undefined) update.status = body.status;
    // Clear the legacy next-touch date once a record leaves 'sent'.
    if (body.status !== undefined && body.status !== 'sent') update.nextTouchDue = null;
    if (body.gmailThreadId !== undefined) update.gmailThreadId = body.gmailThreadId;
    let doc;
    try { doc = await this.model.findByIdAndUpdate(req.params.id, update); } catch {
      return res.status(500).json({ message: 'The outreach record could not be updated.' });
    }
    if (!doc) return res.status(400).json({ message: 'Id Not Found' });
    return res.status(200).json(doc);
  }

  // Append one venue timeline touch (#898). Best-effort: a venue-write hiccup
  // must never fail the outreach status change, which is the critical write
  // here (mirrors the existing lastContacted / recordBounce best-effort
  // pattern elsewhere in this file).
  async appendVenueTouch(venueId: unknown, touch: TouchRecord): Promise<void> {
    try {
      await venueModel.findByIdAndUpdate(String(venueId), { $push: { touches: touch } } as unknown as Record<string, unknown>);
    } catch { /* best-effort */ }
  }

  // #980 — append a dated, human-readable line to the venue's free-text
  // `notes` field (the field the AdminVenues UI's "Notes" textarea reads/
  // writes — see JaMmusic EditVenueDialog.tsx). APPEND, never overwrite: a
  // single atomic pipeline update referencing the document's OWN existing
  // `notes` (no separate read-then-write — same technique as
  // migrate-drop-do-not-contact.ts's note append) so there's no race with a
  // concurrent write. Best-effort, same pattern as appendVenueTouch above —
  // a notes-write hiccup must never fail the outreach status change that's
  // already committed by the caller.
  async appendVenueNote(venueId: unknown, line: string): Promise<void> {
    try {
      await venueModel.findByIdAndUpdate(String(venueId), [
        {
          $set: {
            notes: {
              $cond: [
                { $and: [{ $ne: ['$notes', null] }, { $ne: ['$notes', ''] }] },
                { $concat: ['$notes', '\n', line] },
                line,
              ],
            },
          },
        },
      ] as unknown as Record<string, unknown>);
    } catch { /* best-effort */ }
  }

  // Auto-flip every OTHER active (`sent`) record whose targetWeekend overlaps
  // the just-booked record's targetWeekend to `target-filled` (#898/#923): not
  // a rejection, the venue returns to the pool for a future target. Runs ONLY
  // when the booked record itself carries a targetWeekend (a legacy record
  // with none has nothing to compare against, so nothing is flipped). Each
  // flipped record is also stamped outcomeAt/outcomeBy (actor
  // 'outcome-auto-flip', distinguishing an automatic flip from a human-
  // recorded one) and gets a matching 'outcome' touch on ITS OWN venue's
  // timeline, so every affected venue's history reflects the target-filled
  // outcome, not just the venue that got booked. One bad record must not
  // abort the rest of the flip, so each write is individually swallowed.
  async autoFlipTargetFilled(recordId: string, tw: TargetWeekend | null): Promise<void> {
    if (!tw) return;
    let others: OutreachDoc[];
    try {
      others = await this.model.find({
        _id: { $ne: recordId }, status: 'sent', ...targetWeekendOverlapClause(tw),
      }) as unknown as OutreachDoc[];
    } catch { return; }
    const now = new Date();
    for (const o of others) {
      try {
        await this.model.findByIdAndUpdate(String(o._id), { // eslint-disable-line no-await-in-loop
          status: 'target-filled', nextTouchDue: null, outcomeAt: now, outcomeBy: 'outcome-auto-flip', lastModifiedBy: 'outcome-auto-flip',
        });
      } catch { /* one bad record shouldn't abort the rest of the flip */ }
      await this.appendVenueTouch(o.venueId, { // eslint-disable-line no-await-in-loop
        date: now, type: 'outcome', outcome: 'target-filled', targetWeekend: tw, outreachId: String(o._id), actor: 'outcome-auto-flip',
      });
    }
  }

  static validateTargetFilledWeekend(body: OutcomeBody, existing?: { targetWeekend?: unknown } | null): string {
    const bodyTw = body.targetWeekend !== undefined ? parseTargetWeekend(body.targetWeekend) : null;
    if (body.targetWeekend !== undefined && !bodyTw) {
      return 'targetWeekend ({ start, end }) is required for a target-filled outcome';
    }
    if (existing !== undefined) {
      const existingTw = existing?.targetWeekend ? parseTargetWeekend(existing.targetWeekend as RawTargetWeekend) : null;
      if (!bodyTw && !existingTw) {
        return 'targetWeekend ({ start, end }) is required for a target-filled outcome';
      }
      if (bodyTw && existingTw && targetWeekendsDiffer(bodyTw, existingTw)) {
        return 'targetWeekend cannot differ from the record\'s existing targetWeekend';
      }
    }
    return '';
  }

  // Validate a recordOutcome body. Returns an error message, or '' when valid.
  // Split out of recordOutcome to keep its cognitive complexity down.
  static validateOutcomeBody(body: OutcomeBody, existing?: { targetWeekend?: unknown } | null): string {
    if (!body.status || OUTCOME_VALUES.indexOf(body.status) === -1) {
      return `status must be one of ${OUTCOME_VALUES.join(', ')}`;
    }
    if ((body.status === 'no-response') !== (body.reason === 'bounce')) {
      return 'no-response and reason bounce must be supplied together';
    }
    if (body.status === 'booked' && (!body.bookedDate || Number.isNaN(new Date(body.bookedDate).getTime()))) {
      return 'bookedDate (valid date) is required for a booked outcome';
    }
    if (body.status === 'target-filled') {
      return OutreachController.validateTargetFilledWeekend(body, existing);
    }
    return '';
  }

  // Save the venue changes together. Compare the original notes at write time
  // so a concurrent edit survives. The saved pitch stamp makes retries stable.
  static async saveBounceVenue(id: string, record: OutreachDoc): Promise<boolean> {
    const venueId = String(record.venueId);
    const venue = await venueModel.findById(venueId);
    if (!venue || !record.outcomeAt) return false;
    const date = record.outcomeAt;
    const line = `[${date.toISOString().slice(0, 10)}] Email delivery failed (bounce) for outreach ${id}. Outreach disabled.`;
    const notes = String(venue.notes ?? '');
    const touch: TouchRecord = {
      date, type: 'outcome', outcome: 'no-response', outreachId: id, actor: record.outcomeBy,
      targetWeekend: record.targetWeekend,
    };
    const saved = await venueModel.findOneAndUpdate(
      { _id: venueId, notes: venue.notes ?? null },
      {
        $set: {
          outreachEligible: false, lastModifiedBy: record.outcomeBy,
          notes: notes.split('\n').includes(line) ? notes : [notes, line].filter(Boolean).join('\n'),
        },
        $addToSet: { touches: touch },
      },
    ) ?? await venueModel.findById(venueId);
    if (saved?.outreachEligible !== false || !String(saved.notes).split('\n').includes(line)) return false;
    return Array.isArray(saved.touches) && saved.touches.some((entry: TouchRecord) => {
      if (entry.type !== touch.type || entry.outcome !== touch.outcome) return false;
      return String(entry.outreachId) === id && entry.date?.getTime() === date.getTime() && entry.actor === touch.actor;
    });
  }

  async recordBounce(id: string, update: Record<string, unknown>, res: Response): Promise<unknown> {
    let record: OutreachDoc | null;
    const unconfirmed = { message: 'Could not confirm the bounce outcome' };
    try {
      // A lost response or failed venue write must not stamp the pitch twice.
      record = await this.model.findOneAndUpdate(
        { _id: id, $nor: [{
          status: 'no-response', replyKind: 'bounce', outcomeAt: { $type: 'date' }, outcomeBy: { $type: 'string' },
        }] },
        { ...update, replyKind: 'bounce' },
      ) ?? await this.model.findById(id);
    } catch {
      return res.status(500).json(unconfirmed);
    }
    if (record?.status !== 'no-response' || record.replyKind !== 'bounce' || !record.outcomeBy) {
      return res.status(500).json(unconfirmed);
    }
    try {
      if (await OutreachController.saveBounceVenue(id, record)) return res.status(200).json(record);
    } catch { /* Report the incomplete venue update without exposing database errors. */ }
    return res.status(500).json({ message: 'Bounce recorded but venue eligibility, notes and timeline could not be confirmed. Retry the outcome.' });
  }

  // The other venue-side effects of recording an outcome (#898) are best-effort.
  //   - not-interested → venue.outreachEligible = false (PERMANENT — #980
  //     folded the old doNotContact flag into outreachEligible, now the SOLE
  //     stop/go gate) + a dated line appended to the venue's notes (never
  //     overwritten — see appendVenueNote).
  //   - booked → bookedDate on the venue (the actual gig date this outcome
  //     recorded). #980: bookingStatus is no longer written here — it's now
  //     DERIVED purely from actual linked-gig data (computeBookingStatus in
  //     venue-controller.ts), so a recorded outcome alone no longer flips the
  //     display badge; the badge only reflects a real gig once one exists.
  //     The target-filled auto-flip is unaffected by that change.
  // Every outcome also gets a matching timeline touch on the venue.
  async applyOutcomeSideEffects(
    existing: OutreachDoc,
    status: string,
    bookedDate: Date | undefined,
    actor: string,
    outcomeAt: Date,
    recordId: string,
    targetWeekend?: TargetWeekend | null,
  ): Promise<void> {
    const tw = targetWeekend
      || (existing as unknown as { targetWeekend?: TargetWeekend }).targetWeekend;
    if (status === 'not-interested') {
      try {
        await venueModel.findByIdAndUpdate(String(existing.venueId), { outreachEligible: false, lastModifiedBy: actor });
      } catch { /* best-effort */ }
      const dateStr = outcomeAt.toISOString().slice(0, 10);
      await this.appendVenueNote(existing.venueId, `[${dateStr}] Marked not-interested via outreach outcome — outreachEligible set to false.`);
    }
    if (status === 'booked') {
      try {
        await venueModel.findByIdAndUpdate(String(existing.venueId), { bookedDate, lastModifiedBy: actor });
      } catch { /* best-effort */ }
    }
    await this.appendVenueTouch(existing.venueId, {
      date: outcomeAt, type: 'outcome', outcome: status, targetWeekend: tw, bookedDate, outreachId: recordId, actor,
    });
    if (status === 'booked') await this.autoFlipTargetFilled(recordId, tw || null);
  }

  // POST /outreach/:id/outcome — the single choke point for recording an
  // outcome on a pitch (#898, per #923's design). Sets status, stamps outcomeAt + outcomeBy,
  // clears the legacy next-touch date, writes the corresponding venue
  // timeline event, and runs the status-specific side effects documented on
  // applyOutcomeSideEffects above. Distinct from the generic updateOutreach
  // (PUT /outreach/:id, which only does status/gmailThreadId and does NOT
  // stamp outcomeAt/outcomeBy or run any side effect) — recordOutcome is the
  // ONLY path that does either.
  async recordOutcome(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, ['outreach:edit']);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Update id is invalid' });
    }
    const body = (req.body || {}) as OutcomeBody;
    const invalid = OutreachController.validateOutcomeBody(body);
    if (invalid) return res.status(400).json({ message: invalid });
    const bookedDate = body.status === 'booked' ? new Date(body.bookedDate as string) : undefined;

    let existing: OutreachDoc | null;
    try { existing = await this.model.findById(req.params.id) as unknown as OutreachDoc | null; } catch {
      return res.status(500).json({ message: RECORD_READ_FAILED });
    }
    if (!existing) return res.status(400).json({ message: 'Id Not Found' });

    const existingInvalid = OutreachController.validateOutcomeBody(body, existing);
    if (existingInvalid) return res.status(400).json({ message: existingInvalid });

    const actor = resolveActor(req, body);
    const outcomeAt = new Date();
    const parsedTargetWeekend = body.targetWeekend ? parseTargetWeekend(body.targetWeekend) : null;
    const existingTw = existing.targetWeekend ? parseTargetWeekend(existing.targetWeekend as RawTargetWeekend) : null;
    const update: Record<string, unknown> = {
      outcomeAt, status: body.status, outcomeBy: actor, nextTouchDue: null, lastModifiedBy: actor,
    };
    if (bookedDate) update.bookedDate = bookedDate;
    if (!existingTw && parsedTargetWeekend) update.targetWeekend = parsedTargetWeekend;
    if (body.reason === 'bounce') return this.recordBounce(req.params.id.toLowerCase(), update, res);
    // A correction should leave the bounce queue without re-enabling outreach.
    update.replyKind = null;

    let updated: OutreachDoc | null;
    try { updated = await this.model.findByIdAndUpdate(req.params.id, update) as unknown as OutreachDoc | null; } catch {
      return res.status(500).json({ message: 'The outreach outcome could not be saved.' });
    }
    if (!updated) return res.status(400).json({ message: 'Id Not Found' });

    const resolvedTw = existingTw || parsedTargetWeekend;
    await this.applyOutcomeSideEffects(existing, body.status as string, bookedDate, actor, outcomeAt, req.params.id, resolvedTw);
    return res.status(200).json(updated);
  }

  // DELETE /outreach/:id — hard-delete an outreach record (#857). Outreach is a
  // log, not a venue, so a bad / test / mis-sent record is removed outright
  // rather than archived. Requires outreach:delete.
  async deleteOutreach(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, ['outreach:delete']);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Delete id is invalid' });
    }
    let doc;
    try { doc = await this.model.findByIdAndDelete(req.params.id); } catch {
      return res.status(500).json({ message: 'The outreach record could not be deleted.' });
    }
    if (!doc) return res.status(400).json({ message: 'Id Not Found' });
    return res.status(200).json(doc);
  }

  // Resolve a venue's relationship stage (#848, #1059, #1116, #1127). Always derived
  // from linked-gig data only — never from bookingStatus (a stale stored field),
  // the retired relationshipStage pin, or prior outreach status. A venue with a
  // linked past gig is `returning` (even with a future gig too); otherwise one
  // with a linked upcoming gig is `upcoming`; everything else is `cold`.
  async resolveStageInfo(
    venue: VenueDoc,
    opts: { throwOnError?: boolean } = {},
  ): Promise<{ stage: RelationshipStage; nextGigDate?: string }> { // eslint-disable-line class-methods-use-this
    const throwOnError = opts.throwOnError ?? false;
    const next = await findNextGigDatetime(venue, throwOnError);
    const nextGigDate = next ? formatNextGigDate(next) : undefined;
    if (await hasLinkedPastGig(venue, throwOnError)) return { stage: 'returning', nextGigDate };
    return { stage: nextGigDate ? 'upcoming' : 'cold', nextGigDate };
  }

  async resolveStage(venue: VenueDoc): Promise<RelationshipStage> {
    return (await this.resolveStageInfo(venue)).stage;
  }

  // Pick the active template for a type + stage (#848). Cold also matches legacy
  // templates with no stage set. A `returning` or `upcoming` request with no
  // variant of that stage yet falls back to the cold template, so sends never
  // break before the copy is authored. A second pitch must have its own copy:
  // never fall back to another follow-up or to the first pitch when missing.
  async findTemplate(type: string, stage: RelationshipStage): Promise<TemplateDoc | null> { // eslint-disable-line class-methods-use-this
    const coldMatch = { type, active: true, $or: [{ stage: 'cold' }, { stage: { $exists: false } }, { stage: null }] };
    if (stage !== 'cold') {
      const staged = await templateModel.findOne({ type, active: true, stage }) as unknown as TemplateDoc | null;
      if (staged) return formatTemplate(staged as unknown as Record<string, unknown>) as unknown as TemplateDoc;
      if (SECOND_PITCH_STAGES.has(stage)) return null;
    }
    const cold = await templateModel.findOne(coldMatch) as unknown as TemplateDoc | null;
    return cold ? (formatTemplate(cold as unknown as Record<string, unknown>) as unknown as TemplateDoc) : null;
  }

  // Load every matching record: an old answer closes the weekend just as a new
  // one does. Query once for a candidate/batch set and apply the same policy.
  async pitchStatesForWeekend(venueIds: string[], tw: TargetWeekend | null): Promise<Map<string, PitchEligibility>> {
    const records = tw && venueIds.length ? await this.model.find({
      venueId: { $in: venueIds }, ...targetWeekendOverlapClause(tw),
    }) as unknown as PitchRecord[] : [];
    const now = Date.now();
    return new Map(venueIds.map((id) => {
      const history = records.filter((record) => String(record.venueId).toLowerCase() === id.toLowerCase());
      return [id, pitchEligibility(history, now)];
    }));
  }

  async dedupGuard(
    venueId: string | undefined,
    tw: TargetWeekend | null,
    knownState?: PitchEligibility,
  ): Promise<AuthzError | null> {
    try {
      const state = knownState ?? (await this.pitchStatesForWeekend([venueId || ''], tw)).get(venueId || '')!;
      return state.open ? null : { status: 409, message: state.reason || 'this venue is not open to a pitch for this target weekend' };
    } catch { return { status: 500, message: PITCH_HISTORY_FAILURE }; }
  }

  private async pitchGuard(body: SendBody, state: PitchEligibility, opts: ResolveOpts): Promise<AuthzError | null> {
    if (opts.skipDedup) return null;
    const error = await this.dedupGuard(body.venueId, parseTargetWeekend(body.targetWeekend), state);
    if (error) return error;
    if (opts.refuseRepeatPitch && state.lastPitchAt !== null) {
      return {
        status: 409,
        message: 'this venue was already pitched for this target weekend; a repeat pitch must pass Gate 1 and Gate 2, '
          + 'so approve the venue and its email and send it through POST /outreach/batch',
      };
    }
    if (opts.approvedAt !== undefined && !dueFromApproval(state, opts.approvedAt)) {
      return {
        status: 409,
        message: 'this venue is not due a pitch from its Gate 1 approval; approve this venue again after its last pitch',
      };
    }
    return null;
  }

  // Load + validate the venue and template for a send and run the dedup guard.
  // Returns a ready context, or an error envelope for the caller to relay.
  // requireEligible (default true): the venue must be VETTED (outreachEligible) —
  // the core #844 safety guard. Turned off for preview, which is read-only.
  // skipDedup (default false): suppress the "already-pitched" check (preview).
  async resolvePitch(body: SendBody, opts: ResolveOpts = {}): Promise<PitchContext> {
    const { requireEligible = true } = opts;
    let venue: VenueDoc | null;
    try { venue = await venueModel.findById(body.venueId || '') as unknown as VenueDoc | null; } catch {
      return { error: { status: 500, message: 'The venue could not be loaded.', venueName: UNKNOWN_VENUE_NAME } };
    }
    if (!venue) return { error: { status: 400, message: 'venue not found', venueName: UNKNOWN_VENUE_NAME } };
    const sendabilityError = validateVenueSendability(venue, requireEligible);
    if (sendabilityError) return { error: sendabilityError };
    const venueName = venue.name || UNKNOWN_VENUE_NAME;

    let pitchState: PitchEligibility;
    try {
      const tw = parseTargetWeekend(body.targetWeekend) || parseTargetDates(body.targetDates);
      if (!opts.skipDedup && !tw) {
        return { error: { status: 400, message: 'targetWeekend {start, end} is required to check pitch eligibility', venueName } };
      }
      pitchState = (await this.pitchStatesForWeekend([body.venueId || ''], tw)).get(body.venueId || '')!;
    } catch {
      return { error: { status: 500, message: PITCH_HISTORY_FAILURE, venueName } };
    }
    const pitchError = await this.pitchGuard(body, pitchState, opts);
    if (pitchError) return { error: { ...pitchError, venueName } };

    // Template type: explicit caller value > per-venue override > venue's type
    // (#848). JaMmusic#1250 — when NONE of those resolve, fall back to
    // DEFAULT_TEMPLATE_TYPE rather than hard-400ing and silently skipping the
    // venue (the #843 venueType-backfill gap is real, but a missing tag must
    // never cost a send). findTemplate below still fails hard if even the
    // default template is missing/inactive.
    const type = (body.templateType || venue.templateOverride || venue.venueType || '').trim() || DEFAULT_TEMPLATE_TYPE;

    let template: TemplateDoc | null;
    let nextGigDate: string | undefined;
    let stage: RelationshipStage;
    try {
      const isSecondPitch = pitchState.lastPitchAt !== null;
      const info = await this.resolveStageInfo(venue, { throwOnError: isSecondPitch });
      stage = isSecondPitch ? FOLLOW_UP_STAGE[info.stage] : info.stage;
      nextGigDate = info.nextGigDate;
    } catch {
      return { error: { status: 500, message: 'The venue’s gig history could not be checked.', venueName } };
    }
    try {
      template = await this.findTemplate(type, stage);
    } catch {
      return { error: { status: 500, message: 'The pitch template could not be loaded.', venueName } };
    }
    if (!template) {
      const stageName = SECOND_PITCH_STAGES.has(stage) ? `${stage} ` : '';
      return { error: { status: 400, message: `no active ${stageName}template for type ${type}`, venueName } };
    }

    return {
      venue, template, type, nextGigDate,
      firstPitchDate: pitchState.firstPitchAt === null ? undefined : formatNextGigDate(new Date(pitchState.firstPitchAt)),
    };
  }

  // The single place an email actually leaves: render + send + write the outreach
  // record as `sent` with step 1 and no automatic follow-up date. Both the
  // single-send and batch paths use the result.
  async performSend(
    venue: VenueDoc,
    template: TemplateDoc,
    type: string,
    body: SendBody,
    actor: string,
    preRendered?: { subject: string; html: string; attachments: { filename: string; path: string; cid: string }[] },
  ): Promise<SendResult> {
    let rendered = preRendered;
    if (!rendered) {
      try {
        rendered = buildPitchEmail(venue, template, body);
      } catch (e) {
        if (e instanceof MissingFooterError) return { ok: false, status: 400, message: e.message };
        return { ok: false, status: 500, message: RENDER_FAILURE };
      }
    }
    const { subject, html, attachments } = rendered;
    let sent: { messageId: string };
    try {
      sent = await sendMail({
        to: venue.email || '', cc: resolveCc(venue, body.cc || PITCH_CC), subject, html, attachments,
      });
    } catch (e) {
      const failure = new MailDeliveryError(e);
      return { ok: false, status: 502, message: failure.message, stop: failure.stop };
    }

    const sentAt = new Date();
    const fields = {
      venueId: String(venue._id), templateUsed: type, targetDates: body.targetDates, bookingPeriod: body.bookingPeriod,
      // #923 — canonical target identity; validated required by sendPitch/sendBatch before this ever runs.
      targetWeekend: parseTargetWeekend(body.targetWeekend) || undefined,
      sentAt, status: 'sent', messageId: sent.messageId, sentBy: actor, lastModifiedBy: actor,
      step: 1, nextTouchDue: null,
    };
    let record;
    try { record = await this.model.create(fields); } catch { return { ok: false, status: 500, message: UNRECORDED_PITCH }; }

    // Best-effort: stamp the venue's lastContacted (non-critical, swallow errors).
    try {
      await venueModel.findByIdAndUpdate(String(venue._id), { lastContacted: new Date(), lastModifiedBy: actor });
    } catch { /* best-effort */ }
    // #898 — log this send on the venue's timeline: email + which template +
    // which target weekend the pitch was for (the rescope's "pitched for Sept
    // 26 vs Oct 10" requirement). Best-effort, like the lastContacted stamp.
    await this.appendVenueTouch(venue._id, {
      date: sentAt, type: 'email', templateType: type, targetWeekend: fields.targetWeekend, outreachId: String(record._id), actor,
    });
    return { ok: true, record };
  }

  // POST /outreach/send — send ONE pitch immediately to a vetted venue (#844). No
  // draft step: the venue being outreachEligible is the approval. Authz (#1080,
  // D-46): reaching the handler needs OUTREACH_SEND_CAPS, but canSend() then
  // requires outreach:approve outright, so only a human approver sends here — a
  // creator-only agent gets a 403. A single ad hoc pitch has no gate flow to fall
  // back on, so it is a FIRST pitch only: a venue already pitched for the weekend
  // is refused (409) and its repeat pitch goes through /outreach/batch, which
  // Gate 1 + Gate 2 govern (D-84, D-100).
  async sendPitch(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_SEND_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const body = (req.body || {}) as SendBody;
    if (!body.venueId || !mongoose.Types.ObjectId.isValid(body.venueId)) {
      return res.status(400).json({ message: 'valid venueId is required' });
    }
    if (!body.targetDates || !body.targetDates.trim()) {
      return res.status(400).json({ message: 'targetDates is required' });
    }
    // #923 — every NEW send carries the structured targetWeekend (dedup +
    // eventual target-filled logic key on it); targetDates stays display-only.
    if (!parseTargetWeekend(body.targetWeekend)) {
      return res.status(400).json({ message: 'targetWeekend {start, end} is required' });
    }
    const sendErr = await this.canSend(req);
    if (sendErr) return res.status(sendErr.status).json({ message: sendErr.message });

    const ctx = await this.resolvePitch(body, { refuseRepeatPitch: true });
    if (ctx.error) return res.status(ctx.error.status).json({ message: ctx.error.message, outreach: ctx.error.outreach });
    const { venue, template, type } = ctx as Required<PitchContext>;
    const result = await this.performSend(venue, template, type, withPitchDates(body, ctx.nextGigDate, ctx.firstPitchDate), resolveActor(req, body));
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    return res.status(201).json(result.record);
  }

  private async resolveBatchPitchItem(
    venueId: string,
    body: BatchBody,
    sendBody: SendBody,
    verifiedMap?: Map<string, VerifiedPitchRender>,
    venueApproval: Record<string, unknown> = {},
  ): Promise<
    | {
        ok: true;
        venue: VenueDoc;
        template: TemplateDoc;
        type: string;
        nextGigDate?: string;
        firstPitchDate?: string;
        preRendered?: { subject: string; html: string; attachments: { filename: string; path: string; cid: string }[] };
      }
    | { ok: false; venueName: string; reason: string }
  > {
    // The Gate 2 verification pass (verifyVenueRenderedCopy) deliberately
    // resolves with skipDedup/requireEligible OFF — it is a COPY-INTEGRITY
    // check, not a sendability check, and must be able to render a venue in
    // order to compare its fingerprint. So the sendability guards still have
    // to run here, on every venue, verified or not: `requireEligible` is the
    // core #844 vetting gate (a venue flipped not-interested between approval
    // and dispatch must never be mailed) and the dedup guard is what stops a
    // re-POSTed/retried batch mailing the same venue twice (#923).
    const ctx = await this.resolvePitch(
      { venueId, templateType: body.templateType, ...sendBody, ...customSlotsForVenue(body, venueId) },
      { approvedAt: venueApprovalTime(venueApproval, venueId) },
    );
    if (ctx.error) {
      return { ok: false, venueName: ctx.error.venueName || UNKNOWN_VENUE_NAME, reason: ctx.error.message };
    }
    const { venue, template, type } = ctx as Required<PitchContext>;
    const { nextGigDate, firstPitchDate } = ctx;
    // Verified bytes win: the copy Gate 2 approved is the copy that is mailed.
    // Only the RENDERING is reused — the send/record state comes from this
    // fresh, fully-guarded resolve.
    return {
      ok: true, venue, template, type, nextGigDate, firstPitchDate, preRendered: verifiedMap?.get(venueId)?.rendered,
    };
  }

  // All-or-nothing footer check (#1099, D-73) for every venue that has no
  // Gate-2-verified rendering (a verified venue's footer was already checked by
  // verifyBatchRenderings). RENDER-ONLY: it resolves with skipDedup and
  // requireEligible OFF and hands nothing to the send loop, so the sendability
  // guards still run per venue immediately before that venue's own send.
  private async batchFooterErrors(
    venueIds: string[],
    body: BatchBody,
    sendBody: SendBody,
    verifiedMap?: Map<string, VerifiedPitchRender>,
  ): Promise<string[]> {
    const footerErrors: string[] = [];
    for (const venueId of venueIds) {
      if (!mongoose.Types.ObjectId.isValid(venueId) || verifiedMap?.has(venueId)) continue;
      // eslint-disable-next-line no-await-in-loop
      const ctx = await this.resolvePitch(
        { venueId, templateType: body.templateType, ...sendBody, ...customSlotsForVenue(body, venueId) },
        { skipDedup: true, requireEligible: false },
      );
      if (ctx.error) continue; // the send loop reports it as skipped
      const { venue, template } = ctx as Required<PitchContext>;
      try {
        buildPitchEmail(venue, template, withPitchDates({ ...sendBody, ...customSlotsForVenue(body, venueId) }, ctx.nextGigDate, ctx.firstPitchDate));
      } catch (e) {
        if (!(e instanceof MissingFooterError)) throw e;
        footerErrors.push(e.message);
      }
    }
    return footerErrors;
  }

  // Resolve (eligibility + dedup) and send ONE venue at a time — never resolve
  // the whole list up front. The dedup guard must see every record this batch
  // has already written, or a venue id listed twice, or a batch re-POSTed while
  // the first request is still sending, mails the same venue twice.
  private async dispatchBatchItems(
    venueIds: string[],
    body: BatchBody,
    sendBody: SendBody,
    actor: string,
    verifiedMap: Map<string, VerifiedPitchRender> | undefined,
    venueApproval: Record<string, unknown>,
    result: { requested: number; sent: number; skipped: { venueId: string; venueName: string; reason: string }[]; records: unknown[] },
  ): Promise<void> {
    for (const venueId of venueIds) {
      if (!mongoose.Types.ObjectId.isValid(venueId)) {
        result.skipped.push({ venueId, venueName: UNKNOWN_VENUE_NAME, reason: 'invalid id' });
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const item = await this.resolveBatchPitchItem(venueId, body, sendBody, verifiedMap, venueApproval);
      if (!item.ok) {
        result.skipped.push({ venueId, venueName: item.venueName, reason: item.reason });
        continue;
      }

      const venueBody = withPitchDates({ ...sendBody, ...customSlotsForVenue(body, venueId) }, item.nextGigDate, item.firstPitchDate);
      // eslint-disable-next-line no-await-in-loop
      const r = await this.performSend(item.venue, item.template, item.type, venueBody, actor, item.preRendered);
      if (!r.ok) {
        result.skipped.push({ venueId, venueName: item.venue.name || UNKNOWN_VENUE_NAME, reason: r.message });
        continue;
      }
      result.sent += 1;
      result.records.push(r.record);
    }
  }

  // POST /outreach/batch/preflight (web-jam-back#1120, D-74, D-75).
  // Checks whole batch before sending. Condition (1) stores dispatch record and returns { dispatchId, venueCount };
  // Condition (2) refuses with 403 (nothing stored, nothing sent);
  // Condition (3) fails closed with 500 (nothing stored, nothing sent).
  async preflightBatch(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_SEND_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const body = (req.body || {}) as BatchBody;
    const vResult = validateVenueIds(body.venueIds);
    if ('error' in vResult) {
      return res.status(400).json({ message: vResult.error });
    }
    if (!body.targetDates || !body.targetDates.trim()) {
      return res.status(400).json({ message: 'targetDates is required' });
    }
    if (!parseTargetWeekend(body.targetWeekend)) {
      return res.status(400).json({ message: 'targetWeekend {start, end} is required' });
    }

    const bResult = resolveBatchIdentification(body);
    if ('error' in bResult) {
      return res.status(400).json({ message: bResult.error });
    }

    const approvalCheck = await this.verifyBatchDispatch(body);
    if (!approvalCheck.ok) {
      return res.status(approvalCheck.status).json({ message: approvalCheck.message });
    }

    const { venueApproval, draftApproval } = approvalCheck;
    const dispatchId = crypto.randomUUID();
    const { venueIds } = vResult;

    try {
      await outreachDispatchModel.create({
        dispatchId,
        batchId: bResult.batchId,
        weekend: bResult.weekend,
        targetWeekend: body.targetWeekend,
        targetDates: body.targetDates,
        templateType: body.templateType,
        bookingPeriod: body.bookingPeriod,
        customIntro: body.customIntro,
        customBody: body.customBody,
        venueCustomizations: body.venueCustomizations,
        cc: body.cc,
        venueIds,
        venueCount: venueIds.length,
        attemptedVenueIds: [],
        venueApprovalId: venueApproval?._id,
        draftApprovalId: draftApproval?._id,
        venueApprovalUpdatedAt: venueApproval?.updated_at || venueApproval?.updatedAt || venueApproval?.created_at,
        draftApprovalUpdatedAt: draftApproval?.updated_at || draftApproval?.updatedAt || draftApproval?.created_at,
        venueApprovalRevision: venueApproval?.revision,
        draftApprovalRevision: draftApproval?.revision,
        status: 'pending',
        createdBy: resolveActor(req, body),
      });
    } catch {
      return res.status(500).json({ message: 'The dispatch record could not be saved.' });
    }

    return res.status(200).json({ dispatchId, venueCount: venueIds.length });
  }

  private async verifyDispatchRenderings(
    unsentIds: string[],
    approvedFps: Map<string, string>,
    batchParams: BatchBody,
  ): Promise<{ ok: true; verifiedMap: Map<string, VerifiedPitchRender> } | { ok: false; status: number; message: string }> {
    const verifiedMap = new Map<string, VerifiedPitchRender>();
    const verifyOne = async (venueId: string) => {
      const expectedFp = approvedFps.get(venueId);
      if (!expectedFp) {
        return {
          ok: false as const,
          status: 403,
          message: `dispatch refused: Gate 2 draft fingerprint is missing for venue '${venueId}'`,
        };
      }
      try {
        return await this.verifyVenueRenderedCopy(venueId, expectedFp, batchParams);
      } catch {
        return {
          ok: false as const,
          status: 500,
          message: VERIFICATION_FAILURE,
        };
      }
    };
    for (let start = 0; start < unsentIds.length; start += DISPATCH_VERIFY_CONCURRENCY) {
      const group = unsentIds.slice(start, start + DISPATCH_VERIFY_CONCURRENCY);
      // eslint-disable-next-line no-await-in-loop
      const checks = await Promise.all(group.map(verifyOne));
      for (const [i, unsentId] of group.entries()) {
        const check = checks[i];
        if (!check.ok) {
          return check;
        }
        if (check.verified) {
          verifiedMap.set(unsentId, check.verified);
        }
      }
    }
    return { ok: true, verifiedMap };
  }

  private async executeDispatchLoop(
    dispatchId: string,
    unsentIds: string[],
    batchParams: BatchBody,
    sendBody: SendBody,
    verifiedMap: Map<string, VerifiedPitchRender>,
    venueApproval: Record<string, unknown>,
    actor: string,
    startTime: number,
    confirmApprovals: () => Promise<ApprovalState>,
  ): Promise<{
    sent: number;
    skipped: { venueId: string; venueName: string; reason: string }[];
    records: unknown[];
    newlyAttempted: string[];
    stopped?: { venueId: string; venueName: string; reason: string };
    superseded?: 'missing' | 'changed';
    updateFailed?: boolean;
  }> {
    const result = {
      sent: 0,
      skipped: [] as { venueId: string; venueName: string; reason: string }[],
      records: [] as unknown[],
      newlyAttempted: [] as string[],
      stopped: undefined as { venueId: string; venueName: string; reason: string } | undefined,
      superseded: undefined as 'missing' | 'changed' | undefined,
    };

    const markAttempted = (venueId: string) => {
      result.newlyAttempted.push(venueId);
      return updateDispatch(dispatchId, { $addToSet: { attemptedVenueIds: venueId }, $set: { status: 'in_progress' } });
    };

    for (const venueId of unsentIds) {
      const elapsed = this.nowFn() - startTime;
      if (elapsed >= OutreachController.BATCH_DISPATCH_TIME_LIMIT_MS && (result.sent > 0 || result.skipped.length > 0)) {
        break;
      }

      // eslint-disable-next-line no-await-in-loop
      const item = await this.resolveBatchPitchItem(venueId, batchParams, sendBody, verifiedMap, venueApproval);
      if (!item.ok) {
        result.skipped.push({ venueId, venueName: item.venueName, reason: item.reason });
        // eslint-disable-next-line no-await-in-loop
        if (!await markAttempted(venueId)) return { ...result, updateFailed: true };
        continue;
      }

      // The last check before the mailer: either approval can change while the
      // venue is resolved, and a superseded dispatch sends nothing more (web-jam-back#1299).
      // eslint-disable-next-line no-await-in-loop
      const approvals = await confirmApprovals().catch(() => null);
      if (approvals === null) {
        result.stopped = { venueId, venueName: item.venue.name || UNKNOWN_VENUE_NAME, reason: APPROVAL_FAILURE };
        break;
      }
      if (approvals !== 'current') {
        result.superseded = approvals;
        break;
      }

      const venueBody = withPitchDates({ ...sendBody, ...customSlotsForVenue(batchParams, venueId) }, item.nextGigDate, item.firstPitchDate);
      // eslint-disable-next-line no-await-in-loop
      const r = await this.performSend(item.venue, item.template, item.type, venueBody, actor, item.preRendered);
      if (!r.ok && r.stop) {
        // The mail account or connection is the problem: leave this venue unattempted and stop,
        // so the same dispatch can be called again once it clears.
        result.stopped = { venueId, venueName: item.venue.name || UNKNOWN_VENUE_NAME, reason: r.message };
        break;
      }
      if (!r.ok) {
        result.skipped.push({ venueId, venueName: item.venue.name || UNKNOWN_VENUE_NAME, reason: r.message });
      } else {
        result.sent += 1;
        result.records.push(r.record);
      }
      // eslint-disable-next-line no-await-in-loop
      if (!await markAttempted(venueId)) return { ...result, updateFailed: true };
    }

    return result;
  }

  // POST /outreach/batch with dispatchId (web-jam-back#1120, D-74, D-75, D-76).
  // Time-limited send loop (stops starting new sends after 12s, marked attempted, reports { sent, skipped, records, remaining }).
  async sendDispatchBatch(dispatchId: string, body: BatchBody, req: AuthRequest, res: Response): Promise<unknown> {
    // The 12-second limit (D-76) bounds the whole call, so the clock starts on arrival,
    // before the approval reads and the re-render pass, not after them.
    const startTime = this.nowFn();
    let dispatch: Record<string, unknown> | null = null;
    try {
      dispatch = await outreachDispatchModel.findOne({ dispatchId });
    } catch {
      return res.status(500).json({ message: 'The dispatch record could not be read.' });
    }
    if (!dispatch) {
      return res.status(404).json({ message: `dispatch refused: unknown dispatchId '${dispatchId}'` });
    }
    // A refused call ends the dispatch for good: an aborted id never sends again,
    // even if the check that refused it would pass now. Re-run the preflight instead.
    if (dispatch.status === 'aborted') {
      const why = typeof dispatch.abortReason === 'string' && dispatch.abortReason ? ` because ${dispatch.abortReason}` : '';
      return res.status(403).json({
        message: `dispatch refused: dispatch '${dispatchId}' has ended (aborted)${why}; run a new preflight`,
      });
    }
    if (dispatch.status === 'completed') {
      return res.status(200).json({ sent: 0, skipped: [], records: [], remaining: 0 });
    }

    let venueApproval: Record<string, unknown> | null = null;
    let draftApproval: Record<string, unknown> | null = null;
    try {
      [venueApproval, draftApproval] = await Promise.all([
        this.getVenueSetApproval(dispatch.batchId as string, dispatch.weekend as string),
        this.getDraftFingerprintsApproval(dispatch.batchId as string, dispatch.weekend as string),
      ]);
    } catch {
      return res.status(500).json({ message: APPROVAL_FAILURE });
    }

    const storedVenueIds = ((dispatch.venueIds as unknown[]) || []).map((id) => String(id).trim());
    const attemptedSet = new Set(((dispatch.attemptedVenueIds as unknown[]) || []).map((id) => String(id).trim()));
    const tw = parseTargetWeekend(dispatch.targetWeekend as RawTargetWeekend);
    if (!tw) {
      return res.status(500).json({ message: 'dispatch refused: failed to parse targetWeekend from dispatch record' });
    }

    let states: Map<string, PitchEligibility>;
    try {
      states = await this.pitchStatesForWeekend(storedVenueIds, tw);
    } catch {
      return res.status(500).json({
        message: WEEKEND_HISTORY_FAILURE,
      });
    }

    const pendingIds = storedVenueIds.filter((id) => !attemptedSet.has(id));
    const unsentIds = pendingIds.filter((id) => dueFromApproval(states.get(id)!, venueApprovalTime(venueApproval || {}, id)));

    if (!venueApproval || !draftApproval || checkApprovalsChanged(dispatch, venueApproval, draftApproval, storedVenueIds)) {
      return this.refuseChangedApprovals(res, dispatchId, pendingIds, (!venueApproval || !draftApproval) ? 'missing' : 'changed');
    }

    // Every send parameter comes from the dispatch record alone (D-75): a send
    // call cannot supply anything the preflight did not check.
    const batchParams: BatchBody = {
      venueIds: unsentIds,
      batchId: dispatch.batchId as string,
      weekend: dispatch.weekend as string | undefined,
      targetWeekend: tw as RawTargetWeekend,
      targetDates: dispatch.targetDates as string | undefined,
      templateType: dispatch.templateType as string | undefined,
      bookingPeriod: dispatch.bookingPeriod as string | undefined,
      customIntro: dispatch.customIntro as string | undefined,
      customBody: dispatch.customBody as string | undefined,
      venueCustomizations: dispatch.venueCustomizations as VenueCustomization[] | undefined,
      cc: dispatch.cc as string | string[] | undefined,
    };
    const sendBody: SendBody = {
      targetDates: batchParams.targetDates!,
      targetWeekend: batchParams.targetWeekend,
      bookingPeriod: batchParams.bookingPeriod,
      cc: batchParams.cc,
      customIntro: batchParams.customIntro,
      customBody: batchParams.customBody,
    };

    const approvedFps = extractApprovedFingerprints(draftApproval);
    const renderCheck = await this.verifyDispatchRenderings(unsentIds, approvedFps, batchParams);
    if (!renderCheck.ok) {
      if (renderCheck.status === 500) {
        return res.status(500).json({ message: renderCheck.message });
      }
      const unsentNames = await getUnsentVenueNames(unsentIds);
      if (!await updateDispatch(dispatchId, { $set: { status: 'aborted' } })) return dispatchUpdateFailed(res);
      return res.status(403).json({
        message: `${renderCheck.message}. Unsent venues: ${unsentNames.join(', ')}`,
        unsentVenues: unsentNames,
      });
    }

    const actor = resolveActor(req, body);
    const result = await this.executeDispatchLoop(
      dispatchId,
      unsentIds,
      batchParams,
      sendBody,
      renderCheck.verifiedMap,
      venueApproval,
      actor,
      startTime,
      () => this.approvalsStillCurrent(dispatch!, storedVenueIds),
    );
    if (result.updateFailed) return dispatchUpdateFailed(res, result);
    if (result.superseded) {
      const unsentIds = pendingIds.filter((id) => !result.newlyAttempted.includes(id));
      if (result.sent === 0 && result.skipped.length === 0) {
        return this.refuseChangedApprovals(res, dispatchId, unsentIds, result.superseded);
      }
      return this.replySupersededAfterProgress(res, dispatchId, result, unsentIds, storedVenueIds, attemptedSet);
    }

    const noLongerDue = pendingIds.filter((id) => !unsentIds.includes(id));
    if (noLongerDue.length) {
      const names = await getUnsentVenueNames(noLongerDue);
      result.skipped.unshift(...noLongerDue.map((venueId, index) => ({
        venueId, venueName: names[index], reason: states.get(venueId)?.reason || 'venue is no longer due a pitch from its Gate 1 approval',
      })));
      result.newlyAttempted.push(...noLongerDue);
      const saved = await updateDispatch(dispatchId, { $addToSet: { attemptedVenueIds: { $each: noLongerDue } } });
      if (!saved) return dispatchUpdateFailed(res, result);
    }
    return this.replyAfterDispatchLoop(res, dispatchId, result, unsentIds, storedVenueIds, attemptedSet);
  }

  // Both approvals as they stand now, against the ones the dispatch was checked with.
  private async approvalsStillCurrent(dispatch: Record<string, unknown>, storedVenueIds: string[]): Promise<ApprovalState> {
    const [venueApproval, draftApproval] = await Promise.all([
      this.getVenueSetApproval(dispatch.batchId as string, dispatch.weekend as string),
      this.getDraftFingerprintsApproval(dispatch.batchId as string, dispatch.weekend as string),
    ]);
    if (!venueApproval || !draftApproval) return 'missing';
    return checkApprovalsChanged(dispatch, venueApproval, draftApproval, storedVenueIds) ? 'changed' : 'current';
  }

  // A send call refused because an approval record is missing or changed ends the dispatch.
  private async refuseChangedApprovals(
    res: Response,
    dispatchId: string,
    unsentIds: string[],
    reason: 'missing' | 'changed',
  ): Promise<unknown> {
    const unsentNames = await getUnsentVenueNames(unsentIds);
    const saved = await updateDispatch(dispatchId, { $set: { status: 'aborted', abortReason: approvalChangeReason(reason) } });
    if (!saved) return dispatchUpdateFailed(res);
    return res.status(403).json({
      message: `dispatch refused: ${approvalChangeReason(reason)}. Sent before the change: 0. `
        + `Unsent venues: ${unsentNames.join(', ')}`,
      sent: 0,
      unsentVenues: unsentNames,
    });
  }

  // An approval changed after this call had already sent or skipped venues. Those
  // results reach the caller in the usual 200 reply, so a client that reads only
  // the message of a refusal still counts them; the dispatch ends here, and the
  // caller's next call is refused with the reason (web-jam-back#1299).
  private async replySupersededAfterProgress(
    res: Response,
    dispatchId: string,
    result: Awaited<ReturnType<OutreachController['executeDispatchLoop']>>,
    unsentIds: string[],
    storedVenueIds: string[],
    attemptedSet: Set<string>,
  ): Promise<unknown> {
    const reason = approvalChangeReason(result.superseded!);
    const unsentNames = await getUnsentVenueNames(unsentIds);
    const saved = await updateDispatch(dispatchId, { $set: { status: 'aborted', abortReason: reason } });
    if (!saved) return dispatchUpdateFailed(res, result);
    const attempted = new Set([...attemptedSet, ...result.newlyAttempted]);
    return res.status(200).json({
      sent: result.sent,
      skipped: result.skipped,
      records: result.records,
      remaining: storedVenueIds.filter((id) => !attempted.has(id)).length,
      superseded: { reason, unsentVenues: unsentNames },
    });
  }

  // Builds the reply for one send call: the 502 for a stop on the call's first venue, otherwise the
  // 200 with the usual counts (plus `stopped` when the loop stopped later). Completes the dispatch
  // only when nothing remains; a stopped dispatch keeps its status so it can be called again.
  private async replyAfterDispatchLoop(
    res: Response,
    dispatchId: string,
    result: Awaited<ReturnType<OutreachController['executeDispatchLoop']>>,
    unsentIds: string[],
    storedVenueIds: string[],
    attemptedSet: Set<string>,
  ): Promise<unknown> {
    if (result.stopped && result.sent === 0 && result.skipped.length === 0) {
      // The failing venue was the first one this call handled: no progress, so report it as an error.
      const unsentNames = await getUnsentVenueNames(unsentIds);
      const reason = result.stopped.reason.replace(/\.$/, '');
      return res.status(502).json({
        message: `dispatch paused: ${result.stopped.venueName}: ${reason}. ${unsentIds.length} venue(s) remain unsent; `
          + 'check Gmail Sent for that venue before calling this dispatch again',
        unsentVenues: unsentNames,
      });
    }

    const updatedAttemptedSet = new Set([...attemptedSet, ...result.newlyAttempted]);
    const remaining = storedVenueIds.filter((id) => !updatedAttemptedSet.has(id)).length;
    if (remaining === 0) {
      if (!await updateDispatch(dispatchId, { $set: { status: 'completed' } })) return dispatchUpdateFailed(res, result);
    }

    return res.status(200).json({
      sent: result.sent,
      skipped: result.skipped,
      records: result.records,
      remaining,
      ...(result.stopped ? { stopped: result.stopped } : {}),
    });
  }

  // POST /outreach/batch — send the approved target list (#844). Body:
  // { venueIds[], targetDates, bookingPeriod?, templateType? }. Authz is the
  // door gate above (create or approve may attempt) PLUS the unconditional
  // Gate 1 + Gate 2 dispatch check below — no caller, human or agent, is
  // exempt from it (#1079, D-46). #1080 retired the autoApprove escape hatch
  // that used to run here instead of the gates. Each venue is independently
  // resolved (eligibility + dedup) and sent; failures are collected in
  // `skipped` rather than aborting the batch.
  async sendBatch(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_SEND_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const body = (req.body || {}) as BatchBody;

    if (body.dispatchId !== undefined) {
      if (typeof body.dispatchId !== 'string' || !body.dispatchId.trim()) {
        return res.status(400).json({ message: 'dispatchId must be a non-empty string' });
      }
      return this.sendDispatchBatch(body.dispatchId.trim(), body, req, res);
    }

    if (!Array.isArray(body.venueIds) || body.venueIds.length === 0) {
      return res.status(400).json({ message: 'venueIds (non-empty array) is required' });
    }
    if (!body.targetDates || !body.targetDates.trim()) {
      return res.status(400).json({ message: 'targetDates is required' });
    }
    // #923 — same requirement as sendPitch: one targetWeekend covers the whole batch.
    if (!parseTargetWeekend(body.targetWeekend)) {
      return res.status(400).json({ message: 'targetWeekend {start, end} is required' });
    }

    // Gate 1 & Gate 2 dispatch refusal guard (web-jam-back#1079, D-39, D-40, D-41, D-42, Step 6).
    const approvalCheck = await this.verifyBatchDispatch(body);
    if (!approvalCheck.ok) {
      return res.status(approvalCheck.status).json({ message: approvalCheck.message });
    }

    const actor = resolveActor(req, body);
    // venueName (JaMmusic#1250) — carried on every skipped entry, never
    // omitted, so the report is readable without cross-referencing Mongo
    // ObjectIds by hand.
    const result: { requested: number; sent: number; skipped: { venueId: string; venueName: string; reason: string }[]; records: unknown[] } = {
      requested: body.venueIds.length, sent: 0, skipped: [], records: [],
    };
    const verifiedMap = (approvalCheck as { verifiedRenderings?: Map<string, VerifiedPitchRender> }).verifiedRenderings;
    const sendBody = {
      targetDates: body.targetDates, targetWeekend: body.targetWeekend, bookingPeriod: body.bookingPeriod, cc: body.cc,
      customIntro: body.customIntro, customBody: body.customBody,
    };

    const footerErrors = await this.batchFooterErrors(body.venueIds, body, sendBody, verifiedMap).catch(() => null);
    if (!footerErrors) return res.status(500).json({ message: RENDER_FAILURE });
    if (footerErrors.length > 0) {
      const uniqueErrors = Array.from(new Set(footerErrors));
      return res.status(403).json({
        message: `dispatch refused: ${uniqueErrors.join('; ')}`,
      });
    }

    await this.dispatchBatchItems(body.venueIds, body, sendBody, actor, verifiedMap, approvalCheck.venueApproval || {}, result);
    return res.status(200).json(result);
  }

  // #980 — is `gigDate` within `gigIntervalMonths` of `w` (on EITHER side —
  // the nearest gig, past or future, is what matters, not just upcoming
  // ones)? The boundary is inclusive of "exactly gigIntervalMonths away is
  // fine" (the issue's "≥ gigInterval months from W"), so the excluded
  // window is OPEN (strictly between the bounds, not touching them).
  static isTooCloseToWindow(gigDate: Date, w: Date, gigIntervalMonths: number): boolean {
    const lower = new Date(w); lower.setMonth(lower.getMonth() - gigIntervalMonths);
    const upper = new Date(w); upper.setMonth(upper.getMonth() + gigIntervalMonths);
    const t = gigDate.getTime();
    return t > lower.getTime() && t < upper.getTime();
  }

  // #980/#1036 — generalizes the old #958 SAFETY exclusion (a venue with ANY
  // upcoming linked gig was dropped forever) into a configurable spacing
  // rule: `gigInterval` (months on the venue, default 0 -> 2 months default) is the minimum gap
  // Josh wants between gigs at that venue. For target window `w`, a venue is
  // excluded when ANY of its linked gigs (past or future) falls within
  // `gigInterval` months of `w`. When `gigInterval` is 0 or unset, defaults to
  // DEFAULT_GIG_SPACING_MONTHS (2 months). Custom values > 0 (e.g. 3, 6) are respected.
  // Resolution uses the shared venueId-first/exact-normalized-name rule (never fuzzy —
  // see src/lib/gig-venue-link.ts). `gigs` is fetched ONCE by the caller (no
  // per-venue query/N+1) and the spacing math runs in memory over that one
  // fetched set, grouped by venueId.
  static excludeUpcomingGigVenues(
    venues: (LinkableVenue & { gigInterval?: number })[],
    gigs: LinkableGig[],
    w: Date,
  ): LinkableVenue[] {
    const groups = groupGigsByVenue(gigs, venues);
    return venues.filter((v) => {
      const rawInterval = Number(v.gigInterval);
      const gigIntervalMonths = rawInterval > 0 ? rawInterval : DEFAULT_GIG_SPACING_MONTHS;
      const linked = groups.get(String(v._id)) || [];
      return !linked.some((g) => g.datetime && !Number.isNaN(new Date(g.datetime as string).getTime())
        && OutreachController.isTooCloseToWindow(new Date(g.datetime as string), w, gigIntervalMonths));
    });
  }

  // #980 — average days/month, used only for the display-only
  // nearestGigMonthsAway figure in buildCandidateReason below (never for the
  // isTooCloseToWindow eligibility math above, which uses real
  // calendar-month arithmetic via setMonth).
  static readonly MS_PER_MONTH = 30.4368 * 24 * 60 * 60 * 1000;

  // #980/#1036 — build the per-venue "why did this qualify" context for JaM#1238.
  // `linkedGigs` is this one venue's slice of the single batch-fetched gig
  // set (already grouped by the caller — no extra query). Every candidate
  // passed here already cleared the eligibility + spacing checks; this is
  // display context only, never a second gate.
  static buildCandidateReason(
    venue: Record<string, unknown> & { gigInterval?: number; resumeBooking?: unknown },
    linkedGigs: LinkableGig[],
    w: Date,
  ): CandidateReason {
    const validGigs = linkedGigs.filter((g) => g.datetime && !Number.isNaN(new Date(g.datetime as string).getTime()));
    const now = Date.now();
    const pastGigs = validGigs.filter((g) => new Date(g.datetime as string).getTime() < now);
    const lastGig = pastGigs.reduce<LinkableGig | null>((latest, g) => {
      if (!latest) return g;
      return new Date(g.datetime as string).getTime() > new Date(latest.datetime as string).getTime() ? g : latest;
    }, null);
    const rawInterval = Number(venue.gigInterval);
    const gigIntervalMonths = rawInterval > 0 ? rawInterval : DEFAULT_GIG_SPACING_MONTHS;
    const distancesInMonths = validGigs.map(
      (g) => Math.abs(new Date(g.datetime as string).getTime() - w.getTime()) / OutreachController.MS_PER_MONTH,
    );
    const nearestGigMonthsAway = distancesInMonths.length
      ? Math.round(Math.min(...distancesInMonths) * 10) / 10
      : null;
    let spacingNote: string;
    if (nearestGigMonthsAway === null) spacingNote = 'no gigs yet';
    else spacingNote = `clear — nearest gig ~${nearestGigMonthsAway} mo away`;
    const resumeBooking = venue.resumeBooking ? new Date(venue.resumeBooking as string) : null;
    const resumeBookingExpired = !!(resumeBooking && !Number.isNaN(resumeBooking.getTime()) && resumeBooking.getTime() <= now);
    return {
      lastGigDate: lastGig ? new Date(lastGig.datetime as string).toISOString() : null,
      gigIntervalMonths,
      nearestGigMonthsAway,
      spacingNote,
      resumeBookingExpired,
    };
  }

  // #958 — weekend awareness: every linked-or-unlinked gig (any venue) whose
  // datetime falls inside the requested target weekend, so the UI can warn
  // "you already have a gig that weekend" while curating a candidate list for
  // it. Independent of excludeUpcomingGigVenues above, which only hides the
  // SPECIFIC venue that's already booked — this surfaces Josh's whole
  // schedule for the window regardless of which venue.
  static gigsInWeekend(gigs: LinkableGig[], tw: TargetWeekend): LinkableGig[] {
    return gigs.filter((g) => {
      if (!g.datetime) return false;
      const t = new Date(g.datetime as string).getTime();
      return t >= tw.start.getTime() && t <= tw.end.getTime();
    });
  }

  // GET /outreach/candidates — propose the target list (#844/#980/#995/#1036): a
  // venue is a candidate for target window W iff `outreachEligible = GO` AND
  // a valid primary email AND not archived AND no active `resumeBooking`
  // cooldown (unset, or a date already in the past, relative to NOW) AND no
  // active `bookedThrough` (unset, or already before W's START — #995: a
  // "calendar full through" date is compared against the window being
  // pitched, not today) AND — the excludeUpcomingGigVenues spacing check
  // below — (every linked gig at that venue is ≥ `gigInterval` months from W,
  // defaulting to 2 months when gigInterval is 0 or unset), and open to a pitch
  // under the shared policy for an OVERLAPPING targetWeekend. #898: the
  // targetWeekend filter is date-range aware (matching the dedup guard's overlap
  // semantics) rather than the old targetDates string filter. Read-only.
  // Optional query:
  //   • targetWeekend {start, end} (bracket-notation query params, e.g.
  //     ?targetWeekend[start]=...&targetWeekend[end]=...) or fallback targetDates
  //     string (e.g. ?targetDates=2026-10-16 to 2026-10-18) — W for both the
  //     dedup-overlap check and the gigInterval spacing check. When omitted,
  //     W defaults to "now" for spacing purposes and the response stays the plain
  //     candidates array (back-compat); when given, the response is `{ candidates, weekendGigs }`
  //     (weekendGigs = #958's weekend-awareness surfacing).
  //   • cities=City1,City2,... (comma-separated, #980) — AND'd with every
  //     other criterion; omitted/empty = all cities (back-compat).
  // Every returned candidate carries a `reason` object (buildCandidateReason,
  // #980/JaMmusic#1238) — lastGigDate, gigIntervalMonths,
  // nearestGigMonthsAway, a human-readable spacingNote, and
  // resumeBookingExpired — so the Find-Eligible UI can show why each venue
  // qualified without re-deriving eligibility client-side.
  async getCandidates(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });

    const query = (req.query || {}) as { targetWeekend?: RawTargetWeekend; targetDates?: string; cities?: string };
    const radius = candidateRadiusFilter(query);
    if (radius.error) return res.status(400).json({ message: radius.error });
    const { tw, error: twError } = resolveCandidateWeekend(query);
    if (twError) return res.status(400).json({ message: twError });
    const now = new Date();
    const w = tw ? tw.start : now;
    const cities = (query.cities || '').split(',').map((s) => s.trim()).filter(Boolean);

    let venues: { _id?: unknown }[];
    try {
      // #980 — doNotContact is gone (folded into outreachEligible, the SOLE
      // permanent stop/go gate). #974 — the email clause is format-checked
      // ($regex EMAIL_RE), not just non-empty ($nin): a venue with no VALID
      // primary email is not sendable, so it must never be offered as a
      // candidate. #980 — resumeBooking is an active cooldown only when set
      // to a date strictly in the future; unset or in the past never blocks
      // (compared against `now` — "don't contact until" is a today check).
      const filter: Record<string, unknown> = {
        outreachEligible: true,
        status: { $ne: 'archived' },
        email: { $nin: [null, ''], $regex: EMAIL_RE },
        $or: [
          { resumeBooking: { $exists: false } },
          { resumeBooking: null },
          { resumeBooking: { $lte: now } },
        ],
        // #995 — bookedThrough is a SEPARATE fact from resumeBooking ("their
        // calendar is full through this date", not "don't contact them"), so
        // it blocks on its OWN condition rather than folding into the $or
        // above, compared against `w` (the target window's START, not
        // `now`) — a venue booked solid through 2026 is still a valid
        // candidate for a Jan 2027 window pitched today. Kept as a separate
        // top-level $and (rather than merging into the resumeBooking $or
        // above) so this clause is independently testable/readable and
        // resumeBooking's own query shape stays untouched (#980, non-goal:
        // no change to resumeBooking semantics or comparisons). Unset or
        // null never blocks; both fields unset/null reproduces today's
        // exact behavior.
        $and: [
          {
            $or: [
              { bookedThrough: { $exists: false } },
              { bookedThrough: null },
              { bookedThrough: { $lt: w } },
            ],
          },
        ],
      };
      // #980 — optional city filter, AND'd with everything above.
      if (cities.length) filter.city = { $in: cities };
      // Stored exact pins only; MongoDB excludes venues without a location.
      if (radius.location) filter.location = radius.location;
      venues = await venueModel.find(filter);
    } catch {
      return res.status(500).json({ message: 'Candidate venues could not be listed.' });
    }

    let states: Map<string, PitchEligibility>;
    try {
      states = await this.pitchStatesForWeekend(venues.map((venue) => String(venue._id)), tw);
    } catch {
      return res.status(500).json({ message: 'Pitch history for candidate venues could not be checked.' });
    }
    let candidates = venues.filter((v) => states.get(String(v._id))?.open);

    // #958/#980 — one extra gig query total (not per-venue): feeds both the
    // gigInterval spacing check (always applied) and, when a targetWeekend
    // was requested, the weekendGigs surfacing below.
    let gigs: LinkableGig[];
    try {
      gigs = await gigModel.find(JOSH_GIGS_FILTER) as unknown as LinkableGig[];
    } catch {
      return res.status(500).json({ message: 'Gigs for candidate venues could not be checked.' });
    }
    candidates = OutreachController.excludeUpcomingGigVenues(
      candidates as unknown as (LinkableVenue & { gigInterval?: number })[],
      gigs,
      w,
    ) as unknown as { _id?: unknown }[];

    // #980 — attach the "why did this qualify" context (JaM#1238) per
    // candidate, grouped from the same batch-fetched gig set (no extra query).
    const gigGroups = groupGigsByVenue(gigs, candidates as unknown as LinkableVenue[]);
    const withReason = candidates.map((v) => ({
      ...v,
      lastPitchDate: states.get(String(v._id))?.lastPitchAt == null
        ? null : new Date(states.get(String(v._id))!.lastPitchAt!).toISOString(),
      reason: OutreachController.buildCandidateReason(
        v as Record<string, unknown>,
        gigGroups.get(String(v._id)) || [],
        w,
      ),
    }));

    if (!tw) return res.status(200).json(withReason);
    const weekendGigs = OutreachController.gigsInWeekend(gigs, tw);
    return res.status(200).json({ candidates: withReason, weekendGigs });
  }

  private renderPreviewPitch(
    venue: VenueDoc,
    template: TemplateDoc,
    q: { targetDates?: string; bookingPeriod?: string; customIntro?: string; customBody?: string },
    nextGigDate?: string,
    firstPitchDate?: string,
  ): { subject: string; html: string } {
    return buildPitchEmail(venue, template, {
      targetDates: q.targetDates, bookingPeriod: q.bookingPeriod, customIntro: q.customIntro, customBody: q.customBody, nextGigDate, firstPitchDate,
    } as SendBody);
  }

  private async previewBatchVenues(
    ids: string[],
    q: Pick<SendBody, 'templateType' | 'targetDates' | 'targetWeekend' | 'bookingPeriod' | 'customIntro' | 'customBody'>,
  ): Promise<{ results: { venueId: string; venueName: string; subject: string; body: string }[]; footerErrors: string[] }> {
    const results: { venueId: string; venueName: string; subject: string; body: string }[] = [];
    const footerErrors: string[] = [];
    for (const venueId of ids) {
      if (!mongoose.Types.ObjectId.isValid(venueId)) continue; // skip invalid ids
      // eslint-disable-next-line no-await-in-loop
      const ctx = await this.resolvePitch(
        { ...q, venueId },
        { skipDedup: true, requireEligible: false },
      );
      if (ctx.error) continue; // skip unresolvable venues
      const { venue, template } = ctx as Required<PitchContext>;
      try {
        const { subject, html } = this.renderPreviewPitch(venue, template, q, ctx.nextGigDate, ctx.firstPitchDate);
        results.push({ venueId, venueName: venue.name || '', subject, body: html });
      } catch (e) {
        if (!(e instanceof MissingFooterError)) throw e;
        footerErrors.push(e.message);
      }
    }
    return { results, footerErrors };
  }

  // GET /outreach/preview — render the exact email a venue would get, WITHOUT
  // sending and WITHOUT requiring eligibility, so the approval UI can show Josh
  // the real copy while he curates the list.
  //
  // Supports two query shapes:
  //   • venueIds=id1,id2,... (plural, comma-separated) — BATCH form used by the
  //     AdminOutreach page (#1149). Returns an ARRAY of { venueId, venueName,
  //     subject, body }, one per resolvable id. Invalid or unresolvable ids are
  //     silently skipped so the page always gets a usable partial-or-full list.
  //   • venueId=id (singular) — single-venue back-compat form; returns a single
  //     { to, cc, subject, html } object (pre-#1149 contract, kept for any
  //     existing single-venue callers such as the #1133 stage editor).
  async previewByVenue(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const { targetWeekend: rawWeekend, ...rest } = (req.query || {}) as {
      venueId?: string; venueIds?: string; templateType?: string; targetDates?: string; targetWeekend?: unknown;
      bookingPeriod?: string; customIntro?: string; customBody?: string;
    };
    // An explicit weekend decides the pitch history; the readable targetDates
    // label stays the text in the email. A malformed explicit weekend is refused
    // rather than silently replaced by the label (web-jam-back#1299).
    const explicitWeekend = rawWeekend === undefined ? undefined : parseExplicitWeekend(rawWeekend);
    if (explicitWeekend === null) {
      return res.status(400).json({ message: 'targetWeekend must be a date range such as 2027-04-02 to 2027-04-04' });
    }
    const q = { ...rest, ...(explicitWeekend ? { targetWeekend: explicitWeekend } : {}) };

    // BATCH form: venueIds (plural, comma-separated) → array of preview objects.
    if (q.venueIds) {
      const ids = q.venueIds.split(',').map((s) => s.trim()).filter(Boolean);
      const previews = await this.previewBatchVenues(ids, q).catch(() => null);
      if (!previews) return res.status(500).json({ message: RENDER_FAILURE });
      const { results, footerErrors } = previews;
      if (footerErrors.length > 0) {
        const uniqueErrors = Array.from(new Set(footerErrors));
        return res.status(400).json({ message: uniqueErrors.join('; ') });
      }
      return res.status(200).json(results);
    }

    // SINGLE form (back-compat): venueId (singular) → single { to, cc, subject, html }.
    if (!q.venueId || !mongoose.Types.ObjectId.isValid(q.venueId)) return res.status(400).json({ message: 'valid venueId is required' });
    const ctx = await this.resolvePitch(
      { ...q, venueId: q.venueId },
      { skipDedup: true, requireEligible: false },
    );
    if (ctx.error) return res.status(ctx.error.status).json({ message: ctx.error.message });
    const { venue, template } = ctx as Required<PitchContext>;
    try {
      const { subject, html } = this.renderPreviewPitch(venue, template, q, ctx.nextGigDate, ctx.firstPitchDate);
      return res.status(200).json({ to: venue.email, cc: PITCH_CC, subject, html });
    } catch (e) {
      if (e instanceof MissingFooterError) return res.status(400).json({ message: e.message });
      return res.status(500).json({ message: RENDER_FAILURE });
    }
  }

  // Is a bounce item still pending? (#825 option B, decision 2026-07-02 — bounce
  // items AUTO-CLEAR from venue state; there is no dismiss button.) A bounce
  // stays in the queue only while its venue still needs attention: it drops out
  // once the venue is archived, re-vetted, or deleted. A venue-lookup failure
  // keeps the item pending — never hide an unresolved bounce because of a
  // transient read error.
  //
  // #974 — "re-vetted" used to mean `contactVerified: true` (a dedicated
  // manual flag, now dropped — a valid present email IS the verification).
  // recordBounce above already flips outreachEligible:false the moment a
  // bounce lands, and Josh (or an agent) already has to flip it back true to
  // put the venue back in the outreach pool at all (the outreachEligible
  // gate) — so reusing that existing signal here means fixing the address and
  // re-vetting the venue is the SAME action that clears the bounce item, with
  // no new field needed.
  async isBounceStillPending(venueId: string): Promise<boolean> { // eslint-disable-line class-methods-use-this
    let venue: VenueDoc | null;
    try { venue = await venueModel.findById(venueId) as unknown as VenueDoc | null; } catch { return true; }
    if (!venue || venue.status === 'archived') return false;
    return !venue.outreachEligible;
  }

  // GET /outreach/replies/pending — the AdminVenues "replies to review" queue:
  // replied records that carry an unreviewed AI suggestion, PLUS bounce records
  // (#825 auto-flag; replyKind: 'bounce') whose venue still needs attention —
  // the JaMmusic UI (#1162) renders those as "bounced — needs new email". A
  // bounce item carries no suggestion and needs no apply-suggestion step; it's
  // surfaced here purely so Josh can see it and go fix the venue's address, and
  // it auto-clears once he does (isBounceStillPending above).
  async listPendingReplies(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    let records: Record<string, unknown>[];
    try {
      records = await this.model.find({
        $or: [
          { status: 'replied', suggestion: { $ne: null }, 'suggestion.reviewed': { $ne: true } },
          { replyKind: 'bounce' },
        ],
      });
    } catch {
      return res.status(500).json({ message: 'Pending outreach replies could not be listed.' });
    }
    const pending: Record<string, unknown>[] = [];
    for (const r of records) {
      if (r.replyKind !== 'bounce') { pending.push(r); continue; }
      // eslint-disable-next-line no-await-in-loop
      if (await this.isBounceStillPending(String(r.venueId))) pending.push(r);
    }
    return res.status(200).json(pending);
  }

  // Write a reply suggestion's values (Josh's edited body values win, else the
  // AI's proposed ones) onto the venue. Returns an error envelope to relay, or
  // null on success. Split out of applySuggestion to keep its branching simple.
  //
  // #1059 — `interested`/`proposedInterested` handling dropped along with the
  // venue field itself (see classify-reply.ts).
  async writeSuggestedVenue(
    o: OutreachDoc,
    suggestion: { proposedBookingStatus?: string },
    body: { bookingStatus?: string },
    actor: string,
  ): Promise<AuthzError | null> { // eslint-disable-line class-methods-use-this
    const bookingStatus = body.bookingStatus !== undefined ? body.bookingStatus : suggestion.proposedBookingStatus;
    if (bookingStatus !== undefined && OUTREACH_BOOKING_STATUSES.indexOf(bookingStatus) === -1) {
      return { status: 400, message: 'bookingStatus not valid' };
    }
    const venueUpdate: Record<string, unknown> = { lastModifiedBy: actor };
    if (bookingStatus !== undefined && bookingStatus !== null) venueUpdate.bookingStatus = bookingStatus;
    if (Object.keys(venueUpdate).length === 1) return null;
    try { await venueModel.findByIdAndUpdate(String(o.venueId), venueUpdate); } catch {
      return { status: 500, message: 'The suggested venue changes could not be saved.' };
    }
    return null;
  }

  // Re-open a record whose detected "reply" wasn't a real venue reply (false
  // positive or auto-responder): revert to `sent`, restore the legacy date
  // from its step/sentAt, and clear the reply fields.
  // The record drops out of the review queue because it's no longer `replied`.
  async reopenOutreach(id: string, o: OutreachDoc, actor: string, res: Response): Promise<unknown> {
    const update = {
      status: 'sent',
      nextTouchDue: nextTouchDueAfter(o.step || 1, new Date(o.sentAt || Date.now())),
      repliedAt: null,
      replySnippet: null,
      suggestion: null,
      lastModifiedBy: actor,
    };
    let updated;
    try { updated = await this.model.findByIdAndUpdate(id, update); } catch {
      return res.status(500).json({ message: 'The outreach record could not be reopened.' });
    }
    return res.status(200).json(updated);
  }

  // POST /outreach/:id/apply-suggestion — Josh's review of a detected reply.
  // Default: writes the venue's bookingStatus (from the edited body, else the
  // suggestion's proposed value) and marks the suggestion reviewed so it
  // leaves the queue. `dismiss: true` reviews WITHOUT writing the venue.
  // `reopen: true` reverts a false-positive back to `sent`.
  // The apply path is the ONLY one that turns an AI suggestion into a venue
  // write — guarded by venue:edit, never automatic.
  async applySuggestion(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, ['venue:edit']);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Update id is invalid' });
    }
    const body = (req.body || {}) as {
      bookingStatus?: string; dismiss?: boolean; reopen?: boolean; actor?: string;
    };
    let o: OutreachDoc | null;
    try { o = await this.model.findById(req.params.id) as unknown as OutreachDoc | null; } catch {
      return res.status(500).json({ message: RECORD_READ_FAILED });
    }
    if (!o) return res.status(400).json({ message: 'Id Not Found' });
    const actor = resolveActor(req, body);

    if (body.reopen) return this.reopenOutreach(req.params.id, o, actor, res);

    const suggestion = (o as { suggestion?: { proposedBookingStatus?: string } }).suggestion;
    if (!suggestion) return res.status(400).json({ message: 'no suggestion to apply' });

    if (!body.dismiss) {
      const writeErr = await this.writeSuggestedVenue(o, suggestion, body, actor);
      if (writeErr) return res.status(writeErr.status).json({ message: writeErr.message });
    }

    let updated;
    try {
      updated = await this.model.findByIdAndUpdate(req.params.id, { 'suggestion.reviewed': true, lastModifiedBy: actor });
    } catch {
      return res.status(500).json({ message: 'The suggestion could not be marked as reviewed.' });
    }
    return res.status(200).json(updated);
  }

  // POST /outreach/report — save or update an outreach HTML run report (web-jam-back#1052).
  // Anyone can read a stored page, so one that holds private venue notes, or that cannot be
  // checked for them, is refused before the stored report is touched (web-jam-back#1314).
  async saveReport(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_SEND_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const {
      weekend, title, htmlContent, candidatesCount, dispatchedCount, metadata, publishToken,
    } = (req.body || {}) as {
      weekend?: string;
      title?: string;
      htmlContent?: string;
      candidatesCount?: number;
      dispatchedCount?: number;
      metadata?: Record<string, unknown>;
      publishToken?: unknown;
    };
    if (!weekend || typeof weekend !== 'string' || !weekend.trim()) {
      return res.status(400).json({ message: 'weekend is required' });
    }
    if (!htmlContent || typeof htmlContent !== 'string' || !htmlContent.trim()) {
      return res.status(400).json({ message: 'htmlContent is required' });
    }
    if (publishToken !== undefined && typeof publishToken !== 'string') {
      return res.status(400).json({ message: 'publishToken must be a string' });
    }
    const trimmedWeekend = weekend.trim();
    const reportTitle = (title && typeof title === 'string' && title.trim())
      ? title.trim()
      : `Outreach Report - ${trimmedWeekend}`;
    const docData = {
      weekend: trimmedWeekend,
      title: reportTitle,
      htmlContent,
      candidatesCount: typeof candidatesCount === 'number' ? candidatesCount : 0,
      dispatchedCount: typeof dispatchedCount === 'number' ? dispatchedCount : 0,
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
      // Omitted or blank clears the token, so any overwrite invalidates earlier tokened links.
      publishToken: publishToken?.trim() || null,
    };
    try {
      const page = cleanReportHtml(htmlContent);
      if (page.status === 'cleaned') return res.status(400).json({ message: 'htmlContent holds private venue notes' });
      if (page.status === 'unreadable') {
        return res.status(400).json({ message: `htmlContent cannot be checked for private venue notes (${page.problem})` });
      }
      const existing = await outreachReportModel.findOne({ weekend: trimmedWeekend }) as { _id?: unknown } | null;
      let saved;
      if (existing && existing._id) {
        saved = await outreachReportModel.findByIdAndUpdate(String(existing._id), docData);
      } else {
        saved = await outreachReportModel.create(docData);
      }
      return res.status(existing ? 200 : 201).json(saved);
    } catch {
      // A failed check or write may hold page or database text, so neither is passed on.
      return res.status(500).json({ message: 'This outreach report could not be saved' });
    }
  }

  // GET /outreach/report — administrator-only index of the stored run
  // reports (web-jam-back#1084, D-52/D-53). Every record without
  // `htmlContent`, newest-updated first. The index is a view over the
  // OutreachReport collection and holds no record of its own — see
  // outreachReportModel.listIndex.
  async listReports(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorizeAdmin(req);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    try {
      const records = await outreachReportModel.listIndex();
      return res.status(200).json(records);
    } catch {
      return res.status(500).json({ message: 'Outreach reports could not be listed.' });
    }
  }

  // GET /outreach/table-sort.js — static first-party table sorting and interaction script (web-jam-back#1055).
  getTableSortScript(_req: Request, res: Response): unknown {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(200).send(TABLE_SORT_JS);
  }

  // GET /outreach/report/:weekend — public HTML report serving endpoint (web-jam-back#1052).
  // 404 means no report document exists. A stale v gets 410 before the page is read. A report stored
  // with private venue notes is served without them. One whose page is missing, not text or cannot be
  // checked is withheld as an uncached 503 and left in the database for repair (web-jam-back#1314).
  async getReport(req: Request, res: Response): Promise<unknown> {
    const { weekend } = req.params;
    if (!weekend || typeof weekend !== 'string' || !weekend.trim()) {
      return res.status(400).json({ message: 'weekend parameter is required' });
    }
    const trimmedWeekend = weekend.trim();
    try {
      const doc = await outreachReportModel.findOne({ weekend: trimmedWeekend }) as
        { htmlContent?: unknown; publishToken?: string | null } | null;
      if (!doc) {
        return res.status(404).json({ message: `Outreach report for weekend '${trimmedWeekend}' not found` });
      }
      const v = req.query?.v;
      if (v !== undefined && !publishTokenMatches(v, doc.publishToken)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(410).send(replacedReportHtml(trimmedWeekend));
      }
      // The document is read without casting, so its page may be missing, null or not text at all.
      const page = typeof doc.htmlContent === 'string' ? cleanReportHtml(doc.htmlContent) : null;
      if (!page || page.status === 'unreadable') {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).json({ message: 'This outreach report is temporarily unavailable' });
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).send(page.html);
    } catch {
      // Anyone can call this route, so database and page text stay out of the answer.
      return res.status(500).json({ message: 'This outreach report could not be read' });
    }
  }

  // DELETE /outreach/report/:weekend — hard delete HTML report on gig booking or takedown (web-jam-back#1052).
  async deleteReport(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const { weekend } = req.params;
    if (!weekend || typeof weekend !== 'string' || !weekend.trim()) {
      return res.status(400).json({ message: 'weekend parameter is required' });
    }
    const trimmedWeekend = weekend.trim();
    try {
      const deleted = await outreachReportModel.findOneAndDelete({ weekend: trimmedWeekend });
      if (!deleted) {
        return res.status(404).json({ message: `Outreach report for weekend '${trimmedWeekend}' not found` });
      }
      return res.status(200).json({ message: `Outreach report for weekend '${trimmedWeekend}' deleted successfully` });
    } catch {
      return res.status(500).json({ message: 'The outreach report could not be deleted.' });
    }
  }

  // POST /outreach/approval/venue-set (and /approval/gate1) — Gate 1 venue-set approval (web-jam-back#1078).
  async recordVenueApproval(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_SEND_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const body = (req.body || {}) as Record<string, unknown>;
    const vResult = validateVenueIds(body.venueIds);
    if ('error' in vResult) return res.status(400).json({ message: vResult.error });
    // Omitting activeVenueIds keeps the whole set as the run, as before (web-jam-back#1299).
    const activeIds = body.activeVenueIds ?? vResult.venueIds;
    if (!isUniqueSubset(activeIds, vResult.venueIds) || (activeIds as string[]).length === 0) {
      return res.status(400).json({ message: 'activeVenueIds must be a non-empty unique subset of venueIds' });
    }
    const renewedIds = body.reapproveVenueIds ?? [];
    if (!isUniqueSubset(renewedIds, activeIds as string[])) {
      return res.status(400).json({ message: 'reapproveVenueIds must be a unique subset of activeVenueIds' });
    }
    const expected = body.expectedRevision;
    if (expected !== undefined && expected !== null && (typeof expected !== 'string' || !expected.trim())) {
      return res.status(400).json({ message: 'expectedRevision must be the revision string that was read, or null' });
    }

    const bResult = resolveBatchIdentification(body);
    if ('error' in bResult) return res.status(400).json({ message: bResult.error });

    const approver = resolveApprover(req, body);
    if (!approver) return res.status(400).json({ message: 'approver is required' });

    const docData = { ...buildVenueApprovalDoc(bResult, vResult.venueIds, approver, body), activeVenueIds: activeIds };
    try {
      const claimed = typeof expected === 'string' ? expected.trim() : expected;
      const { status, doc } = await upsertVenueApproval(docData, renewedIds as string[], claimed as string | null | undefined);
      return res.status(status).json(doc);
    } catch (e) {
      if (e instanceof VenueApprovalRevisionError) return res.status(400).json({ message: e.message });
      if (e instanceof VenueApprovalConflictError) return res.status(409).json({ message: e.message });
      return res.status(500).json({ message: 'The Gate 1 venue approval could not be saved.' });
    }
  }

  // GET /outreach/approval/venue-set/:batchId (and /approval/gate1/:batchId) — read back Gate 1 approval (#1078).
  async getVenueApproval(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const rawBatchId = req.params.batchId || (req.query.batchId as string) || (req.query.weekend as string);
    if (!rawBatchId || typeof rawBatchId !== 'string' || !rawBatchId.trim()) {
      return res.status(400).json({ message: 'batchId parameter is required' });
    }
    const batchId = rawBatchId.trim();
    try {
      const doc = await outreachVenueApprovalModel.findOne({
        $or: [{ batchId }, { weekend: batchId }],
      });
      if (!doc) {
        return res.status(404).json({ message: `Gate 1 venue-set approval for batch '${batchId}' not found` });
      }
      return res.status(200).json(doc);
    } catch {
      return res.status(500).json({ message: GATE_ONE_READ_FAILURE });
    }
  }

  // Gate 2 binds copy to the Gate 1 revision it was reviewed against
  // (web-jam-back#1299). The Gate 1 lookup must succeed: a failed lookup refuses
  // the write rather than recording copy against an unknown venue approval. A
  // legacy Gate 1 record with no revision keeps the earlier, unbound behaviour.
  async bindDraftApprovalToRun(
    bResult: { batchId: string; weekend?: string },
    fingerprints: DraftFingerprintItem[],
    rawRevision: unknown,
  ): Promise<{ revision: string | null } | { status: number; message: string }> {
    if (rawRevision !== undefined && rawRevision !== null && (typeof rawRevision !== 'string' || !rawRevision.trim())) {
      return { status: 400, message: 'venueApprovalRevision must be the Gate 1 revision string that was read' };
    }
    let venueApproval: Record<string, unknown> | null;
    try {
      venueApproval = await this.getVenueSetApproval(bResult.batchId, bResult.weekend);
    } catch {
      return { status: 500, message: GATE_ONE_READ_FAILURE };
    }
    const current = storedRevision(venueApproval, 'revision');
    if (rawRevision === undefined && venueApproval?.revisionRequired === true) {
      return {
        status: 400,
        message: `venueApprovalRevision is required, because batch '${bResult.batchId}' was approved by a client that sends revisions`,
      };
    }
    // A client released before run revisions omits the field; until both updated
    // clients are deployed, copy for a run it opened is bound to the revision current now.
    let expected: string | null = null;
    if (rawRevision === undefined) expected = current;
    else if (typeof rawRevision === 'string') expected = rawRevision.trim();
    if (current === null && expected === null) return { revision: null };
    if (!venueApproval) {
      return { status: 409, message: `no Gate 1 venue approval exists for batch '${bResult.batchId}'; approve the venues first` };
    }
    if (current !== expected) return { status: 409, message: venueApprovalConflict(venueApproval).message };
    const run = new Set(runVenueIds(venueApproval));
    const outside = fingerprints.filter((item) => !run.has(item.venueId)).map((item) => item.venueId);
    if (outside.length) {
      return { status: 400, message: `draftFingerprints name venues outside this run's approved list: ${outside.join(', ')}` };
    }
    return { revision: current };
  }

  // POST /outreach/approval/draft-fingerprints (and /approval/gate2) — Gate 2 draft copy approval (#1078).
  async recordDraftApproval(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_SEND_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const body = (req.body || {}) as Record<string, unknown>;
    const fpResult = normalizeDraftFingerprints(body);
    if ('error' in fpResult) return res.status(400).json({ message: fpResult.error });

    const bResult = resolveBatchIdentification(body);
    if ('error' in bResult) return res.status(400).json({ message: bResult.error });

    const approver = resolveApprover(req, body);
    if (!approver) return res.status(400).json({ message: 'approver is required' });

    const binding = await this.bindDraftApprovalToRun(bResult, fpResult.fingerprints, body.venueApprovalRevision);
    if ('status' in binding) return res.status(binding.status).json({ message: binding.message });

    const docData = {
      ...buildDraftApprovalDoc(bResult, fpResult.fingerprints, approver, body),
      ...(binding.revision ? { venueApprovalRevision: binding.revision } : {}),
    };
    try {
      const query = { $or: [{ batchId: bResult.batchId }, ...(bResult.weekend ? [{ weekend: bResult.weekend }] : [])] };
      const currentGate1Revision = async () => storedRevision(await this.getVenueSetApproval(bResult.batchId, bResult.weekend), 'revision');
      const { status, doc } = await upsertDraftApproval(query, docData, currentGate1Revision);
      return res.status(status).json(doc);
    } catch (e) {
      if (e instanceof DraftApprovalConflictError) return res.status(409).json({ message: e.message });
      return res.status(500).json({ message: 'The Gate 2 draft approval could not be saved.' });
    }
  }

  // GET /outreach/approval/draft-fingerprints/:batchId (and /approval/gate2/:batchId) — read back Gate 2 (#1078).
  async getDraftApproval(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const rawBatchId = req.params.batchId || (req.query.batchId as string) || (req.query.weekend as string);
    if (!rawBatchId || typeof rawBatchId !== 'string' || !rawBatchId.trim()) {
      return res.status(400).json({ message: 'batchId parameter is required' });
    }
    const batchId = rawBatchId.trim();
    try {
      const doc = await outreachDraftApprovalModel.findOne({
        $or: [{ batchId }, { weekend: batchId }],
      });
      if (!doc) {
        return res.status(404).json({ message: `Gate 2 draft fingerprint approval for batch '${batchId}' not found` });
      }
      return res.status(200).json(doc);
    } catch {
      return res.status(500).json({ message: 'The Gate 2 draft approval could not be read.' });
    }
  }

  // GET /outreach/approval/:batchId — read back both Gate 1 and Gate 2 approvals for a batch (web-jam-back#1078).
  async getBatchApproval(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, OUTREACH_ANY_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    const rawBatchId = req.params.batchId || (req.query.batchId as string) || (req.query.weekend as string);
    if (!rawBatchId || typeof rawBatchId !== 'string' || !rawBatchId.trim()) {
      return res.status(400).json({ message: 'batchId parameter is required' });
    }
    const batchId = rawBatchId.trim();
    try {
      const [venueApproval, draftApproval] = await Promise.all([
        outreachVenueApprovalModel.findOne({ $or: [{ batchId }, { weekend: batchId }] }),
        outreachDraftApprovalModel.findOne({ $or: [{ batchId }, { weekend: batchId }] }),
      ]);
      if (!venueApproval && !draftApproval) {
        return res.status(404).json({ message: `No approval records found for batch '${batchId}'` });
      }
      return res.status(200).json({
        batchId,
        gate1: venueApproval || null,
        gate2: draftApproval || null,
        venueApproval: venueApproval || null,
        draftApproval: draftApproval || null,
        complete: Boolean(venueApproval && draftApproval),
      });
    } catch {
      return res.status(500).json({ message: APPROVAL_FAILURE });
    }
  }

  // Model helper methods for internal server-side use (#1079 dispatch refusal):
  async getVenueSetApproval(batchId: string, weekend?: string): Promise<Record<string, unknown> | null> {
    const exact = await outreachVenueApprovalModel.findOne({ batchId });
    if (exact) return exact;

    const orClauses: Record<string, unknown>[] = [{ weekend: batchId }];
    if (weekend && weekend !== batchId) {
      orClauses.push({ weekend }, { batchId: weekend });
    }
    const query = { $or: orClauses };
    const model = outreachVenueApprovalModel as unknown as ApprovalModelWithLatest;
    return model.findLatestOne(query, { createdAt: -1, _id: -1 });
  }

  async getDraftFingerprintsApproval(batchId: string, weekend?: string): Promise<Record<string, unknown> | null> {
    const exact = await outreachDraftApprovalModel.findOne({ batchId });
    if (exact) return exact;

    const orClauses: Record<string, unknown>[] = [{ weekend: batchId }];
    if (weekend && weekend !== batchId) {
      orClauses.push({ weekend }, { batchId: weekend });
    }
    const query = { $or: orClauses };
    const model = outreachDraftApprovalModel as unknown as ApprovalModelWithLatest;
    return model.findLatestOne(query, { createdAt: -1, _id: -1 });
  }

  // requireEligible: the whole-batch check also refuses a venue whose record is
  // no longer eligible (web-jam-back#1299); a send call skips such a venue instead.
  async verifyVenueRenderedCopy(
    venueId: string,
    expectedFingerprint: string,
    body: BatchBody,
    requireEligible = false,
  ): Promise<{ ok: true; verified: VerifiedPitchRender } | { ok: false; status: number; message: string; footerError?: string }> {
    const sendBody = {
      targetDates: body.targetDates,
      targetWeekend: body.targetWeekend,
      bookingPeriod: body.bookingPeriod,
      ...customSlotsForVenue(body, venueId),
    };
    const ctx = await this.resolvePitch(
      { venueId, templateType: body.templateType, ...sendBody },
      { skipDedup: true, requireEligible },
    );
    if (ctx.error) {
      if (ctx.error.status === 500) {
        return {
          ok: false,
          status: 500,
          message: `dispatch refused: re-rendering draft failed for venue '${venueId}': ${ctx.error.message}`,
        };
      }
      return {
        ok: false,
        status: 403,
        message: `dispatch refused: cannot render draft for venue '${venueId}' (${ctx.error.venueName || UNKNOWN_VENUE_NAME}): ${ctx.error.message}`,
      };
    }
    const { venue, template, type } = ctx as Required<PitchContext>;
    let rendered: { subject: string; html: string; attachments: { filename: string; path: string; cid: string }[] };
    try {
      rendered = buildPitchEmail(venue, template, withPitchDates(sendBody as SendBody, ctx.nextGigDate, ctx.firstPitchDate));
    } catch (e) {
      // Only a missing footer is a refusal; any other render error propagates to
      // verifyBatchRenderings' indeterminate (500, fails closed) branch.
      if (!(e instanceof MissingFooterError)) throw e;
      return {
        ok: false,
        status: 403,
        message: `dispatch refused: ${e.message}`,
        footerError: e.message,
      };
    }
    const renderedFingerprint = computeDraftFingerprint({ subject: rendered.subject, body: rendered.html });
    if (expectedFingerprint !== renderedFingerprint) {
      return {
        ok: false,
        status: 403,
        message: `dispatch refused: Gate 2 draft fingerprint mismatch for venue '${venueId}' (${venue.name || UNKNOWN_VENUE_NAME})`,
      };
    }
    return { ok: true, verified: { venue, template, type, rendered } };
  }

  private async verifyBatchRenderings(
    batchVenueIds: string[],
    approvedFps: Map<string, string>,
    body: BatchBody,
  ): Promise<{ ok: true; verifiedRenderings: Map<string, VerifiedPitchRender> } | { ok: false; status: number; message: string }> {
    const verifiedRenderings = new Map<string, VerifiedPitchRender>();
    const footerErrors: string[] = [];
    try {
      for (const venueId of batchVenueIds) {
        // eslint-disable-next-line no-await-in-loop
        const renderCheck = await this.verifyVenueRenderedCopy(venueId, approvedFps.get(venueId) || '', body, true);
        if (!renderCheck.ok) {
          if (renderCheck.footerError) {
            footerErrors.push(renderCheck.footerError);
            continue;
          }
          return renderCheck;
        }
        if (renderCheck.verified) {
          verifiedRenderings.set(venueId, renderCheck.verified);
        }
      }
      if (footerErrors.length > 0) {
        const uniqueErrors = Array.from(new Set(footerErrors));
        return {
          ok: false,
          status: 403,
          message: `dispatch refused: ${uniqueErrors.join('; ')}`,
        };
      }
    } catch {
      // Outcome 3: Indeterminate check — comparison errors or unexpected exceptions (fails closed)
      return {
        ok: false,
        status: 500,
        message: VERIFICATION_FAILURE,
      };
    }
    return { ok: true, verifiedRenderings };
  }

  // Gate 1 & Gate 2 batch dispatch refusal guard (web-jam-back#1079, D-39, D-40, D-41, D-42, Step 6).
  // Evaluates both Gate 1 (venue-set) and Gate 2 (draft fingerprints) approval records before any emails are sent.
  // Returns { ok: true, verifiedRenderings } when both approvals exist and match the batch (Outcome 1).
  // Returns { ok: false, status: 403, message } when either approval is absent or non-matching (Outcome 2, refused in full).
  // Returns { ok: false, status: 500, message } when check is indeterminate / errors occur (Outcome 3, fail closed).
  async verifyBatchDispatch(body: BatchBody): Promise<
    | {
        ok: true;
        verifiedRenderings: Map<string, VerifiedPitchRender>;
        venueApproval?: Record<string, unknown>;
        draftApproval?: Record<string, unknown>;
      }
    | { ok: false; status: number; message: string }
  > {
    const customizationError = validateVenueCustomizations(body);
    if (customizationError) return { ok: false, status: 400, message: customizationError };
    const bResult = resolveBatchIdentification(body);
    if ('error' in bResult) {
      return { ok: false, status: 400, message: bResult.error };
    }

    let venueApproval: Record<string, unknown> | null = null;
    let draftApproval: Record<string, unknown> | null = null;
    try {
      [venueApproval, draftApproval] = await Promise.all([
        this.getVenueSetApproval(bResult.batchId, bResult.weekend),
        this.getDraftFingerprintsApproval(bResult.batchId, bResult.weekend),
      ]);
    } catch {
      // Outcome 3: Indeterminate check — approval records cannot be read (fails closed)
      return {
        ok: false,
        status: 500,
        message: APPROVAL_FAILURE,
      };
    }

    // Outcome 2: Either approval absent
    if (!venueApproval) {
      return {
        ok: false,
        status: 403,
        message: `dispatch refused: Gate 1 venue-set approval is missing for batch '${bResult.batchId}'`,
      };
    }
    if (!draftApproval) {
      return {
        ok: false,
        status: 403,
        message: `dispatch refused: Gate 2 draft fingerprint approval is missing for batch '${bResult.batchId}'`,
      };
    }

    const revisionError = runRevisionError(venueApproval, draftApproval, body.venueApprovalRevision);
    if (revisionError) return { ok: false, ...revisionError };

    if (!bResult.tw) {
      return { ok: false, status: 400, message: 'dispatch refused: targetWeekend {start, end} is required to find the venues already pitched' };
    }
    // Only this run's venues form the batch; historical venues outside it can
    // neither refuse the batch nor join it (web-jam-back#1299).
    const approvedVenueIds = runVenueIds(venueApproval);
    let states: Map<string, PitchEligibility>;
    try {
      states = await this.pitchStatesForWeekend(approvedVenueIds, bResult.tw);
    } catch {
      return {
        ok: false, status: 500,
        message: WEEKEND_HISTORY_FAILURE,
      };
    }
    const notDue = new Set(approvedVenueIds.filter((id) => !dueFromApproval(states.get(id)!, venueApprovalTime(venueApproval, id))));

    // A run venue that stopped being due other than by a pitch under this
    // approval (a reply, a hold or a filled weekend) changed the selection, so
    // the clients refresh the list for a new approval. A venue already pitched
    // under it leaves the batch, so a run can resume. A legacy record with no
    // run list keeps the earlier behaviour (web-jam-back#1299).
    const dropped = Array.isArray(venueApproval.activeVenueIds)
      ? [...notDue].filter((id) => !pitchedSinceApproval(states.get(id)!, venueApprovalTime(venueApproval, id)))
      : [];
    if (dropped.length) {
      const names = await getUnsentVenueNames(dropped);
      return {
        ok: false,
        status: 409,
        message: `dispatch refused: no longer due a pitch since this run's Gate 1 approval for batch '${bResult.batchId}': `
          + `${names.join(', ')}; refresh the list and approve the venues again`,
      };
    }

    // Outcome 2: Gate 1 venue set mismatch
    const batchVenueIds = (body.venueIds || []).map((id) => String(id).trim());
    if (!isExactVenueSetMatch(dueApprovedVenueIds(approvedVenueIds, notDue), batchVenueIds)) {
      return {
        ok: false,
        status: 403,
        message: `dispatch refused: Gate 1 venue-set approval does not match batch venueIds for batch '${bResult.batchId}' `
          + '(a batch must be exactly the approved venues due a pitch from their Gate 1 approval)',
      };
    }

    // Outcome 2: Gate 2 draft fingerprints venue set check
    const approvedFps = extractApprovedFingerprints(draftApproval);
    const dueFps = dueApprovedFingerprints(approvedFps, notDue);
    const batchSet = new Set(batchVenueIds);
    if (dueFps.size !== batchSet.size || !batchVenueIds.every((id) => dueFps.has(id))) {
      return {
        ok: false,
        status: 403,
        message: `dispatch refused: Gate 2 draft fingerprints venue set does not match batch venues for batch '${bResult.batchId}'`,
      };
    }

    // Re-render draft emails and match fingerprints against Gate 2
    const renderRes = await this.verifyBatchRenderings(batchVenueIds, dueFps, body);
    if (!renderRes.ok) return renderRes;
    return {
      ok: true,
      verifiedRenderings: renderRes.verifiedRenderings,
      venueApproval: venueApproval ?? undefined,
      draftApproval: draftApproval ?? undefined,
    };
  }
}

export default new OutreachController(outreachModel) as unknown as Icontroller;
