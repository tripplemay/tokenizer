---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-BACKEND-REVIEW：done（7/7，2026-12-07，evaluator-only，本地提交待用户裁决）**。基于线上基线 `efa13f5`，7 个隔离切片（S1–S5 服务端 + S6a/S6b Agent 端）完成 3 轮 loop-until-dry 审核与 37 项 P0/P1 对抗复核（0 证伪、11 项降 P2、4 项合并），确认 **97 项缺陷（P0 1、P1 24、P2 68、P3 4）**。唯一 P0 `B-01`（OpenCode streaming `time_created` 游标永久漏单）；关键 P1 含 `B-24` gate `decisionSig` 重放、`B-25` model 污染与 LLM 注入、`B-05` 跨项目 `dispatch:<taskId>` 碰撞、`B-13`–`B-18` 50 万事件库 EXPLAIN 热路径全扫与 163MB 冗余索引、`B-22` `mode-intents` 缺 P2034 重试、`B-07`/`B-19`/`B-20`/`B-10`–`B-12`/`B-23` Agent 丢数/IO 风暴。66 个门控探针（184 tests）复现通过，报告：`docs/test-reports/backend-code-review-2026-12-07.md`（建议拆 7 个修复批次，尚未写 `backlog.json`，待用户裁决；含 S1–S7 修复路径）。
- **BL-GROK-SUPPORT：done（8/8，2026-12-07，fix_rounds=0，已部署 efa13f5）**。实现 Grok Build CLI（`source="grok-build"`）、Cursor `stop` hook 脱敏采集（`source="cursor"`）、xAI 模型归一化与 6 条 `<200K` 定价+OpenRouter 映射、Grok/Cursor 只读配额 Provider 与 4-Provider `SubscriptionCard`、`install.sh` 空 PID `return 0` 修复及 `v1.6.0`。本机 Cursor hook 已安装，Cursor CLI 配额实时拉取正常。signoff：`docs/test-reports/BL-GROK-SUPPORT-signoff-2026-12-07.md`。
- **BL-ANTIGRAVITY-SUPPORT：done（6/6，2026-12-06，fix_rounds=0，已部署 36f73cba）**。CLI/App/IDE 用量解析、`agy usage --json` 配额、多卡 `SubscriptionCard` 与 `v1.5.0`。signoff：`docs/test-reports/BL-ANTIGRAVITY-SUPPORT-signoff-2026-12-06.md`。
- **BL-HOMEPAGE-FRESHNESS：done（7/7，2026-12-06，fix_rounds=0）**。闭环 refresh 串行、25 条 newest-first 上传、UTF-8 cursor 与登录热修复 F006/F007。**下一批候选：用户裁决后的 BL-BACKEND-FIX-SECURITY-DATA / BL-BACKEND-FIX-PERF-INDEX / BL-BACKEND-FIX-AGENT-RELIABILITY，以及既有 BL-BUDGET / BL-DEVICE-DECOUPLE / BL-AGENT-SUPPLY-CHAIN**。
- **BL-SECURITY-P1 / BL-COST-BATCH-V1 / BL-AGENT-LATENCY / BL-GATE-INBOX / BL-DISPATCH-USAGE-CAPTURE / BL-TRANSITION-LOG：done**。战略基线见 `docs/analysis/2026-08-08-repo-strategy/`，其他历史排期见 `backlog.json`。

## 已知边界

- Windows CI `install-agent-lifecycle` 既有失败使 workflow 总结论恒 failure（Linux Verify/Deploy 不受影响）——已排入 `BL-AGENT-SUPPLY-CHAIN` F006。
- `mode intent`：`harness.json.project.mode_defaults=null`，本机按手工默认车道；`.claude/dispatch/agents-registry.example.json` 保留不提交。
- 本机 Cursor CLI 凭据与 `stop` hook 均已就绪；`BL-BACKEND-REVIEW` 的 66 个探针以 `BACKEND_REVIEW_DB_URL` 门控，`npm test` 默认跳过，待对应修复批次逐个翻转为回归测试。
