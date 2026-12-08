# BL-PERF-ANALYTICS Signoff 2026-12-08

> 状态：**已验收通过（verifying PASS，待编排者收口 `done`）**（`fix_rounds = 0`，L1 全绿；`[L2]` 生产/Staging 真实数据浏览器走查待用户部署后按清单核查）
> 触发：独立隔离 Evaluator 完成 `5e0af5a931e0bc68ffe641782857f8110cc02350..c17e1459070c6a912d3fb8aa9bf3823229238e12` 全部改动源码审计、新增 shallow-clone 安全对抗探针 `tests/evaluator/bl-perf-analytics.test.ts`（11/11 passed）与全量 L1 复验，F001–F005 全部 PASS。

---

## 变更背景

本批次（`BL-PERF-ANALYTICS`）在既有 `HarnessBatchArchive`、`HarnessTransition` 与 `getBatchCost` 基础设施之上，交付跨项目与单项目维度的 Agent 性能分析能力：
1. 在 `src/shared/harness-analytics.ts` 冻结唯一纯口径真源：纯验收批次打标（`isEvaluatorOnly`）、`superseded` 与 `evaluator-only` 剔除出分母、一次通过率、4 桶返工分布（`0` / `1` / `2` / `3+`）、特征数加权均价 `avgCostPerFeatureUsd`、未定价模型 token 披露与已封闭批次阶段耗时；
2. 在 `src/server/harness-analytics.ts` 实现严格租户隔离（`where: { userId }`）与有界查询（归档 `200+1` 截断、transitions `5000`、成本归因上限 `60` 且仅对已闭合非零宽 `done` 批次固定传入 `CLOSED_BATCH_NOW_MS = 0`）；
3. 交付 `/harness/analytics` 成本 × 质量分析页（含 `/harness` 入口、双语 i18n、无成本/耗时自动整列隐藏）及 `/harness/[id]?view=history` 项目历史 tab（`take: 50`、`doneAt desc, reportedAt desc`）。

经 Planner 裁剪，原可选协议项（`evaluator_feedback` 摘要上报与 CLI `buildReport` 改动）未纳入本批次，因此实现**零 Prisma 迁移、零 CLI 协议变更、零 `AGENT_FEATURE_VERSION` 变动、零 `framework/` 修改**。

---

## 变更功能清单

### F001：性能聚合纯口径模块（`src/shared/harness-analytics.ts`）与服务端聚合层（`src/server/harness-analytics.ts`）

**Executor：** generator

**文件：**
- `src/shared/harness-analytics.ts`（新增，322 行）
- `src/server/harness-analytics.ts`（新增，201 行）
- `tests/shared/harness-analytics.test.ts`（新增，5 tests）
- `tests/server/harness-analytics.test.ts`（新增，4 tests）

**改动：**
- `src/shared/harness-analytics.ts`（零 `prisma` / `next` / `react` 导入）实现 `isEvaluatorOnlyBatch`、`fixRoundsBucket`、`computeClosedBatchDurationMs`、`formatAnalyticsDuration`、`summarizeArchivedBatches` 与 `buildHarnessAnalyticsReport`。
- `src/server/harness-analytics.ts` 实现 `getHarnessAnalytics`：按 `userId` 隔离查询归档（`take: 201` 判定 `truncated`）与 transitions（`take: 5000`）；仅对满足 `archivedReason === "done"`、存在 `projectId || repoKey`、transitions 非空、`allPhaseIntervalsClosed(..., CLOSED_BATCH_NOW_MS)` 为 `true` 且存在 `end > start` 非零宽区间的批次（上限 `60`）以并发度 `10` 调用 `getBatchCost(..., CLOSED_BATCH_NOW_MS)`；单批成本查询抛错 fail-soft 不中断其余批次，`getBatchCost: null` 时降级为 `costAvailable: false`。

**验收标准：**
- [x] `src/shared/harness-analytics.ts` 及其传递依赖无 `prisma`/`next`/`react` 导入
- [x] 空 `features` 不被误标为 `evaluator-only`；`superseded` 与 `evaluator-only` 绝不进入 `firstPassRate` 与返工直方图分母
- [x] `totalCount === 0` 的有价批次不扭曲加权 `avgCostPerFeatureUsd`，`unpricedComputeTokens` 正确汇总披露
- [x] 服务端严格 `userId` 过滤、`201 -> 200` 截断与 `<= 60` 成本上限、拒绝 `superseded`/未闭合/零宽/未关联批次调用 `getBatchCost`
- [x] `tests/shared/harness-analytics.test.ts`（5/5）、`tests/server/harness-analytics.test.ts`（4/4）与 `tests/evaluator/bl-perf-analytics.test.ts` 口径及服务端探针（6/6）全绿

---

### F002：`/harness/analytics` 成本 × 质量页、`/harness` 入口与对称双语 i18n

**Executor：** generator

**文件：**
- `app/harness/analytics/analytics-view.tsx`（新增，299 行）
- `app/harness/analytics/loading.tsx`（新增，18 行）
- `app/harness/analytics/page.tsx`（新增，17 行）
- `app/harness/page.tsx`（修改，顶部新增 `/harness/analytics` 入口链接）
- `messages/en.json`（修改，+77/-1 行）
- `messages/zh-CN.json`（修改，+77/-1 行）
- `tests/shared/harness-analytics-page.test.ts`（新增，3 tests）

**改动：**
- 新增 `force-dynamic` 鉴权服务端页面 `app/harness/analytics/page.tsx`、骨架屏 `loading.tsx` 与纯渲染服务端组件 `HarnessAnalyticsContent`（KPI 四卡、4 桶直方图、未定价提醒条、截断提示、按项目分组表、安全外链 `safeHttpUrl` 及缺失列自动隐藏）。
- `app/harness/page.tsx` 顶部接入 `<Link href="/harness/analytics">`。
- `messages/{en,zh-CN}.json` 对称补齐 `harness.analyticsLink`、`harness.analytics.*`、`harness.detail.tabs.history` 与 `harness.detail.history.*`。

**验收标准：**
- [x] 中英文 `harness.*` 全部叶子键及 ICU 占位符 100% 对称
- [x] `costAvailable: false` / `durationAvailable: false` 时对应整列从表头与表体彻底隐藏
- [x] `javascript:alert(1)` / `data:text/html,...` 经 `safeHttpUrl` 拦截，不渲染为 `<a>` 标签
- [x] 零归档、全 `superseded`、全 `evaluator-only` 与 `0` feature 场景无 `NaN` / `Infinity`
- [x] `tests/shared/harness-analytics-page.test.ts`（3/3）与 `tests/evaluator/bl-perf-analytics.test.ts` 双语 SSR 探针全绿，`next build` 成功产出动态路由 `/harness/analytics`（`169 B` / `106 kB`）

---

### F003：详情页批次历史 tab（`/harness/[id]?view=history`）

**Executor：** generator

**文件：**
- `src/server/harness-detail.ts`（修改，+21 行）
- `app/harness/[id]/page.tsx`（修改，+8/-2 行）
- `app/harness/[id]/views.tsx`（修改，+150/-1 行）
- `tests/server/harness-detail.test.ts`（修改，+3 行）
- `tests/shared/harness-detail-history.test.ts`（新增，2 tests）

**改动：**
- `ownedHarnessProjectDetailQuery` 增加 `batchArchives` select：`where: { userId }`、`orderBy: [{ doneAt: "desc" }, { reportedAt: "desc" }]`、`take: 50`。
- `app/harness/[id]/page.tsx` 注册 `history` tab（`batchCost` 仍钉在 `view === "overview"`）。
- `app/harness/[id]/views.tsx` 新增 `HistoryView`，直接调用 `buildHarnessAnalyticsReport` 与 `/harness/analytics` 共用同一纯口径，展示批次终态徽章、返工轮数、features 完成数、签收状态、`safeHttpUrl` 看板外链与用户时区归档时间。

**验收标准：**
- [x] `ownedHarnessProjectDetailQuery.select.batchArchives` 严格 `userId` 过滤、`take: 50`、`doneAt desc, reportedAt desc`
- [x] `HistoryView` 与 `HarnessAnalyticsContent` 共用 `buildHarnessAnalyticsReport` 纯口径且拦截 `javascript:` XSS
- [x] 既有 4 个 tab（`overview`、`timeline`、`modes`、`activity`）零回归
- [x] `tests/server/harness-detail.test.ts`（2/2）、`tests/shared/harness-detail-history.test.ts`（2/2）与 `tests/evaluator/bl-perf-analytics.test.ts` 全绿

---

### F004 & F005：零迁移门禁、独立隔离 Evaluator 对抗探针与全量 L1 复验

**Executor：** generator（F004）/ evaluator（F005）

**新增质检产物：**
- `tests/evaluator/bl-perf-analytics.test.ts`（新增，11 tests，100% shallow-clone 安全）
- `docs/test-reports/BL-PERF-ANALYTICS-verdict-2026-12-08.json`（新增）
- `docs/test-reports/BL-PERF-ANALYTICS-signoff-2026-12-08.md`（新增）

**验收标准：**
- [x] `5e0af5a..c17e145` 对 `prisma/`、`framework/`、`src/shared/agent-feature-version.ts` 与 `src/cli/` 零改动
- [x] `tests/evaluator/bl-perf-analytics.test.ts`（11/11）全部通过且不依赖 git 历史深度
- [x] 全量 L1（`lint` / `verify` / `npm test` / `next build`）全部通过，verdict JSON 通过 schema 校验

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `prisma/` | 零 schema / 迁移改动（复用既有 `HarnessBatchArchive` 与 `HarnessTransition`） |
| `src/shared/agent-feature-version.ts` | 维持 `AGENT_FEATURE_VERSION = 9` / `MIN_AGENT_FEATURE_VERSION = 9` 零变动 |
| `src/cli/` | 零 agent 上报或 CLI 协议变更（可选协议项已由 Planner 裁剪） |
| `framework/` | 零修改 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| Harness 性能分析路由 | 无 | 新增 `/harness/analytics` 动态路由（`169 B` / `106 kB`）与 `/harness` 顶部入口 |
| Harness 项目详情 tab | 4 个（`overview` / `timeline` / `modes` / `activity`） | 5 个（新增 `history`，`batchArchives` `take: 50`） |
| Vitest 非跳过用例 | 154 files / 1830 tests（含 Evaluator 增量前本批 Generator +5 files / +49 tests） | **160 files / 1890 tests**（含 +11 Evaluator 探针） |

---

## 类型检查 / CI

```text
npx vitest run tests/evaluator/bl-perf-analytics.test.ts
                      -> 1 passed (11/11 tests passed, 569ms)
npx vitest run tests/shared/harness-analytics.test.ts tests/server/harness-analytics.test.ts tests/shared/harness-analytics-page.test.ts tests/server/harness-detail.test.ts tests/shared/harness-detail-history.test.ts tests/evaluator/bl-perf-analytics.test.ts
                      -> 6 passed (27/27 tests passed, 474ms)
npm run lint          -> ✔ No ESLint warnings or errors (0 errors, 0 warnings)
npm run verify        -> prisma generate (549ms) && tsc --noEmit, exit 0
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test
                      -> Test Files: 160 passed | 75 skipped (235)
                      -> Tests:      1890 passed | 221 skipped (2111)
                      -> Duration:   17.19s
env -u AUTH_SECRET npm run build
                      -> ✓ Compiled successfully in 10.5s, Route /harness/analytics (169 B / 106 kB) & /harness/[id] (11.1 kB / 138 kB) built, exit 0 (26s total)
```

---

## L2 实测记录

`[L2] 未执行，待用户部署后按以下清单核查`（本轮在本地隔离 Evaluator 环境执行 L1 复验，严禁 `git push` 与越界操作；且 `BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` scratch Postgres 探针按规范以 `env -u` 跳过）：
1. **生产/Staging 部署后路由烟测**：核对 `/api/health` 的 `git_sha`，登录后访问 `/harness` 点击顶部 `Analytics` / `性能分析` 进入 `/harness/analytics`，核实 KPI 卡、4 桶返工直方图、未定价提醒条（如有）及各项目归档表格渲染正常；
2. **项目详情历史 tab 走查**：访问 `/harness/[id]?view=history`，核实 5 个 tab 切换正常、`batchArchives` 按 `doneAt desc, reportedAt desc` 排序且指标与 `/harness/analytics` 同口径一致。

---

## Ops 副作用记录

本批次无数据库 ops（零迁移、零生产/测试库手动写入）。

---

## Harness 说明

本批改动经 Triad Workflow 流程（`planning` → `building` → `verifying`）完成，独立隔离 Evaluator 首轮验收全部 PASS（`fix_rounds = 0`）。依据角色边界，Evaluator 不直接修改 `progress.json` / `features.json`，由编排者依据本 signoff 与 verdict JSON 完成 `status: "done"` 与 `docs.signoff` 收口。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2]` 生产/Staging 真实数据下 `/harness/analytics` 与 `/harness/[id]?view=history` 浏览器端走查尚未执行 | low | 用户触发部署后按上述 L2 清单核查 1 次 |
| S2 | `src/shared/harness-analytics.ts` 中若人工构造给 `superseded` 批次传了 `costByArchiveId` 补丁，纯聚合函数 `summarizeArchivedBatches` 会将其计入 `totalCostUsd`（当前生产调用链 `getHarnessAnalytics` 已在 `canPriceClosedDoneBatch` 中硬拦 `superseded`/未闭合/零宽批次，无实际风险） | low | 如未来有新调用方直接向 `buildHarnessAnalyticsReport` 传成本补丁，可在 `summarizeArchivedBatches` 内补一层 `!row.isSuperseded` 守卫 |

---

## Framework Learnings

本批次无 framework learnings
