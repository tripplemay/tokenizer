# BL-GROK-SUPPORT Signoff 2026-12-07

> 状态：**Evaluator 独立验收全 PASS**（`fix_rounds=0`，产物留存本地等待 Coordinator 审计与用户明确授权后再 `git push origin main` 部署生产）
> 触发：用户规划新批次，新增对 xAI Grok Build CLI（`grok-build`）与已被 xAI 收购并内置 Grok 模型的 Cursor CLI/IDE（`cursor`）的完整支持（增量用量采集、CLI 与控制台来源展示、xAI 模型归一化与定价映射、Grok/Cursor 订阅剩余配额采集与首页多 Provider 配额卡展示），并顺带修复 `public/install.sh` 无运行中 Agent 时提前退出 Bug 及迭代 Agent 发布台账至 `v1.6.0`。

---

## 变更背景

Tokenizer 此前支持 `claude-code`、`codex`、`opencode`、`aider`、`kimicode`、`antigravity` 六类用量来源及 `codex-chatgpt`、`antigravity` 两类订阅配额。本批次在不修改 `prisma/schema.prisma`、不抬升 `AGENT_FEATURE_VERSION`（维持 `9`）、不修改 `framework/`、不弹窗访问系统 Keychain、且不在 `public/install.sh` 中静默改写 `~/.cursor/hooks.json` 的约束下，完成 xAI Grok Build CLI、Cursor hook/配额、xAI/Grok 定价体系以及安装脚本生命周期修复的本地交付与独立验收。

---

## 变更功能清单

### F001：xAI Grok Build CLI 增量解析器 + 工作区归属 + `diagnoseGrokBuild`

**Executor：** generator（commit `6b75d32`）

**文件：**
- `src/parsers/grok-build.ts`（新增，375 行）
- `src/shared/usage.ts`（修改）
- `tests/parsers/grok-build.test.ts`（新增）

**改动：**
- 支持 `$GROK_HOME`（非空优先）或 `~/.grok`，递归扫描 `sessions/**/updates.jsonl`（含嵌套 `subagents/`，忽略符号链接与 `logs/unified.jsonl`）。
- 兼容 ACP 封装（`params.update.sessionUpdate === "turn_completed"`）与扁平 `turn_completed`，支持按 `usage.modelUsage` 拆分多模型事件或回退 `summary.json.current_model_id` / `model`。
- `inputTokens = Math.max(rawInput, cachedReadTokens + cacheCreationTokens)` 防御性保底不重复叠加缓存，`outputTokens` 包含 `reasoningTokens`，`costUsd = Number((ticks / 1e10).toFixed(10))`。
- 结合 `summary.json`（向上查找至多 6 层）与 `decodeURIComponent` 路径归属工作区，`rawJson` 仅保留紧凑脱敏摘要，UTF-8 字节游标支持未闭合残行与恢复，提供 `diagnoseGrokBuild`。

**验收标准：** PASS — 代码走查 + `tests/parsers/grok-build.test.ts`（4/4）+ `tests/evaluator/bl-grok-support.test.ts` F001 独立探针（2/2）全绿。

---

### F002：Cursor 官方 `stop` hook 采集器与增量解析器（`cursor-usage.jsonl`）

**Executor：** generator（commit `67d0e00`）

**文件：**
- `src/cli/cursor-hook.ts`（新增，221 行）
- `src/parsers/cursor.ts`（新增，231 行）
- `tests/parsers/cursor.test.ts`（新增）

**改动：**
- `recordCursorHookPayload` 从 stdin JSON 读取 `stop` / `afterAgentResponse` 事件，严格白名单剥离 `text`、`prompt`、`message`、`transcript_path` 与未知键，仅追加脱敏数值行至 `$TOKENIZER_CURSOR_USAGE_PATH` 或 `~/.tokenizer/cursor-usage.jsonl`，空输入/非法 JSON/0 token 静默跳过。
- `installCursorHook` / `uninstallCursorHook` 安全合并/清理 `~/.cursor/hooks.json`，保留既有 `version` 与其他 hook，损坏或非对象 JSON 拒绝覆盖。
- `parseCursorUsage` 使用 UTF-8 字节游标增量读取，按 `cursor:${conversationId}:${generationId}` 去重并匹配多 `workspace_roots`，提供只读 `diagnoseCursor`。

**验收标准：** PASS — 代码走查 + `tests/parsers/cursor.test.ts`（6/6）+ `tests/evaluator/bl-grok-support.test.ts` F002 独立探针（3/3）全绿。

---

### F003：CLI 采集诊断接线、Cursor Hook 子命令与仪表盘双来源样式

**Executor：** generator（commit `1b6d981`）

**文件：**
- `src/shared/usage.ts`、`src/cli/config.ts`、`src/cli/collect.ts`、`src/cli/index.ts`（修改）
- `app/daily-source-chart.tsx`、`app/_components/source-card-grid.tsx`、`app/_components/source-pill.tsx`（修改）
- `tests/cli/config-grok-cursor.test.ts`（新增）

**改动：**
- `UsageSource` 增加 `"grok-build"` 与 `"cursor"`；`TokenizerConfig.sources` 新增可选 `grokBuild?: boolean`、`cursor?: boolean`，`defaultConfig()` 默认 `true` 并由 `readConfig()` 自动回填旧配置。
- `collectEvents` 与 `tokenizer diagnose [grok-build|cursor]` 接入双源；新增 `cursor-hook`、`install-cursor-hook`、`uninstall-cursor-hook` 子命令。
- `DailySourceChart`、`SourceCardGrid` 与 `SourcePill` 接入 `grok-build`（`#F97316` / `orange`）和 `cursor`（`#6366F1` / `indigo`）。

**验收标准：** PASS — 代码走查 + `tests/cli/config-grok-cursor.test.ts`（3/3）+ `tests/evaluator/bl-grok-support.test.ts` F003 独立探针（2/2）全绿。

---

### F004：xAI / Grok 与 Cursor 变体模型归一化、定价种子与 OpenRouter 映射

**Executor：** generator（commit `ed22b72`）

**文件：**
- `src/shared/model-pricing.ts`（修改）
- `src/server/pricing/mapping.ts`（修改）
- `tests/shared/model-pricing.test.ts`、`tests/server/pricing-mapping.test.ts`（修改）

**改动：**
- `normalizeModelKey` 剥离 `[...]` 参数后缀、仅限 `grok` 的 `^(?:x-ai/|xai/|cursor-)` 前缀、`-\d{8}` 日期后缀、`-(xhigh|high|medium|low|max)(?:-fast)?` 及 `^(grok-\d+(?:\.\d+)*)-build`，同时保护 `grok-4-fast`（保持 unpriced `null`）、`grok-build-0.1`、`grok-code-fast-1`、`kimi-code/k3` 与 `kimi-code/kimi-for-coding-highspeed`。
- `MODEL_PRICES` 新增 6 条 xAI `<200K` 定价种子（`grok-4.7`、`grok-4.6`、`grok-4.5`、`grok-4`、`grok-build-0.1`、`grok-code-fast-1`）。
- `vendorFamily` 识别 `^grok -> "xai"`，`OPENROUTER_SLUG` 增加 `xai: "x-ai"`。

**验收标准：** PASS — 代码走查 + `tests/shared/model-pricing.test.ts`（18/18）+ `tests/server/pricing-mapping.test.ts`（7/7）+ `tests/evaluator/bl-grok-support.test.ts` F004 探针（1/1）全绿。

---

### F005：Grok Build 与 Cursor 只读订阅配额 Provider 及多卡 `SubscriptionCard` UI

**Executor：** generator（commits `750ebc7`, `15146f7`）

**文件：**
- `src/quota/grok-build.ts`（新增，338 行）
- `src/quota/cursor.ts`（新增，385 行）
- `src/quota/registry.ts`（修改）
- `app/_components/subscription-card.tsx`（修改，492 行）
- `messages/en.json`、`messages/zh-CN.json`（修改）
- `tests/quota/grok-build.test.ts`、`tests/quota/cursor.test.ts`（新增）、`tests/shared/subscription-card.test.ts`（修改）

**改动：**
- `grokBuildProvider` 只读 `$GROK_HOME/auth.json` OAuth 凭据（忽略 `api_key`），请求 `/v1/billing?format=credits` 并映射 `plan`、`credits_pool`（含 `products` 摘要）与可选 `on_demand`。
- `cursorProvider` 优先读文件凭据、次选只读 `state.vscdb` `ItemTable`（零 Keychain/CLI 调用），调用 `GetCurrentPeriodUsage` 并映射 `plan`、`plan_included`、`plan_auto`、`plan_api` 与可选 `on_demand`。
- 两 Provider 均严禁将 bearer token 写入 `accountKey`/`rawJson`/错误消息，非整小时周期（如 `23:59:59`）省略 `limit_window_seconds`，注册进 `DEFAULT_PROVIDERS` 并隔离失败。
- `SubscriptionCard` 支持 4 Provider，单卡不输出 `lg:grid-cols-2`，2–4 卡使用 `lg:grid-cols-2`，保持 15 分钟 freshness 门禁与双语键值/占位符完全对称。

**验收标准：** PASS — 代码走查 + `tests/quota/grok-build.test.ts`（6/6）+ `tests/quota/cursor.test.ts`（5/5）+ `tests/quota/registry.test.ts`（4/4）+ `tests/shared/subscription-card.test.ts`（42/42）+ `tests/evaluator/bl-grok-support.test.ts` F005 探针（3/3）全绿。

---

### F006：修复 `public/install.sh` 无运行中 Agent 时提前退出 Bug

**Executor：** generator（commit `64233fc`）

**文件：**
- `public/install.sh`（修改，101/113 行）
- `tests/cli/install-agent-lifecycle.test.ts`（修改）

**改动：**
- 将第 101 行 `[ -n "$pids" ] || return` 与第 113 行 `[ -z "$pids" ] && return` 修正为 `return 0`，避免 `stop_existing_service` 之后 `set -euo pipefail` 下空 PID 早退。

**验收标准：** PASS — 代码走查 + `tests/cli/install-agent-lifecycle.test.ts`（3/3）+ `tests/evaluator/bl-grok-support.test.ts` F006 探针（1/1）全绿。

---

### F007：Agent 发布台账 `v1.6.0` 更新与全量 L1 自检门禁

**Executor：** generator（commit `384c003`）

**文件：**
- `src/shared/agent-releases.json`（修改）

**改动：**
- 追加 `1.6.0`（`released_on: "2026-12-07"`，`agent_feature_version: 9`，中英 highlights 对称），`AGENT_FEATURE_VERSION` 与 `MIN_AGENT_FEATURE_VERSION` 维持 `9`。

**验收标准：** PASS — `tests/shared/agent-release-i18n.test.ts`（2/2）、`tests/shared/agent-release-version.test.ts`（6/6）、Invariants 探针与全量 L1 门禁全绿。

---

### F008：独立 Evaluator 隔离验收与本地签收

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-grok-support.test.ts`（新增，14 条独立边界探针）
- `docs/test-reports/BL-GROK-SUPPORT-verdict.json`（新增）
- `docs/test-reports/BL-GROK-SUPPORT-signoff-2026-12-07.md`（新增）

**验收标准：** PASS — 零修改产品代码，不变量全部成立，只读 CLI `diagnose` 核查通过，14 条独立探针与全量 L1 验证全绿，verdict/signoff 落盘并保留本地等待用户授权推送部署。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `prisma/schema.prisma` | `UsageEvent.source` 与 `QuotaSnapshot.provider`/`windowKey` 均为 `String`，无需 migration（`git -c core.filemode=false diff 36f73cba..8b24c265 -- prisma/schema.prisma` 为空） |
| `framework/` | 无改动（`git -c core.filemode=false diff 36f73cba..8b24c265 -- framework/` 为空） |
| `src/shared/agent-feature-version.ts` | `AGENT_FEATURE_VERSION = 9` 与 `MIN_AGENT_FEATURE_VERSION = 9` 保持不变 |
| `~/.cursor/hooks.json`（`public/install.sh`） | 安装脚本零静默修改 `~/.cursor/hooks.json`；仅提供显式 `tokenizer install-cursor-hook` |
| 系统 Keychain / 浏览器 Cookie | `src/quota/grok-build.ts` 与 `src/quota/cursor.ts` 零 `child_process` / `security` CLI 调用，零凭据写入 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| 支持的用量来源 | 6（claude-code / codex / opencode / aider / kimicode / antigravity） | 8（新增 `grok-build` 与 `cursor`） |
| 订阅配额 Provider | 2（`codex-chatgpt`、`antigravity`） | 4（新增 `grok-build`、`cursor`） |
| xAI 定价种子 | 0 | 6 条 `<200K` 标准档（`grok-4.7`、`grok-4.6`、`grok-4.5`、`grok-4`、`grok-build-0.1`、`grok-code-fast-1`） |
| Agent 发布台账最新版本 | `1.5.0` | `1.6.0`（capability level 维持 `9`） |

---

## 类型检查 / CI

```text
Node: v25.7.0
npm run lint    -> PASS (✔ No ESLint warnings or errors)
npm run verify  -> PASS (prisma generate + tsc --noEmit exit 0)
npm test        -> PASS (Test Files 118 passed | 7 skipped (125); Tests 1547 passed | 20 skipped (1567))
                   含 tests/evaluator/bl-grok-support.test.ts (14/14 passed)
                   注：7 skipped 文件（20 skipped tests）为既有需真实 PostgreSQL / 外部服务的 probe 与 contract 用例
npm run build   -> PASS (env -u AUTH_SECRET DATABASE_URL="postgresql://tokenizer:tokenizer@localhost:5432/tokenizer" npm run build, Next.js 15.5.18 exit 0)
```

---

## L2 实测记录（本机只读实测；远端 push/部署待用户授权）

> 依据 `CLAUDE.md` 硬约束，push `main` 即部署生产；本批次尚未获用户授权推送 `main`，故**远端推送与生产环境部署/线上 L2 抽验暂未执行（待用户明确授权后进行）**。以下为本机真实环境的**严格只读** CLI 诊断实测证据（未修改 `~/.cursor/`、`~/.grok/`、`~/.tokenizer/`）：

| 项 | 证据 |
|---|---|
| `npx tsx src/cli/index.ts diagnose grok-build` | exit 0；输出 `No Grok Build data directories found.`，零凭据/密钥泄露 |
| `npx tsx src/cli/index.ts diagnose cursor` | exit 0；输出 `Cursor CLI/IDE home: /Users/yixingzhou/.cursor`、`stop hook: not installed (Run: tokenizer install-cursor-hook)`、`usage log: missing (/Users/yixingzhou/.tokenizer/cursor-usage.jsonl)`、`quota file auth: not found (optional for quota; run: AGENT_CLI_CREDENTIAL_STORE=file cursor-agent login)`，确认本机 `~/.cursor/hooks.json` 未被静默改动，零凭据/密钥泄露 |
| 远端 `git push origin main` 与生产部署 | **待用户明确授权后执行**（当前仅保留本地提交与验收产物） |

---

## Ops 副作用记录

本批次无数据库 ops。

---

## Harness 说明

本批改动经 Harness 隔离 Evaluator 验收流程在本地完成核验（`fix_rounds=0`）。按本轮只读状态机约束，Evaluator 未修改 `src/`、`app/`、`public/`、`messages/`、`prisma/`、`framework/`、`features.json` 或 `progress.json`，也未执行任何 `git commit` / `git push`；由 Coordinator 审计 `BL-GROK-SUPPORT-verdict.json` 与本 signoff 报告后推进状态落盘，并在用户明确授权后再执行 `git push origin main`。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | 远端推送与生产环境部署/线上 L2 验证尚未执行（所有改动目前仅保留在本地，待用户明确授权后再执行 `git push origin main` 部署，并在本机按需运行 `tokenizer install-cursor-hook` 后抽验控制台首页 `grok-build` / `cursor` 来源与配额卡） | low | 待用户授权执行 `git push origin main` 并触发部署后验证 |
| S2 | Windows CI `install-agent-lifecycle` 既有失败导致 GitHub Actions workflow 总结论为 failure（Linux Verify/Deploy 不受影响） | low | 既有遗留问题，已追踪在 `BL-AGENT-SUPPLY-CHAIN` |
| S3 | `parseCursorUsage` 为避免每次全量 `JSON.parse` 已消费前缀而在第 91 行按 `endOffset <= emitAfter` 快速跳过旧行，若同一 `(conversation_id, generation_id)` 跨越两次独立的 `collect` 周期追加（例如 `stop` 与 `afterAgentResponse` 分批写入），跨批次去重依赖服务端 `UsageEvent` 的 `@@unique([deviceId, source, sourceEventId])` 幂等约束 | low | 当前有数据库唯一索引兜底；后续如需减少冗余上行，可按需改为轻量级前缀 ID 扫描 |

---

## Framework Learnings

本批次无 framework learnings。
