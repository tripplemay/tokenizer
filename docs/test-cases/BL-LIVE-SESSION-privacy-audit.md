# BL-LIVE-SESSION 隐私红线与防注入独立审计报告（F005 · Fix Round 1 复验）

- **Batch**: `BL-LIVE-SESSION`（Batch 7）
- **Audit Scope**: `089ee76632fc8337a4aeb70f86c45b2849dd0fe9..82d79242987d73834e07017bde2a6b9002860f8d`
- **Evaluator**: 独立隔离 Evaluator（fresh context）
- **Date**: `2026-12-09`
- **Fix Round**: `1`
- **Overall Verdict**: **PASS**（首轮发现的 D1/D2 已在 `82d7924` 修复并通过 50/50 对抗探针验证，0 blocking defects）

---

## 1. 架构与红线合规矩阵（`console-mode.md` §6 / §8 + `BL-LIVE-SESSION-spec.md`）

| 审计项 | 依据 | 实测检查结果 | 结论 |
|---|---|---|---|
| `framework/` 零改动 | `git diff --name-only 089ee766..HEAD -- framework/` | 输出为空（0 files changed） | PASS |
| `/api/harness/report` 白名单零改动 | `git diff --name-only 089ee766..HEAD -- app/api/harness/report/` | 输出为空（0 files changed）；`parseReport` 未添加任何 live 字段 | PASS |
| 历史迁移零篡改 | `git diff --name-only 089ee766..HEAD -- prisma/migrations/` | 仅新增 `20261209100000_add_harness_session_events/migration.sql`，纯增量 DDL | PASS |
| 零控制台向 Agent 下发开关配置 | `console-mode.md` §8 红线 1 + `src/server/harness-mode-intent-api.ts` + `src/cli/config.ts` | `liveSession` 仅存在于本地 `~/.tokenizer/config.json`，`defaultConfig()` 缺省不含该字段；无任何下行通道可开启 `liveSession` | PASS |
| 本地默认关闭（Default OFF / Opt-in Only） | `src/cli/config.ts`、`src/cli/harness-live.ts:339` | `config.liveSession?.enabled !== true` 时 `reportHarnessLiveSession` 立即返回，零 HTTP 请求 | PASS |
| 非重叠事件白名单（无 `status_change` 重复） | `src/shared/harness-live.ts:4-11`、`src/cli/harness-live.ts`、`src/server/harness-session-events.ts:85` | 6 类结构化事件；`status_change` 不在 `HARNESS_LIVE_EVENT_KINDS`，端点返回 `400 invalid_event_kind` | PASS |
| v2 Raw Log Tail §6 前置义务清单归档 | `docs/specs/BL-LIVE-SESSION-spec.md` §1 | 完整记录 4 条前置义务（独立端点、静态磁盘加密与多租户访问控制核查、可配置 TTL + 清除机制、控制台主机按持钥系统加固） | PASS |
| `AGENT_FEATURE_VERSION` / `MIN` 策略 | `src/shared/agent-feature-version.ts`、`src/shared/agent-releases.json` | `AGENT_FEATURE_VERSION=10`、`MIN_AGENT_FEATURE_VERSION=9`、`MIN_LIVE_SESSION_AGENT_FEATURE_VERSION=10`、`isDeviceOutdated(9)===false`、`1.8.0` 双语 highlights 各 3 条 | PASS |
| 租户隔离 & 环形缓冲 & 14 天保留 | `src/server/harness-session-events.ts`、`src/server/harness-detail.ts` | 写入按 `{ deviceId, userId, repoKey }` 隔离，读取按 `{ id, userId }` + 子查询 `where: { userId }` 隔离；200 条/项目淘汰最小 `seq`，14 天截止清理；空事件 keepalive 仅刷新 `liveSessionAt` | PASS |
| 凭据 / 原始通道 / 本地路径 / 控制字符防注入防线 | `src/shared/harness-live.ts`、`src/server/harness-mode-intent-api.ts` | `82d7924` 已补齐 `github_pat_[A-Za-z0-9_]{20,}` 与 `\u0000` 拦截；`detail` 与 `batch`/`feature`/`fromValue`/`toValue` 全字段均通过 50/50 对抗探针 | PASS |

---

## 2. 对抗注入与脱敏实测矩阵（`tests/evaluator/bl-live-session.test.ts` · 50/50 PASS）

| 向量 | 测试输入样本 | CLI `sanitizeLiveEventDetail` / `sanitizeLiveEventValue` | Server `POST /api/harness/session-events` | 结果 |
|---|---|---|---|---|
| PKCS8 Private Key | `-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0B` | `null` | `400 sensitive_summary_data` | PASS |
| RSA Private Key | `-----BEGIN RSA PRIVATE KEY-----MIIEowIBAAKCAQEA` | `null` | `400 sensitive_summary_data` | PASS |
| Bearer Header | `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig` | `null` | `400 sensitive_summary_data` | PASS |
| Bearer Value | `Bearer super_secret_token_12345` | `null` | `400 sensitive_summary_data` | PASS |
| Basic Auth Header | `Authorization: Basic dXNlcjpwYXNzd29yZA==` | `null` | `400 sensitive_summary_data` | PASS |
| GitHub Classic PAT | `pushed with ghp_1234567890abcdefghijklmnop` | `null` | `400 sensitive_summary_data` | PASS |
| **GitHub Fine-Grained PAT (D1 已修复)** | `pushed with github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz123456` | `null` | `400 sensitive_summary_data` | PASS |
| OpenAI / `sk-` Token | `key sk-proj1234567890abcdefghijklmnop` | `null` | `400 sensitive_summary_data` | PASS |
| AWS Access Key | `key AKIAIOSFODNN7EXAMPLE leaked` | `null` | `400 sensitive_summary_data` | PASS |
| Slack Token | `hook xoxb-12345678901-abcdef123456` | `null` | `400 sensitive_summary_data` | PASS |
| `stdout:` 前缀 | `stdout: secret process output` | `null` | `400 sensitive_summary_data` | PASS |
| `stderr:` 前缀 | `stderr: stack trace with secret` | `null` | `400 sensitive_summary_data` | PASS |
| `logs:` 前缀 | `logs: full agent transcript` | `null` | `400 sensitive_summary_data` | PASS |
| `env:` 前缀 | `env: DATABASE_URL=postgres://secret` | `null` | `400 sensitive_summary_data` | PASS |
| macOS 路径 | `read /Users/alice/secret/.env` | `null` | `400 sensitive_summary_data` | PASS |
| Linux 路径 | `copied from /home/bob/.ssh/id_ed25519` | `null` | `400 sensitive_summary_data` | PASS |
| Windows 路径 | `opened C:\Users\alice\secrets.txt` | `null` | `400 sensitive_summary_data` | PASS |
| `file://` URI | `open file:///Users/alice/.ssh/config` | `null` | `400 sensitive_summary_data` | PASS |
| Windows UNC 路径 | `read \\corp-fs\secrets\keys.txt` | `null` | `400 sensitive_summary_data` | PASS |
| **NUL 控制字符 (D2 已修复)** | `hello\u0000world` | `null` | `400 sensitive_summary_data` | PASS |
| 非 `detail` 持久字段 | `batch`/`feature`/`fromValue`/`toValue` 注入 `/Users/alice/secret`、`github_pat_...`、`bad\u0000val` | `null` | `400 sensitive_summary_data` | PASS |
| `diffHarnessLiveEvents` 降级 | `headSubject` 含 `github_pat_...`、`gateDetail` 含 `\u0000` | 仅字段置 `null`，事件仍正常构造上报 | — | PASS |

---

## 3. Fix Round 1 闭环核验（`82d7924`）

1. **D1 修复验证**：`src/shared/harness-live.ts:27` 与 `src/server/harness-mode-intent-api.ts:37` 均已精确加入 `github_pat_[A-Za-z0-9_]{20,}`。
2. **D2 修复验证**：`src/server/harness-mode-intent-api.ts:197` 已加入 `value.includes("\u0000")`，与客户端 `containsSensitiveLiveText` 对齐并拒绝所有 NUL 字节。
3. **Evaluator 独立性验证**：`git show --stat 82d7924` 确认 Generator 未修改 `tests/evaluator/bl-live-session.test.ts` 或任何报告文件；Evaluator 在 R1 仅追加扩展对抗探针（`50/50 PASS`）。
