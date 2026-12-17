// Multi-artist (multi-tenant) scoping shared by the collections that more than
// one front-end reads from the same Mongo database (web-jam-back#885).
//
// Background: this backend originally served only the JaMmusic front-end. A new
// front-end (timshermanmusic.com) now reuses it. To keep both artists' data in
// the same collections without leaking across sites, records carry an `artist`
// slug. EVERY record that predates #885 has NO `artist` field, so those are
// treated as the original JaMmusic artist — existing behaviour is unchanged.

// The slug the pre-#885 (field-less) records belong to.
export const DEFAULT_ARTIST = 'jammusic';

const ARTIST_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Exact canonical artist tenant slug (2-64 lowercase ASCII letters, digits, hyphens).
// Matching is always exact on this stable identifier, never on display names or substrings,
// so two artists with similar names never collide.
export function isArtistSlug(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 2 && value.length <= 64 && ARTIST_SLUG_RE.test(value);
}

// Coerce a possibly-missing/blank artist value to a lowercase canonical-form string.
export function normalizeArtist(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : DEFAULT_ARTIST;
}

// Validate and canonicalize a caller-supplied owner artist value on writes.
// Absent, null, or blank string defaults to DEFAULT_ARTIST; non-string or invalid slug returns null.
export function parseOwnerArtist(value: unknown): string | null {
  if (value === undefined || value === null) return DEFAULT_ARTIST;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return DEFAULT_ARTIST;
  return isArtistSlug(trimmed) ? trimmed : null;
}

// Build an exact Mongo ownership filter for the given field (`artist` on gigs/books,
// `ownerArtist` on songs). Absent/null values belong to the legacy default artist only.
export function artistOwnershipFilter(owner: unknown, field = 'artist'): Record<string, unknown> {
  const requested = normalizeArtist(owner);
  if (requested !== DEFAULT_ARTIST) return { [field]: requested };
  return {
    $or: [{ [field]: { $exists: false } }, { [field]: null }, { [field]: DEFAULT_ARTIST }],
  };
}

// Build an atomic Mongo ownership predicate matching any slug in `artists`.
// Includes legacy absent/null documents only when DEFAULT_ARTIST is authorized.
export function authorizedOwnersFilter(artists: Iterable<string>, field = 'artist'): Record<string, unknown> {
  const canonical = Array.from(new Set(
    Array.from(artists, (slug) => slug.trim().toLowerCase()).filter((slug) => isArtistSlug(slug)),
  ));
  if (canonical.length === 0) return { _id: { $in: [] } };
  const branches: Record<string, unknown>[] = [];
  for (const slug of canonical) {
    if (slug === DEFAULT_ARTIST) {
      branches.push({ [field]: { $exists: false } }, { [field]: null }, { [field]: DEFAULT_ARTIST });
    } else {
      branches.push({ [field]: slug });
    }
  }
  return branches.length === 1 ? branches[0] : { $or: branches };
}

// Build the Mongo filter for a PUBLIC list/find, given the request query.
// - `?artist=tim` (any non-default slug) -> exactly that artist's records.
// - no `artist` param, or `?artist=jammusic` -> the original artist, i.e. every
//   record whose `artist` is absent/null OR explicitly `jammusic`. This is what
//   makes the change backward compatible: legacy records still show up.
// Any other query params (e.g. ?type=paperback) are preserved.
export function artistListFilter(query: Record<string, unknown>): Record<string, unknown> {
  const { artist, ...rest } = query || {};
  return { ...rest, ...artistOwnershipFilter(artist, 'artist') };
}

// Login-time role grant driven by the `ArtistAdmins` env var — a JSON map of
// lower-cased email -> artist slug, e.g. {"tim@example.com":"tim"}. A matched
// email is provisioned as an artist-scoped admin with a slug-derived userType
// (`<slug>-admin`, e.g. `tim-admin`), `artist` = the slug. This keeps per-tenant
// role names (like the pre-existing `clc-admin`) without hand-maintaining one
// per artist. Josh sets Tim's real email here; unmatched emails (incl. Josh's
// own Developer account) get no grant and are left untouched.
export function artistGrantForEmail(email: string): { userType: string; artist: string } | null {
  let map: Record<string, string>;
  try { map = JSON.parse(process.env.ArtistAdmins || '{}') as Record<string, string>; } catch { return null; }
  const key = (email || '').toLowerCase();
  // eslint-disable-next-line security/detect-object-injection
  const rawSlug = map[key];
  const slug = typeof rawSlug === 'string' ? rawSlug.trim().toLowerCase() : '';
  return isArtistSlug(slug) ? { userType: `${slug}-admin`, artist: slug } : null;
}

export default {
  DEFAULT_ARTIST,
  isArtistSlug,
  normalizeArtist,
  parseOwnerArtist,
  artistOwnershipFilter,
  authorizedOwnersFilter,
  artistListFilter,
  artistGrantForEmail,
};
