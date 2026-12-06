---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-GROK-SUPPORT：done（8/8，2026-12-07，fix_rounds=0，本地提交待 push/部署）**。F001–F007 实现 Grok Build CLI（`source="grok-build"`，`sessions/**/updates.jsonl` 增量解析与 `costUsdTicks/1e10`）、Cursor 官方 `stop` hook 脱敏采集与增量解析（`source="cursor"`、`cursor-hook`/`install-cursor-hook`）、CLI/仪表盘配色、xAI/Cursor 模型归一化与 6 条 `<200K` 定价种子+OpenRouter `x-ai` 映射、Grok Build + Cursor 只读配额 Provider（零 Keychain/Cookie）与 4-Provider `SubscriptionCard`、`public/install.sh` 第 101/113 行 `return 0` 修复、以及 Agent `v1.6.0`（fv=9 保持不变）。隔离 Evaluator（`081445bc`）完成 14 条独立探针 + 全量 L1（118 passed / 1547 passed / 无 AUTH_SECRET build exit 0）+ 本机只读 `diagnose` 检查，零改动产品代码。signoff：`docs/test-reports/BL-GROK-SUPPORT-signoff-2026-12-07.md`。Soft-watch：生产部署与云端升级待用户授权 `git push`（S1）；`SubscriptionCard` 多 Provider 并存实屏视觉抽检待部署后观察（S2）；xAI 长上下文 200K+ 倍率未入静态定价表（S3）。
- **BL-ANTIGRAVITY-SUPPORT：done（6/6，2026-12-06，fix_rounds=0，已部署 36f73cba）**。F001–F006 实现 CLI/App/IDE 用量增量解析（`source="antigravity"`）、`agy usage --json` 配额 Provider、多卡 `SubscriptionCard` 与 `v1.5.0`。隔离 Evaluator 完成 12 条探针 + 全量 L1（1504 passed）+ 本机 2880 events / 4 buckets 实测 + L2 云端页面验证。signoff：`docs/test-reports/BL-ANTIGRAVITY-SUPPORT-signoff-2026-12-06.md`。
- **BL-HOMEPAGE-FRESHNESS：done（7/7，2026-12-06，fix_rounds=0）**。闭环 refresh 串行、25 条 newest-first 上传、UTF-8 byte cursor、Codex 周期标签热修复 F006 与登录热修复 F007（1474 passed + L2 3 轮不刷新轮询实证）。signoff：`docs/test-reports/BL-HOMEPAGE-FRESHNESS-signoff-2026-12-06.md`。**下一批候选：BL-BUDGET / BL-DEVICE-DECOUPLE / BL-AGENT-SUPPLY-CHAIN**。
- **BL-SECURITY-P1：done（8/8，2026-08-22，fix_rounds=0）**。异厂商编排全 PASS；scratch PG 实证 CAS=200/409、多账号隔离与单查询复算。signoff：`docs/test-reports/BL-SECURITY-P1-signoff-2026-08-22.md`。
- **BL-COST-BATCH-V1：done（2026-08-10，fix_rounds=1）**。HarnessTransition 时间窗成本归因进控制台与 migration 漂移收敛。signoff：`docs/test-reports/BL-COST-BATCH-V1-signoff.md`。
- **BL-AGENT-LATENCY / BL-GATE-INBOX / BL-DISPATCH-USAGE-CAPTURE / BL-TRANSITION-LOG：done**。双条目 cron（2 分钟级）、全站待批红徽章与邮件通知、dispatch 用量上行及流转归档时间线均已上线运行。
- **战略基线（用户 2026-08-08 确认）**：双仓 keep-separate + `docs/analysis/2026-08-08-repo-strategy/` 三阶段路线图；近期/中期 backlog 见 `backlog.json`。

## 已知边界

- Windows CI `install-agent-lifecycle` 既有失败使 workflow 总结论恒 failure（Linux Verify/Deploy 不受影响）——已排入 `BL-AGENT-SUPPLY-CHAIN` F006。
- `public/install.sh` 第 101/113 行空 PID 提前退出 bug 已在 `BL-GROK-SUPPORT` F006 修复；完整供应链 SHA 锁版与 `--purge` 仍在 `BL-AGENT-SUPPLY-CHAIN`。
- `mode intent`：`harness.json.project.mode_defaults=null`，本机按手工默认车道；本机 `.claude/dispatch/agents-registry.example.json` 须保留不提交。
- 本机 Cursor CLI 当前走 Keychain 凭据存储：安装 hook（`tokenizer install-cursor-hook`）即可采集用量，如需在本机采 Cursor 订阅配额需先运行 `AGENT_CLI_CREDENTIAL_STORE=file cursor-agent login`。
