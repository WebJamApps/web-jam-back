const GRAPH = 'https://graph.facebook.com/v25.0';

export interface LegResult { ok: boolean; id?: string; error?: string; locationDropped?: string }
export interface InstagramTag { username: string; x: number; y: number }
export interface InstagramKey { userId: string; accessToken: string }
export interface InstagramOptions { collaborators?: string[]; locationId?: string }
interface GraphResponse { id?: string; status_code?: string; status?: string; error?: { message?: string; code?: number } }
const REQUEST_ERROR = 'Instagram request could not be completed';

export const CONTAINER_POLL_MS = 1_000;
export const CONTAINER_MAX_POLLS = 15;

export function getInstagramKey(): InstagramKey | null {
  const userId = process.env.META_IG_USER_ID;
  const accessToken = process.env.META_IG_ACCESS_TOKEN;
  if (!userId || !accessToken) return null;
  return { userId, accessToken };
}

async function postForm(url: string, params: Record<string, string>): Promise<GraphResponse> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json() as GraphResponse;
  if (!response.ok && !result.error) return { error: { message: 'Instagram request failed' } };
  return result;
}

async function getJson(url: string, params: Record<string, string>): Promise<GraphResponse> {
  const response = await fetch(`${url}?${new URLSearchParams(params).toString()}`, {
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json() as GraphResponse;
  if (!response.ok && !result.error) return { error: { message: 'Instagram request failed' } };
  return result;
}

const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Instagram processes a new container before it can be published; publishing early answers
// "Media ID is not available". Poll the container's status_code until it is FINISHED.
// Kept under Heroku's 30-second request limit.
async function waitForContainer(containerId: string, key: InstagramKey): Promise<string | null> {
  for (let poll = 0; poll < CONTAINER_MAX_POLLS; poll += 1) {
    const container = await getJson(`${GRAPH}/${encodeURIComponent(containerId)}`, {
      fields: 'status_code,status', access_token: key.accessToken,
    });
    if (container.error) return container.error.message || 'Instagram container status check failed';
    if (container.status_code === 'FINISHED') return null;
    if (container.status_code === 'ERROR' || container.status_code === 'EXPIRED') {
      const detail = container.status ? `: ${container.status}` : '';
      return `Instagram could not process the image (${container.status_code}${detail})`;
    }
    await wait(CONTAINER_POLL_MS);
  }
  return 'Instagram did not finish processing the image in time';
}

async function createMedia(key: InstagramKey, params: Record<string, string>): Promise<GraphResponse> {
  try {
    return await postForm(`${GRAPH}/${encodeURIComponent(key.userId)}/media`, params);
  } catch {
    return { error: { message: REQUEST_ERROR } };
  }
}

async function createContainer(key: InstagramKey, params: Record<string, string>): Promise<{
  container: GraphResponse; locationDropped?: string;
}> {
  const container = await createMedia(key, params);
  if (!params.location_id || (!container.error && container.id)) return { container };
  const locationDropped = container.error?.message || 'Instagram media container creation failed';
  const withoutLocation = { ...params };
  delete withoutLocation.location_id;
  return { container: await createMedia(key, withoutLocation), locationDropped };
}

export async function publishToInstagram(
  caption: string, imageUrl: string, tags: InstagramTag[], key: InstagramKey, options: InstagramOptions = {},
): Promise<LegResult> {
  try {
    const params: Record<string, string> = {
      image_url: imageUrl, caption, access_token: key.accessToken, user_tags: JSON.stringify(tags),
    };
    if (options.collaborators?.length) params.collaborators = JSON.stringify(options.collaborators);
    if (options.locationId) params.location_id = options.locationId;
    const { container, locationDropped } = await createContainer(key, params);
    if (container.error || !container.id) {
      return { ok: false, error: container.error?.message || 'Instagram media container creation failed' };
    }
    const notReady = await waitForContainer(container.id, key);
    if (notReady) return { ok: false, error: notReady };
    const published = await postForm(`${GRAPH}/${encodeURIComponent(key.userId)}/media_publish`, {
      creation_id: container.id, access_token: key.accessToken,
    });
    if (published.error || !published.id) {
      return { ok: false, error: published.error?.message || 'Instagram publish failed' };
    }
    return { ok: true, id: published.id, ...(locationDropped ? { locationDropped } : {}) };
  } catch {
    return { ok: false, error: REQUEST_ERROR };
  }
}

// "unknown" means Facebook may have published the photo without confirming it, so
// nothing may send it again until someone has looked at the Page.
export interface FacebookResult {
  state: 'posted' | 'failed' | 'unknown' | 'unconfigured'; id?: string; error?: string; placeDropped?: string;
}
export interface FacebookPage { pageId: string; accessToken: string }
interface PhotoResponse extends GraphResponse { post_id?: string }
interface AccountsResponse extends GraphResponse { data?: { id?: string; access_token?: string }[] }
type PageToken = { token: string } | { error: string };

// One limit for the whole Page delivery, so it ends within Heroku's 30-second request limit.
export const FACEBOOK_DEADLINE_MS = 25_000;
const INVALID_PARAMETER = 100;
// Meta's "unknown error" and "service temporarily unavailable".
const UNCERTAIN_CODES = new Set([1, 2]);
const UNREACHED = 'Facebook could not be reached, so nothing was posted';

// The Page posts with the same GigPublisher key as Instagram.
export function getFacebookPage(): FacebookPage | null {
  const pageId = process.env.META_FB_PAGE_ID;
  const accessToken = process.env.META_IG_ACCESS_TOKEN;
  if (!pageId || !accessToken) return null;
  return { pageId, accessToken };
}

// Meta repeats a malformed token back in its error message.
function hideTokens(message: string, tokens: string[]): string {
  return tokens.reduce((text, token) => text.replaceAll(token, '[hidden]'), message);
}

// Read for each announcement and never stored.
async function getPageToken({ pageId, accessToken }: FacebookPage, signal: AbortSignal): Promise<PageToken> {
  const query = new URLSearchParams({ fields: 'id,access_token', limit: '100', access_token: accessToken });
  try {
    const response = await fetch(`${GRAPH}/me/accounts?${query.toString()}`, { signal });
    const { data, error } = await response.json() as AccountsResponse;
    if (error) return { error: hideTokens(error.message || 'Facebook refused the publishing key', [accessToken]) };
    // A failed reply says nothing about what the key may access.
    if (!response.ok) return { error: UNREACHED };
    const token = data?.find((account) => account.id === pageId)?.access_token;
    return token ? { token } : { error: 'The publishing key has no access to the Facebook Page' };
  } catch {
    return { error: UNREACHED };
  }
}

// Unlike an Instagram container, this request publishes. Only an error Facebook
// states outright proves that nothing was posted.
async function sendPhoto(
  pageId: string, params: Record<string, string>, signal: AbortSignal,
): Promise<{ result: FacebookResult; placeRefused: boolean }> {
  const unknown: FacebookResult = { state: 'unknown', error: 'Facebook did not confirm the post. Check the Page before posting again.' };
  try {
    const response = await fetch(`${GRAPH}/${encodeURIComponent(pageId)}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal,
    });
    const { id, post_id: postId, error } = await response.json() as PhotoResponse;
    if (error && response.status < 500 && !UNCERTAIN_CODES.has(error.code ?? 0)) {
      const message = hideTokens(error.message || 'Facebook refused the photo', [params.access_token]);
      const placeRefused = Boolean(params.place) && (error.code === INVALID_PARAMETER || /\bplace\b/i.test(message));
      return { result: { state: 'failed', error: message }, placeRefused };
    }
    const published = postId || id;
    if (response.ok && !error && published) return { result: { state: 'posted', id: published }, placeRefused: false };
  } catch { /* A timeout or lost reply is not proof that nothing was posted. */ }
  return { result: unknown, placeRefused: false };
}

export async function publishToFacebookPage(
  caption: string, imageUrl: string, page: FacebookPage | null, place?: string,
): Promise<FacebookResult> {
  if (!page) return { state: 'unconfigured', error: 'Facebook Page not configured' };
  const signal = AbortSignal.timeout(FACEBOOK_DEADLINE_MS);
  const access = await getPageToken(page, signal);
  if ('error' in access) return { state: 'failed', error: access.error };
  const params = { url: imageUrl, caption, access_token: access.token };
  if (!place) return (await sendPhoto(page.pageId, params, signal)).result;
  const first = await sendPhoto(page.pageId, { ...params, place }, signal);
  if (!first.placeRefused) return first.result;
  const { result } = await sendPhoto(page.pageId, params, signal);
  // When the second send is refused too, the place was not the problem.
  return result.state === 'failed' ? result : { ...result, placeDropped: first.result.error };
}
