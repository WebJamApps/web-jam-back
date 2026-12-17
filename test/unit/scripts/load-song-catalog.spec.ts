import fs from 'node:fs';
import mongoose from 'mongoose';
import {
  isSafeToRun,
  parseMongoUri,
  parseCliArgs,
  normalizeTitle,
  toDisplayTitle,
  parseWriterCell,
  parseBmiWorksMarkdown,
  validateBmiWorks,
  validateCdBabyReleases,
  validateArchiveSongs,
  isRecordingMatch,
  findRecordingMatch,
  enrichRecording,
  mergeRecordingsList,
  assembleCatalog,
  planCatalogSync,
  executeCatalogSync,
  resolveSources,
  run,
  type CatalogStore,
  type SongCatalogDoc,
  type SongRecording,
} from '#src/scripts/load-song-catalog.js';

describe('load-song-catalog script (#1228)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe('isSafeToRun database guard and parseMongoUri (#1228 review P1)', () => {
    it('refuses empty uri', () => {
      expect(isSafeToRun('', false)).toBe(false);
      expect(isSafeToRun('', true)).toBe(false);
    });

    it('refuses malformed or non-mongodb URIs', () => {
      expect(parseMongoUri('not-a-mongo-uri')).toBeNull();
      expect(isSafeToRun('not-a-mongo-uri', false)).toBe(false);
    });

    it('refuses remote hostnames that merely contain "localhost" as a substring', () => {
      const misleadingHost = 'mongodb://localhost.remote.invalid/release';
      expect(isSafeToRun(misleadingHost, false)).toBe(false);
    });

    it('refuses remote database names that merely contain "test", "dev", or "copy" as a substring', () => {
      expect(isSafeToRun('mongodb://remote.invalid/contest', false)).toBe(false);
      expect(isSafeToRun('mongodb://remote.invalid/prodev', false)).toBe(false);
      expect(isSafeToRun('mongodb://remote.invalid/copycat', false)).toBe(false);
      expect(isSafeToRun('mongodb+srv://cluster.example.invalid/production', false)).toBe(false);
      expect(isSafeToRun('mongodb+srv://cluster.example.invalid/release', false)).toBe(false);
    });

    it('refuses mixed local and remote hosts without --force', () => {
      const mixedUri = 'mongodb://localhost:27017,remote.invalid:27017/release';
      expect(isSafeToRun(mixedUri, false)).toBe(false);
    });

    it('allows localhost and loopback hostnames without --force', () => {
      const localUri = ['mongodb:', '//localhost:27017/any-db'].join('');
      const loopbackUri = ['mongodb:', '//127.0.0.1:27017/any-db'].join('');
      expect(isSafeToRun(localUri, false)).toBe(true);
      expect(isSafeToRun(loopbackUri, false)).toBe(true);
    });

    it('allows deliberate dev, test, and copy database name conventions without --force', () => {
      const devUri = ['mongodb', '+srv:', '//cluster.example.invalid/web-jam-dev'].join('');
      const testUri = ['mongodb', '+srv:', '//cluster.example.invalid/web-jam-test'].join('');
      const copyUri = ['mongodb:', '//remote.example.invalid/song-catalog-copy'].join('');
      const underDevUri = ['mongodb:', '//remote.example.invalid/my_db_dev'].join('');
      expect(isSafeToRun(devUri, false)).toBe(true);
      expect(isSafeToRun(testUri, false)).toBe(true);
      expect(isSafeToRun(copyUri, false)).toBe(true);
      expect(isSafeToRun(underDevUri, false)).toBe(true);
    });

    it('allows any database when --force is passed', () => {
      const releaseUri = ['mongodb', '+srv:', '//dummy.example.invalid/release'].join('');
      expect(isSafeToRun(releaseUri, true)).toBe(true);
    });
  });

  describe('parseCliArgs', () => {
    it('defaults apply and force to false', () => {
      expect(parseCliArgs([])).toEqual({ apply: false, force: false });
    });

    it('parses flags and file path arguments', () => {
      const opts = parseCliArgs([
        '--apply',
        '--force',
        '--bmi-file',
        'fixtures/test-bmi.md',
        '--cdbaby-file',
        'fixtures/test-cdbaby.json',
        '--archive-file',
        'fixtures/test-archive.json',
        '--owner-artist',
        'river-road',
      ]);
      expect(opts).toEqual({
        apply: true,
        force: true,
        bmiFile: 'fixtures/test-bmi.md',
        cdBabyFile: 'fixtures/test-cdbaby.json',
        archiveFile: 'fixtures/test-archive.json',
        ownerArtist: 'river-road',
      });
    });
  });

  describe('normalizeTitle and toDisplayTitle', () => {
    it('normalizes titles for comparison ignoring punctuation, whitespace, and case', () => {
      expect(normalizeTitle("Don't Let Me Down")).toBe('dontletmedown');
      expect(normalizeTitle('Somebody’s Fool!')).toBe('somebodysfool');
    });

    it('formats titles into Title Case and restores contractions', () => {
      expect(toDisplayTitle('all my life')).toBe('All My Life');
      expect(toDisplayTitle('somebody s fool')).toBe("Somebody's Fool");
      expect(toDisplayTitle('don t stop')).toBe("Don't Stop");
      expect(toDisplayTitle('mr fate')).toBe('Mr. Fate');
    });
  });

  describe('BMI works parsing and rights provenance (#1228 review P1)', () => {
    it('preserves unknown writers when BMI table provides no writer/share columns (NO manufactured 100% share)', () => {
      const markdown = `
# BMI Account Overview
Writer Account: Test Songwriter FAKE-ACCT-999
IPI: FAKE-IPI-000000000

| Title | BMI work number | Alternate titles |
|---|---|---|
| ALL MY LIFE | TEST-BMI-001 | |
| BREAK OUT | TEST-BMI-002 | |
`;
      const works = parseBmiWorksMarkdown(markdown);
      expect(works).toHaveLength(2);
      expect(works[0]).toEqual({
        title: 'All My Life',
        bmiWorkNumber: 'TEST-BMI-001',
        writers: [], // Unverified details preserved as unknown
      });
      expect(works[1]).toEqual({
        title: 'Break Out',
        bmiWorkNumber: 'TEST-BMI-002',
        writers: [],
      });
    });

    it('parses verified co-written works with explicit shares and inline shares', () => {
      const markdown = `
| Title | BMI work number | Writers | Shares |
|---|---|---|---|
| CO-WRITTEN WORK | TEST-BMI-CW1 | Alice Songwriter, Bob CoWriter | 50%, 50% |
| INLINE SHARE WORK | TEST-BMI-CW2 | Carol Author (70%), Dave Contributor (30%) | |
| SINGLE WRITER FULL | TEST-BMI-CW3 | Eve Soloist | 100% |
`;
      const works = parseBmiWorksMarkdown(markdown);
      expect(works).toHaveLength(3);
      expect(works[0].writers).toEqual([
        { name: 'Alice Songwriter', share: 50 },
        { name: 'Bob CoWriter', share: 50 },
      ]);
      expect(works[1].writers).toEqual([
        { name: 'Carol Author', share: 70 },
        { name: 'Dave Contributor', share: 30 },
      ]);
      expect(works[2].writers).toEqual([
        { name: 'Eve Soloist', share: 100 },
      ]);
    });

    it('parses co-written works and single writers with missing shares leaving share undefined', () => {
      const markdown = `
| Title | BMI work number | Writers |
|---|---|---|
| MISSING SHARE CO-WRITE | TEST-BMI-CW4 | Frank Lyricist, Grace Composer |
| MISSING SHARE SOLO | TEST-BMI-CW5 | Heidi Melody |
`;
      const works = parseBmiWorksMarkdown(markdown);
      expect(works).toHaveLength(2);
      expect(works[0].writers).toEqual([
        { name: 'Frank Lyricist' },
        { name: 'Grace Composer' },
      ]);
      expect(works[0].writers[0].share).toBeUndefined();
      expect(works[0].writers[1].share).toBeUndefined();
      expect(works[1].writers).toEqual([
        { name: 'Heidi Melody' },
      ]);
      expect(works[1].writers[0].share).toBeUndefined();
    });

    it('preserves blank share positions when pairing shares with writers (#1228 review P2 regression)', () => {
      // Missing first share with known second share (must not shift Bob's 50% onto Alice)
      const resLeadingBlank = parseWriterCell('Alice Example; Bob Example', '; 50%');
      expect(resLeadingBlank).toEqual([
        { name: 'Alice Example' },
        { name: 'Bob Example', share: 50 },
      ]);
      expect(resLeadingBlank[0].share).toBeUndefined();
      expect(resLeadingBlank[1].share).toBe(50);

      // Missing middle share with known first and third shares
      const resMiddleBlank = parseWriterCell('Writer One; Writer Two; Writer Three', '25%; ; 75%');
      expect(resMiddleBlank).toEqual([
        { name: 'Writer One', share: 25 },
        { name: 'Writer Two' },
        { name: 'Writer Three', share: 75 },
      ]);
      expect(resMiddleBlank[1].share).toBeUndefined();
    });

    it('parseWriterCell handles empty text, semicolons, and various share formats', () => {
      expect(parseWriterCell('')).toEqual([]);
      expect(parseWriterCell('Sherman, Joshua; Doe, Jane', '60; 40')).toEqual([
        { name: 'Sherman, Joshua', share: 60 },
        { name: 'Doe, Jane', share: 40 },
      ]);
    });
  });

  describe('source validation and refusal (#1228 review P2)', () => {
    it('refuses missing BMI source file', () => {
      expect(() => resolveSources({
        apply: false,
        force: false,
        bmiFile: 'fixtures/nonexistent-bmi.md',
      })).toThrow('missing required BMI works source file');
    });

    it('refuses empty BMI source file', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('');
      expect(() => resolveSources({
        apply: false,
        force: false,
        bmiFile: 'fixtures/empty-bmi.md',
      })).toThrow('BMI works source file "fixtures/empty-bmi.md" is empty');
    });

    it('refuses BMI file with no recognized works table', () => {
      expect(() => validateBmiWorks([], 'fixtures/no-works.md')).toThrow('contains no recognized works');
    });

    it('refuses missing CD Baby releases file', () => {
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p).includes('bmi'));
      vi.spyOn(fs, 'readFileSync').mockReturnValue('| Title | BMI work number |\n| Song | 123 |');
      expect(() => resolveSources({
        apply: false,
        force: false,
        cdBabyFile: 'fixtures/nonexistent-cdbaby.json',
      })).toThrow('missing required CD Baby releases source file');
    });

    it('refuses empty or malformed CD Baby releases file', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockImplementation((p) => {
        if (String(p).includes('bmi')) return '| Title | BMI work number |\n| Song | 123 |';
        return 'not-json';
      });
      expect(() => resolveSources({
        apply: false,
        force: false,
        cdBabyFile: 'fixtures/malformed-cdbaby.json',
      })).toThrow('is not valid JSON');
    });

    it('refuses invalid CD Baby release shape', () => {
      expect(() => validateCdBabyReleases([{ invalid: true }], 'fixtures/bad-shape.json'))
        .toThrow('contains unrecognized release shape');
      expect(() => validateCdBabyReleases([{ release: 'R', artist: 'A', tracks: [] }], 'fixtures/bad.json'))
        .toThrow('contains unrecognized release shape');
      expect(() => validateCdBabyReleases([{ release: 'R', artist: 'A', tracks: [{ noTitle: true }] }], 'fixtures/bad.json'))
        .toThrow('contains track with missing title');
    });

    it('refuses missing, empty, or malformed music archive file', () => {
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => !String(p).includes('archive'));
      vi.spyOn(fs, 'readFileSync').mockImplementation((p) => {
        if (String(p).includes('bmi')) return '| Title | BMI work number |\n| Song | 123 |';
        return JSON.stringify([{ release: 'R', artist: 'A', tracks: [{ title: 'S' }] }]);
      });
      expect(() => resolveSources({
        apply: false,
        force: false,
        archiveFile: 'fixtures/nonexistent-archive.json',
      })).toThrow('missing required music archive source file');

      expect(() => validateArchiveSongs([], 'fixtures/bad.json')).toThrow('contains invalid or empty song records');
      expect(() => validateArchiveSongs([{ title: 'T', artist: 'A', category: 'invalid-cat' }], 'fixtures/bad.json'))
        .toThrow('contains unrecognized song shape');
    });

    it('resolves and parses all sources cleanly when valid fixtures are provided', () => {
      const bmiFixture = '| Title | BMI work number |\n| Break Out | TEST-BMI-FIX-01 |\n';
      const cdBabyFixture = JSON.stringify([
        {
          release: 'Solo Acoustic',
          artist: 'Josh Sherman',
          tracks: [{ title: 'Break Out', isrc: 'TEST-ISRC-01' }],
        },
      ]);
      const archiveFixture = JSON.stringify([
        {
          title: 'Break Out',
          artist: 'Josh Sherman',
          category: 'original',
          album: 'Solo Acoustic',
          url: 'https://example.invalid/song.mp3',
        },
      ]);

      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockImplementation((p) => {
        const pathStr = String(p);
        if (pathStr.includes('bmi')) return bmiFixture;
        if (pathStr.includes('cdbaby')) return cdBabyFixture;
        return archiveFixture;
      });

      const sources = resolveSources({
        apply: false,
        force: false,
        bmiFile: 'fixtures/bmi.md',
        cdBabyFile: 'fixtures/cdbaby.json',
        archiveFile: 'fixtures/archive.json',
      });

      expect(sources.bmiWorks).toHaveLength(1);
      expect(sources.cdBabyReleases).toHaveLength(1);
      expect(sources.archiveSongs).toHaveLength(1);

      // Another artist's import reads the same three files once each one is named.
      expect(resolveSources({
        apply: false,
        force: false,
        ownerArtist: 'river-road',
        bmiFile: 'fixtures/bmi.md',
        cdBabyFile: 'fixtures/cdbaby.json',
        archiveFile: 'fixtures/archive.json',
      })).toEqual(sources);
    });

    it('refuses another artist\'s import with missing or partial source files before reading or writing anything', async () => {
      const exists = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      const read = vi.spyOn(fs, 'readFileSync');
      const connect = vi.spyOn(mongoose, 'connect');
      // Settings that point at the duo's files do not count as naming another artist's.
      for (const name of ['BMI_WORKS_FILE', 'CDBABY_RELEASES_FILE', 'SONG_ARCHIVE_FILE']) vi.stubEnv(name, 'fixtures/duo-source');
      const safeUri = ['mongodb:', '//127.0.0.1:27017/web-jam-test'].join('');
      const bmi = ['--bmi-file', 'fixtures/river-bmi.md'];
      const cdBaby = ['--cdbaby-file', 'fixtures/river-cdbaby.json'];
      const archive = ['--archive-file', 'fixtures/river-archive.json'];

      for (const [named, missing] of [
        [[], '--bmi-file, --cdbaby-file, --archive-file'],
        [bmi, '--cdbaby-file, --archive-file'],
        [[...cdBaby, ...archive], '--bmi-file'],
        [[...bmi, ...archive], '--cdbaby-file'],
        [[...bmi, ...cdBaby], '--archive-file'],
        [[...bmi, ...cdBaby, '--archive-file', ''], '--archive-file'],
      ] as [string[], string][]) {
        await expect(run(['--apply', '--owner-artist', 'river-road', ...named], safeUri))
          .rejects.toThrow(`Refusing to run: importing for "river-road" needs its own source files. Missing ${missing}.`);
      }
      expect(exists).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    });

    it('refuses a blank performer in the CD Baby releases or music archive', () => {
      expect(() => validateCdBabyReleases([{ release: 'R', artist: '  ', tracks: [{ title: 'S' }] }], 'test.json'))
        .toThrow('unrecognized release shape');
      expect(() => validateArchiveSongs([{ title: 'S', artist: '  ', category: 'original' }], 'test.json'))
        .toThrow('unrecognized song shape');
    });
  });

  describe('recording enrichment and conflict detection (#1228 review P2)', () => {
    it('isRecordingMatch matches by ISRC, URL, or release + artist', () => {
      expect(isRecordingMatch({ isrc: 'US-123' }, { isrc: 'us-123' })).toBe(true);
      expect(isRecordingMatch({ url: 'https://a.com/1' }, { url: 'https://a.com/1' })).toBe(true);
      expect(isRecordingMatch(
        { release: 'Solo Acoustic', artist: 'Josh Sherman' },
        { release: 'solo acoustic', artist: 'josh sherman' },
      )).toBe(true);
      expect(isRecordingMatch(
        { release: 'Album A', artist: 'Artist A' },
        { release: 'Album B', artist: 'Artist A' },
      )).toBe(false);
    });

    it('enriches matching recording with missing fields (e.g. attaching archive URL to CD Baby release)', () => {
      const cdBabyRec: SongRecording = {
        release: 'Solo Acoustic',
        artist: 'Josh Sherman',
        isrc: 'TEST-ISRC-01',
        year: 2001,
      };
      const archiveRec: SongRecording = {
        release: 'Solo Acoustic',
        artist: 'Josh Sherman',
        url: 'https://example.invalid/break-out.mp3',
        year: 2001,
      };

      const result = enrichRecording(cdBabyRec, archiveRec);
      expect(result.modified).toBe(true);
      expect(cdBabyRec.url).toBe('https://example.invalid/break-out.mp3');
      expect(cdBabyRec.isrc).toBe('TEST-ISRC-01');
    });

    it('detects conflicting ISRC, URL, or release and reports conflict', () => {
      const rec1: SongRecording = {
        release: 'Solo Acoustic',
        artist: 'Josh Sherman',
        isrc: 'TEST-ISRC-01',
      };
      const rec2: SongRecording = {
        release: 'Solo Acoustic',
        artist: 'Josh Sherman',
        isrc: 'TEST-ISRC-02',
      };

      const result = enrichRecording(rec1, rec2);
      expect(result.modified).toBe(false);
      expect(result.conflict).toContain('Conflicting ISRC');
    });

    it('mergeRecordingsList enriches existing database recording when incoming source provides ISRC', () => {
      const existingInDb: SongRecording[] = [
        { release: 'Solo Acoustic', artist: 'Josh Sherman', url: 'https://example.invalid/song.mp3' },
      ];
      const incomingFromSource: SongRecording[] = [
        { release: 'Solo Acoustic', artist: 'Josh Sherman', isrc: 'TEST-ISRC-99' },
      ];

      const merged = mergeRecordingsList(existingInDb, incomingFromSource, 'Break Out');
      expect(merged).not.toBeNull();
      expect(merged).toHaveLength(1);
      expect(merged![0].isrc).toBe('TEST-ISRC-99');
      expect(merged![0].url).toBe('https://example.invalid/song.mp3');
    });

    it('mergeRecordingsList throws error when conflicting identifiers are detected', () => {
      const existingInDb: SongRecording[] = [
        { release: 'Solo Acoustic', artist: 'Josh Sherman', isrc: 'ISRC-AAA' },
      ];
      const incoming: SongRecording[] = [
        { release: 'Solo Acoustic', artist: 'Josh Sherman', isrc: 'ISRC-BBB' },
      ];

      expect(() => mergeRecordingsList(existingInDb, incoming, 'Conflicted Song'))
        .toThrow('Cannot merge recordings for song "Conflicted Song": Conflicting ISRC');
    });
  });

  describe('repeat imports over a documented catalog (#1323)', () => {
    const documented = {
      _id: 'recording-1', release: 'Fictional Live', artist: 'Fictional Duo', isrc: 'TEST-ISRC-01', take: 'First set',
      performers: [{ name: 'Person A', roles: ['guitar'] }], performerAgreements: [{ performer: 'Person A', version: '1', document: 'TEST-AGREEMENT' }],
      generativeAi: { status: 'none' },
      livePerformance: { gigId: 'gig-1', venue: 'Fictional Venue', sourceFiles: [{ file: 'TEST-FILE.wav', start: '00:01:00', end: '00:04:00' }] },
    };
    const secondTake = { _id: 'recording-2', release: 'Fictional Live', artist: 'Fictional Duo', take: 'Second set' };
    const source: SongCatalogDoc = {
      title: 'Fictional Song', artist: 'Fictional Duo', category: 'original', writers: [{ name: 'Source Writer', share: 100 }],
      recordings: [{ release: 'Fictional Live', artist: 'Fictional Duo', isrc: 'TEST-ISRC-01', year: 2020 }],
    };
    const storeOf = (songs: Record<string, unknown>[]): CatalogStore => ({
      find: () => ({ toArray: () => Promise.resolve(songs) }),
      findOne: () => Promise.resolve(null),
      updateOne: (filter, update) => {
        const song = songs.find((s) => s._id === filter._id);
        Object.assign(song!, update.$set);
        return Promise.resolve({ acknowledged: true, matchedCount: 1 });
      },
      insertOne: (doc) => {
        songs.push({ _id: `song-${songs.length + 1}`, ...doc });
        return Promise.resolve({ acknowledged: true });
      },
      countDocuments: () => Promise.resolve(songs.length),
    });

    it('adds missing source facts once and keeps ids, credits, agreements, disclosures and agreed shares', async () => {
      const writers = [{ name: 'Person A', contribution: 'music', share: 60 }, { name: 'Person B', contribution: 'lyrics', share: 40 }];
      const songs: Record<string, unknown>[] = [{
        _id: 'song-1', title: 'Fictional Song', writers, splitSheets: [{ version: '1', document: 'TEST-SPLIT' }], recordings: [documented, secondTake],
      }];
      const store = storeOf(songs);
      expect(await executeCatalogSync(store, [source], true, vi.fn())).toMatchObject({ updated: 1 });
      const afterFirst = structuredClone(songs);
      expect(songs[0]).toMatchObject({ writers, splitSheets: [{ version: '1', document: 'TEST-SPLIT' }] });
      expect(songs[0].recordings).toEqual([{ ...documented, year: 2020 }, secondTake]);
      expect(await executeCatalogSync(store, [source], true, vi.fn())).toMatchObject({ updated: 0, unchanged: 1 });
      expect(songs).toEqual(afterFirst);
    });

    it('matches by ISRC or URL before release and artist', () => {
      const takes: SongRecording[] = [secondTake, documented, { ...secondTake, _id: 'recording-3', url: 'https://example.invalid/3' }];
      const incoming = { release: 'Fictional Live', artist: 'Fictional Duo' };
      expect(findRecordingMatch(takes, { ...incoming, isrc: 'test-isrc-01' }, 'Fictional Song')?._id).toBe('recording-1');
      expect(findRecordingMatch(takes, { ...incoming, url: 'https://example.invalid/3' }, 'Fictional Song')?._id).toBe('recording-3');
      expect(findRecordingMatch(takes, { release: 'Other', artist: 'Fictional Duo' }, 'Fictional Song')).toBeUndefined();
    });

    it('refuses a source record that fits several takes, before writing anything', async () => {
      const songs: Record<string, unknown>[] = [{ _id: 'song-1', title: 'Fictional Song', recordings: [documented, secondTake] }];
      const untouched = structuredClone(songs);
      const vague = { ...source, recordings: [{ release: 'Fictional Live', artist: 'Fictional Duo' }] };
      await expect(executeCatalogSync(storeOf(songs), [vague], true, vi.fn()))
        .rejects.toThrow('2 recordings share release "Fictional Live" and artist "Fictional Duo"');
      expect(songs).toEqual(untouched);
    });

    it('gives new and older recordings an id once', async () => {
      const songs: Record<string, unknown>[] = [{
        _id: 'song-1', title: 'Fictional Song', writers: source.writers, recordings: [{ ...source.recordings[0] }],
      }];
      const store = storeOf(songs);
      const catalog = [source, { ...source, title: 'Fictional New Song' }];
      await executeCatalogSync(store, catalog, true, vi.fn());
      const ids = songs.map((s) => String((s.recordings as SongRecording[])[0]._id));
      expect(new Set(ids).size).toBe(2);
      expect(ids).not.toContain('undefined');
      expect(await executeCatalogSync(store, catalog, true, vi.fn())).toMatchObject({ inserted: 0, updated: 0, unchanged: 2 });
      expect(songs.map((s) => String((s.recordings as SongRecording[])[0]._id))).toEqual(ids);
    });
  });

  describe('assembleCatalog', () => {
    it('enriches CD Baby recording with archive audio URL on initial catalog assembly', () => {
      const catalog = assembleCatalog({
        bmiWorks: [
          {
            title: 'Break Out',
            bmiWorkNumber: 'TEST-BMI-01',
            writers: [{ name: 'Joshua Victor Sherman', share: 100 }],
          },
        ],
        cdBabyReleases: [
          {
            release: 'Solo Acoustic',
            artist: 'Josh Sherman',
            year: 2001,
            tracks: [{ title: 'Break Out', isrc: 'TEST-ISRC-01' }],
          },
        ],
        archiveSongs: [
          {
            title: 'Break Out',
            artist: 'Josh Sherman',
            category: 'original',
            album: 'Solo Acoustic',
            url: 'https://example.invalid/break-out.mp3',
            year: 2001,
          },
        ],
      });

      expect(catalog).toHaveLength(1);
      const song = catalog[0];
      expect(song.title).toBe('Break Out');
      expect(song.bmiWorkNumber).toBe('TEST-BMI-01');
      expect(song.writers).toEqual([{ name: 'Joshua Victor Sherman', share: 100 }]);
      expect(song.url).toBe('https://example.invalid/break-out.mp3');
      expect(song.recordings).toHaveLength(1);
      expect(song.recordings[0]).toEqual({
        release: 'Solo Acoustic',
        artist: 'Josh Sherman',
        isrc: 'TEST-ISRC-01',
        url: 'https://example.invalid/break-out.mp3',
        year: 2001,
      });
    });

    it('INVARIANT: website artist or CD Baby performer is NEVER added to writers', () => {
      const catalog = assembleCatalog({
        cdBabyReleases: [
          {
            release: 'Band Live',
            artist: 'The Test Duo Band',
            year: 2005,
            tracks: [{ title: 'Unrecorded Band Jam' }],
          },
        ],
        archiveSongs: [
          {
            title: 'Cover Song',
            artist: 'Famous Cover Band',
            composer: 'Famous Original Artist',
            category: 'pub',
            url: 'https://example.invalid/cover.mp3',
          },
        ],
      });

      expect(catalog).toHaveLength(2);
      for (const song of catalog) {
        expect(song.writers).toEqual([]);
      }
    });

    it('handles unrecorded BMI works leaving url omitted for sparse index safety', () => {
      const catalog = assembleCatalog({
        bmiWorks: [
          {
            title: 'Unrecorded Original',
            bmiWorkNumber: 'TEST-BMI-99',
            writers: [{ name: 'Joshua Victor Sherman', share: 100 }],
          },
        ],
      });

      expect(catalog).toHaveLength(1);
      const song = catalog[0];
      expect(song.title).toBe('Unrecorded Original');
      expect(song.url).toBeUndefined();
      expect(song.recordings).toEqual([]);
      expect(song.artist).toBe('Josh Sherman');
    });

    it('credits BMI works to the performer the other sources supply, not to Josh', () => {
      const work = (title: string) => ({ title, bmiWorkNumber: `TEST-BMI-${title}`, writers: [{ name: 'Fictional Writer', share: 100 }] });
      const sources = {
        bmiWorks: [work('Both'), work('Released'), work('Guest Track'), work('Archived'), work('Unrecorded')],
        cdBabyReleases: [{
          release: 'River Songs',
          artist: 'River Road',
          tracks: [{ title: 'Both' }, { title: 'Released' }, { title: 'Guest Track', artist: 'River Road feat. A Guest' }],
        }],
        archiveSongs: [
          { title: 'Both', artist: 'River Road', category: 'original' as const, album: 'River Songs' },
          { title: 'Archived', artist: 'River Road', category: 'original' as const },
          // An archive entry with no recording is the explicit credit for a song not recorded yet.
          { title: 'Unrecorded', artist: 'River Road', category: 'original' as const },
        ],
      };
      for (const owner of ['river-road', 'jammusic']) {
        const catalog = assembleCatalog(sources, owner);
        expect(Object.fromEntries(catalog.map((song) => [song.title, song.artist]))).toEqual({
          Both: 'River Road',
          Released: 'River Road',
          'Guest Track': 'River Road feat. A Guest',
          Archived: 'River Road',
          Unrecorded: 'River Road',
        });
        for (const song of catalog) {
          expect(song.ownerArtist).toBe(owner);
          expect(song.writers).toEqual([{ name: 'Fictional Writer', share: 100 }]);
        }
      }
    });

    it('refuses another artist\'s BMI work that no source credits to a performer', () => {
      expect(() => assembleCatalog({
        bmiWorks: [
          { title: 'Credited', bmiWorkNumber: 'TEST-BMI-01', writers: [] },
          { title: 'Nobody Credited', bmiWorkNumber: 'TEST-BMI-02', writers: [{ name: 'Fictional Writer', share: 100 }] },
        ],
        archiveSongs: [{ title: 'Credited', artist: 'River Road', category: 'original' }],
      }, 'river-road')).toThrow('Refusing to run: no performance credit for "Nobody Credited" in the "river-road" catalog.');
    });
  });

  describe('dry run and idempotent apply sync with outcome verification (#1228 review P2)', () => {
    it('dry run reports planned operations without modifying store, apply persists and verifies counts, re-run is idempotent', async () => {
      const storeData: SongCatalogDoc[] = [
        {
          _id: 'existing-id-1',
          title: 'Existing Song',
          artist: 'Josh Sherman',
          category: 'original',
          writers: [],
          recordings: [{ release: 'Live Vol 1', artist: 'Josh Sherman' }],
        },
      ];

      const catalog: SongCatalogDoc[] = [
        {
          title: 'Existing Song',
          artist: 'Josh Sherman',
          category: 'original',
          bmiWorkNumber: 'TEST-BMI-EX1',
          writers: [{ name: 'Joshua Victor Sherman', share: 100 }],
          recordings: [{ release: 'Live Vol 1', artist: 'Josh Sherman', isrc: 'TEST-ISRC-EX1' }],
        },
        {
          title: 'Brand New Song',
          artist: 'Josh Sherman',
          category: 'original',
          bmiWorkNumber: 'TEST-BMI-NEW',
          writers: [{ name: 'Joshua Victor Sherman', share: 100 }],
          recordings: [],
        },
      ];

      const store: CatalogStore = {
        find: () => ({
          toArray: () => Promise.resolve(structuredClone(storeData) as unknown as Record<string, unknown>[]),
        }),
        findOne: (filter: Record<string, unknown>) => {
          const match = storeData.find((d) => d._id === filter._id);
          return Promise.resolve(match ? (structuredClone(match) as unknown as Record<string, unknown>) : null);
        },
        updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          const match = storeData.find((d) => d._id === filter._id);
          if (match && update.$set) {
            Object.assign(match, update.$set);
            return Promise.resolve({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
          }
          return Promise.resolve({ acknowledged: true, matchedCount: 0, modifiedCount: 0 });
        },
        insertOne: (doc: Record<string, unknown>) => {
          const newDoc = { _id: `id-${storeData.length + 1}`, ...doc } as unknown as SongCatalogDoc;
          storeData.push(newDoc);
          return Promise.resolve({ acknowledged: true, insertedId: newDoc._id });
        },
        countDocuments: () => Promise.resolve(storeData.length),
      };

      const log = vi.fn();

      // 1. Dry run
      const dryResult = await executeCatalogSync(store, catalog, false, log);
      expect(dryResult.plannedInserts).toBe(1);
      expect(dryResult.plannedUpdates).toBe(1);
      expect(dryResult.inserted).toBe(0);
      expect(dryResult.updated).toBe(0);
      expect(storeData).toHaveLength(1);
      expect(storeData[0].bmiWorkNumber).toBeUndefined();

      // 2. Apply run
      const applyResult = await executeCatalogSync(store, catalog, true, log);
      expect(applyResult.inserted).toBe(1);
      expect(applyResult.updated).toBe(1);
      expect(storeData).toHaveLength(2);
      expect(storeData[0].bmiWorkNumber).toBe('TEST-BMI-EX1');
      expect(storeData[0].writers).toEqual([{ name: 'Joshua Victor Sherman', share: 100 }]);
      expect(storeData[0].recordings[0].isrc).toBe('TEST-ISRC-EX1'); // Enriched recording
      expect(storeData[1].title).toBe('Brand New Song');
      expect(storeData[1].url).toBeUndefined(); // Sparse uniqueness

      // 3. Second apply run (idempotent)
      const secondApply = await executeCatalogSync(store, catalog, true, log);
      expect(secondApply.inserted).toBe(0);
      expect(secondApply.updated).toBe(0);
      expect(secondApply.unchanged).toBe(2);
      expect(storeData).toHaveLength(2);
    });

    it('refuses completion when update matches 0 documents (zero-match-update regression)', async () => {
      const store: CatalogStore = {
        find: () => ({
          toArray: () => Promise.resolve([{ _id: 'doc-1', title: 'Song', writers: [] }]),
        }),
        findOne: () => Promise.resolve(null),
        updateOne: () => Promise.resolve({ acknowledged: true, matchedCount: 0, modifiedCount: 0 }),
        insertOne: () => Promise.resolve({ acknowledged: true }),
        countDocuments: () => Promise.resolve(1),
      };

      const catalog: SongCatalogDoc[] = [
        {
          title: 'Song',
          artist: 'Josh Sherman',
          category: 'original',
          writers: [{ name: 'Verified Writer', share: 100 }],
          recordings: [],
        },
      ];

      await expect(executeCatalogSync(store, catalog, true, vi.fn()))
        .rejects.toThrow('update matched 0 documents');
    });

    it('refuses completion when final collection count does not match starting count + planned inserts (count-mismatch regression)', async () => {
      let callCount = 0;
      const store: CatalogStore = {
        find: () => ({ toArray: () => Promise.resolve([]) }),
        findOne: () => Promise.resolve(null),
        updateOne: () => Promise.resolve({ acknowledged: true, matchedCount: 1 }),
        insertOne: () => Promise.resolve({ acknowledged: true, insertedId: '1' }),
        countDocuments: () => {
          callCount += 1;
          // First call: startCount = 0. Second call: finalTotal = 0 (simulating failed insert or unreflected write)
          return Promise.resolve(0);
        },
      };

      const catalog: SongCatalogDoc[] = [
        {
          title: 'New Song',
          artist: 'Josh Sherman',
          category: 'original',
          writers: [],
          recordings: [],
        },
      ];

      await expect(executeCatalogSync(store, catalog, true, vi.fn()))
        .rejects.toThrow('Apply verification mismatch: starting count was 0, planned 1 inserts, expected final count 1, but collection count is 0');
    });

    it('refuses completion when insert is not acknowledged', async () => {
      const store: CatalogStore = {
        find: () => ({ toArray: () => Promise.resolve([]) }),
        findOne: () => Promise.resolve(null),
        updateOne: () => Promise.resolve({ acknowledged: true }),
        insertOne: () => Promise.resolve({ acknowledged: false }),
        countDocuments: () => Promise.resolve(0),
      };

      const catalog: SongCatalogDoc[] = [
        {
          title: 'Unacknowledged Song',
          artist: 'Josh Sherman',
          category: 'original',
          writers: [],
          recordings: [],
        },
      ];

      await expect(executeCatalogSync(store, catalog, true, vi.fn()))
        .rejects.toThrow('insert not acknowledged');
    });

    it('scopes catalog matching and writes to target ownerArtist with identical titles across owners', async () => {
      const findFilters: Record<string, unknown>[] = [];
      const updateFilters: Record<string, unknown>[] = [];
      const storeData: Record<string, unknown>[] = [
        // Legacy ownerless jammusic song
        {
          _id: 'jam-legacy-1',
          title: 'Shared Title',
          artist: 'Josh & Maria Sherman',
          category: 'original',
          writers: [],
          recordings: [],
        },
        // Another artist's song carrying the EXACT same title and a URL
        {
          _id: 'river-song-1',
          title: 'Shared Title',
          artist: 'River Road',
          ownerArtist: 'river-road',
          category: 'original',
          url: 'https://example.invalid/river-shared.mp3',
          writers: [{ name: 'River Writer', share: 100 }],
          recordings: [{ _id: 'rec-river', release: 'River EP', artist: 'River Road' }],
        },
      ];

      const matchesOwnerFilter = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        if (filter._id !== undefined && doc._id !== filter._id) return false;
        if (typeof filter.ownerArtist === 'string') return doc.ownerArtist === filter.ownerArtist;
        if (Array.isArray(filter.$or)) {
          return filter.$or.some((clause) => {
            const c = clause as Record<string, unknown>;
            if (typeof c.ownerArtist === 'string') return doc.ownerArtist === c.ownerArtist;
            if (c.ownerArtist === null) return doc.ownerArtist === null;
            if (c.ownerArtist && typeof c.ownerArtist === 'object' && '$exists' in c.ownerArtist) {
              return !('ownerArtist' in doc);
            }
            return false;
          });
        }
        return true;
      };

      const store: CatalogStore = {
        find: (filter) => {
          findFilters.push(filter);
          return {
            toArray: () => Promise.resolve(structuredClone(storeData.filter((d) => matchesOwnerFilter(d, filter)))),
          };
        },
        findOne: (filter) => {
          const match = storeData.find((d) => matchesOwnerFilter(d, filter));
          return Promise.resolve(match ? structuredClone(match) : null);
        },
        updateOne: (filter, update) => {
          updateFilters.push(filter);
          const match = storeData.find((d) => matchesOwnerFilter(d, filter));
          if (match && update.$set) {
            Object.assign(match, update.$set);
            return Promise.resolve({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
          }
          return Promise.resolve({ acknowledged: true, matchedCount: 0, modifiedCount: 0 });
        },
        insertOne: (doc) => {
          const newDoc = { _id: `id-${storeData.length + 1}`, ...doc };
          storeData.push(newDoc);
          return Promise.resolve({ acknowledged: true, insertedId: newDoc._id });
        },
        countDocuments: (filter) => Promise.resolve(storeData.filter((d) => matchesOwnerFilter(d, filter)).length),
      };

      // 1. Default jammusic sync updates legacy ownerless song + inserts new jammusic song; river-road is untouched!
      const jamCatalog: SongCatalogDoc[] = [
        {
          title: 'Shared Title',
          artist: 'Josh & Maria Sherman',
          category: 'original',
          bmiWorkNumber: 'TEST-BMI-JAM',
          writers: [{ name: 'Duo Writer', share: 100 }],
          recordings: [{ release: 'Duo Live', artist: 'Josh & Maria Sherman' }],
        },
        {
          title: 'Only In Duo Catalog',
          artist: 'Josh & Maria Sherman',
          category: 'original',
          writers: [],
          recordings: [],
        },
      ];
      const jamRes = await executeCatalogSync(store, jamCatalog, true, vi.fn());
      expect(jamRes).toMatchObject({ inserted: 1, updated: 1, unchanged: 0 });
      expect(findFilters[0]).toEqual({
        $or: [{ ownerArtist: { $exists: false } }, { ownerArtist: null }, { ownerArtist: 'jammusic' }],
      });
      expect(updateFilters[0]).toEqual({
        _id: 'jam-legacy-1',
        $or: [{ ownerArtist: { $exists: false } }, { ownerArtist: null }, { ownerArtist: 'jammusic' }],
      });
      expect(storeData.find((d) => d._id === 'jam-legacy-1')).toMatchObject({
        bmiWorkNumber: 'TEST-BMI-JAM',
        writers: [{ name: 'Duo Writer', share: 100 }],
      });
      expect(storeData.find((d) => d.title === 'Only In Duo Catalog')).toMatchObject({ ownerArtist: 'jammusic' });
      // river-road's song with the identical title keeps its own writers and recordings untouched!
      expect(storeData.find((d) => d._id === 'river-song-1')).toMatchObject({
        ownerArtist: 'river-road',
        writers: [{ name: 'River Writer', share: 100 }],
      });
      expect(storeData.find((d) => d._id === 'river-song-1')?.bmiWorkNumber).toBeUndefined();

      // 2. Scoped river-road sync updates ONLY river-road and refuses invalid slugs
      const riverCatalog: SongCatalogDoc[] = [
        {
          title: 'Shared Title',
          artist: 'River Road',
          category: 'original',
          bmiWorkNumber: 'TEST-BMI-RIVER',
          writers: [{ name: 'River Writer', share: 100 }],
          recordings: [],
        },
      ];
      const riverRes = await executeCatalogSync(store, riverCatalog, true, vi.fn(), 'River-Road');
      expect(riverRes).toMatchObject({ inserted: 0, updated: 1, unchanged: 0 });
      expect(updateFilters[1]).toEqual({ _id: 'river-song-1', ownerArtist: 'river-road' });
      expect(storeData.find((d) => d._id === 'river-song-1')?.bmiWorkNumber).toBe('TEST-BMI-RIVER');
      expect(storeData.find((d) => d._id === 'jam-legacy-1')?.bmiWorkNumber).toBe('TEST-BMI-JAM');

      await expect(executeCatalogSync(store, riverCatalog, false, vi.fn(), 'Bad Slug!'))
        .rejects.toThrow('Invalid target ownerArtist slug');
    });

    it.each([
      ['a new song', []],
      ['a saved song', [{ _id: 'tim-1', title: 'Shared Link', artist: 'Tim', ownerArtist: 'tim', category: 'original' }]],
    ])('refuses to give %s a link another artist already uses, in the dry run and before any write', async (_case, ownSongs) => {
      const link = 'https://example.invalid/shared-link.mp3';
      const songs: Record<string, unknown>[] = [
        ...ownSongs, { _id: 'duo-1', title: 'Duo Song', artist: 'Josh & Maria Sherman', category: 'original', url: link },
      ];
      const insertOne = vi.fn(() => Promise.resolve({ acknowledged: true }));
      const updateOne = vi.fn(() => Promise.resolve({ acknowledged: true, matchedCount: 1 }));
      const store: CatalogStore = {
        find: (filter) => ({
          toArray: () => Promise.resolve(songs.filter((song) => (filter.url
            ? (filter.url as { $in: unknown[] }).$in.includes(song.url)
            : song.ownerArtist === filter.ownerArtist))),
        }),
        findOne: () => Promise.resolve(null),
        updateOne,
        insertOne,
        countDocuments: () => Promise.resolve(ownSongs.length),
      };
      const song = { artist: 'Tim', category: 'original' as const, writers: [], recordings: [] };
      const catalog: SongCatalogDoc[] = [
        { ...song, title: 'Unrelated First Song', url: 'https://example.invalid/first.mp3' },
        { ...song, title: 'Shared Link', url: link },
      ];
      for (const apply of [false, true]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(executeCatalogSync(store, catalog, apply, vi.fn(), 'tim'))
          .rejects.toThrow(`another artist's song already uses the link of "Shared Link" (${link})`);
      }
      expect(insertOne).not.toHaveBeenCalled();
      expect(updateOne).not.toHaveBeenCalled();
    });

    it('rejects missing/empty --owner-artist CLI values and conflicting catalog item owners before writes', async () => {
      // Missing, trailing, empty, flag-like, invalid, or conflicting --owner-artist values fail closed.
      for (const badArgv of [
        ['--apply', '--owner-artist'],
        ['--owner-artist', '--apply'],
        ['--owner-artist', ''],
        ['--owner-artist', '   '],
        ['--owner-artist='],
        ['--owner-artist=   '],
        ['--owner-artist', 'Bad Slug!'],
        ['--owner-artist', 'river-road', '--owner-artist', 'tim'],
      ]) {
        expect(() => parseCliArgs(badArgv)).toThrow();
      }
      expect(parseCliArgs(['--apply']).ownerArtist).toBeUndefined();
      expect(parseCliArgs(['--owner-artist', 'River-Road']).ownerArtist).toBe('river-road');
      expect(parseCliArgs(['--owner-artist=River-Road']).ownerArtist).toBe('river-road');

      const find = vi.fn(() => ({ toArray: () => Promise.resolve([]) }));
      const insertOne = vi.fn(() => Promise.resolve({ acknowledged: true, insertedId: '1' }));
      const updateOne = vi.fn(() => Promise.resolve({ acknowledged: true, matchedCount: 1 }));
      const store: CatalogStore = {
        find,
        findOne: vi.fn(() => Promise.resolve(null)),
        updateOne,
        insertOne,
        countDocuments: vi.fn(() => Promise.resolve(0)),
      };

      const riverAssembled = assembleCatalog({
        archiveSongs: [{ title: 'River Track', artist: 'River Road', category: 'original' }],
      }, 'river-road');
      expect(riverAssembled[0].ownerArtist).toBe('river-road');

      // Explicit empty ownerArtist is refused rather than defaulting to jammusic.
      await expect(executeCatalogSync(store, riverAssembled, true, vi.fn(), ''))
        .rejects.toThrow('Invalid target ownerArtist slug');
      await expect(planCatalogSync(store, riverAssembled, '   '))
        .rejects.toThrow('Invalid target ownerArtist slug');

      // Passing a river-road catalog to the default sync (omitted ownerArtist) or a mismatched target is refused before writes.
      await expect(executeCatalogSync(store, riverAssembled, true, vi.fn()))
        .rejects.toThrow('conflicts with target ownerArtist "jammusic"');
      await expect(planCatalogSync(store, riverAssembled, 'tim'))
        .rejects.toThrow('conflicts with target ownerArtist "tim"');

      expect(find).not.toHaveBeenCalled();
      expect(insertOne).not.toHaveBeenCalled();
      expect(updateOne).not.toHaveBeenCalled();

      // Matching explicit target succeeds.
      const res = await executeCatalogSync(store, riverAssembled, false, vi.fn(), 'River-Road');
      expect(res.plannedInserts).toBe(1);
    });
  });

  describe('run() error handling and safe execution', () => {
    it('refuses to run against non-safe target database', async () => {
      const connect = vi.spyOn(mongoose, 'connect');
      const prodUri = ['mongodb', '+srv:', '//prod.example.invalid/release'].join('');
      await expect(run([], prodUri)).rejects.toThrow('Refusing: target database');
      expect(connect).not.toHaveBeenCalled();
    });

    it('disconnects mongoose even when connect fails', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockImplementation((p) => {
        const pathStr = String(p);
        if (pathStr.includes('bmi')) return '| Title | BMI work number |\n| S | 1 |';
        if (pathStr.includes('cdbaby') || pathStr.includes('cd-baby')) {
          return JSON.stringify([{ release: 'R', artist: 'A', tracks: [{ title: 'S' }] }]);
        }
        return JSON.stringify([{ title: 'S', artist: 'A', category: 'original' }]);
      });
      vi.spyOn(mongoose, 'connect').mockRejectedValue(new Error('Mongo network timeout'));
      const disconnect = vi.spyOn(mongoose, 'disconnect').mockResolvedValue(undefined);
      const safeUri = ['mongodb:', '//127.0.0.1:27017/web-jam-test'].join('');

      await expect(run([], safeUri)).rejects.toThrow('Mongo network timeout');
      expect(disconnect).toHaveBeenCalled();
    });
  });
});
