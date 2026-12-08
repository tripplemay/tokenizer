# BL-SUBSCRIPTION-EQUIV-MONTHLY Signoff 2026-12-08

> 状态：**已验收通过（done）**（`fix_rounds = 0`，L1 全绿；`[L2] 未执行，待部署生产后授权走查`）
> 触发：独立隔离 Evaluator 完成 `52efe79..14f85cd` 源码审计、对抗探针（12/12 passed）与全量 L1 复验，F001–F005 全部 PASS。

---

## 变更背景

基于近 30 天多周期配额消耗占比（$\Delta u_k \times W_k / 2{,}592{,}000$）与 `UsageEvent` 按量 API 估算成本（$C_k$）对齐，反推各 AI 编程订阅（`codex-chatgpt`、`antigravity`、`grok-build`、`cursor`）100% 用满标准月（30 天）的等效 API 美元金额（$\sum C_k / \sum m_k$），集成至首页订阅摘要条与展开卡片并暴露只读接口 `GET /api/quota/equivalent`，全程零数据库迁移、零 Agent 协议变更。

---

## 变更功能清单

### F001：纯函数订阅等效月用量推算内核与抗失真边界测试

**Executor：** generator

**文件：**
- `src/shared/subscription-equivalent.ts`（新增）
- `tests/shared/subscription-equivalent.test.ts`（新增）

**改动：**
实现零 DB / Next.js 依赖的等效月用量推算内核，包含标准月比值聚合公式、±120s 重置抖动合并、>0.005 非单调回落子段拆分、首次触顶（`>= 0.999`）饱和截断、双锚点（`delta_only` / `full_cycle`）、30 天套餐变更截断、4 家 Provider 窗口/池/产品占比映射、多账号归因及 3 级置信度与 fail-closed 状态机。

**验收标准：**
- [x] `EQUIVALENT_MONTH_SECONDS = 2_592_000` 与 $\sum C_k / \sum m_k$ 比值聚合公式正确实现（Cursor 31 天精确折算验证通过）
- [x] 六道抗偏差保护与 fail-closed 状态机（`insufficient_sample` / `no_usage_events` / `unpriced_only` / `missing_window_duration`）边界实测通过
- [x] `tests/shared/subscription-equivalent.test.ts`（14/14）与 `tests/evaluator/bl-subscription-equiv-monthly.test.ts` §1–§3（7/7）全绿

---

### F002：服务端 LAG 变更点查询、FreshCache 缓存与 /api/quota/equivalent 只读端点

**Executor：** generator

**文件：**
- `src/server/subscription-equivalent.ts`（新增）
- `app/api/quota/equivalent/route.ts`（新增）
- `tests/server/subscription-equivalent.test.ts`（新增）

**改动：**
实现 38 天 `QuotaSnapshot` `LAG` + `LEAD` 变更点压缩 CTE、无快照单查询短路、按需 `jsonb_to_recordset` 前置历史探测、单次 `jsonb_to_recordset` JOIN `UsageEvent` 聚合与 `getEffectivePrices()` / `sumCostAcrossModels()` 对齐；挂载 120s `withFreshCache`（仅绑定 `quota`、`usage`、`modelPrices` 标签，与常规 `devices`/`deviceNames` 心跳解耦，零 `unstable_cache`）；新增 `GET /api/quota/equivalent`（`force-dynamic` + `requireSession()`）。

**验收标准：**
- [x] 冻结契约 `src/server/quota.ts`、`src/shared/quota-presentation.ts`、`src/server/fresh-cache.ts`、`src/shared/agent-feature-version.ts`、`prisma/schema.prisma` 零修改，全局无 `unstable_cache(`
- [x] 120s `withFreshCache` 过期重算、心跳/预算/时区变更零失效、quota/usage/modelPrices 同步失效与跨租户隔离验证通过
- [x] `GET /api/quota/equivalent` 鉴权失败拒绝、认证后按 `session.user.id` 返回摘要 JSON

---

### F003：首页订阅摘要条与展开卡片等效月用量金额集成及中英双语 i18n

**Executor：** generator

**文件：**
- `app/page.tsx`（修改）
- `app/_components/subscription-collapsible.tsx`（修改）
- `app/_components/subscription-card.tsx`（修改）
- `messages/zh-CN.json`（修改）
- `messages/en.json`（修改）
- `tests/shared/subscription-equivalent-ui.test.ts`（新增）

**改动：**
首页并行预热 `getSubscriptionEquivalentMonthly(tenantId)` 并通过 `<Suspense>` `<SubscriptionSection>` 注入 `<SubscriptionCard>`；折叠栏支持可选 `equivalentTotal` 与 `item.equivalentLabel`；4 家订阅卡片内嵌轻量 `EquivalentMonthlyCallout`（不新增 `<Card>`/`shadow-3xl`/`<details>`），省略 `equivalentMonthly` 时保持 100% 向后兼容；双语对称新增 `subscription.equivalent.*`。

**验收标准：**
- [x] 不传 `equivalentMonthly` 时 SSR 输出与基线 100% 一致
- [x] 传参后在折叠条及 4 家卡片渲染估算值、置信度、推算依据、Antigravity 双池拆解、non-ok 状态与 caveats
- [x] `currentPlanLabel` XSS 载荷严格 HTML 转义，`NaN`/`Infinity`/非正数值安全兜底，`zh-CN`/`en` 叶子键与占位符 100% 对称

---

### F004：全量 L1 门禁验证、冻结契约核查与移交（building -> verifying）

**Executor：** generator

**文件：**
- `backlog.json`（修改，登记正交条目 `BL-TEST-REALTIME-SYNC-DATE-PIN`）
- `progress.json` / `features.json`（状态流转）

**验收标准：**
- [x] `npm run lint`（0 errors / 0 warnings）、`npm run verify`（0 errors）、`env -u AUTH_SECRET npm run build` 全部通过
- [x] 全量 Vitest（排除正交日期锁测试 `tests/evaluator/bl-homepage-realtime-sync.test.ts`）全绿

---

### F005：独立隔离 Evaluator 审校、对抗探针实证与 L1 复验

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-subscription-equiv-monthly.test.ts`（新增）
- `docs/test-reports/BL-SUBSCRIPTION-EQUIV-MONTHLY-verdict-2026-12-08.json`（新增）
- `docs/test-reports/BL-SUBSCRIPTION-EQUIV-MONTHLY-signoff-2026-12-08.md`（新增）

**验收标准：**
- [x] 独立审计 `52efe79..14f85cd` 全部代码改动与 spec，确认零产品代码越界改动
- [x] 新增并全过 12 项独立对抗探针（`tests/evaluator/bl-subscription-equiv-monthly.test.ts`）
- [x] 独立复验全量 L1 通过并核实 `bl-homepage-realtime-sync.test.ts` 正交性

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `src/server/quota.ts`、`src/shared/quota-presentation.ts` | spec 冻结契约，`git diff 52efe79..14f85cd` 零修改 |
| `src/server/fresh-cache.ts` | spec 冻结契约，维持 6 段 `getDashboardVersion` 格式零修改 |
| `src/shared/agent-feature-version.ts`、`prisma/schema.prisma` | 零协议变更（维持 fv=9）、零 DB 迁移 |
| `tests/evaluator/bl-homepage-realtime-sync.test.ts`、`src/server/summaries.ts` | `git log 52efe79..14f85cd` 零提交，纯属既有 `2026-12-07` 硬编码跨日失败，已入 backlog `BL-TEST-REALTIME-SYNC-DATE-PIN` |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| 新增 API 路由 | 无 | `GET /api/quota/equivalent`（`force-dynamic`，`requireSession()`） |
| 常规心跳缓存失效 | 仅失效 `devices`/`deviceNames` | 与 `getSubscriptionEquivalentMonthly` 零耦合（不触发重扫） |
| Vitest L1 用例（非跳过） | 1747 passed | 1759 passed（+12 Evaluator 对抗探针） |

---

## 类型检查 / CI

```text
npx prisma generate   -> Generated Prisma Client (v5.22.0), exit 0
npm run lint          -> ✔ No ESLint warnings or errors (0 errors, 0 warnings)
npm run verify        -> prisma generate && tsc --noEmit, exit 0
npx vitest run tests/evaluator/bl-subscription-equiv-monthly.test.ts
                      -> 1 passed (12/12 tests passed)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npx vitest run --exclude tests/evaluator/bl-homepage-realtime-sync.test.ts
                      -> Test Files: 149 passed | 75 skipped (224)
                      -> Tests:      1759 passed | 221 skipped (1980)
npx vitest run tests/evaluator/bl-homepage-realtime-sync.test.ts
                      -> 1 failed / 11 passed (仅 line 468 expected +0 to be 1000，因 line 326 硬编码 2026-12-07；git log 52efe79..14f85cd 零改动)
env -u AUTH_SECRET npm run build
                      -> ✓ Compiled successfully, Route / (4.15 kB) & /api/quota/equivalent (231 B) built, exit 0
```

---

## L2 实测记录

`[L2] 未执行，待部署生产后授权走查`（本轮提交仅在本地，尚未 `git push` 部署生产，且未获得线上 L2 走查授权）。待后续部署生产并获授权后，在真实生产库与浏览器走查：
1. 首页订阅折叠条 `data-summary-equivalent-total` 与展开卡片 `data-equivalent-provider` 在真实租户快照下渲染与 `GET /api/quota/equivalent` 一致。
2. 真实 `QuotaSnapshot` + `UsageEvent` 下 `Query 1`（CTE）、`Query 2`（按需）与 `Query 3`（`UsageEvent` 聚合）执行计划与延迟表现。

---

## Ops 副作用记录

本批次无数据库 ops（零迁移、零生产/测试库手动写入）。

---

## Harness 说明

本批改动经 Triad Workflow 快车道流程（planning → building → verifying → done）完成，`fix_rounds = 0`。
`progress.json` 已设为 `status: "done"`，`docs.signoff` 已填写本签收报告路径。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2] 未执行，待部署生产后授权走查`（本地提交尚未推送部署生产） | low | 待用户确认 push `main` 并部署生产后，执行线上浏览器 + 真实 DB SQL 走查 |
| S2 | `tests/evaluator/bl-homepage-realtime-sync.test.ts:326` 硬编码 `2026-12-07` 跨日失败（与本批正交） | medium | 已登记 `backlog.json` `BL-TEST-REALTIME-SYNC-DATE-PIN`，后续独立批次用 `vi.useFakeTimers` 或动态当日零点修复 |
| S3 | `combineProviderEquivalentEstimate` 对 Antigravity `gemini` 与 `thirdParty` 两池直接累加 `unattributedTokens`，若两池时间段重叠且存在 `model === null` 事件，提示文案中的无模型名 token 数会重复计入（不影响金额/占比/状态/置信度） | low | 下次触及 `src/shared/subscription-equivalent.ts` 时改为按池独立展示或跨池时间去重统计 |
| S4 | `EquivalentMonthlyCallout` 的 `isOk` 判据未显式校验 `Number.isFinite(estimate.equivalentMonthlyUsd)`（虽后端 `computePoolEquivalentEstimate` 不会产出 `NaN`/`Infinity`） | low | 建议后续顺手补 `Number.isFinite` 防御条件 |

---

## Framework Learnings

本批次无 framework learnings
