// src/model/venue/facebook-page-id-match.ts — web-jam-back#1253
//
// Fills a venue's facebookPageId, the number Instagram takes as a post's
// location, from the Meta source of the venue's Overture listing. Design:
// promote-gigs design, "The post's location". One shared match serves the
// every-venue route and the fill on create; a number already set is never
// changed, and a venue the match cannot settle is left without one.
import MapListing, { CITY_COLLATION } from './map-listing-schema.js';
import { MAP_LISTING_LOCK_ID } from './map-listing-refresh.js';
import { normalizeAddress } from './normalize-address.js';

export const NO_LISTING = 'no listing';
export const MORE_THAN_ONE_LISTING = 'more than one listing';
export const NO_META_SOURCE = 'listing has no Meta source';

export type FacebookPageIdMatch =
  | { found: true; metaPlaceId: string }
  | { found: false; reason: typeof NO_LISTING | typeof MORE_THAN_ONE_LISTING | typeof NO_META_SOURCE };

export interface MatchableVenue {
  _id?: unknown;
  name?: string;
  city?: string;
  address?: string;
}

export interface MatchableListing {
  name: string;
  street: string;
  metaPlaceId?: string;
}

// The name matching /venue-mining dedupes with (web-jam-tools
// src/venue-mining/sweep.ts, dedupeVenues): lowercase, drop apostrophes, every
// other non-alphanumeric becomes a space; two names match when equal, or when
// both are longer than five characters and one contains the other.
export function venueMiningNameKey(name: string | undefined): string {
  return (name || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]/g, ' ').trim();
}

export function namesMatch(a: string | undefined, b: string | undefined): boolean {
  const left = venueMiningNameKey(a);
  const right = venueMiningNameKey(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return left.length > 5 && right.length > 5 && (left.includes(right) || right.includes(left));
}

function streetKey(street: string | undefined): string {
  return normalizeAddress(street).toLowerCase();
}

// Picks a venue's listing from the listings in its city. One listing with exactly
// the venue's name is taken as it is. Any other name match, a single partial one
// or several of either kind, also needs the one listing whose normalized street
// equals the venue's, so a similarly named business is never taken for it.
export function matchListing(venue: MatchableVenue, cityListings: MatchableListing[]): FacebookPageIdMatch {
  const named = cityListings.filter((listing) => namesMatch(venue.name, listing.name));
  if (!named.length) return { found: false, reason: NO_LISTING };
  let chosen = named;
  if (named.length > 1 || venueMiningNameKey(named[0].name) !== venueMiningNameKey(venue.name)) {
    const venueStreet = streetKey(venue.address);
    chosen = venueStreet ? named.filter((listing) => streetKey(listing.street) === venueStreet) : [];
    if (chosen.length !== 1) return { found: false, reason: named.length > 1 ? MORE_THAN_ONE_LISTING : NO_LISTING };
  }
  const { metaPlaceId } = chosen[0];
  return metaPlaceId ? { found: true, metaPlaceId } : { found: false, reason: NO_META_SOURCE };
}

export async function loadCityListings(city: string): Promise<MatchableListing[]> {
  return MapListing.find(
    { listingId: { $ne: MAP_LISTING_LOCK_ID }, city },
    { _id: 0, name: 1, street: 1, metaPlaceId: 1 },
  ).collation(CITY_COLLATION).lean() as unknown as Promise<MatchableListing[]>;
}

// The fill on create: the number for one venue, or nothing.
export async function findFacebookPageId(venue: MatchableVenue): Promise<string | undefined> {
  const city = (venue.city || '').trim();
  if (!city) return undefined;
  const match = matchListing(venue, await loadCityListings(city));
  return match.found ? match.metaPlaceId : undefined;
}

// The venue facade (src/lib/facade.ts): find returns plain records, and
// findOneAndUpdate returns the updated record or null when nothing matched.
export interface VenueModelForFill {
  find(filter: Record<string, unknown>): Promise<unknown>;
  findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
}

export interface FillResult {
  filled: number;
  unmatched: Array<{ name: string; reason: string }>;
}

export const EMPTY_FACEBOOK_PAGE_ID = {
  $or: [{ facebookPageId: { $exists: false } }, { facebookPageId: null }, { facebookPageId: '' }],
};

// The every-venue fill. Each city's listings are read once. A write is
// conditional on the number still being empty, so a number set meanwhile is
// never changed and a second run changes nothing.
export async function fillFacebookPageIds(venueModel: VenueModelForFill): Promise<FillResult> {
  const venues = await venueModel.find(EMPTY_FACEBOOK_PAGE_ID) as MatchableVenue[];
  const listingsByCity = new Map<string, MatchableListing[]>();
  const result: FillResult = { filled: 0, unmatched: [] };
  for (const venue of venues) {
    const city = (venue.city || '').trim();
    const cityKey = city.toLowerCase();
    if (city && !listingsByCity.has(cityKey)) {
      // eslint-disable-next-line no-await-in-loop
      listingsByCity.set(cityKey, await loadCityListings(city));
    }
    const match = matchListing(venue, listingsByCity.get(cityKey) || []);
    if (!match.found) {
      result.unmatched.push({ name: venue.name || '', reason: match.reason });
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const written = await venueModel.findOneAndUpdate(
      { _id: venue._id, ...EMPTY_FACEBOOK_PAGE_ID },
      { $set: { facebookPageId: match.metaPlaceId } },
    );
    if (written) result.filled += 1;
  }
  return result;
}

export async function listingsLoaded(): Promise<boolean> {
  return Boolean(await MapListing.exists({ listingId: { $ne: MAP_LISTING_LOCK_ID } }));
}
