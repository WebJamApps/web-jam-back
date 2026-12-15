import type { Listing, NeighborhoodRequest } from './request-schema.js';

type Submission = Pick<NeighborhoodRequest, 'kind' | 'charityName' | 'listing' | 'privateDetails'>;

function only(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function integer(value: unknown, minimum: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

export function validListing(value: unknown): value is Listing {
  return only(value, ['task', 'generalArea', 'timing', 'volunteersNeeded', 'minimumAge', 'supervision'])
    && nonblank(value.task) && nonblank(value.generalArea) && nonblank(value.timing)
    && integer(value.volunteersNeeded, 1)
    && (value.minimumAge === undefined || integer(value.minimumAge, 0))
    && (value.supervision === undefined || nonblank(value.supervision));
}

// Reject client-supplied ownership, decisions, capacity counters, dotted keys
// and misplaced private fields before Mongoose can cast or interpret them.
export function isSubmission(value: unknown): value is Submission {
  if (!only(value, ['kind', 'charityName', 'listing', 'privateDetails']) || !validListing(value.listing)) return false;
  const details = value.privateDetails;
  if (details !== undefined && !(only(details, ['contact', 'address']) && Object.values(details).every(nonblank))) return false;
  if (value.kind === 'household') return value.charityName === undefined;
  return value.kind === 'charity' && nonblank(value.charityName)
    && value.listing.minimumAge !== undefined && value.listing.supervision !== undefined;
}
