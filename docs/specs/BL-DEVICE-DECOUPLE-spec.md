# BL-DEVICE-DECOUPLE Spec

- **Batch**: `BL-DEVICE-DECOUPLE`
- **Status**: Spec Locked (`2026-12-09`)
- **Base SHA**: `80ad8824f5aab10ccc21af70f71bd58319fa3168`
- **Design Source**: [`docs/analysis/2026-08-08-repo-strategy/batch-plans/BL-DEVICE-DECOUPLE.md`](../analysis/2026-08-08-repo-strategy/batch-plans/BL-DEVICE-DECOUPLE.md)
- **Constraints**:
  - **Zero wire / CLI / protocol changes**: no edits to `src/cli/**`, `src/shared/agent-feature-version.ts`, `src/shared/harness-health.ts`, `tests/shared/harness-health.test.ts`, `app/devices/page.tsx`, or `framework/`.
  - **Zero edits to historical migrations** (specifically `prisma/migrations/20260730000000_add_harness_sync_diagnostics/migration.sql` stays intact).
  - **Atomic single push rule**: because `20261209000000_add_harness_device_sync` drops 3 columns on `Device` (`DROP COLUMN` ×3), all product commits (F001–F003) remain local until user explicitly requests deploy in one atomic push.

---

## 1. Data Model & Single-Transaction Migration

New 1:1 table `HarnessDeviceSync` in `prisma/schema.prisma`:

```prisma
model HarnessDeviceSync {
  deviceId    String   @id
  userId      String
  attemptedAt DateTime
  status      String
  diagnostics Json?
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
  device Device @relation(fields: [deviceId], references: [id], onDelete: Cascade)

  @@index([userId])
}
```

Single-transaction migration `prisma/migrations/20261209000000_add_harness_device_sync/migration.sql`:
1. `CREATE TABLE "HarnessDeviceSync"` + `HarnessDeviceSync_userId_idx` + FKs to `User` and `Device` (`ON DELETE CASCADE ON UPDATE CASCADE`).
2. `INSERT INTO "HarnessDeviceSync" ("deviceId", "userId", "attemptedAt", "status", "diagnostics", "createdAt", "updatedAt") SELECT "id", "userId", "lastHarnessSyncAt", "harnessSyncStatus", "harnessDiagnostics", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM "Device" WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL;`
3. Three `ALTER TABLE "Device" DROP COLUMN` statements (`"lastHarnessSyncAt"`, `"harnessSyncStatus"`, `"harnessDiagnostics"`).

### Archived Rollback SQL (Do NOT place in `prisma/migrations/`)

```sql
ALTER TABLE "Device"
  ADD COLUMN "lastHarnessSyncAt" TIMESTAMP(3),
  ADD COLUMN "harnessSyncStatus" TEXT,
  ADD COLUMN "harnessDiagnostics" JSONB;

UPDATE "Device" d
SET
  "lastHarnessSyncAt" = s."attemptedAt",
  "harnessSyncStatus" = s."status",
  "harnessDiagnostics" = s."diagnostics"
FROM "HarnessDeviceSync" s
WHERE d."id" = s."deviceId";

DROP TABLE "HarnessDeviceSync";
```

---

## 2. Write & Read Surface Contracts

1. **Heartbeat Write-Site (`app/api/devices/heartbeat/route.ts`)**:
   - Keeps `SERIALIZABLE` transaction and strict lock ordering: `Device` -> `DeviceToken` -> `HarnessDeviceSync`.
   - `tx.device.update` NEVER includes `lastHarnessSyncAt`, `harnessSyncStatus`, or `harnessDiagnostics`.
   - When `accepted && harness`, runs `tx.harnessDeviceSync.upsert` in the same transaction; legacy/stale/invalid/revoked heartbeats perform zero writes to `HarnessDeviceSync`.
2. **Read Sites & Frozen Summary Shape**:
   - `src/server/summaries.ts`: `getUserDevicesListTracked` and `getDeviceDetail` include `harnessSync: true`.
   - `mergeDevicesWithUsage` freezes the exact output property names (`lastHarnessSyncAt: string | null`, `harnessSyncStatus: string | null`, `harnessDiagnostics: JsonValue | null`) sourced from `device?.harnessSync`, keeping `/devices`, `/api/devices`, `/api/summary`, and homepage consumers byte-for-byte compatible.
   - `app/devices/[id]/page.tsx` and `app/harness/page.tsx` read `device.harnessSync?.{attemptedAt, status, diagnostics}`.
   - `tests/evaluator/backend-review/seed.ts` writes harness sync rows to `prisma.harnessDeviceSync.createMany` instead of `Device`.

---

## 3. Feature Acceptance Criteria (F001–F004)

- **F001 (`generator`)**: `prisma/schema.prisma` removes the 3 columns from `Device`, adds `HarnessDeviceSync` (`User` + `Device` relations), `prisma/migrations/20261209000000_add_harness_device_sync/migration.sql` contains 1 `CREATE TABLE "HarnessDeviceSync"`, 1 `INSERT INTO "HarnessDeviceSync" ... SELECT ... FROM "Device" WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL`, and 3 `ALTER TABLE "Device" DROP COLUMN` statements; `prisma validate` & `prisma generate` pass; `rg` on `prisma/schema.prisma` for the 3 old column names returns 0 hits.
- **F002 (`generator`)**: `app/api/devices/heartbeat/route.ts` upserts `tx.harnessDeviceSync` inside `if (accepted && harness)` after `tx.device.update`; `tests/server/heartbeat-harness.test.ts` & `tests/shared/harness-health.test.ts` pass.
- **F003 (`generator`)**: `src/server/summaries.ts`, `app/devices/[id]/page.tsx`, `app/harness/page.tsx`, and `tests/evaluator/backend-review/seed.ts` switch cleanly; `tests/server/harness-device-sync.test.ts` proves frozen summary shape & detail include path; all 4 full L1 gates (`lint`, `verify`, `npm test`, `next build`) pass.
- **F004 (`evaluator`)**: Isolated `harness-evaluator` executes a real Postgres migration drill (ephemeral `postgres:16-alpine` seeded pre-migration with full/no-diagnostics/all-null/partial-null rows, `npx prisma migrate deploy`, row-count & field parity, `ON DELETE CASCADE`, `prisma migrate diff` zero drift, rollback SQL verification), adds shallow-clone-safe `tests/evaluator/bl-device-decouple.test.ts` covering three-page render parity & contracts, re-runs full L1, and writes `docs/test-cases/BL-DEVICE-DECOUPLE-cases.md`, `docs/test-reports/BL-DEVICE-DECOUPLE-verdict-2026-12-09.json`, and `docs/test-reports/BL-DEVICE-DECOUPLE-signoff-2026-12-09.md`.
