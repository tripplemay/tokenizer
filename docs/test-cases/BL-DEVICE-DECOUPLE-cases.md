# BL-DEVICE-DECOUPLE Test Cases (`F001`–`F004`)

- **Batch**: `BL-DEVICE-DECOUPLE`
- **Spec**: [`docs/specs/BL-DEVICE-DECOUPLE-spec.md`](../specs/BL-DEVICE-DECOUPLE-spec.md)
- **Base SHA**: `80ad8824f5aab10ccc21af70f71bd58319fa3168`
- **Evaluated HEAD**: `977ab43`

---

## 1. Scope & Boundary Cases (`TC-BOUND-*`)

| Case ID | Target | Verification | Expected Outcome |
|---|---|---|---|
| `TC-BOUND-01` | Zero-touch modules | `git diff --name-only 80ad8824f5aab10ccc21af70f71bd58319fa3168..HEAD` | Zero changes in `framework/`, `src/cli/`, `src/shared/agent-feature-version.ts`, `src/shared/harness-health.ts`, `tests/shared/harness-health.test.ts`, `app/devices/page.tsx`, or `prisma/migrations/20260730000000_add_harness_sync_diagnostics/` |
| `TC-BOUND-02` | Legacy column purge | `rg -n "lastHarnessSyncAt\|harnessSyncStatus\|harnessDiagnostics" app/ src/server/ prisma/schema.prisma` | 0 hits in `prisma/schema.prisma`; only frozen output shape keys in `src/server/summaries.ts` (`mergeDevicesWithUsage`) and consumer prop types in `app/devices/page.tsx`; zero legacy `Device` column reads/writes |

---

## 2. Schema & Migration Cases (`TC-MIG-*` — `F001`, `F004`)

| Case ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| `TC-MIG-01` | Prisma schema model & relations | Inspect `prisma/schema.prisma` + `prisma validate` | `Device` omits 3 legacy columns and adds `harnessSync HarnessDeviceSync?`; `User` adds `harnessDeviceSyncs HarnessDeviceSync[]`; `HarnessDeviceSync` has `deviceId @id`, `userId`, `attemptedAt`, `status`, `diagnostics Json?`, `Cascade` FKs, `@@index([userId])`; `prisma validate` passes |
| `TC-MIG-02` | Migration SQL structure | Inspect `prisma/migrations/20261209000000_add_harness_device_sync/migration.sql` | Exactly 1 `CREATE TABLE "HarnessDeviceSync"`, PK + index + 2 Cascade FKs, 1 `INSERT INTO "HarnessDeviceSync" ... SELECT ... FROM "Device" WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL`, followed by 3 `ALTER TABLE "Device" DROP COLUMN` |
| `TC-MIG-03` | Real Postgres pre-seed & deploy | Start `postgres:16-alpine`, deploy 48 prior migrations, seed `User` + 4 `Device` rows (`dev-full`, `dev-no-diag`, `dev-null`, `dev-partial`), run `npx prisma migrate deploy` | Exit 0; `HarnessDeviceSync` has 2 rows (`dev-full`, `dev-no-diag`) with exact `attemptedAt`/`status`/`diagnostics` parity |
| `TC-MIG-04` | Partial-null edge case disposition | Inspect `dev-partial` (`lastHarnessSyncAt` set, `harnessSyncStatus = NULL`) post-migration | Intentionally excluded by `WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL` because `HarnessDeviceSync.status` is `NOT NULL` and `heartbeat/route.ts` always writes all 3 fields atomically |
| `TC-MIG-05` | Dropped columns & zero drift | Query `information_schema.columns` for `Device` & `HarnessDeviceSync`; run `npx prisma migrate diff --from-url "$DB_URL" --to-schema-datamodel prisma/schema.prisma --exit-code` | 0 legacy columns on `Device`; 7 columns on `HarnessDeviceSync`; `migrate diff` exits 0 (`No difference detected.`) |
| `TC-MIG-06` | `ON DELETE CASCADE` | `DELETE FROM "Device" WHERE "id" = 'dev-no-diag'` | Associated `HarnessDeviceSync` row deleted automatically (`1` row remains for `dev-full`) |
| `TC-MIG-07` | Archived Rollback SQL | Run spec Rollback SQL in `BEGIN ... COMMIT` on `dev-full` | Restores 3 columns on `Device`, backfills `dev-full` (`2026-12-09 00:10:00.123`, `degraded`, JSONB), drops `HarnessDeviceSync` |

---

## 3. Write Path Cases (`TC-WRITE-*` — `F002`)

| Case ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| `TC-WRITE-01` | Accepted heartbeat with `harness` | `POST /api/devices/heartbeat` with valid `agentReleaseVersion`/`agentFeatureVersion` and `harness` snapshot | 200 OK; `tx.device.update` never sets legacy 3 columns; `tx.harnessDeviceSync.upsert` receives `{ where: { deviceId }, create, update }` with `userId`, `attemptedAt`, `status`, `diagnostics` |
| `TC-WRITE-02` | Strict SERIALIZABLE lock order | Verify invocation order in `tx` | `device.updateMany` < `deviceToken.updateMany` < `device.findUnique` < `device.update` < `harnessDeviceSync.upsert` |
| `TC-WRITE-03` | Legacy / stale / no-harness / revoked / 400 guards | Send (a) legacy heartbeat without version signal, (b) stale feature version, (c) accepted heartbeat omitting `harness`, (d) revoked token (`count=0`), (e) invalid `harness.status` | Zero `tx.harnessDeviceSync.upsert` calls across all 5 cases; (d) returns 401 and aborts tx; (e) returns 400 before tx |

---

## 4. Read Path & SSR Rendering Cases (`TC-READ-*` — `F003`, `F004`)

| Case ID | Scenario | Steps | Expected Outcome |
|---|---|---|---|
| `TC-READ-01` | Frozen `getDeviceSummary` & `getHomepageOverviewBundle` shape | Call `getDeviceSummary` & `getHomepageOverviewBundle` with `dev-full`, `dev-no-diag`, `dev-null` | `prisma.device.findMany` called with `include: { harnessSync: true }`; exact 27 output keys preserved; `lastHarnessSyncAt`/`harnessSyncStatus`/`harnessDiagnostics` match legacy contract |
| `TC-READ-02` | `getDeviceDetail` relation include | Call `getDeviceDetail` | `prisma.device.findFirst` called with `include: { harnessSync: true }`; `detail.device.harnessSync` populated |
| `TC-READ-03` | `/devices` SSR render parity | Render `app/devices/page.tsx` (unwrapping `<Suspense>`) through real `getDeviceSummary` + `HarnessHealthBadge` | Renders `data-harness-health="degraded"` (`Harness partial`), `idle` (`Harness idle`), `not-reported` (`Harness not reported`) |
| `TC-READ-04` | `/devices/[id]` SSR render parity | Render `app/devices/[id]/page.tsx` through real `getDeviceDetail` + `HarnessHealthBadge` | Renders `data-harness-health="degraded"` (`partial failure`), diagnostics grid (`Reported projects`, `1 issues`, `http_500`) |
| `TC-READ-05` | `/harness` SSR render parity | Render `app/harness/page.tsx` with `p.device.harnessSync` across `success`, `idle`, `null` | Renders `data-harness-health="success"` (`sync healthy`), `idle` (`sync idle`), `not-reported` (`sync not reported`) |
| `TC-READ-06` | Seed script compatibility | Inspect `tests/evaluator/backend-review/seed.ts` | Writes `HarnessDeviceSync` rows via `prisma.harnessDeviceSync.createMany` with zero legacy `Device` column references |
