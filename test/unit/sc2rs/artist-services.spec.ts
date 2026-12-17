import fs from 'node:fs';
import { Types } from 'mongoose';
import app from '#src/index.js';
import auth, { type AuthRequest } from '#src/auth/authUtils.js';
import User from '#src/model/user/user-schema.js';
import Song from '#src/model/song/song-schema.js';
import songController from '#src/model/song/song-controller.js';
import type ArtistController from '#src/lib/artist-controller.js';
import Gig from '#src/model/gig/gig-schema.js';
import Book from '#src/model/book/book-schema.js';
import Bands from '#src/model/sc2rs/band-schema.js';
import { resolveBookingRouting } from '#src/model/sc2rs/band-input.js';
import { resolveOpenApiPath } from '#src/model/openapi/openapi-controller.js';
import request from '../../helpers/api.js';

const devUser = new Types.ObjectId();
const jamAdmin = new Types.ObjectId();
const timAdmin = new Types.ObjectId();
const riverOwner = new Types.ObjectId();
const trioOwner = new Types.ObjectId();
const removedOwner = new Types.ObjectId();
const multiOwner = new Types.ObjectId();
const capOnlyEditor = new Types.ObjectId();
const legacyDuoEditor = new Types.ObjectId();
const clcAdmin = new Types.ObjectId();
const gigAnnouncer = new Types.ObjectId();
const outsider = new Types.ObjectId();
const testUserIds = [
  devUser, jamAdmin, timAdmin, riverOwner, trioOwner, removedOwner,
  multiOwner, capOnlyEditor, legacyDuoEditor, clcAdmin, gigAnnouncer, outsider,
];
const testSlugs = ['jammusic', 'jammusic-sc2rs-test', 'tim-sc2rs-test', 'river-road', 'river-road-trio'];
const testUrl = (name: string) => `https://example.invalid/sc2rs-test/${name}-${new Types.ObjectId().toString()}`;

interface JsonSchemaNode {
  $ref?: string;
  type?: string | string[];
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maxItems?: number;
  additionalProperties?: boolean;
  unevaluatedProperties?: boolean;
  allOf?: JsonSchemaNode[];
}

// Strict Draft 2020-12 validator helper supporting $ref, allOf, additionalProperties
// (checked per subschema, NOT seeing sibling properties), and unevaluatedProperties
// (seeing evaluated properties from $ref and allOf).
function validateAgainstOpenApiSchema(
  value: unknown,
  schemaName: string,
  schemas: Record<string, JsonSchemaNode>,
): string[] {
  const resolveRef = (ref: string): JsonSchemaNode => {
    const key = ref.split('/').pop()!;
    // eslint-disable-next-line security/detect-object-injection
    const target = schemas[key];
    if (!target) throw new Error(`Missing schema ${ref}`);
    return target;
  };

  const evaluate = (val: unknown, node: JsonSchemaNode, loc: string): { errors: string[]; evaluated: Set<string> } => {
    const errors: string[] = [];
    const evaluated = new Set<string>();
    const subSchemas: JsonSchemaNode[] = [];
    if (node.$ref) subSchemas.push(resolveRef(node.$ref));
    if (node.allOf) subSchemas.push(...node.allOf);

    for (const sub of subSchemas) {
      const subRes = evaluate(val, sub, loc);
      errors.push(...subRes.errors);
      for (const k of subRes.evaluated) evaluated.add(k);
    }

    if (node.type) {
      const allowed = Array.isArray(node.type) ? node.type : [node.type];
      const okType = allowed.some((t) => {
        if (t === 'null') return val === null;
        if (t === 'array') return Array.isArray(val);
        if (t === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
        if (t === 'integer') return typeof val === 'number' && Number.isInteger(val);
        return typeof val === t;
      });
      if (!okType) errors.push(`${loc}: expected type ${allowed.join('|')}`);
    }
    if (node.enum && !node.enum.includes(val)) errors.push(`${loc}: value not in enum`);
    if (typeof val === 'string') {
      if (node.minLength !== undefined && val.length < node.minLength) errors.push(`${loc}: shorter than ${node.minLength}`);
      if (node.maxLength !== undefined && val.length > node.maxLength) errors.push(`${loc}: longer than ${node.maxLength}`);
      // eslint-disable-next-line security/detect-non-literal-regexp
      if (node.pattern && !new RegExp(node.pattern).test(val)) errors.push(`${loc}: failed pattern ${node.pattern}`);
    }
    if (typeof val === 'number' && node.minimum !== undefined && val < node.minimum) {
      errors.push(`${loc}: less than ${node.minimum}`);
    }
    if (Array.isArray(val)) {
      if (node.maxItems !== undefined && val.length > node.maxItems) errors.push(`${loc}: exceeds maxItems ${node.maxItems}`);
      if (node.items) {
        val.forEach((item, idx) => {
          errors.push(...evaluate(item, node.items!, `${loc}[${idx}]`).errors);
        });
      }
    }
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const obj = val as Record<string, unknown>;
      for (const reqKey of node.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) errors.push(`${loc}: missing required "${reqKey}"`);
      }
      const ownProps = node.properties ?? {};
      for (const [propKey, propSchema] of Object.entries(ownProps)) {
        if (Object.prototype.hasOwnProperty.call(obj, propKey)) {
          evaluated.add(propKey);
          // eslint-disable-next-line security/detect-object-injection
          errors.push(...evaluate(obj[propKey], propSchema, `${loc}.${propKey}`).errors);
        }
      }
      if (node.additionalProperties === false) {
        for (const key of Object.keys(obj)) {
          if (!Object.prototype.hasOwnProperty.call(ownProps, key)) {
            errors.push(`${loc}: disallowed additionalProperty "${key}"`);
          }
        }
      }
      if (node.unevaluatedProperties === false) {
        for (const key of Object.keys(obj)) {
          if (!evaluated.has(key)) {
            errors.push(`${loc}: disallowed unevaluatedProperty "${key}"`);
          }
        }
      }
    }
    return { errors, evaluated };
  };

  // eslint-disable-next-line security/detect-object-injection
  return evaluate(value, schemas[schemaName], schemaName).errors;
}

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

const bandOwnerRole = 'User';

beforeAll(async () => {
  await User.insertMany([
    { _id: devUser, name: 'Platform Dev', email: `sc2rs-dev-${devUser}@example.invalid`, userType: 'Developer' },
    { _id: jamAdmin, name: 'Duo Admin', email: `sc2rs-jam-${jamAdmin}@example.invalid`, userType: 'JaM-admin' },
    {
      _id: timAdmin, name: 'Tim Admin', email: `sc2rs-tim-${timAdmin}@example.invalid`,
      userType: 'tim-sc2rs-test-admin', artist: 'tim-sc2rs-test',
    },
    { _id: riverOwner, name: 'River Owner', email: `sc2rs-river-${riverOwner}@example.invalid`, userType: bandOwnerRole },
    { _id: trioOwner, name: 'Trio Owner', email: `sc2rs-trio-${trioOwner}@example.invalid`, userType: bandOwnerRole },
    { _id: removedOwner, name: 'Removed Owner', email: `sc2rs-removed-${removedOwner}@example.invalid`, userType: bandOwnerRole },
    { _id: multiOwner, name: 'Multi Band Owner', email: `sc2rs-multi-${multiOwner}@example.invalid`, userType: bandOwnerRole },
    {
      _id: capOnlyEditor, name: 'Capability Only Editor', email: `sc2rs-cap-${capOnlyEditor}@example.invalid`,
      privileges: ['gig:create', 'gig:edit', 'gig:delete'],
    },
    {
      _id: legacyDuoEditor, name: 'Legacy Duo Editor', email: `sc2rs-legacy-${legacyDuoEditor}@example.invalid`,
      artist: 'jammusic', privileges: ['gig:create', 'gig:edit', 'gig:delete'],
    },
    {
      _id: clcAdmin, name: 'Church Admin', email: `sc2rs-clc-${clcAdmin}@example.invalid`,
      userType: 'clc-admin',
    },
    {
      _id: gigAnnouncer, name: 'Gig Only Announcer', email: `sc2rs-announcer-${gigAnnouncer}@example.invalid`,
      artist: 'jammusic', privileges: ['gig:announce'],
    },
    { _id: outsider, name: 'Outsider', email: `sc2rs-out-${outsider}@example.invalid`, userType: 'User' },
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Bands.deleteMany({ slug: { $in: testSlugs } });
  await Song.deleteMany({ title: { $regex: /^SC2RS-TEST / } });
  await Gig.deleteMany({ venue: { $regex: /^SC2RS-TEST / } });
  await Book.deleteMany({ title: { $regex: /^SC2RS-TEST / } });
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
      url: testUrl('jam-guest'),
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
      url: testUrl('jam-legacy'),
    });

    // Song 3: Owned by tim-sc2rs-test, crediting Josh & Maria as guest performers.
    const timOwnRes = await api.post('/song').set(login(timAdmin)).send({
      title: 'SC2RS-TEST Tim Original feat. Duo',
      artist: 'Tim Sherman feat. Josh & Maria Sherman',
      ownerArtist: 'jammusic', // scoped admin cannot spoof another tenant's ownership
      category: 'original',
      url: testUrl('tim-own'),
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

  it.each([
    ['the environment role lists', undefined],
    ['the ordinary owner role admitted on songs and books', {
      song: ['Developer', 'JaM-admin', bandOwnerRole],
      book: ['Developer', 'JaM-admin', bandOwnerRole],
    }],
  ])('enforces ownership for slugless band owners and removed owners across songs and books with %s', async (_roles, authRoles) => {
    if (authRoles) vi.stubEnv('AUTH_ROLES', JSON.stringify(authRoles));
    const river = await provision({ ...riverBand, ownerUserIds: [riverOwner.toString(), removedOwner.toString()] });
    await provision(trioBand);

    // Neither riverOwner, trioOwner, nor removedOwner has User.artist set, yet all pass /song route auth.
    const riverSongRes = await api.post('/song').set(login(riverOwner)).send({
      title: 'SC2RS-TEST River Owner Song',
      artist: 'River Road',
      category: 'original',
      url: testUrl('river-owner'),
      writers: [{ name: 'River Writer', contribution: 'both', share: 100 }],
    });
    expect(riverSongRes.status).toBe(201);
    expect(riverSongRes.body.ownerArtist).toBe('river-road');
    const riverSongId = String(riverSongRes.body._id);

    const trioSongRes = await api.post('/song').set(login(trioOwner)).send({
      title: 'SC2RS-TEST Trio Owner Song',
      artist: 'River Road Trio',
      category: 'original',
      url: testUrl('trio-owner'),
      writers: [{ name: 'Trio Writer', contribution: 'both', share: 100 }],
    });
    expect(trioSongRes.status).toBe(201);
    expect(trioSongRes.body.ownerArtist).toBe('river-road-trio');
    const trioSongId = String(trioSongRes.body._id);

    const jamSong = await Song.create({
      title: 'SC2RS-TEST Duo Private Song',
      artist: 'Josh & Maria Sherman',
      ownerArtist: 'jammusic',
      category: 'original',
      url: testUrl('duo-private'),
      writers: [{ name: 'Duo Writer', share: 100 }],
    });
    const riverBook = await Book.create({ title: 'SC2RS-TEST River Bio', type: 'bio', artist: 'river-road', comments: 'River bio' });
    const jamBook = await Book.create({ title: 'SC2RS-TEST Duo Bio', type: 'bio', artist: 'jammusic', comments: 'Duo bio' });

    // Passing the route's role list is not ownership: neither a band owner nor a user with
    // no band can read, add to, edit or delete the duo's private songs and books.
    const expectNoDuoAccess = async (caller: Types.ObjectId) => {
      for (const path of [`/song/${jamSong._id}`, `/book/${jamBook._id}`]) {
        expect((await api.get(path).set(login(caller))).status).toBe(403);
        expect((await api.put(path).set(login(caller)).send({ title: 'SC2RS-TEST Hijack' })).status).toBe(403);
        expect((await api.delete(path).set(login(caller))).status).toBe(403);
      }
      expect((await api.put('/book/one').query({ type: 'bio', artist: 'jammusic' }).set(login(caller))
        .send({ comments: 'Hijack' })).status).toBe(403);
    };
    await expectNoDuoAccess(riverOwner);
    await expectNoDuoAccess(removedOwner);
    await expectNoDuoAccess(outsider);
    expect((await api.get(`/book/${riverBook._id}`).set(login(riverOwner))).status).toBe(200);
    expect((await api.get(`/book/${riverBook._id}`).set(login(trioOwner))).status).toBe(403);

    // riverOwner can read/edit river-road song, but is refused (403) on trio and jammusic songs!
    expect((await api.get(`/song/${riverSongId}`).set(login(riverOwner))).status).toBe(200);
    expect((await api.get(`/song/${trioSongId}`).set(login(riverOwner))).status).toBe(403);
    expect((await api.get(`/song/${jamSong._id}`).set(login(riverOwner))).status).toBe(403);
    expect((await api.put(`/song/${trioSongId}`).set(login(riverOwner)).send({ title: 'Hijack' })).status).toBe(403);
    expect((await api.delete(`/song/${trioSongId}`).set(login(riverOwner))).status).toBe(403);

    // trioOwner is refused (403) on river-road and jammusic songs!
    expect((await api.get(`/song/${riverSongId}`).set(login(trioOwner))).status).toBe(403);
    expect((await api.put(`/song/${riverSongId}`).set(login(trioOwner)).send({ title: 'Hijack' })).status).toBe(403);

    // removedOwner initially has access via ownerUserIds, then loses ALL access immediately upon removal!
    expect((await api.get(`/song/${riverSongId}`).set(login(removedOwner))).status).toBe(200);
    const revokeRes = await api.put(`${privatePath}/${String(river._id)}`).set(login(devUser)).send({
      version: 1,
      displayName: 'River Road',
      ownerUserIds: [riverOwner.toString()],
    });
    expect(revokeRes.status).toBe(200);

    expect((await api.get(`/song/${riverSongId}`).set(login(removedOwner))).status).toBe(403);
    expect((await api.get(`/song/${jamSong._id}`).set(login(removedOwner))).status).toBe(403);
    expect((await api.post('/song').set(login(removedOwner)).send({
      title: 'SC2RS-TEST After Removal', artist: 'Nobody', category: 'original',
    })).status).toBe(403);
    expect((await api.put(`/song/${riverSongId}`).set(login(removedOwner)).send({ title: 'Stale' })).status).toBe(403);
    expect((await api.delete(`/song/${riverSongId}`).set(login(removedOwner))).status).toBe(403);
    expect((await api.get(`/book/${riverBook._id}`).set(login(removedOwner))).status).toBe(403);
    expect((await api.post('/book').set(login(removedOwner)).send({ title: 'SC2RS-TEST After Removal', type: 'bio' })).status).toBe(403);
    await expectNoDuoAccess(removedOwner);
    expect((await Song.findById(jamSong._id).lean())?.title).toBe('SC2RS-TEST Duo Private Song');
    expect((await Book.findById(jamBook._id).lean())?.comments).toBe('Duo bio');
  });

  it('limits the checked-out book lookup to artists the current account may manage', async () => {
    vi.stubEnv('AUTH_ROLES', JSON.stringify({ book: ['Developer', 'JaM-admin', 'clc-admin'] }));
    const deletedOwner = new Types.ObjectId();
    await User.create({
      _id: deletedOwner, name: 'Deleted Borrower Lookup', email: `sc2rs-lookup-${deletedOwner}@example.invalid`, userType: bandOwnerRole,
    });
    try {
      await provision({ ...riverBand, ownerUserIds: [riverOwner.toString(), deletedOwner.toString()] });
      const borrower = new Types.ObjectId().toString();
      await Book.create([
        { title: 'SC2RS-TEST River Loan', type: 'paperback', artist: 'river-road', checkedOutBy: borrower },
        { title: 'SC2RS-TEST Trio Loan', type: 'paperback', artist: 'river-road-trio', checkedOutBy: borrower },
        { title: 'SC2RS-TEST Duo Loan', type: 'paperback', artist: 'jammusic', checkedOutBy: borrower },
        { title: 'SC2RS-TEST Legacy Library Loan', type: 'paperback', checkedOutBy: borrower },
        { title: 'SC2RS-TEST Other Borrower', type: 'paperback', artist: 'river-road', checkedOutBy: 'someone-else' },
      ]);
      const lookup = (caller: Types.ObjectId) => api.get(`/book/findcheckedout/${borrower}`).set(login(caller));
      const titles = async (caller: Types.ObjectId) => {
        const res = await lookup(caller);
        expect(res.status).toBe(200);
        return (res.body as { title: string }[]).map((book) => book.title).sort();
      };

      expect(await titles(riverOwner)).toEqual(['SC2RS-TEST River Loan']);
      expect(await titles(deletedOwner)).toEqual(['SC2RS-TEST River Loan']);
      expect(await titles(clcAdmin)).toEqual(['SC2RS-TEST Duo Loan', 'SC2RS-TEST Legacy Library Loan']);
      expect(await titles(devUser)).toEqual([
        'SC2RS-TEST Duo Loan', 'SC2RS-TEST Legacy Library Loan', 'SC2RS-TEST River Loan', 'SC2RS-TEST Trio Loan',
      ]);
      expect((await lookup(outsider)).status).toBe(403);

      // A deleted account is refused even though the band still lists it as an owner.
      await User.deleteOne({ _id: deletedOwner });
      expect((await lookup(deletedOwner)).status).toBe(401);

      // Library access ends with the role list.
      vi.stubEnv('AUTH_ROLES', JSON.stringify({ book: ['Developer', 'JaM-admin'] }));
      expect((await lookup(clcAdmin)).status).toBe(403);

      // A failed band or book query returns no books and none of the storage error.
      const failures: [typeof Bands | typeof Book, Types.ObjectId][] = [[Bands, outsider], [Bands, riverOwner], [Book, riverOwner], [Book, devUser]];
      for (const [model, caller] of failures) {
        const find = vi.spyOn(model as typeof Book, 'find').mockImplementationOnce(() => { throw new Error('private-db-secret'); });
        const failed = await lookup(caller);
        expect(find).toHaveBeenCalled();
        expect(failed.status).toBe(500);
        expect(failed.body).toEqual({ message: 'Request failed' });
        find.mockRestore();
      }
    } finally {
      await User.deleteOne({ _id: deletedOwner });
    }
  });

  it.each([
    ['get', '/song/:id', outsider],
    ['post', '/song', outsider],
    ['put', '/song/:id', outsider],
    ['delete', '/song/:id', outsider],
    ['get', '/book/:id', outsider],
    ['post', '/book', outsider],
    ['put', '/book/:id', outsider],
    ['put', '/book/one', outsider],
    ['delete', '/book/:id', outsider],
    ['get', '/gig/:id', outsider],
    ['post', '/gig', capOnlyEditor],
    ['put', '/gig/:id', capOnlyEditor],
    ['delete', '/gig/:id', capOnlyEditor],
    ['post', '/gig/:id/announce', gigAnnouncer],
  ] as const)('keeps the storage error out of %s %s when the ownership lookup fails', async (method, path, caller) => {
    vi.stubEnv('AUTH_ROLES', JSON.stringify({ song: ['Developer', 'User'], book: ['Developer', 'User'] }));
    const find = vi.spyOn(Bands, 'find').mockImplementation(() => { throw new Error('private-db-secret'); });
    const send = api[method](path.replace(':id', () => new Types.ObjectId().toString())).set(login(caller));
    const res = await (method === 'get' || method === 'delete' ? send : send.send({ caption: 'SC2RS-TEST Lookup' }));
    expect(find).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'Request failed' });
  });

  it('returns legacy songs with a null or missing owner as jammusic, matching the OpenAPI song schemas', async () => {
    vi.stubEnv('AUTH_ROLES', JSON.stringify({ song: ['Developer', 'JaM-admin'] }));
    const { components: { schemas } } = JSON.parse(fs.readFileSync(resolveOpenApiPath(), 'utf8')) as {
      components: { schemas: Record<string, JsonSchemaNode> };
    };
    await provision({ slug: 'jammusic', displayName: 'Josh & Maria Sherman' });
    const legacy = { artist: 'Josh & Maria Sherman', category: 'original' };
    const nullOwner = await Song.create({ ...legacy, title: 'SC2RS-TEST Null Owner', ownerArtist: null, url: testUrl('null-owner') });
    const noOwner = await Song.create({ ...legacy, title: 'SC2RS-TEST No Owner', url: testUrl('no-owner') });
    expect((await Song.findById(nullOwner._id).lean())?.ownerArtist).toBeNull();
    expect(validateAgainstOpenApiSchema({ ownerArtist: null }, 'SongPublic', schemas)).not.toEqual([]);
    expect(validateAgainstOpenApiSchema({ ownerArtist: null }, 'Song', schemas)).not.toEqual([]);

    for (const { _id, title } of [nullOwner, noOwner]) {
      for (const path of ['/song', `${publicPath}/jammusic/catalog`]) {
        const list = await api.get(path);
        expect(list.status).toBe(200);
        const song = (list.body as { title: string }[]).find((entry) => entry.title === title);
        expect(song).toMatchObject({ title, ownerArtist: 'jammusic' });
        expect(validateAgainstOpenApiSchema(song, 'SongPublic', schemas)).toEqual([]);
      }
      // jamAdmin reads through the owner-scoped query, devUser through the unrestricted one.
      for (const caller of [jamAdmin, devUser]) {
        const read = await api.get(`/song/${_id}`).set(login(caller));
        const edit = await api.put(`/song/${_id}`).set(login(caller)).send({ album: 'Legacy Album' });
        for (const res of [read, edit]) {
          expect(res.status).toBe(200);
          expect(res.body.ownerArtist).toBe('jammusic');
          expect(validateAgainstOpenApiSchema(res.body, 'Song', schemas)).toEqual([]);
        }
      }
    }
  });

  it('rejects bulk arrays and MongoDB operator updates, enforces atomic transfer checks and song validators, and normalizes canonical owner slugs', async () => {
    await provision(riverBand);
    await provision(trioBand);

    // 1. Canonical owner normalization on create/edit + lookup via BOTH public endpoints
    const mixedCreate = await api.post('/song').set(login(devUser)).send({
      title: 'SC2RS-TEST Mixed Case Owner',
      artist: 'River Road',
      ownerArtist: 'River-Road',
      category: 'original',
      url: testUrl('mixed-case'),
    });
    expect(mixedCreate.status).toBe(201);
    expect(mixedCreate.body.ownerArtist).toBe('river-road');
    const songId = String(mixedCreate.body._id);

    const bySongEndpoint = await api.get('/song').query({ ownerArtist: 'River-Road' });
    expect((bySongEndpoint.body as { title: string }[]).map((s) => s.title)).toContain('SC2RS-TEST Mixed Case Owner');
    const byBandCatalog = await api.get(`${publicPath}/river-road/catalog`);
    expect((byBandCatalog.body as { title: string }[]).map((s) => s.title)).toContain('SC2RS-TEST Mixed Case Owner');

    // Invalid ownerArtist slug rejected with 400 on create and edit
    expect((await api.post('/song').set(login(devUser)).send({
      title: 'SC2RS-TEST Bad Slug', artist: 'River Road', ownerArtist: 'River Road!', category: 'original',
    })).status).toBe(400);
    expect((await api.put(`/song/${songId}`).set(login(devUser)).send({ ownerArtist: 'Bad Slug!' })).status).toBe(400);

    // 2. Bulk array creates and operator-based updates rejected with 400 leaving both catalogs unchanged
    const bulkSongRes = await api.post('/song').set(login(riverOwner)).send([
      { title: 'SC2RS-TEST Bulk 1', artist: 'River Road', ownerArtist: 'river-road-trio', category: 'original' },
      { title: 'SC2RS-TEST Bulk 2', artist: 'River Road', ownerArtist: 'jammusic', category: 'original' },
    ]);
    expect(bulkSongRes.status).toBe(400);
    expect(await Song.countDocuments({ title: { $regex: /^SC2RS-TEST Bulk/ } })).toBe(0);

    const badUpdates: unknown[] = [
      { $set: { ownerArtist: 'river-road-trio' } },
      { $unset: { ownerArtist: '' } },
      { $rename: { ownerArtist: 'other' } },
      [{ $set: { ownerArtist: 'river-road-trio' } }],
      { 'ownerArtist.nested': 'river-road-trio' },
    ];
    for (const badPayload of badUpdates) {
      const res = await api.put(`/song/${songId}`).set(login(riverOwner)).send(badPayload as Record<string, unknown>);
      expect(res.status).toBe(400);
    }
    expect((await Song.findById(songId).lean())?.ownerArtist).toBe('river-road');

    // Also verify operator rejection on PUT /book/one
    await Book.create({ title: 'SC2RS-TEST River Bio', type: 'bio', artist: 'river-road', comments: 'original' });
    const badBookOne = await api.put('/book/one').query({ type: 'bio' }).set(login(devUser))
      .send({ $set: { artist: 'river-road-trio', comments: 'hijacked' } });
    expect(badBookOne.status).toBe(400);

    // 3. Song validators still run on atomic PUT /song/:id
    const invalidWriterRes = await api.put(`/song/${songId}`).set(login(riverOwner)).send({
      writers: [{ name: 'Bad Share', share: 150 }],
    });
    expect(invalidWriterRes.status).toBe(500);
    expect((await Song.findById(songId).lean())?.writers).toEqual([]);

    // 4. Concurrent ownership transfer between auth lookup and atomic mutation fails with 403 and does not modify transferred record
    const origFindOneAndUpdate = Song.findOneAndUpdate.bind(Song);
    let transferred = false;
    const spyUpdate = vi.spyOn(Song, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
      const filterDoc = filter as unknown as Record<string, unknown> | undefined;
      if (!transferred && String(filterDoc?._id) === songId) {
        transferred = true;
        return {
          lean: () => ({
            exec: async () => {
              spyUpdate.mockRestore();
              await Song.collection.updateOne(
                { _id: new Types.ObjectId(songId) },
                { $set: { ownerArtist: 'river-road-trio' } },
              );
              return origFindOneAndUpdate(filter, update, options).lean().exec();
            },
          }),
        } as unknown as ReturnType<typeof Song.findOneAndUpdate>;
      }
      return origFindOneAndUpdate(filter, update, options);
    });
    const racedEdit = await api.put(`/song/${songId}`).set(login(riverOwner)).send({ title: 'SC2RS-TEST Raced Edit' });
    expect(racedEdit.status).toBe(403);
    const afterRace = await Song.findById(songId).lean();
    expect(afterRace?.ownerArtist).toBe('river-road-trio');
    expect(afterRace?.title).toBe('SC2RS-TEST Mixed Case Owner');

    // 5. Failed ownership lookup fails closed with 500 (never falls back to jammusic!)
    vi.spyOn(Bands, 'find').mockImplementationOnce(() => { throw new Error('bands lookup unavailable'); });
    const failedLookup = await api.put(`/song/${songId}`).set(login(riverOwner)).send({ title: 'SC2RS-TEST Should Fail' });
    expect(failedLookup.status).toBe(500);
    expect(failedLookup.body).toEqual({ message: 'Request failed' });
  });

  it('denies deleted users immediately even when retained in Bands.ownerUserIds', async () => {
    const deletedUserId = new Types.ObjectId();
    await User.create({
      _id: deletedUserId,
      name: 'Soon Deleted Owner',
      email: `sc2rs-deleted-${deletedUserId}@example.invalid`,
      userType: bandOwnerRole,
    });
    try {
      await provision({ ...riverBand, ownerUserIds: [deletedUserId.toString()] });
      const createdSong = await api.post('/song').set(login(deletedUserId)).send({
        title: 'SC2RS-TEST Before Deletion',
        artist: 'River Road',
        category: 'original',
        url: testUrl('before-del'),
      });
      expect(createdSong.status).toBe(201);
      const songId = String(createdSong.body._id);
      const riverGig = await Gig.create({ venue: 'SC2RS-TEST Deleted Owner Gig', artist: 'river-road' });

      // Delete the User while intentionally retaining deletedUserId in Bands.ownerUserIds.
      await User.deleteOne({ _id: deletedUserId });

      // ArtistController.resolveArtistAccess itself refuses deleted accounts (userType === 'none').
      const access = await (songController as unknown as ArtistController).resolveArtistAccess({
        user: deletedUserId.toString(),
        userType: 'none',
      } as AuthRequest);
      expect(access).toEqual({ unrestricted: false, artists: new Set<string>() });

      // Private song reads and writes, plus /gig/:id (which has no AUTH_ROLES list), all fail with 401.
      expect((await api.get(`/song/${songId}`).set(login(deletedUserId))).status).toBe(401);
      expect((await api.post('/song').set(login(deletedUserId)).send({
        title: 'SC2RS-TEST After Deletion',
        artist: 'River Road',
        category: 'original',
        url: testUrl('after-del'),
      })).status).toBe(401);
      expect((await api.put(`/song/${songId}`).set(login(deletedUserId)).send({ title: 'SC2RS-TEST Mutated' })).status).toBe(401);
      expect((await api.delete(`/song/${songId}`).set(login(deletedUserId))).status).toBe(401);
      expect((await api.get(`/gig/${String(riverGig._id)}`).set(login(deletedUserId))).status).toBe(401);
      expect((await Song.findById(songId).lean())?.title).toBe('SC2RS-TEST Before Deletion');
    } finally {
      await User.deleteOne({ _id: deletedUserId });
    }
  });

  it('revokes capability-only editors when their last band is removed without granting jammusic, while preserving designated legacy editors', async () => {
    const river = await provision({ ...riverBand, ownerUserIds: [capOnlyEditor.toString()] });
    const riverGig = await Gig.create({ venue: 'SC2RS-TEST River Gig', artist: 'river-road' });
    const jamGig = await Gig.create({ venue: 'SC2RS-TEST Duo Gig', artist: 'jammusic' });

    // While assigned to river-road, capOnlyEditor edits river-road gigs but not jammusic gigs.
    expect((await api.put(`/gig/${String(riverGig._id)}`).set(login(capOnlyEditor))
      .send({ venue: 'SC2RS-TEST River Gig Edited' })).status).toBe(200);
    expect((await api.put(`/gig/${String(jamGig._id)}`).set(login(capOnlyEditor))
      .send({ venue: 'SC2RS-TEST Duo Hijack' })).status).toBe(403);

    // Removing capOnlyEditor from their last band revokes ALL gig access — never grants jammusic!
    const revokeCap = await api.put(`${privatePath}/${String(river._id)}`).set(login(devUser)).send({
      version: 1,
      displayName: 'River Road',
      ownerUserIds: [],
    });
    expect(revokeCap.status).toBe(200);

    expect((await api.put(`/gig/${String(riverGig._id)}`).set(login(capOnlyEditor))
      .send({ venue: 'SC2RS-TEST River Stale' })).status).toBe(403);
    expect((await api.put(`/gig/${String(jamGig._id)}`).set(login(capOnlyEditor))
      .send({ venue: 'SC2RS-TEST Duo Escalation' })).status).toBe(403);
    expect((await api.post('/gig').set(login(capOnlyEditor))
      .send({ venue: 'SC2RS-TEST Duo Created After Revoke' })).status).toBe(403);
    expect((await api.delete(`/gig/${String(jamGig._id)}`).set(login(capOnlyEditor))).status).toBe(403);
    expect((await Gig.findById(String(jamGig._id)).lean())?.venue).toBe('SC2RS-TEST Duo Gig');

    // A designated legacy editor (explicit artist: 'jammusic') keeps jammusic access independent of band count.
    expect((await api.put(`/gig/${String(jamGig._id)}`).set(login(legacyDuoEditor))
      .send({ venue: 'SC2RS-TEST Duo Edited 0 Bands' })).status).toBe(200);
    await api.put(`${privatePath}/${String(river._id)}`).set(login(devUser)).send({
      version: 2,
      displayName: 'River Road',
      ownerUserIds: [legacyDuoEditor.toString()],
    });
    expect((await api.put(`/gig/${String(jamGig._id)}`).set(login(legacyDuoEditor))
      .send({ venue: 'SC2RS-TEST Duo Edited With Band' })).status).toBe(200);
    await api.put(`${privatePath}/${String(river._id)}`).set(login(devUser)).send({
      version: 3,
      displayName: 'River Road',
      ownerUserIds: [],
    });
    expect((await api.put(`/gig/${String(jamGig._id)}`).set(login(legacyDuoEditor))
      .send({ venue: 'SC2RS-TEST Duo Edited After Band Removed' })).status).toBe(200);
  });

  it('requires unambiguous artist selection on PUT /book/one for a multi-band owner and rejects conflicting selectors', async () => {
    await provision({ ...riverBand, ownerUserIds: [multiOwner.toString()] });
    await provision({ ...trioBand, ownerUserIds: [multiOwner.toString()] });

    const riverBio = await Book.create({
      title: 'SC2RS-TEST River Bio', type: 'bio', artist: 'river-road', comments: 'Initial river bio',
    });
    const trioBio = await Book.create({
      title: 'SC2RS-TEST Trio Bio', type: 'bio', artist: 'river-road-trio', comments: 'Initial trio bio',
    });

    // Omitting artist on both query and body is rejected with 400; neither bio changes.
    const missingArtist = await api.put('/book/one').query({ type: 'bio' }).set(login(multiOwner))
      .send({ comments: 'Ambiguous update' });
    expect(missingArtist.status).toBe(400);

    // Conflicting query and body artist selectors are rejected with 400; neither bio changes.
    const conflicting = await api.put('/book/one').query({ type: 'bio', artist: 'river-road' }).set(login(multiOwner))
      .send({ artist: 'river-road-trio', comments: 'Conflicting update' });
    expect(conflicting.status).toBe(400);

    // Unauthorized artist returns 403.
    const unauthorized = await api.put('/book/one').query({ type: 'bio', artist: 'jammusic' }).set(login(multiOwner))
      .send({ comments: 'Unauthorized duo bio edit' });
    expect(unauthorized.status).toBe(403);

    expect((await Book.findById(String(riverBio._id)).lean())?.comments).toBe('Initial river bio');
    expect((await Book.findById(String(trioBio._id)).lean())?.comments).toBe('Initial trio bio');

    // Selecting river-road-trio in the body matches and updates ONLY river-road-trio's bio.
    const byBody = await api.put('/book/one').query({ type: 'bio' }).set(login(multiOwner))
      .send({ artist: 'river-road-trio', comments: 'Updated trio bio' });
    expect(byBody.status).toBe(200);
    expect(byBody.body.artist).toBe('river-road-trio');
    expect((await Book.findById(String(trioBio._id)).lean())?.comments).toBe('Updated trio bio');
    expect((await Book.findById(String(riverBio._id)).lean())?.comments).toBe('Initial river bio');

    // Selecting river-road in the query matches and updates ONLY river-road's bio.
    const byQuery = await api.put('/book/one').query({ type: 'bio', artist: 'river-road' }).set(login(multiOwner))
      .send({ comments: 'Updated river bio' });
    expect(byQuery.status).toBe(200);
    expect(byQuery.body.artist).toBe('river-road');
    expect((await Book.findById(String(riverBio._id)).lean())?.comments).toBe('Updated river bio');
    expect((await Book.findById(String(trioBio._id)).lean())?.comments).toBe('Updated trio bio');
  });

  it('validates actual HTTP responses against OpenAPI Draft 2020-12 response schemas', async () => {
    const spec = JSON.parse(fs.readFileSync(resolveOpenApiPath(), 'utf8')) as {
      components: { schemas: Record<string, JsonSchemaNode> };
    };
    const { schemas } = spec.components;

    const created = await provision(trioBand);
    const bandId = String(created._id);

    const publicRes = await api.get(`${publicPath}/river-road-trio`);
    expect(publicRes.status).toBe(200);
    expect(validateAgainstOpenApiSchema(publicRes.body, 'Sc2rsBandPublic', schemas)).toEqual([]);
    // Strict public projection rejects private or unknown properties
    expect(validateAgainstOpenApiSchema({ ...publicRes.body, privateNotes: 'leak' }, 'Sc2rsBandPublic', schemas).length).toBeGreaterThan(0);

    const privateRes = await api.get(`${privatePath}/${bandId}`).set(login(trioOwner));
    expect(privateRes.status).toBe(200);
    expect(validateAgainstOpenApiSchema(privateRes.body, 'Sc2rsBandPrivate', schemas)).toEqual([]);
    expect(validateAgainstOpenApiSchema({ ...privateRes.body, unexpected: true }, 'Sc2rsBandPrivate', schemas).length).toBeGreaterThan(0);

    const routingRes = await api.get(`${privatePath}/${bandId}/booking-destination`).set(login(trioOwner));
    expect(routingRes.status).toBe(200);
    expect(validateAgainstOpenApiSchema(routingRes.body, 'Sc2rsBookingDestinationStatus', schemas)).toEqual([]);
    expect(validateAgainstOpenApiSchema({ ...routingRes.body, unexpected: true }, 'Sc2rsBookingDestinationStatus', schemas).length).toBeGreaterThan(0);
  });

  it('preserves restricted AUTH_ROLES for church admin and gig-only announcer while allowing band owners and explicit artist admins', async () => {
    await provision(riverBand);
    await provision({
      slug: 'tim-sc2rs-test',
      displayName: 'Tim Sherman Music',
      domains: ['tim-sc2rs-test.example'],
      ownerUserIds: [],
    });

    const jamSong = await Song.create({
      title: 'SC2RS-TEST Duo Private Rights',
      artist: 'Josh & Maria Sherman',
      ownerArtist: 'jammusic',
      category: 'original',
      url: testUrl('duo-rights'),
      writers: [{ name: 'Confidential Writer', contribution: 'both', share: 100 }],
      splitSheets: [{ version: '1', document: 'PRIVATE-SPLIT-SHEET' }],
    });
    const jamBook = await Book.create({
      title: 'SC2RS-TEST Duo Bio',
      type: 'bio',
      artist: 'jammusic',
      comments: 'Original duo bio',
    });
    const riverBook = await Book.create({
      title: 'SC2RS-TEST River Bio Restricted',
      type: 'bio',
      artist: 'river-road',
      comments: 'Initial river bio',
    });
    const jamSongId = String(jamSong._id);
    const jamBookId = String(jamBook._id);
    const riverBookId = String(riverBook._id);

    const originalAuthRoles = process.env.AUTH_ROLES;
    process.env.AUTH_ROLES = JSON.stringify({
      song: ['Developer', 'JaM-admin'],
      book: ['Developer', 'JaM-admin'],
    });
    try {
      // Actual band owner (userType: 'User', not in AUTH_ROLES) can manage their own songs and books.
      const ownSong = await api.post('/song').set(login(riverOwner)).send({
        title: 'SC2RS-TEST River Restricted Song',
        artist: 'River Road',
        category: 'original',
        url: testUrl('river-restricted'),
        writers: [{ name: 'River Writer', contribution: 'both', share: 100 }],
      });
      expect(ownSong.status).toBe(201);
      expect(ownSong.body.ownerArtist).toBe('river-road');
      const ownSongId = String(ownSong.body._id);
      expect((await api.get(`/song/${ownSongId}`).set(login(riverOwner))).status).toBe(200);
      expect((await api.put(`/song/${ownSongId}`).set(login(riverOwner)).send({ title: 'SC2RS-TEST River Restricted Edited' })).status).toBe(200);
      expect((await api.put('/book/one').query({ type: 'bio' }).set(login(riverOwner)).send({ comments: 'River owner bio edit' })).status).toBe(200);
      expect((await api.get(`/book/${riverBookId}`).set(login(riverOwner))).status).toBe(200);
      expect((await api.delete(`/song/${ownSongId}`).set(login(riverOwner))).status).toBe(200);

      // Explicit artist-admin (`tim-sc2rs-test-admin` + artist `tim-sc2rs-test`) can manage their own catalog, not jammusic.
      const timSong = await api.post('/song').set(login(timAdmin)).send({
        title: 'SC2RS-TEST Tim Restricted Song',
        artist: 'Tim Sherman',
        category: 'original',
        url: testUrl('tim-restricted'),
      });
      expect(timSong.status).toBe(201);
      expect(timSong.body.ownerArtist).toBe('tim-sc2rs-test');
      expect((await api.get(`/song/${jamSongId}`).set(login(timAdmin))).status).toBe(403);
      expect((await api.delete(`/song/${String(timSong.body._id)}`).set(login(timAdmin))).status).toBe(200);

      // Church admin (clc-admin, excluded from AUTH_ROLES.song and AUTH_ROLES.book) and gig-only announcer
      // (artist: 'jammusic', privileges: ['gig:announce'], no admin role) cannot read or mutate the duo's private catalog or books.
      for (const actor of [clcAdmin, gigAnnouncer, legacyDuoEditor]) {
        expect((await api.get(`/song/${jamSongId}`).set(login(actor))).status).toBe(403);
        expect((await api.post('/song').set(login(actor)).send({
          title: 'SC2RS-TEST Unauthorized Song', artist: 'Nobody', category: 'original', url: testUrl('unauth'),
        })).status).toBe(403);
        expect((await api.put(`/song/${jamSongId}`).set(login(actor)).send({ title: 'SC2RS-TEST Hijacked' })).status).toBe(403);
        expect((await api.delete(`/song/${jamSongId}`).set(login(actor))).status).toBe(403);

        expect((await api.get(`/book/${jamBookId}`).set(login(actor))).status).toBe(403);
        expect((await api.post('/book').set(login(actor)).send({
          title: 'SC2RS-TEST Unauthorized Book', type: 'bio',
        })).status).toBe(403);
        expect((await api.put(`/book/${jamBookId}`).set(login(actor)).send({ comments: 'Hijacked' })).status).toBe(403);
        expect((await api.put('/book/one').query({ type: 'bio' }).set(login(actor)).send({ comments: 'Hijacked' })).status).toBe(403);
        expect((await api.delete(`/book/${jamBookId}`).set(login(actor))).status).toBe(403);
      }

      // Duo's song and book remain intact after all denied attempts.
      const intactSong = await Song.findById(jamSongId).lean();
      expect(intactSong?.title).toBe('SC2RS-TEST Duo Private Rights');
      expect((await Book.findById(jamBookId).lean())?.comments).toBe('Original duo bio');

      // When AUTH_ROLES.book explicitly includes clc-admin while AUTH_ROLES.song still excludes it,
      // clc-admin can manage legacy /book records (not river-road's), and remains blocked on /song.
      process.env.AUTH_ROLES = JSON.stringify({
        song: ['Developer', 'JaM-admin'],
        book: ['Developer', 'JaM-admin', 'clc-admin'],
      });
      expect((await api.get(`/book/${jamBookId}`).set(login(clcAdmin))).status).toBe(200);
      expect((await api.get(`/book/${riverBookId}`).set(login(clcAdmin))).status).toBe(403);
      expect((await api.get(`/song/${jamSongId}`).set(login(clcAdmin))).status).toBe(403);
      expect((await api.delete(`/song/${jamSongId}`).set(login(clcAdmin))).status).toBe(403);

      // Even when AUTH_ROLES is empty/unconfigured, clc-admin and gig-only announcer stay blocked on /song,
      // and gig-only announcer stays blocked on /book.
      process.env.AUTH_ROLES = '{}';
      expect((await api.get(`/song/${jamSongId}`).set(login(clcAdmin))).status).toBe(403);
      expect((await api.get(`/song/${jamSongId}`).set(login(gigAnnouncer))).status).toBe(403);
      expect((await api.get(`/book/${jamBookId}`).set(login(gigAnnouncer))).status).toBe(403);
      expect((await api.put('/book/one').query({ type: 'bio' }).set(login(gigAnnouncer)).send({ comments: 'Unauth' })).status).toBe(403);
    } finally {
      if (originalAuthRoles === undefined) delete process.env.AUTH_ROLES;
      else process.env.AUTH_ROLES = originalAuthRoles;
    }
  });
});
