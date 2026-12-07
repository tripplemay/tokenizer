---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-BACKEND-FIX-SECURITY-DATA：done（7/7，2026-12-07，fix_rounds=0，本地提交待授权推送部署）**。修复 `BL-BACKEND-REVIEW` 第 1 批全部 9 项 P0/P1：`B-01` OpenCode `time_updated >=` + 已见集游标、`B-02` batch 400 校验/行隔离/INT4+Decimal 钳制/NUL 全清洗、`B-03` `ensureProject` 并发去重与 `20261207000000_unique_name_only_project` 迁移、`B-25`/`B-06` `ModelPrice` 白名单限流防注入与 `scan` 重试、`B-05`/`B-24` `dispatch:<projectId>:<taskId>` 隔离与重提闸门复位、`B-04`/`B-21` 用户时区与 `take` `[1,500]` 封顶。`eval_clean`/`eval_dup` 双库迁移演练、8 单元+9 真库探针及 L1 全绿（线上仍为 `efa13f5`）。signoff：`docs/test-reports/BL-BACKEND-FIX-SECURITY-DATA-signoff-2026-12-07.md`。
- **BL-BACKEND-REVIEW：done（7/7，2026-12-07，evaluator-only，本地提交待裁决/归档）**。确认 97 项缺陷（P0 1、P1 24、P2 68、P3 4），已将第 2/3 批（`BL-BACKEND-FIX-PERF-INDEX`、`BL-BACKEND-FIX-AGENT-RELIABILITY`）列入 `backlog.json`。
- **BL-GROK-SUPPORT：done（8/8，2026-12-07，fix_rounds=0，已部署 efa13f5）**。Grok Build / Cursor 用量与配额、xAI 定价、`install.sh` 修复与 `v1.6.0`。
- **BL-ANTIGRAVITY-SUPPORT / BL-HOMEPAGE-FRESHNESS / BL-SECURITY-P1 / BL-COST-BATCH-V1 / BL-AGENT-LATENCY / BL-GATE-INBOX / BL-DISPATCH-USAGE-CAPTURE / BL-TRANSITION-LOG：done**。其他排期见 `backlog.json`。

## 已知边界

- 线上生产（`efa13f5`）尚未包含 `BL-BACKEND-FIX-SECURITY-DATA` 与 `BL-BACKEND-REVIEW` 本地提交，待用户授权后 `git push origin main` 并触发部署。
- Windows CI `install-agent-lifecycle` 既有失败使 workflow 总结论恒 failure（Linux Verify/Deploy 不受影响）——已排入 `BL-AGENT-SUPPLY-CHAIN` F006。
- `mode intent`：`harness.json.project.mode_defaults=null`，本机按手工默认车道；`.claude/dispatch/agents-registry.example.json` 保留不提交。
- `AGENT_FEATURE_VERSION` 维持 `9`、`LATEST_AGENT_RELEASE` 维持 `1.6.0`，待批次 3 发版时一并评估升级；`tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-security-data-db.probe.test.ts` 以 `EVAL_SECURITY_DATA_DB_URL` 门控。
