# BL-FRONTEND-REVIEW-REMAINDER Spec

- **Batch**: `BL-FRONTEND-REVIEW-REMAINDER`
- **Status**: Spec Locked (`2026-12-09`)
- **Base SHA**: `af3c2ad104cad803a008510e4ed34f36623be2e0`
- **Source Report**: [`docs/test-reports/frontend-code-review-2026-08-10.md`](../test-reports/frontend-code-review-2026-08-10.md)
- **Constraints**: **Zero Prisma schema migrations**, **zero agent CLI / `AGENT_FEATURE_VERSION` changes**, **zero `framework/` changes**.

---

## 1. Audit Summary of All 40 Findings

1. **Already Resolved in Prior Batches (17 items, excluded from duplicate edits)**:
   - `F-01`, `F-02`, `F-04`, `F-05`, `F-33`, `F-35` (all P0s)
   - `F-06` (`getRequestSession` request cache + `AuthProvider`), `F-07`/`F-08` (`AutoRefresh` 60s + 15s `/api/dashboard/version` probe + homepage single-pass bundles + `/devices` pagination), `F-13` (removed duplicate all-time summary in `/devices`), `F-14` (`pending-gates-badge` visibility guard + compare-and-update in `timezone.ts`), `F-17` (`error.tsx`/`loading.tsx` boundaries), `F-32` (`harness` pagination + single `VALUES` SQL batch cost), `F-36` (zero-migration `agentFetch`/error reporting), `F-38` (quota batch schema validation), `F-39` (`quota-presentation.ts` exact window durations & local timestamps), `F-40` (Kimi Code provider).
2. **In-Scope for Batch 5 (15 items: all remaining 4 P1 + 11 high-value P2)**:
   - `F-03`, `F-09`, `F-10`, `F-11`, `F-15`, `F-16`, `F-18`, `F-19`, `F-20`, `F-24`, `F-25`, `F-26`, `F-27`, `F-30`, `F-34`.
3. **Deferred to Low-Priority `BL-FRONTEND-TECH-DEBT` (8 items requiring DB migrations, E2E infra, bundle split, or major refactor)**:
   - `F-37` (`QuotaSnapshot` retention / hot-cold split — needs DB migration), `F-22` (`strictNullChecks: true` rollout + legacy deps), `F-23` (Playwright E2E harness), `F-12` (chart dynamic code-splitting), `F-21` (API rate limiting & CSRF review), `F-28`/`F-29` (chart accessible data tables & design token cleanup), `F-31` (`harness-cost.ts` stale-window redesign), plus full `enroll-flow-card.tsx` & `admin/pricing/page.tsx` copy extraction.

---

## 2. Feature Acceptance Criteria (F001–F005)

### F001 — Auth Deep-Link, Login Error Guard, Historical Empty Range, First-Load Timezone Refresh
- **`F-03` [P1]**:
  - `src/shared/url.ts` exports `buildReturnPath(pathname, searchParams?)` and `buildLoginRedirectUrl(callbackPath?, error?)`, both validating via `safeCallbackPath`.
  - `src/server/auth-session.ts` `requireSession(callbackPath?)` and `requireAdmin(callbackPath?)` redirect unauthenticated visitors to `buildLoginRedirectUrl(callbackPath)`. All 11 authenticated App Router pages pass their path + `searchParams` to `requireSession` / `requireAdmin`.
  - `app/login/page.tsx` persists `callbackPath` through hidden form input `<input type="hidden" name="callbackUrl" value={callbackPath} />` and passes `safeCallbackPath(...)` to `signIn("resend", { email, redirectTo })`.
- **`F-16` [P2]**:
  - `app/login/page.tsx` wraps `signIn("resend", ...)` in `try/catch`, rethrowing Next.js `NEXT_REDIRECT` errors (`digest.startsWith("NEXT_REDIRECT")`) and catching non-redirect provider/config errors to `redirect(buildLoginRedirectUrl(redirectTo, "Configuration"))`.
- **`F-24` [P1]**:
  - `src/server/summaries.ts` exports `hasAnyUsageEvent(tenantId)`.
  - `app/page.tsx` renders `<OnboardingCard />` ONLY when `range === "all"` or `!(await hasAnyUsageEvent(tenantId))`. Historical users with `summary.eventCount === 0` in `7d`/`30d` keep `PageBanner` + `RangeSelector` and see a localized empty-range card with a quick link to `?range=all` (preserving `gitOnly` if set).
- **`F-25` [P1]**:
  - `app/_components/timezone-reporter.tsx` calls `router.refresh()` once after `PATCH /api/me/timezone` returns `res.ok` (guarded by `sessionStorage` + unmount `cancelled` flag).

### F002 — Daily Range Alignment, Timezone & Onboarding i18n, Model Range & Half-Open Buckets, Git-Only Top-K
- **`F-09` [P1] + `F-20` [P2]**:
  - Zero occurrences of hardcoded `Asia/Shanghai` remain in `messages/en.json` and `messages/zh-CN.json`.
  - Home (`home.daily*`), devices (`devices.dailyByDevice`), and device detail (`device.daily`) chart subtitles display dynamic `{tz}` and day counts; when `range === "all"`, home and devices charts disclose that daily trend charts cover the recent 180 days while KPI totals cover all time.
  - `app/_components/onboarding-card.tsx` uses bilingual `onboarding.*` keys in `messages/{en,zh-CN}.json` instead of hardcoded Chinese text.
- **`F-10` [P2]**:
  - `src/server/summaries.ts` exports `localRangeStartUtc(dates, timezone, fallbackDays)` using `wallClockToUtc("${dates[0]}T00:00", timezone)` so daily SQL `occurredAt >= since` bounds align to local midnight rather than rolling `Date.now() - days * DAY_MS`.
- **`F-11` [P2] + `F-26` [P2]**:
  - `src/server/time-buckets.ts` `bucketKeys(fromMs, toMs, granularity, tz)` emits keys over half-open `[fromMs, toMs)` (stopping at `toMs - 1` and returning `[]` when `toMs <= fromMs`), matching SQL `occurredAt >= from AND occurredAt < to`.
  - `src/server/time-buckets.ts` exports `MAX_MODEL_RANGE_DAYS = 366` and `clampModelRange(fromMs, toMs, nowMs)`. `app/models/[model]/page.tsx` clamps spans exceeding 366 days and displays a localized notice; `app/models/[model]/model-range-picker.tsx` syncs `localFrom`/`localTo` with props and preset navigations.
- **`F-34` [P2]**:
  - `src/server/summaries.ts` `getProjectSummaryImpl` filters `repoKey` != null/blank *before* taking Top-20 when `filter === "gitOnly"`, so valid Git projects ranked #41+ overall are not dropped.

### F003 — UI Resilience, Empty States, Mobile Scroll & A11y
- **`F-15` [P2]**: `app/admin/pricing/pricing-actions.tsx` `ScanButton` catches network/fetch exceptions with `try/catch` and renders error feedback cleanly.
- **`F-18` [P2] + `F-30` [P2]**:
  - `app/events/page.tsx` uses `events.subtitlePaged` when `cursor` is present (`F-30`) and renders an explicit empty-state row (`events.empty` / `events.emptyPaged`) when `events.length === 0`.
  - `app/devices/page.tsx`, `app/devices/[id]/page.tsx`, `app/projects/[id]/page.tsx`, and `app/models/[model]/page.tsx` render explicit empty-state `<tbody>` rows (`colSpan` matching headers) when rows are empty, and detail Recent Events sections disclose the 100-row cap via `common.recentEventsLimit`.
- **`F-27` [P2]**: All detail tables in `projects/[id]`, `devices/[id]`, and `models/[model]` are wrapped in `overflow-x-auto` containers.
- **`F-19` [P2]**:
  - `app/harness/page.tsx` styles `rejected` decision badge in red (`bg-red-100 text-red-700 ...`) distinct from green `approved`.
  - `app/login/page.tsx`, `app/harness/gate-actions.tsx`, and `app/admin/pricing/pricing-actions.tsx` add `role="alert"` on error messages and `aria-label` on unlabeled inputs.
  - `app/harness/[id]/mode-editor.tsx` places `<legend>` as direct first child of `<fieldset>` instead of inside a `<div>`.

### F004 — Full L1 Verification & Handoff to `verifying`
- Boundary verification: zero diffs under `prisma/`, `framework/`, or `src/shared/agent-feature-version.ts`.
- Unit tests + symmetric `messages/{en,zh-CN}.json` keys + full L1 (`npm run lint`, `npm run verify`, `env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test`, `env -u AUTH_SECRET npm run build`) all pass cleanly.

### F005 (`executor: evaluator`) — Independent Evaluator Verification & Closeout
- Isolated `harness-evaluator` audits all 15 fixes and boundary discipline, adds shallow-clone-safe `tests/evaluator/bl-frontend-review-remainder.test.ts`, re-runs full L1 verification, writes verdict JSON + signoff report, and transitions `progress.json` to `done` locally (no `git push`).
