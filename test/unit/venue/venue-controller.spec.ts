/* eslint-disable @typescript-eslint/no-explicit-any */
import mongoose from 'mongoose';
import controller from '#src/model/venue/venue-controller.js';
import userModel from '#src/model/user/user-facade.js';
import gigModel from '#src/model/gig/gig-facade.js';
import venueModel from '#src/model/venue/venue-facade.js';
import venueSchema from '#src/model/venue/venue-schema.js';

// Census behavior is exercised with real helpers in venue-census.spec.ts.
vi.mock('#src/model/venue/census-geocoder.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('#src/model/venue/census-geocoder.js')>(),
  censusLocationUpdate: async () => ({}),
}));

// The location-number match reads the listings copy; its real behavior is
// exercised in venue-router.spec.ts (#1253). Unit tests here find no listing.
vi.mock('#src/model/venue/facebook-page-id-match.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('#src/model/venue/facebook-page-id-match.js')>(),
  findFacebookPageId: async () => undefined,
}));

const c = controller as any;

describe('Venue Controller', () => {
  let status = 0;
  let payload: any;
  const resStub: any = {
    status: (s: number) => {
      status = s;
      return { json: (obj: any) => { payload = obj; return obj; } };
    },
  };

  // Default: an AI-agent identity holding every venue capability.
  const asAgent = (privileges = ['venue:create', 'venue:edit', 'venue:delete']) => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges }));
  };

  beforeEach(() => {
    status = 0;
    payload = undefined;
    asAgent();
    // #958 — listVenues/getVenue now always call gigModel.find once (for
    // attachGigLinks); default it to empty so tests that don't care about gig
    // linkage never hit the real DB. Tests exercising the linkage override this.
    (gigModel as any).find = vi.fn(() => Promise.resolve([]));
    // #983 — createVenue's non-blocking email-elsewhere notice calls
    // model.findOne whenever the body has an email; default it to null so a
    // test that doesn't care about the notice never hits the real DB.
    (venueModel as any).findOne = vi.fn(() => Promise.resolve(null));
  });

  describe('instagramUsername writes', () => {
    const id = '507f1f77bcf86cd799439011';
    const base = { name: 'The Spot', address: '1 Main St', zipCode: '24153' };
    const invalidValues = ['@venue', 'venue name', 'a'.repeat(31), 'café', 'venue\n', null, 123, {}, []];

    for (const method of ['createVenue', 'updateVenue'] as const) {
      it.each(invalidValues)(`${method} refuses invalid username %j without writing`, async (instagramUsername) => {
        const create = vi.fn();
        const update = vi.fn();
        c.model.create = create;
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: { ...base, instagramUsername } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('instagramUsername');
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });

      it.each(['Venue.name_123', 'a'.repeat(30), 'a', ''])(`${method} stores valid username %j`, async (instagramUsername) => {
        c.model.find = vi.fn().mockResolvedValue([]);
        c.model.findById = vi.fn().mockResolvedValue(null);
        const create = vi.fn((body: Record<string, unknown>) => Promise.resolve({ _id: id, ...body }));
        const update = vi.fn((_id: string, body: Record<string, unknown>) => Promise.resolve({ _id, ...body }));
        c.model.create = create;
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: { ...base, instagramUsername } }, resStub);
        expect(status).toBe(method === 'createVenue' ? 201 : 200);
        expect(payload.instagramUsername).toBe(instagramUsername);
        const written = method === 'createVenue' ? create.mock.calls[0][0] : update.mock.calls[0][1];
        expect(written.instagramUsername).toBe(instagramUsername);
      });

      it.each([
        { $set: { instagramUsername: '@bad' } },
        { $unset: { instagramUsername: '' } },
        { $rename: { notes: 'instagramUsername' } },
        { 'instagramUsername.nested': 'bad' },
      ])(`${method} refuses alternate username update %j`, async (alternate) => {
        const create = vi.fn();
        const update = vi.fn();
        c.model.create = create;
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: { ...base, ...alternate } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('instagramUsername');
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });
    }

    it.each(['createVenue', 'updateVenue'] as const)('%s preserves a stored username when omitted', async (method) => {
      const existing = { _id: id, ...base, instagramUsername: 'stored.venue' };
      c.model.find = vi.fn().mockResolvedValue([existing]);
      c.model.findById = vi.fn().mockResolvedValue(existing);
      const update = vi.fn((_id: string, body: Record<string, unknown>) => Promise.resolve({ ...existing, ...body }));
      c.model.findByIdAndUpdate = update;
      await c[method]({ user: 'a', params: { id }, body: { ...base } }, resStub);
      expect(status).toBe(200);
      expect(payload.instagramUsername).toBe('stored.venue');
      expect(update.mock.calls[0][1]).not.toHaveProperty('instagramUsername');
    });
  });

  describe('facebookPageId writes', () => {
    const id = '507f1f77bcf86cd799439011';
    const base = { name: 'The Spot', address: '1 Main St', zipCode: '24153' };
    for (const method of ['createVenue', 'updateVenue'] as const) {
      it.each(['abc', '123456789012345678901', '-5', '123\n', '12 3', null, 123, {}, []])(
        `${method} refuses invalid Page ID %j before writing`, async (facebookPageId) => {
          const create = vi.fn();
          const update = vi.fn();
          c.model.create = create;
          c.model.findByIdAndUpdate = update;
          await c[method]({ user: 'a', params: { id }, body: { ...base, facebookPageId } }, resStub);
          expect(status).toBe(400);
          expect(payload.message).toContain('facebookPageId');
          expect(create).not.toHaveBeenCalled();
          expect(update).not.toHaveBeenCalled();
        },
      );
      it.each(['378590115336095', '12345678901234567890', '00123', ''])(
        `${method} saves or clears Page ID %j`, async (facebookPageId) => {
          c.model.find = vi.fn().mockResolvedValue([]);
          c.model.findById = vi.fn().mockResolvedValue(null);
          const create = vi.fn((body: Record<string, unknown>) => Promise.resolve({ _id: id, ...body }));
          const update = vi.fn((_id: string, body: Record<string, unknown>) => Promise.resolve({ _id, ...body }));
          c.model.create = create;
          c.model.findByIdAndUpdate = update;
          await c[method]({ user: 'a', params: { id }, body: { ...base, facebookPageId } }, resStub);
          expect(status).toBe(method === 'createVenue' ? 201 : 200);
          expect(payload.facebookPageId).toBe(facebookPageId);
          const written = method === 'createVenue' ? create.mock.calls[0][0] : update.mock.calls[0][1];
          expect(written.facebookPageId).toBe(facebookPageId);
          expect(new venueSchema(written).toObject().facebookPageId).toBe(facebookPageId);
        },
      );
      it.each([
        { $set: { facebookPageId: 'abc' } }, { $unset: { facebookPageId: '' } },
        { $rename: { notes: 'facebookPageId' } }, { 'facebookPageId.nested': '123' },
      ])(`${method} refuses alternate Page ID update %j`, async (alternate) => {
        const create = vi.fn();
        const update = vi.fn();
        c.model.create = create;
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: { ...base, ...alternate } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('facebookPageId');
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });
      it(`${method} preserves a stored Page ID when omitted`, async () => {
        const existing = { _id: id, ...base, facebookPageId: '123' };
        c.model.find = vi.fn().mockResolvedValue([existing]);
        c.model.findById = vi.fn().mockResolvedValue(existing);
        const update = vi.fn((_id: string, body: Record<string, unknown>) => Promise.resolve({ ...existing, ...body }));
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: base }, resStub);
        expect(status).toBe(200);
        expect(payload.facebookPageId).toBe('123');
        expect(update.mock.calls[0][1]).not.toHaveProperty('facebookPageId');
      });
    }
  });

  // #895 — closed case list: test/unit/lib/facebook-url.spec.ts; these check the write paths.
  describe('facebookUrl writes', () => {
    const id = '507f1f77bcf86cd799439011';
    const base = { name: 'The Spot', address: '1 Main St', zipCode: '24153' };
    for (const method of ['createVenue', 'updateVenue'] as const) {
      it.each(['https://facebook.com', 'https://parkwaybrewing.com', 'javascript:alert(1)', 'none', null, 123, {}])(
        `${method} refuses invalid link %j before writing`, async (facebookUrl) => {
          const create = vi.fn();
          const update = vi.fn();
          c.model.create = create;
          c.model.findByIdAndUpdate = update;
          await c[method]({ user: 'a', params: { id }, body: { ...base, facebookUrl } }, resStub);
          expect(status).toBe(400);
          expect(payload.message).toContain('facebookUrl');
          expect(create).not.toHaveBeenCalled();
          expect(update).not.toHaveBeenCalled();
        },
      );
      it.each([
        ['facebook.com/ApocalypseAleWorks', 'https://facebook.com/ApocalypseAleWorks'],
        ['https://www.facebook.com/TwinCreeksBrewing', 'https://www.facebook.com/TwinCreeksBrewing'],
        ['   ', ''],
        ['', ''],
      ])(`${method} stores %j as %j`, async (facebookUrl, stored) => {
        c.model.find = vi.fn().mockResolvedValue([]);
        c.model.findById = vi.fn().mockResolvedValue(null);
        const create = vi.fn((body: Record<string, unknown>) => Promise.resolve({ _id: id, ...body }));
        const update = vi.fn((_id: string, body: Record<string, unknown>) => Promise.resolve({ _id, ...body }));
        c.model.create = create;
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: { ...base, facebookUrl } }, resStub);
        expect(status).toBe(method === 'createVenue' ? 201 : 200);
        expect(payload.facebookUrl).toBe(stored);
        const written = method === 'createVenue' ? create.mock.calls[0][0] : update.mock.calls[0][1];
        expect(written.facebookUrl).toBe(stored);
        expect(new venueSchema(written).toObject().facebookUrl).toBe(stored);
      });
      it.each([
        { $set: { facebookUrl: 'https://facebook.com/x' } }, { $unset: { facebookUrl: '' } },
        { $rename: { notes: 'facebookUrl' } }, { 'facebookUrl.nested': 'https://facebook.com/x' },
      ])(`${method} refuses alternate link update %j`, async (alternate) => {
        const create = vi.fn();
        const update = vi.fn();
        c.model.create = create;
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: { ...base, ...alternate } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('facebookUrl');
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });
      it(`${method} preserves a stored link when omitted`, async () => {
        const existing = { _id: id, ...base, facebookUrl: 'https://www.facebook.com/TheSpot' };
        c.model.find = vi.fn().mockResolvedValue([existing]);
        c.model.findById = vi.fn().mockResolvedValue(existing);
        const update = vi.fn((_id: string, body: Record<string, unknown>) => Promise.resolve({ ...existing, ...body }));
        c.model.findByIdAndUpdate = update;
        await c[method]({ user: 'a', params: { id }, body: base }, resStub);
        expect(status).toBe(200);
        expect(payload.facebookUrl).toBe('https://www.facebook.com/TheSpot');
        expect(update.mock.calls[0][1]).not.toHaveProperty('facebookUrl');
      });
    }

    it('getVenue returns the stored link', async () => {
      c.model.findById = vi.fn(() => Promise.resolve({ _id: id, ...base, facebookUrl: 'https://fb.me/thespot' }));
      await c.getVenue({ user: 'a', params: { id } }, resStub);
      expect(status).toBe(200);
      expect(payload.facebookUrl).toBe('https://fb.me/thespot');
    });

    it('listVenues returns the stored link', async () => {
      c.model.find = vi.fn(() => Promise.resolve([{ _id: id, ...base, facebookUrl: 'https://fb.me/thespot' }]));
      await c.listVenues({ user: 'a', query: {} }, resStub);
      expect(status).toBe(200);
      expect(payload[0].facebookUrl).toBe('https://fb.me/thespot');
    });

    it('deleteVenue archives without touching the stored link', async () => {
      const upd = vi.fn((_id: string, body: Record<string, unknown>) => Promise.resolve({
        _id, ...base, facebookUrl: 'https://fb.me/thespot', ...body,
      }));
      c.model.findByIdAndUpdate = upd;
      await c.deleteVenue({ user: 'a', params: { id }, body: {} }, resStub);
      expect(status).toBe(200);
      expect(upd.mock.calls[0][1]).not.toHaveProperty('facebookUrl');
      expect(JSON.stringify(upd.mock.calls[0][1])).not.toContain('facebookUrl');
    });
  });

  describe('authorize', () => {
    it('403s when the capability is missing', async () => {
      asAgent(['venue:edit']);
      await c.createVenue({ user: 'a', body: { name: 'X' } }, resStub);
      expect(status).toBe(403);
      expect(payload.message).toContain('venue:create');
    });

    it('401s when the user is not found', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      await c.listVenues({ user: 'a', query: {} }, resStub);
      expect(status).toBe(401);
    });

    it('allows a privilege-less admin via role fallback', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve({ userType: 'JaM-admin', privileges: [] }));
      c.model.find = vi.fn(() => Promise.resolve([]));
      await c.listVenues({ user: 'a', query: {} }, resStub);
      expect(status).toBe(200);
    });
  });

  describe('authorizeAdminOnly (#1159)', () => {
    it('allows a privilege-less admin user', async () => {
      (userModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn(() => Promise.resolve({ userType: 'JaM-admin', privileges: [] }));
      const err = await c.authorizeAdminOnly({ user: 'a' });
      expect(err).toBeNull();
    });

    it('allows a privilege-less developer user', async () => {
      (userModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn(() => Promise.resolve({ userType: 'Developer' }));
      const err = await c.authorizeAdminOnly({ user: 'a' });
      expect(err).toBeNull();
    });

    it('refuses a capability-bearing user even if admin role', async () => {
      (userModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn(() => Promise.resolve({ userType: 'Developer', privileges: ['venue:create'] }));
      const err = await c.authorizeAdminOnly({ user: 'a' });
      expect(err).toEqual({ status: 403, message: 'admin role required' });
    });

    it('refuses a non-admin role', async () => {
      (userModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn(() => Promise.resolve({ userType: 'Fan', privileges: [] }));
      const err = await c.authorizeAdminOnly({ user: 'a' });
      expect(err).toEqual({ status: 403, message: 'admin role required' });
    });

    it('returns 401 when user is not found', async () => {
      (userModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn(() => Promise.resolve(null));
      const err = await c.authorizeAdminOnly({ user: 'a' });
      expect(err).toEqual({ status: 401, message: 'user not found' });
    });

    it('returns 500 when user lookup throws', async () => {
      (userModel as unknown as { findById: ReturnType<typeof vi.fn> }).findById = vi.fn(() => Promise.reject(new Error('db err')));
      const err = await c.authorizeAdminOnly({ user: 'a' });
      expect(err).toEqual({ status: 500, message: 'db err' });
    });
  });

  describe('discoverPlace (#1219)', () => {
    it('refuses when authorizeAdminOnly fails', async () => {
      vi.spyOn(c, 'authorizeAdminOnly').mockResolvedValueOnce({ status: 403, message: 'admin role required' });
      await c.discoverPlace({ user: 'a', query: { q: 'Salem' } }, resStub);
      expect(status).toBe(403);
      expect(payload.message).toBe('admin role required');
    });

    it('returns 200 with empty object when q is missing or whitespace', async () => {
      vi.spyOn(c, 'authorizeAdminOnly').mockResolvedValueOnce(null);
      await c.discoverPlace({ user: 'a', query: {} }, resStub);
      expect(status).toBe(200);
      expect(payload).toEqual({});

      vi.spyOn(c, 'authorizeAdminOnly').mockResolvedValueOnce(null);
      await c.discoverPlace({ user: 'a', query: { q: '   ' } }, resStub);
      expect(status).toBe(200);
      expect(payload).toEqual({});
    });
  });

  describe('createVenue', () => {
    it('rejects a missing name', async () => {
      await c.createVenue({ user: 'a', body: {} }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('Name');
    });

    it('rejects an invalid venueType', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', venueType: 'Bogus' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('venueType');
    });

    it('rejects an invalid templateOverride (#848)', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', templateOverride: 'Bogus' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('templateOverride');
    });

    it('rejects an invalid audienceAttention (#1059)', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', audienceAttention: 'meh' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('audienceAttention');
    });

    it('rejects a negative payAmount (#1059)', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', payAmount: -5 } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('payAmount');
    });

    it('rejects a non-numeric payAmount (#1059)', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', payAmount: 'high' as unknown as number } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('payAmount');
    });

    it('accepts + passes through the Prospect Score fields (#1059)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        body: {
          name: 'The Spot',
          address: '1 Main St',
          zipCode: '24153',
          payAmount: 150,
          audienceAttention: 'high',
          personalFavorite: true,
          familyNearby: true,
        },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.payAmount).toBe(150);
      expect(arg.audienceAttention).toBe('high');
      expect(arg.personalFavorite).toBe(true);
      expect(arg.familyNearby).toBe(true);
    });

    it('strips a stray distanceKm from create body (#1060)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        body: {
          name: 'The Spot',
          address: '1 Main St',
          zipCode: '24153',
          distanceKm: 50 as any,
        },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg).not.toHaveProperty('distanceKm');
    });

    it('automatically derives familyNearby from address on create (#1060)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        body: {
          name: 'Salem Spot',
          address: '1 Main St',
          zipCode: '24153',
        },
      }, resStub);
      expect(status).toBe(201);
      expect(((create.mock.calls[0] as unknown[])[0] as any).familyNearby).toBe(true);

      await c.createVenue({
        user: 'a',
        body: {
          name: 'Marion Spot',
          address: '1 Main St',
          zipCode: '24354',
        },
      }, resStub);
      expect(((create.mock.calls[1] as unknown[])[0] as any).familyNearby).toBe(false);
    });

    // JaMmusic#1345 — familyNearby is derive-by-default AND hand-settable.
    // The derive-only tests above still pass unchanged; these cover the new
    // explicit-value mode on the create path.
    it('an explicit familyNearby:true on create beats an address that derives false (JaMmusic#1345)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        // Marion (24354) is outside every family anchor -> derives false.
        body: {
          name: 'Marion Spot', address: '1 Main St', zipCode: '24354', familyNearby: true,
        },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.familyNearby).toBe(true);
      expect(arg.familyNearbyOverride).toBe(true);
    });

    it('an explicit familyNearby:false on create beats an address that derives true (JaMmusic#1345)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        // Salem (24153) is a family anchor -> derives true.
        body: {
          name: 'Salem Spot', address: '1 Main St', zipCode: '24153', familyNearby: false,
        },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.familyNearby).toBe(false);
      expect(arg.familyNearbyOverride).toBe(true);
    });

    it('no explicit familyNearby on create marks the record as NOT overridden (JaMmusic#1345)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        body: { name: 'Salem Spot', address: '1 Main St', zipCode: '24153' },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.familyNearby).toBe(true);
      expect(arg.familyNearbyOverride).toBe(false);
    });

    it('an explicit familyNearby survives an upsert onto an existing venue (JaMmusic#1345)', async () => {
      const existingId = new mongoose.Types.ObjectId().toString();
      c.model.find = vi.fn(() => Promise.resolve([
        { _id: existingId, name: 'Marion Spot', city: 'Marion', address: '1 Main St', zipCode: '24354' },
      ]));
      const upd = vi.fn(() => Promise.resolve({ _id: existingId }));
      c.model.findByIdAndUpdate = upd;
      await c.createVenue({
        user: 'a',
        body: {
          name: 'Marion Spot', city: 'Marion', address: '1 Main St', zipCode: '24354', familyNearby: true,
        },
      }, resStub);
      expect(status).toBe(200);
      const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(written.familyNearby).toBe(true);
      expect(written.familyNearbyOverride).toBe(true);
    });

    it('a client-supplied familyNearbyOverride is stripped from the create body (JaMmusic#1345)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        body: {
          name: 'Marion Spot', address: '1 Main St', zipCode: '24354', familyNearbyOverride: true as any,
        },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      // Stripped, so the derive path ran and reset the marker to false.
      expect(arg.familyNearby).toBe(false);
      expect(arg.familyNearbyOverride).toBe(false);
    });

    it('rejects a non-boolean familyNearby (JaMmusic#1345)', async () => {
      await c.createVenue({
        user: 'a',
        body: {
          name: 'X', address: '1 Main St', zipCode: '24153', familyNearby: 'yes' as any,
        },
      }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('familyNearby must be a boolean');
    });

    it('rejects an invalid email', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', email: 'nope' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('valid email');
    });

    // #974 — secondaryEmail: optional second booking contact, validated the
    // same way as the primary when present.
    it('rejects an invalid secondaryEmail', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', email: 'a@b.com', secondaryEmail: 'nope' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('valid secondary email');
    });

    it('accepts + passes through a valid secondaryEmail alongside the primary (#974)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      c.model.findOne = vi.fn(() => Promise.resolve(null));
      const create = vi.fn(() => Promise.resolve({ _id: 'n3' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        body: {
          name: 'Slow Play Brewing', address: '1 Main St', zipCode: '29730', email: 'info@slowplaybrewing.com', secondaryEmail: 'chelsea@slowplaybrewing.com',
        },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.email).toBe('info@slowplaybrewing.com');
      expect(arg.secondaryEmail).toBe('chelsea@slowplaybrewing.com');
    });

    it('allows an empty-string secondaryEmail (unset, not an error)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n4' }));
      c.model.create = create;
      await c.createVenue({ user: 'a', body: { name: 'X', address: '1 Main St', zipCode: '24153', secondaryEmail: '' } }, resStub);
      expect(status).toBe(201);
    });

    // #972 — country (2-letter code, default 'US' at the schema level) + region
    // (free-text, non-US state/province).
    it('rejects an invalid country', async () => {
      await c.createVenue({ user: 'a', body: { name: 'X', country: 'USA' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('country');
      await c.createVenue({ user: 'a', body: { name: 'X', country: '1' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('country');
    });

    it('accepts + passes through country + region (#972)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'n2' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a', body: { name: 'The North Spot', address: '1 Main St', zipCode: '24153', country: 'ca', region: 'Ontario' },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.country).toBe('ca');
      expect(arg.region).toBe('Ontario');
    });

    it('creates a new venue when there is no duplicate', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'new' }));
      c.model.create = create;
      await c.createVenue({
        user: 'agent', body: {
          name: 'The Spot', city: 'Salem', address: '1 Main St', zipCode: '24153', actor: 'sonnet',
        },
      }, resStub);
      expect(status).toBe(201);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.status).toBe('active');
      expect(arg.lastModifiedBy).toBe('sonnet');
    });

    it('upserts onto an existing duplicate instead of inserting', async () => {
      c.model.find = vi.fn(() => Promise.resolve([{ _id: 'dup1', name: 'The Spot' }]));
      const upd = vi.fn(() => Promise.resolve({ _id: 'dup1' }));
      c.model.findByIdAndUpdate = upd;
      const create = vi.fn();
      c.model.create = create;
      await c.createVenue({ user: 'agent', body: { name: 'The Spot', address: '1 Main St', zipCode: '24153', email: 'b@k.com' } }, resStub);
      expect(status).toBe(200);
      expect(create).not.toHaveBeenCalled();
      expect(upd).toHaveBeenCalledWith('dup1', expect.objectContaining({ status: 'active' }));
    });

    // #983 — dedup logic. Email is entirely out of the match key now; only
    // name+city (refined by address when both sides have one) is used.
    describe('dedup (#983)', () => {
      it('matches by name+city (case-insensitive); the one legacy address-less candidate is upserted onto (#987)', async () => {
        const find = vi.fn(() => Promise.resolve([{ _id: 'dup2', name: 'The Spot', city: 'Salem' }]));
        c.model.find = find;
        const upd = vi.fn(() => Promise.resolve({ _id: 'dup2' }));
        c.model.findByIdAndUpdate = upd;
        await c.createVenue({
          user: 'a', body: { name: 'the spot', city: 'SALEM', address: '1 Main St', zipCode: '24153' },
        }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith('dup2', expect.objectContaining({ status: 'active' }));
      });

      // #987 — address is required on every POST now, so "no address on
      // either side" is no longer a create scenario; the incoming address
      // fills in on the one legacy address-less candidate instead.
      it('same name+city, exactly one legacy address-less candidate ⇒ upserts onto it, filling the address in', async () => {
        c.model.find = vi.fn(() => Promise.resolve([{ _id: 'dup3', name: "Macado's", city: 'Roanoke' }]));
        const upd = vi.fn(() => Promise.resolve({ _id: 'dup3' }));
        c.model.findByIdAndUpdate = upd;
        await c.createVenue({
          user: 'a', body: { name: "Macado's", city: 'Roanoke', address: '1 Electric Road', zipCode: '24018' },
        }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith('dup3', expect.objectContaining({ status: 'active', address: '1 Electric Rd' }));
      });

      it('same name+city, different (both non-empty) address ⇒ creates a new record, not an overwrite', async () => {
        c.model.find = vi.fn(() => Promise.resolve([
          {
            _id: 'macados-1', name: "Macado's", city: 'Roanoke', address: '1 Electric Rd',
          },
        ]));
        const create = vi.fn(() => Promise.resolve({ _id: 'macados-2' }));
        c.model.create = create;
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.createVenue({
          user: 'a', body: { name: "Macado's", city: 'Roanoke', address: '2 Franklin Rd', zipCode: '24011' },
        }, resStub);
        expect(status).toBe(201);
        expect(upd).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalled();
      });

      it('same name+city+same address (case-insensitive) ⇒ matches the right location', async () => {
        c.model.find = vi.fn(() => Promise.resolve([
          {
            _id: 'macados-1', name: "Macado's", city: 'Roanoke', address: '1 Electric Rd',
          },
          {
            _id: 'macados-2', name: "Macado's", city: 'Roanoke', address: '2 Franklin Rd',
          },
        ]));
        const upd = vi.fn(() => Promise.resolve({ _id: 'macados-2' }));
        c.model.findByIdAndUpdate = upd;
        await c.createVenue({
          user: 'a', body: { name: "Macado's", city: 'Roanoke', address: '2 franklin rd', zipCode: '24011' },
        }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith('macados-2', expect.objectContaining({ status: 'active' }));
      });

      it('incoming has an address, existing candidate has none ⇒ still matches (falls back to name+city, fills the address in)', async () => {
        c.model.find = vi.fn(() => Promise.resolve([{ _id: 'dup4', name: 'Starr Hill Pilot Brewery', city: 'Roanoke' }]));
        const upd = vi.fn(() => Promise.resolve({ _id: 'dup4' }));
        c.model.findByIdAndUpdate = upd;
        await c.createVenue({
          user: 'a', body: { name: 'Starr Hill Pilot Brewery', city: 'Roanoke', address: '5 Points', zipCode: '24014' },
        }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith('dup4', expect.objectContaining({ address: '5 Points' }));
      });

      it('shared email across two differently-named venues ⇒ two records, no overwrite (the Starr Hill fix)', async () => {
        // findDuplicate matches on name+city only — a different name never
        // returns a match, regardless of a shared email, so no findOne-by-
        // email path exists anymore to accidentally overwrite the other venue.
        c.model.find = vi.fn(() => Promise.resolve([]));
        c.model.findOne = vi.fn(() => Promise.resolve({ _id: 'starr-hill-on-main', name: 'Starr Hill On Main' }));
        const create = vi.fn(() => Promise.resolve({ _id: 'starr-hill-pilot-brewery', name: 'Starr Hill Pilot Brewery' }));
        c.model.create = create;
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.createVenue({
          user: 'a', body: {
            name: 'Starr Hill Pilot Brewery', city: 'Roanoke', address: '5 Points', zipCode: '24014', email: 'info@starrhill.com',
          },
        }, resStub);
        expect(status).toBe(201);
        expect(upd).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalled();
      });

      it('logs a non-blocking notice when the email is found elsewhere, without blocking or overwriting', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        c.model.findOne = vi.fn(() => Promise.resolve({ _id: 'other-venue', name: 'Starr Hill On Main' }));
        const create = vi.fn(() => Promise.resolve({ _id: 'new-venue' }));
        c.model.create = create;
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await c.createVenue({
          user: 'a', body: {
            name: 'Starr Hill Pilot Brewery', city: 'Roanoke', address: '5 Points', zipCode: '24014', email: 'info@starrhill.com',
          },
        }, resStub);
        expect(status).toBe(201);
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("also used by venue 'Starr Hill On Main'"));
        logSpy.mockRestore();
      });

      it('the email-notice lookup failing never blocks the create', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        c.model.findOne = vi.fn(() => Promise.reject(new Error('db down')));
        const create = vi.fn(() => Promise.resolve({ _id: 'new-venue' }));
        c.model.create = create;
        await c.createVenue({
          user: 'a', body: {
            name: 'Some Venue', address: '1 Main St', zipCode: '24153', email: 'info@starrhill.com',
          },
        }, resStub);
        expect(status).toBe(201);
      });

      // #985 — persist the duplicate-email notice to the NEW venue's own
      // notes field (append, never overwrite), since a server-log-only notice
      // was never visible to a human in AdminVenues.
      describe('duplicate-email note append (#985)', () => {
        it('appends a dated note to the new venue when its email is found on another venue', async () => {
          c.model.find = vi.fn(() => Promise.resolve([]));
          c.model.findOne = vi.fn(() => Promise.resolve({ _id: 'other-venue', name: 'Starr Hill Pilot Brewery' }));
          const create = vi.fn(() => Promise.resolve({ _id: 'new-venue' }));
          c.model.create = create;
          await c.createVenue({
            user: 'a', body: {
              name: 'Starr Hill On Main', city: 'Lynchburg', address: '5 Points', zipCode: '24504', email: 'info@starrhill.com',
            },
          }, resStub);
          expect(status).toBe(201);
          const arg = (create.mock.calls[0] as unknown[])[0] as any;
          const today = new Date().toISOString().slice(0, 10);
          expect(arg.notes).toBe(`[${today}] Email info@starrhill.com also used by venue 'Starr Hill Pilot Brewery'.`);
        });

        it('preserves pre-existing notes on the new venue (appended, not overwritten)', async () => {
          c.model.find = vi.fn(() => Promise.resolve([]));
          c.model.findOne = vi.fn(() => Promise.resolve({ _id: 'other-venue', name: 'Starr Hill Pilot Brewery' }));
          const create = vi.fn(() => Promise.resolve({ _id: 'new-venue' }));
          c.model.create = create;
          await c.createVenue({
            user: 'a',
            body: {
              name: 'Starr Hill On Main', city: 'Lynchburg', address: '5 Points', zipCode: '24504', email: 'info@starrhill.com', notes: 'Great patio.',
            },
          }, resStub);
          expect(status).toBe(201);
          const arg = (create.mock.calls[0] as unknown[])[0] as any;
          expect(arg.notes).toMatch(/^Great patio\.\n\[\d{4}-\d{2}-\d{2}] Email info@starrhill\.com also used by venue 'Starr Hill Pilot Brewery'\.$/);
        });

        it('adds no note when the email is unique (not found elsewhere)', async () => {
          c.model.find = vi.fn(() => Promise.resolve([]));
          c.model.findOne = vi.fn(() => Promise.resolve(null));
          const create = vi.fn(() => Promise.resolve({ _id: 'new-venue' }));
          c.model.create = create;
          await c.createVenue({
            user: 'a', body: {
              name: 'Unique Venue', address: '1 Main St', zipCode: '24153', email: 'nobody-else@x.com',
            },
          }, resStub);
          expect(status).toBe(201);
          const arg = (create.mock.calls[0] as unknown[])[0] as any;
          expect(arg).not.toHaveProperty('notes');
        });

        it('does not annotate notes on the upsert-onto-existing-match path (only a newly-created record is annotated)', async () => {
          c.model.find = vi.fn(() => Promise.resolve([{ _id: 'dup5', name: 'The Spot', city: 'Salem' }]));
          c.model.findOne = vi.fn(() => Promise.resolve({ _id: 'other-venue', name: 'Some Other Venue' }));
          const upd = vi.fn(() => Promise.resolve({ _id: 'dup5' }));
          c.model.findByIdAndUpdate = upd;
          const create = vi.fn();
          c.model.create = create;
          await c.createVenue({
            user: 'a', body: {
              name: 'The Spot', city: 'Salem', address: '1 Main St', zipCode: '24153', email: 'shared@x.com',
            },
          }, resStub);
          expect(status).toBe(200);
          expect(create).not.toHaveBeenCalled();
          const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
          expect(written).not.toHaveProperty('notes');
        });
      });

      it('findDuplicate: no candidates at all resolves { kind: "none" }', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        const result = await c.findDuplicate({ name: 'Nobody Here' });
        expect(result).toEqual({ kind: 'none' });
      });

      it('findDuplicate: an address supplied with no matching candidate and no unambiguous address-less fallback resolves { kind: "none" }', async () => {
        c.model.find = vi.fn(() => Promise.resolve([
          {
            _id: 'a1', name: "Macado's", city: 'Roanoke', address: '1 Electric Rd',
          },
          {
            _id: 'a2', name: "Macado's", city: 'Roanoke', address: '2 Franklin Rd',
          },
        ]));
        const result = await c.findDuplicate({ name: "Macado's", city: 'Roanoke', address: '3 Brand New Rd' });
        expect(result).toEqual({ kind: 'none' });
      });

      // #987 Part B — two or more legacy (address-less) candidates for the
      // same name+city: do not guess, do not silently duplicate.
      it('findDuplicate: two+ legacy address-less candidates resolves { kind: "ambiguous" } naming their ids', async () => {
        c.model.find = vi.fn(() => Promise.resolve([
          { _id: 'legacy-1', name: 'Old Venue', city: 'Salem' },
          { _id: 'legacy-2', name: 'Old Venue', city: 'Salem' },
        ]));
        const result = await c.findDuplicate({ name: 'Old Venue', city: 'Salem', address: '1 Main St' });
        expect(result).toEqual({ kind: 'ambiguous', ids: ['legacy-1', 'legacy-2'] });
      });

      it('POST /venue 400s naming the ids when two+ legacy address-less candidates match name+city', async () => {
        c.model.find = vi.fn(() => Promise.resolve([
          { _id: 'legacy-1', name: 'Old Venue', city: 'Salem' },
          { _id: 'legacy-2', name: 'Old Venue', city: 'Salem' },
        ]));
        const create = vi.fn();
        c.model.create = create;
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.createVenue({
          user: 'a', body: {
            name: 'Old Venue', city: 'Salem', address: '1 Main St', zipCode: '24153',
          },
        }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('legacy-1');
        expect(payload.message).toContain('legacy-2');
        expect(create).not.toHaveBeenCalled();
        expect(upd).not.toHaveBeenCalled();
      });
    });

    // #987 Part A — normalization on write (POST).
    describe('address normalization on create (#987)', () => {
      it('normalizes the stored address per the USPS Pub 28 table', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        const create = vi.fn(() => Promise.resolve({ _id: 'norm-1' }));
        c.model.create = create;
        await c.createVenue({
          user: 'a', body: { name: 'Norm Venue', address: '100 North Main Street, Suite 2', zipCode: '24153' },
        }, resStub);
        expect(status).toBe(201);
        const arg = (create.mock.calls[0] as unknown[])[0] as any;
        expect(arg.address).toBe('100 N Main St Ste 2');
      });

      it('"1 Electric Road" and "1 Electric Rd" resolve to the same venue (one record, normalized form stored)', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        const create = vi.fn(() => Promise.resolve({ _id: 'macados-1', address: '1 Electric Rd' }));
        c.model.create = create;
        await c.createVenue({
          user: 'a', body: {
            name: 'Macados', city: 'Roanoke', address: '1 Electric Road', zipCode: '24018',
          },
        }, resStub);
        expect(status).toBe(201);
        const created = (create.mock.calls[0] as unknown[])[0] as any;
        expect(created.address).toBe('1 Electric Rd');

        // Re-post with the already-abbreviated form: matches the same venue
        // by normalized address, upserts rather than creating a second record.
        c.model.find = vi.fn(() => Promise.resolve([{ _id: 'macados-1', name: 'Macados', city: 'Roanoke', address: '1 Electric Rd' }]));
        const upd = vi.fn(() => Promise.resolve({ _id: 'macados-1' }));
        c.model.findByIdAndUpdate = upd;
        const create2 = vi.fn();
        c.model.create = create2;
        await c.createVenue({
          user: 'a', body: {
            name: 'Macados', city: 'Roanoke', address: '1 Electric Rd', zipCode: '24018',
          },
        }, resStub);
        expect(status).toBe(200);
        expect(create2).not.toHaveBeenCalled();
        expect(upd).toHaveBeenCalledWith('macados-1', expect.objectContaining({ address: '1 Electric Rd' }));
      });
    });

    // #987 Part B — address required on every POST /venue.
    describe('address required on create (#987)', () => {
      it('rejects a missing address, before any DB write', async () => {
        const find = vi.fn();
        c.model.find = find;
        const create = vi.fn();
        c.model.create = create;
        await c.createVenue({ user: 'a', body: { name: 'X', zipCode: '24153' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('address is required');
        expect(find).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      });

      it('rejects an empty-string address', async () => {
        await c.createVenue({ user: 'a', body: { name: 'X', address: '', zipCode: '24153' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('address is required');
      });

      it('rejects a whitespace-only address', async () => {
        await c.createVenue({ user: 'a', body: { name: 'X', address: '   ', zipCode: '24153' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('address is required');
      });
    });

    // #1043 — zipCode required on every POST /venue and validated format.
    describe('zipCode required on create (#1043)', () => {
      it('rejects a missing zipCode, before any DB write', async () => {
        const find = vi.fn();
        c.model.find = find;
        const create = vi.fn();
        c.model.create = create;
        await c.createVenue({ user: 'a', body: { name: 'X', address: '1 Main St' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('zipCode is required');
        expect(find).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      });

      it('rejects an empty-string zipCode', async () => {
        await c.createVenue({ user: 'a', body: { name: 'X', address: '1 Main St', zipCode: '' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('zipCode is required');
      });

      it('rejects a whitespace-only zipCode', async () => {
        await c.createVenue({ user: 'a', body: { name: 'X', address: '1 Main St', zipCode: '   ' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('zipCode is required');
      });

      it('rejects an invalid format zipCode (e.g. letters or 4 digits)', async () => {
        await c.createVenue({ user: 'a', body: { name: 'X', address: '1 Main St', zipCode: '2026' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('valid 5-digit ZIP code');
        await c.createVenue({ user: 'a', body: { name: 'X', address: '1 Main St', zipCode: 'ABCDE' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('valid 5-digit ZIP code');
      });

      it('accepts a valid 5-digit zipCode on create', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        const create = vi.fn(() => Promise.resolve({ _id: 'z1' }));
        c.model.create = create;
        await c.createVenue({
          user: 'a', body: { name: 'Valid Zip Venue', address: '1 Main St', zipCode: '24153' },
        }, resStub);
        expect(status).toBe(201);
        const arg = (create.mock.calls[0] as unknown[])[0] as any;
        expect(arg.zipCode).toBe('24153');
      });

      it('accepts a valid 9-digit ZIP+4 zipCode on create', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        const create = vi.fn(() => Promise.resolve({ _id: 'z2' }));
        c.model.create = create;
        await c.createVenue({
          user: 'a', body: { name: 'ZIP4 Venue', address: '1 Main St', zipCode: '24153-1234' },
        }, resStub);
        expect(status).toBe(201);
        const arg = (create.mock.calls[0] as unknown[])[0] as any;
        expect(arg.zipCode).toBe('24153-1234');
      });
    });
  });

  describe('updateVenue', () => {
    it('rejects an invalid id', async () => {
      await c.updateVenue({ user: 'a', params: { id: 'nope' }, body: {} }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('Update id');
    });

    it('rejects an invalid status', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.updateVenue({ user: 'a', params: { id }, body: { status: 'bogus' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('status');
    });

    it('updates a valid record', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({ user: 'agent', params: { id }, body: { notes: 'called them' } }, resStub);
      expect(status).toBe(200);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ notes: 'called them', lastModifiedBy: 'agent' }));
    });

    // #972 — country/region accepted through the partial-merge PATCH path too.
    it('rejects an invalid country on update', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.updateVenue({ user: 'a', params: { id }, body: { country: 'usa' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('country');
    });

    it('accepts country + region on update (#972)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({
        user: 'agent', params: { id }, body: { country: 'CA', region: 'Quebec' },
      }, resStub);
      expect(status).toBe(200);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ country: 'CA', region: 'Quebec' }));
    });

    // #923 — bookedDate (the actual booked gig date, written by the outcome-
    // recording endpoint #898) passes through updateVenue like any other field.
    it('accepts bookedDate (#923)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({
        user: 'agent', params: { id }, body: { bookedDate: '2026-09-26' },
      }, resStub);
      expect(status).toBe(200);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ bookedDate: '2026-09-26' }));
    });

    // #980 — doNotContact was deleted entirely (folded into outreachEligible).
    // A stale client that still sends it must not error and must not have it
    // written — silently stripped, like _id.
    it('strips a stray doNotContact from the body instead of writing or erroring (#980)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({
        user: 'agent', params: { id }, body: { doNotContact: true, outreachEligible: false },
      }, resStub);
      expect(status).toBe(200);
      const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(written).not.toHaveProperty('doNotContact');
      expect(written).toMatchObject({ outreachEligible: false });
    });

    // #980 — bookingStatus is derived/read-only now: a stray value in the
    // body must be stripped (never written, never validated/rejected).
    it('strips a stray bookingStatus from the body instead of writing or erroring (#980)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({
        user: 'agent', params: { id }, body: { bookingStatus: 'booked', notes: 'x' },
      }, resStub);
      expect(status).toBe(200);
      const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(written).not.toHaveProperty('bookingStatus');
      expect(written).toMatchObject({ notes: 'x' });
    });

    it('strips a stray distanceKm from the body instead of writing or erroring (#1060)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({
        user: 'agent', params: { id }, body: { distanceKm: 99.5 as any, notes: 'x' },
      }, resStub);
      expect(status).toBe(200);
      const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(written).not.toHaveProperty('distanceKm');
      expect(written).toMatchObject({ notes: 'x' });
    });

    // #987 — address normalization on PUT (Part A) + the once-set-cannot-be-
    // removed rule (Part B).
    describe('address handling on update (#987)', () => {
      it('omitting address entirely leaves it unchanged (no lookup, no address in the write)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const findById = vi.fn();
        c.model.findById = findById;
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { notes: 'x' } }, resStub);
        expect(status).toBe(200);
        expect(findById).not.toHaveBeenCalled();
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written).not.toHaveProperty('address');
      });

      it('a non-empty address is normalized identically to POST (Part A)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({
          user: 'agent', params: { id }, body: { address: '221 Church Street' },
        }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ address: '221 Church St' }));
      });

      it('explicit "" on a venue that HAS an address ⇒ 400, nothing written', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id, address: '1 Electric Rd' }));
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { address: '' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('cannot be removed');
        expect(upd).not.toHaveBeenCalled();
      });

      it('explicit null on a venue that HAS an address ⇒ 400, nothing written', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id, address: '1 Electric Rd' }));
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({
          user: 'agent', params: { id }, body: { address: null as unknown as string },
        }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('cannot be removed');
        expect(upd).not.toHaveBeenCalled();
      });

      it('whitespace-only address on a venue that HAS an address ⇒ 400, nothing written', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id, address: '1 Electric Rd' }));
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { address: '   ' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('cannot be removed');
        expect(upd).not.toHaveBeenCalled();
      });

      it('the same "" call on an address-less venue ⇒ allowed no-op', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id }));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { address: '' } }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ address: '' }));
      });

      it('400s "Id Not Found" when clearing address on a venue that does not exist', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve(null));
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { address: '' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('Id Not Found');
        expect(upd).not.toHaveBeenCalled();
      });

      it('500s when the pre-check lookup throws', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.reject(new Error('db down')));
        await c.updateVenue({ user: 'agent', params: { id }, body: { address: '' } }, resStub);
        expect(status).toBe(500);
      });
    });

    // #1043 — zipCode handling on update (PATCH).
    describe('zipCode handling on update (#1043)', () => {
      it('omitting zipCode entirely leaves it unchanged (no lookup, no zipCode in the write)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const find = vi.fn();
        c.model.findById = find;
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { notes: 'cool spot' } }, resStub);
        expect(status).toBe(200);
        expect(find).not.toHaveBeenCalled();
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written).not.toHaveProperty('zipCode');
      });

      it('rejects an invalid zipCode format on update', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '2026' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('valid 5-digit ZIP code');
      });

      it('a non-empty valid zipCode updates cleanly', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id }));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '24153' } }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ zipCode: '24153', familyNearby: true }));
      });

      it('automatically recomputes familyNearby on PATCH /venue/:id when address/zip changes (#1060)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id, name: 'Spot', zipCode: '24153' }));

        // Change zip to Marion -> false
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '24354' } }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ zipCode: '24354', familyNearby: false }));

        // Change zip back to Salem -> true
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '24153' } }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ zipCode: '24153', familyNearby: true }));
      });

      it('skips familyNearby recompute when findById fails on PATCH with address update (#1060 suggestion)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        c.model.findById = vi.fn(() => Promise.reject(new Error('transient read failure')));

        await c.updateVenue({ user: 'agent', params: { id }, body: { usState: 'VA' } }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written).not.toHaveProperty('familyNearby');
      });

      // JaMmusic#1345 — the PATCH half of the two-mode contract.
      it('an explicit familyNearby on PATCH is stored and marked hand-set (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const find = vi.fn(() => Promise.resolve({ _id: id, name: 'Marion Spot', zipCode: '24354' }));
        c.model.findById = find;
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { familyNearby: true } }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        // Marion derives false; the explicit true wins.
        expect(written.familyNearby).toBe(true);
        expect(written.familyNearbyOverride).toBe(true);
        // No address key in the body and an explicit value given ⇒ no lookup needed.
        expect(find).not.toHaveBeenCalled();
      });

      it('an explicit familyNearby wins even alongside an address change (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id, name: 'Spot', zipCode: '24354' }));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        // Salem derives true, but the caller explicitly said false.
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '24153', familyNearby: false } }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written.familyNearby).toBe(false);
        expect(written.familyNearbyOverride).toBe(true);
      });

      it('a hand-set familyNearby SURVIVES a later address-only PATCH (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        // Stored: Marion + a hand-set true.
        c.model.findById = vi.fn(() => Promise.resolve({
          _id: id, name: 'Spot', zipCode: '24354', familyNearby: true, familyNearbyOverride: true,
        }));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        // Correcting the street address must NOT silently un-tick the box.
        await c.updateVenue({ user: 'agent', params: { id }, body: { address: '99 Elm St' } }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written).not.toHaveProperty('familyNearby');
        expect(written).not.toHaveProperty('familyNearbyOverride');
      });

      it('with NO override present an address-only PATCH still recomputes as before (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({
          _id: id, name: 'Spot', zipCode: '24354', familyNearby: false,
        }));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '24153' } }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written.familyNearby).toBe(true);
        expect(written.familyNearbyOverride).toBe(false);
      });

      it('familyNearby:null clears the override and restores the derived value (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({
          _id: id, name: 'Marion Spot', zipCode: '24354', familyNearby: true, familyNearbyOverride: true,
        }));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { familyNearby: null as any } }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        // Back to deriving: Marion is not near family.
        expect(written.familyNearby).toBe(false);
        expect(written.familyNearbyOverride).toBe(false);
      });

      it('familyNearby:null with a failed lookup writes neither field (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.reject(new Error('transient read failure')));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { familyNearby: null as any } }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written).not.toHaveProperty('familyNearby');
        expect(written).not.toHaveProperty('familyNearbyOverride');
      });

      it('a PATCH touching neither address nor familyNearby leaves both alone (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const find = vi.fn();
        c.model.findById = find;
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { notes: 'nice room' } }, resStub);
        expect(status).toBe(200);
        expect(find).not.toHaveBeenCalled();
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written).not.toHaveProperty('familyNearby');
        expect(written).not.toHaveProperty('familyNearbyOverride');
      });

      it('a client-supplied familyNearbyOverride is stripped from the PATCH body (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const find = vi.fn();
        c.model.findById = find;
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({
          user: 'agent', params: { id }, body: { familyNearbyOverride: true as any },
        }, resStub);
        expect(status).toBe(200);
        const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
        expect(written).not.toHaveProperty('familyNearbyOverride');
        expect(find).not.toHaveBeenCalled();
      });

      it('rejects a non-boolean familyNearby on PATCH (JaMmusic#1345)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { familyNearby: 1 as any } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('familyNearby must be a boolean');
        expect(upd).not.toHaveBeenCalled();
      });

      it('explicit "" on a venue that HAS a zipCode ⇒ 400, nothing written', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id, zipCode: '24153' }));
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('zipCode cannot be removed');
        expect(upd).not.toHaveBeenCalled();
      });

      it('whitespace-only zipCode on a venue that HAS a zipCode ⇒ 400, nothing written', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id, zipCode: '24153' }));
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '   ' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('zipCode cannot be removed');
        expect(upd).not.toHaveBeenCalled();
      });

      it('the same "" call on a zipCode-less venue ⇒ allowed no-op', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve({ _id: id }));
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '' } }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ zipCode: '' }));
      });

      it('400s "Id Not Found" when clearing zipCode on a venue that does not exist', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.resolve(null));
        const upd = vi.fn();
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('Id Not Found');
        expect(upd).not.toHaveBeenCalled();
      });

      it('500s when the pre-check lookup throws for zipCode', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        c.model.findById = vi.fn(() => Promise.reject(new Error('db down')));
        await c.updateVenue({ user: 'agent', params: { id }, body: { zipCode: '' } }, resStub);
        expect(status).toBe(500);
      });
    });

    // #980 — gigInterval (spacing, months) + resumeBooking (cooldown date).
    describe('gigInterval / resumeBooking (#980)', () => {
      it('accepts gigInterval + resumeBooking on update', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({
          user: 'agent', params: { id }, body: { gigInterval: 4, resumeBooking: '2026-11-01' },
        }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ gigInterval: 4, resumeBooking: '2026-11-01' }));
      });

      it('rejects a negative gigInterval', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        await c.updateVenue({ user: 'agent', params: { id }, body: { gigInterval: -1 } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('gigInterval');
      });

      it('rejects a non-integer gigInterval', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        await c.updateVenue({ user: 'agent', params: { id }, body: { gigInterval: 2.5 } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('gigInterval');
      });

      it('accepts gigInterval: 0 (spacing off, the default)', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({ user: 'agent', params: { id }, body: { gigInterval: 0 } }, resStub);
        expect(status).toBe(200);
      });

      it('rejects an invalid resumeBooking date', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        await c.updateVenue({ user: 'agent', params: { id }, body: { resumeBooking: 'not-a-date' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('resumeBooking');
      });
    });

    // #995 — bookedThrough: a separate optional Date, validated identically
    // to resumeBooking above.
    describe('bookedThrough (#995)', () => {
      it('accepts bookedThrough on update', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        const upd = vi.fn(() => Promise.resolve({ _id: id }));
        c.model.findByIdAndUpdate = upd;
        await c.updateVenue({
          user: 'agent', params: { id }, body: { bookedThrough: '2026-12-31' },
        }, resStub);
        expect(status).toBe(200);
        expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ bookedThrough: '2026-12-31' }));
      });

      it('rejects an invalid bookedThrough date', async () => {
        const id = new mongoose.Types.ObjectId().toString();
        await c.updateVenue({ user: 'agent', params: { id }, body: { bookedThrough: 'not-a-date' } }, resStub);
        expect(status).toBe(400);
        expect(payload.message).toContain('bookedThrough');
      });

      it('accepts bookedThrough on create alongside the required address and zipCode', async () => {
        c.model.find = vi.fn(() => Promise.resolve([]));
        const created = vi.fn(() => Promise.resolve({ _id: 'x' }));
        c.model.create = created;
        await c.createVenue({
          user: 'agent', body: {
            name: 'Olde Salem Brewing', address: '1 Main St', zipCode: '24153', bookedThrough: '2026-12-31',
          },
        }, resStub);
        expect(status).toBe(201);
        expect(created).toHaveBeenCalledWith(expect.objectContaining({ bookedThrough: '2026-12-31' }));
      });
    });
  });

  describe('deleteVenue (soft-delete)', () => {
    it('archives rather than hard-deleting', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id, status: 'archived' }));
      c.model.findByIdAndUpdate = upd;
      await c.deleteVenue({ user: 'a', params: { id }, body: {} }, resStub);
      expect(status).toBe(200);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ status: 'archived' }));
      expect(payload.message).toContain('archived');
    });

    it('rejects an invalid id', async () => {
      await c.deleteVenue({ user: 'a', params: { id: 'bad' }, body: {} }, resStub);
      expect(status).toBe(400);
    });
  });

  describe('getVenue', () => {
    it('rejects an invalid id', async () => {
      await c.getVenue({ user: 'a', params: { id: 'bad' } }, resStub);
      expect(status).toBe(400);
    });

    it('returns a found venue', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      c.model.findById = vi.fn(() => Promise.resolve({ _id: id, name: 'The Spot' }));
      await c.getVenue({ user: 'a', params: { id } }, resStub);
      expect(status).toBe(200);
      expect(payload.name).toBe('The Spot');
    });

    // #958 — GET /venue/:id gets the same computed lastGig/nextGig/
    // locationFallback as the list route (see attachGigLinks tests below).
    it('attaches lastGig/nextGig/locationFallback (#958)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      c.model.findById = vi.fn(() => Promise.resolve({ _id: id, name: 'The Spot' }));
      (gigModel as any).find = vi.fn(() => Promise.resolve([
        {
          venueId: id, datetime: new Date(Date.now() + 86400000).toISOString(), city: 'Roanoke', usState: 'Virginia',
        },
      ]));
      await c.getVenue({ user: 'a', params: { id } }, resStub);
      expect(status).toBe(200);
      expect(payload.nextGig).toBeTruthy();
      expect(payload.lastGig).toBeNull();
      expect(payload.locationFallback).toEqual({ city: 'Roanoke', usState: 'Virginia' });
    });

    it('attaches computed distanceKm and familyNearby on GET /venue/:id (#1060)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      c.model.findById = vi.fn(() => Promise.resolve({ _id: id, name: 'The Spot', zipCode: '24153' }));
      await c.getVenue({ user: 'a', params: { id } }, resStub);
      expect(status).toBe(200);
      expect(payload.distanceKm).toBe(4);
      expect(payload.familyNearby).toBe(true);
    });

    it('500s when the gig-link query throws', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      c.model.findById = vi.fn(() => Promise.resolve({ _id: id, name: 'The Spot' }));
      (gigModel as any).find = vi.fn(() => Promise.reject(new Error('db down')));
      await c.getVenue({ user: 'a', params: { id } }, resStub);
      expect(status).toBe(500);
    });
  });

  describe('listVenues', () => {
    it('returns the collection', async () => {
      c.model.find = vi.fn(() => Promise.resolve([{ name: 'A' }, { name: 'B' }]));
      await c.listVenues({ user: 'a', query: {} }, resStub);
      expect(status).toBe(200);
      expect(payload).toHaveLength(2);
    });

    it('applies the ±2-month eligibility filter against gigs', async () => {
      c.model.find = vi.fn(() => Promise.resolve([{ name: 'Open Cafe' }, { name: 'Booked Bar' }]));
      (gigModel as any).find = vi.fn(() => Promise.resolve([
        { venue: '<a href="x">Booked Bar</a>', datetime: '2026-07-15T00:00:00.000Z' },
      ]));
      await c.listVenues({ user: 'a', query: { eligibleFor: '2026-07-01' } }, resStub);
      expect(status).toBe(200);
      expect(payload.map((v: any) => v.name)).toEqual(['Open Cafe']);
    });

    it('rejects an invalid eligibleFor date', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      await c.listVenues({ user: 'a', query: { eligibleFor: 'not-a-date' } }, resStub);
      expect(status).toBe(400);
    });

    // web-jam-back#922: gigs is a shared collection — Tim's calendar must never
    // gate Josh's outreach eligibility. web-jam-back#1058: narrowed to
    // DEFAULT_ARTIST ('jammusic') and pre-migration field-less gigs, while a
    // Tim-only gig is not.
    it('does not drop a venue for a Tim-only gig, but still drops for jammusic/artist-less gigs', async () => {
      c.model.find = vi.fn(() => Promise.resolve([
        { name: 'Venue X' }, { name: 'Venue Y' }, { name: 'Venue Z' },
      ]));
      (gigModel as any).find = vi.fn((filter: any) => {
        // Simulate the real Mongo $or predicate against a mixed-artist collection.
        const all = [
          { venue: 'Venue X', datetime: '2026-07-15T00:00:00.000Z', artist: 'tim' },
          { venue: 'Venue Y', datetime: '2026-07-15T00:00:00.000Z', artist: 'jammusic' },
          { venue: 'Venue Z', datetime: '2026-07-15T00:00:00.000Z' }, // pre-migration, no artist field
        ];
        const matches = all.filter((g) => filter.$or.some((clause: any) => (
          clause.artist === g.artist
          || (clause.artist && clause.artist.$exists === false && g.artist === undefined)
        )));
        return Promise.resolve(matches);
      });
      await c.listVenues({ user: 'a', query: { eligibleFor: '2026-07-01' } }, resStub);
      expect(status).toBe(200);
      expect(payload.map((v: any) => v.name)).toEqual(['Venue X']);
    });

    // #958 — computed lastGig/nextGig/locationFallback, resolved via
    // venueId-first / exact-normalized-name fallback (src/lib/gig-venue-link.ts).
    describe('attachGigLinks (#958)', () => {
      it('resolves lastGig (past) and nextGig (future) via venueId', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([{ _id: idA, name: 'The Spot' }]));
        (gigModel as any).find = vi.fn(() => Promise.resolve([
          { venueId: idA, datetime: '2026-01-01T00:00:00.000Z' }, // past
          { venueId: idA, datetime: '2099-01-01T00:00:00.000Z' }, // future
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(200);
        expect(payload[0].lastGig.datetime).toBe('2026-01-01T00:00:00.000Z');
        expect(payload[0].nextGig.datetime).toBe('2099-01-01T00:00:00.000Z');
      });

      // web-jam-back#1058: resolves lastGig via venueId for a 'jammusic'-tagged gig,
      // proving JOSH_GIGS_FILTER correctly matches DEFAULT_ARTIST ('jammusic').
      it("resolves lastGig via venueId for a 'jammusic'-tagged gig", async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([{ _id: idA, name: 'The Spot' }]));
        (gigModel as any).find = vi.fn((filter: any) => {
          const gig = { venueId: idA, datetime: '2026-01-01T00:00:00.000Z', artist: 'jammusic' };
          const matches = filter.$or.some((clause: any) => (
            clause.artist === gig.artist
            || (clause.artist && clause.artist.$exists === false && gig.artist === undefined)
          ));
          return Promise.resolve(matches ? [gig] : []);
        });
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(200);
        expect(payload[0].lastGig).toBeTruthy();
        expect(payload[0].lastGig.datetime).toBe('2026-01-01T00:00:00.000Z');
      });

      it('resolves via exact normalized-name match when venueId is absent', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([{ _id: idA, name: 'Durty Bull' }]));
        (gigModel as any).find = vi.fn(() => Promise.resolve([
          { venue: 'DURTY, BULL!', datetime: '2099-01-01T00:00:00.000Z' },
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(200);
        expect(payload[0].nextGig).toBeTruthy();
      });

      it('never fuzzy-matches: an ambiguous name (2+ venues) resolves nothing', async () => {
        c.model.find = vi.fn(() => Promise.resolve([
          { _id: new mongoose.Types.ObjectId().toString(), name: 'The Spot' },
          { _id: new mongoose.Types.ObjectId().toString(), name: 'the spot' },
        ]));
        (gigModel as any).find = vi.fn(() => Promise.resolve([
          { venue: 'The Spot', datetime: '2099-01-01T00:00:00.000Z' },
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(200);
        expect(payload.every((v: any) => v.nextGig === null)).toBe(true);
      });

      it('prefers lastGig for locationFallback, falling back to nextGig when there is no past gig (Durty Bull case)', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([{ _id: idA, name: 'Durty Bull', city: '', usState: '' }]));
        (gigModel as any).find = vi.fn(() => Promise.resolve([
          {
            venueId: idA, datetime: '2099-11-16T00:00:00.000Z', city: 'Roanoke', usState: 'Virginia',
          },
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(200);
        expect(payload[0].lastGig).toBeNull();
        expect(payload[0].locationFallback).toEqual({ city: 'Roanoke', usState: 'Virginia' });
      });

      it('locationFallback is null when there is no linked gig', async () => {
        c.model.find = vi.fn(() => Promise.resolve([{ _id: new mongoose.Types.ObjectId().toString(), name: 'No Gigs Here' }]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(200);
        expect(payload[0].locationFallback).toBeNull();
        expect(payload[0].lastGig).toBeNull();
        expect(payload[0].nextGig).toBeNull();
      });

      it('attaches computed distanceKm and familyNearby (#1060)', async () => {
        const id1 = new mongoose.Types.ObjectId().toString();
        const id2 = new mongoose.Types.ObjectId().toString();
        const id3 = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([
          { _id: id1, name: 'Salem Spot', zipCode: '24153' },
          { _id: id2, name: 'Marion Spot', zipCode: '24354' },
          { _id: id3, name: 'Unknown Spot' },
        ]));
        (gigModel as any).find = vi.fn(() => Promise.resolve([]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(200);
        expect(payload[0].distanceKm).toBe(4);
        expect(payload[0].familyNearby).toBe(true);
        expect(payload[1].distanceKm).toBe(139.5);
        expect(payload[1].familyNearby).toBe(false);
        expect(payload[2].distanceKm).toBeNull();
        expect(payload[2].familyNearby).toBe(false);
      });

      it('500s when the gig-link query throws', async () => {
        c.model.find = vi.fn(() => Promise.resolve([{ _id: new mongoose.Types.ObjectId().toString(), name: 'X' }]));
        (gigModel as any).find = vi.fn(() => Promise.reject(new Error('db down')));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(status).toBe(500);
      });
    });

    // #980 — derived, read-only bookingStatus: booked (upcoming linked gig) >
    // not-booking (active resumeBooking cooldown) > booking (otherwise).
    // Unit-tests the static helper directly (each branch + the precedence),
    // then confirms it's actually wired into the listVenues/getVenue payload.
    describe('computeBookingStatus (#980)', () => {
      const compute = (venue: any, hasUpcomingGig: boolean, now: number) => (
        (controller as any).constructor.computeBookingStatus(venue, hasUpcomingGig, now));

      it('booked — has an upcoming linked gig, regardless of anything else', () => {
        const now = Date.now();
        expect(compute({ resumeBooking: new Date(now + 1e9) }, true, now)).toBe('booked');
      });

      it('not-booking — an active (future) resumeBooking cooldown, no upcoming gig', () => {
        const now = Date.now();
        expect(compute({ resumeBooking: new Date(now + 1e9).toISOString() }, false, now)).toBe('not-booking');
      });

      it('booking — no upcoming gig, no active cooldown (default/open)', () => {
        const now = Date.now();
        expect(compute({}, false, now)).toBe('booking');
      });

      it('booking — resumeBooking already in the past does not count as active', () => {
        const now = Date.now();
        expect(compute({ resumeBooking: new Date(now - 1e9).toISOString() }, false, now)).toBe('booking');
      });

      it('booking — an invalid resumeBooking value is ignored, not treated as active', () => {
        const now = Date.now();
        expect(compute({ resumeBooking: 'not-a-date' }, false, now)).toBe('booking');
      });

      it('precedence: booked wins over an active resumeBooking cooldown', () => {
        const now = Date.now();
        expect(compute({ resumeBooking: new Date(now + 1e9) }, true, now)).toBe('booked');
      });

      // #995 — bookedThrough >= now ALSO drives not-booking, independent of
      // resumeBooking. Tested both sides of the >= now boundary.
      it('not-booking — bookedThrough exactly at now (boundary, inclusive)', () => {
        const now = Date.now();
        expect(compute({ bookedThrough: new Date(now) }, false, now)).toBe('not-booking');
      });

      it('not-booking — bookedThrough in the future, no upcoming gig', () => {
        const now = Date.now();
        expect(compute({ bookedThrough: new Date(now + 1e9).toISOString() }, false, now)).toBe('not-booking');
      });

      it('booking — bookedThrough just in the past (one ms before now) does not count as active', () => {
        const now = Date.now();
        expect(compute({ bookedThrough: new Date(now - 1).toISOString() }, false, now)).toBe('booking');
      });

      it('booking — an invalid bookedThrough value is ignored, not treated as active', () => {
        const now = Date.now();
        expect(compute({ bookedThrough: 'not-a-date' }, false, now)).toBe('booking');
      });

      it('precedence: booked wins over an active bookedThrough', () => {
        const now = Date.now();
        expect(compute({ bookedThrough: new Date(now + 1e9) }, true, now)).toBe('booked');
      });

      it('not-booking — both resumeBooking (future) and bookedThrough (future) set', () => {
        const now = Date.now();
        expect(compute({
          resumeBooking: new Date(now + 1e9), bookedThrough: new Date(now + 2e9),
        }, false, now)).toBe('not-booking');
      });

      it('booking — both resumeBooking and bookedThrough unset', () => {
        const now = Date.now();
        expect(compute({}, false, now)).toBe('booking');
      });

      it('is wired into listVenues: not-booking with an active bookedThrough, no upcoming gig, no resumeBooking', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([
          { _id: idA, name: 'Booked-Up Venue', bookedThrough: new Date(Date.now() + 1e10).toISOString() },
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(payload[0].bookingStatus).toBe('not-booking');
      });

      it('is wired into listVenues: booking with a bookedThrough already in the past', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([
          { _id: idA, name: 'Reopened Venue', bookedThrough: new Date(Date.now() - 1e10).toISOString() },
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(payload[0].bookingStatus).toBe('booking');
      });

      it('is wired into listVenues: booked when there is an upcoming linked gig', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([{ _id: idA, name: 'Booked Venue' }]));
        (gigModel as any).find = vi.fn(() => Promise.resolve([
          { venueId: idA, datetime: new Date(Date.now() + 86400000).toISOString() },
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(payload[0].bookingStatus).toBe('booked');
      });

      it('is wired into listVenues: not-booking with an active resumeBooking, no upcoming gig', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([
          { _id: idA, name: 'Paused Venue', resumeBooking: new Date(Date.now() + 1e10).toISOString() },
        ]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(payload[0].bookingStatus).toBe('not-booking');
      });

      it('is wired into listVenues: booking otherwise', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([{ _id: idA, name: 'Open Venue' }]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(payload[0].bookingStatus).toBe('booking');
      });

      it('overrides a stale stored bookingStatus with the computed value', async () => {
        const idA = new mongoose.Types.ObjectId().toString();
        c.model.find = vi.fn(() => Promise.resolve([{ _id: idA, name: 'Stale Venue', bookingStatus: 'booked' }]));
        await c.listVenues({ user: 'a', query: {} }, resStub);
        expect(payload[0].bookingStatus).toBe('booking');
      });
    });
  });

  describe('listCities — GET /venue/cities (#980)', () => {
    // Reassign just `Schema.distinct` (not the whole Schema object — the
    // real Model also carries `.collection`, which the migration scripts'
    // tests rely on and which this repo's other spec files share via the
    // same facade singleton, fileParallelism:false) and restore it after
    // each test so nothing leaks into other spec files.
    let originalDistinct: typeof venueModel.Schema.distinct;
    beforeEach(() => { originalDistinct = venueModel.Schema.distinct; });
    afterEach(() => { venueModel.Schema.distinct = originalDistinct; });

    it('403s without a venue capability', async () => {
      asAgent([]);
      await c.listCities({ user: 'a', query: {} }, resStub);
      expect(status).toBe(403);
    });

    it('returns distinct non-empty cities, sorted', async () => {
      const distinctSpy = vi.fn(() => Promise.resolve(['Roanoke', '', 'Salem', null, 'Blacksburg']));
      (venueModel.Schema as any).distinct = distinctSpy;
      await c.listCities({ user: 'a', query: {} }, resStub);
      expect(status).toBe(200);
      expect(distinctSpy).toHaveBeenCalledWith('city', { city: { $nin: [null, ''] } });
      expect(payload).toEqual(['Blacksburg', 'Roanoke', 'Salem']);
    });

    it('500s when the distinct query throws', async () => {
      (venueModel.Schema as any).distinct = vi.fn(() => Promise.reject(new Error('db down')));
      await c.listCities({ user: 'a', query: {} }, resStub);
      expect(status).toBe(500);
    });
  });

  describe('buildListFilter', () => {
    it('hides archived by default', () => {
      expect((controller as any).constructor.buildListFilter({})).toEqual({ status: { $ne: 'archived' } });
    });

    it('honors an explicit status and venueType', () => {
      const f = (controller as any).constructor.buildListFilter({ status: 'archived', venueType: 'Originals' });
      expect(f).toEqual({ status: 'archived', venueType: 'Originals' });
    });

    it('filters by outreachEligible (#843) — only vetted venues', () => {
      const f = (controller as any).constructor.buildListFilter({ outreachEligible: 'true' });
      expect(f).toMatchObject({ outreachEligible: true });
      const g = (controller as any).constructor.buildListFilter({ outreachEligible: 'false' });
      expect(g).toMatchObject({ outreachEligible: false });
    });

    // #1059 — interested was dropped entirely; ?interested=... must no longer
    // surface in the built filter (it's just an unrecognized query param now).
    it('no longer supports an interested filter (#1059)', () => {
      const f = (controller as any).constructor.buildListFilter({ interested: 'true' });
      expect(f).not.toHaveProperty('interested');
    });

    // #954 — inScope was dropped entirely; ?inScope=... must no longer surface
    // in the built filter (it's just an unrecognized query param now).
    it('no longer supports an inScope filter (#954)', () => {
      const f = (controller as any).constructor.buildListFilter({ inScope: 'true' });
      expect(f).not.toHaveProperty('inScope');
    });

    // #980 — bookingStatus is derived/read-only now; a stored-field Mongo
    // filter is no longer reliable, so it's no longer built into the query.
    it('no longer supports a bookingStatus filter (#980)', () => {
      const f = (controller as any).constructor.buildListFilter({ bookingStatus: 'booking' });
      expect(f).not.toHaveProperty('bookingStatus');
    });
  });

  describe('vetting tags (#843)', () => {
    // #980 — bookingStatus is no longer validated (it's derived/read-only —
    // stripped before validateBody ever sees it), so an invalid value is
    // silently ignored rather than rejected.
    it('silently strips an invalid bookingStatus instead of rejecting it (#980)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v11' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a', body: {
          name: 'X', address: '1 Main St', zipCode: '24153', bookingStatus: 'bogus',
        },
      }, resStub);
      expect(status).toBe(201);
      expect((create.mock.calls[0] as unknown[])[0]).not.toHaveProperty('bookingStatus');
    });

    it('persists the Prospect Score fields on create (#1059)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v10' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a',
        body: {
          name: 'Olde Salem', address: '1 Main St', zipCode: '24153', personalFavorite: false, payAmount: 25,
        },
      }, resStub);
      expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({
        personalFavorite: false, payAmount: 25,
      });
    });

    it('lets the tags be set via update (#1059)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({ user: 'a', params: { id }, body: { personalFavorite: false } }, resStub);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ personalFavorite: false }));
    });
  });

  describe('addTouch — POST /venue/:id/touch (#898)', () => {
    it('403s without venue:edit', async () => {
      asAgent(['venue:create']);
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'call' } }, resStub);
      expect(status).toBe(403);
    });

    it('rejects an invalid venue id', async () => {
      await c.addTouch({ user: 'a', params: { id: 'nope' }, body: { type: 'call' } }, resStub);
      expect(status).toBe(400);
    });

    it('rejects a missing/invalid type', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({ user: 'a', params: { id }, body: {} }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('type must be one of');
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'smoke-signal' } }, resStub);
      expect(status).toBe(400);
    });

    it('rejects an invalid targetWeekend', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({
        user: 'a', params: { id }, body: { type: 'email', targetWeekend: { start: '2026-09-25' } },
      }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('targetWeekend');
    });

    it('rejects an outcome touch missing/invalid outcome', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'outcome' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('outcome must be one of');
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'outcome', outcome: 'meh' } }, resStub);
      expect(status).toBe(400);
    });

    it('rejects a booked outcome touch with no/invalid bookedDate', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'outcome', outcome: 'booked' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('bookedDate');
      await c.addTouch({
        user: 'a', params: { id }, body: { type: 'outcome', outcome: 'booked', bookedDate: 'nope' },
      }, resStub);
      expect(status).toBe(400);
    });

    it('rejects outcome set on a non-outcome touch', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'call', outcome: 'booked' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('only valid on an outcome touch');
    });

    it('rejects an invalid outreachId', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'email', outreachId: 'bad' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('outreachId');
    });

    it('rejects an invalid explicit date', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'call', date: 'whenever' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('date');
    });

    it('appends a manual touch (visit/call/card/etc.)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id, touches: [{ type: 'call' }] }));
      c.model.findByIdAndUpdate = upd;
      await c.addTouch({
        user: 'agent', params: { id }, body: { type: 'call', note: 'left voicemail', actor: 'josh' },
      }, resStub);
      expect(status).toBe(201);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({
        $push: { touches: expect.objectContaining({ type: 'call', note: 'left voicemail', actor: 'josh' }) },
        lastModifiedBy: 'josh',
      }));
    });

    it('appends an email-sent touch with templateType + targetWeekend', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.addTouch({
        user: 'agent',
        params: { id },
        body: {
          type: 'email', templateType: 'Originals', targetWeekend: { start: '2026-09-25', end: '2026-09-27' },
        },
      }, resStub);
      expect(status).toBe(201);
      const touch = (upd.mock.calls[0] as any)[1].$push.touches;
      expect(touch).toMatchObject({
        type: 'email', templateType: 'Originals', targetWeekend: { start: new Date('2026-09-25'), end: new Date('2026-09-27') },
      });
    });

    it('appends an outcome touch (booked) with bookedDate', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.addTouch({
        user: 'agent', params: { id }, body: { type: 'outcome', outcome: 'booked', bookedDate: '2026-09-26' },
      }, resStub);
      expect(status).toBe(201);
      const touch = (upd.mock.calls[0] as any)[1].$push.touches;
      expect(touch).toMatchObject({ type: 'outcome', outcome: 'booked', bookedDate: new Date('2026-09-26') });
    });

    it('appends an outcome touch (replied) without bookedDate (#1171)', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn((_targetId: string, _update: { $push: { touches: Record<string, unknown> } }) => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd as unknown as typeof c.model.findByIdAndUpdate;
      await c.addTouch({
        user: 'agent', params: { id }, body: { type: 'outcome', outcome: 'replied' },
      }, resStub);
      expect(status).toBe(201);
      const callArgs = upd.mock.calls[0] as [string, { $push: { touches: Record<string, unknown> } }];
      const touch = callArgs[1].$push.touches;
      expect(touch).toMatchObject({ type: 'outcome', outcome: 'replied' });
    });

    it('400s when the id is not found', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      c.model.findByIdAndUpdate = vi.fn(() => Promise.resolve(null));
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'visit' } }, resStub);
      expect(status).toBe(400);
    });

    it('500s when the write throws', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      c.model.findByIdAndUpdate = vi.fn(() => Promise.reject(new Error('db down')));
      await c.addTouch({ user: 'a', params: { id }, body: { type: 'visit' } }, resStub);
      expect(status).toBe(500);
    });
  });

  describe('outreachEligible tagging (#843)', () => {
    it('persists outreachEligible on create (passes through ...body)', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v9' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a', body: {
          name: 'The Spot', address: '1 Main St', zipCode: '24153', venueType: 'Originals', outreachEligible: true,
        },
      }, resStub);
      expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({ outreachEligible: true, venueType: 'Originals' });
    });

    it('lets a venue be tagged eligible via update', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({ user: 'a', params: { id }, body: { outreachEligible: true } }, resStub);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ outreachEligible: true }));
    });
  });

  describe('location — exact GeoJSON pin (#989)', () => {
    const pin = { type: 'Point', coordinates: [-80.0553, 37.2709] };
    const createBody = { name: 'The Spot', address: '1 Main St', zipCode: '24153', venueType: 'Originals' };
    const malformed: [string, unknown][] = [
      ['a null location', null],
      ['a string location', '-80.05,37.27'],
      ['an array location', [-80.05, 37.27]],
      ['a type other than Point', { type: 'LineString', coordinates: [-80.05, 37.27] }],
      ['a missing type', { coordinates: [-80.05, 37.27] }],
      ['missing coordinates', { type: 'Point' }],
      ['non-array coordinates', { type: 'Point', coordinates: '-80.05,37.27' }],
      ['empty coordinates', { type: 'Point', coordinates: [] }],
      ['one coordinate', { type: 'Point', coordinates: [-80.05] }],
      ['three coordinates', { type: 'Point', coordinates: [-80.05, 37.27, 0] }],
      ['a string longitude', { type: 'Point', coordinates: ['-80.05', 37.27] }],
      ['a null latitude', { type: 'Point', coordinates: [-80.05, null] }],
      ['a longitude above 180', { type: 'Point', coordinates: [180.0001, 37.27] }],
      ['a longitude below -180', { type: 'Point', coordinates: [-180.0001, 37.27] }],
      ['a latitude above 90', { type: 'Point', coordinates: [-80.05, 90.0001] }],
      ['a latitude below -90', { type: 'Point', coordinates: [-80.05, -90.0001] }],
      ['coordinates given latitude-first out of range', { type: 'Point', coordinates: [37.27, -200] }],
    ];
    const alternateBypasses: [string, Record<string, unknown>][] = [
      ['$set with null location', { $set: { location: null } }],
      ['$set with malformed Point', { $set: { location: { type: 'Point' } } }],
      ['$set with dotted location coordinates', { $set: { 'location.coordinates': [-80.0553, 37.2709] } }],
      ['$set with dotted location type', { $set: { 'location.type': 'Point' } }],
      ['$set with complete Point', { $set: { location: pin } }],
      ['top-level dotted location.coordinates', { 'location.coordinates': [-80.0553, 37.2709] }],
      ['top-level dotted location.type', { 'location.type': 'Point' }],
      ['$unset with location', { $unset: { location: '' } }],
      ['$unset with dotted location coordinates', { $unset: { 'location.coordinates': '' } }],
      ['$rename with location destination', { $rename: { notes: 'location' } }],
      ['$rename with dotted location coordinates destination', { $rename: { notes: 'location.coordinates' } }],
      ['$rename with dotted location type destination', { $rename: { notes: 'location.type' } }],
      ['$rename with location source', { $rename: { location: 'notes' } }],
      ['$rename with dotted location source', { $rename: { 'location.coordinates': 'notes' } }],
    ];

    it('stores a well-formed in-range point on create', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      c.model.create = create;
      await c.createVenue({ user: 'a', body: { ...createBody, location: pin } }, resStub);
      expect(status).toBe(201);
      expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({ location: { type: 'Point', coordinates: [-80.0553, 37.2709] } });
    });

    it.each([[180, 90], [-180, -90], [0, 0]])('accepts the in-range boundary point [%d, %d]', async (lng, lat) => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      c.model.create = create;
      await c.createVenue({ user: 'a', body: { ...createBody, location: { type: 'Point', coordinates: [lng, lat] } } }, resStub);
      expect(status).toBe(201);
      expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({ location: { type: 'Point', coordinates: [lng, lat] } });
    });

    it('stores only the validated point, dropping any extra keys the client sent', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      c.model.create = create;
      await c.createVenue({
        user: 'a', body: { ...createBody, location: { ...pin, crs: { type: 'name' }, accuracy: 'ROOFTOP' } },
      }, resStub);
      expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({ location: pin });
      const stored = (create.mock.calls[0] as unknown[])[0] as { location: Record<string, unknown> };
      expect(Object.keys(stored.location).sort()).toEqual(['coordinates', 'type']);
    });

    it('saves a venue without a location when the field is absent on create', async () => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      c.model.create = create;
      await c.createVenue({ user: 'a', body: createBody }, resStub);
      expect(status).toBe(201);
      expect(Object.prototype.hasOwnProperty.call((create.mock.calls[0] as unknown[])[0], 'location')).toBe(false);
    });

    it.each(malformed)('refuses %s on create with a 400 and stores nothing', async (_name, location) => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      const upd = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      c.model.create = create;
      c.model.findByIdAndUpdate = upd;
      await c.createVenue({ user: 'a', body: { ...createBody, location } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('location');
      expect(create).not.toHaveBeenCalled();
      expect(upd).not.toHaveBeenCalled();
    });

    it.each(alternateBypasses)('refuses alternate shape (%s) on create with a 400 and stores nothing', async (_name, alternateBody) => {
      c.model.find = vi.fn(() => Promise.resolve([]));
      const create = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      const upd = vi.fn(() => Promise.resolve({ _id: 'v1' }));
      c.model.create = create;
      c.model.findByIdAndUpdate = upd;
      await c.createVenue({ user: 'a', body: { ...createBody, ...alternateBody } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('location');
      expect(create).not.toHaveBeenCalled();
      expect(upd).not.toHaveBeenCalled();
    });

    it('stores a well-formed point on update', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({ user: 'a', params: { id }, body: { location: pin } }, resStub);
      expect(status).toBe(200);
      expect(upd).toHaveBeenCalledWith(id, expect.objectContaining({ location: pin }));
    });

    it('leaves every other field and the stored location alone when the field is absent on update', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({ user: 'a', params: { id }, body: { notes: 'new note' } }, resStub);
      expect(status).toBe(200);
      const written = (upd.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(written).toEqual({ notes: 'new note', lastModifiedBy: 'a' });
      expect(Object.prototype.hasOwnProperty.call(written, 'location')).toBe(false);
    });

    it.each(malformed)('refuses %s on update with a 400 and stores nothing', async (_name, location) => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({ user: 'a', params: { id }, body: { location } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('location');
      expect(upd).not.toHaveBeenCalled();
    });

    it.each(alternateBypasses)('refuses alternate shape (%s) on update with a 400 and stores nothing', async (_name, alternateBody) => {
      const id = new mongoose.Types.ObjectId().toString();
      const upd = vi.fn(() => Promise.resolve({ _id: id }));
      c.model.findByIdAndUpdate = upd;
      await c.updateVenue({ user: 'a', params: { id }, body: alternateBody }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('location');
      expect(upd).not.toHaveBeenCalled();
    });

    it('declares a 2dsphere index on location and no other geospatial index', () => {
      const indexes: [Record<string, unknown>, unknown][] = venueSchema.schema.indexes();
      const geoIndexes = indexes.filter(([fields]) => Object.values(fields).includes('2dsphere'));
      expect(geoIndexes).toHaveLength(1);
      expect(geoIndexes[0][0]).toEqual({ location: '2dsphere' });
    });

    it('keeps a stored point exact and gives a venue with no location no location at all', async () => {
      const withPin = new venueSchema({ name: 'A', location: pin }).toObject();
      expect(withPin.location).toEqual(pin);
      const without = new venueSchema({ name: 'B' });
      expect(without.toObject().location).toBeUndefined();
      await expect(without.validate()).resolves.toBeUndefined();
    });

    it('refuses a stored location that is not a complete Point', async () => {
      await expect(new venueSchema({ name: 'C', location: { type: 'Point' } }).validate()).rejects.toThrow('coordinates');
      await expect(new venueSchema({ name: 'D', location: { coordinates: [1, 2] } }).validate()).rejects.toThrow('type');
    });
  });
});
