// web-jam-back#1313 — reading and cleaning stored weekend reports.
//
// The pages in test/fixtures/outreach-reports were rendered by the report writer itself
// (web-jam-tools src/book-gig/html.ts) at six points in its history, from fictional records.
// Only their stylesheets were shortened. Every private field holds a PRIVATE- marker.
import fs from 'node:fs';
import path from 'node:path';
import { cleanReportHtml, type ReportProblem } from '#src/model/outreach/outreach-report-privacy.js';

interface TestVenue { _id: string; touches?: Record<string, unknown>[]; lastGig?: { venueId: TestVenue }; [key: string]: unknown }
interface TestRun {
  candidates: TestVenue[];
  pitches: Record<string, unknown>[];
  batchDispatch: { records: Record<string, unknown>[]; skipped: Record<string, unknown>[] };
  batches: { candidateIds: unknown[] }[];
  [key: string]: unknown;
}

const readPage = (name: string): string => fs.readFileSync(
  path.resolve(import.meta.dirname, '../../fixtures/outreach-reports', `${name}.html`),
  'utf8',
);
const DATA_BLOCK = /(<script id="book-gig-run-data" type="application\/json">\n)(.*)(\n {2}<\/script>)/;
const dataText = (html: string) => DATA_BLOCK.exec(html)![2];
const runData = (html: string) => JSON.parse(dataText(html)) as TestRun;
const encodeLessThan = (text: string) => text.replaceAll('<', () => ENCODED_LESS_THAN);

const ENCODED_LESS_THAN = String.raw`\u003c`;

const PRIVATE_FIELDS = ['notes', 'bookingNotes', 'contactNotes', 'priorContactNotes'];
const privateVenue = (): TestVenue => ({
  _id: 'venue-n',
  name: 'Nested Hall',
  notes: 'PRIVATE-A',
  bookingNotes: 'PRIVATE-B',
  contactNotes: 'PRIVATE-C',
  priorContactNotes: 'PRIVATE-D',
  touches: [{ type: 'call', date: '2026-07-20', note: 'PRIVATE-E' }],
});

// Removes the private fields by hand, so the expected data does not come from the code under test.
const removeNotes = (venue: TestVenue) => {
  for (const field of PRIVATE_FIELDS) delete venue[field];
  for (const touch of venue.touches ?? []) delete touch.note;
};

const cleanedHtml = (html: string) => {
  const reading = cleanReportHtml(html);
  expect(reading.status).toBe('cleaned');
  return (reading as { html: string }).html;
};

// The exact shape, so a refusal can never carry any of the page.
const refusal = (problem: ReportProblem) => ({ status: 'unreadable', problem });

const current = readPage('current');
const legacy = readPage('table-only-with-pay');
const withDataText = (text: string) => current.replace(DATA_BLOCK, (_all, open, _text, close) => `${open}${text}${close}`);
const withData = (edit: (run: TestRun) => void) => {
  const run = runData(current);
  edit(run);
  return withDataText(JSON.stringify(run));
};

describe('cleanReportHtml (web-jam-back#1313)', () => {
  describe('pages with embedded run data', () => {
    const layouts = ['first-run-data', 'draft-text-scripts', 'current'];

    it.each(layouts)('removes every private note from the %s layout and changes nothing else', (layout) => {
      const before = readPage(layout);
      const after = cleanedHtml(before);

      expect(before).toContain('PRIVATE-E-venue-1');
      expect(after).not.toContain('PRIVATE-');
      const expected = runData(before);
      for (const venue of expected.candidates) {
        removeNotes(venue);
        if (venue.lastGig) removeNotes(venue.lastGig.venueId);
      }
      expect(runData(after)).toEqual(expected);
      expect(after.replace(DATA_BLOCK, '')).toBe(before.replace(DATA_BLOCK, ''));
    });

    it.each(layouts)('changes nothing on a second pass over the %s layout', (layout) => {
      const after = cleanedHtml(readPage(layout));
      expect(cleanReportHtml(after)).toEqual({ status: 'clean', html: after });
    });

    it('keeps the approvals, shown IDs, emails, links and both dispatched batches', () => {
      const before = runData(current);
      const after = runData(cleanedHtml(current));
      for (const field of ['draftReview', 'shownEligibleIds', 'shownDrafts', 'shownListId', 'shownDraftsId', 'reportPublishId',
        'pitches', 'batchDispatch', 'batches']) {
        expect(before[field]).toBeDefined();
        expect(after[field]).toEqual(before[field]);
      }
      const accumulated = runData(cleanedHtml(readPage('first-run-data')));
      expect(accumulated.batchDispatch.records).toHaveLength(3);
      expect(accumulated.candidates.map((venue) => venue._id)).toContain('venue-1');
    });

    it('keeps a reply comment and an email that mentions notes', () => {
      const after = cleanedHtml(readPage('draft-text-scripts'));
      expect(runData(after).batchDispatch.records[0].suggestion).toMatchObject({ notes: 'REPLY-COMMENT' });
      expect(after).toContain('<div><strong>Notes:</strong> REPLY-COMMENT</div>');
      expect(runData(after).pitches[0].body).toContain('These notes are part of the email.');
    });

    it('reads a page written without notes as clean, with or without `<` encoded', () => {
      const run = runData(cleanedHtml(current));
      for (const text of [JSON.stringify(run), encodeLessThan(JSON.stringify(run))]) {
        const html = withDataText(text);
        expect(cleanReportHtml(html)).toEqual({ status: 'clean', html });
      }
    });

    it('cleans a venue record nested in a gig, dispatch record, skipped entry, pitch or earlier batch', () => {
      const html = withData((run) => {
        run.candidates[0].nextGig = { _id: 'gig-2', venue: privateVenue() };
        run.batchDispatch.records[0].venueId = privateVenue();
        run.batchDispatch.skipped[0].venueId = privateVenue();
        run.pitches[0].venueId = privateVenue();
        run.batches[0].candidateIds[0] = privateVenue();
      });
      const after = cleanedHtml(html);
      expect(after).not.toContain('PRIVATE-');
      expect(runData(after).batches[0].candidateIds[0]).toEqual({
        _id: 'venue-n', name: 'Nested Hall', touches: [{ type: 'call', date: '2026-07-20' }],
      });
    });

    it('keeps a search location saved with the older isMetro field', () => {
      const location = { raw: 'all', isMetro: false };
      expect(runData(cleanedHtml(withData((run) => { run.location = location; }))).location).toEqual(location);
    });

    it('encodes `<`, so no kept value can end the data block', () => {
      const html = withDataText(encodeLessThan(dataText(withData((run) => {
        run.pitches[0].customIntro = '</script><b>Hi</b>';
      }))));
      const after = cleanedHtml(html);
      expect(dataText(after)).not.toContain('<');
      expect(runData(after).pitches[0].customIntro).toBe('</script><b>Hi</b>');
    });
  });

  describe('older pages without embedded data', () => {
    it.each(['table-only-without-pay', 'table-only-with-pay'])('accepts the known %s layout unchanged', (layout) => {
      const html = readPage(layout);
      expect(cleanReportHtml(html)).toEqual({ status: 'clean', html });
    });

    it.each([
      ['a run whose emails were already sent', 'Eligible (Dispatched)'],
      ['a hold date mistyped with a five-digit year', 'Don&#39;t contact until 1 Jul 20277 (resumeBooking)'],
      ['a pitch saved with a retired status', 'declined'],
    ])('accepts the status label of %s, but not with a note after it', (_what, text) => {
      const withLabel = (words: string) => legacy.replaceAll('badge-eligible">New<', () => `badge-eligible">${words}<`);
      const html = withLabel(text);
      expect(html).toContain(text);
      expect(cleanReportHtml(html)).toEqual({ status: 'clean', html });
      expect(cleanReportHtml(withLabel(`${text} PRIVATE-A`))).toEqual(refusal('unknown-text'));
    });

    it('refuses a newer page that has lost its data block', () => {
      expect(cleanReportHtml(current.replace(DATA_BLOCK, ''))).toEqual(refusal('missing-data'));
    });
  });

  describe('data it cannot read', () => {
    const cases: [string, ReportProblem, string][] = [
      ['a second data block', 'duplicate-data', current.replace(DATA_BLOCK, (block) => `${block}\n  ${block}`)],
      ['a block cut off before its end', 'truncated-page', current.slice(0, current.indexOf('PRIVATE-C'))],
      ['incomplete JSON', 'invalid-data', withDataText('{"candidates":')],
      ['a note that ends the block early', 'unknown-text', withData((run) => { run.candidates[0].notes = 'PRIVATE-A </script> PRIVATE-F'; })],
      ['a repeated key hiding an earlier list', 'invalid-data',
        withDataText('{"candidates":[{"notes":"PRIVATE-A"}],"candidates":[],"pitches":[]}')],
      ['no candidate list', 'unknown-data', withDataText('{"pitches":[]}')],
      ['an unknown field on the run', 'unknown-data', withData((run) => { run.venueNotes = 'PRIVATE-A'; })],
      ['an unknown field on a venue', 'unknown-data', withData((run) => { run.candidates[0].ownerRemarks = 'PRIVATE-A'; })],
      ['an object where a plain value belongs', 'unknown-data', withData((run) => { run.candidates[0].phone = { notes: 'PRIVATE-A' }; })],
      ['a plain value where a record belongs', 'unknown-data', withData((run) => { run.draftReview = 'PRIVATE-A'; })],
      ['a plain value where a list belongs', 'unknown-data', withData((run) => { run.candidates[0].touches = 'PRIVATE-E' as never; })],
      ['a note used as a saved status', 'unknown-data', withData((run) => { run.candidates[0].statusBadge = 'PRIVATE-A'; })],
      ['a draft script that is not text', 'unknown-data',
        readPage('draft-text-scripts').replace(/(id="pitch-body-1-plain">)[^<]*/, '$1{"notes":"PRIVATE-A"}')],
    ];

    it.each(cases)('refuses %s', (_what, problem, html) => {
      expect(cleanReportHtml(html)).toEqual(refusal(problem));
    });

    it('accepts null in place of a record or a list', () => {
      expect(cleanReportHtml(withData((run) => {
        run.draftReview = null;
        run.candidates[0].touches = null as never;
      })).status).toBe('cleaned');
    });
  });

  describe('visible content it cannot vouch for', () => {
    const header = '<th>Spacing Status</th>';
    const cell = '<td>Exampleville, VA</td>';
    const cases: [string, ReportProblem, string, string][] = [
      ['a table with a Notes column', 'unknown-table', header, `${header}<th>Notes</th>`],
      ['a row with an extra cell', 'unknown-table', cell, `${cell}<td></td>`],
      ['a table with only a header', 'unknown-table', '<div class="pitch-list">',
        '<div class="table-wrap"><table class="candidate-table"><thead><tr><th>PRIVATE-A</th></tr></thead></table></div><div class="pitch-list">'],
      ['a table of another kind', 'unknown-table', '<table class="candidate-table">', '<table class="notes-table">'],
      ['a note beside a status', 'unknown-text', '>New</span>', '>New</span><br>PRIVATE-A'],
      ['a note in a status badge', 'unknown-text', '>New</span>', '>PRIVATE-A</span>'],
      ['a note beside a contact link', 'unknown-text', '>555-0100</a></td>', '>555-0100</a>PRIVATE-A</td>'],
      ['loose text', 'unknown-text', '<main>', '<main>PRIVATE-A'],
      ['an unknown paragraph', 'unknown-text', '<p><strong>Dispatched:', '<p>PRIVATE-A</p><p><strong>Dispatched:'],
      ['text after the page', 'unknown-text', '</html>', '</html>PRIVATE-A'],
      ['a comment', 'unknown-markup', '<main>', '<main><!-- PRIVATE-A -->'],
      ['an unknown attribute', 'unknown-markup', cell, '<td data-notes="PRIVATE-A">Exampleville, VA</td>'],
      ['a repeated attribute', 'unknown-markup', '<main>', '<main style="color: red;" style="color: red;">'],
      ['a tooltip', 'unknown-markup', cell, '<td title="PRIVATE-A">Exampleville, VA</td>'],
      ['a hidden element', 'unknown-markup', '<p><strong>Dispatched:', '<p style="display: none;"><strong>Dispatched:'],
      ['a second copy of a single element', 'unknown-markup', '<h1>', '<h1>PRIVATE-A</h1><h1>'],
      ['an unknown script', 'unknown-markup', '</body>', '<script>const note = "PRIVATE-A";</script></body>'],
      ['a comment in the stylesheet', 'unknown-markup', '<style>', '<style>/* PRIVATE-A */'],
      ['text in the stylesheet', 'unknown-markup', '</style>', 'PRIVATE-A</style>'],
      ['a mismatched end tag', 'unknown-markup', '</main>', '</section>'],
      ['an end tag a browser accepts but the writer never wrote', 'unknown-markup', '</style>', '</STYLE >'],
      ['another kind of page', 'unknown-markup', '<!DOCTYPE html>', '<p>PRIVATE-A</p>'],
    ];

    it.each(cases)('refuses %s', (_what, problem, from, to) => {
      expect(legacy).toContain(from);
      expect(cleanReportHtml(legacy.replace(from, () => to))).toEqual(refusal(problem));
    });

    it.each([['main', legacy], ['main', current], ['td', legacy], ['iframe', current], ['html', current]])(
      'refuses an attribute on the end tag </%s>',
      (tag, page) => {
        expect(page).toContain(`</${tag}>`);
        expect(cleanReportHtml(page.replace(`</${tag}>`, () => `</${tag} data-notes="PRIVATE-A">`))).toEqual(refusal('unknown-markup'));
      },
    );

    const copyDraft = (what: string) => `${what}; this.innerText='Copied!'; setTimeout(() => this.innerText='Copy Email', 2000)`;
    const copyNote = copyDraft("navigator.clipboard.writeText('PRIVATE-A')");
    const draftText = '<script type="application/json" id="pitch-body-1-plain">"PRIVATE-A"</script>';
    const misplaced: [string, string, string | RegExp, string][] = [
      ['an email body on a cell', legacy, '<td>', '<td srcdoc="PRIVATE-A">'],
      ['an email body on the stylesheet', legacy, '<style>', '<style srcdoc="PRIVATE-A">'],
      ['a draft title on a cell', legacy, '<td>', '<td title="Draft email for PRIVATE-A">'],
      ['a copy script on a cell', legacy, '<td>', `<td onclick="${copyNote}">`],
      ['a link on a cell', legacy, '<td>', '<td href="mailto:PRIVATE-A">'],
      ['a venue ID on a cell', legacy, '<td>', '<td data-venue-id="PRIVATE-A">'],
      ['a comment in a cell style', legacy, '<td>', '<td style="color: /* PRIVATE-A */ red">'],
      ['a note as a style value', legacy, '<td>', '<td style="color: PRIVATE-A;">'],
      ['a note in a copy button', current, / onclick="[^"]*"/, ` onclick="${copyNote}"`],
      ['a note beside the copied draft', current, / onclick="[^"]*"/,
        ` onclick="${copyDraft("const el = 'PRIVATE-A'; const t = 'PRIVATE-A'; navigator.clipboard.writeText(t)")}"`],
      ['a note in a loading script', current, / onload="[^"]*"/, ' onload="PRIVATE-A"'],
      ['a note as a badge class', legacy, 'class="badge badge-eligible"', 'class="badge badge-private-a"'],
      ['a second class', legacy, 'class="num-col"', 'class="num-col PRIVATE-A"'],
      ['a note as a venue ID', current, / data-venue-id="[^"]*"/, ' data-venue-id="PRIVATE-A was rude"'],
      ['draft text outside a draft', current, '</body>', `${draftText}</body>`],
      ['a second draft text in one draft', readPage('draft-text-scripts'), '<script type="application/json" id="pitch-body-1-plain">',
        `${draftText}<script type="application/json" id="pitch-body-1-plain">`],
      ['a sort script outside the end of the page', current, '<main>', '<main><script src="/outreach/table-sort.js?v=2"></script>'],
      ['text inside the linked sort script', current, '<script src="/outreach/table-sort.js?v=2">',
        '<script src="/outreach/table-sort.js?v=2">PRIVATE-A'],
    ];

    it.each(misplaced)('refuses %s', (_what, page, from, to) => {
      const changed = page.replace(from, () => to);
      expect(changed).not.toBe(page);
      expect(cleanReportHtml(changed)).toEqual(refusal('unknown-markup'));
    });

    const REPLY_DATE = '>Replied: Sep 13, 2026<';
    const withReplyDate = (text: string) => legacy.replace(REPLY_DATE, () => `>${text}<`);

    it.each([
      ['a note in place of the date', 'Replied: Owner is rude, only call after 5pm, cash only'],
      ['a note after the date', 'Replied: Sep 13, 2026, cash only'],
    ])('refuses %s a reply was received', (_what, text) => {
      expect(legacy).toContain(REPLY_DATE);
      expect(cleanReportHtml(withReplyDate(text))).toEqual(refusal('unknown-text'));
    });

    it.each(['Replied: May 2, 2026', 'Replied: Recently', 'Replied: Invalid Date'])('accepts the reply date "%s"', (text) => {
      const html = withReplyDate(text);
      expect(html).toContain(`>${text}<`);
      expect(cleanReportHtml(html)).toEqual({ status: 'clean', html });
    });

    // V8 gives up on a tag of 2^21 attributes (its regular expressions' 64 MiB backtracking stack)
    // with a RangeError. Half as many again keeps the case clear of that limit, and the page under
    // the 16 MiB that one database document can store.
    it('refuses a stored tag too long to read', () => {
      const html = legacy.replace('<main>', () => `<main${' a=""'.repeat(3 * 2 ** 20)}>`);
      expect(Buffer.byteLength(html)).toBeLessThan(16 * 2 ** 20);
      // The reader's tag pattern, to show that this page still overflows it.
      const tag = /<(\/?)([a-z][a-z\d]*)((?: [a-z-]+="[^"]*")*)>/y;
      tag.lastIndex = html.indexOf('<main');
      expect(() => tag.exec(html)).toThrow(RangeError);
      expect(cleanReportHtml(html)).toEqual(refusal('unknown-markup'));
    });

    it('refuses a page cut off anywhere', () => {
      for (const page of [legacy, current]) {
        for (let end = 0; end < page.trimEnd().length; end += 37) {
          expect(cleanReportHtml(page.slice(0, end)).status).toBe('unreadable');
        }
      }
    });

    it.each([
      'New', 'Sending — nearest gig ~3.5 mo away', 'Returning · Last: May 2', 'Returning · Last: 2026-05-02T23:00:00.000Z',
      '[Seasonal Hold: Jan 2099]', 'Contact Hold: Until Jan 2099', 'Don&#039;t contact until 15 Jan 2099 (resumeBooking)',
      'Calendar full through 31 Dec 2099 (bookedThrough)', 'Cooldown Active: Sent Nov 4', 'Direct Chat Active', 'No Booking Email',
      'Outreach turned off on venue record · Next gig: 4 Nov 2026',
    ])('accepts the status "%s"', (status) => {
      const html = legacy.replace('>New</span>', () => `>${status}</span>`);
      expect(cleanReportHtml(html)).toEqual({ status: 'clean', html });
    });
  });

  // web-jam-back#1314: the headings, sections, section orders, figures and parts of a page.
  describe('layouts the writer never produced', () => {
    // Escaped, because two headings and one hero tag carry an invisible variation selector (U+FE0F).
    const ELIGIBLE = '\u{1F4CA} Eligible Candidates';
    const EXCLUDED = '\u{26D4} Excluded / On-Hold Venues';
    const BATCH = '\u{1F680} Batch Outreach Dispatch Results';
    const PITCHES = '\u{2709}\u{FE0F} Personalized Pitches';
    const HERO_TAGS = [
      '\u{1F3B5} Target Outreach Discovery', '\u{1F680} Batch Outreach Dispatch', '\u{1F4EC} Outreach Response & Reply Tracking',
      '\u{1F4CB} Gate 1 Candidate Review', '\u{2709}\u{FE0F} Gate 2 Draft Copy Review',
    ];

    const nopay = readPage('table-only-without-pay');
    const safeCurrent = (cleanReportHtml(current) as { html: string }).html;
    // Replaces the first match, and stops the run when there is none, so no case can pass unchanged.
    const swap = (page: string, from: string | RegExp, to: string): string => {
      const changed = page.replace(from, () => to);
      if (changed === page) throw new Error(`the page has no ${String(from)}`);
      return changed;
    };
    // A page split around its sections. On the legacy pages they are 0 pending, 1 campaigns,
    // 2 batch, 3 eligible and 4 pitches. On the current page they are 0 eligible, 1 batch and 2 pitches.
    const sectionsOf = (html: string) => {
      const start = html.indexOf('<main>') + '<main>'.length;
      const end = html.indexOf('</main>');
      const inner = html.slice(start, end);
      const starts = [...inner.matchAll(/<section class="section-block"/g)].map((match) => match.index);
      return { head: html.slice(0, start) + inner.slice(0, starts[0]), parts: starts.map((at, i) => inner.slice(at, starts[i + 1])), tail: html.slice(end) };
    };
    const withSections = (html: string, edit: (parts: string[]) => string[]) => {
      const { head, parts, tail } = sectionsOf(html);
      return head + edit(parts).join('') + tail;
    };
    const retitle = (part: string, heading: string) => swap(part, /<h2 class="section-title">[^<]*<\/h2>/, `<h2 class="section-title">${heading}</h2>`);
    const withoutNotes = (html: string) => html.replaceAll(/\s*<p class="section-note">.*?<\/p>/g, '');
    const onlyRow = (part: string, row: string) => swap(part, /<tbody>[\s\S]*<\/tbody>/, `<tbody>\n${row}\n</tbody>`);
    const messageRow = (columns: number, text: string) => `<tr><td colspan="${columns}" style="text-align:center; color:var(--text-muted);">${text}</td></tr>`;
    const bannerOnly = (part: string) => swap(part, /\s*<h3[\s\S]*<\/div>(?=\s*<\/section>)/, '');
    const emptyRun = (page: string, columns: number) => [
      onlyRow(sectionsOf(page).parts[3], messageRow(columns, 'No venues found matching criteria')),
      `<section class="section-block">\n<h2 class="section-title">${PITCHES}</h2>\n<div class="pitch-list">\n`
        + '<p style="color:var(--text-muted);">No pitches drafted.</p>\n</div>\n</section>\n',
    ];
    const figures = (labels: string[]) => labels
      .map((text) => `<div class="stat-item"><span class="stat-label">${text}</span><span class="stat-val">1</span></div>`).join('');
    const HERO_GRID = /(?<=<div class="hero-grid">)[\s\S]*?(?=\s*<\/div>\s*<\/header>)/;
    const venueNotes = (page: string) => swap(page, '</main>',
      '<section class="section-block"><h2 class="section-title">Venue notes PRIVATE-A</h2></section></main>');
    const card = /<section class="pitch-card"[\s\S]*?<\/section>/.exec(legacy)![0];
    const replyCard = /<section class="pitch-card pending-card"[\s\S]*?<\/section>/.exec(legacy)![0];
    const sortScript = /<script>[\s\S]*?<\/script>/.exec(legacy)![0];
    const legacyReplies = sectionsOf(legacy).parts.slice(0, 2);
    const withDraftNote = (part: string) => swap(part, '<pre class="pitch-body" id="pitch-body-1">', '<pre class="pitch-body" id="pitch-body-1">PRIVATE-H ');

    const SUBJECT = /<strong>Subject:<\/strong> <span>[^<]*<\/span>/;
    const candidateRow = (name: string) => `<tr><td class="num-col">1</td><td class="venue-name">${name}</td>${'<td>x</td>'.repeat(5)}<td></td></tr>`;
    // The legacy page with one candidate row in place of its own, beside its drafts.
    const withCandidateRow = (row: string) => withSections(legacy, (p) => [...p.slice(0, 3), onlyRow(p[3], row), withDraftNote(p[4])]);

    const neverWritten: [string, ReportProblem, string][] = [
      ['an unknown section on the current page', 'unknown-text', venueNotes(safeCurrent)],
      ['an unknown section on a legacy page', 'unknown-text', venueNotes(legacy)],
      ['an unknown section holding a draft', 'unknown-text', swap(legacy, '</main>', '<section class="section-block"><h2 class="section-title">'
        + `Venue notes</h2><div class="pitch-list">${card.replace('Example Hall', 'PRIVATE-A')}</div></section></main>`)],
      ['a note as the hero tag', 'unknown-text', swap(legacy, /(?<=<div class="hero-tag">)[^<]*/, 'PRIVATE-A')],
      ['a note as a figure label', 'unknown-text', swap(legacy, '>Replies Matched<', '>PRIVATE-A<')],
      ['a figure label the writer never used', 'unknown-text', swap(legacy, '>Active Campaigns<', '>Active Pitches<')],
      ['a heading in other letters', 'unknown-text', swap(legacy, ELIGIBLE, 'eligible candidates')],
      ['a heading without its variation selector', 'unknown-text', swap(legacy, PITCHES, '\u{2709} Personalized Pitches')],
      ['a heading with an encoded ampersand', 'unknown-text', swap(legacy, 'Campaigns & Status', 'Campaigns &amp; Status')],
      ['a heading with an encoded emoji', 'unknown-text', swap(legacy, '\u{1F4CA} Eligible', '&#x1F4CA; Eligible')],
      ['a note after a heading', 'unknown-text', swap(legacy, `${ELIGIBLE}<`, `${ELIGIBLE} PRIVATE-A<`)],
      ['an extra figure', 'unknown-layout', swap(legacy, '<div class="hero-grid">', `<div class="hero-grid">${figures(['Active Campaigns'])}`)],
      ['an empty page', 'unknown-layout', '<!DOCTYPE html><html></html>'],
      ['an empty head and body', 'unknown-layout', '<!DOCTYPE html><html><head></head><body></body></html>'],
      ['a page without sections', 'unknown-layout', withSections(legacy, () => [])],
      ['a page without its tables', 'unknown-layout', legacy.replaceAll(/<div class="table-wrap">[\s\S]*?<\/table>\s*<\/div>/g, '')],
      ['a section with an empty heading', 'unknown-layout', swap(legacy, '</main>', '<section class="section-block"><h2 class="section-title"></h2></section></main>')],
      ['a second copy of a section', 'unknown-layout', withSections(legacy, (p) => [...p.slice(0, 4), p[3], p[4]])],
      ['drafts under the dispatch heading', 'unknown-layout', withSections(legacy, (p) => [p[0], p[1], retitle(p[4], BATCH), p[3]])],
      ['a reply card among the drafts', 'unknown-layout', swap(legacy, '<section class="pitch-card" id="pitch-2"', `${replyCard}\n<section class="pitch-card" id="pitch-2"`)],
      ['a draft among the reply cards', 'unknown-layout', swap(legacy, '<section class="pitch-card pending-card"', `${card}\n<section class="pitch-card pending-card"`)],
      ['a legacy page in the newer order', 'unknown-layout', withSections(legacy, (p) => [p[3], p[0], p[1], p[2], p[4]])],
      ['excluded venues on a legacy page', 'unknown-layout', withSections(legacy, (p) => [...p.slice(0, 4), retitle(p[3], EXCLUDED), p[4]])],
      ['a page without its footer', 'unknown-layout', swap(legacy, /\s*<footer>[\s\S]*<\/footer>/, '')],
      ['a table without its body', 'unknown-layout', swap(legacy, /<tbody>[\s\S]*?<\/tbody>/, '')],
      ['a suggestion box on a draft', 'unknown-layout', swap(legacy, card, card.replace(/<\/section>$/,
        () => '<div class="suggestion-box"><div><strong>Notes:</strong> PRIVATE-A</div></div>\n</section>'))],
      ['a legacy page cut to its reply reviews', 'unknown-layout', withSections(legacy, (p) => [p[0]])],
      ['a legacy page cut to its drafts', 'unknown-layout', withSections(legacy, (p) => [p[4]])],
      ['a legacy page cut to a dispatch banner', 'unknown-layout', withSections(legacy, (p) => [bannerOnly(p[2])])],
      ['a legacy page cut to reply reviews, a dispatch banner and drafts', 'unknown-layout',
        withSections(legacy, (p) => [p[0], bannerOnly(p[2]), p[4]])],
      ['reply reviews without their campaigns on a page with data', 'unknown-layout',
        withSections(safeCurrent, (p) => [p[0], legacyReplies[0], ...p.slice(1)])],
      // Without the data block the writer drafted pitches only for venues its candidate table named.
      ['drafts beside an empty candidate table on a legacy page', 'unknown-layout',
        withSections(legacy, (p) => [onlyRow(p[3], messageRow(8, 'No venues found matching criteria')), withDraftNote(p[4])])],
      ['drafts beside campaigns but no candidates on a legacy page', 'unknown-layout', withSections(legacy, (p) => [p[1], withDraftNote(p[4])])],
      // Each fixed label belongs to one place.
      ...[['the current page', safeCurrent], ['a legacy page', legacy]].flatMap(([where, page]): [string, ReportProblem, string][] => [
        [`a draft subject labelled as notes on ${where}`, 'unknown-text',
          swap(page, SUBJECT, '<strong>Notes:</strong> <span>PRIVATE-A</span>')],
        [`a draft subject labelled as a reply on ${where}`, 'unknown-layout',
          swap(page, SUBJECT, '<strong>Response Snippet:</strong> <span>PRIVATE-A</span>')],
        [`a draft subject with an empty label on ${where}`, 'unknown-layout', swap(page, SUBJECT, '<strong></strong> <span>PRIVATE-A</span>')],
        [`a draft subject with no label on ${where}`, 'unknown-layout', swap(page, SUBJECT, '<span>PRIVATE-A</span>')],
        [`a draft without its recipient on ${where}`, 'unknown-layout',
          swap(page, /<span class="to-label">To:<\/span>\s*<a [^>]*>[^<]*<\/a>/, '')],
        [`a draft without its body on ${where}`, 'unknown-layout',
          swap(page, /(?<=<\/button>\s*<\/div>)[\s\S]*?(?=\s*<\/div>\s*<\/section>)/, '')],
      ]),
      ['a reply labelled as a draft subject', 'unknown-layout', swap(legacy, '<strong>Response Snippet:</strong>', '<strong>Subject:</strong>')],
      ['a reply labelled as notes', 'unknown-text', swap(legacy, '<strong>Response Snippet:</strong>', '<strong>Notes:</strong>')],
      ['a dispatch count labelled as notes', 'unknown-text', swap(legacy, '<strong>Dispatched:</strong>', '<strong>Notes:</strong>')],
      ['a suggestion holding only notes', 'unknown-layout',
        swap(legacy, /(?<=<div class="suggestion-box">)[\s\S]*?(?=<div><strong>Notes:)/, '')],
      ['a suggestion with two notes', 'unknown-layout', swap(legacy, '<div><strong>Notes:', '<div><strong>Notes:</strong> PRIVATE-A</div><div><strong>Notes:')],
      // Each row of a suggestion has its own label and only what belongs after it.
      ...[
        ['with an empty label', '<div><strong></strong>PRIVATE-A</div>'],
        ['with a blank label', '<div><strong> </strong> PRIVATE-A</div>'],
        ['with an empty label and an action', '<div><strong></strong><span class="suggestion-action">PRIVATE-A</span></div>'],
        ['with an action and no label', '<div><span class="suggestion-action">PRIVATE-A</span></div>'],
        ['holding nothing', '<div></div>'],
      ].flatMap(([what, row]): [string, ReportProblem, string][] => [
        [`a suggestion row ${what} before its first row`, 'unknown-layout', swap(legacy, '<div><strong>AI Suggestion:', `${row}<div><strong>AI Suggestion:`)],
        [`a suggestion row ${what} before its intent`, 'unknown-layout', swap(legacy, '<div><strong>Detected Intent:', `${row}<div><strong>Detected Intent:`)],
        [`a suggestion row ${what} before its notes`, 'unknown-layout', swap(legacy, '<div><strong>Notes:', `${row}<div><strong>Notes:`)],
        [`a suggestion row ${what} after its notes`, 'unknown-layout', swap(legacy, /(?<=<div><strong>Notes:<\/strong>[^<]*<\/div>)/, row)],
      ]),
      ['a suggestion row with no label', 'unknown-text', swap(legacy, '<div><strong>Notes:', '<div>PRIVATE-A</div><div><strong>Notes:')],
      ['a suggestion with its rows out of order', 'unknown-layout',
        swap(legacy, /<div><strong>Detected Intent:[^\n]*\n\s*<div><strong>Notes:[^\n]*/, '<div><strong>Notes:</strong> x</div><div><strong>Detected Intent:</strong> x</div>')],
      ['an action in the intent row', 'unknown-layout',
        swap(legacy, '<strong>Detected Intent:</strong>', '<strong>Detected Intent:</strong> <span class="suggestion-action">PRIVATE-A</span>')],
      ['an action in the notes row', 'unknown-layout',
        swap(legacy, '<strong>Notes:</strong>', '<strong>Notes:</strong> <span class="suggestion-action">PRIVATE-A</span>')],
      ['a suggestion without its action', 'unknown-layout', swap(legacy, /<span class="suggestion-action">[^<]*<\/span>/, '')],
      ['a suggestion without its confidence', 'unknown-layout', swap(legacy, /\(Confidence: [^)]*\)/, '')],
      // Every other fixed label is there too, so no value stands without one.
      ['a header figure with an empty label', 'unknown-layout', swap(legacy, /(?<=<div class="hero-grid">)/,
        '<div class="stat-item"><span class="stat-label"></span><span class="stat-val">PRIVATE-A</span></div>')],
      ['a recipient with an empty label', 'unknown-layout', swap(legacy, '<span class="to-label">To:</span>', '<span class="to-label"></span>')],
      ['a contact with no label', 'unknown-layout', swap(legacy, /(?<=<span class="meta-contact"[^>]*>)\s*Contact:/, '')],
      ['a dispatch count with an empty label', 'unknown-layout', swap(legacy, '<strong>Dispatched:</strong>', '<strong></strong>')],
      ['a note in place of the confidence', 'unknown-text', swap(legacy, /\(Confidence: [^)]*\)/, 'PRIVATE-A')],
      // A candidate row names its venue in the venue column.
      ['drafts beside a row of empty cells', 'unknown-table', withCandidateRow(`<tr>${'<td></td>'.repeat(8)}</tr>`)],
      ['drafts beside a row naming a venue in another column', 'unknown-table',
        withCandidateRow(`<tr><td class="num-col">1</td><td></td><td class="venue-name"><strong>Example Hall</strong></td>${'<td></td>'.repeat(5)}</tr>`)],
      ['drafts beside a row with an empty venue cell', 'unknown-layout', withCandidateRow(candidateRow(''))],
      ['drafts beside a row with an empty venue name', 'unknown-layout', withCandidateRow(candidateRow('<strong> </strong>'))],
      ['drafts beside a row with an invisible venue name', 'unknown-layout', withCandidateRow(candidateRow('<strong>&nbsp;&#8203;</strong>'))],
      ['a campaign row of empty cells', 'unknown-table', withSections(legacy, (p) => [p[0], onlyRow(p[1], `<tr>${'<td></td>'.repeat(6)}</tr>`), ...p.slice(2)])],
      ['a section note on a legacy page', 'missing-data', swap(legacy, `${PITCHES}</h2>`,
        `${PITCHES}</h2><p class="section-note">Email drafts ID: <code>0123456789ab</code></p>`)],
      ['the candidates table ID on a legacy page', 'missing-data', swap(legacy,
        new RegExp(String.raw`<section class="section-block">(?=\s*<h2 class="section-title">${ELIGIBLE})`, 'u'),
        '<section class="section-block" id="candidates-table">')],
    ];

    it.each(neverWritten)('refuses %s', (_what, problem, html) => {
      expect(cleanReportHtml(html)).toEqual(refusal(problem));
    });

    const written: [string, string][] = [
      ['excluded venues after the candidates', withSections(safeCurrent, (p) => [
        p[0], retitle(withoutNotes(p[0]).replace(' id="candidates-table"', ''), EXCLUDED), p[1], p[2],
      ])],
      ['a page with data but no section notes', withoutNotes(safeCurrent)],
      ['a page with data in the older order', withSections(withoutNotes(safeCurrent).replace(' id="candidates-table"', ''), (p) => [p[1], p[0], p[2]])],
      ['reply reviews beside their campaigns on a page with data', withSections(safeCurrent, (p) => [p[0], ...legacyReplies, ...p.slice(1)])],
      ['an empty run', withSections(legacy, () => emptyRun(legacy, 8))],
      ['an empty run from before the pay column', withSections(nopay, () => emptyRun(nopay, 7))],
      ['replies only', swap(withSections(legacy, (p) => p.slice(0, 2)), /<h1>[^<]*<\/h1>/, '<h1>All Active Campaigns</h1>')],
      ['no active campaigns', withSections(legacy, (p) => [p[0], onlyRow(p[1], messageRow(6, 'No active outreach campaigns recorded')), ...p.slice(2)])],
      ['a dispatch with nothing skipped', withSections(legacy, (p) => [p[0], p[1], bannerOnly(p[2]), ...p.slice(3)])],
      ['a reply with no suggestion', swap(legacy, /\s*<div class="suggestion-box">[\s\S]*?<\/div>\s*<\/div>(?=\s*<\/section>)/, '')],
      ['a reply suggestion without notes', swap(legacy, /<div><strong>Notes:<\/strong>[^<]*<\/div>/, '')],
      ['a reply suggestion whose intent and notes are blank',
        swap(swap(legacy, /(?<=<strong>Detected Intent:<\/strong>)[^<]*/, '  '), /(?<=<strong>Notes:<\/strong>)[^<]*/, '  ')],
      ['a reply suggestion of unknown confidence', swap(legacy, /\(Confidence: [^)]*\)/, '(Confidence: \u{2014})')],
      ['a venue named in another script', withSections(legacy, (p) => [...p.slice(0, 3), onlyRow(p[3], candidateRow('<strong>\u{5C45}\u{9152}\u{5C4B}</strong>')), p[4]])],
      ['a draft with an empty subject', swap(legacy, SUBJECT, '<strong>Subject:</strong> <span></span>')],
      ['the three reply figures', swap(legacy, /<div class="stat-item">\s*<span class="stat-label">Replies Matched<\/span>[\s\S]*?<\/div>/, '')],
      ['the dispatch figures', swap(legacy, HERO_GRID, figures(['Target Location', 'Batch Sent', 'Skipped', 'Dispatched']))],
      ['the default figures', swap(legacy, HERO_GRID, figures(['Target Location', 'Candidates', 'Pitches Ready', 'Generated']))],
      ['the first sort script on a page from before the pay column', swap(nopay, '</body>', `${sortScript}\n</body>`)],
      // A stored page from a build off the writer's history: the 7-column table, no data block, and
      // only the linked sort script, with no version.
      ['the linked sort script alone on a page without data', swap(nopay, '</body>', '<script src="/outreach/table-sort.js"></script>\n</body>')],
      ['drafts without candidates on a page with data', withSections(safeCurrent, (p) => [p[2]])],
      ['a heading on its own lines', swap(legacy, `>${ELIGIBLE}</h2>`, `>\n          ${ELIGIBLE}\n        </h2>`)],
      ['the excluded-venues layout', readPage('excluded-venues')],
      ['the empty-run layout', readPage('empty-run')],
    ];

    it.each(written)('accepts %s', (_what, html) => {
      expect(cleanReportHtml(html)).toEqual({ status: 'clean', html });
    });

    it.each(HERO_TAGS)('accepts the hero tag "%s"', (tag) => {
      const html = legacy.replace(/(?<=<div class="hero-tag">)[^<]*/, () => tag);
      expect(html).toContain(`<div class="hero-tag">${tag}</div>`);
      expect(cleanReportHtml(html)).toEqual({ status: 'clean', html });
    });
  });
});
