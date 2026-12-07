---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-BUDGET / BL-AGENT-SUPPLY-CHAIN / BL-BACKEND-FIX-AGENT-RELIABILITY + `agent/v1.7.0`：done（2026-12-07，本地提交待推送部署）**。
  - **供应链加固（`BL-AGENT-SUPPLY-CHAIN`）**：两步签名锚定发布（`agent-releases.json` `commit` 字段、`GET /api/agent/releases`、`scripts/release-agent.sh`、`install.sh`/`install.ps1` `rev-parse` tag/commit 校验 + 不可达 `WARN` 回退）、`uninstall --purge`、`Credentials:` 脱敏、轮换/发布 runbook、`.gitattributes` 与 4 项 Windows CI 修复。
  - **Agent P1 可靠性（`BL-BACKEND-FIX-AGENT-RELIABILITY`）**：`B-23` 代理 URL 校验与回退、`B-08` 单轮作用域 Git 缓存与超时、`B-09` Harness `withFileLock` + git rollback + 单飞、`B-10` strict `tool-integrations/1` / `subagent` / `a2a_targets` 注册表解析、`B-07`/`B-19` 队列锁与增量 `queue.ack.jsonl` 压缩、`B-20`/`B-11`/`B-12` 64 KB 分块 JSONL 尾流读取、Codex `codexHighWater` 跨文件持久化、Antigravity UTC 归一化、Aider 头部前缀哈希 + `aider:v2:...` 防碰撞。
  - **月度成本预算（`BL-BUDGET`）**：`Budget` 表 + `20261208000000_add_budget_table` 迁移、用户时区自然月 `getBudgetStatuses`、CRUD API (`/api/budgets` / `[id]`)、`/budgets` 页面与导航、全站 `BudgetAlertBanner` 及首页成本 `HeroCard` 阈值指示（只告警不阻断）。
  - **版本与门禁**：方案 1 切出 `agent/v1.7.0`（维持 `AGENT_FEATURE_VERSION = 9` / `MIN_AGENT_FEATURE_VERSION = 9`），回填 `6afe6f8` commit 锚点并移除测试中 `"1.6.0"` 硬编码版本号依赖。

## 已知边界

- 本地提交（含 tag `agent/v1.7.0`）尚未推送 `origin/main` 与部署生产（待用户确认推送及 deploy）。
- `tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-perf-index-db.probe.test.ts` 以 `EVAL_PERF_INDEX_DB_URL` 门控。
