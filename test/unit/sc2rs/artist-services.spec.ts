import { Types } from 'mongoose';
import app from '#src/index.js';
import auth from '#src/auth/authUtils.js';
import User from '#src/model/user/user-schema.js';
import Song from '#src/model/song/song-schema.js';
import Bands from '#src/model/sc2rs/band-schema.js';
import { resolveBookingRouting } from '#src/model/sc2rs/band-input.js';
import request from '../../helpers/api.js';

const devUser = new Types.ObjectId();
const jamAdmin = new Types.ObjectId();
const timAdmin = new Types.ObjectId();
const riverOwner = new Types.ObjectId();
const trioOwner = new Types.ObjectId();
const outsider = new Types.ObjectId();
const testUserIds = [devUser, jamAdmin, timAdmin, riverOwner, trioOwner, outsider];
const testSlugs = ['jammusic-sc2rs-test', 'tim-sc2rs-test', 'river-road', 'river-road-trio'];

const api = request(app);
const privatePath = '/sc2rs/bands';
const publicPath = '/sc2rs/public/bands';
const login = (id: Types.ObjectId) => ({ Authorization: `Bearer ${auth.createJWT({ _id: id.toString() })}` });

const riverBand = {
  slug: 'river-road',
  displayName: 'River Road',
  domains: ['riverroad.example'],
  ownerUserIds: [riverOwner.toString()],
  bio: 'Acoustic duo from the valley',
  genres: ['Folk', 'Americana'],
  homeArea: 'Roanoke, VA',
  services: { catalog: true, gigs: true, inquiries: true, mailingList: true, merchandise: false, supporters: false },
  privateNotes: 'Needs verified routing before launch',
};

const trioBand = {
  slug: 'river-road-trio',
  displayName: 'River Road Trio',
  domains: ['riverroadtrio.example'],
  ownerUserIds: [trioOwner.toString()],
  bio: 'Three-piece bluegrass act',
  genres: ['Bluegrass'],
  homeArea: 'Salem, VA',
  services: { catalog: true, gigs: true, inquiries: true, mailingList: false, merchandise: true, supporters: true },
  bookingEmail: 'bookings@riverroadtrio.example',
  bookingVerified: true,
  privateNotes: 'Verified management inbox',
};

const authRoles = JSON.parse(process.env.AUTH_ROLES || '{}') as Record<string, string[]>;
const allowedSongRole = (authRoles.song ?? authRoles.user ?? []).find((role) => role !== 'Developer') || 'JaM-admin';

beforeAll(async () => {
  await User.insertMany([
    { _id: devUser, name: 'Platform Dev', email: `sc2rs-dev-${devUser}@example.invalid`, userType: 'Developer' },
    { _id: jamAdmin, name: 'Duo Admin', email: `sc2rs-jam-${jamAdmin}@example.invalid`, userType: 'JaM-admin' },
    {
      _id: timAdmin, name: 'Tim Admin', email: `sc2rs-tim-${timAdmin}@example.invalid`,
      userType: allowedSongRole, artist: 'tim-sc2rs-test',
    },
    { _id: riverOwner, name: 'River Owner', email: `sc2rs-river-${riverOwner}@example.invalid`, userType: 'User' },
    { _id: trioOwner, name: 'Trio Owner', email: `sc2rs-trio-${trioOwner}@example.invalid`, userType: 'User' },
    { _id: outsider, name: 'Outsider', email: `sc2rs-out-${outsider}@example.invalid`, userType: 'User' },
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Bands.deleteMany({ slug: { $in: testSlugs } });
  await Song.deleteMany({ title: { $regex: /^SC2RS-TEST / } });
});

afterAll(async () => {
  await User.deleteMany({ _id: { $in: testUserIds } });
});

async function provision(payload: Record<string, unknown>) {
  const res = await api.post(privatePath).set(login(devUser)).send(payload);
  expect(res.status).toBe(201);
  return res.body as Record<string, unknown>;
}

describe('SC2RS artist tenancy, similar names, and booking destination readiness', () => {
  it('separates two artists with similar names by exact slug and domain without leaking private fields', async () => {
    const river = await provision(riverBand);
    const trio = await provision(trioBand);
    expect(river.slug).toBe('river-road');
    expect(trio.slug).toBe('river-road-trio');

    // Exact slug match returns only the matching artist, never a prefix match.
    const exactSlug = await api.get(publicPath).query({ slug: 'river-road' });
    expect(exactSlug.status).toBe(200);
    expect(exactSlug.headers['cache-control']).toBe('no-store');
    expect(exactSlug.body).toHaveLength(1);
    expect(exactSlug.body[0].slug).toBe('river-road');
    expect(exactSlug.body[0]).not.toHaveProperty('bookingRouting');
    expect(exactSlug.body[0]).not.toHaveProperty('ownerUserIds');
    expect(exactSlug.body[0]).not.toHaveProperty('privateNotes');

    // Exact domain match returns only the owning artist.
    const byDomain = await api.get(publicPath).query({ domain: 'RiverRoadTrio.Example' });
    expect(byDomain.status).toBe(200);
    expect(byDomain.body).toHaveLength(1);
    expect(byDomain.body[0].slug).toBe('river-road-trio');

    // Invalid or display-name queries never fall back to substring/all-bands matching.
    expect((await api.get(publicPath).query({ slug: 'River Road' })).body).toEqual([]);
    expect((await api.get(publicPath).query({ domain: 'not-a-domain' })).body).toEqual([]);
    expect((await api.get(`${publicPath}/River%20Road`)).status).toBe(404);
    expect((await api.get(`${publicPath}/nonexistent-band`)).status).toBe(404);

    // Unexpected raw fields injected in MongoDB are stripped at the DB projection boundary.
    await Bands.collection.updateOne(
      { _id: new Types.ObjectId(String(trio._id)) },
      { $set: { rawSecret: 'must-not-leak' } },
    );
    const publicTrio = await api.get(`${publicPath}/river-road-trio`);
    expect(publicTrio.status).toBe(200);
    expect(publicTrio.body).not.toHaveProperty('rawSecret');
    expect(publicTrio.body).not.toHaveProperty('bookingDestination');
    expect(publicTrio.body).not.toHaveProperty('bookingRouting');
  });

  it('flags unconfigured and unverified booking destinations for Web Jam without falling back to the duo', async () => {
    const river = await provision(riverBand);
    const bandId = String(river._id);

    // Unconfigured booking email is flagged and never falls back to Josh & Maria's address.
    const unconfigured = await api.get(`${privatePath}/${bandId}/booking-destination`).set(login(riverOwner));
    expect(unconfigured.status).toBe(200);
    expect(unconfigured.body).toEqual({
      bandId,
      slug: 'river-road',
      status: 'unconfigured',
      needsWebJamResolution: true,
    });
    expect(JSON.stringify(unconfigured.body)).not.toContain('joshua.v.sherman');

    // Owner cannot self-verify a booking destination (403).
    const selfVerify = await api.put(`${privatePath}/${bandId}`).set(login(riverOwner)).send({
      version: 1,
      displayName: 'River Road',
      bookingEmail: 'booking@riverroad.example',
      bookingVerified: true,
    });
    expect(selfVerify.status).toBe(403);

    // Owner can propose a booking email; it remains unverified until Developer verifies it.
    const proposed = await api.put(`${privatePath}/${bandId}`).set(login(riverOwner)).send({
      version: 1,
      displayName: 'River Road',
      bio: 'Updated duo bio',
      bookingEmail: 'booking@riverroad.example',
    });
    expect(proposed.status).toBe(200);
    expect(proposed.body.version).toBe(2);
    expect(proposed.body.bookingRouting).toEqual({
      status: 'unverified',
      email: 'booking@riverroad.example',
      needsWebJamResolution: true,
    });

    // Platform Developer verifies the booking destination.
    const verified = await api.put(`${privatePath}/${bandId}`).set(login(devUser)).send({
      version: 2,
      displayName: 'River Road',
      bio: 'Updated duo bio',
      bookingEmail: 'booking@riverroad.example',
      bookingVerified: true,
    });
    expect(verified.status).toBe(200);
    expect(verified.body.bookingRouting).toMatchObject({
      status: 'verified',
      email: 'booking@riverroad.example',
      verifiedAt: expect.any(String),
      needsWebJamResolution: false,
    });
    const verifiedAt = verified.body.bookingRouting.verifiedAt;

    // Owner editing bio while keeping the same booking email preserves verification.
    const bioOnly = await api.put(`${privatePath}/${bandId}`).set(login(riverOwner)).send({
      version: 3,
      displayName: 'River Road',
      bio: 'Bio edited without touching booking email',
      bookingEmail: 'booking@riverroad.example',
    });
    expect(bioOnly.status).toBe(200);
    expect(bioOnly.body.bookingRouting).toMatchObject({
      status: 'verified',
      email: 'booking@riverroad.example',
      verifiedAt,
      needsWebJamResolution: false,
    });

    // Changing bookingEmail revokes prior verification and flags Web Jam again.
    const changedEmail = await api.put(`${privatePath}/${bandId}`).set(login(riverOwner)).send({
      version: 4,
      displayName: 'River Road',
      bookingEmail: 'new-inbox@riverroad.example',
    });
    expect(changedEmail.status).toBe(200);
    expect(changedEmail.body.bookingRouting).toEqual({
      status: 'unverified',
      email: 'new-inbox@riverroad.example',
      needsWebJamResolution: true,
    });

    // Clearing bookingEmail returns to unconfigured.
    const cleared = await api.put(`${privatePath}/${bandId}`).set(login(riverOwner)).send({
      version: 5,
      displayName: 'River Road',
      bookingEmail: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bookingRouting).toEqual({
      status: 'unconfigured',
      needsWebJamResolution: true,
    });

    // Pure helper handles ISO strings and invalid dates safely.
    expect(resolveBookingRouting({ email: 'ok@example.invalid', verifiedAt: '2026-12-15T00:00:00.000Z' }))
      .toEqual({ status: 'verified', email: 'ok@example.invalid', verifiedAt: '2026-12-15T00:00:00.000Z', needsWebJamResolution: false });
    expect(resolveBookingRouting({ email: 'ok@example.invalid', verifiedAt: 'not-a-date' }))
      .toEqual({ status: 'unverified', email: 'ok@example.invalid', needsWebJamResolution: true });
  });

  it('enforces server-side cross-tenant access, platform-only fields, domain uniqueness and optimistic concurrency', async () => {
    const river = await provision(riverBand);
    const trio = await provision(trioBand);
    const riverId = String(river._id);
    const trioId = String(trio._id);

    // Only Developer can provision bands.
    for (const actor of [jamAdmin, timAdmin, riverOwner, outsider]) {
      expect((await api.post(privatePath).set(login(actor)).send({
        slug: 'jammusic-sc2rs-test', displayName: 'Unauthorized',
      })).status).toBe(403);
    }

    // Each owner lists only their own band; JaM-admin and outsiders see none of these bands.
    const riverList = await api.get(privatePath).set(login(riverOwner));
    expect(riverList.status).toBe(200);
    expect((riverList.body as { slug: string }[]).map((b) => b.slug)).toEqual(['river-road']);

    const trioList = await api.get(privatePath).set(login(trioOwner));
    expect((trioList.body as { slug: string }[]).map((b) => b.slug)).toEqual(['river-road-trio']);

    expect((await api.get(privatePath).set(login(outsider))).body).toEqual([]);
    expect((await api.get(privatePath).set(login(jamAdmin))).body).toEqual([]);

    // Cross-tenant reads and writes return 404 (even for JaM-admin or another artist's owner).
    for (const actor of [trioOwner, jamAdmin, timAdmin, outsider]) {
      expect((await api.get(`${privatePath}/${riverId}`).set(login(actor))).status).toBe(404);
      expect((await api.get(`${privatePath}/${riverId}/booking-destination`).set(login(actor))).status).toBe(404);
      expect((await api.put(`${privatePath}/${riverId}`).set(login(actor)).send({
        version: 1, displayName: 'Hijacked',
      })).status).toBe(404);
    }

    // Owner cannot mutate platform-controlled fields (domains, ownerUserIds) or immutable slug.
    expect((await api.put(`${privatePath}/${riverId}`).set(login(riverOwner)).send({
      version: 1, displayName: 'River Road', domains: ['hijack.example'],
    })).status).toBe(403);
    expect((await api.put(`${privatePath}/${riverId}`).set(login(riverOwner)).send({
      version: 1, displayName: 'River Road', ownerUserIds: [outsider.toString()],
    })).status).toBe(403);
    expect((await api.put(`${privatePath}/${riverId}`).set(login(riverOwner)).send({
      version: 1, slug: 'river-road-trio', displayName: 'River Road',
    })).status).toBe(400);

    // Duplicate slug or overlapping domain is rejected with 409.
    expect((await api.post(privatePath).set(login(devUser)).send({
      slug: 'river-road', displayName: 'Duplicate Slug',
    })).status).toBe(409);
    expect((await api.post(privatePath).set(login(devUser)).send({
      slug: 'tim-sc2rs-test', displayName: 'Domain Clash', domains: ['riverroad.example'],
    })).status).toBe(409);
    expect((await api.put(`${privatePath}/${trioId}`).set(login(devUser)).send({
      version: 1, displayName: 'River Road Trio', domains: ['riverroad.example'],
    })).status).toBe(409);

    // Concurrent edits to one version accept only one.
    const concurrent = await Promise.all(['First bio', 'Second bio'].map((bio) => api
      .put(`${privatePath}/${riverId}`).set(login(riverOwner)).send({ version: 1, displayName: 'River Road', bio })));
    expect(concurrent.map((res) => res.status).sort()).toEqual([200, 409]);

    // Stale version returns 409; invalid ID returns 404; invalid create/update payloads return 400.
    expect((await api.put(`${privatePath}/${riverId}`).set(login(riverOwner)).send({
      version: 1, displayName: 'Stale',
    })).status).toBe(409);
    expect((await api.get(`${privatePath}/invalid-id`).set(login(devUser))).status).toBe(404);
    for (const bad of [
      { slug: 'Bad Slug', displayName: 'Nope' },
      { slug: 'tim-sc2rs-test', displayName: '   ' },
      { slug: 'tim-sc2rs-test', displayName: 'Bad Domain', domains: ['https://bad.example/path'] },
      { slug: 'tim-sc2rs-test', displayName: 'Bad Email', bookingEmail: 'not-an-email' },
      { slug: 'tim-sc2rs-test', displayName: 'Verified Without Email', bookingVerified: true },
      { slug: 'tim-sc2rs-test', displayName: 'Bad Services', services: { catalog: 'yes' } },
      { slug: 'tim-sc2rs-test', displayName: 'Unexpected', extraField: true },
    ]) {
      expect((await api.post(privatePath).set(login(devUser)).send(bad)).status).toBe(400);
    }
  });

  it('requires a current account and distinguishes auth lookup errors without writing or leaking storage errors', async () => {
    expect((await api.get(privatePath)).status).toBe(401);
    expect((await api.get(privatePath).set(login(new Types.ObjectId()))).status).toBe(401);

    vi.spyOn(User, 'findById').mockImplementation(() => { throw new Error('private-db-secret'); });
    const authErr = await api.post(privatePath).set(login(devUser)).send(riverBand);
    expect(authErr.status).toBe(500);
    expect(authErr.body).toEqual({ message: 'Authentication failed' });
    expect(await Bands.countDocuments({ slug: 'river-road' })).toBe(0);

    vi.restoreAllMocks();
    vi.spyOn(Bands, 'find').mockImplementation(() => { throw new Error('private-notes-secret'); });
    const pubErr = await api.get(publicPath);
    expect(pubErr.status).toBe(500);
    expect(pubErr.body).toEqual({ message: 'Request failed' });
  });
});

describe('Song catalog ownership separated from performance and guest credits', () => {
  it('keeps guest performer credits separate from site catalog ownership on public and private routes', async () => {
    await provision({
      slug: 'jammusic-sc2rs-test',
      displayName: 'Josh & Maria Sherman',
      domains: ['jam-sc2rs-test.example'],
      ownerUserIds: [jamAdmin.toString()],
    });
    await provision({
      slug: 'tim-sc2rs-test',
      displayName: 'Tim Sherman Music',
      domains: ['tim-sc2rs-test.example'],
      ownerUserIds: [],
    });

    // Scoped admin for tim-sc2rs-test can access their band via User.artist slug linkage too.
    const timBands = await api.get(privatePath).set(login(timAdmin));
    expect(timBands.status).toBe(200);
    expect((timBands.body as { slug: string }[]).map((b) => b.slug)).toEqual(['tim-sc2rs-test']);

    // Song 1: Owned by jammusic (legacy default), crediting Tim Sherman as a guest performer.
    const jamGuestSong = await Song.create({
      title: 'SC2RS-TEST What Child Is This (Guest Tim)',
      artist: 'Josh, Maria, & Tim Sherman',
      ownerArtist: 'jammusic',
      category: 'mission',
      writers: [{ name: 'Fictional Arranger', contribution: 'music', share: 100 }],
      recordings: [{
        artist: 'Josh, Maria, & Tim Sherman',
        performers: [{ name: 'Tim Sherman', roles: ['trombone'] }],
      }],
    });

    // Song 2: Legacy ownerless song (absent ownerArtist -> belongs to jammusic).
    await Song.create({
      title: 'SC2RS-TEST Legacy Duo Track',
      artist: 'Josh & Maria Sherman',
      category: 'original',
    });

    // Song 3: Owned by tim-sc2rs-test, crediting Josh & Maria as guest performers.
    const timOwnRes = await api.post('/song').set(login(timAdmin)).send({
      title: 'SC2RS-TEST Tim Original feat. Duo',
      artist: 'Tim Sherman feat. Josh & Maria Sherman',
      ownerArtist: 'jammusic', // scoped admin cannot spoof another tenant's ownership
      category: 'original',
      recordings: [{
        artist: 'Tim Sherman feat. Josh & Maria Sherman',
        performers: [{ name: 'Josh Sherman', roles: ['guitar'] }],
      }],
    });
    expect(timOwnRes.status).toBe(201);
    expect(timOwnRes.body.ownerArtist).toBe('tim-sc2rs-test');
    expect(timOwnRes.body.artist).toBe('Tim Sherman feat. Josh & Maria Sherman');
    const timSongId = String(timOwnRes.body._id);

    // Default GET /song returns jammusic + legacy ownerless songs, excluding tim-sc2rs-test.
    const defaultSongs = await api.get('/song');
    expect(defaultSongs.status).toBe(200);
    const defaultTitles = (defaultSongs.body as { title: string }[])
      .map((s) => s.title).filter((t) => t.startsWith('SC2RS-TEST ')).sort();
    expect(defaultTitles).toEqual([
      'SC2RS-TEST Legacy Duo Track',
      'SC2RS-TEST What Child Is This (Guest Tim)',
    ]);

    // GET /song?ownerArtist=tim-sc2rs-test and GET /sc2rs/public/bands/tim-sc2rs-test/catalog
    // return ONLY Tim's owned song — never jammusic's song where Tim is a guest performer.
    const timSongs = await api.get('/song').query({ ownerArtist: 'tim-sc2rs-test' });
    expect(timSongs.status).toBe(200);
    expect((timSongs.body as { title: string }[]).map((s) => s.title)).toEqual(['SC2RS-TEST Tim Original feat. Duo']);

    const timCatalog = await api.get(`${publicPath}/tim-sc2rs-test/catalog`);
    expect(timCatalog.status).toBe(200);
    expect(timCatalog.body).toHaveLength(1);
    expect(timCatalog.body[0]).toMatchObject({
      title: 'SC2RS-TEST Tim Original feat. Duo',
      artist: 'Tim Sherman feat. Josh & Maria Sherman',
      ownerArtist: 'tim-sc2rs-test',
    });
    expect(timCatalog.body[0]).not.toHaveProperty('recordings');
    expect(timCatalog.body[0]).not.toHaveProperty('writers');

    // Catalog for unknown slug returns 404.
    expect((await api.get(`${publicPath}/missing-band/catalog`)).status).toBe(404);

    // Cross-tenant private song access: Tim cannot read, edit, or delete jammusic's song
    // even though Tim is credited in `artist` and `recordings[].performers`.
    const jamSongId = String(jamGuestSong._id);
    expect((await api.get(`/song/${jamSongId}`).set(login(timAdmin))).status).toBe(403);
    expect((await api.put(`/song/${jamSongId}`).set(login(timAdmin)).send({ title: 'Hijacked' })).status).toBe(403);
    expect((await api.delete(`/song/${jamSongId}`).set(login(timAdmin))).status).toBe(403);

    // Tim CAN read and update performance credits on his own song, but cannot transfer ownerArtist.
    const timRead = await api.get(`/song/${timSongId}`).set(login(timAdmin));
    expect(timRead.status).toBe(200);
    expect(timRead.body.ownerArtist).toBe('tim-sc2rs-test');

    const timEditCredit = await api.put(`/song/${timSongId}`).set(login(timAdmin)).send({
      artist: 'Tim Sherman & Friends',
    });
    expect(timEditCredit.status).toBe(200);
    expect(timEditCredit.body.artist).toBe('Tim Sherman & Friends');
    expect(timEditCredit.body.ownerArtist).toBe('tim-sc2rs-test');

    const timTransfer = await api.put(`/song/${timSongId}`).set(login(timAdmin)).send({
      ownerArtist: 'jammusic',
    });
    expect(timTransfer.status).toBe(403);

    // Tim CAN delete his own song; jammusic's guest-credited song remains intact.
    expect((await api.delete(`/song/${timSongId}`).set(login(timAdmin))).status).toBe(200);
    expect(await Song.findById(jamSongId)).not.toBeNull();
  });
});
