# BL-QUOTA-PROVIDERS-PROBE Signoff 2026-12-08

> 状态：**已验收通过（PASS，3/3）**（`progress.json` `status = done`，`fix_rounds = 0`）
> 触发：Evaluator-only 前置调研批次 `BL-QUOTA-PROVIDERS-PROBE`（`BASE_SHA = a8d9d66ffb3c1a52f68b56c0faca104d1e2b567e`，规划锁盘 `36ca856`），针对 Claude Code 与 Kimi Code 的订阅配额凭据可读性及只读接口可行性做隔离实测验收。

---

## 变更背景

`backlog.json` 中 `BL-QUOTA-PROVIDERS` 采用两段式推进：先由独立 Evaluator 在真实宿主机环境以**严格只读、零写入、零刷新、零凭据/PII 泄露**的方式完成可行性探测（`BL-QUOTA-PROVIDERS-PROBE`），再按实测 go / no-go 结论与 `frontend-code-review-2026-08-10.md`（`F-36`–`F-40`）裁剪 Batch 2b 的产品实现范围。

---

## 变更功能清单

### F001：Claude 配额凭据矩阵与非交互可读性探测

**Executor：** `evaluator`

**文件：**
- `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-report-2026-12-08.md`（新增，§2）

**产出与结论：**
- 核实 macOS `~/.claude/` 无任何明文凭据文件（`.credentials.json` / `credentials.json` / `auth.json` / `oauth.json` 全为 `false`）；`~/.claude/settings.json` 仅含 9 个配置键，`~/.claude.json` 的 `oauthAccount` 仅含非 token 元数据。
- `claude --version` 为 `2.1.227 (Claude Code)`，`claude auth status` 返回 exit `1`（`loggedIn=false, authMethod=none`）。
- macOS Keychain 存在 `svce="Claude Code-credentials"`，4000ms 超时非交互 `-w` 读取耗时 `11ms` 返回 JSON 但 `accessToken`/`refreshToken` 均为空串（`len=0`）、`expiresAt=0`、`refreshTokenExpiresAt`（`2026-09-01`）已过期；`security dump-keychain -a` ACL 枚举在 4000ms 触发 `ETIMEDOUT`。
- **结论：NO-GO**（macOS Keychain 后台守护进程 ACL/锁屏弹窗阻断风险、跨 OS 存储碎片化、短效 token 依赖 forbidden 刷新回写、宿主机无可用 token）。

**验收标准：**
- [x] 只读核实 `~/.claude/` 无明文凭据。
- [x] ≤5s 超时非交互探测 Keychain 元数据与 `-w` 表现，未触发任何弹窗绕过或写入。
- [x] 给出明确 `NO-GO` 结论与跨 OS 存储矩阵，零凭据/PII 落盘。

---

### F002：Kimi Code 凭据结构与只读配额端点实测探测

**Executor：** `evaluator`

**文件：**
- `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-report-2026-12-08.md`（新增，§3）

**产出与结论：**
- 内存只读解析 `~/.kimi-code/credentials/kimi-code.json`（mode `0600`）与 `config.toml`、`region`（`"cn"`）、`device_id`（36 字符非 PII hex/UUID），确认 `access_token`（JWT len=636）与 `refresh_token`（JWT len=638）结构，JWT payload 键名含非 PII 的 `user_id`/`sub`（20 位字母数字 ID）且 `expires_in=900s`（15 分钟）。
- 实测本机 `expires_at=1796555010`（`2026-12-06T11:03:30.000Z`，当前已过期约 47h）；严格遵循零刷新红线未调用 `refresh_token`，也未用过期 token 发起 live 请求。
- 从 `~/.kimi-code/bin/kimi`（v2.0.0）内嵌 `managed-usage.ts` 与 `oauth-manager.ts` 定位只读配额端点：`GET https://api.kimi.com/coding/v1/usages`（国际区 `.ai`），仅需 Bearer-scheme 认证头，返回 `usages.{limit_5h, limit_7d, limit_month_total, limit_month_code}`（`used_ratio` 0..1 + `reset_time`）与可选 `boosterWallet`。
- **结论：CONDITIONAL GO**（Batch 2b 纳入 `kimi-code`，前提：只读零刷新 + `expires_at` 预检过期静默跳过 + `agentFetch` + 活跃会话 live 烟测），并给出 `QuotaSnapshotInput`、`quota-presentation.ts` 与 `subscription-equivalent.ts`（`UsageEvent.source = "kimicode"`）完整映射契约。

**验收标准：**
- [x] 零秘密回显/零刷新完成 Kimi 凭据与配置结构梳理。
- [x] 定位配额端点与响应 schema、窗口语义、`accountKey` 来源与 900s TTL 过期处理策略。
- [x] 给出明确 `CONDITIONAL GO` 结论及与 `subscription-equivalent.ts`（`source="kimicode"`）的对接方案。

---

### F003：综合探测报告、脱敏自检、Batch 2b 裁剪建议与状态收口

**Executor：** `evaluator`

**文件：**
- `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-report-2026-12-08.md`（新增）
- `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-verdict-2026-12-08.json`（新增）
- `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-signoff-2026-12-08.md`（新增）
- `features.json`（更新：F001–F003 `status: "completed"`）
- `progress.json`（更新：`status: "done"`，`completed_features: 3`，`docs.signoff` 与 `evaluator_feedback`）

**产出与结论：**
- 对照 `docs/test-reports/frontend-code-review-2026-08-10.md`（`F-36`–`F-40`）与当前源码（`HEAD=36ca856`），提出 Batch 2b 精确裁剪范围：仅实现 `kimi-code` provider + `SubscriptionCard`（剔除 Claude），协同收口 `F-36`（`agentFetch` 统一 + `codex-chatgpt` 空 JSON 校验）、`F-38`（`/api/quota/snapshots/batch` 运行时校验与负载上限）与 `F-40`；跳过已修复的 `F-39`；排除涉及 DB 迁移的 `F-37`。
- 机械脱敏扫描全部新产物（零 Bearer/JWT/API key/个人邮箱/本机真实 token 子串泄露）；`git diff --name-only a8d9d66ffb3c1a52f68b56c0faca104d1e2b567e..HEAD` 确认零产品代码、零迁移、零框架修改。

**验收标准：**
- [x] 报告、verdict JSON、signoff 报告齐全且格式合规。
- [x] 机械脱敏扫描 0 命中；零产品代码改动。
- [x] `features.json` 与 `progress.json` JSON 校验通过并收口为 `done`。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| 产品代码（`src/` / `app/` / `prisma/` / `package.json`） | Evaluator-only 调研批次，严禁触碰任何产品代码与配置 |
| `framework/` 与 `docs/specs/` 基线 | 严禁修改框架规则或规格基线 |
| 本机外部目录（`~/.claude` / `~/.kimi-code` / macOS Keychain） | 严格只读，零写入、零刷新 |
| `backlog.json` | 留待 Planner 在 `done` 阶段消费本批次报告并追加决策记录 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| `BL-QUOTA-PROVIDERS` Provider 范围 | 预设 Claude + Kimi 待调研 | 明确收敛为 **仅 Kimi Code**（Claude 已实证 NO-GO 剔除） |
| Quota 域遗留缺陷（F-36..F-40） | 未对照当前代码裁剪 | 明确纳入 `F-36`（零迁移子集）+ `F-38` + `F-40`，跳过 `F-39`，排除 `F-37` |
| 产品运行时代码 | 基线 `a8d9d66` | 零变更 |

---

## 类型检查 / CI

本批次为 Evaluator-only 纯调研/文档批次，零 `src/` / `app/` / `prisma/` / `tests/` 代码改动；未触发构建与生产代码变更（`git diff --name-only a8d9d66ffb3c1a52f68b56c0faca104d1e2b567e..HEAD` 仅含 `docs/`、`features.json`、`progress.json`）。

---

## L2 实测记录（v0.9.9 — BL-031 沉淀）

无 staging 影响 — N/A（Evaluator-only 本机只读探测批次，零代码与零服务端部署改动；其中 Kimi Code `GET https://api.kimi.com/coding/v1/usages` 因宿主机 `access_token` 已过期约 47h 且遵循零刷新红线未执行线上 HTTP 200 实测，已记录为 Batch 2b 活跃会话烟测前提）。

---

## Ops 副作用记录（v0.9.9 — BL-030/BL-031 沉淀）

本批次无数据库 ops（亦无任何 `~/.claude`、`~/.kimi-code` 或 macOS Keychain 写入/刷新操作）。

---

## Harness 说明

本批改动经 Harness 状态机 Evaluator-only 流程（`planning → verifying → done`，跳过 `building`）交付。
`progress.json` 已设为 `status: "done"`，`docs.signoff` 已填入 `docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-signoff-2026-12-08.md`。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | 本机 Kimi Code `access_token`（`expires_in=900s`）已于 `2026-12-06T11:03:30Z` 过期，本轮未在无刷新前提下获得 live HTTP 200 线网样本，接口契约系由 `kimi` v2.0.0 二进制静态源码提取。 | medium | Batch 2b（`BL-QUOTA-PROVIDERS`）验收时在用户活跃 `kimi` 会话（15 分钟 TTL 内）补跑 1 次只读 `GET /usages` 线网验证，确认 `used_ratio` / `reset_time` 实网响应格式。 |
| S2 | Planner 在 `done` 阶段需按 spec §0b 将本批 go/no-go 结论与报告路径追加到 `backlog.json` 的 `BL-QUOTA-PROVIDERS.decisions`。 | low | 下次 `/plan` 边界由 Planner 更新 `backlog.json` 并规划精简后的 Batch 2b。 |

---

## Framework Learnings

本批次无 framework learnings（既有 `cursor.ts` 零 Keychain / 零 `refresh_token` 原则已覆盖相关设计约束）。
