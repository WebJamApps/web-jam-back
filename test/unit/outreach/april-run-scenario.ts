// The run from "Sending the April eligible list through both approvals"
// (gig-outreach design 4.15.0, web-jam-back#1299), written once and driven by
// two harnesses: real routes on the Mongo test DB at a small scale, and the
// controller over in-memory records at the April 2–4, 2027 counts. Each step
// goes through the same entry points a client uses, and nothing is delivered
// except through the fake mail transport in the last step.
import mongoose from 'mongoose';
import type { Mock } from 'vitest';
import { computeDraftFingerprint, formatNextGigDate } from '#src/model/outreach/outreach-controller.js';

export type Json = Record<string, unknown>;
export interface Reply { status: number; body: unknown }
export interface Client {
  get(path: string, query?: Json): Promise<Reply>;
  post(path: string, body: Json): Promise<Reply>;
}
export interface Harness {
  client: Client;
  setEligible(venueId: string, eligible: boolean): Promise<void>;
  findDispatch(dispatchId: string): Promise<Json | null>;
  findDraftApproval(batchId: string): Promise<Json | null>;
}
// The shapes of the replies the run reads.
interface Copy { subject: string; body?: string; html?: string }
interface PreviewItem extends Copy { venueId: string; body: string }
interface VenueApprovalReply {
  revision?: string; venueIds: string[]; activeVenueIds: string[]; venueApprovals: { venueId: string; approvedAt: string }[];
}
interface Mail { to: string; subject: string; html: string }
const read = <T>(reply: Reply) => reply.body as T;
const message = (reply: Reply) => read<{ message: string }>(reply).message;
// silent venues were pitched twice and stayed silent; `returning` of them have
// played there and `upcoming` have a show booked. dropped venues replied,
// declined or had the weekend filled. first venues were never pitched.
export interface Counts { silent: number; returning: number; upcoming: number; dropped: number; first: number }
export interface Venue {
  id: string; name: string; email: string; group: 'silent' | 'dropped' | 'first'; relationship: 'cold' | 'returning' | 'upcoming';
}

const DAY = 86400000;
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);

export const TEMPLATES: Record<string, { subject: string; bodyHtml: string }> = {
  cold: { subject: 'Booking inquiry: [Venue Name]', bodyHtml: '<p>Hi [Contact Name], booking [Target Dates] for [Booking Period].</p>[Custom Body]' },
  returning: { subject: 'Back at [Venue Name]?', bodyHtml: '<p>We loved playing [Venue Name]. Free [Target Dates]?</p>[Custom Body]' },
  upcoming: { subject: 'After our show at [Venue Name]', bodyHtml: '<p>See you [Next Gig Date]. Free [Target Dates]?</p>[Custom Body]' },
  'second-pitch': {
    subject: 'Following up: [Venue Name]',
    bodyHtml: '<p>Just following up on my note from [First Pitch Date] about [Target Dates].</p>[Custom Body]',
  },
  'second-pitch-returning': {
    subject: 'Playing [Venue Name] again',
    bodyHtml: '<p>Loved playing there. Following up on [First Pitch Date] about [Target Dates].</p>[Custom Body]',
  },
  'second-pitch-upcoming': {
    subject: 'Before our [Next Gig Date] show at [Venue Name]',
    bodyHtml: '<p>Ahead of [Next Gig Date], following up on [First Pitch Date] about [Target Dates].</p>[Custom Body]',
  },
};
const FOLLOW_UP_PREFIX = { cold: 'Following up:', returning: 'Playing ', upcoming: 'Before our ' };

// The stored template the renderer asks for, by stage; a missing stage is cold.
export function templateFor(query: Json): Json {
  const stage = typeof query.stage === 'string' ? query.stage : 'cold';
  return { type: 'Originals', stage, footerPhotoRef: 'footer-josh-maria', active: true, ...TEMPLATES[stage] };
}

export function buildRun(counts: Counts) {
  const now = Date.now();
  // About six months out, so every pitch is silent for more than seven days
  // and no linked gig falls within two months of the weekend.
  const start = Date.parse(`${isoDay(now + 180 * DAY)}T00:00:00Z`);
  const targetWeekend = { start: isoDay(start), end: isoDay(start + 2 * DAY) };
  const month = new Date(start).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const label = `${month} ${new Date(start).getUTCDate()}–${new Date(start + 2 * DAY).getUTCDate()}, ${new Date(start).getUTCFullYear()}`;
  const runKey = `april-run-test-${new mongoose.Types.ObjectId().toString()}`;
  const city = `April Run Test City ${runKey}`;
  const firstPitchAt = now - 40 * DAY;
  const secondPitchAt = now - 20 * DAY;
  const historicalApprovalAt = new Date(now - 45 * DAY);
  const weekendDates = { start: new Date(targetWeekend.start), end: new Date(targetWeekend.end) };

  const venues: Venue[] = [];
  const add = (count: number, group: Venue['group'], relationship: (index: number) => Venue['relationship']) => {
    for (let index = 0; index < count; index += 1) {
      venues.push({
        id: new mongoose.Types.ObjectId().toString(),
        name: `April run test ${group} ${index} ${runKey}`,
        email: `${group}-${index}-${runKey}@example.com`,
        group,
        relationship: relationship(index),
      });
    }
  };
  add(counts.silent, 'silent', (index) => {
    if (index < counts.returning) return 'returning';
    return index < counts.returning + counts.upcoming ? 'upcoming' : 'cold';
  });
  add(counts.dropped, 'dropped', () => 'cold');
  add(counts.first, 'first', () => 'cold');
  const ids = (group: Venue['group']) => venues.filter((venue) => venue.group === group).map((venue) => venue.id);

  const venueDocs = venues.map((venue, index) => ({
    _id: venue.id, name: venue.name, city, email: venue.email, contactName: `Pat ${index}`,
    venueType: 'Originals', status: 'active', outreachEligible: true,
  }));
  const gigs = venues.filter((venue) => venue.relationship !== 'cold').map((venue) => ({
    venueId: venue.id, venue: `April run test gig ${runKey}`, artist: 'jammusic',
    datetime: new Date(venue.relationship === 'returning' ? now - 200 * DAY : now + 30 * DAY),
  }));
  const pitch = (venueId: string, sentAt: number, status = 'sent') => ({
    venueId, sentAt: new Date(sentAt), status, step: 1, targetDates: label, targetWeekend: weekendDates,
  });
  const dropped = ['replied', 'not-interested', 'target-filled'];
  const records = [
    ...ids('silent').flatMap((venueId) => [pitch(venueId, firstPitchAt), pitch(venueId, secondPitchAt)]),
    ...ids('dropped').map((venueId, index) => pitch(venueId, secondPitchAt, dropped[index % dropped.length])),
  ];
  // The weekend's approval as stored before revisions and the run's own list.
  const historical = [...ids('silent'), ...ids('dropped')];
  const legacyApproval = {
    batchId: runKey, weekend: runKey, approver: 'Josh', approvedAt: historicalApprovalAt, targetWeekend: weekendDates,
    venueIds: historical, venueApprovals: historical.map((venueId) => ({ venueId, approvedAt: historicalApprovalAt })),
    created_at: historicalApprovalAt, updated_at: historicalApprovalAt,
  };
  return {
    counts, runKey, city, label, targetWeekend, weekendRange: `${targetWeekend.start} to ${targetWeekend.end}`,
    firstPitchAt, secondPitchAt, historicalApprovalAt, venues, venueDocs, gigs, records, legacyApproval, ids,
  };
}

export type RunData = ReturnType<typeof buildRun>;

export function defineAprilRun(data: RunData, harness: () => Harness, sendMail: Mock, timeout: number) {
  const { ids, label, runKey, weekendRange } = data;
  const run = { batchId: runKey, weekend: runKey, targetWeekend: data.targetWeekend, targetDates: label, bookingPeriod: 'spring 2027' };
  const expectedRun = [...ids('silent'), ...ids('first')];
  // A batch preview item carries `body`; a single preview and a sent email carry `html`.
  const fingerprintOf = (copy: Copy) => computeDraftFingerprint({ subject: copy.subject, body: copy.body ?? copy.html });
  const edited = { venueId: ids('silent')[data.counts.returning + data.counts.upcoming], customBody: 'We just released a new album.' };
  const customizations = () => [{ ...edited }];
  let eligible: string[] = [];
  let revision = '';
  let fingerprints: { venueId: string; fingerprint: string }[] = [];
  let dispatchId = '';
  const client = () => harness().client;
  const preflight = (body: Json) => client().post('/outreach/batch/preflight', {
    ...run, venueApprovalRevision: revision, venueIds: eligible, venueCustomizations: customizations(), ...body,
  });
  const gate1Body = () => ({
    ...run, approver: 'Josh', expectedRevision: null,
    venueIds: [...new Set([...ids('silent'), ...ids('dropped'), ...eligible])],
    activeVenueIds: eligible,
    reapproveVenueIds: ids('silent'),
  });
  const approveCopy = (path: string, draftFingerprints = fingerprints, venueApprovalRevision = revision) => client().post(path, {
    ...run, approver: 'Josh', venueApprovalRevision, draftFingerprints,
  });

  it('discovers exactly the eligible venues, leaving out the ones that dropped out', async () => {
    const res = await client().get('/outreach/candidates', { cities: data.city, targetDates: weekendRange });
    expect(res.status).toBe(200);
    eligible = read<{ candidates: { _id: string }[] }>(res).candidates.map((venue) => String(venue._id));
    expect(eligible).toHaveLength(expectedRun.length);
    expect(new Set(eligible)).toEqual(new Set(expectedRun));
  }, timeout);

  it('reads the legacy approval, which has no revision', async () => {
    const res = await client().get(`/outreach/approval/gate1/${runKey}`);
    expect(res.status).toBe(200);
    expect(read<VenueApprovalReply>(res).revision).toBeUndefined();
    expect(read<VenueApprovalReply>(res).venueIds).toHaveLength(data.counts.silent + data.counts.dropped);
  }, timeout);

  it('records the run, renewing the silent venues and leaving the dropped ones as they were', async () => {
    const res = await client().post('/outreach/approval/gate1', gate1Body());
    expect(res.status).toBe(200);
    const approval = read<VenueApprovalReply>(res);
    revision = approval.revision!;
    expect(revision).toEqual(expect.any(String));
    expect(approval.activeVenueIds.map(String)).toEqual(eligible);
    const times = new Map(approval.venueApprovals.map((entry) => [String(entry.venueId), new Date(entry.approvedAt).getTime()]));
    for (const id of ids('dropped')) expect(times.get(id)).toBe(data.historicalApprovalAt.getTime());
    for (const id of expectedRun) expect(times.get(id)).toBeGreaterThan(data.secondPitchAt);
  }, timeout);

  it('answers a retry after a lost response with the same approval and refuses a competing one', async () => {
    const retry = await client().post('/outreach/approval/venue-set', gate1Body());
    expect(retry.status).toBe(200);
    expect(read<VenueApprovalReply>(retry).revision).toBe(revision);
    const competing = await client().post('/outreach/approval/gate1', { ...gate1Body(), reapproveVenueIds: ids('silent').slice(1) });
    expect(competing.status).toBe(409);
    expect(read<VenueApprovalReply>(await client().get(`/outreach/approval/venue-set/${runKey}`)).revision).toBe(revision);
  }, timeout);

  it('previews each relationship\'s follow-up and the first pitches under the readable label', async () => {
    const preview = (query: Json) => client().get('/outreach/preview', { targetDates: label, ...query });
    expect((await preview({ venueIds: eligible.join(','), targetWeekend: 'April 2-4' })).status).toBe(400);
    expect((await preview({ venueId: eligible[0], targetWeekend: `${data.targetWeekend.end} to ${data.targetWeekend.start}` })).status).toBe(400);
    expect((await preview({ venueIds: eligible.join(','), targetWeekend: '2027-02-30 to 2027-03-04' })).status).toBe(400);

    const res = await preview({ venueIds: eligible.join(','), targetWeekend: weekendRange, bookingPeriod: run.bookingPeriod });
    expect(res.status).toBe(200);
    const items = read<PreviewItem[]>(res);
    expect(items.map((item) => item.venueId)).toEqual(eligible);
    const byId = new Map(items.map((item) => [item.venueId, item]));
    const firstPitchDate = formatNextGigDate(new Date(data.firstPitchAt));
    const silent = data.venues.filter((v) => v.group === 'silent');
    for (const venue of silent) {
      const copy = byId.get(venue.id)!;
      expect(copy.subject.startsWith(FOLLOW_UP_PREFIX[venue.relationship])).toBe(true);
      expect(copy.body).toContain(firstPitchDate);
      expect(copy.body).toContain(label);
    }
    for (const id of ids('first')) {
      expect(byId.get(id)!.subject.startsWith('Booking inquiry:')).toBe(true);
      expect(byId.get(id)!.body).toContain(label);
    }
    // One follow-up edited through the single-venue preview with the same weekend.
    const single = await preview({ venueId: edited.venueId, targetWeekend: weekendRange, bookingPeriod: run.bookingPeriod, customBody: edited.customBody });
    expect(single.status).toBe(200);
    const editedCopy = read<Copy>(single);
    expect(editedCopy.subject.startsWith('Following up:')).toBe(true);
    expect(editedCopy.html).toContain(edited.customBody);
    fingerprints = items.map((item) => ({
      venueId: item.venueId, fingerprint: item.venueId === edited.venueId ? fingerprintOf(editedCopy) : fingerprintOf(item),
    }));
  }, timeout);

  it('gives no draft to a venue outside the run and refuses copy against a stale revision', async () => {
    const outside = [...fingerprints, { venueId: ids('dropped')[0], fingerprint: 'stale-copy' }];
    expect((await approveCopy('/outreach/approval/gate2', outside)).status).toBe(400);
    expect((await approveCopy('/outreach/approval/gate2', fingerprints, 'an-earlier-revision')).status).toBe(409);
    expect(await harness().findDraftApproval(runKey)).toBeNull();
  }, timeout);

  it('records the reviewed copy for this revision', async () => {
    const res = await approveCopy('/outreach/approval/draft-fingerprints');
    expect(res.status).toBe(201);
    expect(read<{ venueApprovalRevision: string }>(res).venueApprovalRevision).toBe(revision);
  }, timeout);

  it('refuses partial, extra, altered, stale and ineligible batches on both paths, sending nothing', async () => {
    for (const venueIds of [eligible.slice(1), [...eligible, ids('dropped')[0]]]) {
      expect((await preflight({ venueIds })).status).toBe(403);
      const direct = await client().post('/outreach/batch', { ...run, venueApprovalRevision: revision, venueIds, venueCustomizations: customizations() });
      expect(direct.status).toBe(403);
    }
    const altered = await preflight({ venueCustomizations: [{ ...edited, customBody: 'Changed later.' }] });
    expect(altered.status).toBe(403);
    expect(message(altered)).toContain('fingerprint mismatch');
    expect((await preflight({ venueApprovalRevision: 'an-earlier-revision' })).status).toBe(409);
    // A client that says it read no revision is refused; one that omits the field
    // is a client from before run revisions, checked by the copy's binding alone.
    const unread = await client().post('/outreach/batch', {
      ...run, venueApprovalRevision: null, venueIds: eligible, venueCustomizations: customizations(),
    });
    expect(unread.status).toBe(409);

    // A selected venue that is no longer eligible refuses the batch until the list is refreshed.
    const dropsOut = ids('first')[0];
    await harness().setEligible(dropsOut, false);
    const changed = await preflight({});
    await harness().setEligible(dropsOut, true);
    expect(changed.status).toBe(403);
    expect(message(changed)).toContain('not outreach-eligible');
    expect(sendMail).not.toHaveBeenCalled();
  }, timeout);

  it('returns a dispatch id for exactly the reviewed emails and delivers nothing', async () => {
    const res = await preflight({});
    expect(res.status).toBe(200);
    expect(read<{ venueCount: number }>(res).venueCount).toBe(expectedRun.length);
    dispatchId = read<{ dispatchId: string }>(res).dispatchId;
    expect((await harness().findDispatch(dispatchId))!.venueApprovalRevision).toBe(revision);
    expect(sendMail).not.toHaveBeenCalled();
  }, timeout);

  it('a new venue approval invalidates the dispatch and the copy approved under the earlier revision', async () => {
    const renewed = await client().post('/outreach/approval/gate1', { ...gate1Body(), expectedRevision: revision });
    expect(renewed.status).toBe(200);
    const renewedRevision = read<VenueApprovalReply>(renewed).revision!;
    expect(renewedRevision).not.toBe(revision);
    expect((await client().post('/outreach/batch', { dispatchId })).status).toBe(403);
    expect((await preflight({})).status).toBe(409);
    revision = renewedRevision;
    const earlierCopy = await preflight({});
    expect(earlierCopy.status).toBe(403);
    expect(message(earlierCopy)).toContain('earlier venue approval');
    expect(sendMail).not.toHaveBeenCalled();
  }, timeout);

  it('approving the same copy again changes nothing, and changed copy invalidates the dispatch', async () => {
    const first = await approveCopy('/outreach/approval/gate2');
    expect(first.status).toBe(200);
    const res = await preflight({});
    expect(res.status).toBe(200);
    const { dispatchId: checked } = read<{ dispatchId: string }>(res);
    const retried = await approveCopy('/outreach/approval/gate2');
    expect(read<{ revision: string }>(retried).revision).toBe(read<{ revision: string }>(first).revision);
    expect((await harness().findDispatch(checked))!.status).toBe('pending');

    const changed = fingerprints.map((item, index) => (index === 0 ? { ...item, fingerprint: 'a-different-copy' } : item));
    expect((await approveCopy('/outreach/approval/gate2', changed)).status).toBe(200);
    expect((await client().post('/outreach/batch', { dispatchId: checked })).status).toBe(403);
    expect((await approveCopy('/outreach/approval/gate2')).status).toBe(200);
    expect(sendMail).not.toHaveBeenCalled();
  }, timeout);

  it('the send loop delivers the approved copy to exactly the approved recipients', async () => {
    const res = await preflight({});
    expect(res.status).toBe(200);
    let remaining = Infinity;
    let sent = 0;
    for (let calls = 0; remaining > 0 && calls < 100; calls += 1) {
      const call = await client().post('/outreach/batch', { dispatchId: read<{ dispatchId: string }>(res).dispatchId });
      expect(call.status).toBe(200);
      const totals = read<{ sent: number; skipped: unknown[]; remaining: number }>(call);
      expect(totals.skipped).toEqual([]);
      remaining = totals.remaining;
      sent += totals.sent;
    }
    expect(sent).toBe(expectedRun.length);
    const emailToId = new Map(data.venues.map((venue) => [venue.email, venue.id]));
    const approved = new Map(fingerprints.map((item) => [item.venueId, item.fingerprint]));
    const delivered = (sendMail.mock.calls as [Mail][]).map(([input]) => ({ venueId: emailToId.get(input.to)!, input }));
    expect(delivered.map((item) => item.venueId).sort()).toEqual([...expectedRun].sort());
    for (const { venueId, input } of delivered) expect(fingerprintOf(input)).toBe(approved.get(venueId));
    expect(delivered.find((item) => item.venueId === edited.venueId)!.input.html).toContain(edited.customBody);
  }, timeout);
}
