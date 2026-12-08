# BL-SUBSCRIPTION-EQUIV-MONTHLY — 订阅等效月用量金额规格文档

## 1. 背景与目标

Tokenizer 目前已经采集 4 家 AI 编程订阅（`codex-chatgpt`、`antigravity`、`grok-build`、`cursor`）的周期性配额快照（`QuotaSnapshot`），并能按模型公开价目表（`MODEL_PRICES` + `ModelPrice` overlay）估算各工具对应的按量 API 成本（`UsageEvent`）。

本批次新增**订阅等效月用量金额**功能：基于近 30 天多周期稳健聚合，将各订阅在配额窗口内消耗的 API 等值金额除以该消耗对应的标准月配额比例，反推出 **100% 用满一个标准月（30 天）的等效 API 金额（USD/月）**，直接集成展示在首页现有订阅折叠摘要条与展开后的订阅卡片中，并暴露只读 API `GET /api/quota/equivalent`。

### 架构硬约束
- **零数据库迁移**：复用现有 `QuotaSnapshot` 与 `UsageEvent` 表及索引，不修改 `prisma/schema.prisma`。
- **零 Agent 协议变更**：`AGENT_FEATURE_VERSION = 9`、`MIN_AGENT_FEATURE_VERSION = 9` 保持不变。
- **零新页面路由**：直接集成至首页订阅区，仅新增 `GET /api/quota/equivalent`。
- **执行车道**：快车道（同会话 Generator F001–F004 串行 + 隔离上下文 Evaluator subagent 执行 F005 独立验收）。

---

## 2. 核心数学模型与抗失真规则

### 2.1 标准月折算与多周期聚合
- 标准月时长常量：`EQUIVALENT_MONTH_SECONDS = 30 * 86_400 = 2_592_000` 秒。
- 回溯窗口：`EQUIVALENT_LOOKBACK_DAYS = 30`（SQL 拉取多预留 `EQUIVALENT_SNAPSHOT_BUFFER_DAYS = 8` 天以便完整覆盖跨边界周期，共 38 天）。
- 对第 $k$ 个有效匹配区间（窗口时长 $W_k$ 秒、配额消耗增量 $\Delta u_k \in [0.01, 1]$、对齐区间内 API 估算消耗 $C_k$ 美元）：
  $$m_k = \Delta u_k \times \frac{W_k}{2{,}592{,}000}$$
  $$\text{等效月用量金额} = \frac{\sum_k C_k}{\sum_k m_k}$$
- 多周期汇总使用比值聚合（$\sum C_k / \sum m_k$），避免小样本周期方差放大。

### 2.2 六道抗偏差与 Fail-Closed 保护
1. **重置对齐与非单调切分**：
   - 丢弃 `capturedAt > now` 或 `capturedAt > resetsAt + 60_000` 的异常行；区间终点 `endMs = min(capturedAt, resetsAt)`。
   - 按 `resetsAt` 分组同一周期（`|resetsAt_i - resetsAt_{i-1}| <= 120_000` 且 `windowSeconds` 相同视为同一周期）。
   - 同一周期内若出现利用率回落（`effectiveUtil_i < effectiveUtil_{i-1} - 0.005`），自动拆分为新的单调子段，避免滚动窗口衰减抵消正增量。
2. **双锚点（防新装中途失真）**：
   - 仅当子段为周期内首个子段（`subSegmentIndex === 0`）且 `windowStartMs >= cutoffMs` 时允许整周期锚定：
     - 若首快照 `effectiveUtil <= 0.005`（零起点）：`startMs = max(firstSnap.capturedAtMs, windowStartMs)`，`delta = endSnap.effectiveUtil - firstSnap.effectiveUtil`。
     - 若首快照 `effectiveUtil > 0.005` 且 `windowStartMs` 之前已存在历史快照或同源 `UsageEvent`：`startMs = windowStartMs`，`delta = endSnap.effectiveUtil`。
   - 其他情况（子段 `> 0`、套餐变更截断导致 `windowStartMs < cutoffMs`、或首次中途接入且无前置历史）：采用增量锚点 `[firstSnap.capturedAtMs, endMs]`，`delta = endSnap.effectiveUtil - firstSnap.effectiveUtil`。
3. **满额饱和截断**：
   - 周期内一旦到达 `rawUtilization >= 0.999`（`SATURATION_UTILIZATION`），区间终点截断在**首次触顶**快照，不把触顶后的超额或按量消费混入订阅额度。
4. **套餐变更截断**：
   - 对支持 `plan` 标签的订阅（`codex-chatgpt`、`grok-build`、`cursor`），若近 30 天内 `plan` 快照标签发生变更，仅保留当前套餐连续生效区间（`cutoffMs = max(lookbackStartMs, currentPlanRunStartMs)`）并标记 `planChangedWithinLookback: true`。
5. **多账号归因**：
   - 若同 provider 下存在多个在重叠时间段内产生有效配额增量（`>= 0.01`）的 `accountKey`：
     - 当各活跃账号均有非空 `capturedBy` 且主账号设备集合与其他活跃账号设备集合互不相交时，标记 `deviceScoped: true`，`UsageEvent` 按主账号设备集合过滤。
     - 若存在共享设备或缺少设备归属，保留全设备主账号估算但标记 `multiAccountCaveat: true`，并将置信度降为 `low`。
6. **最低门槛与置信度**：
   - 单段有效增量 `< 0.01`（`MIN_SEGMENT_QUOTA_DELTA`）作为噪声丢弃；`endMs <= startMs` 丢弃。
   - 窗口总有效消耗 `< 0.05`（`MIN_EFFECTIVE_WINDOW_UNITS`）或 `observedMonthShare <= 0` 返回 `insufficient_sample`（`equivalentMonthlyUsd: null`）。
   - 无任何匹配 `UsageEvent`（`totalTokens === 0 && observedCostUsd <= 0`）返回 `no_usage_events`。
   - 有匹配 token 但全部未定价（`observedCostUsd <= 0 && unpricedTokens > 0`）返回 `unpriced_only`。
   - 候选窗口均缺少合法 `limit_window_seconds` / `window_minutes` 返回 `missing_window_duration`。
   - `status === "ok"` 时置信度分级：
     - 若 `multiAccountCaveat || usedShortWindowFallback || (unpricedTokens / totalTokens >= 0.10)` → `low`
     - Else if `observedMonthShare >= 0.25` → `high`
     - Else if `observedMonthShare >= 0.05` → `medium`
     - Else → `low`

---

## 3. 四家 Provider 精确映射

| Provider | 对齐 `UsageEvent.source` | 选用窗口（长窗优先） | 专项处理 |
|---|---|---|---|
| `codex-chatgpt` | `codex` | `rate_limit_secondary` → 回落 `rate_limit_primary` | 排除 `code_review_rate_limit_*`、`credit_balance`、`additional_rate_limit_*`；支持 `plan` 变更截断 |
| `antigravity` | `antigravity` | `gemini` 池与 `thirdParty` 池各自按最长 `windowSeconds` DESC 选主窗（通常周窗优先于 5h） | 模型归类：`gemini*`（去前缀 `google/`/`models/`/`antigravity/`）归 `gemini` 池，其余非空模型归 `thirdParty` 池，`model === null` 计入 `unattributedTokens`；有效池求和，`partialPools` 标注缺失池 |
| `grok-build` | `grok-build` | `credits_pool`（排除 `on_demand`） | 段内若首尾快照 `rawJson.products` 均含 `GrokBuild` 有效 `usagePercent`，用 `GrokBuild` 占比剔除网页 `GrokChat` 消耗（`grokProductBasis = "GrokBuild"`）；否则回落总池并标 `"total_pool"`；支持 `plan` 变更截断 |
| `cursor` | `cursor` | `plan_included`（排除 `on_demand` / `plan_auto` / `plan_api`） | 按实际账期（如 31 天 `2,678,400s`）精确折算；支持 `plan` 变更截断 |

---

## 4. 服务端查询、缓存与 API 契约

- `src/server/subscription-equivalent.ts`：
  - 导出 `getSubscriptionEquivalentMonthly(userId)`（`React.cache` + `withFreshCache`，`ttlMs = 120_000`，`tags: [quota(userId), quotaAll(), usage(userId), usageAll(), modelPrices()]`，**不挂 `devices` / `deviceNames` 标签**确保常规心跳零重扫；禁止使用 `unstable_cache`）。
  - Query 1：`QuotaSnapshot` 38 天 `LAG` 变更点压缩 CTE；无行直接短路（0 次后续 DB 查询）。
  - Query 2（按需）：单次 `jsonb_to_recordset` + `EXISTS ... LIMIT 1` 检查周期 `windowStart` 前置存在性。
  - Query 3（按需）：单次 `jsonb_to_recordset` JOIN `UsageEvent` 按 `(intervalId, source, model)` 聚合 token，并与 `getEffectivePrices()` 并行执行，统一使用 `sumCostAcrossModels()`。
- `app/api/quota/equivalent/route.ts`：
  - `export const dynamic = "force-dynamic"`，`GET` 经 `requireSession()` 返回 `SubscriptionEquivalentSummary` JSON。

### 冻结契约（严禁修改）
- `src/server/quota.ts`（`getQuotaLatest` 单次查询与返回形状冻结）
- `src/shared/quota-presentation.ts`（`summarizeProviderQuota` 签名与返回值冻结）
- `src/server/fresh-cache.ts`（`getDashboardVersion` 6 段格式冻结）
- `src/shared/agent-feature-version.ts`（`AGENT_FEATURE_VERSION = 9` / `MIN_AGENT_FEATURE_VERSION = 9` 冻结）
- `prisma/schema.prisma`（零迁移）

---

## 5. UI 与 i18n 契约

- `app/page.tsx`：并行预热 `void getSubscriptionEquivalentMonthly(tenantId)`；`<Suspense fallback={<SubscriptionCardSkeleton />}>` 内使用 `<SubscriptionSection tenantId={tenantId} />` 向 `<SubscriptionCard>` 传递 `equivalentMonthly`。
- `app/_components/subscription-collapsible.tsx`：向后兼容扩展可选 `equivalentTotal`（折叠栏总等效月额度胶囊 `data-summary-equivalent-total="true"`）与 `item.equivalentLabel`（provider 胶囊内追加 `data-summary-provider-equivalent={item.provider}`）。
- `app/_components/subscription-card.tsx`：`SubscriptionCard({ userId, equivalentMonthly })` 省略 `equivalentMonthly` 时行为与既有测试 100% 一致；提供时在各 provider 卡片内嵌轻量 `<EquivalentMonthlyCallout>`（纯圆角容器，不新增 `<Card>`/`shadow-3xl`/`<details>`），展示估值、置信度徽章、30 天推算依据、Antigravity 双池拆解、non-ok 诚实说明与触发态 caveats。
- `messages/zh-CN.json` 与 `messages/en.json`：对称新增 `subscription.equivalent.*` 双语键。

---

## 6. Features 与 Acceptance

- **F001 (`executor: "generator"`)**：纯推算内核 `src/shared/subscription-equivalent.ts` 与完备单测 `tests/shared/subscription-equivalent.test.ts`，覆盖公式、6 道抗失真规则、4 家 Provider 映射、多账号归因、格式化与边界状态。
- **F002 (`executor: "generator"`)**：服务端聚合与缓存 `src/server/subscription-equivalent.ts`、只读接口 `GET /api/quota/equivalent` 与测试 `tests/server/subscription-equivalent.test.ts`，验证 3 条有界查询、缓存失效（与常规心跳解耦）与冻结契约零改动。
- **F003 (`executor: "generator"`)**：首页并行预热与流式注入、摘要条/展开卡片内嵌展示、`zh-CN`/`en` 双语文案对称与 SSR 测试 `tests/shared/subscription-equivalent-ui.test.ts`，保持向后兼容及 `<details>`/`shadow-3xl` 约束。
- **F004 (`executor: "generator"`)**：全量 L1 门禁（`npm run lint` 0/0、`npm run verify` 0 errors、`env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test` 全绿、`env -u AUTH_SECRET npm run build` PASS）并核对冻结文件零改动后移交 `verifying`。
- **F005 (`executor: "evaluator"`)**：独立隔离 Evaluator 逐文件审计源码与 spec，新增并运行独立对抗探针 `tests/evaluator/bl-subscription-equiv-monthly.test.ts`，复验全量 L1，产出 verdict JSON 与 signoff 报告并切至 `done`。
