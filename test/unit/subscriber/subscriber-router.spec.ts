import { vi } from 'vitest';
import app from '#src/index.js';
import authUtils from '#src/auth/authUtils.js';
import { sendMail, type MailInput } from '#src/lib/mailer.js';
import subscribers from '#src/model/subscriber/subscriber-facade.js';
import { audienceFor, type SubscriberDoc, type Topic } from '#src/model/subscriber/subscriber-topics.js';
import userModel from '#src/model/user/user-facade.js';
import request, { type ApiResponse } from '../../helpers/api.js';

vi.mock('#src/lib/mailer.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('#src/lib/mailer.js')>(),
  sendMail: vi.fn(() => Promise.resolve({ messageId: 'fake' })),
}));

interface HistoryEntry { at: Date; action: string; topics?: Topic[]; frequency?: string; source?: string; requestedAt?: Date }
type Fan = SubscriberDoc & { history?: HistoryEntry[] };

const ACK = 'Almost there — check your email to confirm your subscription';
const FAN = 'fan@example.test';
const DAY = 24 * 60 * 60 * 1000;

describe('Subscribers (database-backed)', () => {
  let adminToken = '';

  const mails = (): MailInput[] => vi.mocked(sendMail).mock.calls.map(([mail]) => mail);
  const lastMail = (): MailInput => mails()[mails().length - 1];
  const linkToken = (mail = lastMail()): string => /confirm\?token=([\w-]+)/.exec(mail.html)?.[1] ?? '';
  const fan = async (email = FAN): Promise<Fan> => await subscribers.findOne({ email }) as unknown as Fan;
  const count = (): Promise<number> => subscribers.Schema.countDocuments({});
  const signUp = async (body: Record<string, unknown>): Promise<ApiResponse> => request(app).post('/subscriber').send(body);
  const openLink = async (token = linkToken()): Promise<ApiResponse> => request(app).get(`/subscriber/confirm?token=${token}`);
  const unsubscribe = async (token = ''): Promise<ApiResponse> => request(app).get(`/subscriber/unsubscribe?token=${token}`);
  const audience = async (topic: Topic): Promise<string[]> => (
    await subscribers.find(audienceFor(topic)) as unknown as Fan[]).map((doc) => doc.email).sort();
  // Writes a record exactly as given, without the schema, the way older code stored it.
  const store = async (doc: Record<string, unknown>): Promise<void> => {
    await subscribers.Schema.collection.insertOne({ channels: { email: true, sms: false }, createdAt: new Date('2026-07-01'), ...doc });
  };
  const age = async (ms: number, email = FAN): Promise<void> => {
    const doc = await fan(email);
    const earlier = (date?: Date): Date => new Date((date?.getTime() ?? 0) - ms);
    await subscribers.Schema.collection.updateOne({ email }, {
      $set: {
        'pendingRequest.requestedAt': earlier(doc.pendingRequest?.requestedAt),
        'pendingRequest.expiresAt': earlier(doc.pendingRequest?.expiresAt),
      },
    });
  };
  const confirmed = async (body: Record<string, unknown>): Promise<Fan> => {
    await signUp({ email: FAN, ...body });
    await openLink();
    return fan();
  };
  const admin = async (method: 'post' | 'put' | 'delete', path: string, body: Record<string, unknown> = {}): Promise<ApiResponse> => {
    // eslint-disable-next-line security/detect-object-injection
    const call = request(app)[method](`/admin/subscriber${path}`).set('Authorization', `Bearer ${adminToken}`);
    return method === 'delete' ? call : call.send(body);
  };

  beforeAll(async () => {
    await subscribers.Schema.init();
    await userModel.deleteMany({ email: 'admin@example-fans.test' });
    const user = await userModel.create({ name: 'fans-admin', email: 'admin@example-fans.test', userType: 'JaM-admin' });
    adminToken = authUtils.createJWT({ _id: String(user._id) });
  });

  beforeEach(async () => {
    vi.mocked(sendMail).mockClear();
    await subscribers.deleteMany({});
  });

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    await subscribers.deleteMany({});
    await userModel.deleteMany({ email: 'admin@example-fans.test' });
  });

  describe('signing up', () => {
    it('stores an email-only sign-up as a pending request and names the choices in the email', async () => {
      const before = Date.now();
      const res = await signUp({ email: '  Fan@Example.TEST ', topics: ['stories', 'releases'], source: 'download' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: ACK });

      const doc = await fan();
      expect(doc.status).toBe('pending');
      expect(doc.name ?? null).toBeNull();
      expect(doc.topics).toBeUndefined();
      expect(doc.history).toEqual([]);
      expect(doc.pendingRequest).toMatchObject({ topics: ['releases', 'stories'], frequency: 'monthly', source: 'download' });
      const { requestedAt, expiresAt } = doc.pendingRequest ?? {};
      expect(requestedAt?.getTime()).toBeGreaterThanOrEqual(before);
      expect((expiresAt?.getTime() ?? 0) - (requestedAt?.getTime() ?? 0)).toBe(7 * DAY);

      expect(mails()).toHaveLength(1);
      const { to, html } = lastMail();
      expect(to).toBe(FAN);
      expect(html).toContain('<p>Hi,</p>');
      expect(html).toContain('New singles and album releases');
      expect(html).toContain('Behind-the-scenes updates');
      expect(html).not.toContain('Upcoming live performances');
      expect(html).toContain('Monthly newsletter');
      expect(await audience('releases')).toEqual([]);
    });

    it('keeps the gig-only form: a name is required, the topic is gigs, and no frequency is offered', async () => {
      expect((await signUp({ email: FAN })).body.message).toBe('Name is required');
      expect((await signUp({ email: FAN, name: 'Pat <b>Fan</b>' })).status).toBe(200);
      const doc = await fan();
      expect(doc).toMatchObject({ name: 'Pat <b>Fan</b>', status: 'pending', channels: { email: true, sms: false } });
      expect(doc.pendingRequest).toMatchObject({ topics: ['gigs'], source: 'gig-form' });
      expect(doc.pendingRequest?.frequency ?? null).toBeNull();
      expect(lastMail().html).toContain('Hi Pat &lt;b&gt;Fan&lt;/b&gt;,');
      expect(lastMail().html).not.toContain('How often');
    });

    it('leaves email off when the gig-only form says no email', async () => {
      await confirmed({ name: 'Pat', channels: { email: false } });
      expect((await fan()).channels?.email).toBe(false);
      expect(await audience('gigs')).toEqual([]);
    });

    it('ignores a frequency sent with gigs alone', async () => {
      const doc = await confirmed({ topics: ['gigs'], frequency: 'immediate' });
      expect(doc.frequency).toBeUndefined();
    });

    it.each([
      [{ email: FAN, topics: [] }, 'Choose at least one topic'],
      [{ email: FAN, topics: 'releases' }, 'Choose at least one topic'],
      [{ email: FAN, topics: ['releases', 'everything'] }, 'topics not valid'],
      [{ email: FAN, topics: ['releases'], frequency: 'hourly' }, 'frequency not valid'],
      [{ email: FAN, topics: ['gigs'], source: '<script>' }, 'source not valid'],
      [{ email: { $ne: '' }, topics: ['gigs'] }, 'A valid email is required'],
      [{ email: 'nope', topics: ['gigs'] }, 'A valid email is required'],
    ])('refuses %j and stores nothing', async (body, message) => {
      const res = await signUp(body);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(message);
      expect(await count()).toBe(0);
      expect(mails()).toHaveLength(0);
    });

    it('answers a new, waiting, subscribed and opted-out address the same way', async () => {
      await store({ email: 'waiting@example.test', name: 'W', status: 'pending', confirmToken: 'old' });
      await store({ email: 'active@example.test', name: 'A', status: 'active', confirmToken: '' });
      await store({ email: 'out@example.test', name: 'O', status: 'unsubscribed', confirmToken: '' });
      const answers = await Promise.all(['new', 'waiting', 'active', 'out']
        .map(async (who) => signUp({ email: `${who}@example.test`, topics: ['gigs'] })));
      expect(answers.map(({ status, body }) => ({ status, body })))
        .toEqual(Array.from({ length: 4 }, () => ({ status: 200, body: { message: ACK } })));
      expect(mails().map(({ to }) => to).sort()).toHaveLength(4);
      expect((await fan('active@example.test')).status).toBe('active');
      expect((await fan('out@example.test')).status).toBe('unsubscribed');
    });
  });

  describe('repeated and simultaneous sign-ups', () => {
    it('treats ten identical requests at once as one sign-up with one email', async () => {
      const answers = await Promise.all(Array.from({ length: 10 }, async () => signUp({ email: FAN, topics: ['releases'] })));
      expect(answers.every(({ status, body }) => status === 200 && body.message === ACK)).toBe(true);
      expect(await count()).toBe(1);
      expect(mails()).toHaveLength(1);
      expect((await openLink()).status).toBe(200);
    });

    it('keeps one record and one working link when different requests arrive at once', async () => {
      await Promise.all([signUp({ email: FAN, topics: ['releases'] }), signUp({ email: FAN, topics: ['stories'] })]);
      expect(await count()).toBe(1);
      const wanted = (await fan()).pendingRequest?.topics ?? [];
      const results = [];
      for (const mail of mails()) results.push((await openLink(linkToken(mail))).status); // eslint-disable-line no-await-in-loop
      expect(results.sort()).toEqual([200, 404]);
      expect(Object.keys((await fan()).topics ?? {})).toEqual(wanted);
    });

    it('still stores a request when another one creates the record first', async () => {
      await store({ email: FAN, name: 'Pat', status: 'pending', confirmToken: 'first' });
      vi.spyOn(subscribers.Schema, 'findOneAndUpdate').mockImplementationOnce(() => {
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      });
      expect((await signUp({ email: FAN, topics: ['stories'] })).status).toBe(200);
      expect((await fan()).pendingRequest?.topics).toEqual(['stories']);
      expect(mails()).toHaveLength(1);
    });

    it('replaces a waiting request later on and turns the first link off', async () => {
      await signUp({ email: FAN, topics: ['releases'] });
      const first = linkToken();
      await age(2 * 60 * 1000);
      await signUp({ email: FAN, topics: ['releases'] });
      expect(mails()).toHaveLength(2);
      expect((await openLink(first)).status).toBe(404);
      expect((await openLink()).status).toBe(200);
      expect(await count()).toBe(1);
    });

    it('never resets a confirmed topic date, frequency or name', async () => {
      const before = await confirmed({ topics: ['releases'], frequency: 'immediate', name: 'Pat' });
      await signUp({ email: FAN, topics: ['releases', 'stories'], frequency: 'monthly' });
      expect(await fan()).toMatchObject({ topics: before.topics, frequency: before.frequency, status: 'active' });
      expect(lastMail().html).toContain('Immediate updates');
      await openLink();
      const after = await fan();
      expect(after.name).toBe('Pat');
      expect(after.topics?.releases).toEqual(before.topics?.releases);
      expect(after.topics?.stories?.on).toBe(true);
      expect(after.frequency).toEqual(before.frequency);
    });

    it('reports a failed email without the address, changes nothing confirmed, and can be retried at once', async () => {
      await confirmed({ topics: ['gigs'] });
      vi.mocked(sendMail).mockRejectedValueOnce(new Error(`550 no mailbox ${FAN}`));
      const failed = await signUp({ email: FAN, topics: ['releases'] });
      expect(failed.status).toBe(500);
      expect(JSON.stringify(failed.body)).not.toContain(FAN);
      expect(await audience('gigs')).toEqual([FAN]);
      vi.mocked(sendMail).mockClear();
      expect((await signUp({ email: FAN, topics: ['releases'] })).status).toBe(200);
      expect(mails()).toHaveLength(1);
      await openLink();
      expect(await audience('releases')).toEqual([FAN]);
    });

    it('does not repeat a storage error, which can contain the address', async () => {
      vi.spyOn(subscribers.Schema, 'findOneAndUpdate').mockImplementation(() => { throw new Error(`failed on ${FAN}`); });
      const res = await signUp({ email: FAN, topics: ['gigs'] });
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain(FAN);
    });
  });

  describe('confirming', () => {
    it('turns on only the requested topics, with their date, and records it once', async () => {
      await signUp({ email: FAN, topics: ['releases'], frequency: 'immediate', source: 'download' });
      const requestedAt = (await fan()).pendingRequest?.requestedAt;
      const token = linkToken();
      const res = await openLink(token);
      expect(res.status).toBe(200);

      const doc = await fan();
      expect(doc.status).toBe('active');
      expect(Object.keys(doc.topics ?? {})).toEqual(['releases']);
      expect(doc.topics?.releases?.confirmedAt).toBeInstanceOf(Date);
      expect(doc.frequency).toEqual({ choice: 'immediate', effectiveAt: doc.topics?.releases?.confirmedAt });
      expect(doc.pendingRequest).toBeUndefined();
      expect(doc.history).toEqual([{
        at: doc.topics?.releases?.confirmedAt, action: 'confirmed', topics: ['releases'], frequency: 'immediate', source: 'download', requestedAt,
      }]);

      expect((await openLink(token)).status).toBe(404);
      expect(await fan()).toEqual(doc);
    });

    it('keeps gig mail going while an added topic waits', async () => {
      await confirmed({ name: 'Pat' });
      await signUp({ email: FAN, topics: ['releases'] });
      expect(await audience('gigs')).toEqual([FAN]);
      expect(await audience('releases')).toEqual([]);
      await openLink();
      expect(await audience('gigs')).toEqual([FAN]);
      expect(await audience('releases')).toEqual([FAN]);
      expect(await audience('stories')).toEqual([]);
    });

    it('grants nothing from an expired link and leaves confirmed topics alone', async () => {
      const before = await confirmed({ topics: ['gigs'] });
      await signUp({ email: FAN, topics: ['releases'] });
      await age(7 * DAY);
      expect((await openLink()).status).toBe(410);
      const after = await fan();
      expect(after.topics).toEqual(before.topics);
      expect(after.history).toEqual(before.history);
      expect(await audience('releases')).toEqual([]);
    });

    it('answers a storage failure without its details', async () => {
      vi.spyOn(subscribers, 'findOne').mockRejectedValue(new Error(`failed on ${FAN}`));
      const answers = [await openLink('any'), await unsubscribe('any')];
      expect(answers.map(({ status }) => status)).toEqual([500, 500]);
      expect(JSON.stringify(answers.map(({ body }) => body))).not.toContain(FAN);
    });
  });

  describe('records from before topics existed', () => {
    beforeEach(async () => {
      await store({ email: 'old-active@example.test', name: 'A', status: 'active', confirmToken: '', unsubscribeToken: 'ua' });
      await store({ email: 'old-waiting@example.test', name: 'P', status: 'pending', confirmToken: 'waiting-link' });
      await store({ email: 'old-out@example.test', name: 'U', status: 'unsubscribed', confirmToken: 'stale-link' });
      await store({ email: 'old-muted@example.test', name: 'M', status: 'active', confirmToken: '', channels: { email: false } });
    });

    it('gives the active ones gig mail and nothing else', async () => {
      expect(await audience('gigs')).toEqual(['old-active@example.test']);
      expect(await audience('releases')).toEqual([]);
      expect(await audience('stories')).toEqual([]);
    });

    it('honours a link that was already emailed, for gigs only', async () => {
      const res = await openLink('waiting-link');
      expect(res.status).toBe(200);
      expect(Object.keys((await fan('old-waiting@example.test')).topics ?? {})).toEqual(['gigs']);
      expect(await audience('gigs')).toEqual(['old-active@example.test', 'old-waiting@example.test']);
    });

    it('turns that link off when the person signs up again', async () => {
      await signUp({ email: 'old-waiting@example.test', topics: ['stories'] });
      expect((await openLink('waiting-link')).status).toBe(404);
      await openLink();
      expect(await audience('stories')).toEqual(['old-waiting@example.test']);
      expect(await audience('gigs')).toEqual(['old-active@example.test']);
    });

    it('does not let a leftover link undo an opt-out', async () => {
      expect((await openLink('stale-link')).status).toBe(404);
      expect((await fan('old-out@example.test')).status).toBe('unsubscribed');
    });

    it('keeps gigs, with no invented date, when an active one adds a topic', async () => {
      await signUp({ email: 'old-active@example.test', topics: ['releases'] });
      await openLink();
      const doc = await fan('old-active@example.test');
      expect(doc.topics?.gigs).toEqual({ on: true });
      expect(doc.topics?.releases?.confirmedAt).toBeInstanceOf(Date);
      expect(await audience('gigs')).toEqual(['old-active@example.test']);
    });

    it('opts an old active one out and records what it stopped', async () => {
      expect((await unsubscribe('ua')).status).toBe(200);
      expect((await fan('old-active@example.test')).history).toMatchObject([{ action: 'unsubscribed', topics: ['gigs'] }]);
      expect(await audience('gigs')).toEqual([]);
    });
  });

  describe('opting out', () => {
    it('stops every topic, cancels a waiting request, and keeps the record', async () => {
      const { unsubscribeToken } = await confirmed({ topics: ['gigs', 'releases'] });
      await signUp({ email: FAN, topics: ['stories'] });
      const waiting = linkToken();
      expect((await unsubscribe(unsubscribeToken)).status).toBe(200);
      expect((await unsubscribe(unsubscribeToken)).status).toBe(200);
      expect((await openLink(waiting)).status).toBe(404);

      const doc = await fan();
      expect(doc).toMatchObject({ status: 'unsubscribed', confirmToken: '' });
      expect([doc.topics, doc.frequency, doc.pendingRequest]).toEqual([undefined, undefined, undefined]);
      expect(doc.history?.map(({ action, topics }) => [action, topics])).toEqual([
        ['confirmed', ['releases', 'gigs']], ['unsubscribed', ['releases', 'gigs']],
      ]);
      expect(await audience('gigs')).toEqual([]);
    });

    it('is recorded once when two arrive together', async () => {
      const { unsubscribeToken } = await confirmed({ topics: ['gigs', 'releases'] });
      const read = subscribers.findOne.bind(subscribers);
      vi.spyOn(subscribers, 'findOne').mockImplementationOnce(async (query) => {
        const doc = await read(query);
        await subscribers.optOut({ email: FAN }, 'unsubscribe-link');
        return doc;
      });
      expect((await unsubscribe(unsubscribeToken)).status).toBe(200);
      const doc = await fan();
      expect(doc).toMatchObject({ status: 'unsubscribed', confirmToken: '' });
      expect(doc.history?.map(({ action, topics }) => [action, topics])).toEqual([
        ['confirmed', ['releases', 'gigs']], ['unsubscribed', ['releases', 'gigs']],
      ]);
    });

    it('wins when it lands while a confirmation is already being processed', async () => {
      await signUp({ email: FAN, topics: ['releases'] });
      const read = subscribers.findOne.bind(subscribers);
      vi.spyOn(subscribers, 'findOne').mockImplementationOnce(async (query) => {
        const doc = await read(query);
        await subscribers.optOut({ email: FAN }, 'unsubscribe-link');
        return doc;
      });
      expect((await openLink()).status).toBe(404);
      expect(await fan()).toMatchObject({ status: 'unsubscribed', confirmToken: '' });
      expect(await audience('releases')).toEqual([]);
    });

    it('stays in force until a new sign-up is confirmed, which starts from the new choices', async () => {
      const { unsubscribeToken } = await confirmed({ topics: ['gigs', 'releases'], frequency: 'immediate' });
      await unsubscribe(unsubscribeToken);
      await signUp({ email: FAN, topics: ['stories'] });
      expect((await fan()).status).toBe('unsubscribed');
      await openLink();
      const doc = await fan();
      expect(doc.status).toBe('active');
      expect(Object.keys(doc.topics ?? {})).toEqual(['stories']);
      expect(doc.frequency?.choice).toBe('monthly');
      expect(doc.history?.map(({ action, frequency }) => [action, frequency ?? null])).toEqual([
        ['confirmed', 'immediate'], ['unsubscribed', null], ['confirmed', 'monthly'],
      ]);
    });
  });

  describe('administrator', () => {
    const idOf = async (email = FAN): Promise<string> => `/${String((await fan(email))._id)}`;

    it('adds someone to gig mail only', async () => {
      const res = await admin('post', '', { name: 'Pat', email: FAN, topics: { releases: { on: true } } });
      expect(res.status).toBe(201);
      const doc = await fan();
      expect(doc.topics).toEqual({ gigs: { on: true } });
      expect(doc.history).toMatchObject([{ action: 'added', topics: ['gigs'], source: 'admin' }]);
      expect(await audience('gigs')).toEqual([FAN]);
      expect(await audience('releases')).toEqual([]);
    });

    it.each(['active', 'pending', 'unsubscribed'])('leaves an existing %s record untouched by an import', async (status) => {
      await store({ email: FAN, name: 'Original', status, confirmToken: '' });
      const before = await fan();
      const res = await admin('post', '', { name: 'Imported', email: ' FAN@example.test', status: 'active' });
      expect(res.status).toBe(409);
      expect(await fan()).toEqual(before);
    });

    it('cannot start email for anyone', async () => {
      await store({ email: 'out@example.test', name: 'O', status: 'unsubscribed' });
      await store({ email: 'waiting@example.test', name: 'W', status: 'pending', confirmToken: 'x' });
      await store({ email: 'muted@example.test', name: 'M', status: 'active', channels: { email: false } });
      const results = [
        await admin('put', await idOf('out@example.test'), { status: 'active' }),
        await admin('put', await idOf('out@example.test'), { status: 'pending' }),
        await admin('put', await idOf('waiting@example.test'), { status: 'active' }),
        await admin('put', await idOf('muted@example.test'), { channels: { email: true } }),
      ];
      expect(results.map(({ status }) => status)).toEqual([409, 409, 409, 409]);
      expect(await audience('gigs')).toEqual([]);
    });

    it('edits plain fields and ignores topics, tokens and history', async () => {
      await confirmed({ topics: ['gigs'] });
      const before = await fan();
      const res = await admin('put', await idOf(), {
        ...before, name: 'New Name', phone: 5550100, channels: { sms: true }, topics: { releases: { on: true } }, history: [], confirmToken: 'mine', $set: { status: 'pending' },
      });
      expect(res.status).toBe(200);
      expect(await fan()).toEqual({
        ...before, name: 'New Name', phone: 5550100, channels: { email: true, sms: true },
      });
    });

    it('accepts an edit with nothing to change and refuses an unknown id', async () => {
      await confirmed({ topics: ['gigs'] });
      const before = await fan();
      expect((await admin('put', await idOf(), { status: 'active' })).status).toBe(200);
      expect(await fan()).toEqual(before);
      expect((await admin('put', '/507f1f77bcf86cd799439011', { name: 'X' })).body.message).toBe('Id Not Found');
    });

    it('opts someone out the same way their own link does', async () => {
      await confirmed({ topics: ['releases'] });
      await signUp({ email: FAN, topics: ['stories'] });
      expect((await admin('put', await idOf(), { status: 'unsubscribed' })).status).toBe(200);
      expect((await openLink()).status).toBe(404);
      const doc = await fan();
      expect(doc.status).toBe('unsubscribed');
      expect(doc.history?.[1]).toMatchObject({ action: 'unsubscribed', source: 'admin' });
    });

    it('can switch email off', async () => {
      await confirmed({ topics: ['gigs'] });
      await admin('put', await idOf(), { channels: { email: false } });
      expect(await audience('gigs')).toEqual([]);
    });

    it('keeps an unsubscribed record, and deletes others', async () => {
      const { unsubscribeToken } = await confirmed({ topics: ['gigs'] });
      const id = await idOf();
      await unsubscribe(unsubscribeToken);
      expect((await admin('delete', id)).status).toBe(409);
      expect(await count()).toBe(1);
      await store({ email: 'other@example.test', name: 'O', status: 'active' });
      expect((await admin('delete', await idOf('other@example.test'))).status).toBe(200);
      expect((await admin('delete', '/nope')).status).toBe(400);
      expect((await admin('delete', '/507f1f77bcf86cd799439011')).body.message).toBe('Delete id is invalid');
      vi.spyOn(subscribers, 'findById').mockRejectedValue(new Error('down'));
      expect((await admin('delete', id)).status).toBe(500);
    });

    it('keeps the opt-out when it lands just before the delete', async () => {
      await confirmed({ topics: ['gigs'] });
      const remove = subscribers.findByIdAndDelete.bind(subscribers);
      vi.spyOn(subscribers, 'findByIdAndDelete').mockImplementationOnce(async (id) => {
        await subscribers.optOut({ email: FAN }, 'unsubscribe-link');
        return remove(id);
      });
      const res = await admin('delete', await idOf());
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('keeps the opt-out');
      expect(await fan()).toMatchObject({ status: 'unsubscribed' });
    });

    it('answers a plain edit of a record deleted meanwhile as not found', async () => {
      await confirmed({ topics: ['gigs'] });
      const write = subscribers.findByIdAndUpdate.bind(subscribers);
      vi.spyOn(subscribers, 'findByIdAndUpdate').mockImplementationOnce(async (id, update) => {
        await subscribers.deleteMany({});
        return write(id, update);
      });
      const res = await admin('put', await idOf(), { name: 'New Name' });
      expect([res.status, res.body.message]).toEqual([400, 'Id Not Found']);
    });
  });

  describe('changing an address', () => {
    const NEXT = 'new-address@example.test';
    const change = async (email = NEXT): Promise<ApiResponse> => admin('put', `/${String((await fan())._id)}`, { email });

    it('uses the old address until the new one confirms', async () => {
      const before = await confirmed({ topics: ['gigs', 'releases'] });
      expect((await change()).status).toBe(200);
      expect(lastMail().to).toBe(NEXT);
      expect(lastMail().html).toContain('Confirm my address');
      expect(await audience('gigs')).toEqual([FAN]);

      const page = await openLink();
      expect(page.status).toBe(200);
      expect(await audience('gigs')).toEqual([NEXT]);
      const after = await fan(NEXT);
      expect(after.topics).toEqual(before.topics);
      expect(after.frequency).toEqual(before.frequency);
      expect(after.history?.map(({ action }) => action)).toEqual(['confirmed', 'address-changed']);
      expect((await unsubscribe(before.unsubscribeToken)).status).toBe(200);
      expect(await audience('gigs')).toEqual([]);
    });

    it('moves a waiting request to the new address, so the link sent to the wrong one is dead', async () => {
      await signUp({ email: FAN, topics: ['stories'], frequency: 'immediate' });
      const wrong = linkToken();
      await change();
      expect(lastMail().html).toContain('Behind-the-scenes updates');
      expect((await openLink(wrong)).status).toBe(404);
      await openLink();
      expect(await audience('stories')).toEqual([NEXT]);
      expect((await fan(NEXT)).frequency?.choice).toBe('immediate');
    });

    it('does not revive an expired request', async () => {
      await signUp({ email: FAN, topics: ['stories'] });
      await age(8 * DAY);
      await change();
      await openLink();
      expect(await fan(NEXT)).toMatchObject({ status: 'pending' });
      expect(await audience('stories')).toEqual([]);
    });

    it('refuses an address already on the list, including one taken before the link is opened', async () => {
      await confirmed({ topics: ['gigs'] });
      await store({ email: 'taken@example.test', name: 'T', status: 'unsubscribed' });
      expect((await change('taken@example.test')).status).toBe(409);
      await change();
      const link = linkToken();
      await store({ email: NEXT, name: 'N', status: 'unsubscribed' });
      expect((await openLink(link)).status).toBe(409);
      expect(await audience('gigs')).toEqual([FAN]);
    });

    it('refuses to move an unsubscribed record, because that would drop the opt-out', async () => {
      const { unsubscribeToken } = await confirmed({ topics: ['gigs'] });
      expect((await admin('put', `/${String((await fan())._id)}`, { email: NEXT, status: 'unsubscribed' })).status).toBe(409);
      await unsubscribe(unsubscribeToken);
      expect((await change()).status).toBe(409);
      expect(await subscribers.requestAddress(await fan(), NEXT)).toBeNull();
      expect((await fan()).pendingRequest).toBeUndefined();
    });

    it.each<[string, () => Promise<unknown>, number, string]>([
      ['an opt-out', () => subscribers.optOut({ email: FAN }, 'unsubscribe-link'), 409, 'keeps the opt-out'],
      ['a deletion', () => subscribers.deleteMany({}), 400, 'Id Not Found'],
      ['a new request', () => subscribers.requestTopics(FAN, { topics: ['stories'] }), 409, 'Subscription changed'],
    ])('changes nothing and sends nothing when %s lands first', async (_label, landsFirst, status, message) => {
      await confirmed({ name: 'Pat', topics: ['gigs'] });
      const sent = mails().length;
      const ask = subscribers.requestAddress.bind(subscribers);
      vi.spyOn(subscribers, 'requestAddress').mockImplementationOnce(async (...args) => {
        await landsFirst();
        return ask(...args);
      });
      const res = await admin('put', `/${String((await fan())._id)}`, { email: NEXT, name: 'New Name' });
      expect(res.status).toBe(status);
      expect(res.body.message).toContain(message);
      expect((await fan())?.name).not.toBe('New Name');
      expect(mails()).toHaveLength(sent);
    });

    it('saves the other edits together with the address request', async () => {
      await confirmed({ name: 'Pat', topics: ['gigs'] });
      const res = await admin('put', `/${String((await fan())._id)}`, { email: NEXT, name: 'New Name', phone: 5550100 });
      expect(res.status).toBe(200);
      expect(await fan()).toMatchObject({ name: 'New Name', phone: 5550100, pendingRequest: { email: NEXT } });
      expect(lastMail().html).toContain('Hi New Name');
    });
  });

  describe('links from an announcement', () => {
    const formType = 'application/x-www-form-urlencoded';
    const standard = 'List-Unsubscribe=One-Click';
    const send = async () => {
      const res = await request(app).post('/promo/gig/email').set('Authorization', `Bearer ${adminToken}`)
        .set('Host', 'untrusted.example.test').send({ subject: 'Show', bodyHtml: '<p>Show</p>' });
      expect(res.body).toEqual({ sent: 1, failed: 0, total: 1 });
      const mail = lastMail();
      const links = Array.from(mail.html.matchAll(/href="([^"]+)"/g), ([, link]) => link);
      const header = mail.headers?.['List-Unsubscribe'] ?? '';
      expect(/^<https:\/\/[^>]+>$/.test(header)).toBe(true);
      expect(mail.headers?.['List-Unsubscribe-Post'] === standard).toBe(true);
      expect(links.length).toBe(2);
      expect(links.every((link) => mail.text?.includes(link))).toBe(true);
      const urls = [...links, header.slice(1, -1)].map((link) => new URL(link));
      expect(urls.every((url) => url.origin === 'https://web-jam.com' && !url.href.includes(FAN))).toBe(true);
      expect(urls.map((url) => url.pathname)).toEqual(['/subscriber/preferences', '/subscriber/unsubscribe', '/subscriber/one-click']);
      const tokens = urls.map((url) => url.searchParams.get('token'));
      expect(tokens.every(Boolean) && new Set(tokens).size === 3).toBe(true);
      const [manage, stop, mailbox] = urls.map((url) => url.pathname + url.search);
      return { manage, stop, mailbox };
    };
    const postForm = async (url: string, body: string) => request(app).post(url).set('Content-Type', formType).send(body);

    it('edits existing choices immediately, asks only for additions and invalidates the old confirmation', async () => {
      const before = await confirmed({ topics: ['gigs', 'stories'] });
      const { manage, stop } = await send();
      const page = await request(app).get(manage);
      expect(page.status).toBe(200);
      expect(page.headers['cache-control']).toBe('no-store');
      expect(page.headers['referrer-policy']).toBe('no-referrer');
      const html = String(page.body);
      expect(html.includes('<form method="post">') && html.includes('value="gigs" checked')).toBe(true);
      expect(html.includes('value="monthly" selected') && !html.includes('value="releases" checked')).toBe(true);
      expect(/https?:|src=|token=|@/.test(html)).toBe(false);
      await signUp({ email: FAN, topics: ['gigs'] });
      const old = linkToken();
      const res = await postForm(manage, 'topics=stories&topics=releases&frequency=immediate&save=yes');
      expect(res.status).toBe(200);
      expect((await openLink(old)).status).toBe(404);
      const saved = await fan();
      expect(saved.topics?.stories).toEqual(before.topics?.stories);
      expect(saved.frequency?.choice).toBe('immediate');
      expect(saved.history?.at(-1)).toMatchObject({ action: 'preferences', topics: ['stories'], frequency: 'immediate' });
      expect(saved.frequency?.effectiveAt).toEqual(saved.history?.at(-1)?.at);
      expect(await audience('gigs')).toEqual([]);
      expect(await audience('releases')).toEqual([]);
      expect(saved.pendingRequest?.topics).toEqual(['releases']);
      expect(lastMail().html.includes('New singles') && !lastMail().html.includes('Behind-the-scenes')).toBe(true);
      expect((await openLink()).status).toBe(200);
      expect(await audience('releases')).toEqual([FAN]);
      expect((await request(app).get(stop)).status).toBe(200);
      expect((await request(app).get(stop)).status).toBe(200);
      expect((await request(app).get(manage)).status).toBe(404);
      expect((await fan()).status).toBe('unsubscribed');
    });

    it('keeps old links working, including after repeated sends and 30 days', async () => {
      const token = crypto.randomUUID();
      await store({ email: FAN, status: 'active', unsubscribeToken: token });
      const first = await send();
      const again = await send();
      expect(first.stop === again.stop && first.mailbox === again.mailbox).toBe(true);
      const later = new Date(Date.now() + 31 * DAY);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(later);
        expect((await unsubscribe(token)).status).toBe(200);
      } finally { vi.useRealTimers(); }
    });

    it('rejects ambiguous links, invalid selections, action swaps, scans and nonstandard mailbox forms', async () => {
      await confirmed({ topics: ['gigs'] });
      const { manage, stop, mailbox } = await send();
      const before = await fan();
      for (const link of [manage, stop]) {
        expect((await request(app).get(link + '&%74oken=')).status).toBe(400);
        expect((await request(app).get(link + '&token%5B%5D=')).status).toBe(400);
      }
      expect((await request(app).get(manage.replace('/preferences', '/unsubscribe'))).status).toBe(404);
      expect((await request(app).get(stop.replace('/unsubscribe', '/preferences'))).status).toBe(404);
      expect((await postForm(stop.replace('/unsubscribe', '/one-click'), standard)).status).toBe(404);
      for (const body of ['frequency=monthly', 'topics=gigs&frequency=never', 'topics=gigs&topics=gigs&frequency=monthly',
        'topics=unknown&frequency=monthly', 'topics=gigs&frequency=monthly&frequency=immediate']) {
        expect((await postForm(manage, body)).status).toBe(400);
      }
      expect((await request(app).get(mailbox)).status).toBe(405);
      expect((await request(app).post(mailbox).send({ 'List-Unsubscribe': 'One-Click' })).status).toBe(400);
      expect((await postForm(mailbox, standard + '&' + standard)).status).toBe(400);
      expect((await postForm(mailbox, 'List-Unsubscribe=No')).status).toBe(400);
      expect((await fan()).status).toBe('active');
      expect((await fan()).history).toEqual(before.history);
    });

    it.each(['urlencoded', 'multipart'])('applies an RFC 8058 %s opt-out without cookies, once', async (encoding) => {
      await confirmed({ topics: ['gigs', 'stories'] });
      const { mailbox } = await send();
      await signUp({ email: FAN, topics: ['releases'] });
      const result = encoding === 'urlencoded' ? await postForm(mailbox, standard)
        : await request(app).post(mailbox).set('Content-Type', 'multipart/form-data; boundary=example')
          .send('--example\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--example--\r\n');
      expect(result.status).toBe(200);
      expect(result.headers.location).toBeUndefined();
      expect((await postForm(mailbox, standard)).status).toBe(200);
      expect((await openLink()).status).toBe(404);
      expect((await fan()).history?.map(({ action }) => action)).toEqual(['confirmed', 'unsubscribed']);
    });

    it('saves a frequency edit without changing confirmed dates or sending more mail', async () => {
      const before = await confirmed({ topics: ['gigs', 'stories'] });
      const { manage } = await send();
      const sent = mails().length;
      const change = { topics: ['gigs', 'stories'], frequency: 'immediate' };
      expect((await request(app).post(manage).send(change)).status).toBe(200);
      const after = await fan();
      expect(after.frequency?.choice).toBe('immediate');
      expect(after.topics).toEqual(before.topics);
      expect((await request(app).post(manage).send(change)).status).toBe(200);
      expect((await fan()).history).toEqual(after.history);
      expect(mails().length).toBe(sent);
    });

    it('retires the old preference link on an address change', async () => {
      const before = await confirmed({ topics: ['gigs'] });
      const { manage } = await send();
      expect((await admin('put', '/' + before._id, { email: 'changed@example.test' })).status).toBe(200);
      expect((await openLink()).status).toBe(200);
      expect((await request(app).get(manage)).status).toBe(404);
    });

    it('allows clearing all choices on the form and cancels pending additions', async () => {
      await confirmed({ topics: ['gigs'] });
      const { manage } = await send();
      expect((await postForm(manage, 'topics=stories&frequency=monthly')).status).toBe(200);
      expect(await audience('gigs')).toEqual([]);
      expect(await audience('stories')).toEqual([]);
      expect((await postForm(manage, 'frequency=monthly&save=yes')).status).toBe(200);
      expect((await openLink()).status).toBe(404);
      expect((await fan()).status).toBe('unsubscribed');
    });

    it('does not restore topics if an opt-out wins the race with a save', async () => {
      await confirmed({ topics: ['gigs', 'stories'] });
      const { manage } = await send();
      const save = subscribers.savePreferences.bind(subscribers);
      vi.spyOn(subscribers, 'savePreferences').mockImplementationOnce(async (...args) => {
        await subscribers.optOut({ email: FAN }, 'unsubscribe-link');
        return save(...args);
      });
      expect((await postForm(manage, 'topics=releases&frequency=monthly')).status).toBe(409);
      expect((await fan()).status).toBe('unsubscribed');
      expect((await fan()).pendingRequest).toBeUndefined();
    });
  });

  it('sends the existing gig email only to people who chose live performances', async () => {
    await store({ email: 'old-gigs@example.test', name: 'A', status: 'active', unsubscribeToken: 'a' });
    await confirmed({ topics: ['releases'], email: 'releases@example.test' });
    await confirmed({ topics: ['gigs'], email: 'gigs@example.test' });
    vi.mocked(sendMail).mockClear();
    const res = await request(app).post('/promo/gig/email').set('Authorization', `Bearer ${adminToken}`)
      .send({ subject: 'Gig', bodyHtml: '<p>Come</p>' });
    expect(res.body).toEqual({ sent: 2, failed: 0, total: 2 });
    expect(mails().map(({ to }) => to).sort()).toEqual(['gigs@example.test', 'old-gigs@example.test']);
  });
});
