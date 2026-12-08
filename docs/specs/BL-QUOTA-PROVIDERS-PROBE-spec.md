# BL-QUOTA-PROVIDERS-PROBE · Claude & Kimi 订阅配额可行性探测（Evaluator-only 前置批）

## 1. 背景与目标

本批次为 `backlog.json` 中 `BL-QUOTA-PROVIDERS` 两段式方案的**第一阶段（Evaluator-only 调研批）**：在编写任何产品代码之前，先由独立隔离 Evaluator 在真实本机环境对 **Claude** 与 **Kimi Code** 做只读探测，产出现场可验证的 **go / no-go 结论**、**凭据存储矩阵**、**只读配额接口契约** 以及 **`QuotaSnapshotInput` + `subscription-equivalent`（对接 `UsageEvent.source`）精确映射表**，供下一批次 Batch 2b（`BL-QUOTA-PROVIDERS` 实现批）裁剪范围与设计规格使用。

## 2. 边界核查、车道与安全红线

- **§0a 用户反馈**：`docs/test-reports/user_report/` 无新增未处理反馈报告。
- **§0b Backlog 处理**：`BL-QUOTA-PROVIDERS` 在 PROBE 阶段暂保留在 `backlog.json` 中；探测完成后将带日期的 go/no-go 结论与报告路径追加进其 `decisions` 字段。
- **§0c 模式意图核查**：`harness.json.project.mode_defaults` 为 `null`（`consumed_mode_intents` 台账已消费 2 条），`bash .claude/dispatch/resolve-active-mode-role.sh --role planner` 返回 `{}` → 本批次无待消费 mode intent，按本机默认快车道执行。
- **批次类型**：**Evaluator-only**（F001–F003 全部声明 `executor: "evaluator"`，锁盘后跳过 `building` 直接进入 `verifying → done`；零产品代码改动、零 DB 迁移、零 `AGENT_FEATURE_VERSION` 变动、零 `framework/` 改动）。
- **基线提交（`BASE_SHA`）**：`a8d9d66ffb3c1a52f68b56c0faca104d1e2b567e`

### 硬安全与隐私红线（全过程零例外）
1. **严格只读、零写入、零刷新**：绝不修改 `~/.claude`、`~/.kimi-code` 或 macOS Keychain；绝不调用任何 OAuth `refresh_token` 刷新端点或修改本地状态文件。
2. **零凭据与 PII 泄露**：任何 stdout、报告、verdict JSON 或 signoff 文档中严禁出现 access token、refresh token、JWT、Cookie、API key、Keychain 密码体或个人邮箱地址；仅记录字段名、值类型、长度/脱敏摘要、有效期状态、HTTP 状态码与响应结构 schema。
3. **非阻塞 Keychain 探测**：macOS Keychain 查询必须先查元数据/带严格短超时（≤5s）并评估非交互 `launchd` 守护进程可读性；若触发系统弹窗授权、超时或权限受阻，立刻判定非交互场景 `no-go` 并记录具体阻断原因，禁止绕过系统权限控制。

## 3. 探测任务与验收标准

### F001 · Claude 配额凭据矩阵与非交互可行性探测（`executor: evaluator`）
- 核实 `~/.claude/` 文件清单（确认 macOS 下无明文凭据文件）。
- 在不触发弹窗阻塞的前提下，使用短超时（≤5s）只读检查 macOS Keychain 中 Claude Code 条目元数据与非交互读取表现，评估 `launchd` 后台守护进程场景下的可读性。
- 盘点替代只读来源（`claude --help`、`~/.claude/` 本地状态/配置结构，及 Linux `~/.claude/.credentials.json` 等跨平台差异）。
- 输出明确的 Claude **go / no-go** 结论（含单点阻断/跨 OS 说明）；若 go（或有条件 go），给出 `QuotaSnapshotInput` 映射及与 `UsageEvent.source = "claude"` 对齐方式。

### F002 · Kimi Code 凭据结构与只读配额端点实测探测（`executor: evaluator`）
- 通过内存只读脚本（不回显敏感值）检查 `~/.kimi-code/config.toml`、`~/.kimi-code/credentials/kimi-code.json` 及 `~/.kimi-code/oauth/` 的键名、类型、TTL/过期时间状态与基础 URL/账号标识字段。
- 从本地配置、Kimi Code 安装包只读源码/CLI 元数据定位实际配额查询端点。
- 若现成 `access_token` 未过期，使用内存 token 发起只读 HTTP `GET` 探测（绝不刷新 token），记录 HTTP 状态码、脱敏响应 JSON schema（键名、类型、脱敏数值样例）、窗口时长/重置字段、`accountKey` 来源与过期处理方式。
- 输出明确的 Kimi Code **go / no-go** 结论、`QuotaSnapshotInput` 字段映射表及与 `src/shared/quota-presentation.ts`、`src/shared/subscription-equivalent.ts`（`UsageEvent.source = "kimicode"`）的对接方案。

### F003 · 综合探测报告、脱敏自检、Batch 2b 裁剪建议与状态收口（`executor: evaluator`）
- 读取 `docs/test-reports/frontend-code-review-2026-08-10.md` 的 `F-36`–`F-40`，评估应在 Batch 2b（`BL-QUOTA-PROVIDERS`）协同收口的 quota 域改进项。
- 产出综合报告 `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-report-2026-12-08.md`。
- 对全部新写入的报告/verdict/signoff 文件执行机械脱敏自检（零 `Bearer `、`eyJ` JWT、`sk-`、原始 token 或个人邮箱）。
- 确认 `git diff --name-only a8d9d66ffb3c1a52f68b56c0faca104d1e2b567e..HEAD` 零产品代码/迁移/框架改动。
- 生成合规的 `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-verdict-2026-12-08.json` 与 `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-signoff-2026-12-08.md`，并将 `features.json` 与 `progress.json` 收口为 `done`（本地提交，不 `git push`）。
