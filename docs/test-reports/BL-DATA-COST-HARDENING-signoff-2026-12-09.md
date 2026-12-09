# BL-DATA-COST-HARDENING Signoff 2026-12-09

> 状态：**Evaluator 独立验收全部 PASS（5/5，`fix_rounds=0`）**
> 触发：`BL-DATA-COST-HARDENING`（Batch 8）进入 `verifying`，独立 Evaluator 完成边界审计、真实 Postgres 16 迁移回填与行为验证、对抗探针编写及全量 L1 复验。

---

## 变更背景

解决 `docs/test-reports/frontend-code-review-2026-08-10.md` 遗留的两项高优先后端与数据口径问题：
1. **`F-37`**：`QuotaSnapshot` 无界 append-only 增长导致首页 `getQuotaLatest` `DISTINCT ON` 扫表退化，缺少基于留存窗口的清理机制。
2. **`F-31`**：`src/server/harness-cost.ts` 存在四类批次成本口径偏差（Agent 离线后非终态阶段无限开放计费、100 条流转硬截断、`>60` 区间改写阶段标签污染总成本与返工归因、`observedAfter` 离线边界间隙未披露）。

---

## 变更功能清单

### F001：QuotaLatest 当前态表、45 天留存索引迁移与单调 UPSERT + 限频清理

**Executor：** generator

**文件：**
- `prisma/schema.prisma`（修改）
- `prisma/migrations/20261209120000_add_quota_latest_and_retention_index/migration.sql`（新增）
- `src/server/quota-retention.ts`（新增）
- `app/api/quota/snapshots/batch/route.ts`（修改）
- `tests/server/quota-retention.test.ts`（新增）

**验收结论：** **PASS** — 真库验证 50 迁移+种子数据升级到 `20261209120000` 后 `QuotaLatest` 回填严格保留最新 `capturedAt`（同毫秒按 `id DESC` 决胜），重复执行幂等；`prisma migrate diff --exit-code` 为 `0`；单调 `WHERE EXCLUDED."capturedAt" >= "QuotaLatest"."capturedAt"` 阻断旧数据回滚；45 天 `ctid LIMIT 2000` 每用户 6h 限频清理安全保留 25 天快照（不破坏 38 天 `subscription-equivalent` 查询）与 >45 天离线账号最新卡；`User` `ON DELETE CASCADE` 与 `Device` `ON DELETE SET NULL` 生效；`EXPLAIN` 命中 `QuotaLatest_userId_idx` 与 `QuotaSnapshot_userId_capturedAt_idx`。

### F002：getQuotaLatest 切换直读 QuotaLatest 并保留 QuotaSnapshot 回落兼容

**Executor：** generator

**文件：**
- `src/server/quota.ts`（修改）
- `tests/server/quota.test.ts`（新增/修改）

**验收结论：** **PASS** — `getQuotaLatestImpl` 优先单次查询 `QuotaLatest LEFT JOIN Device`，仅在 `rows.length === 0` 时回落 `QuotaSnapshot DISTINCT ON`；真库实测主读路径（含 >45 天离线账号）与纯 `QuotaSnapshot` 回落路径均正常，且兼容既有探针 `tests/server/quota-account-db.probe.test.ts`（2/2 PASS）。

### F003：src/server/harness-cost.ts F-31 四项加固（失联封口/边界全量/零改标/间隙追踪）

**Executor：** generator

**文件：**
- `src/server/harness-cost.ts`（修改）
- `tests/server/harness-cost.test.ts`（修改）

**验收结论：** **PASS** — 非 `done` 批次失联超过 `15m` 自动封口至 `max(open.start, reportedAt)` 并冻结缓存键 `reportedAtMs + staleAfterMs + 1`，恢复上报后立即解冻；`loadCurrentBatchTransitionsMap` 单条 CTE SQL 在真实 Postgres 16 加载 130 条（15 旧批 + `batchBoundary` + 115 新批）时精确返回当前批全部 115 条（`>100` 不截断、`truncated: false`、时间升序），505 条时截断保留最新 500 条（`truncated: true`）；`>60` 区间零改标，`totalCostUsd` / `reworkCostUsd` 按全量区间汇总并仅在展示层按 `(phase, fixRounds)` 同类归并；`computeMaxBoundaryGapMs` 排除旧批次间隙并按 `>=5m` 置 `hasLargeBoundaryGap`。

### F004：页面共享加载器接入、失联与边界间隙双语披露及全量 L1 门禁

**Executor：** generator

**文件：**
- `app/harness/[id]/page.tsx`（修改）
- `app/harness/[id]/views.tsx`（修改）
- `app/projects/[id]/page.tsx`（修改）
- `messages/en.json`、`messages/zh-CN.json`（修改）
- `tests/evaluator/bl-cost-batch-v1-f002-overview-cost-card.test.ts`、`tests/evaluator/bl-cost-batch-v1-f003-projects-card.test.ts`、`tests/server/perf-cache-optimization.test.ts`（校准）

**验收结论：** **PASS** — 两页均接入 `loadCurrentBatchTransitionsMap`、`quantizedNowMs`、`reportedAt` 与 `transitionsTruncated`，`bl-cost-batch-v1-f003-cachekey-db.probe.test.ts` 真库探针 2/2 PASS；`BatchCostSection` 中英文 SSR 均渲染 `staleCapped`、`hasLargeBoundaryGap`、`phasesAggregated`、`transitionsTruncated` 披露与精度说明；`en.json` 与 `zh-CN.json` 在 `harness.detail.cost` 与 `project.harnessCost` 下键与占位符 100% 对称。

### F005：独立 Evaluator 真库迁移回填、EXPLAIN、对抗探针与全量 L1 复验

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-data-cost-hardening.test.ts`（新增，13/13 PASS，shallow-clone & CRLF 安全）
- `docs/test-cases/BL-DATA-COST-HARDENING-audit.md`（新增）
- `docs/test-reports/BL-DATA-COST-HARDENING-verdict-2026-12-09.json`（新增）
- `docs/test-reports/BL-DATA-COST-HARDENING-signoff-2026-12-09.md`（新增）

**验收结论：** **PASS** — 边界审计零越界（`framework/`、`src/cli/`、`agent-feature-version.ts`、`agent-releases.json` 及历史迁移零改动）；临时 `postgres:16-alpine` 容器实测全部通过并已清理；4 项全量 L1 门禁全部通过。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `framework/**` | 0 文件改动 |
| `src/cli/**` | 0 文件改动 |
| `src/shared/agent-feature-version.ts` | 保持 `AGENT_FEATURE_VERSION = 10`、`MIN_AGENT_FEATURE_VERSION = 9` |
| `src/shared/agent-releases.json` | 保持最新发行 `"1.8.0"`（`agent_feature_version = 10`） |
| 历史迁移目录 | 仅新增 `20261209120000_add_quota_latest_and_retention_index`，前 50 个迁移未修改 |

---

## 类型检查 / CI / L1 全量复验

```text
npm run lint                                               -> ✔ No ESLint warnings or errors
npm run verify                                             -> prisma generate && tsc --noEmit (exit 0)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test -> 171 passed | 75 skipped (246) files, 2040 passed | 221 skipped (2261) tests
env -u AUTH_SECRET npm run build                           -> prisma generate && next build PASS (7/7 static pages + dynamic routes)
```

---

## L2 实测记录

| 项 | 证据 |
|---|---|
| 真实数据库迁移与行为（`postgres:16-alpine` 本地容器） | `eval-data-cost-pg` 实测 50 迁移+种子回填、clean `migrate deploy`、`migrate diff --exit-code` 为 0、单调 UPSERT、45 天清理与 38 天 `subscription-equivalent`、`EXPLAIN` 索引命中、`CASCADE/SET NULL` 及 130/505 条流转全量/截断加载，全部 PASS 并已 `docker rm -f` 清理。 |
| 生产环境 L2 | `[L2]` 本批次纯本地验收未执行生产/Staging 部署（按项目规则 push `main` 由用户在收口后手动决定）。 |

---

## Ops 副作用记录

本批次无生产/Staging 数据库 ops（所有 SQL 实测均在临时 `postgres:16-alpine` 容器 `eval-data-cost-pg` 内完成并已销毁）。

---

## Soft-watch

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `persistQuotaSnapshotBatch` 的 6 小时每用户清理节流状态保存在进程内存 `Map`（上限 5000 条）中，多实例或重启后首个请求会提前复检一次 45 天过期行 | low | `DELETE ... WHERE ctid IN (... LIMIT 2000)` 幂等且命中 `QuotaSnapshot_userId_capturedAt_idx`，无数据或性能风险，无需额外改造 |

---

## Framework Learnings

本批次无 framework learnings。
