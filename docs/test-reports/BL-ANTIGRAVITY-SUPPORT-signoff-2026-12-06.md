# BL-ANTIGRAVITY-SUPPORT Signoff 2026-12-06

> 状态：**已验收通过（done）**（`progress.json` status=`done`，`fix_rounds=0`，本地提交待用户授权 `git push origin main` 部署）
> 触发：用户规划新批次，将 Google Antigravity（CLI `agy` / App 2.0 / IDE）Token 用量增量采集、控制台来源展示、推理档位模型归一化，以及基于 `agy usage --json` 的订阅配额采集与首页多 Provider 展示完整接入 Tokenizer。

---

## 变更背景

Tokenizer 此前支持 `claude-code`、`codex`、`opencode`、`aider`、`kimicode` 五类工具的用量采集以及 `codex-chatgpt` 订阅配额展示。Google Antigravity 在本地 `~/.gemini/{antigravity-cli,antigravity,antigravity-ide}/brain/<conversationId>/.system_generated/logs/transcript.jsonl` 持久化步骤级用量，并通过 `agy usage --json` 提供 `Gemini Models` 与 `Claude and GPT models` 的 5 小时/周配额窗口。本批次在不修改数据库 schema、不抬升 `AGENT_FEATURE_VERSION`（维持 `9`）、不虚构未公开模型单价的前提下完成端到端本地接入。

---

## 变更功能清单

### F001：Google Antigravity 用量解析器 + 增量 UTF-8 byte cursor + 工作区映射 + 诊断

**Executor：** generator（commit `2f120a4`）

**文件：**
- `src/parsers/antigravity.ts`（新增）
- `src/shared/usage.ts`（修改，`UsageSource` 新增 `"antigravity"`）
- `tests/parsers/antigravity.test.ts`（新增）

**改动：**
- 扫描 `antigravity-cli`（`cli`）、`antigravity`（`app`）、`antigravity-ide`（`ide`）三端 `transcript.jsonl`，统一归入 `source: "antigravity"`，`rawJson.surface` 保留端来源，内存 `Set` 按 `antigravity:${conversationId}:${stepKey}:${rowType}` 跨端去重。
- 换算 `inputTokens = input_tokens + cache_read_tokens + cache_write_tokens`、`totalTokens = inputTokens + outputTokens`；跳过 0 token 及非 `PLANNER_RESPONSE`/`CHECKPOINT` 行；`CHECKPOINT` 继承同文件前缀（含增量边界之前）最近 `PLANNER_RESPONSE.model`。
- `compactRawJson` 严格剔除 `content`、`thinking`、`tool_calls`、`error`；`conversation_summaries.db` 只读打开解析 `file://` `workspace_uris`，缺失/空库/缺表/损坏优雅降级为 `null`；使用 UTF-8 byte cursor 增量读取并提供 `diagnoseAntigravity`。

**验收标准：** PASS — 代码审计 + 4 条原单测 + 5 条独立 Evaluator 边界探针全部通过。

---

### F002：CLI 采集与诊断接线、控制台来源展示与推理档位模型归一化

**Executor：** generator（commit `d1ff211`）

**文件：**
- `src/cli/collect.ts`、`src/cli/config.ts`、`src/cli/index.ts`（修改）
- `app/daily-source-chart.tsx`、`app/_components/source-card-grid.tsx`、`app/_components/source-pill.tsx`（修改）
- `src/shared/model-pricing.ts`（修改）
- `tests/cli/config-antigravity.test.ts`（新增）、`tests/shared/model-pricing.test.ts`（修改）

**改动：**
- `TokenizerConfig.sources.antigravity` 默认 `true` 并自动回填旧配置；`collectEvents` 接入 `parseAntigravityUsage`；`tokenizer diagnose antigravity` 接线完成。
- 控制台来源图表、来源卡片与来源徽标配置 `#0EA5E9` / `sky` 配色。
- `normalizeModelKey` 在剥离 `-YYYYMMDD` 后剥离尾部 `-(xhigh|high|medium|low)$`，不破坏 `kimi-code/kimi-for-coding-highspeed` 等既有模型键，且未向 `MODEL_PRICES` 虚构价格。

**验收标准：** PASS — 代码审计 + 配置/定价回归 + Evaluator 边界探针全绿。

---

### F003：Antigravity 订阅配额 Provider（`agy usage --json`）与注册表集成

**Executor：** generator（commit `377dc52`）

**文件：**
- `src/quota/antigravity.ts`（新增）
- `src/quota/registry.ts`（修改）
- `tests/quota/antigravity.test.ts`（新增）

**改动：**
- 无 shell 注入调用 `execFile(bin, ["usage", "--json"], { timeout: 15_000 })`，二进制按 `AGY_BIN -> PATH -> ~/.local/bin -> ~/.gemini/bin` 解析。
- 转换 `remaining_fraction -> utilization`（`[0,1]` 截断、6 位精度），`1970-01-01T00:00:00Z` 哨兵置空 `resetsAt: undefined`，精确映射 `limit_window_seconds`（未知周期不猜测），使用非敏感 `installation_id`（回退 `"default"`），注册入 `DEFAULT_PROVIDERS` 并隔离错误。

**验收标准：** PASS — 代码审计 + 7 条原单测 + registry 测试 + Evaluator 边界探针全绿。

---

### F004：首页 `SubscriptionCard` 多 Provider 展示（Codex + Antigravity）与双语 i18n

**Executor：** generator（commit `3886bd4`）

**文件：**
- `app/_components/subscription-card.tsx`（修改）
- `messages/en.json`、`messages/zh-CN.json`（修改）
- `tests/shared/subscription-card.test.ts`（修改）

**改动：**
- 单 Provider（仅 Codex 或仅 Antigravity）直接渲染单 `<Card>`，不输出 `lg:grid-cols-2`；Codex 与 Antigravity 共存时渲染 `lg:grid-cols-2` 双列。
- Antigravity 卡片按 `Gemini Models` -> `Claude and GPT models` -> 字母序分组，组内按窗口时长升序复用 `RateLimitRow` 与 15 分钟 freshness 保护；双语 JSON 键与占位符完全对称。

**验收标准：** PASS — 代码审计 + 39 条已有单测 + 3 条 Evaluator 边界探针全绿。

---

### F005：Agent 发布台账 `v1.5.0` 更新与全量 L1 自检

**Executor：** generator（commit `a8a7765`）

**文件：**
- `src/shared/agent-releases.json`（修改）

**改动：**
- 追加 `1.5.0`（`released_on: "2026-12-06"`, `agent_feature_version: 9`，中英 highlights 对称）；未修改 `AGENT_FEATURE_VERSION = 9` / `MIN_AGENT_FEATURE_VERSION = 9`。

**验收标准：** PASS — Evaluator 独立复跑全量 L1 全绿（见下节）。

---

### F006：独立验收、本机真实 Antigravity 数据实测与签收

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-antigravity-support.test.ts`（新增，12 条独立边界探针）
- `docs/test-reports/BL-ANTIGRAVITY-SUPPORT-verdict.json`（新增）
- `docs/test-reports/BL-ANTIGRAVITY-SUPPORT-signoff-2026-12-06.md`（新增）

**验收标准：** PASS — L1 全绿 + 本机只读真实数据实测通过 + verdict/signoff 落盘，零产品代码修改（`git -c core.filemode=false diff --name-only HEAD` 为空）。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `prisma/schema.prisma` | `UsageEvent.source` 与 `QuotaSnapshot.provider`/`windowKey` 均为 `String`，无需 migration（`git diff b722392..825e8d2 -- prisma/schema.prisma` 为空） |
| `src/shared/agent-feature-version.ts` | 保持 `AGENT_FEATURE_VERSION = 9` 与 `MIN_AGENT_FEATURE_VERSION = 9` 不变 |
| `MODEL_PRICES` | 不为未公开定价的 Antigravity 模型虚构 USD 单价（保留 `null` = 未定价语义） |
| `.agents-registry.json` / `.claude/dispatch/` | 非本批次范围（不将 `agy` 纳入 Dispatch 编排） |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| 支持的用量来源 | 5（claude-code / codex / opencode / aider / kimicode） | 6（新增 `antigravity`，覆盖 CLI / App / IDE 三端） |
| 订阅配额 Provider | 1（`codex-chatgpt`） | 2（新增 `antigravity`，共 4 个 5h/weekly 配额窗口） |
| Agent 发布台账最新版本 | `1.4.0` | `1.5.0`（capability level 维持 `9`） |

---

## 类型检查 / CI

```text
Node: v25.7.0
npm run lint    -> PASS (✔ No ESLint warnings or errors)
npm run verify  -> PASS (prisma generate + tsc --noEmit exit 0)
npm test        -> PASS (Test Files 112 passed | 7 skipped (119); Tests 1504 passed | 20 skipped (1524))
                   含 tests/evaluator/bl-antigravity-support.test.ts (12/12 passed)
                   注：7 skipped 文件（20 skipped tests）为既有需真实 PostgreSQL / 外部服务的 probe 与 contract 用例
npm run build   -> PASS (env -u AUTH_SECRET DATABASE_URL=postgresql://placeholder:placeholder@localhost:5432/placeholder next build 15.5.18 exit 0)
```

---

## L2 实测记录（本机只读实测；云端部署待授权）

> 依据 `CLAUDE.md` 硬约束，push `main` 即部署生产；本批次尚未获用户指令推送 `main`，故云端部署与生产环境 L2 同步**暂未执行（待用户授权推送）**。以下为本机真实 Antigravity 数据与 CLI 的**严格只读**实测证据（不写生产库、不修改 `~/.tokenizer/` 与 `~/.gemini/`、不输出对话正文或凭据）：

| 项 | 证据 |
|---|---|
| `npx tsx src/cli/index.ts diagnose antigravity` | exit 0；输出 3 个 surface 根目录摘要：`antigravity-cli (cli, summaryDb=yes, transcripts=24)`、`antigravity (app, summaryDb=yes, transcripts=2)`、`antigravity-ide (ide, summaryDb=yes, transcripts=0)`，以及各会话工作区与 usage rows 计数 |
| `parseAntigravityUsage` 本机真实目录 dry-run | 仅内存解析 `~/.gemini/antigravity*`：`eventCount = 2880`，`surfaces = ["app", "cli"]`，`distinctModels` 7 个（`claude-opus-5-5-medium`, `gemini-4-carbon-high`, `gemini-4-hydrogen-high`, `gemini-4-hydrogen-tiered-high`, `gemini-4-neon-high`, `gemini-4-neon-medium`, `gemini-4-neon-xhigh`），`distinctWorkspaceCount = 4`，`warningCount = 0`；全部事件满足 `source === "antigravity"`、`inputTokens >= cachedInputTokens`、`totalTokens === inputTokens + outputTokens`，且 `rawJson` 零 `content`/`thinking`/`tool_calls`/`error` 键 |
| `antigravityProvider` 本机真实 `agy usage --json` dry-run | `isConfigured === true`、`error === undefined`、`snapshotCount = 4`、`hasAccountKey = true`：`gemini-weekly`（`Gemini Models`, `utilization=0.069609`, `limit_window_seconds=604800`, `hasResetsAt=true`）、`gemini-5h`（`Gemini Models`, `utilization=0.031039`, `limit_window_seconds=18000`, `hasResetsAt=true`）、`3p-weekly`（`Claude and GPT models`, `utilization=0`, `limit_window_seconds=604800`, `hasResetsAt=true`）、`3p-5h`（`Claude and GPT models`, `utilization=0`, `limit_window_seconds=18000`, `hasResetsAt=false` — 哨兵 `1970-01-01T00:00:00Z` 已正确置空） |
| 生产云端部署 & 线上首页 L2 | **待用户授权 `git push origin main` 后执行**（未触发生产写入或线上部署） |

---

## Ops 副作用记录

本批次无数据库 ops。

---

## Harness 说明

本批改动经 Harness 状态机完整流程（`planning -> building -> verifying -> done`）在本地快车道完成交付，`fix_rounds=0`。
`progress.json` 已设为 `status: "done"`，signoff 路径已填入 `docs.signoff`。所有代码提交均保留在本地 `main` 分支，等待用户明确授权后再行推送与生产部署。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | 生产环境部署与云端 L2 端到端同步尚未执行（`BL-ANTIGRAVITY-SUPPORT` 全部改动目前仅在本地 `main` 提交，按 `CLAUDE.md` 待用户明确授权后 `git push origin main` 部署，并在生产环境重装/重启本机 agent 后抽验 `/` 首页 `antigravity` 来源与配额卡） | low | 待用户授权执行 `git push origin main` 并触发 VPS 部署后验证 |
| S2 | Windows CI `install-agent-lifecycle` 既有失败导致 GitHub Actions workflow 总结论为 failure（Linux Verify/Deploy 不受影响） | low | 既有遗留问题，已追踪在 `BL-AGENT-SUPPLY-CHAIN` |

---

## Framework Learnings

本批次无 framework learnings。
