// The April 2–4, 2027 regression fixture (gig-outreach design 4.15.0,
// "Sending the April eligible list through both approvals"; web-jam-back#1299):
// 211 historically approved venues — 193 twice-pitched and silent, 18 since
// replied, declined or filled — plus 15 first pitches, 13 of them newly mined.
// The run goes through the controller's handlers over in-memory records and a
// fake mail transport; the same steps run on the real routes and Mongo test DB,
// at a smaller scale, in outreach-april-run-router.spec.ts. The number 208
// belongs to this dated example only.
import type { Request, Response } from 'express';

const sendMail = vi.fn((_input: { to: string; subject: string; html: string }) => Promise.resolve({ messageId: 'fake-transport' }));
vi.mock('#src/lib/mailer.js', () => ({ sendMail, default: { sendMail } }));

const { default: controller } = await import('#src/model/outreach/outreach-controller.js');
const { default: userModel } = await import('#src/model/user/user-facade.js');
const { default: venueModel } = await import('#src/model/venue/venue-facade.js');
const { default: gigModel } = await import('#src/model/gig/gig-facade.js');
const { default: templateModel } = await import('#src/model/template/template-facade.js');
const { default: outreachModel } = await import('#src/model/outreach/outreach-facade.js');
const { default: venueApprovalModel } = await import('#src/model/outreach/outreach-venue-approval-facade.js');
const { default: draftApprovalModel } = await import('#src/model/outreach/outreach-draft-approval-facade.js');
const { default: dispatchModel } = await import('#src/model/outreach/outreach-dispatch-facade.js');
const { buildRun, defineAprilRun, templateFor } = await import('./april-run-scenario.js');

type Json = Record<string, unknown>;
type Handler = (req: Request, res: Response) => Promise<unknown>;
// The query shapes the handlers send, as far as this store answers them.
interface InFilter { $in: unknown[] }
interface VenueFilter { _id?: InFilter; city?: InFilter }
interface GigFilter { venueId?: unknown; datetime?: { $lt?: Date; $gte?: Date } }
interface DispatchUpdate { $set?: Json; $addToSet?: { attemptedVenueIds?: string | { $each: string[] } } }
interface Gig { venueId: string; datetime: Date }
const data = buildRun({ silent: 193, returning: 3, upcoming: 3, dropped: 18, first: 15 });
const c = controller as unknown as Record<string, Handler>;

// Lean query results are copies, never the stored object.
const copy = <T>(value: T): T => (value ? structuredClone(value) : value);
const venues = new Map<string, Json>();
const records: Json[] = [];
let venueApproval: Json | null = null;
let draftApproval: Json | null = null;
const dispatches = new Map<string, Json>();
let ids = 0;
const nextId = () => `0000000000000000000${(ids += 1).toString(16)}`.slice(-24);
const stamp = (doc: Json) => Object.assign(doc, { updated_at: new Date(Date.now() + ids) });

function gigMatches(gig: Gig, filter: GigFilter): boolean {
  if ('venueId' in filter && (filter.venueId === null ? Boolean(gig.venueId) : String(gig.venueId) !== String(filter.venueId))) return false;
  const time = gig.datetime.getTime();
  if (filter.datetime?.$lt && !(time < filter.datetime.$lt.getTime())) return false;
  return !filter.datetime?.$gte || time >= filter.datetime.$gte.getTime();
}
const asFilter = <T>(filter: unknown) => filter as T;

function installStore() {
  vi.spyOn(userModel, 'findById').mockResolvedValue({ privileges: ['outreach:approve'] });
  vi.spyOn(venueModel, 'find').mockImplementation(async (query) => {
    const filter = asFilter<VenueFilter>(query);
    if (filter._id) return filter._id.$in.map((id) => copy(venues.get(String(id)))).filter((venue): venue is Json => Boolean(venue));
    return [...venues.values()].filter((venue) => venue.outreachEligible && filter.city?.$in.includes(venue.city)).map(copy);
  });
  vi.spyOn(venueModel, 'findById').mockImplementation(async (id) => copy(venues.get(String(id)) ?? null));
  vi.spyOn(venueModel, 'findByIdAndUpdate').mockResolvedValue({});
  vi.spyOn(gigModel, 'find').mockImplementation(async (query) => data.gigs.filter((gig) => gigMatches(gig, asFilter<GigFilter>(query))).map(copy));
  vi.spyOn(gigModel, 'findOne').mockResolvedValue(null);
  vi.spyOn(templateModel, 'findOne').mockImplementation(async (query) => templateFor(asFilter<Json>(query)));
  vi.spyOn(outreachModel, 'find').mockImplementation(async (query) => {
    const wanted = new Set(asFilter<{ venueId: InFilter }>(query).venueId.$in.map(String));
    return records.filter((record) => wanted.has(String(record.venueId))).map(copy);
  });
  vi.spyOn(outreachModel, 'create').mockImplementation(async (doc) => {
    const record = { _id: nextId(), ...doc, sentAt: doc.sentAt ?? new Date() };
    records.push(record);
    return copy(record) as never;
  });

  // One weekend, one approval of each kind: every lookup by batch or weekend finds it.
  vi.spyOn(venueApprovalModel, 'findOne').mockImplementation(async () => copy(venueApproval));
  vi.spyOn(venueApprovalModel, 'findLatestOne').mockImplementation(async () => copy(venueApproval));
  vi.spyOn(venueApprovalModel, 'findById').mockImplementation(async () => copy(venueApproval));
  vi.spyOn(venueApprovalModel, 'findOneAndUpdate').mockImplementation(async (query, doc) => {
    // { revision: null } also matches a record with no revision, as in Mongo.
    if (!venueApproval || (venueApproval.revision ?? null) !== asFilter<Json>(query).revision) return null;
    venueApproval = stamp({ ...venueApproval, ...copy(doc as Json) });
    return copy(venueApproval);
  });
  vi.spyOn(draftApprovalModel, 'findOne').mockImplementation(async () => copy(draftApproval));
  vi.spyOn(draftApprovalModel, 'findLatestOne').mockImplementation(async () => copy(draftApproval));
  vi.spyOn(draftApprovalModel, 'create').mockImplementation(async (doc) => {
    draftApproval = stamp({ _id: nextId(), ...copy(doc) });
    return copy(draftApproval) as never;
  });
  vi.spyOn(draftApprovalModel, 'findOneAndUpdate').mockImplementation(async (query, doc) => {
    // Conditional on the copy revision read, as in Mongo.
    if (!draftApproval || (draftApproval.revision ?? null) !== asFilter<Json>(query).revision) return null;
    draftApproval = stamp({ ...draftApproval, ...copy(doc as Json) });
    return copy(draftApproval);
  });
  vi.spyOn(dispatchModel, 'create').mockImplementation(async (doc) => {
    const dispatch = { _id: nextId(), ...copy(doc) };
    dispatches.set(String(doc.dispatchId), dispatch);
    return copy(dispatch) as never;
  });
  vi.spyOn(dispatchModel, 'findOne').mockImplementation(async (query) => copy(dispatches.get(String(asFilter<Json>(query).dispatchId)) ?? null));
  vi.spyOn(dispatchModel, 'findOneAndUpdate').mockImplementation(async (query, change) => {
    const dispatch = dispatches.get(String(asFilter<Json>(query).dispatchId))!;
    const update = change as DispatchUpdate;
    Object.assign(dispatch, update.$set);
    const attempted = update.$addToSet?.attemptedVenueIds;
    if (attempted) {
      const added = typeof attempted === 'string' ? [attempted] : attempted.$each;
      dispatch.attemptedVenueIds = [...new Set([...((dispatch.attemptedVenueIds as unknown[]) || []).map(String), ...added])];
    }
    return copy(dispatch);
  });
}

// The router's paths, mapped onto the handlers they reach. Query values arrive
// as strings, as Express's simple query parser gives them.
const routes: [RegExp, string, string][] = [
  [/^\/outreach\/candidates$/, 'GET', 'getCandidates'],
  [/^\/outreach\/preview$/, 'GET', 'previewByVenue'],
  [/^\/outreach\/approval\/(?:gate1|venue-set)\/([^/]+)$/, 'GET', 'getVenueApproval'],
  [/^\/outreach\/approval\/(?:gate1|venue-set)$/, 'POST', 'recordVenueApproval'],
  [/^\/outreach\/approval\/(?:gate2|draft-fingerprints)$/, 'POST', 'recordDraftApproval'],
  [/^\/outreach\/batch\/preflight$/, 'POST', 'preflightBatch'],
  [/^\/outreach\/batch$/, 'POST', 'sendBatch'],
];

async function call(method: string, path: string, payload: Json) {
  const route = routes.find(([pattern, verb]) => verb === method && pattern.test(path));
  if (!route) throw new Error(`no route for ${method} ${path}`);
  const [, batchId] = path.match(route[0])!;
  let status = 0;
  let body: unknown;
  const res = {
    status: (code: number) => { status = code; return res; },
    json: (value: unknown) => { body = structuredClone(value); return res; },
  } as unknown as Response;
  const query = method === 'GET' ? Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, String(value)])) : {};
  const req = { user: 'josh', params: batchId ? { batchId } : {}, query, body: method === 'POST' ? copy(payload) : {} };
  await c[route[2]].call(controller, req as unknown as Request, res);
  return { status, body };
}

beforeAll(() => {
  for (const venue of data.venueDocs) venues.set(venue._id, { ...venue });
  records.push(...data.records.map((record) => ({ _id: nextId(), ...record })));
  venueApproval = { _id: nextId(), ...copy(data.legacyApproval) };
});

beforeEach(() => {
  vi.restoreAllMocks();
  sendMail.mockClear();
  installStore();
});

describe('the April 2–4, 2027 eligible list through both approvals (web-jam-back#1299)', () => {
  it('holds the dated counts: 208 eligible of 211 approved plus 15 first pitches', () => {
    expect(data.ids('silent')).toHaveLength(193);
    expect(data.ids('dropped')).toHaveLength(18);
    expect(data.ids('first')).toHaveLength(15);
    expect(data.ids('silent').length + data.ids('first').length).toBe(208);
  });

  defineAprilRun(data, () => ({
    client: { get: (path, query = {}) => call('GET', path, query), post: (path, body) => call('POST', path, body) },
    setEligible: async (venueId, outreachEligible) => { venues.get(venueId)!.outreachEligible = outreachEligible; },
    findDispatch: async (dispatchId) => copy(dispatches.get(dispatchId) ?? null),
    findDraftApproval: async () => copy(draftApproval),
  }), sendMail, 30000);
});
