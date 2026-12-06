# BL-ANTIGRAVITY-SUPPORT Spec

- **Batch:** `BL-ANTIGRAVITY-SUPPORT`
- **Type:** New Feature batch (`F001–F005` generator, `F006` evaluator)
- **Date:** 2026-12-06
- **Trigger:** 用户规划新批次，要求将 Google Antigravity（CLI `agy` / App 2.0 / IDE）完整接入 Tokenizer，包括 Token 用量增量采集、控制台展示、推理档位模型归一化，以及基于 `agy usage --json` 的订阅配额采集与首页多 Provider 展示。

## 背景与目标

当前 Tokenizer 已支持 `claude-code`、`codex`、`opencode`、`aider`、`kimicode` 五类编码工具的用量采集，以及 `codex-chatgpt` 订阅配额展示。Google Antigravity 在本地 `~/.gemini/{antigravity-cli,antigravity,antigravity-ide}/brain/<conversationId>/.system_generated/logs/transcript.jsonl` 持久化了完整的步骤级用量日志，并通过 `agy usage --json` 原生提供 `Gemini Models` 与 `Claude and GPT models` 的 5 小时/周配额窗口。

本批次目标：
1. 三端（CLI / App 2.0 / IDE）用量统一归入 `source: "antigravity"`，保持增量 UTF-8 byte cursor 与基于 `conversation_summaries.db` 的项目归属。
2. 精确换算 `input_tokens` 与 `cache_read_tokens` 口径，继承 `PLANNER_RESPONSE` 模型给自动压缩 `CHECKPOINT` 行，且不在 `rawJson` 中存储对话正文/思考内容。
3. 接入 CLI `collect` / `diagnose`、控制台图表/来源卡/来源徽标，并在 `normalizeModelKey` 中剥离推理档位后缀 `-(xhigh|high|medium|low)` 以聚合同一模型的定价查找。
4. 基于 `agy usage --json` 新增 `antigravity` 订阅配额 Provider，并将首页 `SubscriptionCard` 泛化为支持 Codex + Antigravity 多 Provider（单 Provider 兼容既有布局）。
5. 迭代 Agent 发布台账至 `v1.5.0`（保持 `AGENT_FEATURE_VERSION = 9` 不变），经全量 L1 与隔离 Evaluator 本机只读实测签收后暂存本地提交，等待用户授权推送与部署。

## 非目标

- 不包含 Harness 编排 / Dispatch 集成（不把 `agy` 加入 `.agents-registry.json` 或 `.claude/dispatch/`）。
- 不修改数据库 Prisma schema（`UsageEvent.source` 与 `QuotaSnapshot.provider`/`windowKey` 均为 `String`）。
- 不为尚未公开发布价格的 Antigravity 模型虚构单价写入 `MODEL_PRICES`（保留 `null` = 未定价语义）。
- 不抬升 `AGENT_FEATURE_VERSION` / `MIN_AGENT_FEATURE_VERSION`（仍保持 `9`）。
- 不在本批次未获用户明确指令前自动执行 `git push origin main`。

## 关键设计决策

### D1. 三端统一归口与跨目录去重
- 扫描三个 surface 根目录：
  - `~/.gemini/antigravity-cli`（`surface: "cli"`）
  - `~/.gemini/antigravity`（`surface: "app"`）
  - `~/.gemini/antigravity-ide`（`surface: "ide"`）
- 所有识别到的 `PLANNER_RESPONSE` 与 `CHECKPOINT` 用量统一写入 `source: "antigravity"`，`rawJson.surface` 记录来源端标识。
- `sourceEventId` 固定为 ``antigravity:${conversationId}:${stepIndexOrLine}:${type}``，并用内存 `Set` 做跨 surface 去重，防止相同会话出现在多个目录或同 `step_index` 不同 `type` 时冲突。

### D2. Token 口径换算与最小化 `rawJson`
- 实测确认 Antigravity `transcript.jsonl` 的 `input_tokens` 为**未命中缓存的新鲜输入**。为对齐 Tokenizer 全仓口径（`src/parsers/claude.ts`、`src/shared/model-pricing.ts`）：
  - `cachedInputTokens = normalizeTokenCount(row.cache_read_tokens)`
  - `cacheWriteTokens = normalizeTokenCount(row.cache_write_tokens ?? row.cache_creation_input_tokens)`
  - `inputTokens = normalizeTokenCount(row.input_tokens) + cachedInputTokens + cacheWriteTokens`
  - `outputTokens = normalizeTokenCount(row.output_tokens)`
  - `totalTokens = inputTokens + outputTokens`
- `totalTokens === 0` 或非 `PLANNER_RESPONSE` / `CHECKPOINT` 行一律跳过。
- `rawJson` 严格剔除 `content`、`thinking`、`tool_calls`、`error` 等大字段与对话正文，仅保留 `{ surface, type, status, source, step_index, model, inheritedModel, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, created_at }`。

### D3. Append-only UTF-8 Byte Cursor 与 `CHECKPOINT` 模型继承
- 使用 `readJsonlFile` + `shouldSkipAppendOnlyFile` / `appendStartOffset` / `recordFile` 实现 O(新增字节) 增量提交。
- 扫描文件时必须自首行起维护 `lastModel`（取自非空 `PLANNER_RESPONSE.model`），包括 `endOffset <= emitAfter` 的前缀行，从而确保后续增量追加的 `CHECKPOINT` 行能正确继承模型名；无前置模型时保留 `null`。

### D4. 工作区归属与只读 SQLite 容错
- 合并读取三个 surface 下的 `conversation_summaries.db`（`better-sqlite3` `{ readonly: true, fileMustExist: true }`）：先查 `sqlite_master` 确认 `conversation_summaries` 表存在，再读取 `conversation_id` 与 `workspace_uris`（`JSON.parse` 字符串数组）。
- 通过 `fileURLToPath` 解码 `file://` URI，优先选取落在 `.git` 或 `projectRoots` 子目录下的路径（退化时使用 `findWorkspaceFromPath`）。若库缺失、无表或加锁只读失败，记 warning 并降级为 `workspacePath = null`，绝不中断主解析。

### D5. CLI 接线、来源视觉与模型推理档位归一化
- `TokenizerConfig.sources` 增加 `antigravity: boolean`（`defaultConfig()` 默认 `true`，既有 `readConfig()` 自动回填）。
- `collectEvents` 接入 `parseAntigravityUsage`，`tokenizer diagnose [source]` 支持 `antigravity`（`diagnoseAntigravity`）。
- 图表与标签接入：`daily-source-chart.tsx`、`source-card-grid.tsx` 使用 `#0EA5E9`，`source-pill.tsx` 使用 sky badge 样式。
- `src/shared/model-pricing.ts` 中 `normalizeModelKey` 剥离日期后缀后剥离尾部推理档位 `-(xhigh|high|medium|low)$`，保留原始 `UsageEvent.model` 展示，不破坏 `kimi-code/kimi-for-coding-highspeed` 等非连字符前缀键。

### D6. `agy usage --json` 配额 Provider
- 无 shell 注入调用 `execFile(bin, ["usage", "--json"], { timeout: 15_000 })`，二进制查找顺序：`AGY_BIN` -> `PATH` -> `~/.local/bin/agy` -> `~/.gemini/bin/agy`（Windows 兼容 `.exe`/`.cmd`）。
- `accountKey` 读取非敏感 UUID `~/.gemini/antigravity-cli/installation_id`（回退 `~/.gemini/antigravity/installation_id` -> `"default"`）。
- `utilization = clamp(1 - remaining_fraction, 0, 1)`，`unit: "percent"`；`reset_time` 解析时间戳 `<= 0`（如 `"1970-01-01T00:00:00Z"` 哨兵）时置空 `resetsAt: undefined`，避免 `getQuotaFreshness` 误判已过重置时间而隐藏进度条。
- 精确窗口秒数写入 `rawJson.limit_window_seconds`（`"weekly" -> 604800`、`"daily" -> 86400`、`"hourly" -> 3600`、`^(\d+)([smhdw])$` 换算，未知周期不写该字段、不猜测）。
- 失败隔离：命令失败、超时或 JSON 异常时仅记 `errors["antigravity"]`，不影响同批 `codex-chatgpt` 快照入库。

### D7. `SubscriptionCard` 多 Provider 展示兼容
- 无任何 Provider 快照时保留 `EmptyStateCard`。
- 仅有单一 Provider（仅 `codex-chatgpt` 或仅 `antigravity`）时，直接渲染单 `<Card>`，**不包裹 `lg:grid-cols-2`**，保证既有 Codex-only 布局断言与用户视觉体验零回归。
- 两者并存时渲染 `grid grid-cols-1 gap-5 lg:grid-cols-2` 并排双卡；Antigravity 卡片按组（`Gemini Models` 优先、`Claude and GPT models` 次之、其余按字母序，组内按窗口秒数升序）复用 `RateLimitRow` 与 15 分钟 freshness 规则，多 `accountKey` 收纳进 `<details>`。

### D8. Agent 发布版本与执行车道
- `src/shared/agent-releases.json` 追加 `"1.5.0"`（`released_on: "2026-12-06"`, `agent_feature_version: 9`）。
- 本批次无签名 `mode_defaults`，按快车道串行实现 `F001–F005`（每条独立本地 commit）后切换 `verifying`，由隔离 fresh-context Evaluator 执行 `F006` 并落盘 verdict/signoff。

## Features 与 Acceptance

### F001：Google Antigravity 用量解析器 + 增量 UTF-8 byte cursor + 工作区映射 + 诊断
- 扫描 `antigravity-cli` / `antigravity` / `antigravity-ide` 三端 `transcript.jsonl`，统一归入 `source: "antigravity"` 并保留 `rawJson.surface`。
- `inputTokens = rawInput + cachedInputTokens + cacheWriteTokens`、`totalTokens = inputTokens + outputTokens`；跳过 0 token 与非 `PLANNER_RESPONSE`/`CHECKPOINT` 行。
- `CHECKPOINT` 继承同文件前序（含增量边界前前缀）最近 `PLANNER_RESPONSE.model`，无前置模型时为 `null`。
- `rawJson` 不含 `content`/`thinking`/`tool_calls`/`error`；`sourceEventId` 跨端去重且区分同 `step_index` 不同 `type`。
- `conversation_summaries.db` 只读解析 `file://` `workspace_uris`，缺库/缺表/异常时优雅降级为 `null`；UTF-8 byte cursor 增量、mtime-only skip、shrink replay、incomplete trailing line 均有单测，并提供 `diagnoseAntigravity`。

### F002：CLI 采集与诊断接线、控制台来源展示与推理档位模型归一化
- `TokenizerConfig.sources.antigravity` 默认 `true` 且旧配置自动回填；`collectEvents` 启用/禁用可控；`tokenizer diagnose antigravity` 可用。
- `daily-source-chart.tsx`、`source-card-grid.tsx`、`source-pill.tsx` 为 `antigravity` 配置 `#0EA5E9` / sky 徽标色。
- `normalizeModelKey` 剥离 `-(xhigh|high|medium|low)$`，不误伤已有模型键且不虚构未定价模型价格；回归全绿。

### F003：Antigravity 订阅配额 Provider（`agy usage --json`）与注册表集成
- 无 shell 调用 `agy usage --json` 并完成真实结构映射；`1970-01-01T00:00:00Z` 哨兵置空 `resetsAt`；精确写入 `limit_window_seconds`，未知周期不猜测。
- 使用非敏感 `installation_id`（回退 `"default"`）；已合入 `DEFAULT_PROVIDERS` 且失败完全隔离，不阻塞 `codex-chatgpt`。

### F004：首页 `SubscriptionCard` 多 Provider 展示（Codex + Antigravity）与双语 i18n
- 单 Provider 保持既有单卡 DOM（无 `lg:grid-cols-2`）；Codex + Antigravity 共存时双列渲染。
- Antigravity 按 group 分组复用 `RateLimitRow`、`getQuotaFreshness` 与 `getQuotaRemaining`；`en.json` 与 `zh-CN.json` key 及占位符完全对称，既有测试零回归。

### F005：Agent 发布台账 `v1.5.0` 更新与全量 L1 自检
- `src/shared/agent-releases.json` 追加 `1.5.0`（`agent_feature_version: 9`，中英 highlights 对称）。
- 全量 `npm run lint`、`npm run verify`、`npm test`、无 `AUTH_SECRET` `npm run build` 全部通过；保持本地提交，不自动 push `main`。

### F006：独立验收、本机真实 Antigravity 数据实测与签收
- 隔离 fresh-context Evaluator 核验 `F001–F005`、新增 `tests/evaluator/bl-antigravity-support.test.ts` 独立探针并重跑全量 L1。
- 本机只读实测 `npx tsx src/cli/index.ts diagnose antigravity`、真实 `~/.gemini/antigravity*` 解析 dry-run、与真实 `agy usage --json` 配额抓取 dry-run（不写生产数据库/不打印凭据）。
- 落盘 `docs/test-reports/BL-ANTIGRAVITY-SUPPORT-verdict.json` 与 signoff 报告，并在其中明确生产部署与云端 L2 同步待用户授权推送。

## 风险与回滚

- 本批零 DB migration、零控制面协议 version bump；每个 feature 独立 commit，任一模块可按 commit 独立回滚。
- 解析 `conversation_summaries.db` 时可能与活跃 Antigravity 进程共享 WAL 文件，只读打开须完整捕获异常保证主解析与上传不被卡死。

## 验收数据准备

- 单元测试使用临时目录 fixture（模拟三端目录、UTF-8 JSONL、增量追加、损坏/缺表 SQLite、mock CLI）。
- `F006` 真实环境验证仅运行本地只读检查（`diagnose antigravity`、内存中解析本机 `~/.gemini/antigravity*`、内存中运行 `agy usage --json`）；绝不未经授权上传生产数据或推送 `main`。
