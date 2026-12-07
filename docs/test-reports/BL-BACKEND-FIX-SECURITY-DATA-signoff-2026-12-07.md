# BL-BACKEND-FIX-SECURITY-DATA Signoff 2026-12-07

> 状态：**Evaluator 独立验收全 PASS**（`fix_rounds=0`，产物留存本地等待 Coordinator 审查与用户明确授权后再 `git push origin main` 部署生产）
> 触发：根据 `BL-BACKEND-REVIEW` 审核报告（`docs/test-reports/backend-code-review-2026-12-07.md`）用户裁决，第一批集中修复全部 **9 项 P0 与服务端/核心数据正确性 P1 缺陷**（`B-01`–`B-06`, `B-21`, `B-24`, `B-25`）。

---

## 变更背景

`BL-BACKEND-REVIEW` 对线上基线 `efa13f5`（审核锁定提交 `fc7becd`）完成全量后端与 Agent 端代码审查并确认 97 项缺陷（1 项 P0、24 项 P1、68 项 P2、4 项 P3）。本批次作为 3 个 P0/P1 修复批次中的第 1 批，聚焦修复 OpenCode streaming 漏单（`B-01`）、用量批量入库边界清洗与项目并发唯一性（`B-02`/`B-03`）、全球定价表防污染/防注入及扫描重试（`B-25`/`B-06`）、Harness 派发用量跨项目碰撞与闸门重提签名重放（`B-05`/`B-24`）、以及汇总接口时区与事件分页上限（`B-04`/`B-21`）。

**本地提交与线上基线对齐声明：**
- 线上生产与 `origin/main` 当前仍停留在 **`efa13f5`**（`BL-GROK-SUPPORT` 已部署基线）。
- 本批次所有实现提交（`bc6c31c`, `03ad319`, `b02be6b`, `f5e5524`, `05e53b1`, `01fceab`）及 Evaluator 测试/报告目前**仅留存本地 `main` 分支**，未执行 `git push`。待用户明确授权推送并部署生产后，触发 `Deploy VPS` 与数据库 `prisma migrate deploy`（含 `20261207000000_unique_name_only_project`）生效。

---

## 变更功能清单

### F001：修复 `B-01` [P0] — OpenCode streaming 与同毫秒游标永久丢数

**Executor：** generator（commit `bc6c31c`）

**文件：**
- `src/cli/cursor.ts`（修改）
- `src/parsers/opencode.ts`（修改）
- `tests/cli/cursor.test.ts`、`tests/parsers/opencode.test.ts`（修改）

**改动：**
- `ParserCursor` 新增可选字段 `opencodeLastTimeUpdated?: number` 与 `opencodeSeenIdsAtWatermark?: string[]`，保持 `emptyCursor()` 返回 `{ files: {}, opencodeLastTimeCreated: 0, claudeParserVersion: 0 }` 向后兼容。
- `parseOpenCodeUsage` 改为按 `coalesce(nullif(m.time_updated, 0), m.time_created) >= cutoff` 查询，且仅在发出有效 tokenized assistant 事件后才推进水位及同毫秒已见 ID 集合；streaming `totalTokens === 0` 与非 `assistant` 行不推进游标。

**验收标准：** PASS — 代码走查 + `bl-backend-fix-security-data.test.ts`（2/2）+ `bl-backend-fix-security-data-db.probe.test.ts` `B-01`（`runOnce()` + SQLite -> `POST /api/usage/events/batch` -> Postgres 全链路覆盖 streaming `total=0` 补采、同毫秒 user/assistant 消息、乱序完成与 legacy cursor 升级）。

---

### F002：修复 `B-02` & `B-03` [P1] — 用量批量入库清洗/行级隔离与 `ensureProject` 并发唯一性

**Executor：** generator（commit `03ad319`）

**文件：**
- `src/shared/usage.ts`、`src/shared/input-sanitization.ts`（修改）
- `app/api/usage/events/batch/route.ts`、`src/server/ingest.ts`（修改）
- `prisma/schema.prisma`、`prisma/migrations/20261207000000_unique_name_only_project/migration.sql`（修改/新增）
- `tests/shared/usage.test.ts`、`tests/server/usage-batch-input.test.ts`、`tests/server/ingest-project.test.ts`（修改/新增）

**改动：**
- `normalizeTokenCount`/`computeTotalTokens` 钳制 Postgres INT4 上限 `2_147_483_647`；`stripNullBytesDeep` 递归剥离对象键与值中 `\u0000`；`sanitizeDeviceForIngest`/`sanitizeUsageEventForIngest` 在 `ensureDevice`/`ensureProject`/`toRow`/`detectAndTrackUnpricedModels` 之前预清洗所有字段。
- `POST /api/usage/events/batch` 捕获畸形 JSON 及缺失/非法 `device`/`events` 返回 400；`ingestUsageEvents` 行级隔离无效 `occurredAt`/非 string 必需字段（计入 `rejected`），将越界/非有限 `costUsd` 安全置 `null`。
- `ensureProject` 修复 `repoKey` 并发 `P2002` 回查、`workspacePath` 分支 `update: {}` 保护规范 `repoKey` 名称、纯名称分支限定 `repoKey: null` 并捕获 `P2002`；迁移 `20261207000000_unique_name_only_project` 先归并存量重复纯名称项目的 `UsageEvent`/`HarnessProject` 外键再建部分唯一索引 `Project_userId_name_nameonly_key`。

**验收标准：** PASS — 双库迁移演练（空库 `eval_clean` 29 迁移 + 含重复纯名称项目的 `eval_dup` 28->29 迁移无损归并、`23505` 唯一约束生效）+ `bl-backend-fix-security-data.test.ts`（2/2）+ `bl-backend-fix-security-data-db.probe.test.ts` `B-02`/`B-03`。

---

### F003：修复 `B-06` & `B-25` [P1] — `ModelPrice` 白名单限流防注入及 `pricing/scan` 重试

**Executor：** generator（commit `b02be6b`）

**文件：**
- `src/shared/model-price.ts`（修改）
- `src/server/pricing/detect.ts`、`src/server/pricing/llm-fallback.ts`、`src/server/pricing/lookup.ts`、`src/server/pricing/trigger.ts`（修改）
- `app/api/admin/pricing/scan/route.ts`（修改）
- `tests/server/model-detect.test.ts`、`tests/server/pricing-hardening.test.ts`（修改/新增）

**改动：**
- 导出 `isValidTrackableModelKey`（`<= 128` 字符且匹配 `^[a-z0-9][a-z0-9._:/-]{0,127}$`）；`detect` 过滤非法 key、使用 `Object.prototype.hasOwnProperty.call` 查静态表、单批 ingest 最多新增 5 条。
- `lookupPriceViaLLM` 校验 key 并使用 `system` 指令与 JSON 编码 `user` 消息（`{"model_id": "..."}`）分离；`runPriceLookups`/`trigger` 限流每轮最多 25 key / 5 次 LLM 调用且超限行保持可重试状态。
- `POST /api/admin/pricing/scan` 纳入既有的 `REPROCESSABLE_STATUSES`（`failed`/`detected`）合法 key 并在 `summary.toRetry` / `summary.retryKeys` 体现。

**验收标准：** PASS — `bl-backend-fix-security-data.test.ts`（3/3）+ `bl-backend-fix-security-data-db.probe.test.ts` `B-06`/`B-25`。

---

### F004：修复 `B-05` & `B-24` [P1] — Harness 派发碰撞隔离与重提闸门复位

**Executor：** generator（commit `f5e5524`）

**文件：**
- `app/api/harness/report/route.ts`（修改）
- `tests/server/harness-dispatch-usage.test.ts`、`tests/server/harness-report-gate-reset.test.ts`（修改/新增）

**改动：**
- `dispatch_usage` 物化默认使用项目作用域 `dispatch:${project.id}:${run.taskId}`，仅当历史 `dispatch:${run.taskId}` 行确属当前 `repoKey`（或 `repoKey: null && projectId === linked.id`）时复用旧 key 不重复计费；`model: null` 回填 `updateMany` 收窄至同项目作用域。
- 重提同 `gate.id` 且已中继（`relayedAt != null`）或已决策（`decisionAction != null`）或已消费（`consumedAt != null`）的闸门，若请求明确携带严格更新的 `raised_at > existing.raisedAt`，即清空决策/签名/中继与 `notifiedAt` 以便重新通知与审批；省略或未推进 `raised_at` 且 `consumedAt == null` 时保持幂等签名。

**验收标准：** PASS — `bl-backend-fix-security-data-db.probe.test.ts` `B-05`（双项目同 `taskId` + legacy 复用 + 隔离回填）与 `B-24`（完整 `runHarnessSync` -> human approve -> relay -> re-raise + Resend 邮件通知全链路验证）。

---

### F005：修复 `B-04` & `B-21` [P1] — `/api/summary*` 用户时区与 `/api/events` `take` 钳制

**Executor：** generator（commit `05e53b1`）

**文件：**
- `app/api/summary/route.ts`、`app/api/summary/daily/route.ts`、`app/api/events/route.ts`（修改）
- `tests/server/summary-events-routes.test.ts`（新增）

**改动：**
- `GET /api/summary` 与 `GET /api/summary/daily` 统一通过 `await getUserTimezone(userId)` 传入 `getDailySummary(userId, range, tz)`。
- `GET /api/events` 通过 `parseEventsTake` 将缺失、非有限或 `<= 0` 的 `take` 收敛为默认 `100`，正整数截断并封顶 `500`。

**验收标准：** PASS — `bl-backend-fix-security-data-db.probe.test.ts` `B-04`（`America/Los_Angeles` 跨 UTC 日界线对齐）与 `B-21`（`-500000`/`-2`/`0`/`abc`/`99999` 分页上限与倒序验证）。

---

### F006：全量 L1 验证与状态切换（`building -> verifying`）

**Executor：** generator（commit `01fceab`）

**验收标准：** PASS — `AGENT_FEATURE_VERSION=9`、`MIN_AGENT_FEATURE_VERSION=9`、`LATEST_AGENT_RELEASE.version === "1.6.0"` 未变更，`tests/evaluator/backend-review/` 未改动，全量 L1 通过。

---

### F007：独立隔离 Evaluator 真库迁移演练与 9 项 P0/P1 回归验收

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-backend-fix-security-data.test.ts`（新增，8 tests）
- `tests/evaluator/bl-backend-fix-security-data-db.probe.test.ts`（新增，9 real-Postgres probes，`EVAL_SECURITY_DATA_DB_URL` 门控）
- `docs/test-reports/BL-BACKEND-FIX-SECURITY-DATA-verdict.json`（新增）
- `docs/test-reports/BL-BACKEND-FIX-SECURITY-DATA-signoff-2026-12-07.md`（本文件）

**验收标准：** PASS — 见下方实测记录与 L1 结果。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `B-07`..`B-20`, `B-22`, `B-23` 与 P2/P3 | 均已按规划分批留待批次 2（`BL-BACKEND-FIX-PERF-INDEX`）、批次 3（`BL-BACKEND-FIX-AGENT-RELIABILITY`）及后续按需处理 |
| `src/shared/agent-feature-version.ts` 与 `src/shared/agent-releases.json` | 按 spec 保持 `9` 与 `1.6.0` 不变，留待批次 3 统一发版升级 |
| `tests/evaluator/backend-review/*.probe.test.ts` | 保持 `BL-BACKEND-REVIEW` 历史归档只读未改动 |

---

## 预期影响

| 项目 | 改动前（`efa13f5`） | 改动后（本地 `main`） |
|---|---|---|
| OpenCode streaming 回合 | `time_created` 严格递增推进游标导致永久丢数 | `coalesce(nullif(time_updated,0), time_created) >=` + 水位已见集，零漏单 |
| `POST /api/usage/events/batch` | 单条脏数据或 NUL 键拖垮整批 25 条队列 | 400 边界拦截 + 行级隔离 + INT4/Decimal/NUL 全清洗 |
| `Project` 纯名称并发 | 并发建重复行、覆盖 `repoKey` 规范名称、`P2002` 丢 `projectId` | 部分唯一索引 + 无损归并迁移 + 并发 `P2002` 回查 |
| 定价检测与 `scan` | 非管理员模型注入污染全局表；`failed`/`detected` 永不重试 | 白名单/限流/JSON 分离防注入 + `scan` 纳入 `failed`/`detected` 重试 |
| Harness 上报 control-plane | 跨项目 `dispatch:<taskId>` 碰撞；未消费重提闸门重放旧 `decisionSig` | 按项目隔离 `dispatch:<projectId>:<taskId>`；严格更新 `raisedAt` 复位闸门 |
| 读接口 `/api/summary*` & `/api/events` | 强制 `Asia/Shanghai`；`take=-N` 绕过 500 上限 | 读取 `User.timezone`；`take` 收敛至 `[1, 500]`（默认 `100`） |

---

## 类型检查 / CI

```text
npm run lint -> ✔ No ESLint warnings or errors (exit 0)
npm run verify -> Generated Prisma Client (v5.22.0), tsc --noEmit 0 errors (exit 0)
npx vitest run tests/evaluator/bl-backend-fix-security-data.test.ts -> Test Files 1 passed (1), Tests 8 passed (8) (exit 0)
env -u BACKEND_REVIEW_DB_URL -u EVAL_SECURITY_DATA_DB_URL npm test -> Test Files 122 passed | 74 skipped (196), Tests 1594 passed | 213 skipped (1807) (exit 0)
env -u AUTH_SECRET DATABASE_URL=postgresql://tokenizer:tokenizer@localhost:5432/tokenizer npm run build -> Next.js 15.5.18 Compiled successfully in 6.8s, Generating static pages (6/6) (exit 0)
gh run list --limit 1 --branch main -> X  test(BL-GROK-SUPPORT): F008 complete independent verification and sign off batch  Deploy VPS  main  push  4768138... (Windows install-agent-lifecycle 既有失败；Linux Verify/Deploy 正常)
```

---

## L2 实测记录（v0.9.9）

> 本批次产品代码**尚未推远端及部署生产**（线上运行 `efa13f5`），因此生产 L2 实测为 `N/A（待授权 push + Deploy VPS 后执行）`；全部 9 项缺陷均已在本地临时 PostgreSQL 16.16（`eval-security-data-pg`，端口 `55461`）完成迁移演练与端到端真库实测：

| 项 | 证据 |
|---|---|
| Staging/Prod `git_sha` vs 本地 `HEAD` | 线上仍为 `efa13f5`；本批次代码仅提交在本地 `main`，待用户授权推送并部署。 |
| 干净库迁移演练（`eval_clean`） | `DATABASE_URL=postgresql://evaluser:evalpass@127.0.0.1:55461/eval_clean npx prisma migrate deploy` -> 29 个迁移（含 `20261207000000_unique_name_only_project`）零错误应用。 |
| 重复数据迁移演练（`eval_dup`） | 先应用前 28 个迁移，写入 `dup-u1` 3 条重复纯名称 `Project`（`prj-old`/`prj-mid`/`prj-new`）、`UsageEvent`（`ue-1..3`）与 `HarnessProject`（`hp-old`/`hp-new`）及跨租户/含 `workspacePath` 对照行，再执行 `npx prisma migrate deploy` -> 自动归并至 `prj-old`，`UsageEvent`/`HarnessProject` 100% 重指向（0 null/丢链），插入重复纯名称行触发 `ERROR: 23505: duplicate key value violates unique constraint "Project_userId_name_nameonly_key"`。 |
| 真库 9 项 P0/P1 探针 | `EVAL_SECURITY_DATA_DB_URL=... DATABASE_URL=... npx vitest run tests/evaluator/bl-backend-fix-security-data-db.probe.test.ts` -> **9/9 passed**（覆盖 `B-01`..`B-06`, `B-21`, `B-24`, `B-25`）；验后 `eval_clean` 残留测试行计数为 `0`，容器 `eval-security-data-pg` 已销毁，`colima stop -p tokenizer-homepage-repair-20261025` 已停止。 |

---

## Ops 副作用记录（v0.9.9）

本批次无生产/Staging 数据库 ops（全部迁移与探针均在本地临时 PostgreSQL 16 容器 `eval-security-data-pg` 执行并在验后销毁，无生产状态变更）。

---

## Harness 说明

本批改动经 Harness 状态机完整流程（`planning → building → verifying → done`）交付，首轮 `verifying` 全部 PASS（`fix_rounds=0`）。`progress.json` 已设为 `status: "done"`，signoff 路径已填入 `docs.signoff`。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | 本批次所有修复（含 `20261207000000_unique_name_only_project` 迁移）仅留存本地 `main`，线上仍运行 `efa13f5` | medium | 待用户明确授权后 `git push origin main` 并触发 `Deploy VPS`（自动执行 `prisma migrate deploy` 对存量重复纯名称项目去重），随后按需做线上冒烟。 |
| S2 | `B-01` 本机 Agent 修复已合入源码，但按 spec `AGENT_FEATURE_VERSION` 维持 `9`、Release 维持 `1.6.0`，未主动提醒线上旧版常驻 Agent 升级 | low | 待批次 3（`BL-BACKEND-FIX-AGENT-RELIABILITY`）连同 Agent 端 P1 修复一并发布新 Agent Release 并评估版本升级提示。 |
| S3 | `BL-BACKEND-REVIEW` 其余 P1（批次 2 性能索引 + 批次 3 Agent 可靠性）及 P2/P3 尚未修复 | medium | 按 `backlog.json` 顺序推进 `BL-BACKEND-FIX-PERF-INDEX` 与 `BL-BACKEND-FIX-AGENT-RELIABILITY`。 |

---

## Framework Learnings

本批次无 framework learnings。
