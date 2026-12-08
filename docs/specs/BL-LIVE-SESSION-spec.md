# BL-LIVE-SESSION Spec

- **Batch**: `BL-LIVE-SESSION`
- **Status**: Spec Locked (`2026-12-09`)
- **Base SHA**: `089ee76632fc8337a4aeb70f86c45b2849dd0fe9`
- **Prerequisite Satisfied**: `BL-DEVICE-DECOUPLE` (deployed in `#48123130580`)
- **Design Source**: [`docs/analysis/2026-08-08-repo-strategy/batch-plans/BL-LIVE-SESSION.md`](../analysis/2026-08-08-repo-strategy/batch-plans/BL-LIVE-SESSION.md)
- **Constraints**:
  - **Structured Harness events only (no raw log tail in v1)**.
  - **Default OFF / local opt-in only** (`~/.tokenizer/config.json` `liveSession?: { enabled: boolean; projects?: string[] }`); zero console-to-agent config push (`console-mode.md` §8 red-line 1).
  - **Zero `framework/` edits**; **zero edits to existing `/api/harness/report` whitelist**; **zero edits to historical migrations**.
  - **Non-duplication with `HarnessTransition`**: agent emits 6 non-overlapping event kinds (`feature_status_change`, `gate_raised`, `gate_cleared`, `head_advance`, `autonomy_halt`, `batch_change`). Phase status changes (`status_change`) are read from `HarnessTransition` and merged chronologically in the UI `LiveView`.

---

## 1. v2 Raw Log Tail §6 Privacy Obligation Checklist (Archived Preconditions)

Per `console-mode.md` §6, persisting raw CLI stdout/stderr/conversation logs (`~/.claude/projects/**.jsonl` etc.) onto the console host is **explicitly out of scope for v1** and requires ALL of the following before any v2 raw-tail batch can enter planning:
1. Dedicated separate ingestion endpoint (never bypassing `RAW_CHANNEL_PATTERN` / `CREDENTIAL_PATTERN` on structured endpoints).
2. Explicit host disk encryption at rest & multi-tenant access-control verification.
3. Configurable retention TTL + operator wipe/purge mechanism.
4. Console host formally classified and hardened as a credential-bearing system under `console-mode.md` §6.

---

## 2. Additive Data Model & Migration

`prisma/migrations/20261209100000_add_harness_session_events/migration.sql` (purely additive, zero destructive DDL):
- `ALTER TABLE "HarnessProject" ADD COLUMN "liveSessionAt" TIMESTAMP(3);`
- `CREATE TABLE "HarnessSessionEvent"`:
  - `id String @id @default(cuid())`
  - `userId String`
  - `harnessProjectId String`
  - `seq BigInt`
  - `kind String`
  - `batch String?`
  - `feature String?`
  - `fromValue String?` (≤ 64 chars)
  - `toValue String?` (≤ 64 chars)
  - `detail String?` (≤ 256 chars, `safePersistedSummary` validated)
  - `occurredAt DateTime`
  - `createdAt DateTime @default(now())`
  - `@@unique([harnessProjectId, seq])`
  - `@@index([harnessProjectId, occurredAt])`
  - `@@index([userId])`
  - `User` and `HarnessProject` relations with `onDelete: Cascade`.

Retention & ring-buffer invariants (enforced atomically inside the ingestion write path):
- **Retention**: delete events where `occurredAt < now - 14 days`.
- **Ring Buffer Cap**: keep at most `200` rows per `harnessProjectId` (ordered `seq desc`, dropping lowest-`seq` overflow rows).

---

## 3. API, Capability & Release Policy

- **New Endpoint**: `POST /api/harness/session-events`
  - Bearer device token auth (`401` on invalid/missing/revoked).
  - Relay agent identity headers (`x-tokenizer-agent-release-version` & `x-tokenizer-agent-feature-version`): missing or `featureVersion < 10` returns `409` (`agent_upgrade_required`); monotonic check via `withHarnessRelayIdentity` prevents stale daemon downgrade.
  - Payload bound: `HARNESS_API_MAX_BYTES = 64 KB` (`413` over limit).
  - Strict whitelist via `exactRecord`: `{ projects: [{ repoKey, events }] }` (`projects.length <= 50`, `events.length <= 20`). Unknown keys -> `400 unknown_field`.
  - Every persisted string (`batch`, `feature`, `fromValue`, `toValue` ≤ 64; `detail` ≤ 256) passes `safePersistedSummary` — rejecting raw channels (`prompt:`, `stdout:`, `stderr:`, `logs:`, `env:`), credentials (`-----BEGIN PRIVATE KEY-----`, `Bearer ...`, `ghp_...`, `AKIA...`, `sk-...`, `token=`), newlines, or absolute/UNC/`file://` paths with `400 sensitive_summary_data`.
  - Empty `events: []` batch is valid and acts as keepalive refreshing `HarnessProject.liveSessionAt`.
  - Replay idempotency: `createMany({ skipDuplicates: true })` on `(harnessProjectId, seq)`.
- **Capability Version**:
  - `AGENT_FEATURE_VERSION = 10` (bumped from `9`)
  - `MIN_LIVE_SESSION_AGENT_FEATURE_VERSION = 10`
  - `MIN_AGENT_FEATURE_VERSION = 9` (kept at `9` — opt-in feature must NOT prompt mandatory global upgrade; `isDeviceOutdated(9) === false`)
  - `src/shared/agent-releases.json`: append `1.8.0` (`released_on: "2026-12-09"`, `agent_feature_version: 10`).
  - Mechanical test updates in F004: `tests/server/agent-version.test.ts` updated for `(10, 9, MIN_LIVE_SESSION=10)` and 10 historical evaluator assertions relaxed from `toBe(9)` to `toBeGreaterThanOrEqual(9)`.

---

## 4. Feature Acceptance Criteria (F001–F005)

- **F001 (`generator`)**: Shared pure module `src/shared/harness-live.ts` + `"live_session"` in `HARNESS_SYNC_OPERATIONS`; agent diff/report engine `src/cli/harness-live.ts` + `src/cli/config.ts` (`liveSession` opt-in off by default, `liveSessionCursors`) + `runHarnessSync` step 4 + `tokenizer configure --live-session / --no-live-session` + `tokenizer harness --live [--json]`; zero network calls when disabled; 6 whitelist kinds + UTC `Z`; ≤20 events/project & ≤256 detail with agent-side scrubbing (`detail -> null`); 404 non-blocking; `tests/cli/harness-live.test.ts` passes.
- **F002 (`generator`)**: Additive `HarnessSessionEvent` + `HarnessProject.liveSessionAt` schema/migration (`20261209100000_add_harness_session_events`); `src/server/harness-session-events.ts` + `app/api/harness/session-events/route.ts`; 401/409/413/400 `unknown_field` & `sensitive_summary_data`, `seq` idempotency, 200-row cap, 14-day retention, tenant isolation, keepalive `liveSessionAt`; `tests/server/harness-session-events-route.test.ts` passes.
- **F003 (`generator`)**: `src/server/harness-detail.ts` adds `liveSessionAt` + bounded `sessionEvents` (`take: 50`); `/harness/[id]?view=live` renders `LiveView` merging `sessionEvents` + `transitions` in user `timezone` with 3-state distinction (`upgrade_required`, `not_enabled`, `live`/`idle`); symmetric `messages/{en,zh-CN}.json`; `tests/server/harness-detail.test.ts` & `tests/shared/harness-live-view.test.ts` pass.
- **F004 (`generator`)**: Bump `AGENT_FEATURE_VERSION = 10` (`MIN = 9`), append `1.8.0` in `agent-releases.json`, calibrate version assertions cleanly, pass all 4 L1 gates (`lint`, `verify`, `npm test`, `next build`).
- **F005 (`evaluator`)**: Isolated privacy red-line & injection audit, ring buffer & retention verification, real Postgres 16 additive migration check (`migrate deploy` + `migrate diff` zero drift if container runtime is available), shallow-clone/CRLF-safe `tests/evaluator/bl-live-session.test.ts`, full L1 re-verification, `docs/test-cases/BL-LIVE-SESSION-privacy-audit.md`, verdict JSON & signoff report, local closeout to `done`.
