---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-DEVICE-DECOUPLE：done & 已部署生产（2026-12-09，4/4 PASS，`fix_rounds=0`，与 Batch 5 合批部署 `f17a449`，`Deploy VPS` `#48123130580`）**。
  - **1:1 拆表与原子迁移**：`Device` 移除 `lastHarnessSyncAt`/`harnessSyncStatus`/`harnessDiagnostics`，新增 `HarnessDeviceSync`（`deviceId @id`、`userId`、Cascade 外键）及单事务 `20261209000000_add_harness_device_sync`（建表→回填→删三列）；heartbeat 唯一写入切换至 `tx.harnessDeviceSync.upsert`，读取侧（`summaries.ts`、`devices/[id]`、`harness/page.tsx`、`seed.ts`）切换且冻结 `getDeviceSummary` 输出三键；零 CLI/wire/fv 改动。
  - **独立验收与真库演练**：临时 Postgres 16 容器实测 48 条前置迁移+4 类边界行→`migrate deploy`→行数守恒/逐列一致/`migrate diff` exit 0/Cascade/回滚 SQL；`tests/evaluator/bl-device-decouple.test.ts`（9/9 PASS）。
- **BL-FRONTEND-REVIEW-REMAINDER：done & 已部署生产（2026-12-09，5/5 PASS，`fix_rounds=0`，同单 `#48123130580`）**。
  - **15 项修复**：清零全部剩余 4 P1（`F-03` 11 页 `callbackUrl` 深链、 `F-09` All vs 180d 披露、`F-24` 历史空区间保留 `RangeSelector`、`F-25` 首访时区 `router.refresh()`）与 11 高价值 P2（`F-10/11/15/16/18/19/20/26/27/30/34`）；8 项结构性/需迁移项拆出为低优 `BL-FRONTEND-TECH-DEBT`；`tests/evaluator/bl-frontend-review-remainder.test.ts`（34/34 PASS）。
- **近期已部署生产**：`BL-PERF-ANALYTICS` + `BL-MODE-INTENT-DELIVERY`（`#48057777278`）；`BL-QUOTA-PROVIDERS`（`#48044658164`）；`BL-CI-SIGTERM-HYGIENE`（`#48029753423`）。
- **线上验证**：`Deploy VPS` `#48123130580` Linux（2m23s）/ Windows（3m30s）/ Deploy（10m25s）全绿；`/api/health` 返回 `ok:true`（`f17a449268702c87bdd8ee0cf1143493f0276575`），`GET /devices` 含 `callbackUrl=%2Fdevices`。

## 已知边界与待办队列

- `[L2]` 待用 Resend 实网触发 1 次 failed mode intent 邮件与 Kimi 活跃会话 `GET /usages` 核查；`backlog.json` 剩余 8 条（下批主路线候选：Batch 7 `BL-LIVE-SESSION`）。
- `BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` 为 scratch Postgres 门控探针。
