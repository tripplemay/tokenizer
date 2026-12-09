---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-DATA-COST-HARDENING（Batch 8）：done & 已部署生产（2026-12-09，5/5 PASS，`fix_rounds=0`，部署 commit `93f5cbe`，`Deploy VPS` `#48229284768`，零 CLI/`fv` 改动）**。
  - **配额留存优化（F-37）**：新增 `QuotaLatest` 当前态表与增量/幂等回填迁移 `20261209120000` + `QuotaSnapshot_userId_capturedAt_idx` 索引；入库同事务单调 UPSERT + 每用户 6h 限频 `ctid LIMIT 2000` 清理 >45 天快照（安全覆盖 38 天等效订阅与离线最新卡）；`getQuotaLatest` 主读 `QuotaLatest`（空时回落 `QuotaSnapshot`）。
  - **批次成本口径加固（F-31）**：`harness-cost` 新增 15m 失联封口至 `reportedAt` 且冻结缓存键、单次 CTE SQL 加载器 `loadCurrentBatchTransitionsMap`（上限 500 消除 100 条截断）、>60 同阶段归并零改标及 `observedAfter >= 5m` 间隙双语披露。
  - **独立验收**：临时 `postgres:16-alpine` 实测 50 迁移+种子→回填/`migrate diff` exit 0/`EXPLAIN` 索引命中/CASCADE/130 流转全绿；`tests/evaluator/bl-data-cost-hardening.test.ts`（13/13）与全量 `vitest`（2040 passed）全绿。
- **近期已部署生产**：
  - `BL-LIVE-SESSION`（Batch 7，`fix_rounds=1`）：`#48219274483`（`1d0cb3d`，`agent/v1.8.0` → `666b75f`，`fv=10/MIN=9`）；本机 Agent 已升级并开启 `--live-session`（`trackedCursors=7`）。
  - `BL-DEVICE-DECOUPLE` + `BL-FRONTEND-REVIEW-REMAINDER`（`f17a449`，`#48123130580`）；`BL-PERF-ANALYTICS` + `BL-MODE-INTENT-DELIVERY`（`#48057777278`）。
- **线上验证（`#48229284768`）**：Linux（2m02s）/ Windows（3m02s）/ `Deploy`（9m21s）全绿；`/api/health` 返回 `ok:true`（`93f5cbedbb2980a13d3703bfb7ece19a947e9bee`），`/api/agent/releases` 保持 `1.8.0`（`666b75fe` / `fv:10`），`/login` 200，`GET /api/quota/latest` 307，`POST /api/quota/snapshots/batch` 无鉴权 401。

## 已知边界与待办队列

- `backlog.json` 剩余 **3** 条：`BL-TYPE-CLEANUP-UX`（推荐下一批，`F-22/21/28` + i18n）、`BL-BRIDGE-DIAGNOSTICS-ALIGN`（跨仓 `vm-v1` bridge 诊断 + 注册表澄清）、`BL-STEERING-V1`（跨仓 `pause`/`cancel`/`note` 下行通道）。
- `[L2]` 待用 Resend 实网触发 1 次 failed mode intent 邮件；`BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` 为 scratch Postgres 门控探针。
