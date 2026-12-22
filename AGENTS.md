# Gemini Context: web-jam-back

## Cross-AI hard rules

The cross-AI hard rules that bind every agent on every surface are NOT duplicated here. They live
in exactly one file: `docs/cross-ai-rules.md` in the **`web-jam-tools` repository**, which normally
sits alongside this repository — `../web-jam-tools/docs/cross-ai-rules.md`, and on Josh's laptop
`/home/joshua/WebJamApps/web-jam-tools/docs/cross-ai-rules.md`.

Read that file before acting. If you cannot find it, STOP and say so — do not proceed without the
rules and do not reconstruct them from memory or from this file.

## Tech Stack
- **Runtime:** Node.js 26.x
- **Framework:** Express
- **Testing:** Vitest (vitest.config.ts)
- **Linting:** ESLint (eslint.config.mjs)

## Development Workflow
- **Build:** Check package.json for build scripts.
- **Explicit Permission Required Before Codework / PR Creation:** Never start code implementation, create feature branches/worktrees, commit changes, or open pull requests without explicit permission or a direct command from Josh in chat naming/approving the task. When investigating bugs or discovering root causes, stop after diagnosis to explain the findings and proposed solution, and wait for Josh's explicit go-ahead before writing code, modifying files, or submitting any PR.
- **Lockfile Root Version Synchronization on Semver Bumps**: When bumping `package.json`'s version, always run `npm install --package-lock-only --ignore-scripts` to synchronize the version metadata in `package-lock.json` (both top-level `"version"` and `packages[""]["version"]`) so both manifests consistently describe the same release version in lockstep.
- **Node Engine Version Bumps:** When bumping Node.js in `package.json` `engines.node`, always run `npm install --package-lock-only --ignore-scripts` (or `npm install --ignore-scripts`) to update `package-lock.json` root engine definition without triggering `postinstall` build scripts, so both files are committed together.
- **Standards:** Follow existing ESM patterns.
- **Vitest Config & Environment Variables**: Never hardcode test environment variables (such as `test.env.AllowUrl`) in shared, CI-executed `vitest.config.ts` to satisfy local test runs. Vitest's `test.env` overrides project-level CI environment variables across all test workers and silently overwrites production/CI test environments. If local test execution requires environment variables, configure them in uncommitted local `.env` files rather than modifying `vitest.config.ts`.
- **Merging:** Gemini is **NOT** allowed to merge PR changes to the `dev` or `main` branches. The user is the reviewer.

## Quota & Token Hygiene
- **Sliding Window Quota Preservation:** Google Antigravity (`agy`) tracks model token usage on a rolling 5-hour sliding window. To preserve quota and avoid 3+ hour lockouts during heavy or multi-repo tasks:
  - Keep command outputs compact: avoid printing thousands of lines of raw test logs directly into main turn outputs.
  - Redirect large multi-line summaries, test plans, and evidence to scratch files (`--summary-file`, `--test-plan-file`, `--test-evidence-file`) when calling `create-draft-pr.sh`.

## Routes & Verbs
- **Venue Updates (`/venue/:id`)**: `PATCH /venue/:id` is the partial-merge update verb (routing to `controller.updateVenue`). Address updates enforce immutability once set (`400: address cannot be removed`).
- **Setlist API Sorting (`GET /setlist` and `GET /setlist/:id`)**: Accepts `?sort=title` (or `sort=artist` / `sort=order`) to return items in alphabetical or specified order. Sorting is read-time view only and strips `sort` from Mongoose query params so stored MongoDB item order is never mutated.
- **Outreach Report Serving & Takedown (`/outreach/report`)**: `POST /outreach/report` (authenticated) stores or updates rendered HTML artifacts in MongoDB (`OutreachReport` collection). `GET /outreach/report/:weekend` (public) serves the HTML directly with `Content-Type: text/html; charset=utf-8` and `Cache-Control: public, max-age=300`. Both check the page with `cleanReportHtml` (`outreach-report-privacy.ts`). A save that holds private venue notes, or whose headings, sections or layout are not ones the writer has produced, is an HTTP 400; a page without the data block must show a candidate or campaign table, and its drafts need a candidate table that lists a venue. A fixed label such as `Subject:` or `Notes:` is accepted only in the place the writer shows it. GET answers 404 only when no report document exists, checks `v` (410) next, then serves the page without its notes, or an uncached HTTP 503 when the stored page is missing, not text or cannot be checked. A check or database call that fails outright is an HTTP 500 with a fixed message that quotes neither the page nor the error. A 503 report stays stored, and /book-gig will not post over it (its GET treats a 503 as a failure), so repair means saving a checked page for that weekend or deleting the report. A change to the report page in web-jam-tools `src/book-gig/html.ts` therefore needs its new headings, sections, section order, figure labels, hero tags, fields and markup added to that reader (`SECTIONS`, `SECTION_ORDERS`, `SHAPES`, `COLUMN_CELLS`, `STAT_LABELS`, `HERO_TAGS`, `TEXT`), and deployed, first. `DELETE /outreach/report/:weekend` (authenticated) deletes the stored report document from MongoDB upon gig booking or decommission, returning HTTP 404 on subsequent requests.

## Outreach & Batch Guard Invariants
- **Gate 2 Draft Fingerprint Integrity**: Gate 2 draft copy approval strictly hashes `{ subject, body }` together (`computeDraftFingerprint({ subject, body })`). Never accept a body-only hash fallback during dispatch verification — subject line mutations must invalidate the gate and trigger refusal.
- **Single-Pass Verified Render Dispatch**: When verifying rendered draft content against stored Gate 2 fingerprints before batch dispatch, do not discard the verified rendered `{ subject, html, attachments }` and re-render during send. Pass the verified rendering directly into `performSend` to guarantee the exact verified bytes are sent.
- **Verification Never Replaces the Sendability Guards**: Gate 2 verification is a COPY-INTEGRITY check only. It renders with `{ skipDedup: true, requireEligible: false }` so it can fingerprint any venue, so the send loop MUST still resolve every venue — verified or not — through `resolvePitch` with production defaults (`requireEligible: true`, `skipDedup: false`) before mailing it. Reuse the verified rendering as `preRendered` bytes ONLY; never let it stand in for the eligibility (#844) or dedup (#923) checks. Skipping them lets a re-POSTed batch mail every venue twice and mails a venue whose `outreachEligible` was revoked (including permanently, by `not-interested`) after approval.
- **Deterministic Batch Lookup & Scope**: When querying batch approval records for a target weekend, prefer exact `batchId` matching before falling back to weekend-level matching, and always sort deterministically (`.sort({ createdAt: -1, _id: -1 })`) so multi-batch weekends resolve predictably rather than matching arbitrary documents in natural order.

Before changing anything under `src/scripts/`, read `docs/rules/scripts.md`.
Before changing anything under `test/`, read `docs/rules/tests.md`.
Before changing anything under `src/model/outreach/`, read `docs/rules/outreach.md`.
Before changing anything under `src/model/venue-mining-sweep/`, read `docs/rules/venue-mining-sweep.md`.
Before changing anything under `src/model/backup/`, read `docs/rules/backup.md`.
Before changing anything under `src/model/venue/`, read `docs/rules/venue.md`.
Before changing anything under `src/model/openapi/`, read `docs/rules/openapi.md`.
Before changing anything under `src/model/gig/`, read `docs/rules/gig.md`.
Before changing anything under `src/model/supporter/`, read `docs/rules/supporter.md`.
Before changing anything under `src/model/sc2rs/`, read `docs/rules/sc2rs.md`.
