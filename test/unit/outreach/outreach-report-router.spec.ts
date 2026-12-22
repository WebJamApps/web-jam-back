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
const LEGACY_PAGE = readPage('table-only-with-pay');
// A section the writer never shows, as the review added it.
const withVenueNotes = (html: string): string => html.replace('</main>', () => '<section class="section-block"><h2 class="section-title">Venue notes PRIVATE-Z</h2></section></main>');
const lastSection = (html: string): string => html.slice(html.lastIndexOf('<section class="section-block">'), html.indexOf('</main>'));
// The legacy page with its sections (0 pending, 1 campaigns, 2 batch, 3 eligible, 4 pitches) replaced by those `keep` returns.
const withLegacySections = (html: string, keep: (parts: string[]) => string[]): string => {
  const starts = [...html.matchAll(/<section class="section-block"/g)].map(match => match.index);
  const main = html.indexOf('</main>');
  const parts = starts.map((start, i) => html.slice(start, starts[i + 1] ?? main));
  return html.slice(0, starts[0]) + keep(parts).join('') + html.slice(main);
};
const withDraftNote = (part: string, note: string): string => part.replace('</pre>', () => ` ${note}</pre>`);
const NO_VENUES = '<tbody><tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No venues found matching criteria</td></tr></tbody>';
// The legacy page cut to its Pending and Pitches sections, with a note in a draft.
const pendingAndPitches = (html: string): string => withLegacySections(html, parts => [parts[0], withDraftNote(parts[4], 'PRIVATE-P')]);
// The legacy page cut to an empty candidate table and the drafts, with a note in a draft.
const emptyCandidatesAndPitches = (html: string): string => withLegacySections(html, parts => [
  parts[3].replace(/<tbody>[\s\S]*<\/tbody>/, () => NO_VENUES), withDraftNote(parts[4], 'PRIVATE-Q'),
]);
// A draft's subject line relabelled as a note, with a note as its value.
const withDraftLabelledNotes = (html: string): string => html.replace(
  /<strong>Subject:<\/strong> <span>[^<]*<\/span>/, () => '<strong>Notes:</strong> <span>PRIVATE-R</span>',
);
// The legacy page with one row of eight empty cells for its candidates, and a note in a draft.
const blankCandidateAndPitches = (html: string): string => withLegacySections(html, parts => [
  ...parts.slice(0, 3), parts[3].replace(/<tbody>[\s\S]*<\/tbody>/, () => `<tbody><tr>${'<td></td>'.repeat(8)}</tr></tbody>`),
  withDraftNote(parts[4], 'PRIVATE-S'),
]);
// A reply suggestion with one more row, whose label is empty and whose value is a note.
const withUnlabelledSuggestionRow = (html: string): string => html.replace(
  '<div><strong>Notes:', () => '<div><strong></strong>PRIVATE-T</div><div><strong>Notes:',
);
// The page's header with one more figure, whose label is empty and whose value is a note.
const withUnlabelledFigure = (html: string): string => html.replace(
  '<div class="hero-grid">', grid => `${grid}<div class="stat-item"><span class="stat-label"></span><span class="stat-val">PRIVATE-U</span></div>`,
);
// Pages the reader refuses. Most still hold a note.
const UNREADABLE_PAGES: [string, string, string][] = [
  ['a page cut off inside its data', 'truncated-page', PRIVATE_PAGE.slice(0, PRIVATE_PAGE.indexOf('PRIVATE-C'))],
  ['an unknown layout', 'unknown-markup', '<!DOCTYPE html><html><body><aside>PRIVATE-A</aside></body></html>'],
  ['a current page with a section the writer never shows', 'unknown-text', withVenueNotes(SAFE_PAGE)],
  ['a legacy page with a section the writer never shows', 'unknown-text', withVenueNotes(LEGACY_PAGE)],
  ['a blank page', 'unknown-layout', '<!DOCTYPE html><html><head></head><body></body></html>'],
  ['a legacy page without its tables', 'unknown-layout', LEGACY_PAGE.replaceAll(/<div class="table-wrap">[\s\S]*?<\/table>\s*<\/div>/g, '')],
  ['a current page with its drafts section shown twice', 'unknown-layout', SAFE_PAGE.replace('</main>', () => `${lastSection(SAFE_PAGE)}</main>`)],
  ['a legacy page cut to its pending replies and drafts', 'unknown-layout', pendingAndPitches(LEGACY_PAGE)],
  ['a legacy page cut to an empty candidate table and drafts', 'unknown-layout', emptyCandidatesAndPitches(LEGACY_PAGE)],
  ['a current page with a draft subject labelled as notes', 'unknown-text', withDraftLabelledNotes(SAFE_PAGE)],
  ['a legacy page with a draft subject labelled as notes', 'unknown-text', withDraftLabelledNotes(LEGACY_PAGE)],
  ['a legacy page with drafts beside a blank candidate row', 'unknown-table', blankCandidateAndPitches(LEGACY_PAGE)],
  ['a legacy page with an unlabelled row in a reply suggestion', 'unknown-layout', withUnlabelledSuggestionRow(LEGACY_PAGE)],
  ['a legacy page with an unlabelled figure in its header', 'unknown-layout', withUnlabelledFigure(LEGACY_PAGE)],
  ['a current page with an unlabelled figure in its header', 'unknown-layout', withUnlabelledFigure(SAFE_PAGE)],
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

    it.each([...PRIVATE_LAYOUTS, 'table-only-with-pay', 'table-only-without-pay', 'excluded-venues', 'empty-run'])(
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
    const expectReplaced = async (query: string) => {
      const response = await get(query);
      expect(response.status).toBe(410);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toContain(`href="/outreach/report/${WEEKEND}"`);
      expectNoNote(response);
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
      const before = await store(html);
      for (const query of ['?v=stale', '?v=', '?v=%20', '?v=tok-1&v=tok-1', '?v=tok-1&v=tok-2']) await expectReplaced(query);
      expect(await storedReport()).toEqual(before);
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

    // Written past the schema, which would refuse or convert each of these.
    const raw = () => reportModel.Schema.collection;
    const damaged: [string, () => Promise<unknown>][] = [
      ['null', () => raw().updateOne({ weekend: WEEKEND }, { $set: { htmlContent: null } })],
      ['empty', () => raw().updateOne({ weekend: WEEKEND }, { $set: { htmlContent: '' } })],
      ['missing', () => raw().updateOne({ weekend: WEEKEND }, { $unset: { htmlContent: '' } })],
      ['a number', () => raw().updateOne({ weekend: WEEKEND }, { $set: { htmlContent: 42 } })],
      ['an object', () => raw().updateOne({ weekend: WEEKEND }, { $set: { htmlContent: { notes: 'PRIVATE-O' } } })],
    ];
    it.each(damaged)('withholds a report whose stored page is %s, and answers a stale link with 410', async (_name, damage) => {
      await store(SAFE_PAGE);
      await damage();
      const before = await storedReport();
      for (const query of ['', '?v=tok-1']) {
        const response = await get(query);
        expect(response.status).toBe(503);
        expect(response.body).toEqual({ message: 'This outreach report is temporarily unavailable' });
        expect(response.headers['cache-control']).toBe('no-store');
      }
      for (const query of ['?v=stale', '?v=', '?v=tok-1&v=tok-2']) await expectReplaced(query);
      expect(await storedReport()).toEqual(before);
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
