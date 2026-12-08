# BL-CI-SIGTERM-HYGIENE Signoff 2026-12-08

> 状态：**已验收通过（done）**（`fix_rounds = 0`，10/10 轮 SIGTERM 压测与全量 L1 门禁全部通过；`[L2] 未执行，待推送 main 后由 GitHub Actions Verify 自动实测确认`）
> 触发：独立隔离上下文 Evaluator 完成 `047c062573ff5d08ca476d9eeb8284ce1ddde440..8aa7aad` 全量改动审计、新增 shallow-clone 安全测试 `tests/evaluator/bl-ci-sigterm-hygiene.test.ts`（11/11 passed）、10 轮连续 SIGTERM 压测（10/10 passed）与全量 L1 复验，F001–F005 全部 PASS。

---

## 变更背景

本批次整合 `backlog.json` 中 4 项零数据库迁移、零 Agent 协议变更的高 ROI 稳固与历史微债清理需求：

1. **F001（`BL-CI-SIGTERM-FLAKE`）**：根治 `tests/cli/agent-lifecycle.test.ts` 中 `releases the lock when the running agent receives SIGTERM` 在 CI Linux 上的偶发失败（双因：`tsx` CLI 包装器 `relaySignalToChild` 30ms 超时强杀 `SIGKILL`，以及 `src/cli/agent.ts` 信号处理器注册晚于 `acquireAgentLock()`）。
2. **F002（`BL-DEAD-FONTS-COMPONENT`）**：彻底删除全仓零引用且指向不存在目录 `public/fonts/dm-sans/` 的死组件 `src/Fonts.tsx`。
3. **F003（`BL-ENROLL-SUCCESS-PREDICATE`）**：将设备注册成功判据与 `deviceName` 解耦（仅认 `usedById`），避免设备已入库但无显示名时前端超时假失败，并清理 `tests/shared/enrollment-status.test.ts` 恒真断言。
4. **F004（`BL-GATE-SIG-ECHO-REVIEW`）**：撤除 `POST /api/harness/gates` 200 响应体中产品侧未消费的 `sig` 回显，维持设备 token 鉴权的 `GET /api/harness/decisions` 为唯一 `decisionSig` 中继通道，并同步迁移 5 处测试断言。

---

## 变更功能清单

### F001：根治 `agent-lifecycle` SIGTERM 锁释放 CI Flake（`BL-CI-SIGTERM-FLAKE`）

**Executor：** generator

**文件：**
- `src/cli/agent.ts`（修改）
- `tests/cli/agent-lifecycle.test.ts`（修改）

**改动：**
- `src/cli/agent.ts`：`runAgent` 接收可选 `lockPath?: string`，在进入 `try` / 调用 `acquireAgentLock()` **之前**注册 `SIGINT` / `SIGTERM` / `SIGBREAK` / `SIGHUP` 处理器；`shutdown` 仅在 `agentLock` 已持有时将 `state.json` 置为 `"stopped"` 并释放锁后 `process.exit(0)`；`acquireAgentLock()` 返回后若期间已触发终止信号则立即释放锁并返回；`finally` 保证无论加锁成功或抛错均卸载全部 4 路监听器并释放锁。
- `tests/cli/agent-lifecycle.test.ts`：两处 CLI 子进程启动切换为 `node --import tsx src/cli/index.ts`（对齐 `bin/tokenizer`），严格断言 `lock.pid === agent.pid`、退出 `{ code: 0, signal: null }`、`agent.lock` 已删除且 `state.agent.status === "stopped"`，并新增锁冲突不泄漏信号监听器单测。

**验收标准：**
- [x] `runAgent` 在 `acquireAgentLock` 之前完成 4 路信号处理器安装，加锁失败/加锁前终止不覆写 `state.json` 且不泄漏监听器
- [x] `tests/cli/agent-lifecycle.test.ts` 全切至 `node --import tsx`（无 `tsx/dist/cli.mjs`）
- [x] Evaluator 实测连续 10 轮 `npx vitest run tests/cli/agent-lifecycle.test.ts`：10/10 PASS（每轮 7/7 tests）

---

### F002：删除死组件 `src/Fonts.tsx`（`BL-DEAD-FONTS-COMPONENT`）

**Executor：** generator

**文件：**
- `src/Fonts.tsx`（删除）

**改动：**
`git rm` 删除死组件 `src/Fonts.tsx`。

**验收标准：**
- [x] `src/Fonts.tsx` 已删除
- [x] `rg -n "Fonts|dm-sans|DMSans" src/ app/ tests/` 零代码引用
- [x] `npm run verify` 与 `npm run lint` 零错误零警告

---

### F003：解耦设备注册成功判据与 `deviceName` 并清理恒真断言（`BL-ENROLL-SUCCESS-PREDICATE`）

**Executor：** generator

**文件：**
- `src/shared/enrollment-status.ts`（修改）
- `app/_components/enroll-flow-card.tsx`（修改）
- `tests/shared/enrollment-status.test.ts`（修改）

**改动：**
新增 `ClaimedEnrollmentDevice`、`resolveClaimedEnrollment`（仅认 `isEnrollmentClaimed(status)`，空白或缺失 `deviceName` 归一化为 `null`）与 `formatEnrollmentSuccessHeading`（有名称返回 `已连接:<trimmed>`，缺失/空白返回 `"新设备已连接"`，绝不回落 `usedById`）；`EnrollFlowCard` 接入上述辅助函数；移除 `tests/shared/enrollment-status.test.ts` 原恒真断言并补全行为测试。

**验收标准：**
- [x] `resolveClaimedEnrollment` 与 `formatEnrollmentSuccessHeading` 行为及 B2 防回归约束验证通过
- [x] `app/_components/enroll-flow-card.tsx` 已接入，未认领返回 `null`，已认领但无显示名仍判成功
- [x] `tests/shared/enrollment-status.test.ts` 恒真断言已清除且相关单测全绿

---

### F004：撤除 `POST /api/harness/gates` 200 响应 `sig` 回显并迁移断言（`BL-GATE-SIG-ECHO-REVIEW`）

**Executor：** generator

**文件：**
- `app/api/harness/gates/route.ts`（修改）
- `tests/server/harness-gates-route.test.ts`（修改）
- `tests/server/harness-gates-route-db.probe.test.ts`（修改）
- `tests/evaluator/bl-security-p1-f008-probes.test.ts`（修改）
- `tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts`（修改）
- `tests/evaluator/backend-review/falsify-s3-r2-01.probe.test.ts`（修改）

**改动：**
从 `POST /api/harness/gates` 200 JSON 响应体移除 `sig` 字段，保留 `prisma.harnessGate.updateMany` 对 `decisionSig` 的持久化写入与单通道投递注释；`GET /api/harness/decisions` 保持唯一合法的设备 token 鉴权 `decision.sig` 中继通道；全仓 5 处消费响应 `.sig` 的测试迁移为断言响应不含 `sig` 并校验持久层 `decisionSig`。

**验收标准：**
- [x] `POST /api/harness/gates` 200 响应不含 `sig` 且 `decisionSig` 仍正常写入 DB
- [x] `app/harness/gate-actions.tsx` 无 `.sig` 消费，`GET /api/harness/decisions` 单通道保持完整
- [x] 全量 L1 门禁（`lint` / `verify` / `test` / `build`）全部通过

---

### F005：独立隔离 Evaluator 审计、10 轮 SIGTERM 压测与全量 L1 复验

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-ci-sigterm-hygiene.test.ts`（新增，shallow-clone 安全）
- `docs/test-reports/BL-CI-SIGTERM-HYGIENE-verdict-2026-12-08.json`（新增）
- `docs/test-reports/BL-CI-SIGTERM-HYGIENE-signoff-2026-12-08.md`（新增）
- `features.json` / `progress.json`（状态收口）

**验收标准：**
- [x] 完成 `047c062573ff5d08ca476d9eeb8284ce1ddde440..HEAD` 逐文件审计，确认零产品代码越界修改
- [x] 新增并全过 `tests/evaluator/bl-ci-sigterm-hygiene.test.ts`（11/11 passed，无 `git diff` / 提交历史依赖）
- [x] `tests/cli/agent-lifecycle.test.ts` 连续 10 轮压测 10/10 PASS
- [x] 全量 L1 独立复验全部通过并生成合规 verdict 与 signoff 报告

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `prisma/` | 零 Prisma/DB schema 迁移（`git diff --name-only 047c062..HEAD -- prisma/` 为空） |
| `src/shared/agent-feature-version.ts` | 零变更，维持 `AGENT_FEATURE_VERSION = 9` / `MIN_AGENT_FEATURE_VERSION = 9` |
| `framework/` | 零变更（`git diff --name-only 047c062..HEAD -- framework/` 为空） |
| `app/api/harness/decisions/route.ts` | 零变更，保留唯一设备 token 鉴权 `decision.sig` 中继通道 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| `agent-lifecycle` SIGTERM 退出路径 | `tsx` CLI 30ms SIGKILL 强杀窗口 + 锁后注册信号 | `node --import tsx` 直启 + 锁前注册 4 路信号，10/10 轮稳定退出 `{ code: 0, signal: null }` |
| 死代码 `src/Fonts.tsx` | 存在未引用组件（引用不存在的 `dm-sans` 目录） | 已删除，全仓零引用 |
| 设备注册成功判据 | 强依赖 `status.deviceName` 非空 | 仅依赖 `usedById`，无名称显示 `"新设备已连接"`（绝不回落 `usedById`） |
| `POST /api/harness/gates` 200 响应 | 额外回显死字段 `sig` | 移除 `sig`，仅通过 `GET /api/harness/decisions` 单通道中继 `decisionSig` |
| Vitest L1 用例（非跳过） | 150 文件 / 1773 passed（含 F001–F004 改动后） | 151 文件 / 1784 passed（+11 Evaluator 独立测试） |

---

## 类型检查 / CI

```text
npx vitest run tests/evaluator/bl-ci-sigterm-hygiene.test.ts
  -> Test Files: 1 passed (1), Tests: 11 passed (11), 998ms

for i in $(seq 1 10); do npx vitest run tests/cli/agent-lifecycle.test.ts || exit 1; done
  -> 10/10 iterations passed (each iteration 7/7 passed, total 24s)

npm run lint
  -> ✔ No ESLint warnings or errors (0 errors, 0 warnings)

npm run verify
  -> Generated Prisma Client (v5.22.0) + tsc --noEmit, exit 0

env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test
  -> Test Files: 151 passed | 75 skipped (226)
  -> Tests:      1784 passed | 221 skipped (2005)
  -> Duration:   14.92s, exit 0

env -u AUTH_SECRET npm run build
  -> ✓ Compiled successfully in 10.3s, Generating static pages (7/7), exit 0
```

---

## L2 实测记录

`[L2] 未执行，待推送并部署后按需走查`（本批次尚未执行 `git push`；F001 的 GitHub Actions CI Linux 稳定性验证将在用户确认推送 `main` 后由 CI Verify 自动实测）。

---

## Ops 副作用记录

本批次无数据库 ops（零迁移、零生产/测试库手动写入）。

---

## Harness 说明

本批改动经 Triad Workflow 快车道流程（planning → building → verifying → done）完成，`fix_rounds = 0`。
`progress.json` 已设为 `status: "done"`，`docs.signoff` 已填写本签收报告路径，未执行 `git push`。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2]` F001 在 GitHub Actions Linux runner 的实际并发调度稳定性尚未经远端 CI 实测（本地已完成 10/10 轮连续压测） | low | 推送 `main` 后观察 `.github/workflows/deploy-vps.yml` Verify job 在 Linux 与 Windows 的实际执行结果作兜底确认 |
| S2 | 本地未设置 `BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` / `EVAL_F004_DB_URL` / `EVAL_DB_URL`，75 个 DB 门控探针文件（含 3 个已迁移 `.sig` 断言的 DB 探针）在本地跳过（221 tests skipped） | low | 已通过 `npm run verify`（tsc）与 mock 路径覆盖结构/类型正确性，推送或有 scratch Postgres 环境时可带 DB URL 复跑该 3 个探针兜底 |

---

## Framework Learnings

本批次无 framework learnings
