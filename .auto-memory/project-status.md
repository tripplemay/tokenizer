---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-SUBSCRIPTION-EQUIV-MONTHLY：done & 已部署生产（2026-12-08，5/5 PASS，`fix_rounds=0`，commit `d6a2115`，`Deploy VPS` `#48008826486`）**。
  - **纯推算内核（F001）**：`src/shared/subscription-equivalent.ts` 按近 30 天标准月（`2,592,000s`）比值聚合 $\sum C_k \div \sum m_k$，含重置抖动合并、非单调分段、首次触顶截断、双锚点、30d 套餐截断、Antigravity 双池拆分、GrokBuild 占比剔除与多账号设备隔离/caveat（`14 passed`）。
  - **服务端与 API（F002）**：`src/server/subscription-equivalent.ts`（`LAG`+`LEAD` 变更点 CTE、按需前置存在性检查、单次 `UsageEvent` 聚合 + `withFreshCache` 120s 与常规心跳解耦）及 `GET /api/quota/equivalent`（`5 passed`，零迁移、零协议改动、冻结契约零变动）。
  - **首页 UI 与 i18n（F003）**：`app/page.tsx` 并行预热并流式注入，`SubscriptionCollapsible` 摘要总计/分项胶囊与 `SubscriptionCard` 内嵌 `EquivalentMonthlyCallout` + `zh-CN`/`en` 对称文案（`3 passed`，含既有 6 套 UI 回归共 `137 passed`）。
  - **独立验收与发布（F005 / Deploy）**：隔离 Evaluator 增补 `tests/evaluator/bl-subscription-equiv-monthly.test.ts`（`12 passed`），全量 CI（Linux + Windows `150 passed | 75 skipped`）全绿，`Deploy VPS` `#48008826486` 成功部署，`https://token.vpanel.cc/api/health` 返回 `ok:true`（`d6a21157b87272b30e1381c2a11df826f3ba9ab8`）。
- **前期近期交付**：`BL-BUDGET` / `BL-AGENT-SUPPLY-CHAIN` / `BL-BACKEND-FIX-AGENT-RELIABILITY` + `agent/v1.7.0` 已上线。

## 已知边界

- `[L2]` 待用户在浏览器登录 `https://token.vpanel.cc` 核查首页实际订阅数据展示。
- `tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-perf-index-db.probe.test.ts` 以 `EVAL_PERF_INDEX_DB_URL` 门控。
