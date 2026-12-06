# BL-BACKEND-FIX-SECURITY-DATA 规格文档

> 批次类型：安全与核心数据正确性修复（P0/P1 第一批）
> 基线：`fc7becd`（产品代码对应线上基线 `efa13f5`）
> 来源报告：[backend-code-review-2026-12-07.md](../test-reports/backend-code-review-2026-12-07.md)

---

## 1. 背景与目标

`BL-BACKEND-REVIEW` 全量后端与 Agent 端审计确认了 97 项缺陷（1 项 P0、24 项 P1、68 项 P2、4 项 P3）。用户裁决将建议的前三批列入 `backlog.json` 并**先集中解决 P0 与 P1 问题**。

本批次（`BL-BACKEND-FIX-SECURITY-DATA`）为第一批，聚焦全部 **9 项 P0 与服务端/数据正确性核心 P1 缺陷**，确保用量采集、批量入库、项目归因、自动定价、Harness 闸门控制面与读取接口在边界输入、并发竞态与跨项目场景下严格正确。

---

## 2. 范围界定（In-Scope vs Out-of-Scope）

### In-Scope（9 项 P0 / P1）

| 缺陷 ID | 严重度 | 所属 Feature | 影响位置 | 核心问题 |
|---|---|---|---|---|
| `B-01` | P0 | `F001` | `src/parsers/opencode.ts`, `src/cli/cursor.ts` | streaming `assistant` 行与同毫秒行被 `>` 游标推进永久丢数 |
| `B-02` | P1 | `F002` | `app/api/usage/events/batch/route.ts`, `src/server/ingest.ts`, `src/shared/input-sanitization.ts`, `src/shared/usage.ts` | 单条畸形事件导致整批 25 条 `createMany` 失败、NUL 键崩溃、INT4/Decimal 溢出、`device`/`project`/`model` 未预清洗 |
| `B-03` | P1 | `F002` | `src/server/ingest.ts`, `prisma/migrations/20261207000000_unique_name_only_project/` | `ensureProject` 并发重复纯名称行、`workspacePath` 覆盖规范 `repoKey` 名称、`repoKey` 收养 `P2002` 未兜底 |
| `B-25` | P1 | `F003` | `src/shared/model-price.ts`, `src/server/pricing/{detect,lookup,trigger,llm-fallback}.ts` | 非管理员原始 `model` 污染全局 `ModelPrice`、无边界 LLM 扇出与提示词注入 |
| `B-06` | P1 | `F003` | `app/api/admin/pricing/scan/route.ts` | `Scan now` 只扫全新 key，忽略既有的 `failed` / `detected` 行导致永久卡死 |
| `B-05` | P1 | `F004` | `app/api/harness/report/route.ts` | 跨项目相同 `dispatch:<taskId>` 碰撞丢数且 `model: null` 回填跨项目误改 |
| `B-24` | P1 | `F004` | `app/api/harness/report/route.ts` | 已下发（`relayedAt != null`）未消费（`consumedAt == null`）的同类闸门重提保留旧 `decisionSig` 重放并抑制通知 |
| `B-04` | P1 | `F005` | `app/api/summary/route.ts`, `app/api/summary/daily/route.ts` | 未读取 `getUserTimezone(userId)`，强制按 `Asia/Shanghai` 分桶 |
| `B-21` | P1 | `F005` | `app/api/events/route.ts` | `?take=-N` 绕过 500 条上限导致倒序/全量扫描 OOM 风险 |

### Out-of-Scope（本批不改）

1. 原报告中附带的 P2 组合（`B-26`/`B-27`/`B-29`–`B-32`/`B-45`/`B-87`）暂缓，本批严控在 P0 + P1。
2. 批次 2（`BL-BACKEND-FIX-PERF-INDEX`，7 项 P1）与批次 3（`BL-BACKEND-FIX-AGENT-RELIABILITY`，9 项 P1）已列入 `backlog.json`，本批不提前改动。
3. **不修改 `AGENT_FEATURE_VERSION` / `MIN_AGENT_FEATURE_VERSION`（保持 9）及 `src/shared/agent-releases.json`（保持 `1.6.0`）**：Agent Release 与能力版本升级留待批次 3 统一发布时评估；`B-05` 服务端对旧版 `dispatch:<taskId>` 保持向后兼容。
4. **不修改 `tests/evaluator/backend-review/*.probe.test.ts`**：保持 `BL-BACKEND-REVIEW` 历史探针归档只读（多个探针文件混合了第 2/3 批或 P2 用例）；新回归测试落在常规单元/路由测试与 `tests/evaluator/bl-backend-fix-security-data*.test.ts`。

---

## 3. 关键设计决策

### 3.1 `B-01`（`F001`）：OpenCode SQLite 增量游标语义
- `ParserCursor` 新增可选字段 `opencodeLastTimeUpdated?: number` 与 `opencodeSeenIdsAtWatermark?: string[]`，保持 `emptyCursor()` 返回 `{ files: {}, opencodeLastTimeCreated: 0, claudeParserVersion: 0 }` 与旧版本 `cursor.json` / 既有测试字面量完全兼容。
- `parseOpenCodeUsage` 查询条件改为 `WHERE coalesce(nullif(m.time_updated, 0), m.time_created) >= ? ORDER BY coalesce(nullif(m.time_updated, 0), m.time_created) ASC, m.id ASC`，使用 `Math.max(opencodeLastTimeCreated, opencodeLastTimeUpdated)` 作为截断点。
- **游标推进铁则**：绝不在跳过非 `assistant` 或 `totalTokens === 0`（streaming 未完成）行之前推进水位；仅当实际发出有效 tokenized assistant 事件后，才按事件自身的 `coalesce(nullif(time_updated, 0), time_created)` 更新水位及同毫秒 `opencodeSeenIdsAtWatermark` 集合。同毫秒已入队消息在边界处跳过，更新后的消息因 `time_updated > cutoff` 被自动重采。

### 3.2 `B-02` & `B-03`（`F002`）：批量入库消毒与项目并发唯一性
- `src/shared/usage.ts`：`normalizeTokenCount` 与 `computeTotalTokens` 和值上限钳制为 Postgres `INT4` 最大值 `MAX_TOKEN_COUNT = 2_147_483_647`。
- `src/shared/input-sanitization.ts`：导出 `stripNullBytesFromString` / `stripNullBytesDeep`（同时清洗对象 key 与 value 中的 `\u0000`）与 `sanitizeOptionalIngestString`；`sanitizeDeviceForIngest` 清洗/截断 `hostname`（255）/`platform`（100）及 `metadata` 深层 NUL；`sanitizeUsageEventForIngest` 在 `ensureProject` / `toRow` / `detectAndTrackUnpricedModels` 之前统一清洗所有字符串及 `rawJson`。
- `app/api/usage/events/batch/route.ts`：畸形 JSON 捕获并返回 400；严格校验 `device.id`（非空 string）、`device.name`（非空 string）和 `Array.isArray(body.events)`。
- `src/server/ingest.ts`：行级隔离校验 `occurredAt`（有效年份 `1970..9999`）及必填非空 `source`/`sourceEventId`，单条无效事件跳过并计入响应 `rejected`（不阻塞同批合法事件）；`costUsd` 仅接受有限且处于 `[0, 1e10)` 范围内的数值/数字串（超过 `DECIMAL(18,8)` 或无效值置 `null`）。
- `ensureProject`：
  - `repoKey` 分支捕获 `P2002` 时，先按 `(userId, workspacePath)` 收养；若 `update` 再次因并发竞争触发 `(userId, repoKey)` `P2002`（或无 `workspacePath` 时直落 `P2002`），回查 `findUnique({ where: { userId_repoKey } })`。
  - 纯 `workspacePath` 分支：`upsert` 改为 `update: {}`，避免无 `.git` 时覆盖既有规范 `repoKey` 项目名。
  - 纯名称分支（`workspacePath: null, repoKey: null`）：查询与创建限定 `repoKey: null`，捕获并发 `P2002` 后回查赢家记录。
- Prisma 迁移 `prisma/migrations/20261207000000_unique_name_only_project/migration.sql`：在创建部分唯一索引 `CREATE UNIQUE INDEX "Project_userId_name_nameonly_key" ON "Project" ("userId", "name") WHERE "workspacePath" IS NULL AND "repoKey" IS NULL` 前，先将存量重复纯名称项目的 `UsageEvent.projectId` 与 `HarnessProject.projectId` 无损归并到最早创建的规范行并删除冗余行。

### 3.3 `B-25` & `B-06`（`F003`）：全球定价表防护与扫描重试
- `src/shared/model-price.ts`：定义 `MAX_TRACKABLE_MODEL_KEY_LENGTH = 128` 与 `isValidTrackableModelKey`（仅允许 `^[a-z0-9][a-z0-9._:/-]{0,127}$`）。
- `src/server/pricing/detect.ts`：过滤不合规 key，使用 `Object.prototype.hasOwnProperty.call(MODEL_PRICES, key)`，并将单批 ingest 新增检测写入上限钳制为 `MAX_INGEST_DETECT_KEYS_PER_BATCH = 5`。
- `src/server/pricing/llm-fallback.ts`：入口校验 `isValidTrackableModelKey(modelKey)`；改为 `system` 指令与 JSON 编码 `user` 数据分离（`{"model_id": "..."}`），明确标识 `model_id` 为不可信数据而非指令。
- `src/server/pricing/lookup.ts` & `trigger.ts`：每次查价上限 `MAX_LOOKUP_KEYS_PER_RUN = 25`、LLM 回退上限 `MAX_LLM_FALLBACK_CALLS_PER_RUN = 5`（超配额的剩余未命中结构化目录的模型保持原可重试状态，留待后续 scan）。
- `app/api/admin/pricing/scan/route.ts`：除新发现的 `detectedKeys` 外，纳入既有处于 `REPROCESSABLE_STATUSES`（`detected` / `failed`）且合法的 `modelKey` 一并去重传入 `maybeTriggerPriceLookup`，同时在 `summary` 中保留原有字段并附加 `toRetry` / `retryKeys`。

### 3.4 `B-05` & `B-24`（`F004`）：Harness Report 碰撞与闸门复位
- `B-24`：重提同一 `gate.id` 时，除 `existing.consumedAt !== null && raisedAt > existing.raisedAt` 外，只要 `(existing.relayedAt !== null || existing.decisionAction !== null)` 且请求明确携带了严格更新的 `gate.raisedAt !== null && gate.raisedAt > existing.raisedAt`，即清空决策、签名、中继及通知时间戳（含 `notifiedAt: null`），防止旧 `decisionSig` 重放自动放行或吞掉审批通知。当请求省略 `raised_at` 或时间未推进时仍维持现状幂等。
- `B-05`：新物化派发用量使用项目作用域 `dispatch:${project.id}:${run.taskId}`。为兼容既有同项目历史事件且不发生跨项目串联，先按 `(deviceId, source, dispatch:${run.taskId})` 查询既有行：仅当既有行 `repoKey === report.repoKey`（或 `repoKey === null && projectId === linked?.id`）时复用旧 key；否则一律写入/更新 `dispatch:${project.id}:${run.taskId}`，并将 `model: null` 回填 `updateMany` 收窄到当前 `repoKey`（或同项目匹配作用域）。

### 3.5 `B-04` & `B-21`（`F005`）：时区一致与事件分页保护
- `app/api/summary/route.ts` 与 `app/api/summary/daily/route.ts` 统一先调 `await getUserTimezone(userId)` 并传入 `getDailySummary(userId, range, tz)`，与 `app/page.tsx` 口径严格一致。
- `app/api/events/route.ts` 通过 `parseEventsTake` 将非有限值、非正数（含 `0` 与负数）收敛至默认 `100`，正整数截断上封顶 `500`。

### 3.6 执行车道与编排
- 采用**快车道**：主上下文 Generator 按 `F001 -> F006` 顺序逐条实现并显式提交；进入 `verifying` 后派发**隔离 Evaluator 子代理**（`F007`），使用 `tokenizer-homepage-repair-20261025` colima profile 启动临时 PostgreSQL 16 容器做双库迁移演练与全部 9 项 P0/P1 真库回归验收，验后销毁容器并停止 profile。全部 commit 留在本机，**未经用户明确授权不执行 `git push`**。

---

## 4. 验收清单

1. L1 全绿：`npm run lint`（0 warning/error）、`npm run verify`、`env -u BACKEND_REVIEW_DB_URL npm test`、`env -u AUTH_SECRET DATABASE_URL=... npm run build`。
2. 迁移演练通过：空库与含重复纯名称 `Project` + 关联 `UsageEvent`/`HarnessProject` 的历史库执行 `npx prisma migrate deploy` 均零报错、零丢行且部分唯一索引生效。
3. 隔离 Evaluator 独立回归测试（含真库探针）100% 覆盖 `B-01`, `B-02`, `B-03`, `B-04`, `B-05`, `B-06`, `B-21`, `B-24`, `B-25` 且全部 `PASS`。
4. 不变量核查：`AGENT_FEATURE_VERSION === 9`、`MIN_AGENT_FEATURE_VERSION === 9`、`LATEST_AGENT_RELEASE.version === "1.6.0"`、未修改 `tests/evaluator/backend-review/*.probe.test.ts`、未触及本机真实 `~/.tokenizer/` 或 `~/.cursor/` 状态。
