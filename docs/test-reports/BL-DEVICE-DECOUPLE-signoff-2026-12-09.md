# BL-DEVICE-DECOUPLE Signoff 2026-12-09

> 状态：**已验收通过（verifying PASS，待编排者收口 `done`）**（`fix_rounds = 0`，真实 Postgres 16 迁移演练 + L1 全绿；`[L2]` 生产部署窗口 `migrate deploy` + 单次原子推仓由用户手动触发）
> 触发：独立隔离 Evaluator 完成 `80ad8824f5aab10ccc21af70f71bd58319fa3168..977ab43` 边界审计、真实 `postgres:16-alpine` 容器迁移/级联/零漂移/回滚全流程演练、新增 shallow-clone 安全探针 `tests/evaluator/bl-device-decouple.test.ts`（9/9 passed）与全部 4 项 L1 门禁复验，`F001`–`F004` 全部 PASS。

---

## 变更背景

`Device` 表原携带 3 个 Harness 域寄生列（`lastHarnessSyncAt`、`harnessSyncStatus`、`harnessDiagnostics`），使 Usage 核心设备表与 Harness 传输健康快照耦合并在早期迁移中混入域职责。本批次（`BL-DEVICE-DECOUPLE`，Batch 6）将上述 3 列拆出至严格 1:1 的 `HarnessDeviceSync`（`deviceId @id`），通过单事务平移迁移（`CREATE TABLE` → `INSERT ... SELECT` → `DROP COLUMN` ×3）、`heartbeat` 写入切换与全量读取点切换（`getDeviceSummary` 输出形状冻结），在不改动 wire 协议、CLI 与 `AGENT_FEATURE_VERSION` 的前提下完成域解耦。

---

## 变更功能清单

### F001：`HarnessDeviceSync` 表模型与单事务数据平移迁移

**Executor：** generator

**文件：**
- `prisma/schema.prisma`（修改，移除 `Device` 上 3 个旧列并新增 `HarnessDeviceSync` 模型与 `User`/`Device` 关系）
- `prisma/migrations/20261209000000_add_harness_device_sync/migration.sql`（新增，单事务 `CREATE TABLE` + 索引/Cascade 外键 → `INSERT ... SELECT` → `DROP COLUMN` ×3）

**验收标准：**
- [x] `prisma/schema.prisma` 移除 `Device.lastHarnessSyncAt/harnessSyncStatus/harnessDiagnostics`，新增 `HarnessDeviceSync`（`deviceId @id`、`userId`、`attemptedAt`、`status`、`diagnostics Json?`、`User`/`Device` `onDelete: Cascade`、`@@index([userId])`）
- [x] `20261209000000_add_harness_device_sync/migration.sql` 包含 1 条 `CREATE TABLE`、1 条 `INSERT INTO "HarnessDeviceSync" ... SELECT ... FROM "Device" WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL`、3 条 `ALTER TABLE "Device" DROP COLUMN`
- [x] `npx prisma validate` 与 `npm run verify`（`prisma generate` + `tsc --noEmit`）通过
- [x] `rg -n "lastHarnessSyncAt|harnessSyncStatus|harnessDiagnostics" prisma/schema.prisma` 返回 0 命中

---

### F002：`heartbeat` 唯一写入点切换与测试适配

**Executor：** generator

**文件：**
- `app/api/devices/heartbeat/route.ts`（修改，移除 `tx.device.update` 旧三列写入，在 `if (accepted && harness)` 守卫内执行 `tx.harnessDeviceSync.upsert`）
- `tests/server/heartbeat-harness.test.ts`（修改，适配 `HarnessDeviceSync` upsert、锁序断言与新迁移 SQL 断言）

**验收标准：**
- [x] `SERIALIZABLE` 事务维持严格锁序：`device.updateMany` -> `deviceToken.updateMany` -> `device.findUnique` -> `device.update` -> `harnessDeviceSync.upsert`
- [x] `tx.device.update` 不再写入 `lastHarnessSyncAt`、`harnessSyncStatus`、`harnessDiagnostics`
- [x] legacy 心跳、stale 版本、accepted 无 `harness`、revoked token（401）、400 非法输入均执行 0 次 `harnessDeviceSync.upsert`
- [x] `tests/server/heartbeat-harness.test.ts`（31/31）与 `tests/shared/harness-health.test.ts`（21/21）全绿

---

### F003：全量读取点切换（输出形状冻结）、种子适配与 L1 验证

**Executor：** generator

**文件：**
- `src/server/summaries.ts`（修改，`getUserDevicesListTracked` 与 `getDeviceDetail` 增加 `include: { harnessSync: true }`，`mergeDevicesWithUsage` 保持 `lastHarnessSyncAt`/`harnessSyncStatus`/`harnessDiagnostics` 三键冻结）
- `app/devices/[id]/page.tsx`、`app/harness/page.tsx`（修改，改读 `device.harnessSync?.{attemptedAt, status, diagnostics}`）
- `tests/evaluator/backend-review/seed.ts`（修改，改写 `prisma.harnessDeviceSync.createMany`）
- `tests/server/harness-device-sync.test.ts`（新增，2/2 passed）

**验收标准：**
- [x] `getDeviceSummary` 与 `getHomepageOverviewBundle` 保持 27 键完整冻结（`lastHarnessSyncAt: string | null`、`harnessSyncStatus: string | null`、`harnessDiagnostics: JsonValue | null`）
- [x] `getDeviceDetail`、`app/devices/[id]/page.tsx`、`app/harness/page.tsx` 改读 `device.harnessSync`
- [x] `tests/evaluator/backend-review/seed.ts` 适配 `prisma.harnessDeviceSync.createMany`
- [x] 全量 `lint` / `verify` / `npm test` / `next build` 通过

---

### F004：独立 Evaluator 真实 Postgres 迁移演练与零回归验收

**Executor：** evaluator

**新增质检产物：**
- `tests/evaluator/bl-device-decouple.test.ts`（新增，9 tests，100% shallow-clone 安全）
- `docs/test-cases/BL-DEVICE-DECOUPLE-cases.md`（新增）
- `docs/test-reports/BL-DEVICE-DECOUPLE-verdict-2026-12-09.json`（新增，已通过 schema 校验）
- `docs/test-reports/BL-DEVICE-DECOUPLE-signoff-2026-12-09.md`（本报告）

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `src/cli/**`、`src/shared/agent-feature-version.ts` | 零 wire / CLI / 协议版本改动 |
| `src/shared/harness-health.ts`、`tests/shared/harness-health.test.ts` | 共享健康徽章逻辑与合约未改动 |
| `app/devices/page.tsx` | 通过 `getDeviceSummary` 冻结输出契约实现零改动兼容 |
| `prisma/migrations/20260730000000_add_harness_sync_diagnostics/migration.sql` | 历史迁移保持原样 |
| `framework/**` | 零框架改动 |

---

## 真实 Postgres 16 迁移演练实录

使用临时 `postgres:16-alpine` 容器 `eval-device-decouple-pg`（端口 `55432`；演练完毕后已执行 `docker rm -f eval-device-decouple-pg` 销毁）：
1. 基于无 `20261209000000` 的临时 `prisma/` 副本，执行 `npx prisma migrate deploy` 成功应用全部 48 条前置迁移至 `20261208100000_harness_mode_intent_notified_at`。
2. 播种 `eval-u-1` 及 4 条代表性 `Device` 行（`dev-full`、`dev-no-diag`、`dev-null`、`dev-partial`），随后对仓库真实 `prisma/` 执行 `npx prisma migrate deploy` 应用 `20261209000000_add_harness_device_sync`。

### Partial-Null 边界行处置（`dev-partial`）

- 迁移前：`dev-partial` 具有 `lastHarnessSyncAt = 2026-12-09 00:12:00.789`、`harnessSyncStatus = NULL`、`harnessDiagnostics = {"reported": 1}`。
- 迁移后：`dev-partial` 被 `WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL` **按规格有意排除**（`HarnessDeviceSync` 中 `attemptedAt` 与 `status` 均为 `NOT NULL`，且线上 `app/api/devices/heartbeat/route.ts` 与历史迁移前的写入逻辑始终原子写入全部 3 列，不会产生半空行）。

### 实测 SQL 与 CLI 原始输出

```text
=== 1. SEED PRE-MIGRATION ROWS ===
INSERT 0 1
INSERT 0 4
        id        |      userId       |    lastHarnessSyncAt    | harnessSyncStatus |                             harnessDiagnostics                             
------------------+-------------------+-------------------------+-------------------+----------------------------------------------------------------------------
 dev-full         | eval-u-1          | 2026-12-09 00:10:00.123 | degraded          | {"failed": 1, "issues": [], "relayed": 1, "reported": 2, "modeIntents": 0}
 dev-no-diag      | eval-u-1          | 2026-12-09 00:11:00.456 | idle              | 
 dev-null         | eval-u-1          |                         |                   | 
 dev-partial      | eval-u-1          | 2026-12-09 00:12:00.789 |                   | {"reported": 1}
 dev_local_legacy | user_default_seed |                         |                   | 
(5 rows)

=== 2. APPLY 20261209000000 MIGRATION VIA PRISMA MIGRATE DEPLOY ===
Prisma schema loaded from prisma/schema.prisma
Datasource "db": PostgreSQL database "tokenizer", schema "public" at "127.0.0.1:55432"

49 migrations found in prisma/migrations

Applying migration `20261209000000_add_harness_device_sync`

The following migration(s) have been applied:

migrations/
  └─ 20261209000000_add_harness_device_sync/
    └─ migration.sql
      
All migrations have been successfully applied.

=== 3. VERIFY POST-MIGRATION PARITY & SCHEMA ===
 harness_device_sync_count 
---------------------------
                         2
(1 row)

  deviceId   |  userId  |       attemptedAt       |  status  |                                diagnostics                                 
-------------+----------+-------------------------+----------+----------------------------------------------------------------------------
 dev-full    | eval-u-1 | 2026-12-09 00:10:00.123 | degraded | {"failed": 1, "issues": [], "relayed": 1, "reported": 2, "modeIntents": 0}
 dev-no-diag | eval-u-1 | 2026-12-09 00:11:00.456 | idle     | 
(2 rows)

 column_name | data_type | is_nullable 
-------------+-----------+-------------
(0 rows)

 column_name |          data_type          | is_nullable 
-------------+-----------------------------+-------------
 deviceId    | text                        | NO
 userId      | text                        | NO
 attemptedAt | timestamp without time zone | NO
 status      | text                        | NO
 diagnostics | jsonb                       | YES
 createdAt   | timestamp without time zone | NO
 updatedAt   | timestamp without time zone | NO
(7 rows)

=== 4. PRISMA MIGRATE DIFF ZERO DRIFT ===
No difference detected.

MIGRATE_DIFF_EXIT=0

=== 5. TEST ON DELETE CASCADE ===
DELETE 1
 deviceId |  status  
----------+----------
 dev-full | degraded
(1 row)

=== 6. TEST ROLLBACK SQL ===
BEGIN
ALTER TABLE
UPDATE 1
DROP TABLE
COMMIT
        id        |    lastHarnessSyncAt    | harnessSyncStatus |                             harnessDiagnostics                             
------------------+-------------------------+-------------------+----------------------------------------------------------------------------
 dev-full         | 2026-12-09 00:10:00.123 | degraded          | {"failed": 1, "issues": [], "relayed": 1, "reported": 2, "modeIntents": 0}
 dev-null         |                         |                   | 
 dev-partial      |                         |                   | 
 dev_local_legacy |                         |                   | 
(4 rows)

 dropped_table 
---------------
 
(1 row)
```

---

## 三页 SSR 渲染对比结果（`tests/evaluator/bl-device-decouple.test.ts`）

| 页面路由 | 数据源路径 | 实测渲染状态与标签（真实 `HarnessHealthBadge`） | 结果 |
|---|---|---|---|
| `/devices` (`app/devices/page.tsx`) | `getDeviceSummary` -> `mergeDevicesWithUsage` (`device?.harnessSync`) | `data-harness-health="degraded"` (`Harness partial`)、`idle` (`Harness idle`)、`not-reported` (`Harness not reported`) | PASS |
| `/devices/[id]` (`app/devices/[id]/page.tsx`) | `getDeviceDetail` (`include: { harnessSync: true }`) | `data-harness-health="degraded"` (`partial failure`) + `Reported projects` / `1 issues` / `http_500` | PASS |
| `/harness` (`app/harness/page.tsx`) | `prisma.harnessProject.findMany` (`device.select.harnessSync`) | `data-harness-health="success"` (`sync healthy`)、`idle` (`sync idle`)、`not-reported` (`sync not reported`) | PASS |

---

## 类型检查 / CI / L1 全量复验

```text
DATABASE_URL="postgresql://tokenizer:tokenizer@127.0.0.1:5432/tokenizer" npx prisma validate
                      -> The schema at prisma/schema.prisma is valid 🚀 (exit 0)

npx vitest run tests/server/heartbeat-harness.test.ts tests/shared/harness-health.test.ts tests/server/harness-device-sync.test.ts tests/evaluator/bl-device-decouple.test.ts
                      -> Test Files: 4 passed (4)
                      -> Tests:      63 passed (63)
                      -> Duration:   451ms

npm run lint
                      -> ✔ No ESLint warnings or errors (0 errors, 0 warnings, exit 0)

npm run verify
                      -> prisma generate (149ms) && tsc --noEmit (exit 0)

env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test
                      -> Test Files: 165 passed | 75 skipped (240)
                      -> Tests:      1946 passed | 221 skipped (2167)
                      -> Duration:   17.73s (exit 0)

env -u AUTH_SECRET npm run build
                      -> ✓ Compiled successfully in 2.9s
                      -> ✓ Linting and checking validity of types
                      -> ✓ Generating static pages (7/7)
                      -> exit 0 (16s total)
```

---

## L2 实测记录

`[L2] 未执行，待用户手动触发原子 push 部署后核查`（本批次迁移包含 `DROP COLUMN` ×3 破坏性变更，按 spec §Constraints 保持本地提交未 `git push`；Colima 本地 `postgres:16-alpine` 已完成等价真实 Postgres 迁移、级联、零漂移与回滚演练）。部署后建议核查：
1. VPS 部署日志确认 `npx prisma migrate deploy` 单事务成功应用 `20261209000000_add_harness_device_sync`；
2. 登录后访问 `/devices`、`/devices/[id]`、`/harness` 验证 `HarnessHealthBadge` 与诊断面板无报错。

---

## Ops 副作用记录

本批次在生产/Staging 库无 ops 操作（临时演练容器 `eval-device-decouple-pg` 已通过 `docker rm -f eval-device-decouple-pg` 彻底销毁）。

---

## Harness 说明

本批改动经 Triad Workflow 流程（`planning` → `building` → `verifying`）完成，独立隔离 Evaluator 首轮验收全部 PASS（`fix_rounds = 0`）。依据角色边界，Evaluator 不修改 `progress.json` / `features.json`，由编排者依据本 signoff 与 verdict JSON 完成 `status: "done"` 与 `docs.signoff` 收口。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2]` 生产环境尚未推送部署（`20261209000000` 含 `DROP COLUMN` ×3，按 spec 须单次原子 push） | low | 由用户显式授权后单次 `git push` 部署，并观察 `migrate deploy` 与 `/devices`、`/devices/[id]`、`/harness` 在线渲染 |

---

## Framework Learnings

本批次无 framework learnings
