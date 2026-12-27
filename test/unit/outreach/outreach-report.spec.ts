/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import mongoose from 'mongoose';
import request from '../../helpers/api.js';

// The real page check, which one test makes fail outright (web-jam-back#1314).
vi.mock('#src/model/outreach/outreach-report-privacy.js', async importOriginal => {
  const reader = await importOriginal<typeof import('#src/model/outreach/outreach-report-privacy.js')>();
  return { ...reader, cleanReportHtml: vi.fn(reader.cleanReportHtml) };
});

const { default: controller, TABLE_SORT_JS } = await import('#src/model/outreach/outreach-controller.js');
const { default: userModel } = await import('#src/model/user/user-facade.js');
const { default: reportModel } = await import('#src/model/outreach/outreach-report-facade.js');
const { cleanReportHtml } = await import('#src/model/outreach/outreach-report-privacy.js');
const { default: routeUtils } = await import('#src/lib/routeUtils.js');
const { default: authUtils } = await import('#src/auth/authUtils.js');
const { default: router } = await import('#src/model/outreach/outreach-router.js');

const c = controller as any;
const oid = () => new mongoose.Types.ObjectId().toString();
const MISSING_USER = { message: 'user not found' };

// A page the report writer rendered from fictional records with no private notes. Any other HTML is
// refused (web-jam-back#1314); outreach-report-router.spec.ts covers what is refused and cleaned.
const SAFE_PAGE = fs.readFileSync(
  path.resolve(import.meta.dirname, '../../fixtures/outreach-reports/table-only-with-pay.html'),
  'utf8',
);

describe('Outreach Report Endpoints (web-jam-back#1052)', () => {
  let status = 0;
  let payload: any;
  let headers: Record<string, string> = {};
  let rawBody: any;

  const resStub: any = {
    status: (s: number) => {
      status = s;
      return {
        json: (obj: any) => { payload = obj; return obj; },
        send: (body: any) => { rawBody = body; return body; },
      };
    },
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
  };

  const origFindOneAndDelete = reportModel.findOneAndDelete;
  const origListIndex = reportModel.listIndex;

  beforeEach(() => {
    status = 0;
    payload = undefined;
    headers = {};
    rawBody = undefined;
    reportModel.findOneAndDelete = origFindOneAndDelete;
    reportModel.listIndex = origListIndex;
    vi.restoreAllMocks();
  });

  const asAgent = (privileges = ['outreach:create', 'outreach:edit', 'outreach:delete']) => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges }));
  };

  const asApprover = () => asAgent(['outreach:approve']);

  const asNonOutreach = () => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ privileges: ['venue:view'] }));
  };

  // web-jam-back#1084 — the index's "administrator login" is a userType role
  // check (mirrors venue/template/gig/promo's ALLOWED_ROLES), independent of
  // the outreach:* privilege gate every other authenticated route in this
  // file uses.
  const asAdmin = (userType = 'JaM-admin') => {
    (userModel as any).findById = vi.fn(() => Promise.resolve({ userType }));
  };

  describe('POST /outreach/report (saveReport)', () => {
    it('rejects unauthenticated requests (401)', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), body: { weekend: '2026-10-16-to-2026-10-18', htmlContent: '<p>Report</p>' } };
      await c.saveReport(req, resStub);
      expect(status).toBe(401);
      expect(payload.message).toContain('user not found');
    });

    it('rejects unauthorized users without outreach privileges (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid(), body: { weekend: '2026-10-16-to-2026-10-18', htmlContent: '<p>Report</p>' } };
      await c.saveReport(req, resStub);
      expect(status).toBe(403);
    });

    it('rejects missing or empty weekend (400)', async () => {
      asAgent();
      const req: any = { user: oid(), body: { htmlContent: '<p>Report</p>' } };
      await c.saveReport(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('weekend is required');

      const reqEmpty: any = { user: oid(), body: { weekend: '   ', htmlContent: '<p>Report</p>' } };
      await c.saveReport(reqEmpty, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('weekend is required');
    });

    it('rejects missing or empty htmlContent (400)', async () => {
      asAgent();
      const req: any = { user: oid(), body: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.saveReport(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('htmlContent is required');

      const reqEmpty: any = { user: oid(), body: { weekend: '2026-10-16-to-2026-10-18', htmlContent: '   ' } };
      await c.saveReport(reqEmpty, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('htmlContent is required');
    });

    it('creates a new report with 201 status when not previously existing', async () => {
      asAgent();
      const reportId = oid();
      (reportModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (reportModel as any).create = vi.fn((data: any) => Promise.resolve({ _id: reportId, ...data }));

      const req: any = {
        user: oid(),
        body: {
          weekend: '2026-10-16-to-2026-10-18',
          title: 'October 16-18 Weekend Run',
          htmlContent: SAFE_PAGE,
          candidatesCount: 15,
          dispatchedCount: 10,
          metadata: { metro: 'salem-roanoke' },
        },
      };

      await c.saveReport(req, resStub);
      expect(status).toBe(201);
      expect(payload._id).toBe(reportId);
      expect(payload.weekend).toBe('2026-10-16-to-2026-10-18');
      expect(payload.title).toBe('October 16-18 Weekend Run');
      expect(payload.htmlContent).toBe(SAFE_PAGE);
      expect(payload.candidatesCount).toBe(15);
      expect(payload.dispatchedCount).toBe(10);
      expect((reportModel as any).create).toHaveBeenCalledWith(expect.objectContaining({
        weekend: '2026-10-16-to-2026-10-18',
        title: 'October 16-18 Weekend Run',
      }));
    });

    it('uses fallback default title when title is omitted', async () => {
      asAgent();
      const reportId = oid();
      (reportModel as any).findOne = vi.fn(() => Promise.resolve(null));
      (reportModel as any).create = vi.fn((data: any) => Promise.resolve({ _id: reportId, ...data }));

      const req: any = {
        user: oid(),
        body: {
          weekend: '2026-10-16-to-2026-10-18',
          htmlContent: SAFE_PAGE,
        },
      };

      await c.saveReport(req, resStub);
      expect(status).toBe(201);
      expect((reportModel as any).create).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Outreach Report - 2026-10-16-to-2026-10-18',
      }));
    });

    it('updates an existing report with 200 status when already existing', async () => {
      asApprover();
      const existingId = oid();
      (reportModel as any).findOne = vi.fn(() => Promise.resolve({ _id: existingId, weekend: '2026-10-16-to-2026-10-18' }));
      (reportModel as any).findByIdAndUpdate = vi.fn((id: string, data: any) => Promise.resolve({ _id: id, ...data }));

      const req: any = {
        user: oid(),
        body: {
          weekend: '2026-10-16-to-2026-10-18',
          title: 'Updated Title',
          htmlContent: SAFE_PAGE,
        },
      };

      await c.saveReport(req, resStub);
      expect(status).toBe(200);
      expect(payload._id).toBe(existingId);
      expect(payload.title).toBe('Updated Title');
      expect((reportModel as any).findByIdAndUpdate).toHaveBeenCalledWith(existingId, expect.objectContaining({
        weekend: '2026-10-16-to-2026-10-18',
        title: 'Updated Title',
      }));
    });

    it('returns 500 when database throws', async () => {
      asAgent();
      (reportModel as any).findOne = vi.fn(() => Promise.reject(new Error('Mongo connection drop')));

      const req: any = {
        user: oid(),
        body: {
          weekend: '2026-10-16-to-2026-10-18',
          htmlContent: SAFE_PAGE,
        },
      };

      await c.saveReport(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'This outreach report could not be saved' });
    });

    it('answers a page check that fails outright with a 500 naming nothing inside, not a 401 from the route', async () => {
      asAgent();
      vi.mocked(cleanReportHtml).mockImplementationOnce(() => { throw new Error('reader failed at PRIVATE-X'); });
      const findOne = vi.fn<typeof reportModel.findOne>();
      reportModel.findOne = findOne;
      const req = { user: oid(), headers: {}, body: { weekend: '2026-10-16-to-2026-10-18', htmlContent: SAFE_PAGE } };

      // The route wrapper answers 401 with the message of anything the handler throws.
      await routeUtils.makeAction(
        req as unknown as Parameters<typeof routeUtils.makeAction>[0],
        resStub,
        'saveReport',
        c,
        { ...authUtils, ensureAuthenticated: () => Promise.resolve() },
      )();

      expect(cleanReportHtml).toHaveBeenCalledWith(SAFE_PAGE);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'This outreach report could not be saved' });
      expect(findOne).not.toHaveBeenCalled();
    });
  });

  describe('GET /outreach/report/:weekend (getReport)', () => {
    it('returns 400 when weekend param is missing/empty', async () => {
      const req: any = { params: { weekend: '   ' } };
      await c.getReport(req, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('weekend parameter is required');
    });

    it('returns 404 when report document does not exist', async () => {
      (reportModel as any).findOne = vi.fn(() => Promise.resolve(null));
      const req: any = { params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.getReport(req, resStub);
      expect(status).toBe(404);
      expect(payload.message).toContain("Outreach report for weekend '2026-10-16-to-2026-10-18' not found");
    });

    it('withholds a report document with empty htmlContent as an uncached 503', async () => {
      (reportModel as any).findOne = vi.fn(() => Promise.resolve({ weekend: '2026-10-16-to-2026-10-18', htmlContent: '' }));
      const req: any = { params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.getReport(req, resStub);
      expect(status).toBe(503);
      expect(headers['Cache-Control']).toBe('no-store');
      expect(payload).toEqual({ message: 'This outreach report is temporarily unavailable' });
    });

    it('serves HTML report with Content-Type: text/html and 200 status', async () => {
      (reportModel as any).findOne = vi.fn(() => Promise.resolve({
        weekend: '2026-10-16-to-2026-10-18',
        htmlContent: SAFE_PAGE,
      }));

      const req: any = { params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.getReport(req, resStub);
      expect(status).toBe(200);
      expect(headers['Content-Type']).toBe('text/html; charset=utf-8');
      expect(headers['Cache-Control']).toBe('public, max-age=300');
      expect(rawBody).toBe(SAFE_PAGE);
    });

    it('returns 500 when database throws on retrieval', async () => {
      (reportModel as any).findOne = vi.fn(() => Promise.reject(new Error('Mongo read error')));
      const req: any = { params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.getReport(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'This outreach report could not be read' });
    });
  });

  describe('report permission lookups through the signed-in routes', () => {
    const app = express().use('/outreach', router);

    it.each(['get', 'delete'] as const)('stops %s before report storage if the user lookup fails', async method => {
      const userId = oid();
      vi.spyOn(authUtils, 'ensureAuthenticated').mockImplementation(async req => { req.user = userId; });
      vi.spyOn(userModel, 'findById').mockRejectedValue(new Error('PRIVATE-X'));
      const list = vi.spyOn(reportModel, 'listIndex').mockResolvedValue([]);
      const remove = vi.spyOn(reportModel, 'findOneAndDelete').mockResolvedValue(null);

      const response = method === 'get'
        ? await request(app).get('/outreach/report')
        : await request(app).delete('/outreach/report/2026-10-16-to-2026-10-18');
      expect(userModel.findById).toHaveBeenCalledWith(userId);
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Outreach permissions could not be checked.' });
      expect(list).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });
  });

  describe('GET /outreach/report (listReports, web-jam-back#1084)', () => {
    it('rejects a missing user (401)', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid() };
      await c.listReports(req, resStub);
      expect(status).toBe(401);
      expect(payload).toEqual(MISSING_USER);
    });

    it('rejects a non-administrator holding outreach:* capabilities (403) — an agent capability is not an admin login', async () => {
      asApprover();
      const req: any = { user: oid() };
      await c.listReports(req, resStub);
      expect(status).toBe(403);
      expect(payload).toEqual({ message: 'administrator login required' });
    });

    it('rejects a plain user with no admin role (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid() };
      await c.listReports(req, resStub);
      expect(status).toBe(403);
      expect(payload).toEqual({ message: 'administrator login required' });
    });

    it('allows a JaM-admin login and returns records without htmlContent, newest updated_at first', async () => {
      asAdmin('JaM-admin');
      const older = {
        _id: oid(), weekend: '2026-10-16-to-2026-10-18', title: 'Older', candidatesCount: 15, dispatchedCount: 10, updated_at: new Date('2026-09-01'),
      };
      const newer = {
        _id: oid(), weekend: '2026-12-11-to-2026-12-13', title: 'Newer', candidatesCount: 8, dispatchedCount: 8, updated_at: new Date('2026-09-05'),
      };
      // listIndex already sorts + projects — assert the controller relays the
      // facade's own result untouched, newest-updated first.
      reportModel.listIndex = vi.fn(() => Promise.resolve([newer, older]));
      const req: any = { user: oid() };
      await c.listReports(req, resStub);
      expect(status).toBe(200);
      expect(payload).toEqual([newer, older]);
      expect(payload.every((r: any) => !('htmlContent' in r))).toBe(true);
    });

    it('allows a Developer login', async () => {
      asAdmin('Developer');
      reportModel.listIndex = vi.fn(() => Promise.resolve([]));
      const req: any = { user: oid() };
      await c.listReports(req, resStub);
      expect(status).toBe(200);
      expect(payload).toEqual([]);
    });

    it('returns 500 when the database throws', async () => {
      asAdmin();
      vi.spyOn(reportModel, 'listIndex').mockRejectedValue(new Error('PRIVATE-X'));
      const req: any = { user: oid() };
      await c.listReports(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'Outreach reports could not be listed.' });
    });
  });

  describe('GET /outreach/table-sort.js (getTableSortScript)', () => {
    it('serves static table sorting JavaScript with application/javascript Content-Type and immutable cache', () => {
      const req: any = {};
      c.getTableSortScript(req, resStub);
      expect(status).toBe(200);
      expect(headers['Content-Type']).toBe('application/javascript; charset=utf-8');
      expect(headers['Cache-Control']).toBe('public, max-age=31536000, immutable');
      expect(rawBody).toContain('initTableSorting');
      expect(rawBody).toContain('copyPitch');
    });

    it('includes sequential row re-indexing logic in served script', () => {
      const req: any = {};
      c.getTableSortScript(req, resStub);
      expect(status).toBe(200);
      expect(rawBody).toContain('.num-col');
      expect(rawBody).toContain('numCell.textContent = String(idx + 1)');
    });

    it('re-numbers row numbers sequentially when sorting rows via TABLE_SORT_JS', () => {
      let sortCol1Handler: (() => void) | null = null;
      const makeTh = (colIndex: number) => ({
        classList: { add: vi.fn() },
        appendChild: vi.fn(),
        getAttribute: vi.fn(() => null),
        setAttribute: vi.fn(),
        removeAttribute: vi.fn(),
        querySelector: vi.fn(() => ({ textContent: '' })),
        addEventListener: vi.fn((event: string, handler: () => void) => {
          if (event === 'click' && colIndex === 1) sortCol1Handler = handler;
        }),
      });

      const th0 = makeTh(0);
      const th1 = makeTh(1);

      const row1Cell0 = { textContent: '1', innerText: '1' };
      const row1Cell1 = { textContent: 'Zeta Venue', innerText: 'Zeta Venue' };
      const row1 = {
        children: [row1Cell0, row1Cell1],
        querySelector: vi.fn((sel: string) => (sel === '.num-col' ? row1Cell0 : null)),
      };

      const row2Cell0 = { textContent: '2', innerText: '2' };
      const row2Cell1 = { textContent: 'Alpha Venue', innerText: 'Alpha Venue' };
      const row2 = {
        children: [row2Cell0, row2Cell1],
        querySelector: vi.fn((sel: string) => (sel === '.num-col' ? row2Cell0 : null)),
      };

      const rowsList: any[] = [row1, row2];
      const tbodyMock: any = {
        querySelectorAll: vi.fn(() => rowsList),
        appendChild: vi.fn((r: any) => {
          const idx = rowsList.indexOf(r);
          if (idx !== -1) rowsList.splice(idx, 1);
          rowsList.push(r);
        }),
      };

      const tableMock: any = {
        querySelectorAll: vi.fn((sel: string) => (sel === 'thead th' ? [th0, th1] : [])),
        querySelector: vi.fn((sel: string) => (sel === 'tbody' ? tbodyMock : null)),
      };

      const docMock: any = {
        querySelectorAll: vi.fn((sel: string) => (sel === 'table.candidate-table' ? [tableMock] : [])),
        createElement: vi.fn(() => ({ className: '', textContent: '' })),
        readyState: 'complete',
      };

      // eslint-disable-next-line sonarjs/code-eval
      new Function('document', TABLE_SORT_JS)(docMock);

      expect(sortCol1Handler).toBeDefined();
      if (sortCol1Handler) {
        (sortCol1Handler as () => void)();
      }

      // After sorting by column 1 asc ("Alpha Venue" before "Zeta Venue"):
      // row2 (Alpha Venue) is now row 0, row1 (Zeta Venue) is now row 1.
      expect(row2Cell0.textContent).toBe('1');
      expect(row1Cell0.textContent).toBe('2');
    });
  });

  describe('DELETE /outreach/report/:weekend (deleteReport)', () => {
    it('rejects a missing user (401)', async () => {
      (userModel as any).findById = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.deleteReport(req, resStub);
      expect(status).toBe(401);
      expect(payload).toEqual(MISSING_USER);
    });

    it('rejects unauthorized users without outreach privileges (403)', async () => {
      asNonOutreach();
      const req: any = { user: oid(), params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.deleteReport(req, resStub);
      expect(status).toBe(403);
      expect(payload).toEqual({ message: 'missing outreach:create/outreach:edit/outreach:delete/outreach:approve capability' });
    });

    it('returns 400 when weekend param is missing/empty', async () => {
      asAgent();
      const req: any = { user: oid(), params: { weekend: '   ' } };
      await c.deleteReport(req, resStub);
      expect(status).toBe(400);
      expect(payload).toEqual({ message: 'weekend parameter is required' });
    });

    it('returns 404 when report to delete is not found', async () => {
      asAgent();
      (reportModel as any).findOneAndDelete = vi.fn(() => Promise.resolve(null));
      const req: any = { user: oid(), params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.deleteReport(req, resStub);
      expect(status).toBe(404);
      expect(payload.message).toContain("Outreach report for weekend '2026-10-16-to-2026-10-18' not found");
    });

    it('deletes report and returns 200 success message', async () => {
      asAgent();
      (reportModel as any).findOneAndDelete = vi.fn(() => Promise.resolve({ weekend: '2026-10-16-to-2026-10-18' }));
      const req: any = { user: oid(), params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.deleteReport(req, resStub);
      expect(status).toBe(200);
      expect(payload.message).toContain("Outreach report for weekend '2026-10-16-to-2026-10-18' deleted successfully");
      expect((reportModel as any).findOneAndDelete).toHaveBeenCalledWith({ weekend: '2026-10-16-to-2026-10-18' });
    });

    it('returns 500 when database throws on delete', async () => {
      asAgent();
      vi.spyOn(reportModel, 'findOneAndDelete').mockRejectedValue(new Error('PRIVATE-X'));
      const req: any = { user: oid(), params: { weekend: '2026-10-16-to-2026-10-18' } };
      await c.deleteReport(req, resStub);
      expect(status).toBe(500);
      expect(payload).toEqual({ message: 'The outreach report could not be deleted.' });
    });

    // web-jam-back#1084 acceptance criterion: "the index holds no record of
    // its own" — deleteReport and listReports both delegate to the SAME
    // underlying mongoose Schema (see outreach-report-facade.ts), so removing
    // a document via findOneAndDelete removes it from listIndex's result in
    // the same action, with no separate index record to reconcile. This test
    // exercises that wiring at the Schema level rather than stubbing the
    // facade methods independently, so a regression that breaks the shared
    // collection would fail it.
    it('removes the weekend from the index in the same action as the delete (index is a view, no record of its own)', async () => {
      const docs: Array<Record<string, unknown>> = [
        {
          _id: oid(), weekend: '2026-10-16-to-2026-10-18', title: 'October run', htmlContent: '<p>A</p>', updated_at: new Date('2026-09-01'),
        },
        {
          _id: oid(), weekend: '2026-12-11-to-2026-12-13', title: 'December run', htmlContent: '<p>B</p>', updated_at: new Date('2026-09-05'),
        },
      ];
      const origSchemaFindOneAndDelete = reportModel.Schema.findOneAndDelete;
      const origSchemaFind = reportModel.Schema.find;
      const removeByWeekend = async (weekend: string) => {
        const idx = docs.findIndex((d) => d.weekend === weekend);
        if (idx === -1) return null;
        const [removed] = docs.splice(idx, 1);
        return removed;
      };
      const projectAndSortIndex = async () => docs
        .map(({ htmlContent, ...rest }) => rest)
        .sort((a: any, b: any) => b.updated_at.getTime() - a.updated_at.getTime());
      (reportModel.Schema as any).findOneAndDelete = vi.fn((query: any) => (
        { lean: () => ({ exec: () => removeByWeekend(query.weekend) }) }
      ));
      (reportModel.Schema as any).find = vi.fn(() => (
        { sort: () => ({ lean: () => ({ exec: projectAndSortIndex }) }) }
      ));

      try {
        asAdmin();
        await c.listReports({ user: oid() }, resStub);
        expect(status).toBe(200);
        expect(payload).toHaveLength(2);
        expect(payload.map((r: any) => r.weekend).sort()).toEqual(
          ['2026-10-16-to-2026-10-18', '2026-12-11-to-2026-12-13'].sort(),
        );

        asAgent();
        await c.deleteReport({ user: oid(), params: { weekend: '2026-10-16-to-2026-10-18' } }, resStub);
        expect(status).toBe(200);

        asAdmin();
        await c.listReports({ user: oid() }, resStub);
        expect(status).toBe(200);
        expect(payload).toHaveLength(1);
        expect(payload[0].weekend).toBe('2026-12-11-to-2026-12-13');
      } finally {
        (reportModel.Schema as any).findOneAndDelete = origSchemaFindOneAndDelete;
        (reportModel.Schema as any).find = origSchemaFind;
      }
    });
  });

  // Closed report publish-token case list, design "Publish-token check on report links" (D-113).
  describe('publish token on report links (D-113)', () => {
    const WEEKEND = '2027-04-02-to-2027-04-04';
    const HTML = SAFE_PAGE;

    // The stored report as the controller reads it, and the request shapes it takes.
    interface StoredReport { _id?: string; weekend: string; htmlContent?: unknown; publishToken?: string | null }
    type GetReq = Parameters<typeof controller.getReport>[0];
    type SaveReq = Parameters<typeof controller.saveReport>[0];
    type SaveBody = { weekend: string; htmlContent: string; publishToken?: unknown };
    type FindOne = typeof reportModel.findOne;
    type FindOneResult = Awaited<ReturnType<FindOne>>;
    const asFound = (doc: StoredReport | null) => doc as FindOneResult;

    const stored = (publishToken: string | null) => {
      reportModel.findOne = vi.fn<FindOne>(() => Promise.resolve(asFound({ weekend: WEEKEND, htmlContent: HTML, publishToken })));
    };
    const getReq = (weekend: string, query?: Record<string, unknown>) => ({ params: { weekend }, query } as unknown as GetReq);
    const get = (query?: Record<string, unknown>) => controller.getReport(getReq(WEEKEND, query), resStub);
    const save = (body: SaveBody) => controller.saveReport({ user: oid(), body } as unknown as SaveReq, resStub);

    const expectServed = () => {
      expect(status).toBe(200);
      expect(headers['Content-Type']).toBe('text/html; charset=utf-8');
      expect(headers['Cache-Control']).toBe('public, max-age=300');
      expect(rawBody).toBe(HTML);
    };
    const expectReplaced = () => {
      expect(status).toBe(410);
      expect(headers['Content-Type']).toBe('text/html; charset=utf-8');
      expect(headers['Cache-Control']).toBe('no-store');
      expect(rawBody).not.toBe(HTML);
      expect(rawBody).toContain('replaced');
      expect(rawBody).toContain(`href="/outreach/report/${WEEKEND}"`);
      expect(rawBody).not.toMatch(/<script/i);
    };

    it('row 1: a bare URL serves the stored HTML', async () => {
      stored('tok-1');
      await get({});
      expectServed();
    });

    it('row 2: a matching ?v= serves the stored HTML', async () => {
      stored('tok-1');
      await get({ v: 'tok-1' });
      expectServed();
    });

    it('row 3: a mismatched ?v= gets the replaced-report page', async () => {
      stored('tok-2');
      await get({ v: 'tok-1' });
      expectReplaced();
    });

    it('row 4: ?v= on a report stored without a token gets the replaced-report page', async () => {
      stored(null);
      await get({ v: 'tok-1' });
      expectReplaced();
    });

    it('row 5: an empty ?v= gets the replaced-report page', async () => {
      stored('tok-1');
      await get({ v: '' });
      expectReplaced();
    });

    it('row 6: a repeated ?v= gets the replaced-report page, with no TypeError', async () => {
      stored('tok-1');
      await get({ v: ['tok-1', 'tok-2'] });
      expectReplaced();
    });

    it('row 7: ?v= for a weekend with no report is a 404', async () => {
      reportModel.findOne = vi.fn<FindOne>(() => Promise.resolve(null));
      await get({ v: 'tok-1' });
      expect(status).toBe(404);
      expect(payload.message).toContain(`Outreach report for weekend '${WEEKEND}' not found`);
    });

    it.each<[string, unknown]>([['empty', ''], ['null', null], ['missing', undefined], ['a number', 42], ['an object', { notes: 'PRIVATE-O' }]])(
      'row 10: a stored page that is %s is an uncached 503 on a bare or matching link, and 410 on a stale one',
      async (_name, htmlContent) => {
        reportModel.findOne = vi.fn<FindOne>(() => Promise.resolve(asFound({ htmlContent, weekend: WEEKEND, publishToken: 'tok-1' })));
        for (const query of [{}, { v: 'tok-1' }]) {
          headers = {};
          await get(query);
          expect(status).toBe(503);
          expect(payload).toEqual({ message: 'This outreach report is temporarily unavailable' });
          expect(headers['Cache-Control']).toBe('no-store');
        }
        headers = {};
        await get({ v: 'tok-2' });
        expectReplaced();
      },
    );

    it('row 8: an overwrite without a token clears it, so the earlier ?v= link is refused', async () => {
      asAgent();
      const id = oid();
      let doc: StoredReport | null = null;
      reportModel.findOne = vi.fn<FindOne>(() => Promise.resolve(asFound(doc)));
      reportModel.create = vi.fn<typeof reportModel.create>(data => {
        doc = { _id: id, ...data } as unknown as StoredReport;
        return Promise.resolve(doc as unknown as Awaited<ReturnType<typeof reportModel.create>>);
      });
      reportModel.findByIdAndUpdate = vi.fn<typeof reportModel.findByIdAndUpdate>((_id, data) => {
        doc = { ...doc, ...data } as unknown as StoredReport;
        return Promise.resolve(doc as unknown as Awaited<ReturnType<typeof reportModel.findByIdAndUpdate>>);
      });
      const body = { weekend: WEEKEND, htmlContent: HTML };
      await save({ ...body, publishToken: ' tok-1 ' });
      expect(status).toBe(201);
      expect(doc).toMatchObject({ publishToken: 'tok-1' });
      await get({ v: 'tok-1' });
      expectServed();

      await save(body);
      expect(status).toBe(200);
      expect(doc).toMatchObject({ publishToken: null });
      await get({ v: 'tok-1' });
      expectReplaced();
    });

    it('row 9: a non-string publishToken is a 400', async () => {
      asAgent();
      reportModel.findOne = vi.fn<FindOne>(() => Promise.resolve(null));
      const create = vi.fn<typeof reportModel.create>();
      reportModel.create = create;
      await save({ weekend: WEEKEND, htmlContent: HTML, publishToken: 123 });
      expect(status).toBe(400);
      expect(payload.message).toBe('publishToken must be a string');
      expect(create).not.toHaveBeenCalled();
    });

    it('a blank publishToken is stored as null', async () => {
      asAgent();
      reportModel.findOne = vi.fn<FindOne>(() => Promise.resolve(null));
      const create = vi.fn<typeof reportModel.create>(data => Promise.resolve(data as unknown as Awaited<ReturnType<typeof reportModel.create>>));
      reportModel.create = create;
      await save({ weekend: WEEKEND, htmlContent: HTML, publishToken: '   ' });
      expect(status).toBe(201);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ publishToken: null }));
    });

    it('escapes the weekend in the replaced-report page', async () => {
      const weekend = '<b>"x"</b>';
      reportModel.findOne = vi.fn<FindOne>(() => Promise.resolve(asFound({ weekend, htmlContent: HTML, publishToken: 'tok-1' })));
      await controller.getReport(getReq(weekend, { v: 'other' }), resStub);
      expect(status).toBe(410);
      expect(rawBody).not.toContain('<b>');
      expect(rawBody).toContain('&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
      expect(rawBody).toContain(`href="/outreach/report/${encodeURIComponent(weekend)}"`);
    });
  });

  describe('OutreachReport Facade and Schema', () => {
    it('findOneAndDelete delegates to mongoose Schema.findOneAndDelete', async () => {
      const mockExec = vi.fn(() => Promise.resolve({ weekend: '2026-10-16-to-2026-10-18' }));
      const mockLean = vi.fn(() => ({ exec: mockExec }));
      (reportModel.Schema as any).findOneAndDelete = vi.fn(() => ({ lean: mockLean }));

      const res = await reportModel.findOneAndDelete({ weekend: '2026-10-16-to-2026-10-18' });
      expect(res).toEqual({ weekend: '2026-10-16-to-2026-10-18' });
      expect((reportModel.Schema as any).findOneAndDelete).toHaveBeenCalledWith({ weekend: '2026-10-16-to-2026-10-18' });
    });

    it('listIndex projects htmlContent away and sorts newest updated_at first (web-jam-back#1084)', async () => {
      const records = [{ weekend: '2026-12-11-to-2026-12-13' }, { weekend: '2026-10-16-to-2026-10-18' }];
      const mockExec = vi.fn(() => Promise.resolve(records));
      const mockLean = vi.fn(() => ({ exec: mockExec }));
      const mockSort = vi.fn(() => ({ lean: mockLean }));
      const origSchemaFind = reportModel.Schema.find;
      (reportModel.Schema as any).find = vi.fn(() => ({ sort: mockSort }));

      try {
        const res = await reportModel.listIndex();
        expect(res).toBe(records);
        expect((reportModel.Schema as any).find).toHaveBeenCalledWith({}, '-htmlContent');
        expect(mockSort).toHaveBeenCalledWith({ updated_at: -1 });
      } finally {
        (reportModel.Schema as any).find = origSchemaFind;
      }
    });
  });
});
