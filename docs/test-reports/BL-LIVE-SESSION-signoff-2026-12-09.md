# BL-LIVE-SESSION Signoff 2026-12-09

> 状态：**已验收通过（verifying/reverifying R1 PASS，待编排者收口 `done`）**（`fix_rounds = 1`，0 blocking defects；`[L2]` 待人工推仓部署后核查）
> 触发：独立隔离 Evaluator 完成 `82d7924`（Fix Round 1）复验、基线 `089ee76632fc8337a4aeb70f86c45b2849dd0fe9..82d79242987d73834e07017bde2a6b9002860f8d` 架构与隐私红线审计、真实 `postgres:16-alpine` 容器迁移/级联/零漂移验证、扩展 `tests/evaluator/bl-live-session.test.ts`（50/50 passed）与全部 4 项 L1 门禁复验，`F001`–`F005` 全部 PASS。

---

## 变更背景

兑现 `console-mode.md` §7 P3 实时会话观测能力：在不引入原始 CLI 日志 tail（保持 `console-mode.md` §6 隐私红线）与不修改既有 `/api/harness/report` 契约的前提下，交付本地默认关闭、显式 opt-in 的 Agent 结构化会话事件上报（6 类非重叠事件）、服务端环形缓冲表（`HarnessSessionEvent`，200 条/项目 + 14 天保留）与 `POST /api/harness/session-events`、详情页 `/harness/[id]?view=live` 合并时间线与三态 LIVE 徽章，以及 `AGENT_FEATURE_VERSION` `9 -> 10`（`MIN_AGENT_FEATURE_VERSION = 9`）与 `1.8.0` 发布账本。

---

## 变更功能清单

### F001：共享契约、Agent 侧会话事件派生上报引擎与 CLI 开关（默认关闭）

**Executor：** generator（R1 `82d7924` 修复 D1）

**文件：**
- `src/shared/harness-live.ts`（新增，`HARNESS_LIVE_EVENT_KINDS` 6 类事件、20 条/项目与 256/64 字符上限、`sanitizeLiveEventDetail` / `sanitizeLiveEventValue`、`classifyLiveSessionState`、`mergeLiveTimeline`）
- `src/shared/harness-health.ts`（修改，`HARNESS_SYNC_OPERATIONS` 追加 `"live_session"`）
- `src/cli/harness-live.ts`、`src/cli/config.ts`、`src/cli/harness.ts`、`src/cli/index.ts`、`src/cli/harness-command.ts`（opt-in 开关、游标、`--live-session` / `--no-live-session`、`harness --live`）

**验收标准：**
- [x] `liveSession` 缺失或 `enabled: false` 时零网络请求（实跑 `runHarnessSync` 零 `/api/harness/session-events` 调用）
- [x] 仅派生 6 类非重叠白名单事件（不重复存储 `status_change`），UTC `Z` 时间戳
- [x] 单项目 ≤20 条、detail ≤256 / value ≤64，凭据（含 `github_pat_...` / `ghp_` / `sk-` / `Bearer` / `Basic` / `AKIA` / `xoxb-` / 私钥）、原始通道（`stdout:`/`stderr:`/`logs:`/`env:`）、本地路径及 `\u0000` 均置 `null`
- [x] 端点 404 静默降级记入 `live_session` issue，不阻塞 report/mode_intent/relay，`--status` JSON 契约不变

---

### F002：服务端 `HarnessSessionEvent` 环形缓冲表与 `POST /api/harness/session-events` 端点

**Executor：** generator（R1 `82d7924` 修复 D1 & D2）

**文件：**
- `prisma/schema.prisma`、`prisma/migrations/20261209100000_add_harness_session_events/migration.sql`（纯增量 `HarnessProject.liveSessionAt` 与 `HarnessSessionEvent`）
- `src/server/harness-session-events.ts`、`app/api/harness/session-events/route.ts`、`src/server/harness-mode-intent-api.ts`

**验收标准：**
- [x] 401（无/无效 Bearer）、409 `agent_upgrade_required`（缺失或 `fv < 10`）、413 `payload_too_large`（`> 64 KB`）、400 `unknown_field` / `invalid_event_kind` / `sensitive_summary_data`（含 `github_pat_` 与 `\u0000`）
- [x] `(harnessProjectId, seq)` `skipDuplicates` 幂等、200 条/项目淘汰最小 `seq`、14 天保留清理、空事件 `events: []` keepalive 刷新 `liveSessionAt`、跨租户隔离

---

### F003：详情页 Live Tab（`/harness/[id]?view=live`）、三态 LIVE 徽章与双语 i18n

**Executor：** generator

**文件：**
- `src/server/harness-detail.ts`（新增 `liveSessionAt` 与 `sessionEvents` `take: 50`，scoped `where: { userId }`）
- `app/harness/[id]/page.tsx`、`app/harness/[id]/views.tsx`（新增 `view=live` 与 `LiveView`）
- `messages/en.json`、`messages/zh-CN.json`（新增对称 `harness.detail.live.*` 等键）

**验收标准：**
- [x] `LiveView` 区分 `upgrade_required`（`fv < 10`）、`not_enabled`（`>= 10` 且 `liveSessionAt=null`）、`live`（≤3m）与 `idle`（>3m）
- [x] 合并 `sessionEvents` 与 `HarnessTransition` 按 `occurredAt` 降序渲染，经用户 `timezone` 格式化
- [x] `en.json` 与 `zh-CN.json` 键集合 100% 对称

---

### F004：能力版本推进（`fv 9->10`, `MIN=9`）、`1.8.0` 发布账本与全量 L1

**Executor：** generator

**文件：**
- `src/shared/agent-feature-version.ts`（`AGENT_FEATURE_VERSION=10`、`MIN_AGENT_FEATURE_VERSION=9`、`MIN_LIVE_SESSION_AGENT_FEATURE_VERSION=10`）
- `src/shared/agent-releases.json`（追加 `1.8.0`，`released_on: "2026-12-09"`，双语 highlights 各 3 条）
- `tests/server/agent-version.test.ts` 与 10 个历史 `tests/evaluator/*.test.ts`（`>= 9` 校准）

**验收标准：**
- [x] `AGENT_FEATURE_VERSION === 10`、`MIN_AGENT_FEATURE_VERSION === 9`、`isDeviceOutdated(9) === false`、`isDeviceOutdated(8) === true`
- [x] `agent-releases.json` 末项 `1.8.0` 双语 highlights 对称（3/3）

---

### F005：独立 Evaluator 隐私红线与防注入审计（含 R1 复验、迁移核查与全量 L1）

**Executor：** evaluator

**质检产物：**
- `tests/evaluator/bl-live-session.test.ts`（50/50 passed；100% shallow-clone & CRLF 安全）
- `docs/test-cases/BL-LIVE-SESSION-privacy-audit.md`（R0 发现 D1/D2；R1 复验全 PASS）
- `docs/test-reports/BL-LIVE-SESSION-verdict-2026-12-09.json`（`fix_round: 1`，已通过 schema 校验）
- `docs/test-reports/BL-LIVE-SESSION-signoff-2026-12-09.md`（本报告）

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `framework/**` | 零改动（`git diff --name-only 089ee766..HEAD -- framework/` 为空） |
| `app/api/harness/report/**` | 零改动，既有 report 白名单完全冻结 |
| 历史 `prisma/migrations/**` | 零篡改，仅新增纯增量 `20261209100000_add_harness_session_events/migration.sql` |
| 控制台下发开关 | 零下行配置通道，遵守 `console-mode.md` §8 红线 1 |

---

## 真实 Postgres 16 迁移验证实录

使用临时 `postgres:16-alpine` 容器 `eval-live-session-pg`（端口 `55433`；验证完成后已执行 `docker rm -f eval-live-session-pg` 销毁，无残留容器或端口）：

```text
DATABASE_URL="postgresql://tokenizer:tokenizer@127.0.0.1:55433/tokenizer" npx prisma migrate deploy
-> 50 migrations found in prisma/migrations
-> Applying migration `20261209100000_add_harness_session_events`
-> All migrations have been successfully applied.

npx prisma migrate diff --from-url "$DB_URL" --to-schema-datamodel prisma/schema.prisma --exit-code
-> No difference detected. (exit 0)

pg_indexes(HarnessSessionEvent):
-> HarnessSessionEvent_pkey (id)
-> HarnessSessionEvent_harnessProjectId_seq_key UNIQUE ("harnessProjectId", seq)
-> HarnessSessionEvent_harnessProjectId_occurredAt_idx ("harnessProjectId", "occurredAt")
-> HarnessSessionEvent_userId_idx ("userId")

FK ON DELETE CASCADE:
-> ON CONFLICT ("harnessProjectId", seq) DO NOTHING -> INSERT 0 0
-> DELETE FROM "HarnessProject" WHERE id = 'hp1' -> DELETE 1 (ev1 cascaded, ev2 remains)
-> DELETE FROM "User" WHERE id = 'u2' -> DELETE 1 (ev2 cascaded, remaining_events = 0)
```

---

## 类型检查 / CI / L1 全量复验（R1 最终实测）

```text
npx vitest run tests/evaluator/bl-live-session.test.ts
  -> Test Files: 1 passed (1)
  -> Tests:      50 passed (50)
  -> Duration:   972ms (exit 0)

npm run lint
  -> ✔ No ESLint warnings or errors (0 errors, 0 warnings, exit 0)

npm run verify
  -> prisma generate (109ms) && tsc --noEmit (exit 0)

env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test
  -> Test Files: 169 passed | 75 skipped (244)
  -> Tests:      2016 passed | 221 skipped (2237)
  -> Duration:   15.92s (exit 0)

env -u AUTH_SECRET npm run build
  -> prisma generate (108ms) && ✓ Compiled successfully in 2.6s
  -> ✓ Linting and checking validity of types
  -> ✓ Generating static pages (7/7)
  -> exit 0
```

---

## L2 实测记录

`[L2] 未执行，待用户显式授权推送 main 后在生产环境核查`（本仓库 `push main = 部署生产`，Evaluator 严禁运行 `git push`）。部署后建议核查：
1. VPS 部署日志确认 `npx prisma migrate deploy` 应用 `20261209100000_add_harness_session_events`；
2. 登录控制台访问 `/harness/[id]?view=live` 验证未开启态与升级引导展示，并确认旧 `fv=9` 设备不出现全局升级警告。

---

## Ops 副作用记录

本批次在生产/Staging 库无 ops 操作（临时演练容器 `eval-live-session-pg` 已通过 `docker rm -f eval-live-session-pg` 彻底销毁）。

---

## Harness 说明

本批改动经 Triad Workflow 流程（`planning` → `building` → `verifying (R0 FAIL: D1/D2)` → `fixing (82d7924)` → `verifying (R1 PASS)`）完成，独立隔离 Evaluator 复验全部 PASS（`fix_rounds = 1`）。依据角色边界，Evaluator 未修改产品代码、`progress.json` 或 `features.json`，由编排者依据本 signoff 与 verdict JSON 完成 `status: "done"` 与 `docs.signoff` 收口。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2]` 生产环境尚未推送部署；`v2` 原始日志 tail 需满足 `docs/specs/BL-LIVE-SESSION-spec.md` §1 全部 4 条前置义务方可立项 | low | 由用户授权推仓后观察线上 `/harness/[id]?view=live` 渲染；v2 原始日志需求单独立项 |

---

## Framework Learnings

### 新规律
- 凭据正则须与现代托管平台前缀同步（如 GitHub fine-grained PAT `github_pat_` 与 classic `ghp_`，以及控制字符 `\u0000` 在 Postgres UTF-8 写入前的 400 拦截）；Evaluator 对抗探针在 R0 成功拦截并经 R1 回归测试固化。
  - 来源：`BL-LIVE-SESSION` F001/F002 R0 对抗探针发现 D1 & D2
  - 建议写入：`framework/patterns/testing-env-patterns.md` 或安全清洗模式沉淀
