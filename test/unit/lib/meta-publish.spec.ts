import {
  CONTAINER_MAX_POLLS, CONTAINER_POLL_MS, getFacebookPage, getInstagramKey, publishToFacebookPage, publishToInstagram,
} from '#src/lib/meta-publish.js';

const key = { userId: 'account', accessToken: 'fixture-key' };
const finished = () => Response.json({ status_code: 'FINISHED' });
const tags = [{ username: 'chemmariasherman', x: 0.25, y: 0.85 }, { username: 'venue', x: 0.75, y: 0.85 }];

describe('Instagram publishing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  describe('publishToInstagram', () => {
    it.each([[], ['chemmariasherman']].map((collaborators) => ({ collaborators })))(
      'sends collaborators and the requested location: %j', async ({ collaborators }) => {
        const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' }))
          .mockResolvedValueOnce(finished()).mockResolvedValueOnce(Response.json({ id: 'post' }));
        expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', tags, key,
          { collaborators, locationId: '378590115336095' })).toEqual({ ok: true, id: 'post' });
        const form = new URLSearchParams(http.mock.calls[0][1]?.body as string);
        expect(form.get('location_id')).toBe('378590115336095');
        expect(form.get('collaborators')).toBe(collaborators.length ? JSON.stringify(collaborators) : null);
        expect(http.mock.calls.filter(([url]) => String(url).endsWith('/media_publish'))).toHaveLength(1);
      },
    );

    it.each([undefined, ''])('sends no location for %j', async (locationId) => {
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' }))
        .mockResolvedValueOnce(finished()).mockResolvedValueOnce(Response.json({ id: 'post' }));
      await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key, { locationId });
      expect(new URLSearchParams(http.mock.calls[0][1]?.body as string).has('location_id')).toBe(false);
    });

    it('retries container creation once without the location, keeps other fields, and publishes only once', async () => {
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ error: { message: 'Invalid location' } }, { status: 400 }))
        .mockResolvedValueOnce(Response.json({ id: 'retry-container' })).mockResolvedValueOnce(finished())
        .mockResolvedValueOnce(Response.json({ id: 'post' }));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', tags, key,
        { collaborators: ['chemmariasherman'], locationId: '123' })).toEqual({ ok: true, id: 'post', locationDropped: 'Invalid location' });
      expect(http.mock.calls.map(([url]) => String(url).split('?')[0])).toEqual([
        'https://graph.facebook.com/v25.0/account/media', 'https://graph.facebook.com/v25.0/account/media',
        'https://graph.facebook.com/v25.0/retry-container', 'https://graph.facebook.com/v25.0/account/media_publish',
      ]);
      const initial = new URLSearchParams(http.mock.calls[0][1]?.body as string);
      const retry = new URLSearchParams(http.mock.calls[1][1]?.body as string);
      expect(initial.get('location_id')).toBe('123');
      initial.delete('location_id');
      expect([...retry]).toEqual([...initial]);
      expect(new URLSearchParams(http.mock.calls[3][1]?.body as string).get('creation_id')).toBe('retry-container');
    });

    it('returns the second creation error without polling or publishing when the fallback fails', async () => {
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ error: { message: 'Invalid location' } }))
        .mockResolvedValueOnce(Response.json({ error: { message: 'Invalid image' } }));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key, { locationId: '123' }))
        .toEqual({ ok: false, error: 'Invalid image' });
      expect(http).toHaveBeenCalledTimes(2);
      expect(http.mock.calls.every(([url]) => String(url).endsWith('/media'))).toBe(true);
    });

    it('retries a network refusal at creation without exposing private exception details', async () => {
      const http = vi.spyOn(global, 'fetch').mockRejectedValueOnce(new Error('private request details'))
        .mockResolvedValueOnce(Response.json({ id: 'container' })).mockResolvedValueOnce(finished())
        .mockResolvedValueOnce(Response.json({ id: 'post' }));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key, { locationId: '123' }))
        .toEqual({ ok: true, id: 'post', locationDropped: 'Instagram request could not be completed' });
      expect(http).toHaveBeenCalledTimes(4);
    });

    it('does not retry a publish refusal even when the container carried a location', async () => {
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' }))
        .mockResolvedValueOnce(finished()).mockResolvedValueOnce(Response.json({ error: { message: 'Publish refused' } }));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key, { locationId: '123' }))
        .toEqual({ ok: false, error: 'Publish refused' });
      expect(http).toHaveBeenCalledTimes(3);
    });

    it('creates, waits for the container to finish, then publishes a v25.0 container with both tag positions', async () => {
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' }))
        .mockResolvedValueOnce(finished()).mockResolvedValueOnce(Response.json({ id: 'post' }));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', tags, key)).toEqual({ ok: true, id: 'post' });
      const urls = http.mock.calls.map(([url]) => String(url));
      expect(urls).toHaveLength(3);
      expect(urls[0]).toBe('https://graph.facebook.com/v25.0/account/media');
      expect(urls[1].startsWith('https://graph.facebook.com/v25.0/container?')).toBe(true);
      const query = new URL(urls[1]).searchParams;
      expect(query.get('fields')).toBe('status_code,status');
      expect(query.get('access_token')).toBe(key.accessToken);
      expect(urls[2]).toBe('https://graph.facebook.com/v25.0/account/media_publish');
      const form = new URLSearchParams(http.mock.calls[0][1]?.body as string);
      expect(form.get('image_url')).toBe('https://example.com/image.jpg');
      expect(form.get('caption')).toBe('Caption');
      expect(JSON.parse(form.get('user_tags')!)).toEqual(tags);
      expect(form.get('access_token')).toBe(key.accessToken);
      expect(new URLSearchParams(http.mock.calls[2][1]?.body as string).get('creation_id')).toBe('container');
    });

    it('keeps polling while the container is IN_PROGRESS, then publishes once it is FINISHED', async () => {
      vi.useFakeTimers();
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' }))
        .mockResolvedValueOnce(Response.json({ status_code: 'IN_PROGRESS' }))
        .mockResolvedValueOnce(Response.json({ status_code: 'IN_PROGRESS' }))
        .mockResolvedValueOnce(finished()).mockResolvedValueOnce(Response.json({ id: 'post' }));
      const result = publishToInstagram('Caption', 'https://example.com/image.jpg', [], key);
      await vi.advanceTimersByTimeAsync(CONTAINER_POLL_MS * 2);
      expect(await result).toEqual({ ok: true, id: 'post' });
      expect(http.mock.calls.map(([url]) => String(url).split('?')[0])).toEqual([
        'https://graph.facebook.com/v25.0/account/media',
        'https://graph.facebook.com/v25.0/container', 'https://graph.facebook.com/v25.0/container', 'https://graph.facebook.com/v25.0/container',
        'https://graph.facebook.com/v25.0/account/media_publish',
      ]);
    });

    it.each([
      [{ status_code: 'ERROR', status: 'Error: Media upload has failed' }, 'Instagram could not process the image (ERROR: Error: Media upload has failed)'],
      [{ status_code: 'EXPIRED' }, 'Instagram could not process the image (EXPIRED)'],
      [{ error: { message: 'status denied' } }, 'status denied'],
      [{ error: {} }, 'Instagram container status check failed'],
    ])('does not publish when the container status check answers %j', async (status, error) => {
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' }))
        .mockResolvedValueOnce(Response.json(status));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key)).toEqual({ ok: false, error });
      expect(http).toHaveBeenCalledTimes(2);
      expect(http.mock.calls.some(([url]) => String(url).endsWith('/media_publish'))).toBe(false);
    });

    it('gives up without publishing when the container is still IN_PROGRESS after the maximum polls', async () => {
      vi.useFakeTimers();
      const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' }))
        .mockImplementation(() => Promise.resolve(Response.json({ status_code: 'IN_PROGRESS' })));
      const result = publishToInstagram('Caption', 'https://example.com/image.jpg', [], key);
      await vi.advanceTimersByTimeAsync(CONTAINER_POLL_MS * CONTAINER_MAX_POLLS);
      expect(await result).toEqual({ ok: false, error: 'Instagram did not finish processing the image in time' });
      expect(http).toHaveBeenCalledTimes(1 + CONTAINER_MAX_POLLS);
      expect(http.mock.calls.some(([url]) => String(url).endsWith('/media_publish'))).toBe(false);
    });

    it.each([
      [{ error: { message: 'tag refused' } }, 'tag refused'],
      [{}, 'Instagram media container creation failed'],
    ])('refuses a failed container', async (response, error) => {
      const http = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(response));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key)).toEqual({ ok: false, error });
      expect(http).toHaveBeenCalledTimes(1);
    });

    it.each([
      [{ error: { message: 'expired key' } }, 'expired key'],
      [{}, 'Instagram publish failed'],
    ])('passes through a publish refusal', async (response, error) => {
      vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ id: 'container' })).mockResolvedValueOnce(finished())
        .mockResolvedValueOnce(Response.json(response));
      expect(await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key)).toEqual({ ok: false, error });
    });

    it('refuses unsuccessful HTTP responses even when they contain an id', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ id: 'bad' }, { status: 500 }));
      expect((await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key)).error).toBe('Instagram request failed');
    });

    it('does not expose request details from network exceptions', async () => {
      vi.spyOn(global, 'fetch').mockRejectedValue(new Error('private request details'));
      expect((await publishToInstagram('Caption', 'https://example.com/image.jpg', [], key)).error).toBe('Instagram request could not be completed');
    });
  });

  describe('getInstagramKey', () => {
    it('reads the two Instagram settings when both are present', () => {
      vi.stubEnv('META_IG_USER_ID', 'ig-user-123');
      vi.stubEnv('META_IG_ACCESS_TOKEN', 'token-abc');
      expect(getInstagramKey()).toEqual({ userId: 'ig-user-123', accessToken: 'token-abc' });
    });

    it.each([
      ['', 'token-abc'],
      ['ig-user-123', ''],
      ['', ''],
    ])('returns null when either setting is empty string: userId="%s", token="%s"', (userId, token) => {
      vi.stubEnv('META_IG_USER_ID', userId);
      vi.stubEnv('META_IG_ACCESS_TOKEN', token);
      expect(getInstagramKey()).toBeNull();
    });

    it.each([
      ['META_IG_USER_ID', 'META_IG_ACCESS_TOKEN'],
      ['META_IG_ACCESS_TOKEN', 'META_IG_USER_ID'],
    ])('returns null when %s is absent', (absentKey, presentKey) => {
      vi.stubEnv(presentKey, 'val');
      delete process.env[absentKey];
      expect(getInstagramKey()).toBeNull();
    });
  });
});

describe('Facebook Page publishing', () => {
  const page = { pageId: 'duo-page', accessToken: 'fixture-key' };
  const accounts = () => Response.json({ data: [{ id: 'other-page', access_token: 'other-token' }, { id: 'duo-page', access_token: 'page-token' }] });
  const refusal = (code: number, message: string, status = 400) => Response.json({ error: { code, message } }, { status });
  const image = 'https://example.com/image.jpg';
  const unknown = { state: 'unknown', error: 'Facebook did not confirm the post. Check the Page before posting again.' };
  // The first answer is always the Page token; the rest answer each photo send.
  const mockPhotoAnswers = (...answers: (Response | Error)[]) => {
    const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(accounts());
    for (const answer of answers) {
      if (answer instanceof Error) http.mockRejectedValueOnce(answer);
      else http.mockResolvedValueOnce(answer);
    }
    return http;
  };
  const sentForm = (http: ReturnType<typeof mockPhotoAnswers>, call: number) => (
    Object.fromEntries(new URLSearchParams(http.mock.calls[call][1]?.body as string))
  );

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('posts the picture, caption and place with the token of the configured Page only', async () => {
    const http = mockPhotoAnswers(Response.json({ id: 'photo', post_id: 'duo-page_post' }));
    expect(await publishToFacebookPage('Caption', image, page, '378590115336095')).toEqual({ state: 'posted', id: 'duo-page_post' });
    expect(http).toHaveBeenCalledTimes(2);
    const lookup = new URL(String(http.mock.calls[0][0]));
    expect(`${lookup.origin}${lookup.pathname}`).toBe('https://graph.facebook.com/v25.0/me/accounts');
    expect(lookup.searchParams.get('access_token')).toBe('fixture-key');
    expect(http.mock.calls[1][0]).toBe('https://graph.facebook.com/v25.0/duo-page/photos');
    expect(http.mock.calls[1][1]?.method).toBe('POST');
    // No person tag, and the Page's own token rather than the publishing key.
    expect(sentForm(http, 1)).toEqual({ url: image, caption: 'Caption', access_token: 'page-token', place: '378590115336095' });
  });

  it.each([undefined, ''])('sends no place for %j, and falls back to the photo id', async (place) => {
    const http = mockPhotoAnswers(Response.json({ id: 'photo' }));
    expect(await publishToFacebookPage('Caption', image, page, place)).toEqual({ state: 'posted', id: 'photo' });
    expect(sentForm(http, 1)).not.toHaveProperty('place');
  });

  it('reads the Page token again for every announcement', async () => {
    const http = mockPhotoAnswers(Response.json({ id: 'one' })).mockResolvedValueOnce(accounts()).mockResolvedValueOnce(Response.json({ id: 'two' }));
    await publishToFacebookPage('Caption', image, page);
    await publishToFacebookPage('Caption', image, page);
    expect(http.mock.calls.filter(([url]) => String(url).includes('/me/accounts'))).toHaveLength(2);
  });

  it('makes no request when the Page is not configured', async () => {
    const http = vi.spyOn(global, 'fetch');
    expect(await publishToFacebookPage('Caption', image, null)).toEqual({ state: 'unconfigured', error: 'Facebook Page not configured' });
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['the key is refused', () => refusal(190, 'Session has expired'), 'Session has expired'],
    ['the refusal has no message', () => Response.json({ error: {} }, { status: 400 }), 'Facebook refused the publishing key'],
    ['the Page is missing', () => Response.json({ data: [{ id: 'other-page', access_token: 'other-token' }] }), 'The publishing key has no access to the Facebook Page'],
    ['the Page has no token', () => Response.json({ data: [{ id: 'duo-page' }] }), 'The publishing key has no access to the Facebook Page'],
    ['the list is missing', () => Response.json({}), 'The publishing key has no access to the Facebook Page'],
    ['the lookup fails without saying why', () => Response.json({}, { status: 503 }), 'Facebook could not be reached, so nothing was posted'],
  ])('sends no photo when %s', async (_label, answer, error) => {
    const http = vi.spyOn(global, 'fetch').mockResolvedValueOnce(answer());
    expect(await publishToFacebookPage('Caption', image, page)).toEqual({ state: 'failed', error });
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('reports a failed token read as nothing posted, without exception details', async () => {
    const http = vi.spyOn(global, 'fetch').mockRejectedValueOnce(new Error('private request details'));
    expect(await publishToFacebookPage('Caption', image, page)).toEqual({ state: 'failed', error: 'Facebook could not be reached, so nothing was posted' });
    expect(http).toHaveBeenCalledTimes(1);
  });

  it.each([
    [100, 'Invalid parameter'],
    [210, 'The place is not visible'],
  ])('sends the photo once more without a refused place (code %i)', async (code, message) => {
    const http = mockPhotoAnswers(refusal(code, message), Response.json({ id: 'photo', post_id: 'post' }));
    expect(await publishToFacebookPage('Caption', image, page, '123')).toEqual({ state: 'posted', id: 'post', placeDropped: message });
    expect(http).toHaveBeenCalledTimes(3);
    const { place, ...rest } = sentForm(http, 1);
    expect(place).toBe('123');
    expect(sentForm(http, 2)).toEqual(rest);
  });

  it('reports only the second refusal when the place was not the problem', async () => {
    const http = mockPhotoAnswers(refusal(100, 'Invalid parameter'), refusal(324, 'Missing or invalid image file'));
    expect(await publishToFacebookPage('Caption', image, page, '123')).toEqual({ state: 'failed', error: 'Missing or invalid image file' });
    expect(http).toHaveBeenCalledTimes(3);
  });

  it('keeps the dropped place on record when the second send is not confirmed', async () => {
    mockPhotoAnswers(refusal(100, 'Invalid place'), new Error('socket closed'));
    expect(await publishToFacebookPage('Caption', image, page, '123')).toEqual({ ...unknown, placeDropped: 'Invalid place' });
  });

  it.each([
    ['a refusal that is not about the place', '123', 200, 'Permissions error'],
    ['an invalid parameter when no place was sent', undefined, 100, 'Invalid parameter'],
  ])('does not send again after %s', async (_label, place, code, message) => {
    const http = mockPhotoAnswers(refusal(code, message));
    expect(await publishToFacebookPage('Caption', image, page, place)).toEqual({ state: 'failed', error: message });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a lost connection', () => new Error('private request details')],
    ['a timeout', () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['a server error naming the place', () => refusal(100, 'Invalid place', 500)],
    ['an unknown error', () => refusal(1, 'An unknown error occurred')],
    ['a temporary outage', () => refusal(2, 'Service temporarily unavailable')],
    ['a page that is not JSON', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['a success without an id', () => Response.json({})],
    ['an error status without a reason', () => Response.json({ id: 'photo' }, { status: 503 })],
  ])('never sends again after %s, because the photo may be live', async (_label, answer) => {
    const http = mockPhotoAnswers(answer());
    expect(await publishToFacebookPage('Caption', image, page, '123')).toEqual(unknown);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('keeps both tokens out of the reported error', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(refusal(190, 'Malformed access token fixture-key'));
    expect((await publishToFacebookPage('Caption', image, page)).error).toBe('Malformed access token [hidden]');
    vi.restoreAllMocks();
    mockPhotoAnswers(refusal(190, 'Malformed access token page-token'));
    expect((await publishToFacebookPage('Caption', image, page)).error).toBe('Malformed access token [hidden]');
  });

  it('gives every request of one delivery the same deadline', async () => {
    const http = mockPhotoAnswers(refusal(100, 'Invalid place'), Response.json({ id: 'photo' }));
    await publishToFacebookPage('Caption', image, page, '123');
    const signals = http.mock.calls.map(([, init]) => init?.signal);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(new Set(signals).size).toBe(1);
  });

  it.each([
    ['duo-page', 'token-abc', { pageId: 'duo-page', accessToken: 'token-abc' }],
    ['', 'token-abc', null],
    ['duo-page', '', null],
  ])('reads the Page settings: page "%s", key "%s"', (pageId, token, expected) => {
    vi.stubEnv('META_FB_PAGE_ID', pageId);
    vi.stubEnv('META_IG_ACCESS_TOKEN', token);
    expect(getFacebookPage()).toEqual(expected);
  });
});
