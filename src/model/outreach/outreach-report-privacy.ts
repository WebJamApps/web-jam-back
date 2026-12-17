// Reads a stored /book-gig weekend report and removes private venue notes from it
// ("Cleaning stored reports" in the gig-outreach design, web-jam-back#1313).
//
// Reports are written by web-jam-tools `src/book-gig/html.ts`. A page is accepted only when every
// element, attribute, text position and data field is one that writer has used. Anything else is
// refused with a code that never quotes the page, so a layout this reader does not know is
// reported instead of being guessed at. A page is never searched for note-like words: an email, a
// reply suggestion or an approval keeps its own text.
//
// When the writer's page changes, add what is new to the tables below, and add a page it renders
// to test/fixtures/outreach-reports.
import { createHash } from 'node:crypto';

export type ReportProblem =
  | 'unknown-markup' | 'unknown-text' | 'unknown-table' | 'truncated-page'
  | 'missing-data' | 'duplicate-data' | 'invalid-data' | 'unknown-data';

export type ReportReading =
  | { status: 'clean' | 'cleaned'; html: string }
  | { status: 'unreadable'; problem: ReportProblem };

class UnreadableReport extends Error {
  readonly problem: ReportProblem;

  constructor(problem: ReportProblem) {
    super(problem);
    this.name = 'UnreadableReport';
    this.problem = problem;
  }
}

function refuse(problem: ReportProblem): never {
  throw new UnreadableReport(problem);
}

// ---------------------------------------------------------------------------------------------
// Status labels. The writer builds these from dates and fixed words, never from a note, so a
// label with anything left over once those are taken out may be a note excerpt.

const LABEL_DATE = /\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?|(?:\d{1,2} )?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?: \d{1,2}\b)?(?:,? \d{4,6})?/g;
const LABEL_WORDS = [
  /Eligible \((?:60\+ days|Dispatched)\)|spacing off \(gigInterval=0\)|(?:clear|Sending) — nearest gig ~[\d.]+ mo away|no gigs yet/gi,
  /Don(?:'|&#0?39;)t contact until|Calendar full through|\((?:resumeBooking|bookedThrough)\)/gi,
  /Seasonal Hold|Contact Hold: Until|Booked Through|Gig Spacing(?:: +Show| Show)?|Direct Chat Active|Cooldown Active(?:: (?:Sent|Replied))?/gi,
  /No Booking Email|Out of State|Outside Target Area|Outreach turned off on venue record|Next gig/gi,
  /Returning · Last|Pitched|no reply recorded|not-interested|no-response|target-filled/gi,
  /\b(?:New|Last|Sending|clear|sent|replied|interested|booked|bounced|declined|draft|rejected)\b/gi,
];

function isStatusLabel(text: string): boolean {
  const rest = LABEL_WORDS.reduce((left, words) => left.replace(words, ''), text.replace(LABEL_DATE, ''));
  return /^[\s[\]·.,:;—-]*$/.test(rest);
}

// ---------------------------------------------------------------------------------------------
// Embedded run data. Each reader returns the value without its private fields, or refuses it.

type Reader = (value: unknown) => unknown;
type Fields = Record<string, Reader>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object'
  && value !== null && !Array.isArray(value);

const plain: Reader = (value) => {
  const items = Array.isArray(value) ? value : [value];
  return items.some((item) => typeof item === 'object' && item !== null) ? refuse('unknown-data') : value;
};

const label: Reader = (value) => (typeof value === 'string' && !isStatusLabel(value) ? refuse('unknown-data') : plain(value));

// A marker, never called: `record` leaves these fields out.
const privateNote: Reader = () => undefined;

const list = (item: Reader): Reader => (value) => {
  if (value === null) return value;
  return Array.isArray(value) ? value.map((entry) => item(entry)) : refuse('unknown-data');
};

const record = (fields: Fields): Reader => {
  const readers = new Map(Object.entries(fields));
  return (value) => {
    if (value === null) return value;
    if (!isObject(value)) return refuse('unknown-data');
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => readers.get(key) !== privateNote)
      .map(([key, entry]) => [key, (readers.get(key) ?? (() => refuse('unknown-data')))(entry)]));
  };
};

// A slot that holds an ID or a date, or the whole record it refers to.
const orRecord = (fields: Fields): Reader => {
  const whole = record(fields);
  return (value) => (isObject(value) ? whole(value) : plain(value));
};

const all = (names: string): Fields => Object.fromEntries(names.split(' ').map((name) => [name, plain]));

const weekend = orRecord(all('start end rawText label year month days'));

// Every field the venue schema has ever had, with those GET /venue and the writer add.
const venueFields: Fields = {
  ...all('_id __v created_at updated_at venueId name city address zipCode usState country region venueType contactName email'),
  ...all('secondaryEmail phone instagramUsername facebookPageId facebookUrl website status outreachEligible bookingStatus'),
  ...all('payAmount payTier lastVerified contactVerified inScope doNotContact interested gigInterval resumeBooking bookedThrough'),
  ...all('templateOverride relationshipStage originalsFit travelBand priority audienceAttention personalFavorite familyNearby'),
  ...all('familyNearbyOverride lastContacted bookedDate lastModifiedBy distanceMiles distanceKm lastPitchDate lastSentDate sentAt'),
  ...all('cooldownSentDate cooldownRepliedDate activeDirectChat conflictingGigDate gigDate isExcluded exclusionReason'),
  location: record(all('type coordinates')),
  locationFallback: record(all('city usState')),
  statusBadge: label,
  targetWeekend: weekend,
  reason: record({
    ...all('lastGigDate gigIntervalMonths nearestGigMonthsAway resumeBookingExpired resumeBooking bookedThrough conflictingGigDate'),
    ...all('gigDate cooldownSentDate cooldownRepliedDate lastSentDate sentAt activeDirectChat exclusionReason'),
    spacingNote: label,
    statusBadge: label,
    targetWeekend: weekend,
  }),
  touches: list(record({
    ...all('_id date type templateType outcome bookedDate outreachId actor'),
    targetWeekend: weekend,
    note: privateNote,
  })),
  notes: privateNote,
  bookingNotes: privateNote,
  contactNotes: privateNote,
  priorContactNotes: privateNote,
};
const venueRef = orRecord(venueFields);

const gig = orRecord({
  ...all('_id __v created_at updated_at date time datetime location city usState tickets duration promoImageUrl more artist'),
  ...all('announceImageUrl announcedAt'),
  announcements: list(record(all('at imageUrl'))),
  venue: venueRef,
  venueId: venueRef,
});

const sentRecord = record({
  ...all('_id __v created_at updated_at venueName location templateUsed targetDates bookingPeriod sentAt sentBy status outcomeAt'),
  ...all('outcomeBy bookedDate messageId gmailThreadId repliedAt replySnippet replyKind step nextTouchDue lastModifiedBy'),
  venue: venueRef,
  venueId: venueRef,
  targetWeekend: weekend,
  followUps: list(record(all('sentAt type messageId eventId step'))),
  // `notes` here is the comment on a reply, not a venue's Notes.
  suggestion: record(all('intent confidence action notes suggestedBookingStatus reviewed sentiment proposedBookingStatus '
    + 'proposedInterested rationale model')),
});

const runData = record({
  ...all('reportUrl reportPublishId shownEligibleIds shownListId shownDraftsId'),
  candidates: list(record({ ...venueFields, lastGig: gig, nextGig: gig, priorGigs: list(gig) })),
  pitches: list(record({
    ...all('venueName to secondaryTo contactName phone subject body htmlBody templateType templateStage customIntro customBody'),
    venueId: venueRef,
  })),
  batchDispatch: record({
    ...all('requested sent'),
    skipped: list(record({ ...all('venueName reason'), venueId: venueRef })),
    records: list(sentRecord),
  }),
  batches: list(record({
    ...all('requested sent timestamp'), candidateIds: list(venueRef), skippedVenueIds: list(venueRef),
  })),
  weekend,
  location: record(all('raw city state zip metroSlug isMetro cities includeSurrounding surroundingCities allLocations')),
  shownDrafts: list(record(all('venueId fingerprint'))),
  draftReview: record({
    ...all('batchId venueApprovalRevision targetWeekend targetDates bookingPeriod'),
    drafts: list(record(all('venueId venueName subject htmlBody templateStage customIntro customBody fingerprint'))),
  }),
});

// `<` is encoded so that no value can end the script element it sits in.
const scriptJson = (value: unknown): string => JSON.stringify(value).replaceAll('<', String.raw`\u003c`);

// The block must be exactly what serializing its own contents gives. A repeated key would
// otherwise keep a value in the page that parsing has already dropped.
function parseScriptJson(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text, so it is not passed on.
    return refuse('invalid-data');
  }
  return text === JSON.stringify(parsed) || text === scriptJson(parsed) ? parsed : refuse('invalid-data');
}

// The run data without private fields, or null when it had none.
function cleanRunData(text: string): string | null {
  const parsed = parseScriptJson(text);
  if (!isObject(parsed) || !Array.isArray(parsed.candidates) || !Array.isArray(parsed.pitches)) return refuse('unknown-data');
  const cleaned = runData(parsed);
  return JSON.stringify(cleaned) === JSON.stringify(parsed) ? null : scriptJson(cleaned);
}

// ---------------------------------------------------------------------------------------------
// Visible page. The elements each element may hold, named by tag and first class. A script is
// named by what it is for.

const CHILDREN = new Map(Object.entries({
  '': 'html',
  html: 'head body',
  head: 'meta title style',
  body: 'div.container script#run-data script#sort-link script#sort',
  'div.container': 'header.hero main footer',
  'header.hero': 'div.hero-tag h1 div.hero-grid',
  'div.hero-grid': 'div.stat-item',
  'div.stat-item': 'span.stat-label span.stat-val',
  main: 'section.section-block',
  'section.section-block': 'h2.section-title h3 p.section-note div.table-wrap div.pitch-list div.dispatch-banner',
  'p.section-note': 'code',
  'div.dispatch-banner': 'p',
  p: 'strong',
  'div.table-wrap': 'table.candidate-table',
  'table.candidate-table': 'thead tbody',
  thead: 'tr',
  tbody: 'tr',
  'thead tr': 'th',
  'tbody tr': 'td td.num-col td.venue-name td.snippet-cell',
  td: 'a.email-link span.badge br',
  'td.venue-name': 'strong',
  'div.pitch-list': 'p section.pitch-card',
  'section.pitch-card': 'header.pitch-header div.pitch-subject div.pitch-body-wrap div.suggestion-box',
  'header.pitch-header': 'div.pitch-title-wrap div.pitch-meta',
  'div.pitch-title-wrap': 'span.pitch-num h3.pitch-venue',
  'div.pitch-meta': 'a.meta-email span.meta-contact span.meta-phone span.meta-secondary span.meta-date span.to-label span.badge',
  'span.meta-contact': 'strong',
  'span.meta-phone': 'a.meta-email',
  'div.pitch-subject': 'strong span blockquote.reply-quote',
  'div.pitch-body-wrap': 'div.pitch-actions iframe.pitch-body-frame pre.pitch-body pre.pitch-body-raw script#draft-text',
  'div.pitch-actions': 'button.copy-btn',
  'div.suggestion-box': 'div',
  div: 'strong span.suggestion-action',
  footer: 'code',
}).map(([parent, names]) => [parent, new Set(names.split(' '))]));

const VOID_ELEMENTS = new Set(['meta', 'br']);
// Everything else appears at most once in its parent, so a second copy is not the writer's.
const REPEATED = new Set([
  'meta', 'div.stat-item', 'section.section-block', 'section.pitch-card', 'p', 'tr', 'th', 'td', 'div',
]);

const FIXED_PARAGRAPH = new RegExp([
  String.raw`^No pitches drafted\.$`,
  String.raw`^\d+ of \d+ venue pitch emails sent\.$`,
  String.raw`^Touch points logged on venue timelines and active campaigns created in MongoDB\.$`,
].join('|'));
// A position the writer fills with a public value or one of its own headings.
const ANY = /^/;
const TEXT = new Map(Object.entries({
  title: /^book-gig Outreach: /,
  'div.hero-tag': ANY,
  h1: ANY,
  'span.stat-label': ANY,
  'span.stat-val': ANY,
  'h2.section-title': ANY,
  h3: /^Skipped Venues \(\d+\)$/,
  'p.section-note': /^(?:Eligible list|Email drafts) ID:$/,
  code: /^(?:[\da-f]{12}|\/book-gig)$/,
  p: FIXED_PARAGRAPH,
  strong: /^(?:Dispatched|Subject|Response Snippet|AI Suggestion|Detected Intent|Notes):$/,
  'td.num-col': /^\d+$/,
  'td.venue-name strong': ANY,
  'td.snippet-cell': ANY,
  'a.email-link': ANY,
  'span.pitch-num': /^#\d+$/,
  'h3.pitch-venue': ANY,
  'a.meta-email': ANY,
  'span.meta-contact': /^Contact:$/,
  'span.meta-contact strong': ANY,
  'span.meta-phone': /^Tel:$/,
  'span.meta-secondary': ANY,
  'span.meta-date': /^Replied: [\w ,/]+$/,
  'span.to-label': /^To:$/,
  span: ANY,
  'blockquote.reply-quote': ANY,
  'button.copy-btn': /^Copy Email$/,
  'pre.pitch-body': ANY,
  'pre.pitch-body-raw': ANY,
  'span.suggestion-action': ANY,
  footer: /^(?:Generated by|• WebJamApps Music Outreach Engine)$/,
}));

// The copy button reads the draft out of the page, so its script never holds any of the draft.
const COPY_DRAFT = new RegExp([
  String.raw`^(?:navigator\.clipboard\.writeText\(document\.getElementById\('pitch-body-\d{1,3}(?:-plain)?'\)\.innerText\)`,
  String.raw`|const el = document\.getElementById\('pitch-body-\d{1,3}-plain'\); `,
  String.raw`const t = el \? JSON\.parse\(el\.textContent\) : ''; navigator\.clipboard\.writeText\(t\)); `,
  String.raw`this\.innerText='Copied!'; setTimeout\(\(\) => this\.innerText='Copy Email', 2000\)$`,
].join(''));
const BADGE = new RegExp([
  '^badge badge-(?:eligible|returning|seasonal-hold|gig-spacing|direct-chat|cooldown|no-booking-email|out-of-state',
  '|outside-target-area|sent|replied|interested|not-interested|no-response|booked|bounced|target-filled)$',
].join(''));
const VENUE_ID = /^[\w-]*$/;
const CONTACT_LINK = /^(?:mailto|tel):/;
const CONTACT_STYLE = /^color: var\(--text-secondary\); margin-right: 0\.5rem;$/;

// Each element's attributes, with every value the writer gives them. An element not listed here has
// at most its one class.
const ATTRIBUTES = new Map(Object.entries<Record<string, RegExp>>({
  html: { lang: /^en$/ },
  meta: { charset: /^UTF-8$/, name: /^viewport$/, content: /^width=device-width, initial-scale=1\.0$/ },
  h3: { style: /^font-size: 1\.05rem; margin: 1rem 0 0\.5rem 0; color: var\(--badge-amber-txt\);$/ },
  p: { style: /^color:(?:var\(--text-muted\);| var\(--text-secondary\); font-size: 0\.9rem;)$/ },
  tr: { 'data-venue-id': VENUE_ID },
  td: { colspan: /^\d$/, style: /^(?:color: var\(--badge-amber-txt\);|text-align:center; color:var\(--text-muted\);)$/ },
  'a.email-link': { href: CONTACT_LINK },
  'a.meta-email': { href: CONTACT_LINK },
  'span.badge': { class: BADGE },
  'span.stat-val': { style: /^(?:color: var\(--badge-(?:amber|green)-txt\);|font-size: 0\.95rem;)$/ },
  'span.meta-contact': { style: CONTACT_STYLE },
  'span.meta-phone': { style: CONTACT_STYLE },
  'span.meta-date': { style: /^margin-left: 0\.5rem; color: var\(--text-muted\);$/ },
  'section.section-block': { id: /^candidates-table$/ },
  'section.pitch-card': { class: /^pitch-card(?: pending-card)?$/, id: /^(?:pitch|pending-reply)-\d{1,3}$/, 'data-venue-id': VENUE_ID },
  'button.copy-btn': { onclick: COPY_DRAFT },
  'iframe.pitch-body-frame': {
    id: /^pitch-body-\d{1,3}$/,
    title: /^Draft email for /,
    sandbox: /^allow-same-origin$/,
    srcdoc: ANY,
    onload: /^this\.style\.height = \(this\.contentWindow\.document\.body\.scrollHeight \+ 24\) \+ 'px';$/,
  },
  'pre.pitch-body': { id: /^pitch-body-\d{1,3}$/ },
  // The only hidden element: the plain text of a draft, kept for its copy button.
  'pre.pitch-body-raw': { id: /^pitch-body-\d{1,3}-plain$/, style: /^display: none;$/ },
}).map(([name, attributes]) => [name, new Map(Object.entries(attributes))]));

// The tables the writer has shown. None has ever had a column for venue notes.
const TABLES = new Set([
  '#|Venue Name|Location|Booking Contact|Spacing Status',
  '#|Venue Name|Location|Contact Person|Phone|Booking Email|Spacing Status',
  '#|Venue Name|Location|Contact Person|Phone|Booking Email|Pay|Spacing Status',
  '#|Venue Name|Location|Status|Sent Date|Last Response Snippet',
  '#|Venue Name|Reason Skipped',
]);
const EMPTY_TABLE = /^No (?:venues found matching criteria|active outreach campaigns recorded)$/;

// Each kind of script, by all of its attributes.
const SCRIPT_KINDS: [string, RegExp][] = [
  ['script#run-data', /^ id="book-gig-run-data" type="application\/json"$/],
  ['script#draft-text', /^ type="application\/json" id="pitch-body-\d{1,3}-plain"$/],
  ['script#sort-link', /^ src="\/outreach\/table-sort\.js(?:\?v=\d{1,3})?"$/],
  ['script#sort', /^$/],
];
// SHA-256 of each version of the writer's inline table-sorting script.
const SORT_SCRIPTS = new Set([
  'e425910c39f66467602356715fb5cc942adf731d34f6fb0d398ea20d3e68c324',
  'c31e75b4c42473ef723c60c610cf6214a472054859db96daf852443974b47586',
]);

const TAG = /<(\/?)([a-z][a-z\d]*)((?: [a-z-]+="[^"]*")*)>/y;
const RAW_TEXT_END = { script: /<\/script/gi, style: /<\/style/gi };

// Style rules only: no comment or generated text, and nothing outside a rule.
const isStyleSheet = (css: string): boolean => !/\/\*|[\s;{]content\s*:/.test(css)
  && css.split('}').every((rule) => !rule.trim() || rule.includes('{'));

class ReportPage {
  data: { start: number; text: string } | null = null;

  private readonly html: string;

  private position = 0;

  // Each open element's name, with what it has held so far: child names, and '' for text.
  private readonly open: { name: string; held: Set<string> }[] = [{ name: '', held: new Set() }];

  private columns: string[] = [];

  private cells = 0;

  private isMessageRow = false;

  private hasVenueIds = false;

  constructor(html: string) {
    this.html = html;
  }

  // Walks the whole page, refusing the first thing the writer never wrote.
  read(): this {
    const doctype = '<!DOCTYPE html>';
    if (!this.html.startsWith(doctype)) refuse('unknown-markup');
    this.position = doctype.length;
    for (let next = this.html.indexOf('<', this.position); next !== -1; next = this.html.indexOf('<', this.position)) {
      this.readText(this.html.slice(this.position, next).trim());
      TAG.lastIndex = next;
      const tag = TAG.exec(this.html);
      if (!tag) return refuse(this.html.includes('>', next) ? 'unknown-markup' : 'truncated-page');
      this.position = TAG.lastIndex;
      if (!tag[1]) this.openElement(tag[2], tag[3]);
      // A browser ignores an attribute on an end tag, but the page would still hold it.
      else if (tag[3]) refuse('unknown-markup');
      else this.close(tag[2]);
    }
    if (this.open.length > 1 || this.position === doctype.length) refuse('truncated-page');
    this.readText(this.html.slice(this.position).trim());
    // Venue IDs and the data block arrived in the same version, so a page with only the first lost the second.
    if (!this.data && this.hasVenueIds) refuse('missing-data');
    return this;
  }

  private get parent(): string { return this.open.at(-1)!.name; }

  private get held(): Set<string> { return this.open.at(-1)!.held; }

  private readText(text: string): void {
    if (this.parent === 'th') this.columns.push(text);
    if (!text) return;
    if (!this.isKnownText(text)) refuse('unknown-text');
    this.held.add('');
  }

  private isKnownText(text: string): boolean {
    switch (this.parent) {
      case 'th': return true;
      case 'span.badge': return isStatusLabel(text);
      case 'td': {
        if (this.isMessageRow) return EMPTY_TABLE.test(text);
        // Beside its badge, a status cell holds only another label, such as the date already
        // pitched. Any other cell holds its text alone.
        return this.columns[this.cells - 1]?.endsWith('Status') ? isStatusLabel(text) : this.held.size === 0;
      }
      case 'div': return this.held.has('strong');
      default: return (TEXT.get(`${this.open.at(-2)?.name} ${this.parent}`) ?? TEXT.get(this.parent))?.test(text) ?? false;
    }
  }

  private openElement(tag: string, attributeText: string): void {
    const name = tag === 'script' ? (SCRIPT_KINDS.find(([, pattern]) => pattern.test(attributeText))?.[0] ?? tag)
      : this.checkAttributes(tag, attributeText);
    this.checkPlace(tag, name);
    if (tag === 'script') this.readScript(name);
    else if (tag === 'style') { if (!isStyleSheet(this.readRawText('style'))) refuse('unknown-markup'); } else {
      this.trackTable(tag, attributeText.includes(' colspan="'));
      if (!VOID_ELEMENTS.has(tag)) this.open.push({ name: tag === 'tr' ? `${this.parent} tr` : name, held: new Set() });
    }
  }

  // The element's name in CHILDREN, once all of its attributes are known.
  private checkAttributes(tag: string, attributeText: string): string {
    const attributes = new Map<string, string>();
    for (const [, key, value] of attributeText.matchAll(/ ([a-z-]+)="([^"]*)"/g)) {
      if (attributes.has(key)) refuse('unknown-markup');
      attributes.set(key, value);
    }
    const className = attributes.get('class')?.split(' ')[0];
    const name = className ? `${tag}.${className}` : tag;
    const known = ATTRIBUTES.get(name);
    for (const [key, value] of attributes) {
      if (!(known?.get(key)?.test(value) ?? (key === 'class' && value === className))) refuse('unknown-markup');
    }
    this.hasVenueIds ||= attributes.has('data-venue-id');
    return name;
  }

  private checkPlace(tag: string, name: string): void {
    if (name === 'script#run-data' && this.data) refuse('duplicate-data');
    const isMisplaced = !CHILDREN.get(this.parent)?.has(name) || (this.held.has(name) && !REPEATED.has(name))
      || (this.parent === 'td' && tag === 'a' && this.held.size > 0);
    if (isMisplaced) refuse(tag === 'table' ? 'unknown-table' : 'unknown-markup');
    this.held.add(name);
  }

  private trackTable(tag: string, isMessage: boolean): void {
    if (tag === 'table') this.columns = [];
    if (tag === 'tbody') this.checkColumns();
    if (tag === 'tr') { this.cells = 0; this.isMessageRow = false; }
    if (tag === 'td') { this.cells += 1; this.isMessageRow ||= isMessage; }
  }

  private checkColumns(): void {
    if (!TABLES.has(this.columns.join('|'))) refuse('unknown-table');
  }

  private close(tag: string): void {
    const { name } = this.open.length > 1 ? this.open.pop()! : this.open[0];
    if (name.split(' ').at(-1)!.split('.')[0] !== tag) refuse('unknown-markup');
    if (tag === 'thead') this.checkColumns();
    if (name === 'tbody tr' && this.cells !== (this.isMessageRow ? 1 : this.columns.length)) refuse('unknown-table');
  }

  // The text up to the element's end tag, as a browser finds it.
  private readRawText(tag: 'script' | 'style'): string {
    const endTag = RAW_TEXT_END[tag];
    endTag.lastIndex = this.position;
    const end = endTag.exec(this.html)?.index;
    if (end === undefined) return refuse('truncated-page');
    const text = this.html.slice(this.position, end);
    this.position = end + tag.length + 3;
    return this.html.startsWith(`</${tag}>`, end) ? text : refuse('unknown-markup');
  }

  private readScript(name: string): void {
    const bodyStart = this.position;
    const text = this.readRawText('script');
    switch (name) {
      case 'script#run-data':
        this.data = { start: bodyStart + text.length - text.trimStart().length, text: text.trim() };
        break;
      case 'script#draft-text':
        if (typeof parseScriptJson(text) !== 'string') refuse('unknown-data');
        break;
      case 'script#sort-link':
        if (text) refuse('unknown-markup');
        break;
      default:
        if (!SORT_SCRIPTS.has(createHash('sha256').update(text).digest('hex'))) refuse('unknown-markup');
    }
  }
}

// Checks a whole report page and removes private venue notes from its run data.
//
// `clean` returns the page unchanged. `cleaned` returns it with only the data block rewritten, so
// the emails, approvals, IDs, links and dispatch history stay as they were. `unreadable` means the
// page cannot be cleaned reliably. Its `problem` says why without quoting the page.
export function cleanReportHtml(html: string): ReportReading {
  try {
    const { data } = new ReportPage(html).read();
    const cleaned = data && cleanRunData(data.text);
    if (!data || cleaned === null) return { status: 'clean', html };
    return { status: 'cleaned', html: html.slice(0, data.start) + cleaned + html.slice(data.start + data.text.length) };
  } catch (e) {
    if (e instanceof UnreadableReport) return { status: 'unreadable', problem: e.problem };
    throw e;
  }
}
