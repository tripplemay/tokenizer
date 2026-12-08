---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-QUOTA-PROVIDERS-PROBE：done（2026-12-08，Evaluator-only 3/3 PASS，`fix_rounds=0`，commit `ad749a7`，未推送）**。
  - **Claude（`NO-GO`）**：macOS `~/.claude/` 无明文凭据；Keychain `Claude Code-credentials` 存在 ACL/阻塞风险（`dump-keychain -a` 4s 超时 `ETIMEDOUT`）且本机 token 为空/`loggedIn:false`，Batch 2b 剔除 Claude。
  - **Kimi Code（`CONDITIONAL GO`）**：明文 `~/.kimi-code/credentials/kimi-code.json` + `config.toml` 在场；定位 `GET https://api.kimi.com/coding/v1/usages`（`.ai` 国际区）与 `limit_5h` / `limit_7d` / `limit_month_total` / `limit_month_code` + `boosterWallet` 契约，对接 `UsageEvent.source="kimicode"`。因 `expires_in=900s` 且本机已过期 ~47h，Batch 2b 须严守零刷新 + `expires_at` 预检跳过 + 活跃会话 live GET 烟测。
  - **Batch 2b 协同范围**：收敛为仅做 Kimi Code（F-40），顺带纳入 `F-36` 零迁移子集（`agentFetch` 统一 + `codex` 空载荷校验）与 `F-38`（`/api/quota/snapshots/batch` 运行时校验）；`F-37` 保留单独迁移批次。
- **近期已部署生产**：`BL-CI-SIGTERM-HYGIENE`（5/5 PASS，`Deploy VPS` `#48029753423`，`20c2162`）；`BL-SUBSCRIPTION-EQUIV-MONTHLY`（5/5 PASS，`#48008826486`）。

## 已知边界与待办队列

- `backlog.json` 剩余 12 条，下一推荐批次：**Batch 2b（`BL-QUOTA-PROVIDERS` Kimi 实现 + F-36/F-38 收口）**。
- `[L2]` 活跃 Kimi 会话 live `GET /usages` HTTP 200 烟测留待 Batch 2b；`BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` 为 scratch Postgres 门控探针。
