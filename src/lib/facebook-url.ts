// web-jam-back#895 — a venue's public Facebook page link, checked before any write.
// Rules: gig-outreach design, "Venue Facebook URL" → "Validation and normalization".
// Returns the value to store ('' clears it), or null when the value must be refused.

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:(?!\d)/;
const ALLOWED_EXACT_HOSTS = new Set(['facebook.com', 'fb.com', 'www.fb.com', 'fb.me', 'www.fb.me']);

function isFacebookHost(hostname: string): boolean {
  return ALLOWED_EXACT_HOSTS.has(hostname) || hostname.endsWith('.facebook.com');
}

export function normalizeFacebookUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (/\s/.test(trimmed)) return null;
  const candidate = SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!isFacebookHost(url.hostname) || url.pathname === '/') return null;
  return candidate;
}
