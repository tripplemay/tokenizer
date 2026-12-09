---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-LIVE-SESSION（Batch 7）：done & 已部署生产（2026-12-09，5/5 PASS，`fix_rounds=1`，部署 commit `1d0cb3d`，`agent/v1.8.0` → `666b75f`，`Deploy VPS` `#48219274483`）**。
  - **结构化 Live 会话（v1 默认关闭显式 opt-in）**：CLI 新增 `--live-session` / `--no-live-session` 与 `harness --live`，仅上报 6 类白名单结构化事件（不含 `status_change` 与 raw log），404 软降级；服务端新增纯增量迁移 `20261209100000_add_harness_session_events`（`HarnessSessionEvent` 200 条/项目环形缓冲 + 14 天清理 + `HarnessProject.liveSessionAt`）及 `POST /api/harness/session-events`；Web 详情页新增 `/harness/[id]?view=live` 合并 `HarnessTransition` 并展示 4 态视图；`AGENT_FEATURE_VERSION` 升至 `10`（`MIN=9` 不强推升级），`agent-releases.json` 发行 `1.8.0`。
  - **独立验收与修复**：R0 检出 `github_pat_` 与 `\u0000` 两项阻断并于 `82d7924` 修复；R1 对抗探针（`tests/evaluator/bl-live-session.test.ts` 50/50）与临时 `postgres:16-alpine` 迁移零漂移/Cascade 全绿（`npm test` 2016 passed）。
- **近期已部署生产**：
  - `BL-DEVICE-DECOUPLE`（`fix_rounds=0`）+ `BL-FRONTEND-REVIEW-REMAINDER`（15 项，P1 清零）：合批部署 `f17a449`（`Deploy VPS` `#48123130580`）。
  - `BL-PERF-ANALYTICS` + `BL-MODE-INTENT-DELIVERY`（`#48057777278`）；`BL-QUOTA-PROVIDERS`（`#48044658164`）；`BL-CI-SIGTERM-HYGIENE`（`#48029753423`）。
- **线上验证（`#48219274483`）**：Linux `Verify`（2m37s）/ Windows `Verify (Windows)`（3m33s）/ `Deploy`（9m45s）全绿；`/api/health` 返回 `ok:true`（`1d0cb3d03e75dc1e445240d8860a659d8537c800`），`/api/agent/releases` 返回 `1.8.0`（`agent/v1.8.0` / `666b75fe` / `fv:10`），`/login` 200，`POST /api/harness/session-events` 无鉴权返回 401。

## 已知边界与待办队列

- `[L2]` 待用 Resend 实网触发 1 次 failed mode intent 邮件与 Kimi 活跃会话 `GET /usages` 核查；`backlog.json` 剩余 7 条。
- `BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` 为 scratch Postgres 门控探针。
