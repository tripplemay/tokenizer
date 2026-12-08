---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-PERF-ANALYTICS：done & 已部署生产（2026-12-08，5/5 PASS，`fix_rounds=0`，commit `1d2e0a2`，`Deploy VPS` `#48057777278`）**。
  - **纯口径与服务端聚合**：新增 `src/shared/harness-analytics.ts`（零 prisma/next/react）与 `src/server/harness-analytics.ts`（`userId` 隔离、`200+1` 截断、`evaluator-only` 与 `superseded` 剔除通过率/返工分母、仅闭合非零宽 `done` 批查价），裁剪可选 `evaluator_feedback` 协议项（零迁移/零 CLI/零 fv 变动）。
  - **页面交付**：新增 `/harness/analytics` 成本×质量页（缺成本/耗时自动隐藏列）与 `/harness` 入口、`/harness/[id]?view=history` 批次历史 tab 及对称双语 i18n；Evaluator 探针 `tests/evaluator/bl-perf-analytics.test.ts`（11/11 PASS）。
- **BL-MODE-INTENT-DELIVERY：done & 已部署生产（2026-12-08，5/5 PASS，`fix_rounds=0`，commit `5e0af5a`，同单 `#48057777278`）**。
  - **§3.5 投递可靠性**：`head_mismatch` 线性快进重求值 + 5 轮/15 分钟有界重试 + `consumed_mode_intents` 防重放；`state.modeIntentDelivery` 跨轮留痕与 `tokenizer harness --intents`；`HarnessModeIntent.notifiedAt` 纯增量迁移与 `POST /api/harness/mode-intents/relay` 复用闸门 Resend 通道恰一次 fail-open 通知；Evaluator 探针 `tests/evaluator/bl-mode-intent-delivery.test.ts`（17/17 PASS）。
- **近期已部署生产**：`BL-QUOTA-PROVIDERS`（5/5 PASS，`#48044658164`）；`BL-CI-SIGTERM-HYGIENE`（5/5 PASS，`#48029753423`）；`BL-SUBSCRIPTION-EQUIV-MONTHLY`（5/5 PASS，`#48008826486`）。
- **线上验证**：`Deploy VPS` `#48057777278` Linux/Windows/Deploy 全绿，`/api/health` 返回 `ok:true`（`1d2e0a2c022c2c04acf2c1dd719df4f1a9c8d5b1`），`/harness/analytics` HTTP 200。

## 已知边界与待办队列

- `[L2]` 待用 Resend 实网触发 1 次 failed mode intent 邮件与 Kimi 活跃会话 `GET /usages` 核查；`backlog.json` 剩余 9 条（下批路线图候选：Batch 5 `BL-FRONTEND-REVIEW-REMAINDER`）。
- `BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` 为 scratch Postgres 门控探针。
