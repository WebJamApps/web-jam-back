import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import nodemailer from 'nodemailer';
import app from '#src/index.js';
import InquiryController from '#src/model/inquiry/InquiryController.js';
import { UNVERIFIED_ADDRESS_MESSAGE } from '#src/model/inquiry/inquiry-checks.js';
import request from '../../helpers/api.js';

const realFetch = globalThis.fetch.bind(globalThis);

describe('Inquiry router with release mail capture', () => {
  let directory: string;
  const file = (name: string) => path.join(directory, name);
  const receipts = () => readFileSync(file('receipts.jsonl'), 'utf8');
  const origin = 'http://127.0.0.1:7000';
  const marker = () => `e2e-inquiry-${randomUUID()}`;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'inquiry-'));
    vi.stubEnv('E2E_INQUIRY_CAPTURE_DIR', directory);
    vi.stubEnv('AllowUrl', JSON.stringify({ urls: [origin] }));
    vi.resetModules(); // The router selects its transport once, at backend startup.
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  async function start() {
    const { default: router } = await import('#src/model/inquiry/index.js');
    const backend = express().use(express.json()).use('/inquiry', router);
    expect(readFileSync(file('ready'), 'utf8')).toBe('ready\n');
    expect(receipts()).toBe('');
    return (comments: string, website = '') => request(backend)
      .post('/inquiry')
      .set('Origin', origin)
      .send({
        form: 'webjam-homepage', formLoadedAt: Date.now() - 5000, website, comments,
        emailaddress: 'synthetic@example.invalid', firstname: 'Private',
      });
  }

  it('records only the delivered marker and count before success and drops the trapped control', async () => {
    const create = vi.spyOn(nodemailer, 'createTransport');
    const submit = await start();
    const valid = marker();
    const control = marker();
    const success = { status: 200, body: { message: 'email sent' } };
    expect(await submit(valid)).toMatchObject(success);
    const expected = `${JSON.stringify({ marker: valid, count: 1 })}\n`;
    expect(receipts()).toBe(expected);
    expect(await submit(control, 'trap')).toMatchObject(success);
    expect(receipts()).toBe(expected);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      jsonTransport: true, disableFileAccess: true, disableUrlAccess: true,
    });
  });

  it('counts distinct attempts independently and reports a duplicate as a failure', async () => {
    const submit = await start();
    const first = marker();
    const retry = marker();
    expect((await submit(first)).status).toBe(200);
    expect((await submit(retry)).status).toBe(200);
    expect((await submit(first)).status).toBe(502);
    expect(receipts().trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { marker: first, count: 1 }, { marker: retry, count: 1 }, { marker: first, count: 2 },
    ]);
  });

  it.each(['ready', 'receipts.jsonl'])('refuses stale %s at startup', async (name) => {
    writeFileSync(file(name), 'previous run');
    await expect(start()).rejects.toThrow('EEXIST');
    expect(readFileSync(file(name), 'utf8')).toBe('previous run');
  });

  it.each(['ready', 'receipts.jsonl'])('fails delivery when %s disappears', async (name) => {
    const submit = await start();
    rmSync(file(name));
    expect(await submit(marker())).toMatchObject({ status: 502, body: { message: 'email provider error' } });
  });

  it('does not record ordinary text or malformed markers', async () => {
    const submit = await start();
    expect((await submit('e2e-inquiry-private text')).status).toBe(502);
    expect(receipts()).toBe('');
  });
});

describe('Inquiry Router', () => {
  const origEnv = { ...process.env };
  const ALLOWED_ORIGINS = [
    'https://web-jam.com',
    'https://www.web-jam.com',
    'https://joshandmariamusic.com',
    'https://www.joshandmariamusic.com',
  ];

  beforeEach(() => {
    process.env.AllowUrl = JSON.stringify({ urls: ALLOWED_ORIGINS });
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it('sends an email', async () => {
    const r = await request(app)
      .post('/inquiry')
      .set('X-Forwarded-For', '198.51.100.1')
      .send({ email: 'yo@yo.com' });
    expect(r.status).toBe(200);
  });

  it('trusts one proxy hop and returns 429 on the 6th submission per hour from the same client address', async () => {
    expect(app.get('trust proxy')).toBe(1);

    const payload = {
      form: 'webjam-homepage',
      website: '',
      formLoadedAt: Date.now() - 10_000,
      email: 'visitor@example.com',
    };

    for (let i = 1; i <= 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await request(app)
        .post('/inquiry')
        .set('Origin', 'https://web-jam.com')
        .set('X-Forwarded-For', '203.0.113.10')
        .send(payload);
      expect(r.status).toBe(200);
    }

    const r6 = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', '203.0.113.10')
      .send(payload);
    expect(r6.status).toBe(429);

    const rOtherIp = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', '203.0.113.11')
      .send(payload);
    expect(rOtherIp.status).toBe(200);
  });

  it('enforces booking checks through POST /inquiry using searchText when venueAddress is typed', async () => {
    process.env.GOOGLE_PLACES_API_KEY = 'default-places-test-key';
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://places.googleapis.com/')) {
        return Promise.resolve(Response.json({
          places: [{
            formattedAddress: '106 Eagle Dr, Salem, VA 24153, USA',
            addressComponents: [
              { longText: '106', types: ['street_number'] },
              { longText: 'Eagle Dr', types: ['route'] },
            ],
          }],
        }));
      }
      return realFetch(input, init);
    });

    const future = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const rBad = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', '198.51.100.2')
      .send({
        form: 'jam-bookus',
        website: '',
        formLoadedAt: Date.now() - 10_000,
        firstname: 'Jane',
        lastname: 'Smith',
        emailaddress: 'jane@example.com',
        phonenumber: '555-123-4567',
        eventDate: future,
        eventType: 'invalid-type',
        venueAddress: '106 Eagle Dr, Salem VA',
        comments: 'Checking booking availability.',
      });
    expect(rBad.status).toBe(400);

    const rOk = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', '198.51.100.3')
      .send({
        form: 'jam-bookus',
        website: '',
        formLoadedAt: Date.now() - 10_000,
        firstname: 'Jane',
        lastname: 'Smith',
        emailaddress: 'jane@example.com',
        phonenumber: '555-123-4567',
        eventDate: future,
        eventType: 'brewery-winery',
        venueAddress: '106 Eagle Dr, Salem VA',
        comments: 'Checking booking availability.',
      });
    expect(rOk.status).toBe(200);
  });

  describe('check 2 (allowed site) on POST /inquiry', () => {
    const validHomepagePayload = () => ({
      form: 'webjam-homepage',
      website: '',
      formLoadedAt: Date.now() - 10_000,
      email: 'visitor@example.com',
    });

    it.each([
      { label: 'absent', origin: undefined, ip: '192.0.2.1' },
      { label: 'empty string', origin: '', ip: '192.0.2.2' },
      { label: 'null', origin: 'null', ip: '192.0.2.3' },
      { label: 'https://evil.example.com', origin: 'https://evil.example.com', ip: '192.0.2.4' },
      { label: 'http://web-jam.com', origin: 'http://web-jam.com', ip: '192.0.2.5' },
      { label: 'https://web-jam.com.evil.example.com', origin: 'https://web-jam.com.evil.example.com', ip: '192.0.2.6' },
    ])('drops Origin $label with HTTP 200 and no email', async ({ origin, ip }) => {
      const sendEmailSpy = vi.spyOn(InquiryController.prototype, 'sendEmail');
      const req = request(app)
        .post('/inquiry')
        .set('X-Forwarded-For', ip);
      if (origin !== undefined) req.set('Origin', origin);

      const r = await req.send(validHomepagePayload());
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ message: 'email sent' });
      expect(sendEmailSpy).not.toHaveBeenCalled();
    });

    it.each([
      { origin: 'https://web-jam.com', ip: '192.0.2.10' },
      { origin: 'https://www.web-jam.com', ip: '192.0.2.11' },
      { origin: 'https://joshandmariamusic.com', ip: '192.0.2.12' },
      { origin: 'https://www.joshandmariamusic.com', ip: '192.0.2.13' },
      { origin: 'https://timshermanmusic.com', ip: '192.0.2.14' },
      { origin: 'https://www.timshermanmusic.com', ip: '192.0.2.15' },
      { origin: 'https://abc123.timshermanmusic.pages.dev', ip: '192.0.2.16' },
    ])('sends inquiry when Origin is $origin', async ({ origin, ip }) => {
      const sendEmailSpy = vi.spyOn(InquiryController.prototype, 'sendEmail');
      const r = await request(app)
        .post('/inquiry')
        .set('Origin', origin)
        .set('X-Forwarded-For', ip)
        .send(validHomepagePayload());
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ message: 'email sent' });
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    });

    it('keeps allowing GET /gig with no Origin header', async () => {
      const r = await request(app).get('/gig');
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
    });
  });

  it.each([
    { form: 'jam-bookus', artist: undefined, ip: '198.51.100.10' },
    { form: 'tim-booking', artist: 'tim', ip: '198.51.100.11' },
  ])('returns 400 with the address message on POST /inquiry for a not-found place ID on $form', async ({ form, artist, ip }) => {
    process.env.GOOGLE_PLACES_API_KEY = 'default-places-test-key';
    process.env.TimGooglePlacesApiKey = 'tim-places-test-key';
    const sendEmailSpy = vi.spyOn(InquiryController.prototype, 'sendEmail');
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://places.googleapis.com/')) {
        return Promise.resolve(Response.json({
          error: { code: 400, message: 'The provided Place ID: abc is not valid.', status: 'INVALID_ARGUMENT' },
        }, { status: 400 }));
      }
      return realFetch(input, init);
    });

    const future = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const r = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', ip)
      .send({
        form,
        artist,
        website: '',
        formLoadedAt: Date.now() - 10_000,
        name: 'Jane Smith',
        email: 'jane@example.com',
        phone: '555-123-4567',
        eventDate: future,
        eventType: 'brewery-winery',
        venuePlaceId: 'abc',
        message: 'Checking booking availability.',
      });

    expect(r.status).toBe(400);
    expect(r.body).toEqual({ message: UNVERIFIED_ADDRESS_MESSAGE });
    expect(sendEmailSpy).not.toHaveBeenCalled();
  });

  it('still delivers on POST /inquiry when Google Places returns HTTP 400 with reason API_KEY_INVALID', async () => {
    process.env.GOOGLE_PLACES_API_KEY = 'default-places-test-key';
    const sendEmailSpy = vi.spyOn(InquiryController.prototype, 'sendEmail');
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://places.googleapis.com/')) {
        return Promise.resolve(Response.json({
          error: {
            code: 400,
            message: 'API key not valid.',
            status: 'INVALID_ARGUMENT',
            details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
          },
        }, { status: 400 }));
      }
      return realFetch(input, init);
    });

    const future = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const r = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', '198.51.100.12')
      .send({
        form: 'jam-bookus',
        website: '',
        formLoadedAt: Date.now() - 10_000,
        name: 'Jane Smith',
        email: 'jane@example.com',
        phone: '555-123-4567',
        eventDate: future,
        eventType: 'brewery-winery',
        venuePlaceId: 'valid-place-id',
        message: 'Checking booking availability.',
      });

    expect(r.status).toBe(200);
    expect(r.body).toEqual({ message: 'email sent' });
    expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    expect(sendEmailSpy.mock.calls[0][5]).toContain('Venue address: not verified (lookup unavailable)');
  });

  it('preserves a known service on webjam-homepage and ignores invalid or booking-form service values on POST /inquiry', async () => {
    const sendEmailSpy = vi.spyOn(InquiryController.prototype, 'sendEmail');
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://places.googleapis.com/')) {
        return Promise.resolve(Response.json({
          formattedAddress: '106 Eagle Dr, Salem, VA 24153, USA',
          addressComponents: [
            { longText: '106', types: ['street_number'] },
            { longText: 'Eagle Dr', types: ['route'] },
          ],
        }));
      }
      return realFetch(input, init);
    });
    process.env.GOOGLE_PLACES_API_KEY = 'default-places-test-key';

    const okService = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', '198.51.100.20')
      .send({
        form: 'webjam-homepage',
        website: '',
        formLoadedAt: Date.now() - 10_000,
        service: 'music-media',
        name: 'Alex Morgan',
        email: 'alex@example.com',
        message: 'Licensing question.',
      });
    expect(okService.status).toBe(200);

    const badService = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://web-jam.com')
      .set('X-Forwarded-For', '198.51.100.21')
      .send({
        form: 'webjam-homepage',
        website: '',
        formLoadedAt: Date.now() - 10_000,
        service: 'unknown-service',
        name: 'Alex Morgan',
        email: 'alex@example.com',
        message: 'General note.',
      });
    expect(badService.status).toBe(200);

    const future = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const bookingWithService = await request(app)
      .post('/inquiry')
      .set('Origin', 'https://joshandmariamusic.com')
      .set('X-Forwarded-For', '198.51.100.22')
      .send({
        form: 'jam-bookus',
        website: '',
        formLoadedAt: Date.now() - 10_000,
        service: 'software-ai',
        name: 'Jane Smith',
        email: 'jane@example.com',
        phone: '555-123-4567',
        eventDate: future,
        eventType: 'brewery-winery',
        venuePlaceId: 'place-id',
        message: 'Booking for Friday night.',
      });
    expect(bookingWithService.status).toBe(200);

    expect(sendEmailSpy).toHaveBeenCalledTimes(3);
    expect(sendEmailSpy.mock.calls[0][5]).toContain('Service: Music & Media');
    expect(sendEmailSpy.mock.calls[0][5]).toContain('Message: Licensing question.');
    expect(sendEmailSpy.mock.calls[0][0]).toContain('>Music &amp; Media</td>');
    expect(sendEmailSpy.mock.calls[1][5]).not.toContain('Service:');
    expect(sendEmailSpy.mock.calls[1][5]).toContain('Message: General note.');
    expect(sendEmailSpy.mock.calls[2][5]).not.toContain('Service:');
    expect(sendEmailSpy.mock.calls[2][5]).toContain('Event Type: brewery-winery');
  });

  it('should wait unit tests finish before exiting', async () => { // eslint-disable-line vitest/expect-expect
    // eslint-disable-next-line no-promise-executor-return
    const delay = (ms: unknown) => new Promise((resolve) => setTimeout(() => resolve(true), ms as number));
    await delay(3000);
  });
});
