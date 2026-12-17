import { Types } from 'mongoose';
import app from '#src/index.js';
import auth from '#src/auth/authUtils.js';
import User from '#src/model/user/user-schema.js';
import Requests from '#src/model/ohaf/request-schema.js';
import request from '../../helpers/api.js';

const household = new Types.ObjectId();
const charity = new Types.ObjectId();
const admin = new Types.ObjectId();
const owners = [household, charity, admin];
const api = request(app);
const privatePath = '/ohaf/requests';
const publicPath = '/ohaf/opportunities';
const login = (id: Types.ObjectId) => ({ Authorization: `Bearer ${auth.createJWT({ _id: id.toString() })}` });
const leaves = {
  kind: 'household',
  listing: { task: 'Rake leaves', generalArea: 'West Exampleville', timing: 'This weekend', volunteersNeeded: 1 },
  privateDetails: { contact: 'couple@example.invalid', address: '12 Fictional Lane' },
};
const pantry = {
  kind: 'charity',
  charityName: 'Example Pantry',
  listing: {
    task: 'Pack food boxes', generalArea: 'North Exampleville', timing: 'Saturday morning',
    volunteersNeeded: 6, minimumAge: 15, supervision: 'Pantry shift leader present',
  },
  privateDetails: { contact: 'pantry@example.invalid' },
};

beforeAll(async () => {
  await User.insertMany(owners.map((_id, index) => ({
    _id, name: 'Example', email: `ohaf-${_id}@example.invalid`, userType: index === 2 ? 'JaM-admin' : 'User',
  })));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Requests.deleteMany({ ownerId: { $in: owners } });
});

afterAll(async () => {
  await User.deleteMany({ _id: { $in: owners } });
});

async function post(owner = household, body: typeof leaves | typeof pantry = leaves): Promise<string> {
  const result = await api.post(privatePath).set(login(owner)).send(body);
  expect(result.status).toBe(201);
  expect(result.body).toEqual({ _id: expect.any(String), version: 1, reviewStatus: 'pending' });
  return result.body._id;
}

// Emulate the separate human review and matching workflows with server-side
// fixtures. No requester route can set approval, acceptance or completion.
async function approve(id: string) {
  const { listing, version } = await Requests.findById(id).orFail().lean();
  await Requests.updateOne({ _id: id }, {
    reviewStatus: 'approved', published: { listing, version, reviewerId: new Types.ObjectId(), approvedAt: new Date() },
  });
}

describe('Private OHAF requests', () => {
  it('scopes requests to the posting account, even for music admins', async () => {
    const leafId = await post();
    const pantryId = await post(charity, pantry);
    for (const [owner, own, other, details] of [
      [household, leafId, pantryId, leaves], [charity, pantryId, leafId, pantry],
    ] as const) {
      const list = await api.get(privatePath).set(login(owner)).query({ ownerId: admin.toString() });
      expect(list.body).toEqual([expect.objectContaining({ _id: own, ...details })]);
      expect(list.headers['cache-control']).toBe('no-store');
      const detail = await api.get(`${privatePath}/${own}`).set(login(owner));
      expect(detail.body).toEqual(list.body[0]);
      for (const actor of [owner, admin]) {
        const path = `${privatePath}/${other}`;
        expect((await api.get(path).set(login(actor))).status).toBe(404);
        expect((await api.put(path).set(login(actor)).send({ ...details, version: 1 })).status).toBe(404);
      }
    }
  });

  it('accepts only one concurrent revision of a pantry submission and never promotes either edit', async () => {
    const id = await post(charity, pantry);
    await approve(id);
    const path = `${privatePath}/${id}`;
    const edits = await Promise.all(['Sunday', 'Monday'].map(timing =>
      api.put(path).set(login(charity)).send({ ...pantry, listing: { ...pantry.listing, timing }, version: 1 })));
    expect(edits.map(edit => edit.status).sort()).toEqual([200, 409]);
    const revised = await api.get(path).set(login(charity));
    expect(revised.body).toMatchObject({ reviewStatus: 'pending', version: 2 });
    expect((await api.get(`${publicPath}/${id}`)).body.timing).toBe(pantry.listing.timing);
  });

  it('never includes storage errors in a public response', async () => {
    vi.spyOn(Requests, 'find').mockImplementation(() => { throw new Error(leaves.privateDetails.address); });
    const result = await api.get(publicPath);
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ message: 'Request failed' });
  });

  it('requires a current account and distinguishes a lookup failure without saving or leaking data', async () => {
    expect((await api.get(privatePath)).status).toBe(401);
    expect((await api.post(privatePath).set(login(new Types.ObjectId())).send(leaves)).status).toBe(401);
    vi.spyOn(User, 'findById').mockImplementation(() => { throw new Error(leaves.privateDetails.address); });
    const error = await api.post(privatePath).set(login(household)).send(leaves);
    expect(error.status).toBe(500);
    expect(error.body).toEqual({ message: 'Authentication failed' });
    expect(await Requests.countDocuments({ ownerId: household })).toBe(0);
  });

  it('rejects server fields, malformed input and private fields in a listing on create and revision', async () => {
    const id = await post();
    for (const fields of [
      { ownerId: admin.toString() }, { acceptedCount: 1 }, { completedAt: new Date() }, { reviewStatus: 'approved' },
      { published: { listing: leaves.listing } }, { 'published.listing': leaves.listing }, { $set: { version: 2 } },
      { privateDetails: { reviewer: true } }, { privateDetails: { address: ['hidden'] } },
      { kind: 'charity' }, { charityName: 'False sponsor' }, { kind: 'other' }, { kind: 'charity', charityName: 'No rules' },
      ...[{ address: 'hidden' }, { contact: 'hidden' }, { task: '  ' }, { task: 'x'.repeat(1001) }, { generalArea: null },
        { timing: {} }, { volunteersNeeded: 0 }, { volunteersNeeded: 1.5 }, { volunteersNeeded: '2' }, { minimumAge: -1 }]
        .map(change => ({ listing: { ...leaves.listing, ...change } })),
    ]) {
      const body = { ...leaves, ...fields };
      const result = await api.post(privatePath).set(login(household)).send(body);
      expect(result.status).toBe(400);
      expect(result.body).toEqual({ message: 'Invalid request' });
      expect((await api.put(`${privatePath}/${id}`).set(login(household)).send({ ...body, version: 1 })).status).toBe(400);
    }
    expect(await Requests.countDocuments({ ownerId: household })).toBe(1);
    expect(await Requests.findById(id).lean()).toMatchObject({ ...leaves, version: 1, reviewStatus: 'pending' });
  });
});

describe('Public OHAF opportunities', () => {
  it('keeps a mistaken address in the submission private and serves only the last human-approved version', async () => {
    const listing = { ...leaves.listing, task: 'Rake leaves at 12 Fictional Lane' };
    const id = await post(household, { ...leaves, listing });
    const path = `${publicPath}/${id}`;
    const edit = (body: object) => api.put(`${privatePath}/${id}`).set(login(household)).send(body);
    expect((await api.get(path)).status).toBe(404);
    expect((await api.get(publicPath)).body).not.toContainEqual(expect.objectContaining({ _id: id }));
    expect((await edit({ ...pantry, version: 1 })).status).toBe(400);
    expect((await edit({ ...leaves, version: 1 })).body).toEqual({ _id: id, version: 2, reviewStatus: 'pending' });
    expect((await edit({ ...leaves, version: 1 })).status).toBe(409);
    expect((await api.get(path)).status).toBe(404);
    await approve(id);
    await Requests.collection.updateOne({ _id: new Types.ObjectId(id) }, { $set: {
      'published.listing.address': 'unexpected private field', 'published.report': 'private report',
    } });
    const approved = { _id: id, ...leaves.listing, remaining: 1, filled: false };
    expect((await api.get(path).query({ include: 'privateDetails' })).body).toEqual(approved);
    expect((await edit({ kind: 'household', listing, version: 2 })).status).toBe(200);
    expect((await api.get(path)).body).toEqual(approved);
    expect((await api.get(publicPath)).body).toContainEqual(approved);
    expect((await api.get(`${privatePath}/${id}`).set(login(household))).body).not.toHaveProperty('privateDetails');
  });

  it.each([[household, leaves], [charity, pantry]] as const)(
    'shows remaining places, filled status and removes completed opportunities for %s', async (owner, body) => {
      const id = await post(owner, body);
      await approve(id);
      const path = `${publicPath}/${id}`;
      for (let remaining = body.listing.volunteersNeeded; remaining >= 0; remaining--) {
        await Requests.updateOne({ _id: id }, { acceptedCount: body.listing.volunteersNeeded - remaining });
        const expected = { _id: id, ...body.listing, remaining, filled: remaining === 0 };
        expect((await api.get(path)).body).toEqual(expected);
        expect((await api.get(publicPath)).body).toContainEqual(expected);
      }
      await Requests.updateOne({ _id: id }, { completedAt: new Date() });
      expect((await api.get(path)).status).toBe(404);
      expect((await api.put(`${privatePath}/${id}`).set(login(owner)).send({ ...body, version: 1 })).status).toBe(409);
    },
  );

  it('fails closed for malformed IDs, missing human review and incomplete listings', async () => {
    expect((await api.get(`${publicPath}/invalid`)).status).toBe(404);
    const id = await post();
    await approve(id);
    await Requests.updateOne({ _id: id }, { $unset: { 'published.reviewerId': 1 } });
    expect((await api.get(`${publicPath}/${id}`)).status).toBe(404);
    await approve(id);
    await Requests.updateOne({ _id: id }, { $unset: { 'published.listing.task': 1 } });
    expect((await api.get(`${publicPath}/${id}`)).status).toBe(404);
  });

  it('orders private requests and public opportunities deterministically with supporting indexes', async () => {
    const indexes = Requests.schema.indexes().map(([keys]) => keys);
    expect(indexes).toContainEqual({ ownerId: 1, createdAt: -1, _id: -1 });
    expect(indexes).toContainEqual({ completedAt: 1, 'published.approvedAt': -1, _id: -1 });

    const firstId = await post(household, { ...leaves, listing: { ...leaves.listing, task: 'First task' } });
    const secondId = await post(household, { ...leaves, listing: { ...leaves.listing, task: 'Second task' } });
    const owned = await api.get(privatePath).set(login(household));
    expect(owned.body.map((item: { _id: string }) => item._id)).toEqual([secondId, firstId]);

    const t1 = new Date('2026-12-15T10:00:00Z');
    const t2 = new Date('2026-12-15T11:00:00Z');
    await Requests.updateOne({ _id: secondId }, {
      reviewStatus: 'approved',
      published: { listing: { ...leaves.listing, task: 'Second task' }, version: 1, reviewerId: new Types.ObjectId(), approvedAt: t1 },
    });
    await Requests.updateOne({ _id: firstId }, {
      reviewStatus: 'approved',
      published: { listing: { ...leaves.listing, task: 'First task' }, version: 1, reviewerId: new Types.ObjectId(), approvedAt: t2 },
    });
    const publicList = await api.get(publicPath);
    const ids = (publicList.body as Array<{ _id: string }>).map(item => item._id);
    expect(ids.indexOf(firstId)).toBeLessThan(ids.indexOf(secondId));
  });
});
