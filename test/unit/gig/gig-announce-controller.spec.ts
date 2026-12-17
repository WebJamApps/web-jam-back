import type { Request, Response } from 'express';
import fs from 'node:fs';
import controller from '#src/model/gig/gig-controller.js';
import userModel from '#src/model/user/user-facade.js';
import { getFacebookPage, getInstagramKey, publishToFacebookPage, publishToInstagram } from '#src/lib/meta-publish.js';
vi.mock('#src/lib/meta-publish.js', () => ({
  getFacebookPage: vi.fn(), getInstagramKey: vi.fn(), publishToFacebookPage: vi.fn(), publishToInstagram: vi.fn(),
}));
const c = controller as unknown as {
  model: {
    findById(id: string): Promise<unknown>;
    findOneAndUpdate(filter: Record<string, unknown>, changes: unknown): Promise<unknown>;
  };
  announce(req: Request, res: Response): Promise<unknown>;
  getDefaultPromoImage(req: Request, res: Response): Promise<unknown>;
};
const id = '507f1f77bcf86cd799439011';
const defaultArtistFilter = {
  _id: id,
  $or: [{ artist: { $exists: false } }, { artist: null }, { artist: 'jammusic' }],
};
const key = { userId: 'account', accessToken: 'fixture-key' };
const page = { pageId: 'duo-page', accessToken: 'fixture-key' };
const announcementId = '3f6d2c1e-0000-4000-8000-000000000001';
describe('Gig announce', () => {
  let res: Response;
  beforeEach(() => {
    res = { status: vi.fn().mockReturnThis(), json: vi.fn(), sendFile: vi.fn() } as unknown as Response;
    vi.spyOn(userModel, 'findById').mockResolvedValue({ artist: 'jammusic', privileges: ['gig:announce'] });
    vi.spyOn(c.model, 'findById').mockResolvedValue({ promoImageUrl: 'https://example.com/promo.png' });
    vi.spyOn(c.model, 'findOneAndUpdate').mockResolvedValue({});
    vi.mocked(getInstagramKey).mockReturnValue(key);
    vi.mocked(publishToInstagram).mockResolvedValue({ ok: true, id: 'post' });
    vi.mocked(getFacebookPage).mockReturnValue(page);
    vi.mocked(publishToFacebookPage).mockResolvedValue({ state: 'posted', id: 'fb-post' });
  });
  afterEach(() => vi.restoreAllMocks());
  const announce = (body: unknown, gigId = id) => c.announce({
    user: 'admin', params: { id: gigId }, body, protocol: 'http', get: () => 'localhost:7000',
  } as unknown as Request, res);
  it('saves the source before publishing the public JPEG with both tags', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1790000000000);
    await announce({ caption: '<p>Hi <a href="https://example.com">there</a></p>', imageUrl: 'https://example.com/custom.png',
      userTags: ['chemmariasherman', 'venue.name'] });
    expect(c.model.findOneAndUpdate).toHaveBeenNthCalledWith(
      1,
      defaultArtistFilter,
      { announceImageUrl: 'https://example.com/custom.png' },
    );
    expect(publishToInstagram).toHaveBeenCalledWith('Hi https://example.com', `http://localhost:7000/gig/${id}/announce-image/1790000000000.jpg`, [
      { username: 'chemmariasherman', x: 0.25, y: 0.85 }, { username: 'venue.name', x: 0.75, y: 0.85 },
    ], key, { collaborators: [], locationId: undefined });
    expect(c.model.findOneAndUpdate).toHaveBeenNthCalledWith(2, defaultArtistFilter, {
      $set: { announcedAt: expect.any(Date) },
      $push: { announcements: { at: expect.any(Date), imageUrl: 'https://example.com/custom.png' } },
    });
    expect(res.json).toHaveBeenCalledWith({ instagram: { ok: true, id: 'post' } });
  });
  it('gives Instagram a new image address for every announcement of one gig (#1252)', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1790000000000);
    await announce({ caption: 'Hi' });
    now.mockReturnValue(1790000060000);
    await announce({ caption: 'Hi' });
    expect(vi.mocked(publishToInstagram).mock.calls.map((call) => call[1])).toEqual([
      `http://localhost:7000/gig/${id}/announce-image/1790000000000.jpg`,
      `http://localhost:7000/gig/${id}/announce-image/1790000060000.jpg`,
    ]);
  });
  it('uses the gig source and preserves the venue position when Maria is cleared', async () => {
    await announce({ caption: 'Hi', userTags: ['', 'venue'] });
    expect(c.model.findOneAndUpdate).toHaveBeenCalledWith(defaultArtistFilter, { announceImageUrl: 'https://example.com/promo.png' });
    expect(publishToInstagram).toHaveBeenCalledWith('Hi', expect.any(String), [{ username: 'venue', x: 0.75, y: 0.85 }], key,
      { collaborators: [], locationId: undefined });
  });
  it('uses the default source and accepts omitted tags', async () => {
    vi.mocked(c.model.findById).mockResolvedValue({});
    await announce({ caption: 'Hi' });
    expect(c.model.findOneAndUpdate).toHaveBeenCalledWith(
      defaultArtistFilter,
      { announceImageUrl: 'http://localhost:7000/gig/promo-default.jpg' },
    );
    expect(publishToInstagram).toHaveBeenCalledWith('Hi', expect.any(String), [], key, { collaborators: [], locationId: undefined });
  });
  it.each([[], ['chemmariasherman'], ['one', 'two', 'three']].map((collaborators) => ({ collaborators })))(
    'passes collaborators through without changing tags: %j', async ({ collaborators }) => {
      await announce({ caption: 'Hi', collaborators, locationId: '378590115336095' });
      expect(publishToInstagram).toHaveBeenCalledWith('Hi', expect.any(String), [], key,
        { collaborators, locationId: '378590115336095' });
    },
  );
  it.each([undefined, ''])('omits an empty or absent location: %j', async (locationId) => {
    await announce({ caption: 'Hi', locationId });
    expect(publishToInstagram).toHaveBeenCalledWith('Hi', expect.any(String), [], key, { collaborators: [], locationId: undefined });
  });
  it('returns the location warning after a successful fallback', async () => {
    vi.mocked(publishToInstagram).mockResolvedValue({ ok: true, id: 'post', locationDropped: 'Location refused' });
    await announce({ caption: 'Hi', locationId: '123' });
    expect(res.json).toHaveBeenCalledWith({ instagram: { ok: true, id: 'post', locationDropped: 'Location refused' } });
  });
  it.each([
    {}, { caption: 1 }, { caption: ' ' }, { caption: 'Hi', imageUrl: {} },
    { caption: 'Hi', imageUrl: 'not-a-url' }, { caption: 'Hi', imageUrl: 'ftp://example.com/image.jpg' }, { caption: 'Hi', imageUrl: '' },
    ...['@venue', 'bad name', 'venue\n', 'a'.repeat(31), 1, null, {}].map((tag) => ({ caption: 'Hi', userTags: [tag] })),
    { caption: 'Hi', userTags: 'venue' }, { caption: 'Hi', userTags: ['a', 'b', 'c'] },
    ...['bad name', '@venue', 'venue\n', '', 'a'.repeat(31), null, 5, {}].map((name) => ({ caption: 'Hi', collaborators: [name] })),
    { caption: 'Hi', collaborators: ['a', 'b', 'c', 'd'] }, { caption: 'Hi', collaborators: 'venue' }, { caption: 'Hi', collaborators: null },
    ...['12a', '-5', '123456789012345678901', '123\n', null, 123, {}, []].map((locationId) => ({ caption: 'Hi', locationId })),
  ])('refuses malformed input without publishing: %j', async (body) => {
    await announce(body);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(publishToInstagram).not.toHaveBeenCalled();
    expect(c.model.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it('rejects invalid ids', async () => {
    await announce({ caption: 'Hi' }, 'invalid');
    expect(res.status).toHaveBeenCalledWith(400);
  });
  it.each([[null, 401], [{ privileges: ['other'] }, 403], [{ userType: 'user' }, 403]])('refuses unauthorized users', async (user, status) => {
    vi.mocked(userModel.findById).mockResolvedValue(user);
    await announce({ caption: 'Hi' });
    expect(res.status).toHaveBeenCalledWith(status);
    expect(publishToInstagram).not.toHaveBeenCalled();
  });
  it('allows the admin role fallback', async () => {
    vi.mocked(userModel.findById).mockResolvedValue({ userType: 'JaM-admin' });
    await announce({ caption: 'Hi' });
    expect(res.status).toHaveBeenCalledWith(200);
  });
  it('reports an authorization lookup error', async () => {
    vi.mocked(userModel.findById).mockRejectedValue(new Error('db unavailable'));
    await announce({ caption: 'Hi' });
    expect(res.status).toHaveBeenCalledWith(500);
  });
  it('refuses non-default artist gigs before calling either publisher even when duo Meta config is present', async () => {
    vi.mocked(userModel.findById).mockResolvedValue({ userType: 'tim-admin', artist: 'tim', privileges: ['gig:announce'] });
    vi.mocked(c.model.findById).mockResolvedValue({ artist: 'tim', promoImageUrl: 'https://example.com/promo.png' });
    await announce({ announcementId, caption: 'Tim show tonight' });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ message: 'Social announce is not configured for this artist' });
    expect(publishToInstagram).not.toHaveBeenCalled();
    expect(publishToFacebookPage).not.toHaveBeenCalled();
    expect(c.model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('stops before publishing if ownership transfers before saving announceImageUrl', async () => {
    vi.mocked(c.model.findOneAndUpdate).mockResolvedValueOnce(null);
    await announce({ announcementId, caption: 'Hi' });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: 'not authorized for this artist' });
    expect(publishToInstagram).not.toHaveBeenCalled();
    expect(publishToFacebookPage).not.toHaveBeenCalled();
    expect(c.model.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(c.model.findOneAndUpdate).toHaveBeenCalledWith(defaultArtistFilter, { announceImageUrl: 'https://example.com/promo.png' });
  });

  it('keeps the post-publish history update scoped to the default artist when ownership transfers during publication', async () => {
    vi.mocked(c.model.findOneAndUpdate).mockResolvedValueOnce({}).mockResolvedValueOnce(null);
    await announce({ announcementId, caption: 'Hi' });
    expect(c.model.findOneAndUpdate).toHaveBeenNthCalledWith(2, defaultArtistFilter, {
      $set: { announcedAt: expect.any(Date) },
      $push: { announcements: { at: expect.any(Date), imageUrl: 'https://example.com/promo.png' } },
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      announcementId, instagram: { ok: true, id: 'post' }, facebook: { state: 'posted', id: 'fb-post' },
    });
  });

  it('reports absent configuration without publishing', async () => {
    vi.mocked(getInstagramKey).mockReturnValue(null);
    await announce({ caption: 'Hi' });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ message: 'Instagram announce is not configured' });
    expect(publishToInstagram).not.toHaveBeenCalled();
  });
  it.each([null, new Error('lookup failed')])('handles a missing or unreadable gig', async (result) => {
    if (result instanceof Error) vi.mocked(c.model.findById).mockRejectedValue(result);
    else vi.mocked(c.model.findById).mockResolvedValue(result);
    await announce({ caption: 'Hi' });
    expect(res.status).toHaveBeenCalledWith(result ? 500 : 400);
    expect(publishToInstagram).not.toHaveBeenCalled();
  });
  it('does not publish when saving the source fails', async () => {
    vi.mocked(c.model.findOneAndUpdate).mockRejectedValue(new Error('db unavailable'));
    await announce({ caption: 'Hi' });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(publishToInstagram).not.toHaveBeenCalled();
  });
  it('passes through refusal without stamping announcedAt', async () => {
    vi.mocked(publishToInstagram).mockResolvedValue({ ok: false, error: 'tag refused' });
    await announce({ caption: 'Hi' });
    expect(c.model.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ instagram: { ok: false, error: 'tag refused' } });
  });
  it('preserves success when the stamp fails', async () => {
    vi.mocked(c.model.findOneAndUpdate).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('db unavailable'));
    await announce({ caption: 'Hi' });
    expect(res.json).toHaveBeenCalledWith({ instagram: { ok: true, id: 'post' } });
  });
  describe('with an announcementId (#1255)', () => {
    const stamped = () => vi.mocked(c.model.findOneAndUpdate).mock.calls.length === 2;

    it('sends the Page the same caption and picture address as Instagram, with the location as its place', async () => {
      await announce({ announcementId, caption: '<p>Hi</p>', userTags: ['chemmariasherman'], locationId: '378590115336095' });
      const [caption, imageUrl] = vi.mocked(publishToInstagram).mock.calls[0];
      expect(publishToFacebookPage).toHaveBeenCalledExactlyOnceWith(caption, imageUrl, page, '378590115336095');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ announcementId, instagram: { ok: true, id: 'post' }, facebook: { state: 'posted', id: 'fb-post' } });
    });

    it('leaves a request without one on Instagram alone', async () => {
      await announce({ caption: 'Hi', locationId: '123' });
      expect(publishToFacebookPage).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ instagram: { ok: true, id: 'post' } });
    });

    it('starts both posts without either waiting on the other', async () => {
      let finishInstagram: (result: { ok: boolean }) => void = () => undefined;
      vi.mocked(publishToInstagram).mockReturnValue(new Promise((resolve) => { finishInstagram = resolve; }));
      const pending = announce({ announcementId, caption: 'Hi' });
      await vi.waitFor(() => expect(publishToFacebookPage).toHaveBeenCalled());
      expect(res.json).not.toHaveBeenCalled();
      finishInstagram({ ok: true });
      await pending;
      expect(res.json).toHaveBeenCalled();
    });

    it.each([
      [{ ok: true, id: 'post' }, { state: 'failed', error: 'refused' }, true],
      [{ ok: false, error: 'tag refused' }, { state: 'posted', id: 'fb-post', placeDropped: 'Invalid place' }, true],
      [{ ok: false, error: 'tag refused' }, { state: 'failed', error: 'refused' }, false],
      [{ ok: false, error: 'tag refused' }, { state: 'unknown', error: 'not confirmed' }, false],
    ] as const)('reports each result on its own and records a confirmed post once: %j, %j', async (instagram, facebook, recorded) => {
      vi.mocked(publishToInstagram).mockResolvedValue(instagram);
      vi.mocked(publishToFacebookPage).mockResolvedValue(facebook);
      await announce({ announcementId, caption: 'Hi' });
      expect(res.json).toHaveBeenCalledWith({ announcementId, instagram, facebook });
      expect(stamped()).toBe(recorded);
    });

    it('marks only Instagram as unconfigured and still posts to the Page', async () => {
      vi.mocked(getInstagramKey).mockReturnValue(null);
      await announce({ announcementId, caption: 'Hi' });
      expect(publishToInstagram).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        announcementId, instagram: { ok: false, error: 'Instagram announce is not configured' }, facebook: { state: 'posted', id: 'fb-post' },
      });
    });

    it('still posts to Instagram when the Page is not configured', async () => {
      vi.mocked(getFacebookPage).mockReturnValue(null);
      await announce({ announcementId, caption: 'Hi' });
      expect(publishToInstagram).toHaveBeenCalled();
      expect(publishToFacebookPage).toHaveBeenCalledWith('Hi', expect.any(String), null, undefined);
    });

    it('keeps the 500 answer when nothing is configured', async () => {
      vi.mocked(getInstagramKey).mockReturnValue(null);
      vi.mocked(getFacebookPage).mockReturnValue(null);
      await announce({ announcementId, caption: 'Hi' });
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Instagram announce is not configured' });
      expect(publishToFacebookPage).not.toHaveBeenCalled();
    });

    it.each(['', ' ', 'has space', 'line\n', 'a'.repeat(65), 7, null, {}, []])('refuses a malformed id without posting: %j', async (badId) => {
      await announce({ announcementId: badId, caption: 'Hi' });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(publishToInstagram).not.toHaveBeenCalled();
      expect(publishToFacebookPage).not.toHaveBeenCalled();
      expect(c.model.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });
  it.each([true, false])('serves the default photo or returns 404', async (exists) => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(exists);
    await c.getDefaultPromoImage({} as Request, res);
    if (exists) expect(res.sendFile).toHaveBeenCalled();
    else expect(res.status).toHaveBeenCalledWith(404);
  });
});
