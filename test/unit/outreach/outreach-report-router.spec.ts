// web-jam-back#1314 — saving and serving weekend reports through the real routes and database.
//
// The fixture pages are fictional. Three were rendered with private notes, each marked PRIVATE-.
import fs from 'node:fs';
import path from 'node:path';
import app from '#src/index.js';
import reportModel from '#src/model/outreach/outreach-report-facade.js';
import { cleanReportHtml } from '#src/model/outreach/outreach-report-privacy.js';
import userModel from '#src/model/user/user-facade.js';
import authUtils from '#src/auth/authUtils.js';
import request from '../../helpers/api.js';

const readPage = (name: string): string => fs.readFileSync(
  path.resolve(import.meta.dirname, '../../fixtures/outreach-reports', `${name}.html`),
  'utf8',
);
const cleaned = (html: string): string => (cleanReportHtml(html) as { html: string }).html;

const PRIVATE_LAYOUTS = ['first-run-data', 'draft-text-scripts', 'current'];
const PRIVATE_PAGE = readPage('current');
const SAFE_PAGE = cleaned(PRIVATE_PAGE);
// Pages the reader refuses, each still holding a note.
const UNREADABLE_PAGES: [string, string, string][] = [
  ['a page cut off inside its data', 'truncated-page', PRIVATE_PAGE.slice(0, PRIVATE_PAGE.indexOf('PRIVATE-C'))],
  ['an unknown layout', 'unknown-markup', '<!DOCTYPE html><html><body><aside>PRIVATE-A</aside></body></html>'],
];

type StoredToken = { publishToken?: string | null };
const WITH_TOKEN: StoredToken = { publishToken: 'tok-1' };
// A report stored with a null token, and one stored before the field existed.
const WITHOUT_TOKEN: [string, StoredToken][] = [['null', { publishToken: null }], ['missing', {}]];

describe('weekend report privacy on the /outreach/report routes (web-jam-back#1314)', () => {
  const WEEKEND = '2031-04-04-to-2031-04-06';
  const origin = JSON.parse(process.env.AllowUrl || '{}').urls[0];
  let userId: string;

  const get = (query = '') => request(app).get(`/outreach/report/${WEEKEND}${query}`).set({ origin });
  const save = (body: { htmlContent: string; title?: string; publishToken?: string }) => request(app).post('/outreach/report')
    .set({ origin })
    .set('Authorization', `Bearer ${authUtils.createJWT({ _id: userId })}`)
    .send({ weekend: WEEKEND, ...body });
  const storedReport = () => reportModel.findOne({ weekend: WEEKEND });
  // Puts a page in the database as a save made before this check would have.
  const store = async (htmlContent: string, token = WITH_TOKEN) => {
    await reportModel.create({
      weekend: WEEKEND, title: 'Stored run', htmlContent, candidatesCount: 2, metadata: { mode: 'send' }, ...token,
    });
    if (!('publishToken' in token)) await reportModel.Schema.updateOne({ weekend: WEEKEND }, { $unset: { publishToken: 1 } });
    const report = await storedReport();
    expect(report?.publishToken).toBe(token.publishToken);
    return report;
  };

  beforeEach(async () => {
    await reportModel.deleteMany({ weekend: WEEKEND });
    const user = await userModel.create({
      name: 'Report privacy test', email: 'report-privacy-test@example.com', privileges: ['outreach:create'],
    });
    userId = String(user._id);
  });

  afterEach(async () => {
    await reportModel.deleteMany({ weekend: WEEKEND });
    await userModel.deleteMany({ _id: userId });
  });

  describe('saving', () => {
    const refused: [string, string, string][] = [
      ...PRIVATE_LAYOUTS.map((layout): [string, string, string] => [
        `private notes in the ${layout} layout`, 'htmlContent holds private venue notes', readPage(layout),
      ]),
      ...UNREADABLE_PAGES.map(([name, problem, html]): [string, string, string] => [
        name, `htmlContent cannot be checked for private venue notes (${problem})`, html,
      ]),
    ];

    it.each(refused)('refuses %s and leaves the previous report as it was', async (_name, message, htmlContent) => {
      const before = await store(SAFE_PAGE);

      const response = await save({ htmlContent, title: 'New run', publishToken: 'tok-2' });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ message });
      expect(await storedReport()).toEqual(before);
      const link = await get('?v=tok-1');
      expect(link.status).toBe(200);
      expect(link.body).toBe(SAFE_PAGE);
      expect((await get('?v=tok-2')).status).toBe(410);
    });

    it.each(refused)('stores nothing for %s when the weekend has no report', async (_name, message, htmlContent) => {
      const response = await save({ htmlContent });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ message });
      expect(await storedReport()).toBeNull();
      expect((await get()).status).toBe(404);
    });

    it.each([...PRIVATE_LAYOUTS, 'table-only-with-pay', 'table-only-without-pay'])(
      'accepts a safe page in the %s layout from a client that sends no token', async (layout) => {
        const htmlContent = cleaned(readPage(layout));

        const response = await save({ htmlContent });

        expect(response.status).toBe(201);
        expect(await storedReport()).toMatchObject({ htmlContent, publishToken: null });
        const page = await get();
        expect(page.status).toBe(200);
        expect(page.body).toBe(htmlContent);
        expect((await get('?v=tok-1')).status).toBe(410);
      },
    );

    it('replaces a report that was stored with private notes', async () => {
      await store(PRIVATE_PAGE);

      const response = await save({ htmlContent: SAFE_PAGE, publishToken: 'tok-2' });

      expect(response.status).toBe(200);
      expect(await storedReport()).toMatchObject({ htmlContent: SAFE_PAGE, publishToken: 'tok-2' });
      expect((await get('?v=tok-2')).body).toBe(SAFE_PAGE);
    });
  });

  describe('serving', () => {
    const pages: [string, string, number][] = [
      ['a safe page', SAFE_PAGE, 200],
      ['a page with private notes', PRIVATE_PAGE, 200],
      ...UNREADABLE_PAGES.map(([name, , html]): [string, string, number] => [name, html, 503]),
    ];
    const expectNoNote = (response: { body: unknown }) => {
      expect(JSON.stringify(response.body)).not.toContain('PRIVATE-');
    };

    it.each(pages)('serves %s on a bare and a matching link, and leaves it stored as it was', async (_name, html, status) => {
      const before = await store(html);

      for (const query of ['', '?v=tok-1', '?v=%20tok-1%20']) {
        const response = await get(query);

        expect(response.status).toBe(status);
        expectNoNote(response);
        if (status === 200) {
          expect(response.body).toBe(SAFE_PAGE);
          expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
          expect(response.headers['cache-control']).toBe('public, max-age=300');
        } else {
          expect(response.body).toEqual({ message: 'This outreach report is temporarily unavailable' });
          expect(response.headers['cache-control']).toBe('no-store');
        }
      }
      expect(await storedReport()).toEqual(before);
    });

    it.each(pages)('checks the version before the contents of %s', async (_name, html) => {
      const expectReplaced = async (query: string) => {
        const response = await get(query);
        expect(response.status).toBe(410);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body).toContain(`href="/outreach/report/${WEEKEND}"`);
        expectNoNote(response);
      };

      await store(html);
      for (const query of ['?v=stale', '?v=', '?v=%20', '?v=tok-1&v=tok-1', '?v=tok-1&v=tok-2']) await expectReplaced(query);
      for (const [, token] of WITHOUT_TOKEN) {
        await reportModel.deleteMany({ weekend: WEEKEND });
        await store(html, token);
        for (const query of ['?v=tok-1', '?v=', '?v=null', '?v=undefined']) await expectReplaced(query);
      }
    });

    it.each(WITHOUT_TOKEN)('serves a bare link to a report whose token is %s', async (_name, token) => {
      await store(PRIVATE_PAGE, token);
      const response = await get();
      expect(response.status).toBe(200);
      expect(response.body).toBe(SAFE_PAGE);
    });

    it('answers 404 for a weekend with no report, with or without a version', async () => {
      for (const query of ['', '?v=tok-1', '?v=']) {
        const response = await get(query);
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ message: `Outreach report for weekend '${WEEKEND}' not found` });
      }
    });
  });
});
