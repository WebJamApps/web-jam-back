import { format } from 'node:util';
import { setImmediate } from 'node:timers/promises';
import Debug from 'debug';
import app, { configureDebug } from '#src/index.js';
import authUtils from '#src/auth/authUtils.js';
import type { MailInput } from '#src/lib/mailer.js';
import subscribers from '#src/model/subscriber/subscriber-facade.js';
import users from '#src/model/user/user-facade.js';
import request, { type ApiResponse } from '../../helpers/api.js';

const deliver = vi.hoisted(() => vi.fn<(mail: MailInput) => Promise<{ messageId: string }>>());
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: deliver }) } }));

it('keeps private input and provider data out of mounted access, error and debug output', async () => {
  const marker = crypto.randomUUID() + '+private';
  const email = marker + '@example.test';
  const encoded = encodeURIComponent(marker);
  const provider = Object.assign(new Error(email), { code: marker, name: marker });
  const admin = await users.create({ name: 'Admin', email, userType: 'JaM-admin' });
  const auth = 'Bearer ' + authUtils.createJWT({ _id: String(admin._id) });
  const output: string[] = [];
  const errors: string[] = [];
  const debug: string[] = [];
  const bodies: string[] = [];
  const previous = Debug.disable();
  const record = (response: ApiResponse, expected: number) => {
    bodies.push(JSON.stringify(response.body) ?? '');
    expect(response.status).toBe(expected);
  };
  const capture = (target: string[]) => (data: unknown) => { target.push(String(data)); return true; };
  const get = (path: string) => request(app).get(path).set('X-Private', marker);
  const promo = () => request(app).post('/promo/gig/email').set('Authorization', auth)
    .send({ subject: marker, bodyHtml: marker });
  try {
    vi.spyOn(process.stdout, 'write').mockImplementation(capture(output));
    vi.spyOn(process.stderr, 'write').mockImplementation(capture(debug));
    vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(format(...args)); });
    vi.spyOn(console, 'log').mockImplementation((...args) => { output.push(format(...args)); });
    configureDebug('web-jam-back:*,router,send,body-parser:*');
    Debug('web-jam-back:probe')('debug active');
    // The mounted app started in test mode. Exercise its actual mail path
    // with the transport replaced before import. No SMTP connection exists.
    vi.stubEnv('NODE_ENV', 'test-transport');
    deliver.mockResolvedValue({ messageId: 'fixture' });
    record(await request(app).post('/subscriber').set('Host', 'untrusted.example.test').send({ email, topics: ['gigs'] }), 200);
    const signup = deliver.mock.calls[0][0];
    expect(signup.html.includes('https://web-jam.com/subscriber/confirm?')).toBe(true);
    expect(signup.html.includes('untrusted') || !!signup.headers).toBe(false);
    const link = new URL(signup.text!.split('\n').at(-1)!);
    const secret = link.searchParams.get('token')!;
    const path = link.pathname + link.search;
    record(await get(path + '&%74oken=' + encoded), 400);
    const confirmation = await get('/subscriber/confirm?extra=' + encoded + '&' + link.search.slice(1));
    record(confirmation, 200);
    expect(confirmation.headers['cache-control']).toBe('no-store');
    expect(confirmation.headers['referrer-policy']).toBe('no-referrer');
    record(await get(path), 404);
    record(await get('/subscriber/unsubscribe').query({ token: marker }), 404);
    await subscribers.requestTopics(email, { topics: ['stories'] }, new Date(0));
    const expired = await subscribers.findOne({ email });
    record(await get('/subscriber/confirm').query({ token: expired?.confirmToken }), 410);
    const search = () => get('/admin/subscriber').set('Authorization', auth).query({ email });
    const found = await search();
    expect(found.status).toBe(200);
    expect(found.body.length).toBe(1);
    vi.spyOn(subscribers, 'find').mockRejectedValueOnce(provider);
    record(await search(), 500);
    record(await get('/admin/subscriber/' + encoded).set('Authorization', auth), 400);
    record(await get('/admin/subscriber').set('Authorization', 'Bearer ' + marker), 401);
    vi.spyOn(users.Schema, 'findById').mockImplementationOnce(() => { throw provider; });
    record(await search(), 500);
    const parse = await request(app).post('/subscriber').set('Content-Type', 'application/json').send('{"email":"' + email);
    record(parse, 400);
    expect(parse.headers['cache-control']).toBe('no-store');
    deliver.mockRejectedValue(provider);
    record(await request(app).post('/subscriber').send({ email, topics: ['releases'] }), 500);
    const failed = await promo();
    record(failed, 200);
    expect(failed.body.failed).toBeGreaterThan(0);
    const announcement = deliver.mock.calls.at(-1)![0];
    expect(announcement.headers?.['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click').toBe(true);
    expect(announcement.headers?.['List-Unsubscribe']?.startsWith('<https://web-jam.com/subscriber/one-click?')).toBe(true);
    vi.spyOn(users, 'findById').mockRejectedValueOnce(provider);
    record(await promo(), 500);
    vi.mocked(subscribers.find).mockRejectedValueOnce(provider);
    record(await promo(), 500);
    vi.spyOn(subscribers, 'preferences').mockRejectedValueOnce(provider);
    record(await get('/subscriber/preferences').query({ token: marker }), 500);
    record(await request(app).post('/missing/' + encoded + '?q=' + encoded), 404);
    record(await get('/song/' + encoded), 401);
    await setImmediate();
    // Only booleans reach the assertion reporter, even on a leak.
    const combined = [...output, ...debug, ...errors, ...bodies].join('\n');
    for (const value of [marker, email, auth, secret, String(expired?.confirmToken), encodeURIComponent(email),
      encoded, encoded.toLowerCase(), String(announcement.headers?.['List-Unsubscribe'])]) {
      expect(combined.includes(value)).toBe(false);
    }
    expect(debug.some((entry) => entry.includes('debug active'))).toBe(true);
    for (const event of ['authentication failed: storage', 'request failed: invalid', 'request failed: internal', 'mail failed: delivery',
      'promo-send failed: delivery', 'subscriber-admin failed: storage', 'promo-authorize failed: storage',
      'promo-audience failed: storage', 'sign-up failed: internal']) {
      expect(errors.some((entry) => entry.includes(event)), event).toBe(true);
    }
    for (const event of ['GET /confirm 200', 'GET /confirm 410', 'POST unmatched 400', 'POST unmatched 404', 'GET /:id 401']) {
      expect(output.some((entry) => entry.includes(event)), event).toBe(true);
    }
  } finally {
    Debug.enable(previous);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await subscribers.deleteMany({ email });
    await users.deleteMany({ email });
  }
});
