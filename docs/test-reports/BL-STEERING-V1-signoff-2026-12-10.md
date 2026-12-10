# BL-STEERING-V1 Signoff 2026-12-10

> 状态：**Evaluator 独立验收全部 PASS（5/5，`fix_rounds=0`）**
> 触发：`BL-STEERING-V1`（跨仓 `harness-template v1.11.0` + `tokenizer fv 10→11` / Agent `v1.9.0`）进入 `verifying`，独立 Evaluator 完成跨仓边界与字节一致审计、临时 `postgres:16-alpine` 迁移与级联验证、Node × OpenSSL 跨语言 Ed25519 往返验签与 fail-closed 负向探针、`gate-arbiter.workflow.js` 实时探针、对抗回归套件编写及两仓全量 L1 复验。

---

## 变更背景

为自主编排工作流新增第三条签名下行通道 **`.claude/console/steering.json`**（`pause` / `cancel` / `note`），使控制台在不直接修改 `progress.json.status`、`features.json`、`autonomy-policy.json` 或代创建 git commit 的前提下，向运行中的本机代理转达受签名的停机或建议指令，同时保持 `MIN_AGENT_FEATURE_VERSION = 9` 存量兼容，并将控制台签发门控到 `MIN_STEERING_AGENT_FEATURE_VERSION = 11`（Agent `v1.9.0`）。

---

## 变更功能清单

### F001：`harness-template` 落地签名任务指令契约、`validate-steering`、`autodrive` halt 消费与 golden fixtures 并本地发版 `v1.11.0`

**Executor：** generator

**仓库与提交：** `/Volumes/ORICO/project/harness-template` @ `bd2c889`（`tag: v1.11.0`，零 push）

**验收结论：** **PASS** — `VERSION` 为 `1.11.0`、本地标签 `v1.11.0` 指向 `bd2c889`、`CHANGELOG.md` 与 `harness/framework-releases.json` 同步记录 `1.11.0`；`steering.schema.json`、`validate-steering.sh`、`test-steering.py`、`gate-arbiter.workflow.js`、`test-gate-arbiter.mjs`、`autodrive/SKILL.md`、`settings.json`、`console-mode.md`（§3.6 / §4 / §8.1）及 `contract-fixtures/steering/{valid,invalid}` 全部就位；`harness-template` 全量脚本（`test-steering` 7 OK、`test-pending-gate` 3 OK、`test-mode-intent` 71/71 ok、`test-gate-arbiter` 13/13、`release-contract` 12 OK、`contract-fixtures` 8 OK、`consume-mode-intent-ledger` 3 OK、`vm-kimi-l2-probe` 20 OK、13 个 `dispatch/test-*.py` 全部 OK）全绿。

### F002：`tokenizer` sync 至 `v1.11.0`、新增 `HarnessSteeringDirective` 迁移与签发/撤销/relay API

**Executor：** generator

**仓库与提交：** `/Users/yixingzhou/project/tokenizer` @ `258c65fa`

**验收结论：** **PASS** — `framework/VERSION == 1.11.0`，`bash .claude/harness.sh verify` 通过（233 文件一致 + 1 既有本地 `codex.json`），两仓 10 份同步模板与文档字节级 100% 一致，`.gitignore` 已忽略 `.claude/console/steering.json`。临时 `postgres:16-alpine` 容器实测 52 个迁移全部应用、`prisma migrate diff --exit-code` 为 `0`、`HarnessProject` 删除级联清理 `HarnessSteeringDirective`（1→0）；`src/shared/harness-steering.ts`、`app/api/harness/steering/route.ts`（`GET`/`POST`/`DELETE`）与 `app/api/harness/steering/relay/route.ts`（`GET`/`POST` 使用 `withHarnessRelayIdentity`）逻辑完整且通过契约/API 单测。

### F003：Agent 同步第 5 步落地 `steering.json`、`fv 10→11`（保持 `MIN=9`）并发布 Agent `v1.9.0`

**Executor：** generator

**仓库与提交：** `/Users/yixingzhou/project/tokenizer` @ `19eadff4`

**验收结论：** **PASS** — `AGENT_FEATURE_VERSION = 11`、`MIN_AGENT_FEATURE_VERSION = 9`（未抬高）、`MIN_STEERING_AGENT_FEATURE_VERSION = 11`；`agent-releases.json` 新增 `1.9.0`（`agent_feature_version: 11`）；`HARNESS_SYNC_OPERATIONS` 含 `"steering"`；`src/cli/harness-steering.ts` 严格遵守 advisory-only 隔离（仅读取 `discoverHarnessRepos`，仅以 `0600` + `fsync` + `O_NOFOLLOW` 原子写入 `.claude/console/steering.json`，撤销/过期时删除，绝不写 `progress.json` / `features.json` / `autonomy-policy.json` 或创建 git commit），并已接入 `harness.ts` Step 5、`harness-command.ts` 与 `index.ts`（`--steering`）。

### F004：Web UI 落地 `SteeringPanel`、Activity/Live 时间线融合、双语 i18n 并通过全量 L1 门禁

**Executor：** generator

**仓库与提交：** `/Users/yixingzhou/project/tokenizer` @ `ad329b93`

**验收结论：** **PASS** — `harness-detail.ts` 查询 `steeringDirectives` 与 `device.agentFeatureVersion`；`mergeLiveTimeline` 兼容历史 2/3 参调用并在第 3/4 参融合 `steeringDirectives`（含凭证/敏感文本脱敏）；`app/harness/[id]/steering-panel.tsx` 精确按 `signingKeyReady` 与 `MIN_STEERING_AGENT_FEATURE_VERSION = 11` 门控签发；`messages/{en,zh-CN}.json` 100% 键对称，`pickClientMessages` 透传 `harness.steering`；`next build` 顺利编出 `/harness/[id]` 与 `/api/harness/steering{,/relay}`。

### F005：独立 Evaluator 跨仓实证（Postgres 16 迁移 + Node×OpenSSL 验签 + `gate-arbiter` 探针）并本地收口

**Executor：** evaluator

**新建验收产物：**
- `tests/evaluator/bl-steering-v1.test.ts`（新增，8/8 PASS，shallow-clone & CRLF 安全）
- `docs/test-cases/BL-STEERING-V1-audit.md`（新增）
- `docs/test-reports/BL-STEERING-V1-verdict-2026-12-10.json`（新增）
- `docs/test-reports/BL-STEERING-V1-signoff-2026-12-10.md`（新增）

**验收结论：** **PASS** — 完成全部 5 项独立实证与两仓全量重验，无任何阻断缺陷（blocking defects: `[]`）。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `MIN_AGENT_FEATURE_VERSION` | 保持 `9` 不变，存量 `fv=9`/`fv=10` 设备不受强制升级阻断 |
| 历史迁移文件 | `prisma/migrations/` 下前 51 个迁移零改动，仅纯增量新增 `20261210000000_add_harness_steering_directive` |
| 远程仓库（`origin/main`） | 两仓均保持零 `git push`（待用户确认后统一推送） |

---

## 类型检查 / CI / L1 全量复验

```text
harness-template (v1.11.0 / bd2c889):
  test-steering.py                     -> 7 tests OK
  test-pending-gate.py                 -> 3 tests OK
  test-mode-intent.py                  -> 71/71 ok
  test-gate-arbiter.mjs                -> 13/13 passed
  validate-framework-release-contract  -> ok
  test-framework-release-contract.py   -> 12 tests OK
  validate-contract-fixtures.py        -> ok
  test-contract-fixtures.py            -> 8 tests OK
  test-consume-mode-intent-ledger.py   -> 3 tests OK
  test-vm-kimi-l2-probe.py             -> 20 tests OK
  dispatch/test-*.py (13 suites)       -> all 13 PASS (exit 0; test-lifecycle 58 ran / 2 skipped)

tokenizer (after adding tests/evaluator/bl-steering-v1.test.ts):
  npm run lint                         -> 0 warnings, 0 errors (exit 0)
  npm run verify                       -> prisma generate && tsc --noEmit (exit 0)
  CONTRACT_FIXTURES_DIR=... npm test   -> 183 passed | 72 skipped (255) files, 2093 passed | 215 skipped (2308) tests (exit 0)
  env -u AUTH_SECRET npm run build     -> prisma generate && next build PASS (7/7 static pages, exit 0)
```

---

## L2 实测记录

| 项 | 证据 |
|---|---|
| 真实数据库迁移与级联（`postgres:16-alpine` 本地临时容器） | `eval-steering-pg16-*` 实测 52 迁移全量 `migrate deploy`、`prisma migrate diff --exit-code` 返回 `0`、`User`/`Device`/`HarnessProject`/`HarnessSteeringDirective` 写入及删除 `HarnessProject` 级联删除（`1 -> 0`），验证后容器已自动销毁。 |
| 生产/Staging 部署 L2 | `[L2]` 按批次约束本轮纯本地验收、零 `git push`；线上部署与端到端实网回流待用户确认统一推送后执行。 |

---

## Ops 副作用记录

本批次无生产/Staging 数据库 ops（所有 SQL 实测均在临时 `postgres:16-alpine` 容器内执行并已销毁）。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | 本批次两仓均尚未 `git push origin main`（按 spec §Deployment Constraint 要求等待用户确认后统一推送发布） | low | 由编排者本地收口 `done` 后，待用户指令统一推送 `harness-template`（含 tag `v1.11.0`）与 `tokenizer` `main` |

---

## Framework Learnings

本批次无 framework learnings。
