# BL-GROK-AGENT-HOST-FIX Signoff 2026-12-30

> 状态：**已签收 PASS → `done`**（Round 2 复验，`fix_rounds=1`，零 commit / 零 push）
> 触发：本机 Grok Build 升级到 `agent-host` 2.0.31 后不再写入 `updates.jsonl`，导致最近一小时及切换后的 Grok Build 用量事件无法采集上报

---

## 变更背景

Grok Build 升级至 `agent-host` 2.0.31 后，实时用量改为快照式写入 `$GROK_HOME/agent-host/sessions/<sid>/usage.json`（配套 `meta.json`），不再写入旧版 `$GROK_HOME/sessions/**/updates.jsonl`。本批次扩展 `src/parsers/grok-build.ts` 与 `diagnoseGrokBuild` 以兼容新格式，同时保留旧版格式支持；Round 1（`PARTIAL`）检出 F001 读前/读后 `stat` 不一致未写入 `warnings`（且无 `config.cursor` 时未校验稳定性），Round 2 经修复与隔离复验全部 **PASS**。

---

## 变更功能清单

### F001：扩展 Grok Build 解析器与诊断命令兼容 agent-host 2.x usage.json

**Executor：** generator
**判定：** **PASS**（Round 2 复验通过）

**文件：**
- `src/parsers/grok-build.ts`（修改）

**改动：**
- 保留旧版 `$GROK_HOME/sessions/**/updates.jsonl` 增量解析，新增扫描 `$GROK_HOME/agent-host/sessions/*/usage.json`（`discoverAgentHostUsageFiles` 跳过符号链接目录与非普通/符号链接 `usage.json`）。
- 读取同目录 `meta.json` 获取 `workspacePaths`/`sessionId`（`lstatSync` 拒绝符号链接）。
- 使用 `shouldSkipFile(mtimeMs+size)` 按快照跳过未变更文件；稳定性通过后直接写入 `config.cursor.files[pathCacheKey(file)] = { mtimeMs: preStat.mtimeMs, size: preStat.size }`（不传 `lineCount`，消除 `recordFile()` 第三次 `statSync` TOCTOU，S1 关闭）。
- Round 1 缺陷修复：`statStable` 在有/无 `config.cursor` 下均无条件执行，使用 `lstatSync` 校验 `preStat`/`postStat` 的 `isFile()`、`!isSymbolicLink()`、`mtimeMs`、`size`、`ino`、`dev`；读前发现非普通/符号链接时跳过读取并记 warning；并发变化时记 warning（`changed while reading; will retry next run`）且不推进 cursor，并 emit 已解析的有效快照（注释明确依赖服务端 upsert 幂等）；JSON 损坏或缺少 `turns` 数组/非普通对象均记 warning 并 `continue` 不推进 cursor。
- 严格以 `turnId`（含 subagent `usage:<id>:...`）生成 `sourceEventId`，避免重复 `turnNumber` 覆盖；保持 `inputTokens` 含 `cachedReadTokens + cacheCreationTokens`、`outputTokens` 含 `reasoningTokens` 的不变式与下界保护。
- `buildCompactAgentHostRawJson`（L229）与 `buildCompactRawJson`（L365）均要求 `costUsdTicks >= 0` 且有限，与 `resolveCostUsd` 对齐（S3 关闭）；`rawJson` 仅保留白名单数值/布尔字段，无敏感文本。
- `endedAt`/`updatedAt` 经 `normalizeToUtcIso` 安全归一化并校验日历溢出/无时区字符串。
- `diagnoseGrokBuild` 同步报告 `sessions updates.jsonl files` 与 `agent-host sessions usage.json files` 数量。

**验收标准核对：**
- 保留旧版 `updates.jsonl` 并与 `agent-host usage.json` 并存 ✅
- 拒绝符号链接目录、`usage.json`、`meta.json` 及读前 symlink 替换 ✅
- `shouldSkipFile(mtimeMs+size)` 增量跳过且不写 `lineCount` ✅
- `preStat`/`postStat` 不一致（含无 `cursor`）、JSON 损坏、缺 `turns` 数组均记 warning 且不推进 cursor ✅
- `turnId` 去重、token 不变式、可选 `costUsdTicks`、紧凑无敏感文本 `rawJson`、UTC 归一化、`diagnoseGrokBuild` 双格式计数 ✅

---

### F002：补齐 agent-host 2.x 解析与诊断单元测试

**Executor：** generator
**判定：** **PASS**（Round 2 复验通过）

**文件：**
- `tests/parsers/grok-build.test.ts`（修改，6/6 passing）
- `tests/parsers/grok-build-agent-host-race.test.ts`（新增，2/2 passing）

**改动：**
- `tests/parsers/grok-build.test.ts` 覆盖 `host-native` / `migrated-from-renderer-cas` `meta.json`、重复 `turnNumber=4` 下主会话与 subagent `usage:sub-1:...` `turnId` 去重、`grok-4.7-xhigh` token 口径、快照覆写 `mtime+size` 增量 cursor（含损坏 JSON 与缺少 `turns` 不推进 cursor）、非法 `endedAt` 安全降级、`diagnoseGrokBuild` 不泄露敏感信息、`rawJson` 不含 `title`，以及与旧 `updates.jsonl` 并存。
- 本轮补齐（S4 关闭）：`GROK_HOME` 用例扩展覆盖 `agent-host/sessions/s-host/usage.json` 与负 `costUsdTicks: -100`（断言省略 `costUsd` 且 `rawJson` 不含 `costUsdTicks`）；新增 `tests/parsers/grok-build-agent-host-race.test.ts` 覆盖 `preStat`/`postStat` 竞争（有/无 `cursor` 均记 warning 且不推进 cursor、稳定后下一 tick 正常落 cursor）及发现后替换为符号链接（`events: []`、记 warning、不推进 cursor）。

---

### F003：独立 Evaluator 验收（零 push）

**Executor：** evaluator
**判定：** **PASS**（Round 2 复验通过）

**核验产物：**
- Round 2 Verdict JSON：[BL-GROK-AGENT-HOST-FIX-verdict-r2-2026-12-30.json](file:///Users/yixingzhou/project/tokenizer/docs/test-reports/BL-GROK-AGENT-HOST-FIX-verdict-r2-2026-12-30.json)
- Round 1 历史报告：[BL-GROK-AGENT-HOST-FIX-eval-2026-12-30.md](file:///Users/yixingzhou/project/tokenizer/docs/test-reports/BL-GROK-AGENT-HOST-FIX-eval-2026-12-30.md) / [BL-GROK-AGENT-HOST-FIX-verdict-2026-12-30.json](file:///Users/yixingzhou/project/tokenizer/docs/test-reports/BL-GROK-AGENT-HOST-FIX-verdict-2026-12-30.json)

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `src/cli/cursor.ts` | 沿用既有 `shouldSkipFile` 与 `recordFile`（旧版 `updates.jsonl` 仍使用 `recordFile`）；未改共享 cursor 契约 |
| `src/cli/collect.ts`、`src/cli/index.ts` | 既有未转发 `process.env` 的调用方式保持不变（记入 Soft-watch S5） |
| `src/shared/agent-feature-version.ts` | 纯 parser bug 修复，按 `CLAUDE.md` 不 bump 能力版本 |
| `prisma/`、`app/`、配置文件 | 无数据库/服务端/前端改动 |
| `~/.grok/`、`~/.tokenizer/` | 验收全程只读核验，零写入 |
| git 分支 / 远端 | 零 commit / 零 push（按批次约束） |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| `agent-host 2.x` `usage.json` 解析 | 不支持（`0` 事件） | 支持快照增量解析；本机真实目录可采集 2 个会话 / 19 条唯一事件（30,218,027 tokens） |
| 旧版 `updates.jsonl` 解析 | 支持 | 保留不变，可与 `agent-host` 并存 |
| `diagnoseGrokBuild` 输出 | 仅报 `updates.jsonl` 数量 | 同时报 `updates.jsonl` 与 `agent-host usage.json` 数量，无敏感信息泄露 |
| 并发覆写 `stat` 不一致 | （Round 1）静默跳过 `recordFile`、无 warning | 无条件校验 `statStable`（`lstatSync`），记 warning 且不推进 cursor |

---

## 类型检查 / CI

环境：`NODE=v25.7.0`，`.nvmrc=none`，`HEAD=79bd1ab59631aa9d3218f46c04380f0a9fecd140`，`PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"`。

`git -c core.fileMode=false status -s`：仅 `features.json`、`progress.json`、`src/parsers/grok-build.ts`、`tests/parsers/grok-build.test.ts`（`4 files changed, 736 insertions(+), 180 deletions(-)`）及未追踪测试/验收报告（`tests/parsers/grok-build-agent-host-race.test.ts` 与 `docs/test-reports/BL-GROK-AGENT-HOST-FIX-*`）。

```text
npm run verify -> exit 0
  Generated Prisma Client (v5.22.0) to ./node_modules/@prisma/client in 312ms
  tsc --noEmit passed

npm run lint -> exit 0
  eslint app src --ext .ts,.tsx --max-warnings=0 (0 errors, 0 warnings)

npx vitest run tests/parsers/grok-build.test.ts tests/parsers/grok-build-agent-host-race.test.ts tests/evaluator/bl-grok-support.test.ts tests/cli/config-grok-cursor.test.ts -> exit 0
  Test Files  4 passed (4)
       Tests  25 passed (25)
    Duration  635ms
  (grok-build.test.ts: 6, grok-build-agent-host-race.test.ts: 2, config-grok-cursor.test.ts: 3, bl-grok-support.test.ts: 14)

npm run test -> exit 0
  Test Files  185 passed | 75 skipped (260)
       Tests  2115 passed | 222 skipped (2337)
    Duration  14.62s

gh run list -> N/A（本批次硬约束零 commit / 零 push）
```

---

## L2 实测记录（v0.9.9 — BL-031 沉淀）

> 本批次为本机 CLI parser 修复且零 push，无 staging/prod 部署（Staging git_sha / 浏览器走查 = N/A）。已完成真实本机 `~/.grok/agent-host/sessions/` 只读全量解析核验与临时目录边界探针。

| 项 | 证据 |
|---|---|
| 目录扫描 | `~/.grok/agent-host/sessions/` 共 13 个目录、0 个符号链接目录、2 个含 `usage.json` |
| `16711939-73e9-42a7-9c3b-9e24187d07a8` | `origin=host-native`，`projectName=nomos`，`workspacePath=/Volumes/ORICO/project/nomos`，18 turns / 18 events，models `["grok-4.7","grok-4.7-xhigh"]`，`input=29,942,566`，`output=237,137`，`cached=27,090,944`，`cacheWrite=0`，`reasoning=49,456`，`totalTokens=30,179,703`，`occurredAt` `2026-12-30T13:11:12.279Z`..`2026-12-30T13:42:44.387Z`；原始 `session` 汇总、逐 turn 累加与解析结果三方完全一致；6 组重复 `turnNumber`（`4,5,6,9,10,11`）全部产出唯一 `sourceEventId`（主会话 UUID 与 `usage:<id>:...` 分离） |
| `c0e8ec51-3ae5-45b0-9b33-7b634020de5a` | `origin=migrated-from-renderer-cas`，`projectName=pelecanus`，`workspacePath=/Volumes/ORICO/project/pelecanus`，1 turn / 1 event，model `["grok-4.7"]`，`input=38,228`，`output=96`，`cached=2,560`，`cacheWrite=0`，`reasoning=86`，`totalTokens=38,324`，`occurredAt` `2026-12-07T07:54:43.859Z`；三方完全一致 |
| 汇总不变式与脱敏 | `warnings=[]`，`unique sourceEventIds=19/19`，`invViolations=0`，`secretHitsInEvents=0`，`real events with costUsd=0`，`rawTurnChecks.sensitiveTurnKeys=[]`，`rawJsonKeys=["modelCalls","numTurns","sourceFormat","turnNumber"]`（样例 `{"sourceFormat":"agent-host-usage","turnNumber":1,"modelCalls":15,"numTurns":1}`） |
| `diagnoseGrokBuild(homedir())` | `sessions updates.jsonl files: 0`、`agent-host sessions usage.json files: 2`、`auth.json status: present (no oauth session; api_key only)`、`AUTH_SECRET_LEAKED_IN_DIAG=false`、`TITLE_LEAKED_IN_DIAG=false` |
| 独立边界探针（临时目录已清理） | `s-neg-cost`（`costUsdTicks=-100`）省略 `costUsd` 且 `rawJson` 仅含 `{"sourceFormat":"agent-host-usage"}`；`s-sym-meta`（符号链接 `meta.json` + `2026-02-31T00:00:00Z` + 无时区 `2026-12-30T12:00:00` + 空白 `modelUsage` key + 无 `turnId` 重复 `turnNumber=1` + `100/80/30/50/20`）安全降级为 `workspacePath=null`、`model=null`、`input=110`、`output=50`、`total=160`、`turn-1-0:unknown`/`turn-1-1:unknown` 并回落至 `preStat.mtime`；`s-sym-usage` 被排除；`s-arr`（`[]`）记 warning 不写 cursor；`s-empty`（`turns: []`）0 warning 落 cursor（`lineCount: undefined`）；二轮跳过 `events=0, warnings=1` 且 `cursor` 与 `lstatSync` 的 `mtimeMs`/`size` 精确一致 |

---

## Ops 副作用记录（v0.9.9 — BL-030/BL-031 沉淀）

本批次无数据库 ops。

---

## Harness 说明

本批改动经 Harness 状态机完整流程（`planning → building → verifying → fixing → reverifying → done`）交付，Round 1（`PARTIAL`，`fix_rounds=0`）→ 修复轮 1（`fix_rounds=1`）→ Round 2 fresh 独立 Evaluator 复验全 PASS。
`progress.json` 已设为 `status: "done"`，`completed_features: 3`，`docs.signoff` 已填入 `docs/test-reports/BL-GROK-AGENT-HOST-FIX-signoff-2026-12-30.md`，`features.json` 中 `F003` 已设为 `completed`。按任务约束保持零 commit / 零 push。

---

## Soft-watch（不阻塞 done，需后续跟进）

Round 1 缺陷（F001 `statStable` 缺 warning 与无 `cursor` 时未校验）与 S1/S3/S4 已在本轮关闭，保留以下 2 条低风险遗留记账（均有明确边界与处置条件）：

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | （Round 1）`recordFile()` 第三次 `statSync` TOCTOU | — | **已关闭**（`src/parsers/grok-build.ts:574` 直接写入 `preStat.mtimeMs`/`preStat.size`） |
| S2-residual | `preStat`/`postStat` 已改用 `lstatSync` 并校验 `isFile()`/`!isSymbolicLink()`/`ino`/`dev` 且单测覆盖读前 symlink 替换，但 `preStat = lstatSync(file)`（L492）与 `readFileSync(file, "utf8")`（L497）之间仍存在理论微秒级窗口（未用 `O_NOFOLLOW` `openSync`）；发生替换时 `postStat` 会捕获并阻止推进 cursor | low | 若后续做 CLI 文件读取 hardening，统一改为 `openSync(..., O_RDONLY | O_NOFOLLOW)` + `fstatSync` |
| S3 | （Round 1）`rawJson.costUsdTicks` 未过滤负数 | — | **已关闭**（`src/parsers/grok-build.ts:229,365` 均校验 `>= 0`） |
| S4 | （Round 1）`GROK_HOME` 用例缺 `agent-host` fixture 与 stat 竞争测试 | — | **已关闭**（已补 `GROK_HOME` `agent-host` + 负 `costUsdTicks` 断言，及 `tests/parsers/grok-build-agent-host-race.test.ts`） |
| S5 | `src/cli/collect.ts:64` 与 `src/cli/index.ts:174` 调用 `parseGrokBuildUsage(parserConfig)` / `diagnoseGrokBuild(homedir())` 未传 `process.env`（历史既有设计，本批未改） | low | 仅当未来需要 CLI 运行时响应 `GROK_HOME` 环境变量时单开任务透传 |

---

## Framework Learnings

本批次无 framework learnings。
