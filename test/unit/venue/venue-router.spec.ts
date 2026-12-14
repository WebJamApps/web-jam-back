import app from '#src/index.js';
import venueModel from '#src/model/venue/venue-facade.js';
import userModel from '#src/model/user/user-facade.js';
import authUtils from '#src/auth/authUtils.js';
import MapListing from '#src/model/venue/map-listing-schema.js';
import request, { type ApiResponse } from '../../helpers/api.js';

const realFetch = globalThis.fetch.bind(globalThis);

describe('Venue Router (PATCH /venue/:id)', () => {
  let r: ApiResponse, agentUser: { _id: string };
  const allowedUrl = JSON.parse(process.env.AllowUrl || '{}').urls[0];

  beforeEach(async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (String(url).startsWith('https://geocoding.geo.census.gov/')) {
        return Promise.resolve(Response.json({ result: { addressMatches: [] } }));
      }
      return realFetch(url, init);
    });
    await venueModel.deleteMany({});
    await userModel.deleteMany({ email: 'agent-venue-router@example.com' });
    const createdUser = await userModel.create({
      name: 'agent-test',
      email: 'agent-venue-router@example.com',
      privileges: ['venue:create', 'venue:edit', 'venue:delete'],
    }) as unknown as { _id: { toString(): string } };
    agentUser = { _id: createdUser._id.toString() };
  });

  afterEach(() => vi.restoreAllMocks());

  it('removes a stale map position from MongoDB when Census finds no match', async () => {
    const venue = await venueModel.create({
      name: 'Moved venue', address: '1 Main St', city: 'Salem', usState: 'VA', zipCode: '24153',
      location: { type: 'Point', coordinates: [-80.06, 37.27] },
    });
    const updated = await request(app).patch(`/venue/${venue._id}`)
      .set({ origin: allowedUrl, Authorization: `Bearer ${authUtils.createJWT({ _id: agentUser._id })}` })
      .send({ address: '2 Main St' });
    expect(updated.status).toBe(200);
    expect(updated.body).not.toHaveProperty('location');
    expect(await venueModel.findById(String(venue._id))).not.toHaveProperty('location');
  });

  describe('Instagram username persistence', () => {
    const base = { name: 'Instagram Venue', address: '1 Main St', city: 'Salem', zipCode: '24153' };
    const headers = () => ({ origin: allowedUrl, Authorization: `Bearer ${authUtils.createJWT({ _id: agentUser._id })}` });

    it('stores on POST and PATCH, returns on GET, and preserves omission on both write paths', async () => {
      const created = await request(app).post('/venue').set(headers()).send({ ...base, instagramUsername: 'Venue.name_1' });
      expect(created.status).toBe(201);
      const id = String(created.body._id);
      const read = await request(app).get(`/venue/${id}`).set(headers());
      expect(read.body.instagramUsername).toBe('Venue.name_1');
      const updated = await request(app).patch(`/venue/${id}`).set(headers()).send({ instagramUsername: 'a'.repeat(30) });
      expect(updated.status).toBe(200);
      expect(updated.body.instagramUsername).toBe('a'.repeat(30));
      const patched = await request(app).patch(`/venue/${id}`).set(headers()).send({ notes: 'unchanged username' });
      expect(patched.status).toBe(200);
      expect(patched.body.instagramUsername).toBe('a'.repeat(30));
      const upserted = await request(app).post('/venue').set(headers()).send(base);
      expect(upserted.status).toBe(200);
      expect(upserted.body.instagramUsername).toBe('a'.repeat(30));
      const cleared = await request(app).patch(`/venue/${id}`).set(headers()).send({ instagramUsername: '' });
      expect(cleared.status).toBe(200);
      const stored = await venueModel.findById(id) as unknown as { instagramUsername: string };
      expect(stored.instagramUsername).toBe('');
    });

    it('creates successfully when the optional username is omitted', async () => {
      const created = await request(app).post('/venue').set(headers()).send(base);
      expect(created.status).toBe(201);
      expect(created.body).not.toHaveProperty('instagramUsername');
    });

    it.each(['@venue', 'venue name', 'a'.repeat(31), null, 123])('rejects %j on POST and PATCH without changing storage', async (instagramUsername) => {
      const existing = await venueModel.create({ ...base, instagramUsername: 'stored.venue' }) as unknown as { _id: { toString(): string } };
      const id = existing._id.toString();
      for (const method of ['post', 'patch'] as const) {
        const response = await request(app)[method](method === 'post' ? '/venue' : `/venue/${id}`)
          .set(headers()).send({ ...base, name: 'Rejected write', instagramUsername });
        expect(response.status).toBe(400);
        expect(response.body.message).toContain('instagramUsername');
        const stored = await venueModel.findById(id) as unknown as { name: string; instagramUsername: string };
        expect(stored.name).toBe(base.name);
        expect(stored.instagramUsername).toBe('stored.venue');
        const venues = await venueModel.find({}) as unknown as unknown[];
        expect(venues).toHaveLength(1);
      }
    });
  });

  it('updates a venue using PATCH /venue/:id with partial-merge semantics (#990)', async () => {
    const venue = await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
      phone: '540-555-0100',
    }) as unknown as { _id: { toString(): string }; name: string; city: string; phone: string };

    r = await request(app)
      .patch(`/venue/${venue._id.toString()}`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({ phone: '540-555-0199' });

    expect(r.status).toBe(200);
    expect(r.body.phone).toBe('540-555-0199');
    expect(r.body.name).toBe('The Spot on Kirk');
    expect(r.body.city).toBe('Roanoke');
  });

  it('returns 404 for PUT /venue/:id now that PUT is removed (#991)', async () => {
    const venue = await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
      phone: '540-555-0100',
    }) as unknown as { _id: { toString(): string } };

    r = await request(app)
      .put(`/venue/${venue._id.toString()}`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({ phone: '540-555-0200' });

    expect(r.status).toBe(404);
  });

  it('enforces address validation rules on PATCH /venue/:id (#987/#990)', async () => {
    const venue = await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
    }) as unknown as { _id: { toString(): string } };

    // Attempting to remove address when one is already set fails on PATCH
    r = await request(app)
      .patch(`/venue/${venue._id.toString()}`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({ address: '' });

    expect(r.status).toBe(400);
    expect(r.body.message).toContain('cannot be removed');
  });

  it('lists venues using GET /venue', async () => {
    await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
    });

    r = await request(app)
      .get('/venue')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    expect(r.body.length).toBe(1);
    expect(r.body[0].name).toBe('The Spot on Kirk');
  });

  it('creates a venue using POST /venue (#1043)', async () => {
    r = await request(app)
      .post('/venue')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({
        name: 'The Golden Pony',
        address: '181 N Main St',
        city: 'Harrisonburg',
        usState: 'Virginia',
        zipCode: '22802',
      });

    expect(r.status).toBe(201);
    expect(r.body.name).toBe('The Golden Pony');
    expect(r.body.zipCode).toBe('22802');
  });

  it('enforces zipCode immutability on PATCH /venue/:id (#1043)', async () => {
    const venue = await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
      zipCode: '24011',
    }) as unknown as { _id: { toString(): string } };

    // Attempting to remove zipCode when one is already set fails on PATCH
    r = await request(app)
      .patch(`/venue/${venue._id.toString()}`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({ zipCode: '' });

    expect(r.status).toBe(400);
    expect(r.body.message).toContain('zipCode cannot be removed');

    // Updating to a new valid zipCode succeeds
    r = await request(app)
      .patch(`/venue/${venue._id.toString()}`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({ zipCode: '24016' });

    expect(r.status).toBe(200);
    expect(r.body.zipCode).toBe('24016');
  });

  it('lists distinct cities using GET /venue/cities', async () => {
    await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
    });

    r = await request(app)
      .get('/venue/cities')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(r.status).toBe(200);
    expect(r.body).toContain('Roanoke');
  });

  it('gets a single venue by id using GET /venue/:id', async () => {
    const venue = await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
    }) as unknown as { _id: { toString(): string } };

    r = await request(app)
      .get(`/venue/${venue._id.toString()}`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(r.status).toBe(200);
    expect(r.body.name).toBe('The Spot on Kirk');
  });

  it('archives a venue using DELETE /venue/:id', async () => {
    const venue = await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
    }) as unknown as { _id: { toString(): string } };

    r = await request(app)
      .delete(`/venue/${venue._id.toString()}`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(r.status).toBe(200);
    expect(r.body.message).toContain('archived successfully');
  });

  it('appends a touch event using POST /venue/:id/touch', async () => {
    const venue = await venueModel.create({
      name: 'The Spot on Kirk',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
    }) as unknown as { _id: { toString(): string } };

    r = await request(app)
      .post(`/venue/${venue._id.toString()}/touch`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({
        type: 'call',
        note: 'Spoke with booking manager',
      });

    expect(r.status).toBe(201);
  });

  it('validates and appends a replied outcome touch using POST /venue/:id/touch (#1171)', async () => {
    // 1. Direct Mongoose touchSchema validation (accepts replied, rejects invalid)
    const venueDoc = new venueModel.Schema({
      name: 'Schema Validation Venue',
      address: '100 Main St',
      touches: [{
        type: 'outcome',
        outcome: 'replied',
      }],
    });
    await expect(venueDoc.validate()).resolves.toBeUndefined();

    const invalidDoc = new venueModel.Schema({
      name: 'Schema Invalid Venue',
      address: '100 Main St',
      touches: [{
        type: 'outcome',
        outcome: 'invalid-outcome',
      }],
    });
    await expect(invalidDoc.validate()).rejects.toThrow(/`invalid-outcome` is not a valid enum value for path `outcome`/);

    // 2. HTTP POST /venue/:id/touch with real DB persistence
    const venue = await venueModel.create({
      name: 'The Spot on Kirk Replied Test',
      address: '22 S Kirk St',
      city: 'Roanoke',
      usState: 'Virginia',
    }) as unknown as { _id: { toString(): string } };

    r = await request(app)
      .post(`/venue/${venue._id.toString()}/touch`)
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`)
      .send({
        type: 'outcome',
        outcome: 'replied',
      });

    expect(r.status).toBe(201);
    const updated = await venueModel.findById(venue._id.toString()) as unknown as {
      touches: Array<{ type: string; outcome: string }>;
    };
    expect(updated.touches).toHaveLength(1);
    expect(updated.touches[0]).toMatchObject({ type: 'outcome', outcome: 'replied' });
  });

  it('does not capture /venue/listings/search as /venue/:id and returns 404 on retired /venue/places/... routes (#1217)', async () => {
    const rSearch = await request(app)
      .get('/venue/listings/search?q=ramkat')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(rSearch.status).toBe(403);
    expect(rSearch.body.message).not.toBe('Find id is invalid');

    const rSuggest = await request(app)
      .get('/venue/places/suggest')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(rSuggest.status).toBe(404);

    const rDetails = await request(app)
      .get('/venue/places/some-place-id')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(rDetails.status).toBe(404);
  });

  it('does not capture /venue/discover/place as /venue/:id (#1219)', async () => {
    // If captured by /:id, "discover" is treated as an invalid ObjectId and returns 400 "Find id is invalid"
    const rDiscover = await request(app)
      .get('/venue/discover/place')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: agentUser._id })}`);

    expect(rDiscover.status).toBe(403);
    expect(rDiscover.body.message).not.toBe('Find id is invalid');
  });
});

describe('Venue Facebook Page ID fill from the Overture listing (#1253)', () => {
  const allowedUrl = JSON.parse(process.env.AllowUrl || '{}').urls[0];
  const ADMIN_EMAIL = 'fb-fill-admin@example.com';
  const AGENT_EMAIL = 'fb-fill-agent@example.com';
  let adminId = '';
  let agentId = '';
  let r: ApiResponse;
  const auth = (id: string) => ({ origin: allowedUrl, Authorization: `Bearer ${authUtils.createJWT({ _id: id })}` });
  const listing = (listingId: string, name: string, street: string, city: string, metaPlaceId?: string) => ({
    listingId, name, street, city, kind: 'brewery', location: { type: 'Point', coordinates: [-81.18, 35.26] },
    release: '2026-10-21.0', downloadedAt: new Date('2026-11-02T06:00:00.000Z'), ...(metaPlaceId ? { metaPlaceId } : {}),
  });

  beforeEach(async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (String(url).startsWith('https://geocoding.geo.census.gov/')) {
        return Promise.resolve(Response.json({ result: { addressMatches: [] } }));
      }
      return realFetch(url, init);
    });
    await venueModel.deleteMany({});
    await MapListing.deleteMany({});
    await userModel.deleteMany({ email: { $in: [ADMIN_EMAIL, AGENT_EMAIL] } });
    const admin = await userModel.create({ name: 'fb-admin', email: ADMIN_EMAIL, userType: 'JaM-admin' }) as unknown as { _id: object };
    const agent = await userModel.create({
      name: 'fb-agent', email: AGENT_EMAIL, privileges: ['venue:create', 'venue:edit', 'venue:delete'],
    }) as unknown as { _id: object };
    adminId = String(admin._id);
    agentId = String(agent._id);
    await MapListing.create([
      listing('ov-durty', 'Durty Bull Brewing Company', '126 S Trenton St', 'Gastonia', '378590115336095'),
      listing('ov-macado-1', "Macado's", '120 Church Ave SW', 'Roanoke', '111'),
      listing('ov-macado-2', "Macado's", '4237 Electric Rd', 'Roanoke', '222'),
      listing('ov-twin-1', 'Twin Tavern', '1 Main St', 'Salem', '333'),
      listing('ov-twin-2', 'Twin Tavern', '2 Main St', 'Salem', '444'),
      listing('ov-nometa', 'Quiet Cafe', '5 Main St', 'Salem'),
    ]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await MapListing.deleteMany({});
  });

  it('fills every empty venue, never changes a set number, reports the rest, and changes nothing on a second run', async () => {
    const durty = await venueModel.create({ name: 'Durty Bull Brewing', address: '126 South Trenton Street', city: 'gastonia' });
    const macado = await venueModel.create({ name: "Macado's", address: '4237 Electric Road', city: 'Roanoke' });
    const kept = await venueModel.create({ name: "Macado's", address: '120 Church Ave SW', city: 'Roanoke', facebookPageId: '999' });
    await venueModel.create({ name: 'Twin Tavern', address: '9 Elm St', city: 'Salem', facebookPageId: '' });
    await venueModel.create({ name: 'Quiet Cafe', address: '5 Main St', city: 'Salem' });
    await venueModel.create({ name: 'Nowhere Pub', address: '7 Oak St', city: 'Salem' });
    await venueModel.create({ name: 'No City Bar', address: '8 Oak St' });

    r = await request(app).post('/venue/facebook-page-ids').set(auth(adminId));
    expect(r.status).toBe(200);
    expect(r.body.filled).toBe(2);
    expect(r.body.unmatched).toEqual(expect.arrayContaining([
      { name: 'Twin Tavern', reason: 'more than one listing' },
      { name: 'Quiet Cafe', reason: 'listing has no Meta source' },
      { name: 'Nowhere Pub', reason: 'no listing' },
      { name: 'No City Bar', reason: 'no listing' },
    ]));
    expect(r.body.unmatched).toHaveLength(4);
    expect((await venueModel.findById(String(durty._id)))?.facebookPageId).toBe('378590115336095');
    expect((await venueModel.findById(String(macado._id)))?.facebookPageId).toBe('222');
    expect((await venueModel.findById(String(kept._id)))?.facebookPageId).toBe('999');

    r = await request(app).post('/venue/facebook-page-ids').set(auth(adminId));
    expect(r.status).toBe(200);
    expect(r.body.filled).toBe(0);
    expect(r.body.unmatched).toHaveLength(4);
  });

  // The promote-gigs design, "The post's location": a partial name match needs
  // both streets present and equal, so another business's number is never saved.
  it('fills a partial name match only when the streets agree, and changes nothing on a second run', async () => {
    await MapListing.create(listing('ov-olde', 'Olde Salem Brewing', '9 Elm St', 'Salem', '555'));
    const differs = await venueModel.create({ name: 'Olde Salem', address: '1 Main St', city: 'Salem' });
    const noStreet = await venueModel.create({ name: 'Olde Salem', city: 'Salem' });
    const agrees = await venueModel.create({ name: 'Olde Salem', address: '9 Elm Street', city: 'Salem' });
    const stored = async (venue: { _id?: unknown }) => (await venueModel.findById(String(venue._id)))?.facebookPageId;

    for (const filled of [1, 0]) {
      r = await request(app).post('/venue/facebook-page-ids').set(auth(adminId));
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        filled,
        unmatched: [
          { name: 'Olde Salem', reason: 'no listing' },
          { name: 'Olde Salem', reason: 'no listing' },
        ],
      });
      expect(await stored(agrees)).toBe('555');
      expect(await stored(differs)).toBeUndefined();
      expect(await stored(noStreet)).toBeUndefined();
    }
  });

  it('keeps a number an admin saves while the every-venue fill runs, and does not count it', async () => {
    const venue = await venueModel.create({ name: 'Durty Bull Brewing', address: '126 S Trenton St', city: 'Gastonia' });
    const realFind = venueModel.find.bind(venueModel);
    vi.spyOn(venueModel, 'find').mockImplementationOnce(async (query) => {
      const venues = await realFind(query);
      await venueModel.findByIdAndUpdate(String(venue._id), { facebookPageId: '777' });
      return venues;
    });
    r = await request(app).post('/venue/facebook-page-ids').set(auth(adminId));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ filled: 0, unmatched: [] });
    expect((await venueModel.findById(String(venue._id)))?.facebookPageId).toBe('777');
  });

  it('fills a new venue from a partial name match only when the streets agree', async () => {
    await MapListing.create(listing('ov-olde', 'Olde Salem Brewing', '9 Elm St', 'Salem', '555'));
    for (const [address, expected] of [['1 Main St', undefined], ['9 Elm Street', '555']]) {
      await venueModel.deleteMany({});
      r = await request(app).post('/venue').set(auth(agentId))
        .send({ name: 'Olde Salem', address, city: 'Salem', zipCode: '24153' });
      expect(r.status).toBe(201);
      expect(r.body.facebookPageId).toBe(expected);
      expect((await venueModel.findById(String(r.body._id)))?.facebookPageId).toBe(expected);
    }
  });

  it('answers 503 and writes nothing before the listings have loaded', async () => {
    await MapListing.deleteMany({});
    const venue = await venueModel.create({ name: 'Durty Bull Brewing', address: '126 S Trenton St', city: 'Gastonia' });
    r = await request(app).post('/venue/facebook-page-ids').set(auth(adminId));
    expect(r.status).toBe(503);
    expect(r.body.message).toBe('Venue listings have not loaded yet');
    expect((await venueModel.findById(String(venue._id)))?.facebookPageId).toBeUndefined();
  });

  it('refuses a login without the admin role, a missing login, and reports a failed read', async () => {
    r = await request(app).post('/venue/facebook-page-ids').set(auth(agentId));
    expect(r.status).toBe(403);
    r = await request(app).post('/venue/facebook-page-ids').set({ origin: allowedUrl });
    expect(r.status).toBe(401);
    vi.spyOn(venueModel, 'find').mockRejectedValueOnce(new Error('db down'));
    r = await request(app).post('/venue/facebook-page-ids').set(auth(adminId));
    expect(r.status).toBe(500);
    expect(r.body.message).toBe('db down');
  });

  it('fills a new venue on create, keeps a number the caller sent, and leaves an unmatched venue without one', async () => {
    r = await request(app).post('/venue').set(auth(agentId))
      .send({ name: 'Durty Bull Brewing Company', address: '126 S Trenton St', city: 'Gastonia', zipCode: '28052' });
    expect(r.status).toBe(201);
    expect(r.body.facebookPageId).toBe('378590115336095');

    r = await request(app).post('/venue').set(auth(agentId))
      .send({ name: "Macado's", address: '120 Church Ave SW', city: 'Roanoke', zipCode: '24011', facebookPageId: '555' });
    expect(r.status).toBe(201);
    expect(r.body.facebookPageId).toBe('555');

    r = await request(app).post('/venue').set(auth(agentId))
      .send({ name: 'Twin Tavern', address: '9 Elm St', city: 'Salem', zipCode: '24153' });
    expect(r.status).toBe(201);
    expect(r.body.facebookPageId).toBeUndefined();
  });

  it('keeps a number an admin saves between the duplicate lookup and the update of a duplicate POST', async () => {
    const venue = await venueModel.create({ name: 'Durty Bull Brewing Company', address: '126 S Trenton St', city: 'Gastonia' });
    const realFind = venueModel.find.bind(venueModel);
    vi.spyOn(venueModel, 'find').mockImplementationOnce(async (query) => {
      const candidates = await realFind(query);
      await venueModel.findByIdAndUpdate(String(venue._id), { facebookPageId: '777' });
      return candidates;
    });
    r = await request(app).post('/venue').set(auth(agentId))
      .send({ name: 'Durty Bull Brewing Company', address: '126 S Trenton St', city: 'Gastonia', zipCode: '28052', phone: '704-555-0100' });
    expect(r.status).toBe(200);
    const stored = await venueModel.findById(String(venue._id));
    expect(stored?.facebookPageId).toBe('777');
    expect(stored?.phone).toBe('704-555-0100');
    expect(await realFind({})).toHaveLength(1);
  });

  it('never fails a create when the listing lookup fails', async () => {
    vi.spyOn(MapListing, 'find').mockImplementationOnce(() => { throw new Error('listings down'); });
    r = await request(app).post('/venue').set(auth(agentId))
      .send({ name: 'Durty Bull Brewing Company', address: '126 S Trenton St', city: 'Gastonia', zipCode: '28052' });
    expect(r.status).toBe(201);
    expect(r.body.facebookPageId).toBeUndefined();
  });
});
