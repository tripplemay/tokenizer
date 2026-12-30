# BL-TIMEZONE-UNIFY-V1 Independent Evaluation & Audit Report (F005 — Round 1 Re-verification)

- **Batch**: `BL-TIMEZONE-UNIFY-V1`
- **Fix Round**: `1` (Round 0 verdict was `FAIL` on `D1`/`D2`/`D3` + unverified PG16; Round 1 re-verification verdict is **`PASS`**)
- **Audited Base HEAD**: `1892b135` (`main`, `origin/main...HEAD` = `0 0`, zero remote push)
- **Working Tree Scope**: `56` modified tracked files (`929` insertions, `415` deletions via `git diff --ignore-submodules -G. --stat`, ignoring mode-only noise) + `12` untracked files (includes the 3 round-0/1 audit/report artifacts)
- **Spec**: [BL-TIMEZONE-UNIFY-V1-spec.md](file:///Users/yixingzhou/project/tokenizer/docs/specs/BL-TIMEZONE-UNIFY-V1-spec.md)
- **Overall Verdict**: **`PASS`** (`5/5` features PASS, `0` blocking defects)

---

## 1. Round-1 Defect Disposition (`D1`–`D7`)

| ID | Round-0 Severity | Round-1 Status | Direct Verification Evidence |
|---|---|---|---|
| `D1` | MEDIUM (blocking) | **CLOSED** | [BL-TIMEZONE-UNIFY-V1-spec.md](file:///Users/yixingzhou/project/tokenizer/docs/specs/BL-TIMEZONE-UNIFY-V1-spec.md) line `28` and [features.json](file:///Users/yixingzhou/project/tokenizer/features.json) F001 updated to keep `CACHE_TAGS.timezone(userId)` decoupled from `getDashboardVersion` (6-segment format preserved). `src/server/fresh-cache.ts` unchanged; `tests/evaluator/bl-web-perf-stability.test.ts` (`14/14` passed, lines `319-326`) passes unchanged. |
| `D2` | HIGH (blocking) | **CLOSED** | `tests/shared/timezone-ui.test.tsx` deleted and replaced by [timezone-ui.test.ts](file:///Users/yixingzhou/project/tokenizer/tests/shared/timezone-ui.test.ts) using `createElement` and interpolating `values.year` and `values.value` in `useTranslations` mock. [vitest.config.ts](file:///Users/yixingzhou/project/tokenizer/vitest.config.ts) adds `esbuild: { jsx: "automatic" }`. Executed inside `npm run test`: **`tests/shared/timezone-ui.test.ts (3)` PASS**. |
| `D3` | MEDIUM (blocking) | **CLOSED** | [budgets.ts](file:///Users/yixingzhou/project/tokenizer/src/server/budgets.ts) lines `130-143` resolve `tz = await getUserTimezone(userId)` before `withFreshCache` and include `:${tz}` in cache key `budgets:statuses:${userId}:${includeDisabled ? "all" : "enabled"}:${tz}`. [budgets-timezone-cache.test.ts](file:///Users/yixingzhou/project/tokenizer/tests/server/budgets-timezone-cache.test.ts) (`1/1`) executed and passed inside `npm run test`. |
| `D4` | LOW | **CLOSED** | [timezone.ts](file:///Users/yixingzhou/project/tokenizer/src/shared/timezone.ts) verified directly with Node v25 (`--experimental-strip-types`): `asia/calcutta` → `Asia/Kolkata`, `ASIA/SAIGON` → `Asia/Ho_Chi_Minh`, `Etc/GMT+0`/`Etc/GMT-0` → `null` (dead aliases removed), `Etc/GMT0` → `UTC`, `"Asia/Shanghai\n"` / `"\rAsia/Shanghai"` / `"Asia/\tShanghai"` → `null`, `tzOffsetMs("Asia/Shanghai", .500Z)` → `28800000`, `tzOffsetMs("Asia/Shanghai", 1969-12-31T23:59:59.200Z)` → `28800000`, `utcToWallClock(15:59:59.999Z, "Asia/Shanghai")` → `"2026-01-15T23:59"`, `wallClockToUtc("2026-02-31T00:00", "UTC")` & `"2026-02-31T00:00Z"` → `Invalid Date`, `wallClockToUtc("2026-06-10T08:00Z", "America/New_York")` → `"2026-06-10T08:00:00.000Z"`, `wallClockToUtc("2026-06-10T08:00+08:00", "America/New_York")` → `"2026-06-10T00:00:00.000Z"`, `wallClockToUtc("2026-06-10T08:00+15:00", "UTC")` → `Invalid Date`, `wallClockToUtc("2024-02-29T12:00", "Asia/Shanghai")` → `"2024-02-29T04:00:00.000Z"`, `wallClockToUtc("2026-13-01T00:00", "UTC")` → `Invalid Date`. |
| `D5` | LOW | **OPEN (soft-watch)** | `src/parsers/aider.ts:160-161,175-176` unchanged (outputs `.toISOString()` uppercase `Z` but still parses naive `# aider chat started at` headers in host OS TZ, locked by `tests/parsers/aider.test.ts:82`); `src/parsers/antigravity.ts:160` preserves `Z`-ending input verbatim instead of `.toISOString()`. Non-blocking. |
| `D6` | LOW | **CLOSED** (minor unreachable note) | [timezone.ts](file:///Users/yixingzhou/project/tokenizer/src/server/timezone.ts) lines `56-67` export `readUserTimezonePreferenceUncached`; [route.ts](file:///Users/yixingzhou/project/tokenizer/app/api/me/timezone/route.ts) lines `62,79-89` guard `mode === "manual" && timezone` and re-read uncached DB state when `explicitMode === undefined && !result.updated` (calling `invalidateUserTimezoneCache`). `tests/server/timezone-route.test.ts (5)` passed inside `npm run test`. Minor unreachable note: if a DB row somehow held `timezoneMode='manual'` with `timezone=null`, line `93` would still echo `mode: "auto"` despite `updateMany` matching 0 rows. |
| `D7` | LOW | **CLOSED** | [BL-TIMEZONE-UNIFY-V1-spec.md](file:///Users/yixingzhou/project/tokenizer/docs/specs/BL-TIMEZONE-UNIFY-V1-spec.md) line `43` updated to `src/components/timezone-context.tsx`. (Pre-existing `tests/shared/harness-steering-ui.test.tsx` from `BL-STEERING-V1` remains excluded by `vitest.config.ts:11` — tracked as out-of-scope soft-watch.) |

---

## 2. Round-1 L1 Gate Results

Command prefix: `export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/v22.22.0/bin:$PATH"` (`node v25.7.0`).

| Gate | Result | Exit |
|---|---|---|
| `npm run verify` | `Generated Prisma Client (v5.22.0)` + `tsc --noEmit` clean | `0` |
| `npm run lint` | `0 warnings, 0 errors` | `0` |
| `npm run test` | `184 passed \| 75 skipped (259)` files; `2111 passed \| 222 skipped (2333)` tests; `Duration 15.32s` | `0` |
| `npm run build` | `Compiled successfully in 2.5s`, `Generating static pages (7/7)`, all routes compiled | `0` |

Key tests verified inside `npm run test`:
- `tests/shared/timezone-ui.test.ts`: `3/3` passed (previously excluded & failing)
- `tests/server/budgets-timezone-cache.test.ts`: `1/1` passed (new)
- `tests/server/budgets.test.ts`: `3/3` passed
- `tests/server/timezone-route.test.ts`: `5/5` passed (includes TOCTOU re-read)
- `tests/server/timezone.test.ts`: `15/15` passed
- `tests/shared/timezone.test.ts`: `6/6` passed
- `tests/cli/harness.test.ts`: `32/32` passed (`14460ms`)
- `tests/evaluator/bl-backend-fix-perf-index.test.ts`: `12/12` passed
- `tests/evaluator/bl-web-perf-stability.test.ts`: `14/14` passed

---

## 3. Ephemeral PostgreSQL 16.13 Live Verification

Executed using `/opt/homebrew/opt/postgresql@16/bin` in scratch dir (`LC_ALL=C`, TCP-only `127.0.0.1:55433`, `-c unix_socket_directories= -c timezone=UTC`); server stopped and directory deleted via `trap` (`pg_isready -h 127.0.0.1 -p 55433` confirmed no response afterward).

| Probe | Result | Verdict |
|---|---|---|
| Server version | `PostgreSQL 16.13 (Homebrew) on aarch64-apple-darwin25.2.0` | PASS |
| `prisma migrate deploy` | All `53` migrations applied cleanly including `20261230000000_add_user_timezone_mode` | PASS |
| `prisma migrate diff --exit-code` | `No difference detected.` (`exit 0`) | PASS |
| `User.timezoneMode` schema & default | `text \| NO \| 'auto'::text`; insert omitting `timezoneMode` returned `u_eval\|\|auto` | PASS |
| `AT TIME ZONE` alias & sign inversion | `'Asia/Kolkata'` → `2026-08-10 05:30:00`; `'Asia/Shanghai'` → `2026-08-10 08:00:00`; raw `'+08:00'` → `2026-08-09 16:00:00` (confirms inverted POSIX sign rejected by `normalizeIanaTimezone`). On macOS Homebrew tzdata, `'Asia/Calcutta'` and `'asia/calcutta'` also returned `2026-08-10 05:30:00` (Linux Alpine minimal tzdata remains unverified). | PASS |
| `subscription-equivalent.ts` SQL under non-UTC session `TimeZone` | Against real `UsageEvent.occurredAt` (`2026-08-09 23:59:59`, `2026-08-10 00:00:00`, `2026-08-10 02:00:00`) & `QuotaSnapshot.capturedAt` (`2026-08-10 00:00:00`): under `UTC`, old `::timestamptz`=`1`, new `(::timestamptz AT TIME ZONE 'UTC')`=`1` (quota `1`); under `America/Los_Angeles`, old=**`0`**, new=**`1`** (quota `1`); under `Asia/Kolkata`, old=**`0`**, new=**`1`** (quota `1`). | PASS |
| DST spring-forward hourly buckets (`America/New_York`, `2026-03-08 05:00..08:00Z`) | Returned `00:00`, `01:00`, `03:00`, `04:00` (4 rows, matches `bucketKeys` 1:1) | PASS |
| Half-hour zone 15m `date_bin` midnight (`Asia/Kolkata`) | `2026-08-09 18:29:59` → `2026-08-09`, `2026-08-09 18:30:00` → `2026-08-10` | PASS |

---

## 4. Round-0 Carryover Code Checks & Unverified Items

- All round-0 verified areas (repo-wide `Asia/Shanghai`/`hour12`/`toLocaleString`/local-TZ getters hygiene, `messages/{en,zh-CN}.json` `1043/1043` symmetry, client bundle `@/server/` hygiene, `docker-compose.yml`/`Dockerfile` UTC pinning, `CLI sync`/ingest/heartbeat decoupling, `CLAUDE.md` update, historical evaluator test edits) remain valid; round-1 diff touched only `D1`–`D4`, `D6`, `D7` items.
- **Unverified items (non-blocking, tracked explicitly)**:
  1. Linux Alpine (`postgres:16-alpine`) minimal tzdata handling of legacy/lowercase aliases (`Asia/Calcutta` / `asia/calcutta`) — app always canonicalizes to `Asia/Kolkata` regardless.
  2. Live browser E2E (`auto` → `manual` → `auto` switching, cookie persistence across reload, CLI `sync`/`heartbeat` non-overwrite against a running Next.js + Postgres stack).
