import fs from 'node:fs';
import express from 'express';
import mongoose from 'mongoose';
import router from '#src/model/song/song-router.js';
import Song from '#src/model/song/song-schema.js';
import facade from '#src/model/song/song-facade.js';
import legacySongs from '#src/model/song/reset-song.js';
import { PUBLIC_SONG_FIELDS } from '#src/model/song/public-song.js';
import authUtils from '#src/auth/authUtils.js';
import request from '../helpers/api.js';

// Router tests use the real auth action and persistence facade with isolated
// documents, without importing the app (which connects and seeds on import).
const app = express();
app.use(express.json());
app.use('/song', router);
const generativeUse = {
  tool: 'TEST-TOOL', passage: 'bars 1-4', contributedTo: 'sound', inSubmittedVersion: false,
  serviceDecisions: [{ service: 'Fictional Service', decision: 'pending', reason: 'TEST-REASON' }],
};
const rights = {
  writers: [{ name: 'Fictional Writer', contribution: 'lyrics', share: 100 }],
  splitSheets: [{ version: '1', document: 'TEST-SPLIT-SHEET', collectionInstructions: 'TEST-COLLECTION' }],
  licenseEvidence: [{ covers: 'Fictional melody source', document: 'TEST-LICENSE' }],
  generativeAi: { status: 'none' },
  bmiWorkNumber: 'TEST-WORK-NOT-REAL',
  iswc: 'TEST-ISWC-NOT-REAL',
  copyrightRegistration: 'TEST-COPYRIGHT-NOT-REAL',
  recordings: [{
    isrc: 'TEST-ISRC-NOT-REAL', artist: 'Fictional Performer', release: 'Fictional Release',
    take: 'Second set', sourceSession: 'TEST-SESSION',
    livePerformance: {
      gigId: '507f1f77bcf86cd799439011', date: '2020-01-02', venue: 'Fictional Venue',
      sourceFiles: [{ file: 'TEST-FILE-1.wav', start: '00:58:10', end: '01:00:00' }, { file: 'TEST-FILE-2.wav', start: '00:00:00', end: '00:01:45.5' }],
    },
    performers: [{ name: 'Fictional Guitarist', roles: ['guitar', 'backing vocal'] }],
    midiProgrammers: [{ name: 'Fictional Drummer', part: 'drums' }],
    performerAgreements: [{ performer: 'Fictional Guitarist', version: '1', document: 'TEST-AGREEMENT' }],
    licenseEvidence: [{ covers: 'Fictional drum kit', document: 'TEST-KIT-LICENSE' }],
    technicalProcessing: [{ process: 'mastering', tool: 'TEST-MASTERING' }],
    generativeAi: { status: 'used', uses: [generativeUse] },
  }],
};
const base = { title: 'Fictional Song', artist: 'Fictional Duo', category: 'original' };
const errorsFor = async (fields: Record<string, unknown>): Promise<string[]> => {
  try {
    await new Song({ ...base, ...fields }).validate();
    return [];
  } catch (err) { return Object.keys((err as mongoose.Error.ValidationError).errors); }
};

describe('Song catalog public boundary', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns only the explicit public fields, even for fully populated rights and unknown future fields', async () => {
    vi.spyOn(facade, 'find').mockResolvedValue([{
      _id: 'fixture-id', title: 'Fictional Song', artist: 'Fictional Performer', ownerArtist: 'jammusic', category: 'original',
      composer: 'Legacy display text', album: 'Fictional Release', year: 2026,
      url: 'https://example.invalid/song', image: 'https://example.invalid/image', orderBy: 1,
      ...rights, futurePrivateField: 'must stay private',
    }]);
    const res = await request(app).get('/song');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body[0]).sort()).toEqual([...PUBLIC_SONG_FIELDS].sort());
    for (const key of Object.keys(rights)) expect(res.body[0]).not.toHaveProperty(key);
    expect(res.body[0]).not.toHaveProperty('futurePrivateField');
  });

  it('does not pass private-field or operator probes into public queries', async () => {
    const find = vi.spyOn(facade, 'find').mockResolvedValue([]);
    await request(app).get('/song').query({
      title: 'Fictional Song', bmiWorkNumber: 'probe', '$where': 'probe',
      'generativeAi.status': 'used', 'recordings.performers.name': 'probe', 'splitSheets.version': '1',
    });
    expect(find).toHaveBeenCalledWith({
      title: 'Fictional Song',
      $or: [{ ownerArtist: { $exists: false } }, { ownerArtist: null }, { ownerArtist: 'jammusic' }],
    });
  });

  it('returns a generic read error without leaking database/rights details', async () => {
    vi.spyOn(facade, 'find').mockRejectedValue(new Error('private rights failure'));
    const res = await request(app).get('/song');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'Unable to read songs' });
  });

  it('requires login on reads by ID and every write', async () => {
    const id = new mongoose.Types.ObjectId().toString();
    for (const res of await Promise.all([
      request(app).get(`/song/${id}`), request(app).post('/song').send({ title: 'Fictional' }),
      request(app).put(`/song/${id}`).send({ title: 'Changed' }), request(app).delete(`/song/${id}`),
    ])) expect(res.status).toBe(401);
  });

  it('allows an authenticated editor to create/read/update/delete private catalog details', async () => {
    vi.spyOn(authUtils, 'ensureAuthenticated').mockImplementation(async (req) => {
      req.userType = 'Developer';
    });
    const id = new mongoose.Types.ObjectId().toString();
    vi.spyOn(facade, 'create').mockResolvedValue({ _id: id, ...rights } as never);
    vi.spyOn(facade, 'findById').mockResolvedValue({ _id: id, ...rights });
    vi.spyOn(facade, 'findOneAndUpdate').mockResolvedValue({ _id: id, ...rights });
    vi.spyOn(facade, 'findByIdAndDelete').mockResolvedValue({ _id: id });
    const body = { title: 'Fictional Song', artist: 'Fictional Performer', category: 'original', ...rights };
    expect((await request(app).post('/song').send(body)).status).toBe(201);
    expect((await request(app).get(`/song/${id}`)).body.writers).toEqual(rights.writers);
    expect((await request(app).put(`/song/${id}`).send({ writers: rights.writers })).status).toBe(200);
    expect((await request(app).delete(`/song/${id}`)).status).toBe(200);
  });

  it('accepts unrecorded songs and incomplete category-specific rights without inventing authorship', async () => {
    for (const category of ['original', 'pub', 'mission']) {
      const song = new Song({ title: 'Fictional Unrecorded Song', artist: 'Fictional Performer', category });
      expect(song.validateSync()).toBeUndefined();
      expect(song.recordings).toHaveLength(0);
      expect(song.writers).toHaveLength(0);
      expect(song.bmiWorkNumber).toBeUndefined();
    }
  });

  it('validates writer names and share bounds', () => {
    const song = new Song({ title: 'Fictional', artist: 'Fictional', category: 'original', writers: [{ share: 101 }] });
    expect(song.validateSync()?.errors).toHaveProperty('writers.0.name');
    expect(song.validateSync()?.errors).toHaveProperty('writers.0.share');
  });
});

describe('Song catalog credit, ownership and release evidence', () => {
  afterEach(() => vi.restoreAllMocks());

  it('accepts a fully documented song', async () => {
    expect(await errorsFor(rights)).toEqual([]);
  });

  it('accepts every legacy song and reports its credits and AI use as not recorded', async () => {
    for (const legacy of legacySongs.songs) {
      const song = new Song(legacy);
      // eslint-disable-next-line no-await-in-loop
      await expect(song.validate()).resolves.toBeUndefined();
      expect(song.writers).toHaveLength(0);
      expect(song.splitSheets).toHaveLength(0);
      expect(song.recordings).toHaveLength(0);
      expect(song.generativeAi).toBeUndefined();
    }
    const [recording] = new Song({ ...base, recordings: [{ artist: 'Fictional Duo', url: 'https://example.invalid/a' }] }).recordings;
    expect(recording.performers).toHaveLength(0);
    expect(recording.performerAgreements).toHaveLength(0);
    expect(recording.generativeAi).toBeUndefined();
  });

  it('keeps overlapping roles in separate lists without filling one from another', async () => {
    const song = new Song({
      ...base,
      writers: [{ name: 'Person A', contribution: 'music' }, { name: 'Person B', contribution: 'lyrics' }],
      recordings: [{
        artist: 'Fictional Duo',
        performers: [{ name: 'Person A', roles: ['guitar', 'lead vocal'] }, { name: 'Person C', roles: ['trumpet'] }],
        midiProgrammers: [{ name: 'Person A', part: 'drums' }],
        performerAgreements: [{ performer: 'Person C', version: '1', document: 'TEST-AGREEMENT' }],
      }],
    });
    await expect(song.validate()).resolves.toBeUndefined();
    const { writers, recordings: [recording] } = song.toObject();
    // Unagreed shares stay open, and playing on the recording makes nobody a writer.
    expect(writers).toEqual([{ name: 'Person A', contribution: 'music' }, { name: 'Person B', contribution: 'lyrics' }]);
    expect(recording.performers.map((p: { name: string }) => p.name)).toEqual(['Person A', 'Person C']);
    // A credit does not imply an agreement.
    expect(recording.performerAgreements.map((a: { performer: string }) => a.performer)).toEqual(['Person C']);
  });

  it('keeps each live take as its own recording with a lasting id', () => {
    const saved = new Song({ ...base, recordings: [{ take: 'First set' }, { take: 'Second set' }] }).toObject().recordings;
    expect(String(saved[0]._id)).not.toBe(String(saved[1]._id));
    const resent = new Song({ ...base, recordings: saved }).toObject().recordings;
    const ids = (recordings: { _id: unknown }[]) => recordings.map((r) => String(r._id));
    expect(ids(resent)).toEqual(ids(saved));
  });

  it('links a live take to its gig, date, venue and place in each source file', async () => {
    const song = new Song({ ...base, recordings: rights.recordings });
    await expect(song.validate()).resolves.toBeUndefined();
    const { livePerformance } = song.toObject().recordings[0];
    expect(String(livePerformance?.gigId)).toBe('507f1f77bcf86cd799439011');
    expect(livePerformance).toMatchObject({ ...rights.recordings[0].livePerformance, gigId: expect.anything(), date: new Date('2020-01-02') });
  });

  it('accepts a performance with no gig record, and leaves studio recordings without one', async () => {
    const recordings = [{ livePerformance: { venue: 'Fictional Venue' } }, { release: 'Fictional Studio Release' }];
    expect(await errorsFor({ recordings })).toEqual([]);
    expect(new Song({ ...base, recordings }).recordings[1].livePerformance).toBeUndefined();
  });

  it.each([
    ['a gig link that is not an id', { gigId: 'the Friday gig' }, 'gigId'],
    ['an unreadable date', { date: 'last Friday' }, 'date'],
    ['a source file without its location', { sourceFiles: [{ start: '00:00:00' }] }, 'sourceFiles.0.file'],
    ['a start that is not a file position', { sourceFiles: [{ file: 'TEST-FILE.wav', start: '8:15 PM' }] }, 'sourceFiles.0.start'],
    ['an end with impossible minutes', { sourceFiles: [{ file: 'TEST-FILE.wav', end: '00:75:00' }] }, 'sourceFiles.0.end'],
  ])('refuses %s on a live performance', async (_label, livePerformance, path) => {
    expect(await errorsFor({ recordings: [{ livePerformance }] })).toContain(`recordings.0.livePerformance.${path}`);
  });

  it('keeps technical processing apart from generative use', async () => {
    const processed = { technicalProcessing: [{ process: 'mastering', tool: 'TEST-AI-MASTERING' }], generativeAi: { status: 'none' } };
    expect(await errorsFor({ recordings: [processed] })).toEqual([]);
  });

  it.each([
    ['a use without its details', { status: 'used', uses: [] }, 'generativeAi'],
    ['"none" beside a recorded use', { status: 'none', uses: [generativeUse] }, 'generativeAi'],
    ['an unknown status', { status: 'maybe' }, 'generativeAi.status'],
    ['a use without a tool', { status: 'used', uses: [{ ...generativeUse, tool: undefined }] }, 'generativeAi.uses.0.tool'],
    ['a use without a passage', { status: 'used', uses: [{ ...generativeUse, passage: undefined }] }, 'generativeAi.uses.0.passage'],
    ['an unknown contribution', { status: 'used', uses: [{ ...generativeUse, contributedTo: 'mood' }] }, 'generativeAi.uses.0.contributedTo'],
    ['an unknown service decision', {
      status: 'used', uses: [{ ...generativeUse, serviceDecisions: [{ service: 'Fictional Service', decision: 'maybe' }] }],
    }, 'generativeAi.uses.0.serviceDecisions.0.decision'],
  ])('refuses an AI disclosure with %s, on the song and on a recording', async (_label, generativeAi, path) => {
    expect(await errorsFor({ generativeAi })).toContain(path);
    expect(await errorsFor({ recordings: [{ generativeAi }] })).toContain(`recordings.0.${path}`);
  });

  it('leaves an unchecked submitted version undecided', () => {
    const { inSubmittedVersion: _omitted, ...unchecked } = generativeUse;
    const song = new Song({ ...base, generativeAi: { status: 'used', uses: [unchecked] } });
    expect(song.generativeAi?.uses[0].inSubmittedVersion).toBeUndefined();
  });

  it('requires linked agreements and evidence to name their document', async () => {
    const errors = await errorsFor({
      splitSheets: [{ version: '1' }],
      licenseEvidence: [{ covers: 'Fictional source' }],
      recordings: [{ performerAgreements: [{ performer: 'Person A', version: '1' }] }],
    });
    expect(errors).toEqual(expect.arrayContaining([
      'splitSheets.0.document', 'licenseEvidence.0.document', 'recordings.0.performerAgreements.0.document',
    ]));
  });

  it('applies the same checks when a song is edited via findByIdAndUpdate or atomic findOneAndUpdate', async () => {
    const exec = vi.fn().mockResolvedValue({ _id: 'fixture-id' });
    const updateById = vi.spyOn(Song, 'findByIdAndUpdate').mockReturnValue({ lean: () => ({ exec }) } as never);
    const updateOne = vi.spyOn(Song, 'findOneAndUpdate').mockReturnValue({ lean: () => ({ exec }) } as never);
    await facade.findByIdAndUpdate('fixture-id', { writers: rights.writers });
    expect(updateById).toHaveBeenCalledWith('fixture-id', { writers: rights.writers }, { returnDocument: 'after', runValidators: true });
    await facade.findOneAndUpdate({ _id: 'fixture-id', ownerArtist: 'tim' }, { $set: { writers: rights.writers } });
    expect(updateOne).toHaveBeenCalledWith(
      { _id: 'fixture-id', ownerArtist: 'tim' },
      { $set: { writers: rights.writers } },
      { returnDocument: 'after', runValidators: true },
    );
  });

  it('normalizes and validates canonical ownerArtist slugs on Song schema', async () => {
    const mixed = new Song({ ...base, ownerArtist: 'River-Road' });
    await expect(mixed.validate()).resolves.toBeUndefined();
    expect(mixed.ownerArtist).toBe('river-road');

    expect(await errorsFor({ ownerArtist: 'River Road' })).toContain('ownerArtist');
    expect(await errorsFor({ ownerArtist: 'a' })).toContain('ownerArtist');
  });

  it('documents exactly the stored fields, and keeps the public schema to the approved list', () => {
    interface ApiSchema { properties?: Record<string, ApiSchema>; items?: ApiSchema; $ref?: string }
    const { schemas } = (JSON.parse(fs.readFileSync('openapi.json', 'utf8')) as { components: { schemas: Record<string, ApiSchema> } }).components;
    const resolve = (node: ApiSchema): ApiSchema => {
      const target = node.items ?? node;
      return target.$ref ? schemas[target.$ref.split('/').pop()!] : target;
    };
    const expectSameFields = (model: mongoose.Schema, api: ApiSchema, where: string) => {
      const fields = Object.keys(model.paths).filter((key) => key !== '__v');
      expect(Object.keys(api.properties ?? {}).sort(), where).toEqual(fields.sort());
      for (const field of fields) {
        const nested = (model.path(field) as unknown as { schema?: mongoose.Schema }).schema;
        if (nested) expectSameFields(nested, resolve(api.properties![field]), `${where}.${field}`);
      }
    };
    expectSameFields(Song.schema as unknown as mongoose.Schema, schemas.Song, 'Song');
    const writable = Object.keys(schemas.Song.properties!).filter((key) => key !== '_id').sort();
    expect(Object.keys(schemas.SongInput.properties!).sort()).toEqual(writable);
    expect(Object.keys(schemas.SongUpdateInput.properties!).sort()).toEqual(writable);
    expect(Object.keys(schemas.SongPublic.properties!).sort()).toEqual([...PUBLIC_SONG_FIELDS].sort());
  });
});
