# BL-GROK-SUPPORT Spec

- **Batch:** `BL-GROK-SUPPORT`
- **Type:** New Feature & Fix batch (`F001–F007` generator, `F008` evaluator)
- **Date:** 2026-12-07
- **Trigger:** 用户规划新批次，要求增加对 xAI Grok 模型相关编程工具的完整支持（包含 xAI 官方 Grok Build CLI、已被 xAI 收购并内置 Grok 模型的 Cursor CLI/IDE、xAI/Grok 生态计费与 OpenRouter 映射、Grok Build + Cursor 订阅剩余配额显示），并顺带修复 `public/install.sh` 无运行中 Agent 时提前退出 Bug，迭代 Agent 发布台账至 `v1.6.0`。

## 背景与目标

当前 Tokenizer 已支持 `claude-code`、`codex`、`opencode`、`aider`、`kimicode`、`antigravity` 六类来源与 `codex-chatgpt`、`antigravity` 两类订阅配额。随着 xAI 推出 Grok Build CLI（`~/.grok/sessions/**/updates.jsonl`），且 Cursor 已被 xAI 收购并默认集成 Grok 4.7/4.6/4.5 模型、在客户端支持标准 `stop` hook 传出完整 token 统计及 ConnectRPC `GetCurrentPeriodUsage` 周期配额，同时当前 `src/shared/model-pricing.ts` 与 `src/server/pricing/mapping.ts` 尚未收录 `xai` / `grok-*` 体系。

本批次目标：
1. **xAI Grok Build CLI (`source: "grok-build"`)**：增量 UTF-8 游标解析 `~/.grok/sessions/**/updates.jsonl`（覆盖主会话与子代理，忽略 `logs/unified.jsonl`），精确处理 `inputTokens` 已含缓存与 `costUsdTicks / 1e10`，结合 `summary.json` 与 URL 解码目录完成项目归属与 `diagnose grok-build`。
2. **Cursor (`source: "cursor"`)**：通过官方生命周期 `stop` hook（`tokenizer cursor-hook` + opt-in `tokenizer install-cursor-hook` / `uninstall-cursor-hook`）剥离对话正文后安全落盘至 `~/.tokenizer/cursor-usage.jsonl`，并以增量 UTF-8 游标解析归入本地项目。
3. **CLI 与控制台展示接线**：扩展 `UsageSource`、可选配置项（自动回填 `true`）、`collectEvents`、`diagnose`，并在图表/来源卡/来源徽标为 `grok-build`（`#F97316`）与 `cursor`（`#6366F1`）配色。
4. **xAI / Grok 与 Cursor 模型归一化及计费**：支持 `[...]` 参数、限定 `grok` 的 `x-ai/` / `xai/` / `cursor-` 前缀、`-(xhigh|high|medium|low|max)(?:-fast)?` 及版本化 `grok-<ver>-build` 归一化，收录 `<200K` 标准档定价种子，接入 `vendorFamily: "xai"` 与 `OPENROUTER_SLUG["xai"] = "x-ai"`。
5. **Grok Build & Cursor 订阅剩余配额采集与首页多卡展示**：只读读取 `~/.grok/auth.json`（OAuth）调 `cli-chat-proxy.grok.com/v1/billing?format=credits`，只读读取文件/只读 `state.vscdb`（绝不弹系统 Keychain 框）调 `GetCurrentPeriodUsage`，合入 `DEFAULT_PROVIDERS` 并泛化首页 `SubscriptionCard` 为多 Provider 卡片与对称双语文案。
6. **修复 `public/install.sh` 提前退出 Bug**：第 101 行 `[ -n "$pids" ] || return` 与第 113 行 `[ -z "$pids" ] && return` 改为 `return 0`，并补回归单测。
7. **发布台账 `v1.6.0` 与独立隔离 Evaluator 验收**：不升 `AGENT_FEATURE_VERSION`（维持 `9`），不自动推送生产 `main`。

## 非目标

- 不修改 Prisma 数据库 schema（`UsageEvent.source`、`QuotaSnapshot.provider`/`windowKey` 均为字符串）。
- 不抬升 `AGENT_FEATURE_VERSION` / `MIN_AGENT_FEATURE_VERSION`（仍为 `9`）。
- 不读取浏览器 Cookie，不调用系统 Keychain（如 macOS `security` CLI），不写入或刷新任何厂商凭据。
- 安装脚本 `public/install.sh` 绝不静默修改用户的 `~/.cursor/hooks.json`（仅提供显式 `install-cursor-hook` 命令）。
- 不构建未验证的 `antigravity`/Cursor/Grok 历史对话估算回填，不修改 `framework/` 目录，未经用户授权绝不执行 `git push origin main`。

## 关键设计决策

### D1. Grok Build CLI 解析器 (`F001`)
- 根目录支持 `$GROK_HOME`（非空优先）或默认 `join(homeDir, ".grok")`，递归遍历 `sessions/` 下的 `updates.jsonl`（涵盖子代理 `subagents/`），显式忽略 `logs/unified.jsonl`。
- 兼顾 ACP 封装（`row.params?.update`）与扁平 `turn_completed` 形状；同一事件含 `usage.modelUsage` 时按 model 拆分为多条 `UsageEventInput`，否则回退顶层 `usage` + `summary.json` 的 `current_model_id` / `model`。
- 已核实 `inputTokens` 已包含 `cachedReadTokens + cacheCreationTokens`（使用 `Math.max(rawInput, cached + cacheWrite)` 防御性保底，绝不重复相加），`outputTokens` 已包含 `reasoningTokens`；`costUsd = costUsdTicks / 1e10`。
- 工作区优先读取 `summary.json`（`info.cwd` / `cwd` / `git_root_dir`）与 `head_branch`，回退 `decodeURIComponent(<encoded-cwd>)` + `findWorkspaceFromPath`；`rawJson` 仅存脱敏数值摘要；UTF-8 字节游标遇到未闭合残行不越过最后有效行。

### D2. Cursor Hook 采集器与增量解析器 (`F002`)
- `recordCursorHookPayload` 从 stdin JSON 读取 `stop` / `afterAgentResponse` 事件，**严格丢弃 `text`/`prompt`/`message`/`transcript_path` 与未知键**，仅原子追加脱敏数值行至 `$TOKENIZER_CURSOR_USAGE_PATH` 或 `~/.tokenizer/cursor-usage.jsonl`；0 token 或非法输入静默退出不阻塞 Cursor。
- `installCursorHook` / `uninstallCursorHook` 读写 `~/.cursor/hooks.json` 时保留 `version: 1` 及用户所有其他 hook，损坏 JSON 明确报错不覆盖。
- `parseCursorUsage` 使用 UTF-8 字节游标增量解析，按 `cursor:${conversationId}:${generationId}` 去重，从 `workspace_roots` 匹配 `projectRoots`。`input_tokens` 已含 `cache_read_tokens + cache_write_tokens`。

### D3. CLI、配置与控制台双来源样式 (`F003`)
- `UsageSource` 增加 `"grok-build" | "cursor"`；`TokenizerConfig["sources"]` 新增可选 `grokBuild?: boolean`、`cursor?: boolean`，`defaultConfig()` 设为 `true` 并由 `readConfig()` 自动回填，兼容旧 mock。
- `collectEvents`、`diagnose` 接入双源，新增 `cursor-hook`、`install-cursor-hook`、`uninstall-cursor-hook` 子命令；三处仪表盘视觉组件（`DailySourceChart`、`SourceCardGrid`、`SourcePill`）接入 `grok-build`（`#F97316` / orange）与 `cursor`（`#6366F1` / indigo）。

### D4. 模型归一化、定价种子与 OpenRouter 映射 (`F004`)
- `normalizeModelKey` 按序执行：`toLowerCase().trim()` -> 剥离 `[...]` 参数后缀 -> 剥离仅限 `grok` 前的 `^(?:x-ai/|xai/|cursor-)` -> 剥离 `-\d{8}$` -> 剥离 `-(xhigh|high|medium|low|max)(?:-fast)?$` -> 仅将 `^(grok-\d+(?:\.\d+)*)-build$` 归一为 `$1`。严格保护 `grok-4-fast`、`grok-build-0.1`、`grok-code-fast-1`、`kimi-code/k3`、`kimi-code/kimi-for-coding-highspeed`。
- `MODEL_PRICES` 新增 6 条已核验 `<200K` 档位 xAI 种子：`grok-4.7`、`grok-4.6`、`grok-4.5`、`grok-4`、`grok-build-0.1`、`grok-code-fast-1`。
- `vendorFamily` 识别 `^grok -> "xai"`，`OPENROUTER_SLUG` 映射 `xai: "x-ai"`。

### D5. Grok Build & Cursor 订阅配额采集与 `SubscriptionCard` (`F005`)
- `grokBuildProvider` (`id: "grok-build"`) 只读 `$GROK_HOME/auth.json` 中的 OAuth `.key`（忽略纯 `api_key`），调用 `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits`（`Authorization: Bearer` + `X-XAI-Token-Auth: xai-grok-cli`），映射 `plan`、`credits_pool`（含 `products` 摘要与 `billingPeriodEnd`）、可选 `on_demand`。
- `cursorProvider` (`id: "cursor"`) 按文件凭据优先、只读 `state.vscdb` `ItemTable` 兜底（绝不调用系统 Keychain），调用 `POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage`（`Connect-Protocol-Version: 1`），映射 `plan`、`plan_included`、`plan_auto`、`plan_api`、可选 `on_demand`。
- 两 Provider 均严禁把 bearer token 写入 `accountKey` / `rawJson` / 错误消息；并入 `DEFAULT_PROVIDERS`；`SubscriptionCard` 保持 0 卡空态、1 卡单栏无 `lg:grid-cols-2`、>=2 卡 2 列网格，并补全对称中英 i18n。

### D6. `public/install.sh` 提前退出修复 (`F006`)
- 第 101 行 `[ -n "$pids" ] || return 0` 与第 113 行 `[ -z "$pids" ] && return 0`，确保 `set -euo pipefail` 下 `stop_existing_service` 后无残留进程时不再提前退出，并增补生命周期回归测试。

### D7. 发版台账与验收车道 (`F007–F008`)
- `src/shared/agent-releases.json` 追加 `"1.6.0"`（`agent_feature_version: 9`）。
- 完成 `F001–F007` 串行提交后进入 `verifying`，由全新上下文隔离 Evaluator 执行 `F008` 并落盘 `verdict.json` 与 signoff 报告；全部保留本地等待用户授权后再推 `main`。

## Features 与 Acceptance

- **F001**：Grok Build 解析器、UTF-8 游标、子代理与 `unified.jsonl` 过滤、工作区归属、脱敏 `rawJson` 与单测全绿。
- **F002**：Cursor `cursor-hook` 正文剥离与 `hooks.json` 安全合并/卸载、`parseCursorUsage` 增量去重与工作区匹配、`diagnoseCursor` 与单测全绿。
- **F003**：`UsageSource`、可选配置项自动回填、`collectEvents`、`diagnose`、CLI hook 命令、仪表盘双来源视觉接线与测试通过。
- **F004**：xAI/Grok + Cursor 变体 `normalizeModelKey`（含非回归保护）、6 条 xAI `<200K` 定价种子、`vendorFamily("grok-*") === "xai"`、`toOpenRouterId` 与单测全绿。
- **F005**：Grok Build 与 Cursor 只读配额 Provider、防凭据泄露、`DEFAULT_PROVIDERS` 注册、`SubscriptionCard` 多卡展示、15 分钟 freshness 门禁、中英 i18n 对称与测试全绿。
- **F006**：`public/install.sh` 第 101/113 行 `return 0` 修复与 `set -euo pipefail` 空 PID 回归测试全绿。
- **F007**：`agent-releases.json` 升 `1.6.0`（fv=9）及全量 `lint` / `verify` / `test` / 无 `AUTH_SECRET` `build` 全绿。
- **F008**：隔离 Evaluator 编写 `tests/evaluator/bl-grok-support.test.ts` 独立探针、只读验证 `diagnose`、重跑全量 L1 并产出 `verdict.json` 与 signoff 报告，零修改产品代码，本地留存不 push。
