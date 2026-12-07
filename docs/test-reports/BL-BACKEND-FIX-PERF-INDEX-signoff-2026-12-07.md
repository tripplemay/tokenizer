# BL-BACKEND-FIX-PERF-INDEX Signoff 2026-12-07

> 状态：**Evaluator 独立验收全 PASS**（`fix_rounds=0`，产物留存本地 `main`，待 Coordinator 审查与用户明确授权后再 `git push origin main`）
> 触发：根据 `docs/specs/BL-BACKEND-FIX-PERF-INDEX-spec.md` 与两份评审报告（`backend-code-review-2026-12-07.md`、`frontend-code-review-2026-08-10.md`），修复 `BL-BACKEND-REVIEW` 批次 2 全部 7 项 P1 性能与并发缺陷（`B-13..B-18, B-22`），并协同闭环 `BL-COST-PERF` 全部 4 项性能缺陷（`F-07, F-08, F-29, F-14`）及耦合 `B-63`/`B-64`。

---

## 变更背景

在 `BL-BACKEND-FIX-SECURITY-DATA`（本地基线 `363a64d`）修复安全与数据正确性缺陷后，数据库热路径仍存在冗余索引膨胀、`/events` OR 游标反向全表扫、`loadPhaseUsage` 缺标量时间界、日图 6 条 `AT TIME ZONE` 表达式外排落盘、详情/汇总页重复扫描与未剔除 `rawJson`、`POST /api/harness/mode-intents` 漏 `Serializable` 重试与 503 映射、以及 `/harness` / `/devices` 无界列表、轮询与图表重绘放大问题。本批次将后端批次 2 与高度重叠的 `BL-COST-PERF` 协同一次性闭环。

**本地提交与线上基线对齐声明：**
- `origin/main` 当前停留在 `363a64d`（线上生产仍在更早的 `efa13f5`）。
- 本批次全部实现提交（`5799658`, `402df8c`, `4e8f752`, `32be5c9`, `55ed916`, `8e4b56c`, `66becf5`）及 Evaluator 测试/签收产物均**仅留存本地 `main` 分支**，未执行 `git push`。

---

## 变更功能清单

### F001：零锁表 `CONCURRENTLY` 索引治理与表达式统计迁移（`B-18, B-15, B-16, B-17, B-13, F-08`）

**Executor：** generator（commit `5799658`）

**文件：**
- `prisma/schema.prisma`（修改）
- `prisma/migrations/20261207100001_idx_usage_user_occurred_id_desc/migration.sql` .. `20261207100017_usage_event_bucket_stats/migration.sql`（新增，17 个迁移）
- `tests/server/migration-concurrently.test.ts`（新增）

**改动：**
- `20261207100001..07` 严格按单语句 `CREATE INDEX CONCURRENTLY IF NOT EXISTS` 创建 7 个新索引（`UsageEvent_userId_occurredAt_id_desc_idx`, `UsageEvent_userId_model_occurredAt_idx`, `UsageEvent_userId_repoKey_occurredAt_idx`, `UsageEvent_userId_fallbackFromModel_occurredAt_idx`, `HarnessGate_userId_unconsumed_order_idx`, `HarnessGate_userId_pending_idx`, `HarnessProject_userId_reportedAt_desc_idx`）。
- `20261207100008..16` 按单语句 `DROP INDEX CONCURRENTLY IF EXISTS` 清理 9 个冗余/旧索引。
- `20261207100017` 设置 `SET LOCAL lock_timeout = '5s'` 后创建扩展统计 `UsageEvent_occurredAt_hour_stats`（`date_trunc('hour', "occurredAt")`）与 `UsageEvent_occurredAt_15m_stats`（`date_bin('15 minutes', "occurredAt", TIMESTAMP '2000-01-01 00:00:00')`）并执行 `ANALYZE "UsageEvent"`。

**验收标准：** PASS — `eval_clean`（0→46 迁移）与 `eval_upgrade`（29→46 迁移，预灌 58,000 `UsageEvent` 等真实多租户数据）均零事务报错，7 个新索引全部 `indisvalid = true`、`indisready = true`，9 个旧索引完全移除，2 个 `pg_statistic_ext` 就位。

---

### F002：修复 `B-17` & `B-16` — `/events` 游标上界寻址与 `loadPhaseUsage` 标量边界及零宽短路

**Executor：** generator（commit `402df8c`）

**文件：**
- `src/server/events-cursor.ts`、`app/events/page.tsx`（修改）
- `src/server/harness-cost.ts`（修改）
- `tests/server/events-cursor.test.ts`、`tests/server/harness-cost.test.ts`（修改/新增）

**改动：**
- `eventsCursorWhere` 顶层增加 `occurredAt: { lte: cursor.occurredAt }`；`app/events/page.tsx` 显式 `select` 排除 `rawJson`。
- `loadPhaseUsage` 统一 `VALUES` 与外层 `minStart`/`maxEnd` 为 `::timestamp`；`getBatchCostImpl` 对全零宽区间（如 `done`-only）零 DB 查询短路返回。

**验收标准：** PASS — PG 16 真库 `EXPLAIN (ANALYZE, BUFFERS)` 实测：`/events` 游标命中 `UsageEvent_userId_occurredAt_id_desc_idx`（`Index Only Scan`, `Heap Fetches: 0`, `0.049 ms`, 5 buffers），同毫秒 25 行簇分页零漏行零重复；`loadPhaseUsage` 命中 `UsageEvent_userId_repoKey_occurredAt_idx`（`0.273 ms`）；`done`-only 区间 `$queryRaw` 与 `modelPrice.findMany` 调用均为 `0`。

---

### F003：修复 `B-13, B-15, F-29 & B-63` — 消除 `summaries.ts` 重复全量扫描、合并详情页查询与 404 前置

**Executor：** generator（commit `4e8f752`）

**文件：**
- `src/server/summaries.ts`（修改）
- `app/devices/[id]/page.tsx`、`app/projects/[id]/page.tsx`、`app/api/projects/route.ts`（修改）
- `tests/server/summaries-perf.test.ts`（新增）

**改动：**
- `getSummaryImpl`、`getDeviceDetail`、`getModelDetail` 使用 `GROUP BY GROUPING SETS` 合并多路扫描；`getBreakdown`（model/source）与 `getDeviceSummary` 降至 1 次查询并恢复 `totalTokens DESC` 排序；`getProjectDetail` 合并为 `groupBy(["source", "model"])` + 精简 `events` 且 `byModel` 按 `totalTokens DESC` 排序；全部详情页排除 `rawJson`。
- `/devices/[id]` 与 `/projects/[id]` 归属/404 校验前置，404 零 `UsageEvent` 扫描；`GET /api/projects` 加 `take: 500`。

**验收标准：** PASS — PG 16 真库实测查询预算：`getBreakdown("model")=1`、`getBreakdown("source")=1`、`getDeviceSummary=1`、`getSummary("all")=2`、`getSummary("30d")=3`、`getDeviceDetail=2`、`getProjectDetail=2`、`getModelDetail=2`（`EXPLAIN` 命中 `UsageEvent_userId_model_occurredAt_idx`, `0.108 ms`, 28 buffers）、404 设备短路 `0` 次 `UsageEvent` 查询、所有 `events` 均不含 `rawJson`。

---

### F004：修复 `B-14, B-64 & F-07(服务端)` — 日图两阶段无外排聚合、首页单扫合并、`React.cache()` 去重与 `agent-version` 缓存

**Executor：** generator（commit `32be5c9`）

**文件：**
- `src/server/summaries.ts`、`src/server/model-prices.ts`、`src/server/agent-version.ts`（修改）
- `app/page.tsx`、`app/layout.tsx`（修改）

**改动：**
- 全部 6 条时间分桶 SQL 改用 `isWholeHourTimezone(tz)` 自适应 `date_trunc('hour')` / `date_bin('15 minutes')` 两阶段 `HashAggregate`，Stage 1 内预计算逐行 `GREATEST` 的 `billableTokens`，去掉冗余 SQL `ORDER BY`。
- 新增 `getHomepageDailyBundle` 单扫合并首页 3 张日图；所有摘要导出与 `getEffectivePrices` 归一化默认参数并套 `React.cache()`；`RootLayout` 使用带 `AGENT_UPDATE_CACHE_TAG` 失效的 `getCachedAgentUpdateSummary`（保留 `getAgentUpdateSummary`）。

**验收标准：** PASS — PG 16 `work_mem=4MB` 下全部 6 条查询 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 均无 `Sort Method: external merge Disk`；Across `Asia/Shanghai` (`:00`), `America/New_York`（含 2026-11-01 DST 切换）, `Asia/Kolkata` (`+05:30`), `Asia/Kathmandu` (`+05:45`) 与逐行直接分组数值 **100% 精确一致**；`getHomepageDailyBundle` 实测 `1` 次 `UsageEvent` 查询。

---

### F005：修复 `B-22` — `Serializable` 事务指数退避抖动、`mode-intents` 重试与耗尽 503 映射

**Executor：** generator（commit `55ed916`）

**文件：**
- `src/server/serializable-transaction.ts`、`src/server/harness-relay-identity.ts`（修改）
- `app/api/harness/mode-intents/route.ts`、`app/api/harness/mode-intents/relay/route.ts`、`app/api/harness/decisions/route.ts`、`app/api/harness/report/route.ts`、`app/api/devices/enroll/route.ts`、`app/api/devices/heartbeat/route.ts`（修改）
- `tests/server/serializable-transaction.test.ts`、`tests/server/harness-mode-intents-route.test.ts`（新增/修改）

**改动：**
- `MAX_SERIALIZABLE_ATTEMPTS = 6`，full-jitter 指数退避（20..320ms），统一 `SERIALIZABLE_TX_OPTIONS = { isolationLevel: Serializable, maxWait: 5_000, timeout: 15_000 }` 与 `serializationConflictResponse()`（`503` + `Retry-After: 1`）。
- `POST /api/harness/mode-intents` 接入重试；全部 6 条 `Serializable` 路由统一配置与 503 耗尽映射。

**验收标准：** PASS — 真库 5 并发 `POST /api/harness/mode-intents` 全部返回 `201`（0 个未处理 `P2034` 500 错误），并实测真库 `P2034` 耗尽经 `serializationConflictResponse()` 返回 `503` + `Retry-After: 1`。

---

### F006：修复 `F-08, F-14 & F-07(客户端)` — `/harness` & `/devices` 有界化、共享时钟、徽章退避同步、`timezone` 零无效写入、`AutoRefresh` 冷却/60s 与图表防重绘

**Executor：** generator（commit `8e4b56c`）

**文件：**
- `app/harness/page.tsx`、`app/api/harness/gates/route.ts`、`app/devices/page.tsx`（修改）
- `app/_components/client-status-badge.tsx`、`app/_components/pending-gates-badge.tsx`、`app/_components/timezone-reporter.tsx`、`app/_components/auto-refresh.tsx`、`app/admin-shell.tsx`（修改）
- `src/server/timezone.ts`、`app/page.tsx`、`app/devices/[id]/page.tsx`、`app/layout.tsx`（修改）
- `app/daily-usage-chart.tsx`、`app/daily-cost-chart.tsx`、`app/daily-source-chart.tsx`、`app/devices/daily-device-cost-chart.tsx`（修改）
- `messages/en.json`、`messages/zh-CN.json`、`tests/**`（修改/新增）

**验收标准：** PASS — 代码走查与单元测试确认 `/harness` 拆活跃(100)/历史(50)有界查询且无 `features`、`gates` 限 100 配合 `PendingGatesSync`、`/api/harness/gates` 限 100、`/devices` 50/页、`ClientStatusBadge` 共享单定时器、`PendingGatesBadge` 隐藏暂停/`AbortController`/`30->60->120s` 退避且 `/harness` 跳过轮询、`AutoRefresh` 冷却与 60s/30s 节拍、4 个 ApexChart `memo + useMemo + dynamicAnimation:false`。真库实测 `HarnessGate_userId_pending_idx` 与 `HarnessGate_userId_unconsumed_order_idx` 均被 PostgreSQL 优化器选中；`updateUserTimezoneIfValid` 同值调用 `User.xmin` 严格不变。

---

### F007：全量 L1 验证与状态切换（`building -> verifying`）

**Executor：** generator（commit `66becf5`）

**验收标准：** PASS — 交接状态完整、基线不变量未改动。

---

### F008：独立隔离 Evaluator 真库双迁移演练、`EXPLAIN (ANALYZE, BUFFERS)` 与并发回归验收

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-backend-fix-perf-index.test.ts`（新增，12 tests）
- `tests/evaluator/bl-backend-fix-perf-index-db.probe.test.ts`（新增，8 real-Postgres probes，`EVAL_PERF_INDEX_DB_URL` 门控）
- `docs/test-reports/BL-BACKEND-FIX-PERF-INDEX-verdict-2026-12-07.json`（新增）
- `docs/test-reports/BL-BACKEND-FIX-PERF-INDEX-signoff-2026-12-07.md`（本文件）

**验收标准：** PASS — 见下方实测记录与 L1 结果。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| 批次 3（`BL-BACKEND-FIX-AGENT-RELIABILITY`）及独立 P2/P3 | 按规划留待后续批次 |
| `src/shared/agent-feature-version.ts` 与 `src/shared/agent-releases.json` | 保持 `AGENT_FEATURE_VERSION=9`、`MIN_AGENT_FEATURE_VERSION=9`、`LATEST_AGENT_RELEASE.version="1.6.0"` |
| `tests/evaluator/backend-review/*.probe.test.ts` | 保持 `BL-BACKEND-REVIEW` 历史归档只读未改动 |

---

## 预期影响

| 项目 | 改动前（`363a64d`） | 改动后（本地 `main`） |
|---|---|---|
| 索引集合 | 含 9 个冗余/旧索引，缺游标/model/repoKey/partial 索引 | 7 个新有效索引（`indisvalid=true`）+ 9 个冗余索引移除 + 2 个扩展统计 |
| `/events` 游标翻页 | OR 谓词反向扫 + `rawJson` 整行加载 | `UsageEvent_userId_occurredAt_id_desc_idx` Index Only Scan（`0.049 ms`），不含 `rawJson` |
| `loadPhaseUsage` | 缺外层标量界，`done`-only 仍查库 | 外层 `::timestamp` 范围命中索引（`0.273 ms`），`done`-only 0 次 DB 查询 |
| 日图 6 条聚合 | Seq Scan + 外部磁盘排序 + 首页 3x 重复扫 | `work_mem=4MB` 零 Disk 排序（两阶段 `HashAggregate`）+ `getHomepageDailyBundle` 1 次扫 |
| 汇总/详情页 | 2x–3x/9x 重复扫描、404 不短路、含 `rawJson` | `GROUPING SETS` 单扫、404 零扫、`React.cache()` 去重、不含 `rawJson` |
| `Serializable` 并发 | `mode-intents` 漏重试、无抖动、耗尽 500 | 6 次 full-jitter 重试、5 并发 0 未处理 `P2034`、耗尽 503 + `Retry-After: 1` |
| 控制台列表与刷新 | `/harness` `/devices` 无界、多定时器、无效 tz PATCH、30s 全局刷新 | 有界分页、共享时钟、徽章退避/跳过、tz `xmin` 零写入、60s 分析页 + 图表防重绘 |

---

## 类型检查 / CI

```text
npm run lint -> ✔ No ESLint warnings or errors (exit 0)
npm run verify -> Generated Prisma Client (v5.22.0), tsc --noEmit 0 errors (exit 0)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test -> Test Files 127 passed | 75 skipped (202), Tests 1635 passed | 221 skipped (1856) (exit 0; bl-backend-fix-perf-index-db.probe.test.ts skipped cleanly)
env -u AUTH_SECRET DATABASE_URL=postgresql://placeholder:placeholder@localhost:5432/placeholder npm run build -> Next.js 15.5.18 Compiled successfully in 9.9s, Generating static pages (6/6) (exit 0)
```

---

## L2 实测记录（v0.9.9）

> 本批次产品代码**尚未推远端及部署生产**，因此生产/Staging L2 实测为 `N/A（待授权 push + Deploy VPS 后执行）`；全部数据库迁移、查询计划与并发验证均已在本地临时 PostgreSQL 16.16 容器（`eval-perf-index-pg`，端口 `55462`，默认 `work_mem=4MB`、`/dev/shm=64.0M`）完成：

| 项 | 证据 |
|---|---|
| Staging/Prod `git_sha` vs 本地 `HEAD` | 本批次代码仅提交在本地 `main`（未执行 `git push`）。 |
| 干净库迁移演练（`eval_clean`） | `DATABASE_URL=postgresql://evaluser:evalpass@127.0.0.1:55462/eval_clean npx prisma migrate deploy` -> 46/46 迁移零错误应用；`pg_statistic_ext` 含 `UsageEvent_occurredAt_hour_stats` 与 `UsageEvent_occurredAt_15m_stats`。 |
| 升级库迁移演练（`eval_upgrade`） | 先应用前 29 个迁移并灌入 58,000 条 `UsageEvent`（覆盖 `Asia/Shanghai`、含 `2026-11-01` DST 的 `America/New_York`、`Asia/Kolkata` +05:30、`Asia/Kathmandu` +05:45）、60 条 `QuotaSnapshot`、4 条 `HarnessProject`、520 条 `HarnessGate`、6 条 `HarnessTransition`；再执行 `npx prisma migrate deploy` 应用 `20261207100001..17` -> 零事务块错误、7 个新索引 `indisvalid=true`、9 个旧索引 0 残留、2 个扩展统计对象就位。 |
| 真库 8 项探针（`bl-backend-fix-perf-index-db.probe.test.ts`） | `EVAL_PERF_INDEX_DB_URL=... DATABASE_URL=... npx vitest run tests/evaluator/bl-backend-fix-perf-index-db.probe.test.ts` -> **8/8 passed (614ms)**（验后仅对探针文件第 82/465/478 行做了纯 TypeScript 类型别名 `TransitionRecord -> TransitionLike` 修正以通过 `tsc --noEmit`）；验后 `eval_upgrade` 残留测试意向与噪声闸门计数为 `0`，容器 `eval-perf-index-pg` 已销毁，`colima stop -p tokenizer-homepage-repair-20261025` 已停止。 |

---

## Ops 副作用记录（v0.9.9）

本批次无生产/Staging 数据库 ops（全部迁移与探针均在本地临时 PostgreSQL 16 容器 `eval-perf-index-pg` 执行并在验后销毁）。

---

## Harness 说明

本批改动经 Harness 状态机完整流程（`planning → building → verifying → done`）交付，首轮 `verifying` 全部 PASS（`fix_rounds=0`）。`features.json` `F008` 已置 `"completed"`，`progress.json` 已设为 `status: "done"`，`docs.signoff` 已填写。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | 扩展统计对象在迁移 `20261207100017` 与 `schema.prisma` 中实际命名为 `UsageEvent_occurredAt_hour_stats` 与 `UsageEvent_occurredAt_15m_stats`（而非口头描述的 `bin15m` 别名），底层表达式均为 `date_trunc('hour', ...)` 与 `date_bin('15 minutes', ...)` | low | 仅命名口径记录，功能等价，无需修改迁移。 |
| S2 | 本批次及前序 `BL-BACKEND-FIX-SECURITY-DATA` 提交均暂留本地 `main`，尚未推送生产部署 | medium | 待用户明确授权后统一 `git push origin main` 并执行生产 `prisma migrate deploy`（含 `CONCURRENTLY` 索引治理）及线上冒烟验证。 |

---

## Framework Learnings

本批次无 framework learnings。
