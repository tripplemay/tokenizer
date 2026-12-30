# BL-GROK-AGENT-HOST-FIX 独立验收报告（首轮 Eval，2026-12-30）

> 结论：**PARTIAL → `fixing`**（`fix_rounds=0`，零 commit / 零 push；未写入 signoff）
> 批次：`BL-GROK-AGENT-HOST-FIX`
> 角色：隔离上下文独立 Evaluator

---

## 1. 判定汇总

| Feature | Executor | Verdict | 说明 |
|---|---|---|---|
| F001 | generator | **PARTIAL** | 核心解析与增量/去重/安全逻辑均通过实测，但读前/读后 `stat` 不一致时未按 acceptance 写入 `warnings` |
| F002 | generator | **PASS** | F002 验收条款列明的测试场景在 `tests/parsers/grok-build.test.ts` 中均已覆盖并全绿 |
| F003 | evaluator | **PENDING** | 首轮核验已完成，待 F001 修复后复验再签收 `done` |

---

## 2. 缺陷详情（阻塞 `done`）

### F001 — `preStat` / `postStat` 不一致时未记录 `warning`

- **对应 acceptance 原文**：`读前/读后 stat 不一致或 JSON 损坏/缺少 turns 数组时记 warning 且不推进 cursor`
- **代码位置**：`src/parsers/grok-build.ts` L489-L499、L540-L542
- **实测/代码证据**：
  ```ts
  if (config.cursor && postStat.mtimeMs === preStat.mtimeMs && postStat.size === preStat.size) {
    recordFile(file, config.cursor, preStat.size);
  }
  ```
  - JSON 损坏（`JSON.parse` 抛错）：已 `warnings.push(...)` 并 `continue`，不推进 cursor ✅
  - 缺少 `turns` 数组或根节点非普通对象：已 `warnings.push(...)` 并 `continue`，不推进 cursor ✅
  - `statSync` / `readFileSync` 抛错：已 `warnings.push(...)` 并 `continue`，不推进 cursor ✅
  - **`preStat` 与 `postStat` 不一致**（`postStat.mtimeMs !== preStat.mtimeMs || postStat.size !== preStat.size`）：虽然跳过了 `recordFile`（未推进 cursor），但**没有向 `warnings` 追加任何 warning**；且无 `config.cursor` 时完全未检查 `stat` 稳定性。
- **建议修复**：
  1. 在 `postStat.mtimeMs !== preStat.mtimeMs || postStat.size !== preStat.size` 分支追加 `warnings.push(...)`，且不推进 cursor（建议同时决定并注记：stat 变化时是继续 emit 已成功解析的快照事件还是跳过本轮等待下一 tick 重读）。
  2. 可顺手在 `tests/parsers/grok-build.test.ts` 增加一条 mock `fs.statSync` 的 `preStat`/`postStat` 不一致回归用例（以及可选地补一条带 `agent-host/sessions/*/usage.json` 的 `GROK_HOME` 覆盖用例）。

---

## 3. 独立核验命令与输出

环境：`NODE=v25.7.0`，`.nvmrc=none`，`PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"`。

| 检查项 | 命令 | 结果 |
|---|---|---|
| Diff 范围 | `git -c core.fileMode=false status -s && git -c core.fileMode=false diff --stat` | 仅 `src/parsers/grok-build.ts`、`tests/parsers/grok-build.test.ts`、`features.json`、`progress.json`（`4 files changed, 682 insertions(+), 183 deletions(-)`） |
| Verify | `npm run verify` | exit 0（Generated Prisma Client v5.22.0，`tsc --noEmit` 通过） |
| Lint | `npm run lint` | exit 0（`eslint app src --ext .ts,.tsx --max-warnings=0`，0 errors / 0 warnings） |
| 相关单测与评测测试 | `npx vitest run tests/parsers/grok-build.test.ts tests/evaluator/bl-grok-support.test.ts tests/cli/config-grok-cursor.test.ts` | exit 0（3 passed files，23/23 tests：`grok-build.test.ts` 6/6、`bl-grok-support.test.ts` 14/14、`config-grok-cursor.test.ts` 3/3） |
| 全量测试 | `npm run test` | exit 0（`184 passed | 75 skipped (259)` files；`2113 passed | 222 skipped (2335)` tests，Duration `14.61s`） |

---

## 4. 本机真实 `~/.grok/agent-host/sessions/` 只读核验

共发现 13 个会话目录（无符号链接），其中 2 个含 `usage.json`；`~/.grok` 与 `~/.tokenizer` 未做任何写入。

| Session ID | Origin | Project / Workspace | Turns / Events | Models | input | output | cached | cacheWrite | reasoning | totalTokens | dupTurnNums | invViolations | secretHits |
|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| `16711939-73e9-42a7-9c3b-9e24187d07a8` | `host-native` | `nomos` (`/Volumes/ORICO/project/nomos`) | 18 / 18 | `grok-4.7`, `grok-4.7-xhigh` | 29,942,566 | 237,137 | 27,090,944 | 0 | 49,456 | 30,179,703 | `[[4,2],[5,2],[6,2],[9,2],[10,2],[11,2]]` | 0 | 0 |
| `c0e8ec51-3ae5-45b0-9b33-7b634020de5a` | `migrated-from-renderer-cas` | `pelecanus` (`/Volumes/ORICO/project/pelecanus`) | 1 / 1 | `grok-4.7` | 38,228 | 96 | 2,560 | 0 | 86 | 38,324 | `[]` | 0 | 0 |

- 解析 `warnings`: `[]`
- `events`: `19`，`unique sourceEventId`: `19/19`
- `16711939-...` 的 `occurredAt` 范围：`2026-12-30T13:11:12.279Z` .. `2026-12-30T13:42:44.387Z`；原始 `session` 汇总与逐 turn 累加与解析结果三方完全一致，无双计
- `c0e8ec51-...` 的 `occurredAt`：`2026-12-07T07:54:43.859Z`
- 两个真实 `usage.json` 的 `turns` 均不含 `prompt`/`content`/`messages`/`title` 键；解析出的 `rawJson` 仅含 `["modelCalls","numTurns","sourceFormat","turnNumber"]`（样例：`{"sourceFormat":"agent-host-usage","turnNumber":1,"modelCalls":15,"numTurns":1}`）
- `diagnoseGrokBuild(homedir())` 输出：
  ```
  Grok Build home: /Users/yixingzhou/.grok
    sessions updates.jsonl files: 0
    agent-host sessions usage.json files: 2
    auth.json status: present (no oauth session; api_key only)
    - /Users/yixingzhou/.grok/agent-host/sessions/16711939-73e9-42a7-9c3b-9e24187d07a8/usage.json
    - /Users/yixingzhou/.grok/agent-host/sessions/c0e8ec51-3ae5-45b0-9b33-7b634020de5a/usage.json
  ```
- 敏感信息核查：`AUTH_SECRET_LEAKED_IN_DIAG=false`，`TITLE_LEAKED_IN_DIAG=false`（已对两份 `meta.json` 的 `title` 候选值做子串检索，0 命中）

---

## 5. 独立边界探针结果（临时目录，已清理）

- 符号链接 `usage.json`（`s-sym-usage`）：未出现在 `events`、`cursor` 和 `diagnoseGrokBuild` 中 ✅
- 符号链接 `meta.json`（`s-sym-meta`）：`meta.json` 被忽略（`workspacePath: null`），真实 `usage.json` 正常解析 ✅
- Token 下界保护：`inputTokens=100, cachedReadTokens=80, cacheCreationTokens=30, outputTokens=50, reasoningTokens=20` → `inputTokens=110, totalTokens=160` ✅
- 负 `costUsdTicks=-100`：`costUsd` 字段被省略，未写入负费用 ✅（见 S3）
- 时间戳校验：`updatedAt="2026-02-31T00:00:00Z"`（日历溢出）与无时区 `endedAt="2026-12-30T12:00:00"` 均被拒绝并安全回落至 `preStat.mtime.toISOString()` ✅
- 缺 `turnId` 且重复 `turnNumber`：回落为 `turn-1-2` / `turn-1-3` 不互覆 ✅
- 空/空白 `modelUsage` key 与非对象 value：`model=null`，`sourceEventId` 后缀 `unknown` ✅
- 空 `turns: []`：0 warning，0 event，正常写入 cursor ✅
- 根节点为数组 `[]`：记录 warning，不写入 cursor ✅

---

## 6. Soft-watch（不阻塞修复轮，建议记录）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `recordFile(file, config.cursor, preStat.size)`（`src/cli/cursor.ts`）内部会第三次调用 `statSync(file)`；若在 `postStat` 与 `recordFile` 的微秒窗口内发生等长覆写，cursor 可能记录新 `mtimeMs` + 旧 `size` 而跳过该次覆写 | low | F001 修复时可顺手支持传入已捕获的 `mtimeMs` 或保持记账 |
| S2 | `discoverAgentHostUsageFiles` 使用 `lstatSync`，但读取阶段 `statSync`/`readFileSync` 会跟随发现后被替换为符号链接的文件（TOCTOU） | low | 低风险，可后续 hardening 一并收紧 |
| S3 | `buildCompactAgentHostRawJson` 对 `costUsdTicks` 仅检查 `Number.isFinite` 未检查 `>= 0`，而 `resolveCostUsd` 会拒绝负值（探针中 `-100` 省略了 `costUsd` 但 `rawJson.costUsdTicks` 保留了 `-100`） | low | 与 `resolveCostUsd` 口径对齐（`>= 0`） |
| S4 | `tests/parsers/grok-build.test.ts` 的 `GROK_HOME` 用例仅覆盖旧版 `updates.jsonl`（未放 `agent-host/sessions/*/usage.json`），且缺 `preStat`/`postStat` 竞争测试 | low | 建议在下一轮修复 F001 时一并补齐 |
| S5 | `src/cli/collect.ts` 与 `src/cli/index.ts` 调用 `parseGrokBuildUsage` / `diagnoseGrokBuild` 未传 `process.env`（历史既有设计，本批未改） | low | 若将来需要 CLI 运行时响应 `GROK_HOME`，单开改动明确 |

---

## 7. 边界核查

- 未修改任何产品代码（`src/`、`app/`、`prisma/`、`config` 零改动）
- 未修改 `~/.tokenizer/` 或 `~/.grok/`
- 未执行 `git commit` 或 `git push`
