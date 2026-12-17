// web-jam-back#1313 — reading and cleaning stored weekend reports.
//
// The pages in test/fixtures/outreach-reports were rendered by the report writer itself
// (web-jam-tools src/book-gig/html.ts) at five points in its history, from fictional records.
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
});
