# BL-DATA-COST-HARDENING Independent Audit & Test Cases (F005)

- **Batch**: `BL-DATA-COST-HARDENING` (Batch 8)
- **Baseline SHA**: `69ec78fb74b212703c76b783197334248e54a6bd`
- **Audited HEAD**: `aec515a` (`c65e273` + `6f6a842` + `c879e97` + `862799c` + `f7bfa4c`)
- **Spec**: `docs/specs/BL-DATA-COST-HARDENING-spec.md`
- **Evaluator Test Suite**: `tests/evaluator/bl-data-cost-hardening.test.ts` (13/13 PASS, shallow-clone & CRLF-safe)

---

## 1. Scope & Boundary Audit (`git diff --stat 69ec78fb74b212703c76b783197334248e54a6bd..HEAD`)

| Boundary Rule | Expected | Observed | Verdict |
|---|---|---|---|
| `framework/**` | 0 changes | 0 files touched | PASS |
| `src/cli/**` | 0 changes | 0 files touched | PASS |
| `src/shared/agent-feature-version.ts` | Untouched (`10` / `9`) | 0 changes (`AGENT_FEATURE_VERSION=10`, `MIN_AGENT_FEATURE_VERSION=9`) | PASS |
| `src/shared/agent-releases.json` | Untouched (`"1.8.0"`) | 0 changes (latest `"1.8.0"`, `agent_feature_version=10`) | PASS |
| Historical migrations (`prisma/migrations/*`) | 0 edits to prior 50 migrations; 1 additive migration `20261209120000_add_quota_latest_and_retention_index` | Only `20261209120000_add_quota_latest_and_retention_index/migration.sql` added; 0 destructive statements | PASS |

---

## 2. Real Postgres 16 Ephemeral Container Verification (`postgres:16-alpine`)

Container `eval-data-cost-pg` spun up on `127.0.0.1:55439` (`TZ=UTC`) and cleanly removed via `docker rm -f eval-data-cost-pg` after verification.

| Case ID | Verification Target | Procedure & Input | Observed Result | Verdict |
|---|---|---|---|---|
| `PG-01` | Live seeded migration & backfill (`tokenizer_eval`) | Applied 50 pre-batch migrations -> seeded `User`/`Device` + `QuotaSnapshot` (60d, 25d, current, offline 60d, and exact timestamp tie-break `snap-tie-a` vs `snap-tie-z`) -> applied `20261209120000_add_quota_latest_and_retention_index/migration.sql` -> re-ran backfill SQL for idempotency | 3 `QuotaLatest` rows backfilled (`snap-cur`, `snap-offline-60d`, `snap-tie-z` via `id DESC`); idempotent re-run inserted `0` rows; `prisma migrate diff --exit-code` exited `0` | PASS |
| `PG-02` | Clean `prisma migrate deploy` & zero schema drift (`tokenizer_eval_deploy`) | Applied all 51 migrations from scratch with `prisma migrate deploy`, then ran `prisma migrate diff --from-url ... --to-schema-datamodel prisma/schema.prisma --exit-code` | All 51 migrations applied cleanly; `No difference detected` (exit `0`) | PASS |
| `PG-03` | `persistQuotaSnapshotBatch` monotonic UPSERT, dedupe & 45d pruning | Submitted duplicate conflict keys in one batch (`d10` + `now`), attempted stale overwrite (`dOld`), applied newer update (`dNew`), verified 60d/50d snapshots pruned while 25d snapshots & >45d offline `QuotaLatest` row survive | `batch1Count=2`, `prunedCount=2`; 25d snapshot preserved; `antigravity/acct-offline` preserved in `QuotaLatest`; stale overwrite rejected (`0.75` kept); newer update applied (`0.88`) | PASS |
| `PG-04` | 38-day `subscription-equivalent` survival after 45d pruning | Seeded 60d/25d/20d snapshots -> triggered 45d prune via `persistQuotaSnapshotBatch` -> ran `computeSubscriptionEquivalentMonthly` | `prunedCount=1` (only 60d deleted); `lookbackDays=30`, `codex-chatgpt` pool computed from surviving snapshots (`poolCount=1`) | PASS |
| `PG-05` | `getQuotaLatest` primary + `QuotaSnapshot` fallback & legacy probe compatibility | Queried `getQuotaLatest` for `u1` (`QuotaLatest` populated) and `u2` (direct `QuotaSnapshot` insert only); also ran `tests/server/quota-account-db.probe.test.ts` | `u1` returned `0.88` + offline `0.40`; `u2` fell back cleanly to `0.66`; `quota-account-db.probe.test.ts` 2/2 PASS | PASS |
| `PG-06` | `EXPLAIN` index utilization (`SET LOCAL enable_seqscan = off`) | Ran `EXPLAIN` on `QuotaLatest` user lookup, unique-key lookup, and `QuotaSnapshot` 45d prune query | `QuotaLatest_userId_idx` Index Scan hit; `QuotaSnapshot_userId_capturedAt_idx` Index Scan + Limit hit | PASS |
| `PG-07` | Referential integrity (`ON DELETE CASCADE` / `SET NULL`) | Deleted `Device` (`dev1`), then deleted `User` (`u1`) | `Device` deletion preserved `QuotaLatest` rows with `capturedBy = NULL`; `User` deletion cascade-deleted `QuotaLatest` rows (`0` left) | PASS |
| `PG-08` | `loadCurrentBatchTransitionsMap` 130-row & 505-row real DB checks | Seeded 15 rows (`BL-OLD`) + `batchBoundary=true` + 114 rows (`BL-CUR` = 115 rows) in `hp-130`, and 505 rows in `hp-505` | `hp-130` returned all `115` `BL-CUR` rows (`>100`, `truncated: false`, chronological ASC, zero `BL-OLD` leakage); `hp-505` returned newest `500` rows (`truncated: true`); `bl-cost-batch-v1-f003-cachekey-db.probe.test.ts` 2/2 PASS | PASS |

---

## 3. Unit, SSR & Structural Probes (`tests/evaluator/bl-data-cost-hardening.test.ts`)

| Group | Probe Cases | Result |
|---|---|---|
| `F-37` (4 cases) | `45 > 38` safety margin; `dedupeLatestQuotaRows` latest & tie-break; monotonic SQL + `ctid` `LIMIT 2000` + per-user 6h throttle isolation + non-blocking failure without advancing throttle; `getQuotaLatest` primary vs empty fallback | 4/4 PASS |
| `F-31` (4 cases) | Stale non-`done` cap at `max(open.start, reportedAt)` after 15m + frozen cache key (`reportedAt + staleAfterMs + 1`) + live resumption; >60 intervals exact `totalCostUsd`/`reworkCostUsd` without relabeling; `computeMaxBoundaryGapMs` pre-boundary exclusion & `>=5m` flag; `loadCurrentBatchTransitionsMap` CTE SQL & 500 cap | 4/4 PASS |
| `F004` (3 cases) | `BatchCostSection` SSR rendering (`en` + `zh-CN`) for `staleCapped`, `hasLargeBoundaryGap`, `phasesAggregated`, `transitionsTruncated`, `×N`, `#fixRounds`; 100% key + placeholder symmetry in `messages/{en,zh-CN}.json`; `/harness/[id]` & `/projects/[id]` shared loader + `reportedAt` wiring | 3/3 PASS |
| `Structural` (2 cases) | Additive/idempotent migration SQL `20261209120000`; untouched `agent-feature-version.ts` (`10`/`9`) and `agent-releases.json` (`1.8.0`) | 2/2 PASS |

---

## 4. L1 Gate Re-Verification (Post-Test-Creation)

| Gate | Command | Result |
|---|---|---|
| Lint | `npm run lint` | PASS (`0` warnings, `0` errors) |
| Typecheck & Generate | `npm run verify` | PASS (`prisma generate && tsc --noEmit` exit `0`) |
| Full Test Suite | `env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test` | PASS (`171 passed \| 75 skipped (246)` files, `2040 passed \| 221 skipped (2261)` tests) |
| Production Build | `env -u AUTH_SECRET npm run build` | PASS (`7/7` static pages + dynamic routes compiled) |
