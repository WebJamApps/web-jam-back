import { normalizeArtist } from '../../lib/artist.js';

// Songs saved before catalog ownership existed have no `ownerArtist`, or store null.
// Both mean the default artist, so every song response names that owner outright.
export function withSongOwner(doc: Record<string, unknown>): Record<string, unknown> {
  return { ...doc, ownerArtist: normalizeArtist(doc.ownerArtist) };
}

// This is the public contract. New database fields stay private unless explicitly
// added here. Keep the legacy music-page shape during the frontend rollout.
export const PUBLIC_SONG_FIELDS = [
  '_id', 'title', 'artist', 'ownerArtist', 'composer', 'category', 'album', 'year', 'url', 'image', 'orderBy',
] as const;

export function publicSong(doc: Record<string, unknown>): Record<string, unknown> {
  const song = withSongOwner(doc);
  return Object.fromEntries(PUBLIC_SONG_FIELDS
    .filter((field) => song[field] !== undefined)
    .map((field) => [field, song[field]]));
}
