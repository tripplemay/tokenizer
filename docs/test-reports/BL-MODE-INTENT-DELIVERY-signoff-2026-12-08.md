# BL-MODE-INTENT-DELIVERY Signoff 2026-12-08

> 状态：**Evaluator 验收全 PASS（待 Orchestrator 归档 `done`）**（`fix_rounds = 0`，L1 全绿；`[L2]` 服务端 Resend 实网邮件投递与生产数据库 `prisma migrate deploy` 待推送部署后按清单核查）
> 触发：独立隔离 Evaluator 对 commit `08e438fd3f9d89af70e6061449f156f7927aa7bc`（`BASE_SHA = 4ec26a3fadd75fd874afb57c36f08a03ac60813f`）完成源码/Diff 审计、新增 shallow-clone 安全对抗探针 `tests/evaluator/bl-mode-intent-delivery.test.ts`（17/17 passed）及全量 L1 复验，F001–F005 全部 PASS。

---

## 变更背景

对齐框架 v1.10.1 [`framework/harness/console-mode.md` §3.5](../../framework/harness/console-mode.md#L287-L313)（投递失败语义：静默丢弃是默认失败模式），解决此前高频提交仓库中 signed mode intent 因 `HEAD` 前移被立即判定为终态 `head_mismatch`、本机无跨轮留痕且控制台签发人无反馈的三段静默断链问题：
1. **Device Agent staging 阶段（F001）**：在文件锁内优先校验消费台账与 `progress.mode_intent` 防重放，允许线性快进且未改 `harness.json` 时同轮直接暂存；将分叉/冲突/脏工作区等可恢复竞态收敛为非终态 `retry`。
2. **有界宽限、跨轮留痕与离线查询（F002）**：实现 5 轮或 15 分钟双封顶宽限、本机 `~/.tokenizer/state.json` 兄弟键 `modeIntentDelivery` 持久化留痕（50 条上限与脱敏），以及 `tokenizer harness --intents [--json]` 零网络只读排查入口。
3. **服务端 `failed` 终态通知（F003, F004）**：新增 `HarnessModeIntent.notifiedAt` 纯增量可空列，复用闸门 Resend 邮件通道与收件人语义实现原子 claim 恰一次 fail-open 通知，并接入 `POST /api/harness/mode-intents/relay`。

---

## 变更功能清单

### F001：`head_mismatch` 临界区快进重求值、瞬态 `retry` 变体与 `consumed_mode_intents` 台账防重放

**Executor：** generator

**文件：**
- `src/cli/harness-mode-intents.ts`（修改）
- `tests/cli/harness-mode-intents.test.ts`（修改）

**改动：**
- `withFileLock(harnessPath, ...)` 内先于 `exactStoredIntent` 校验 `harness.json.project.consumed_mode_intents` 与 `progress.json.mode_intent.intent_id`，命中即返回终态 `{ status: "failed", failureCode: "intent_already_consumed" }`。
- 当 `head !== expected_head_sha` 时执行 `canFastForwardStage`（`git merge-base --is-ancestor` + `git diff --name-only <expected>..<head> -- harness.json`），线性快进且 `harness.json` 未被修改时直接在当前 `HEAD` 暂存提交；分叉、`harness.json` 有变更、`harness_dirty`、`head_unavailable`、`git_status_failed`、`stage_lock_failed` 返回非终态 `{ status: "retry" }`。
- `invalid_signature`、载荷校验失败、`intent_not_yet_valid`、`repo_mismatch`、`intent_already_consumed` 及不可恢复读写/提交失败仍保持终态 `failed`。

**验收标准：**
- [x] `consumed_mode_intents` 台账与 `progress.mode_intent` 检查在 `exactStoredIntent` 之前执行并返回 `intent_already_consumed`
- [x] 无关 commit 快进可同轮直接暂存；触及 `harness.json` / 分叉 / `harness_dirty` 均返回 `status: "retry"` 且不覆写 `harness.json`
- [x] `tests/cli/harness-mode-intents.test.ts`（23/23）与 Evaluator 探针 `tests/evaluator/bl-mode-intent-delivery.test.ts` F001 组（6/6）全绿

---

### F002：5 轮 / 15 分钟有界重试宽限、`state.json` 跨轮持久留痕与 `tokenizer harness --intents`

**Executor：** generator

**文件：**
- `src/cli/harness-mode-intent-trace.ts`（新增）
- `src/cli/config.ts`（修改）
- `src/cli/harness.ts`（修改）
- `src/cli/harness-command.ts`（修改）
- `src/cli/index.ts`（修改）
- `tests/cli/harness.test.ts`（修改）
- `tests/cli/harness-command.test.ts`（修改）

**改动：**
- 新增 `src/cli/harness-mode-intent-trace.ts`：定义 `MODE_INTENT_MAX_RETRY_ATTEMPTS = 5`、`MODE_INTENT_MAX_RETRY_WINDOW_MS = 15 * 60 * 1000`、`MODE_INTENT_TRACE_LIMIT = 50`、`MODE_INTENT_RETRY_STALE_MS = 30 * 60 * 1000`；对 `intentId`、`projectId`、`project`、`repoKey`、`code` 实施控制字符、绝对路径与凭据前缀清洗，零签名/token 落盘。
- `applyHarnessModeIntents` 在宽限期内发 `retryable: true` issue 且不发 `failed` ACK，第 5 次或满 15 分钟后升级发送终态 `failed` ACK（`failureDetail: "retry grace exhausted after <N> attempts"`），且仅在 ACK 发出后清理 `retries` 条目（保留 `failures` 终态记录）；若终态 ACK 网络失败则保留已耗尽计数以便下轮立即重发。
- `state.json` 将 `modeIntentDelivery` 存为顶层兄弟键，`state.harness` 保持严格 7 键快照；清洁轮 `pruneStaleModeIntentRetries` 不擦除 `failures`。
- `tokenizer harness --intents [--json]` 经 `runHarnessCommand` 离线只读输出 trace，不调用 `readConfig` 或 `runHarnessSync`。

**验收标准：**
- [x] 5 轮 / 15 分钟双封顶及网络失败不重置宽限验证通过
- [x] `repoKey` 绝对路径/凭据、控制字符 `intentId`、>50 条环形上限及 `state.harness` 7 键完整度验证通过
- [x] `tokenizer harness --intents [--json]` 离线执行不依赖配置与网络
- [x] `tests/cli/harness.test.ts`（32/32）、`tests/cli/harness-command.test.ts`（5/5）与 Evaluator 探针 F002 组（5/5）全绿

---

### F003：`HarnessModeIntent.notifiedAt` 增量迁移并复用闸门 Resend 通道实现失败终态通知

**Executor：** generator

**文件：**
- `prisma/schema.prisma`（修改）
- `prisma/migrations/20261208100000_harness_mode_intent_notified_at/migration.sql`（新增）
- `src/server/harness-gate-notify.ts`（修改）
- `tests/server/harness-gate-notify.test.ts`（修改）

**改动：**
- `prisma/schema.prisma` 的 `HarnessModeIntent` 新增可空 `notifiedAt DateTime?`；迁移文件仅含 `ALTER TABLE "HarnessModeIntent" ADD COLUMN "notifiedAt" TIMESTAMP(3);`。
- `src/server/harness-gate-notify.ts` 抽出共用 `sendResendEmail`（`AUTH_RESEND_KEY`、`AUTH_EMAIL_FROM`、`AbortSignal.timeout(8_000)`），新增 `renderFailedModeIntentEmail` 与 `notifyFailedModeIntent`，通过 `updateMany({ where: { id, status: "failed", notifiedAt: null } })` 原子 claim，仅当 `claimedId !== null` 且后续发送异常时复位 `notifiedAt: null`，全链路 fail-open 永不抛出。

**验收标准：**
- [x] `migration.sql` 为纯增量可空列且 `prisma validate` 通过
- [x] `AUTH_RESEND_KEY` 缺失不触库/不发网；原子 claim `count=0` 防重发；Resend 500/网络拒绝仅在 claim 成功后复位 `notifiedAt: null`；邮件不含密钥/签名/路径
- [x] `tests/server/harness-gate-notify.test.ts`（14/14）与 Evaluator 探针 F003/F004 组全绿

---

### F004：`POST /api/harness/mode-intents/relay` 接入 `failed` 终态通知并完成全量 L1 验证

**Executor：** generator

**文件：**
- `app/api/harness/mode-intents/relay/route.ts`（修改）
- `tests/server/harness-mode-intents-relay-route.test.ts`（修改）

**改动：**
- `POST /api/harness/mode-intents/relay` 在 `withHarnessRelayIdentity` 事务提交返回 `{ status: 200 }` 且 `ack.status === "failed"` 时，于事务外 `await notifyFailedModeIntent(...)`；`staged`/`applied`/`4xx` 不触发。

**验收标准：**
- [x] 事务外触发顺序（`tx.updateMany` 早于 `notifyFailedModeIntent`）与通知内部异常不影响 HTTP 200 响应验证通过
- [x] `tests/server/harness-mode-intents-relay-route.test.ts`（30/30）全绿

---

### F005：独立隔离 Evaluator 审计、浅克隆安全对抗探针与 L1 复验

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-mode-intent-delivery.test.ts`（新增，17 tests，100% shallow-clone 安全）
- `docs/test-reports/BL-MODE-INTENT-DELIVERY-verdict-2026-12-08.json`（新增）
- `docs/test-reports/BL-MODE-INTENT-DELIVERY-signoff-2026-12-08.md`（新增）

**验收标准：**
- [x] `4ec26a3..08e438f` 全量 diff 审计零 `framework/` 修改、零 `AGENT_FEATURE_VERSION` 变更、纯增量 migration、零路径/密钥/签名泄漏
- [x] shallow-clone 安全探针 `tests/evaluator/bl-mode-intent-delivery.test.ts`（17/17）全绿
- [x] 全量 L1（`lint` / `verify` / `npm test` / `next build`）全部通过，verdict JSON 解析及 schema 校验合法

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `framework/` | 零修改，完全遵守协议基线 |
| `src/shared/agent-feature-version.ts` | 维持 `AGENT_FEATURE_VERSION = 9` / `MIN_AGENT_FEATURE_VERSION = 9` 不变，保持 relay GET/POST 向后兼容 |
| `src/shared/harness-health.ts` | 维持 `HarnessSyncSnapshot` 严格 7 键契约，无污染 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| `head_mismatch` 处理 | 立即终态 `failed` 丢弃 | 线性快进且未改 `harness.json` 时同轮暂存；否则进入 5 轮/15 分钟可重试宽限 |
| 重放防护顺序 | 先查 `exactStoredIntent` 再依赖外部状态 | `withFileLock` 内先查 `consumed_mode_intents` 台账与 `progress.mode_intent`，命中直接返回 `intent_already_consumed` |
| 本机投递留痕 | 无跨轮持久化，`issues` 下轮覆盖 | `state.json` 顶层 `modeIntentDelivery` 持久留痕（上限 50 条）+ `tokenizer harness --intents [--json]` 只读查看 |
| 服务端失败反馈 | 无通知 | `HarnessModeIntent.notifiedAt` 原子 claim 复用 Resend 闸门通道恰一次 fail-open 通知签发人 |
| Vitest 非跳过用例 | 154 files / 1848 tests | 155 files / 1865 tests（含 +17 Evaluator 探针） |

---

## 类型检查 / CI

```text
npx vitest run tests/evaluator/bl-mode-intent-delivery.test.ts
                      -> 1 passed (17/17 tests passed, 2.22s)
npx vitest run tests/cli/harness-mode-intents.test.ts tests/cli/harness.test.ts tests/cli/harness-command.test.ts tests/server/harness-gate-notify.test.ts tests/server/harness-mode-intents-relay-route.test.ts tests/evaluator/bl-mode-intent-delivery.test.ts
                      -> 6 passed (121/121 tests passed, 9.22s)
DATABASE_URL=postgresql://user:pass@localhost:5432/db npx prisma validate
                      -> The schema at prisma/schema.prisma is valid
npm run lint          -> ✔ No ESLint warnings or errors (0 errors, 0 warnings)
npm run verify        -> prisma generate && tsc --noEmit, exit 0
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test
                      -> Test Files: 155 passed | 75 skipped (230)
                      -> Tests:      1865 passed | 221 skipped (2086)
                      -> Duration:   15.39s, exit 0
env -u AUTH_SECRET npm run build
                      -> ✓ Compiled successfully in 9.8s, total 22s, exit 0
```

---

## L2 实测记录

`[L2] 未执行，待部署触发后核查`（本批次在隔离环境完成 L1 验收，未运行 `git push` 或连接生产 Resend/PostgreSQL）：
1. **生产数据库迁移**：部署流水线执行 `prisma migrate deploy` 后确认 `20261208100000_harness_mode_intent_notified_at` 应用成功，`"HarnessModeIntent"."notifiedAt"` 为可空 `TIMESTAMP(3)` 且现有行全部为 `NULL`。
2. **Resend 实网邮件链路**：在具备 `AUTH_RESEND_KEY` 的环境对测试项目投递 1 条 `status: "failed"` ACK，确认签发人收到主题为 `[tokenizer] 模式意图投递失败：...` 的邮件且 `notifiedAt` 非空；重复投递幂等 ACK 不重复发信。

---

## Ops 副作用记录

本批次无数据库 ops（本地仅执行只读 `prisma validate` 与 `prisma generate`，未触达任何共享或生产数据库）。

---

## Harness 说明

本批改动经独立隔离 Evaluator 核验（`fix_rounds = 0`，F001–F005 全部 PASS），产物已落盘至 `tests/evaluator/bl-mode-intent-delivery.test.ts`、`docs/test-reports/BL-MODE-INTENT-DELIVERY-verdict-2026-12-08.json` 与本签收报告；`progress.json` 与 `features.json` 保持原状交由编排者统一更新收口。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2]` 生产 `20261208100000_harness_mode_intent_notified_at` 迁移与 Resend 实网失败通知尚未实测 | low | 部署生产后按 L2 清单抽检 1 次迁移状态与通知链路 |
| S2 | `tests/cli/harness-mode-intents.test.ts`、`tests/cli/harness.test.ts`、`tests/cli/harness-command.test.ts`、`tests/server/harness-gate-notify.test.ts`、`tests/server/harness-mode-intents-relay-route.test.ts` 均为基于临时 git 仓或 Prisma/fetch mock 的 L1 测试，其中 75 个数据库探测文件因未设置 `BACKEND_REVIEW_DB_URL`/`EVAL_PERF_INDEX_DB_URL` 按设计跳过 | low | 已有门控探针约定，非本批次回归 |

---

## Framework Learnings

本批次无 framework learnings
