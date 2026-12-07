# BL-BACKEND-FIX-PERF-INDEX 规格文档

> 批次类型：后端性能/索引治理与并发可靠性修复（P1 第二批）+ 协同闭环 `BL-COST-PERF`
> 基线：`363a64d`（产品代码对应 `BL-BACKEND-FIX-SECURITY-DATA` 完成态）
> 来源报告：
> - [backend-code-review-2026-12-07.md](../test-reports/backend-code-review-2026-12-07.md)
> - [frontend-code-review-2026-08-10.md](../test-reports/frontend-code-review-2026-08-10.md)

---

## 1. 背景与目标

`BL-BACKEND-REVIEW` 审计共确认 97 项缺陷，第一批（`BL-BACKEND-FIX-SECURITY-DATA`）已修复全部 9 项 P0/P1 安全与数据正确性缺陷。本批次（`BL-BACKEND-FIX-PERF-INDEX`）作为第 2 批，聚焦解决全部 **7 项 P1 后端性能与并发缺陷**（`B-13..B-18, B-22`），并与高度重叠的 **`BL-COST-PERF` 全部 4 项性能缺陷**（`F-07, F-08, F-29, F-14`）及直接耦合的 `B-63`/`B-64` 协同落地，彻底消除数据库索引冗余、热路径全表扫描、日图外排落盘、并发 `P2034` 500 崩溃、列表无界查询及前端无效轮询/刷新放大问题。

---

## 2. 范围界定（In-Scope vs Out-of-Scope）

### In-Scope

| 来源 ID | 严重度 | 所属 Feature | 影响位置 | 核心问题 |
|---|---|---|---|---|
| `B-18` | P1 | `F001` | `prisma/schema.prisma`, `prisma/migrations/20261207100001..17` | 清理 9 个冗余/被超集替代索引，零锁表补齐 7 个租户复合/部分索引与表达式统计 |
| `B-17` | P1 | `F002` | `src/server/events-cursor.ts`, `app/events/page.tsx` | `/events` 游标缺少 `occurredAt <= cursor` 上界与复合索引导致 O(offset) 反向扫；裁剪 `rawJson` |
| `B-16` | P1 | `F002` | `src/server/harness-cost.ts` | `loadPhaseUsage` 缺标量 `occurredAt` 上下界及 `(userId, repoKey, occurredAt)` 索引；`done`-only 未短路 |
| `B-13` / `F-29` | P1 / P2 | `F003` | `src/server/summaries.ts`, `app/{devices,projects}/[id]/page.tsx` | `getBreakdown`/`getSummary`/`getDeviceSummary`/`getDeviceDetail`/`getProjectDetail` 重复扫描与未去 `rawJson` |
| `B-15` | P1 | `F003` | `src/server/summaries.ts`, `prisma/schema.prisma` | `getModelDetail` + `getDailyForModel` 9 查询并发无 `(userId, model, occurredAt)` 索引 |
| `B-63` | P2（耦合） | `F003` | `src/server/summaries.ts`, `app/{devices,projects}/[id]/page.tsx`, `app/api/projects/route.ts` | `getDeviceSummary`/`getProjectDetail.byModel` 排序丢失、404 未前置短路、`/api/projects` 无界 |
| `B-14` | P1 | `F004` | `src/server/summaries.ts`, `app/page.tsx` | 6 条时间分桶 SQL 触发 Seq Scan + 外部磁盘排序；首页 3 张日图重复扫描 |
| `B-64` | P2（耦合） | `F004` | `src/server/summaries.ts`, `src/server/model-prices.ts` | Suspense 兄弟并发冷击穿未走 `React.cache()`；省略默认参数分裂 `unstable_cache` key |
| `B-22` | P1 | `F005` | `src/server/serializable-transaction.ts`, 6 条 `Serializable` 路由 | `mode-intents POST` 漏重试、重试无退避抖动且耗尽抛未捕获 500 |
| `F-08` | P1 | `F006` | `app/harness/page.tsx`, `app/api/harness/gates/route.ts`, `app/devices/page.tsx`, `app/_components/client-status-badge.tsx` | `/harness` 与 `/devices` 列表无界查询/渲染、`HarnessGate` 缺部分索引、共享在线状态时钟 |
| `F-14` | P2 | `F006` | `app/_components/pending-gates-badge.tsx`, `src/server/timezone.ts`, `app/_components/timezone-reporter.tsx`, `app/layout.tsx`, `app/admin-shell.tsx` | 待批徽章后台/同页重复轮询；`timezone` 每次挂载无条件 PATCH 写库 |
| `F-07` | P1 | `F004` / `F006` | `src/server/agent-version.ts`, `app/layout.tsx`, `app/_components/auto-refresh.tsx`, 4 个 ApexChart 组件 | `AutoRefresh` 刷新放大：服务端单扫+缓存，客户端冷却/60s+图表 memoize/禁动态重绘 |

### Out-of-Scope（本批不改）

1. 批次 3（`BL-BACKEND-FIX-AGENT-RELIABILITY`，9 项 Agent 端 P1）及其他独立 P2/P3 项（如 `B-60..B-62`、`B-65`、`B-66`、`B-80..B-82`）留待对应批次。
2. 暂不在 `UsageEvent ("userId", "occurredAt")` 上新建 8 列 `INCLUDE` 宽覆盖索引（避免 ~70–80MB 写放大与 Prisma schema drift）。
3. **不修改 `AGENT_FEATURE_VERSION` / `MIN_AGENT_FEATURE_VERSION`（保持 9）及 `src/shared/agent-releases.json`（保持 `1.6.0`）**。
4. **不修改 `tests/evaluator/backend-review/*.probe.test.ts`**：保持历史审计探针只读；新验收回归测试落在 `tests/server/*`、`tests/shared/*` 及 `tests/evaluator/bl-backend-fix-perf-index*.test.ts`。

---

## 3. 关键设计决策

### 3.1 `F001`：零锁表 `CONCURRENTLY` 索引治理与统计信息
- Prisma `5.22.0` 仅对**严格单语句** `migration.sql` 绕过事务包裹；多语句会自动开启事务并导致 PostgreSQL 拒绝 `CONCURRENTLY`。因此 `20261207100001..16` 每个迁移文件严格只放一条 SQL 语句。
- 严格**先建后删**：`01..07` 先创建 7 个新索引，`08..16` 再删除 9 个冗余/被替代索引（含 `UsageEvent_userId_occurredAt_idx`、`UsageEvent_repoKey_idx`、`QuotaSnapshot_userId_provider_windowKey_capturedAt_idx`），`17` 创建 `date_trunc('hour', "occurredAt")` 与 `date_bin('15 minutes', "occurredAt", ...)` 扩展统计并执行 `ANALYZE "UsageEvent"`。

### 3.2 `F002`：游标寻址与阶段成本边界
- `eventsCursorWhere` 顶层增加 `occurredAt: { lte: cursor.occurredAt }`，使 PostgreSQL 命中 `UsageEvent_userId_occurredAt_id_desc_idx` 做 `O(log N)` seek；`app/events/page.tsx` 显式 `select` 排除 `rawJson`。
- `loadPhaseUsage` 外层追加标量 `usage."occurredAt" >= ${minStart}::timestamp AND usage."occurredAt" < ${maxEnd}::timestamp`（精确对齐 `TIMESTAMP(3)` 列型）；`getBatchCostImpl` 在全零宽区间（如 `done`-only）直接返回零成本结果而不查库。

### 3.3 `F003`：单扫 `GROUPING SETS` 与详情页精简
- `getSummaryImpl`、`getDeviceDetail`、`getModelDetail` 通过单次 `GROUP BY GROUPING SETS` SQL 合并多个并行全扫，`getBreakdownImpl` 与 `getDeviceSummaryImpl` 消除多余扫描并恢复 `totalTokens DESC` 排序，`getProjectDetail` 合并为 1 次 `groupBy(["source", "model"])` + 1 次去 `rawJson` 的 `events`。
- `/devices/[id]` 与 `/projects/[id]` 存在性与归属校验前置，404 零 `UsageEvent` 扫描。

### 3.4 `F004`：日图两阶段内存 `HashAggregate` 与 `React.cache()`
- 通过 `isWholeHourTimezone(tz)` 判定：整小时时区按 UTC 小时预聚合，半小时/45 分钟等非整小时时区按 15 分钟 `date_bin` 预聚合；第一阶段预计算逐行 `GREATEST` 的 `billableTokens` 保持数学完全等价；第二阶段再转目标本地日历桶并去除冗余 SQL `ORDER BY 1 ASC`（JS 端按有序日期列表映射）。
- 新增 `getHomepageDailyBundle(tenantId, range, timezone)` 将首页 3 张日图合并为 1 次扫描；所有导出摘要函数与 `getEffectivePrices` 外层标准化默认参数并套 `React.cache()`；`RootLayout` 使用带 tag 失效的 `getCachedAgentUpdateSummary`（保留 `getAgentUpdateSummary` 纯行为兼容既有单测）。

### 3.5 `F005`：`Serializable` 退避抖动与 503 映射
- `retrySerializableTransaction` 提升至 `MAX_SERIALIZABLE_ATTEMPTS = 6` 并引入 full-jitter 指数退避（20..320ms），同时统一使用 `{ isolationLevel: Serializable, maxWait: 5_000, timeout: 15_000 }`。
- `POST /api/harness/mode-intents` 套上重试；全部 6 条 `Serializable` 路由在重试耗尽后返回 HTTP `503` + `Retry-After: 1`（`code: "serialization_conflict"`），消除未捕获 500。

### 3.6 `F006`：`BL-COST-PERF` 列表有界与刷新治理
- `/harness` 拆分为活跃/历史项目两路有界查询（去掉未用 `features` JSONB），`gates` 限 100 并以部分索引单独统计精确待批数，通过 `PendingGatesSync` 同步导航徽章；`/devices` 每页 50 台分页，`/api/projects` `take: 500`；`ClientStatusBadge` 共享单一定时器。
- `PendingGatesBadge` 隐藏暂停 + `AbortController` + 失败退避 + `/harness` 路由跳过轮询；`updateUserTimezoneIfValid` 改为 `updateMany` compare-and-update，`TimezoneReporter` 比对已存时区跳过无效 PATCH。
- `AutoRefresh` 增加可见性恢复冷却窗口，控制面 `/harness*` 保持 30s、分析页（`/`、`/devices`、`/devices/[id]`）调整为 60s；4 个 ApexChart 组件基于数据签名 `useMemo` + `React.memo` 并关闭 `dynamicAnimation`。

### 3.7 执行车道与编排
- 采用**快车道**：主上下文 Generator 按 `F001 -> F007` 顺序实现并本地显式 commit；进入 `verifying` 后派发**隔离 Evaluator 子代理**（`F008`），使用 `tokenizer-homepage-repair-20261025` colima profile 启动临时 PostgreSQL 16 容器做双库迁移演练、`EXPLAIN (ANALYZE, BUFFERS)` 与并发回归验收，验后销毁容器并停止 profile。全部 commit 留在本机，**未经用户明确授权不执行 `git push`**。

---

## 4. 验收清单

1. L1 全绿：`npm run lint`（0 error/warning）、`npm run verify`、`env -u BACKEND_REVIEW_DB_URL npm test`、`env -u AUTH_SECRET DATABASE_URL=... npm run build`。
2. 双库迁移演练通过：空库 `eval_clean`（46 迁移）与历史灌数库 `eval_upgrade`（29→46 迁移）均零事务报错，7 个新索引 `indisvalid = true`，9 个旧索引已删除，2 个 `pg_statistic_ext` 就位。
3. 真库 `EXPLAIN` 与并发探针通过：`B-13..B-18, B-22` 及 `F-07, F-08, F-29, F-14` 全部有真库实测或单测覆盖（日图零 `Disk` 排序、`/events` 索引 seek、`mode-intents` 5 并发零未捕获 `P2034` 等）。
4. 不变量核查：`AGENT_FEATURE_VERSION === 9`、`MIN_AGENT_FEATURE_VERSION === 9`、`LATEST_AGENT_RELEASE.version === "1.6.0"`、未修改 `tests/evaluator/backend-review/*.probe.test.ts`、未推送远端。
