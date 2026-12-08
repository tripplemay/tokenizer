# BL-PERF-ANALYTICS Spec

- **Batch**: `BL-PERF-ANALYTICS`
- **Status**: Spec Locked (`2026-12-08`)
- **Base SHA**: `5e0af5a931e0bc68ffe641782857f8110cc02350`
- **Related Prior Specs**: [`BL-COST-BATCH-V1-spec.md`](./BL-COST-BATCH-V1-spec.md), [`BL-TRANSITION-LOG-spec.md`](./BL-TRANSITION-LOG-spec.md)

---

## 1. Scope & Explicit Trim

This batch aggregates archived batch history (`HarnessBatchArchive`) and stage transitions (`HarnessTransition`) plus optional batch cost attribution (`getBatchCost` from `src/server/harness-cost.ts`) into:
- Pure口径 (caliber) & report builder in [`src/shared/harness-analytics.ts`](../../src/shared/harness-analytics.ts) (no `prisma` / `next` / `react` imports);
- Tenant-isolated server aggregator in [`src/server/harness-analytics.ts`](../../src/server/harness-analytics.ts);
- Dedicated `/harness/analytics` cost × quality page ([`app/harness/analytics/page.tsx`](../../app/harness/analytics/page.tsx) + entry link in [`app/harness/page.tsx`](../../app/harness/page.tsx));
- Project detail batch history tab at `/harness/[id]?view=history` ([`src/server/harness-detail.ts`](../../src/server/harness-detail.ts), [`app/harness/[id]/page.tsx`](../../app/harness/[id]/page.tsx), [`app/harness/[id]/views.tsx`](../../app/harness/[id]/views.tsx)).

**Trim Decision**: Original optional item F005 (`evaluator_feedback` summary ingestion in `/api/harness/report` and CLI `buildReport`) is explicitly trimmed. Consequently, this batch makes **zero Prisma migrations**, **zero agent CLI protocol changes**, **zero `AGENT_FEATURE_VERSION` changes**, and **zero `framework/` changes**.

---

## 2. Frozen Aggregation Calibers (Single Source of Truth)

All calculations below live exclusively in [`src/shared/harness-analytics.ts`](../../src/shared/harness-analytics.ts):

1. **Evaluator-Only Tag (`isEvaluatorOnly`)**:
   - Parse `features` via `parseHarnessDetailFeatures(features)`.
   - `isEvaluatorOnly = parsed.length > 0 && parsed.every((f) => f.executor === "evaluator")`.
   - Empty `features` is NOT classified as evaluator-only.
2. **Eligible Delivery Denominator (`eligibleDone`)**:
   - `eligibleDone = rows.filter((r) => r.archivedReason === "done" && !r.isEvaluatorOnly)`.
   - `superseded` rows and `evaluator-only` rows NEVER enter the first-pass denominator or rework distribution; both are disclosed via KPI subtitles and row badges.
3. **First-Pass Rate (`firstPassRate`)**:
   - Numerator: `eligibleDone` with `fixRounds === 0`.
   - Denominator: `eligibleDone.length` (`null` when `eligibleDone.length === 0`).
4. **Rework Distribution (`avgFixRounds`, `maxFixRounds`, `fixRoundsHistogram`)**:
   - Computed over `eligibleDone`: arithmetic mean, max (`null` when empty), and 4 ordered buckets (`"0"`, `"1"`, `"2"`, `"3+"`).
5. **Batch Cost & Weighted Cost Per Feature (`costUsd`, `costPerFeatureUsd`, `avgCostPerFeatureUsd`)**:
   - `getBatchCost` (optional injection) is invoked ONLY for archived batches meeting ALL of:
     - `archivedReason === "done"`
     - `projectId || repoKey` is present
     - `batchTransitions.length > 0`
     - `allPhaseIntervalsClosed(batchTransitions, CLOSED_BATCH_NOW_MS)` is `true`
     - `buildPhaseIntervals(batchTransitions, new Date(CLOSED_BATCH_NOW_MS))` has at least one non-zero-width interval (`end > start`)
   - Lookup count is capped at the 60 most recent eligible closed done batches (`MAX_ANALYTICS_COST_BATCHES = 60`), pinned at `CLOSED_BATCH_NOW_MS` (`0`). Individual cost lookup failures fail soft (that batch omits cost instead of crashing the page).
   - Per-batch `costPerFeatureUsd = totalCount > 0 ? totalCostUsd / totalCount : null`.
   - Global/project `avgCostPerFeatureUsd = sum(costUsd of priced batches with totalCount > 0) / sum(totalCount of those batches)` (`null` when denominator is 0).
   - Unpriced models are disclosed via `hasUnpricedUsage` and `unpricedComputeTokens`.
   - When `costAvailable === false`, the Cost column is hidden.
6. **Stage Duration (`durationMs`)**:
   - For `archivedReason === "done"`, `buildTransitionTimeline(batchTransitions, { now: new Date(0), reportIsFresh: false })` returns the closed batch's measurable `totalMs` (`null` for `superseded` or unmeasured batches).
   - When `durationAvailable === false`, the Duration column is hidden.
7. **Tenant Isolation & Query Bounds**:
   - Every Prisma query filters strictly by `where: { userId }`.
   - `/harness/analytics`: archives capped at `MAX_ANALYTICS_ARCHIVES = 200` (`take: 201` with `truncated` flag), batch transitions capped at `MAX_ANALYTICS_TRANSITIONS = 5000`, cost lookups capped at `60`.
   - `/harness/[id]?view=history`: `batchArchives` in `ownedHarnessProjectDetailQuery` capped at `take: 50`, ordered `doneAt desc, reportedAt desc`.
