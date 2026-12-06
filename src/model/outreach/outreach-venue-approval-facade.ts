import crypto from 'crypto';
import Model from '../../lib/facade.js';
import outreachVenueApprovalSchema from './outreach-venue-approval-schema.js';
import { venueApprovalTime } from './pitch-eligibility.js';

export class VenueApprovalRevisionError extends Error {}

// A write against a revision other than the stored one (web-jam-back#1299).
export class VenueApprovalConflictError extends Error {}

// The venues approved for the current run. A legacy record has no
// activeVenueIds, so its whole venue set stays the run, as before.
export function runVenueIds(approval: Record<string, unknown>): string[] {
  const ids = Array.isArray(approval.activeVenueIds) ? approval.activeVenueIds : approval.venueIds;
  return (Array.isArray(ids) ? ids : []).map((id) => String(id).trim());
}

// Identifies a Gate 1 request, so the same request repeated after a lost
// response is recognised and answered with the record it already wrote.
export function venueApprovalRequestHash(docData: Record<string, unknown>, renewedIds: string[]): string {
  const sorted = (ids: unknown) => (Array.isArray(ids) ? ids.map(String).sort() : []);
  const tw = docData.targetWeekend as { start?: Date; end?: Date } | undefined;
  const key = JSON.stringify({
    batchId: docData.batchId,
    weekend: docData.weekend ?? null,
    targetWeekend: tw ? [tw.start?.toISOString(), tw.end?.toISOString()] : null,
    approver: docData.approver,
    venueIds: sorted(docData.venueIds),
    activeVenueIds: sorted(docData.activeVenueIds),
    reapproveVenueIds: sorted(renewedIds),
    revisionRequired: docData.revisionRequired === true,
  });
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex');
}

export function preserveVenueApprovalTimes(
  venueIds: string[],
  existing: Record<string, unknown> | null,
  renewedIds: string[],
  approvedAt: Date,
): { venueId: string; approvedAt: Date }[] {
  if (existing && !Array.isArray(existing.venueIds)) throw new Error('cannot read the stored Gate 1 venue set');
  const previous = new Set(((existing?.venueIds as unknown[]) || []).map(String));
  if ([...previous].some((id) => !venueIds.includes(id))) {
    throw new VenueApprovalRevisionError('Gate 1 venue set may only be widened; carried-over venues cannot be removed');
  }
  const renewed = new Set(renewedIds);
  return [...new Set(venueIds)].flatMap((venueId) => {
    if (!previous.has(venueId) || renewed.has(venueId)) return [{ venueId, approvedAt }];
    const priorTime = venueApprovalTime(existing!, venueId);
    // A legacy approval has no reliable per-venue time. Do not manufacture a
    // fresh approval for it just because the set was widened.
    return priorTime === null ? [] : [{ venueId, approvedAt: new Date(priorTime) }];
  });
}

const DEFAULT_SORT: Record<string, 1 | -1> = { createdAt: -1, _id: -1 };

class OutreachVenueApprovalModel extends Model {
  findOneAndDelete(query: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    return this.Schema.findOneAndDelete(query).lean().exec() as unknown as Promise<Record<string, unknown> | null>;
  }

  findLatestOne(
    query: Record<string, unknown>,
    sort: Record<string, 1 | -1> = DEFAULT_SORT,
  ): Promise<Record<string, unknown> | null> {
    return this.Schema.findOne(query).sort(sort).lean().exec() as unknown as Promise<Record<string, unknown> | null>;
  }
}

export default new OutreachVenueApprovalModel(outreachVenueApprovalSchema);
