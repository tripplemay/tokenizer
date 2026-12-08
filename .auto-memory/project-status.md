---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-QUOTA-PROVIDERS：done & 已部署生产（2026-12-08，5/5 PASS，`fix_rounds=0`，commit `f24432e`，`Deploy VPS` `#48044658164`）**。
  - **F001（Kimi Provider & `agentFetch`）**：新增只读 `src/quota/kimi-code.ts` 并接入 `registry.ts`（零刷新、900s 过期静默跳过、`oauth.key` 路径穿越防护、非 PII JWT `accountKey`、四窗口 + `boosterWallet`、`agentFetch` + token 脱敏）；`codex-chatgpt` / `grok-build` / `cursor` 默认切至 `agentFetch` 且 `codex` 补 `{}` `invalid_payload` 与 300 字符脱敏。
  - **F002（`/api/quota/snapshots/batch` F-38）**：新增 `src/shared/quota-batch.ts` 加固运行时 schema 与边界（`<=100` 条、`utilization∈[0,1]`、`BigInt` 安全整数、有效日期、`rawJson<=16KiB`），非法负载 400 不写库。
  - **F003–F004（呈现 / 等效月用量 / UI）**：`quota-presentation`、`subscription-equivalent`（`source="kimicode"`、`limit_month_code` 优先）与 `SubscriptionCard`（`KimiSubscriptionCard` + fresh/stale `booster_wallet` + `EquivalentMonthlyCallout` + 对称 i18n）全线打通；零 DB 迁移、零 `AGENT_FEATURE_VERSION` 变动。
  - **F005 / Deploy**：隔离 Evaluator 新增 `tests/evaluator/bl-quota-providers.test.ts`（`17 passed`），`Deploy VPS` `#48044658164` Linux/Windows/Deploy 全绿，`/api/health` 返回 `ok:true`（`f24432ed20c4e05804eb0905e05978319e998e6a`）。
- **近期已部署生产**：`BL-CI-SIGTERM-HYGIENE`（5/5 PASS，`#48029753423`）；`BL-SUBSCRIPTION-EQUIV-MONTHLY`（5/5 PASS，`#48008826486`）。

## 已知边界与待办队列

- `[L2]` 待用户在活跃 Kimi 会话窗口实测 1 次 live `GET /usages` HTTP 200 及线上首页渲染核查；`backlog.json` 剩余 11 条（下批候选：`BL-MODE-INTENT-DELIVERY` / `BL-PERF-ANALYTICS`）。
- `BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` 为 scratch Postgres 门控探针。
