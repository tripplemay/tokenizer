# BL-CI-SIGTERM-HYGIENE · CI SIGTERM Flake 根治与低风险历史微债集中清理

## 1. 背景与目标

本批次整合 `backlog.json` 中的 4 条零 DB 迁移、零 Agent 协议变更的高 ROI 稳固与清理需求：

1. **`BL-CI-SIGTERM-FLAKE`**：`tests/cli/agent-lifecycle.test.ts` 的 `releases the lock when the running agent receives SIGTERM` 在 CI Linux 上偶发失败，导致 `Verify` 阶段变红并跳过 `Deploy VPS` 部署。
2. **`BL-DEAD-FONTS-COMPONENT`**：`src/Fonts.tsx` 全仓零引用且指向不存在的 `public/fonts/dm-sans/` 目录，还残留 `console.log({ prefix })`。
3. **`BL-ENROLL-SUCCESS-PREDICATE`**：`app/_components/enroll-flow-card.tsx:97` 将 `status.deviceName` 作为注册成功判据的必要条件，潜在导致设备已入库但前端超时报错的假失败；`tests/shared/enrollment-status.test.ts:14` 存在一条恒真断言。
4. **`BL-GATE-SIG-ECHO-REVIEW`**：`POST /api/harness/gates` 200 响应体仍回显仅用于旧测试断言的死字段 `sig`（唯一前端消费方 `app/harness/gate-actions.tsx` 从未读取，而 `BL-SECURITY-P1` 已签收）。

## 2. 边界核查、车道与编排方式

- **§0a 用户反馈**：`docs/test-reports/user_report/` 无新增未处理反馈报告。
- **§0c 模式意图核查**：`harness.json.project.mode_defaults` 为 `null`（`consumed_mode_intents` 台账已消费 2 条），`bash .claude/dispatch/resolve-active-mode-role.sh --role planner` 返回 `{}` → 本批次无待消费 mode intent，按本机默认快车道执行。
- **车道与编排判定**：默认快车道（Coordinator 规划 + 当前主上下文串行执行 Generator F001–F004 + 隔离 fresh-context subagent 执行 Evaluator F005）；4 条改动规模紧凑且相互正交，串行即可完成，不启用并行 building 或 verifying fan-out。
- **基线提交（`BASE_SHA`）**：`047c062573ff5d08ca476d9eeb8284ce1ddde440`
- **兼容性承诺**：零 Prisma/DB schema 迁移、零 `AGENT_FEATURE_VERSION` 变更（维持 `9 / 9`）、零 `framework/` 目录修改。

## 3. 关键设计决策

### F001 · 根治 `agent-lifecycle` SIGTERM 锁释放 CI Flake（`executor: generator`）
- **双因实物根因**：
  1. **测试启动包装器导致 30ms SIGKILL 强杀**：`tests/cli/agent-lifecycle.test.ts` 之前通过 `node node_modules/tsx/dist/cli.mjs` 启动子进程，而生产包装器 `bin/tokenizer:10` 使用 `node --import tsx`。实查 `node_modules/tsx/dist/cli.mjs` 的 `relaySignalToChild` 逻辑，其向子进程转发 `SIGTERM` 后仅等待 **30ms** 的异步 IPC 信号回执，超时即直接发送 **`SIGKILL`** —— CI Linux 重负载下子进程来不及执行 `agentLock.release()` 便被强杀，留下残留 `agent.lock`。
  2. **生产代码处理器注册晚于加锁**：`src/cli/agent.ts` 的 `runAgent` 原先先调用 `acquireAgentLock()` 再注册 `SIGINT` / `SIGTERM` / `SIGBREAK` / `SIGHUP` 信号处理器，存在默认终止窗口。
- **实现要点**：
  - `src/cli/agent.ts`：`runAgent` 接受可选 `{ lockPath?: string }`；先声明 `let agentLock: AgentLock | null = null;` 与 `shutdown`，并在进入 `try` **之前**注册四个信号处理器；`shutdown` 中仅当 `agentLock` 已持有时才把 `state.json` 置为 `stopped` 并写日志，随后在 `finally` 中释放 `agentLock` 并 `process.exit(0)`；进入 `try` 后获取 `agentLock`，若期间已收到终止信号则立即释放并返回；`finally` 保证无论加锁是否抛错均卸载全部监听并释放锁。
  - `tests/cli/agent-lifecycle.test.ts`：两处 CLI 子进程调用统一切换为 `node --import tsx src/cli/index.ts ...`（对齐生产 `bin/tokenizer` 与 CI Node 22）；SIGTERM 用例校验 `JSON.parse(lock).pid === agent.pid`、退出结果 `{ code: 0, signal: null }`、`agent.lock` 被删除且 `state.agent.status === "stopped"`；新增单测覆盖 `acquireAgentLock` 抛错时不泄漏 `SIGINT`/`SIGTERM`/`SIGBREAK`/`SIGHUP` 监听器且不破坏既有锁文件。
- **验证要求**：`tests/cli/agent-lifecycle.test.ts` 连续 10 轮执行全绿。

### F002 · 删除死组件 `src/Fonts.tsx`（`executor: generator`）
- **实现要点**：`git rm src/Fonts.tsx` 删除死组件（`public/fonts/dm-sans/` 目录不存在且全仓零导入）。
- **验证要求**：全仓 `src/`、`app/`、`tests/` 对 `Fonts` / `dm-sans` / `DMSans` 零代码引用，`npm run verify` 与 `npm run lint` 零错误。

### F003 · 注册成功判据与 `deviceName` 解耦 + 清理恒真断言（`executor: generator`）
- **实现要点**：
  - `src/shared/enrollment-status.ts`：保留 `EnrollmentStatus`、`isEnrollmentClaimed` 与 `enrollmentPollDelayMs`，新增 `ClaimedEnrollmentDevice`（`{ deviceId: string; name: string | null }`）、`resolveClaimedEnrollment(status)`（仅认 `isEnrollmentClaimed(status)`，不再要求 `deviceName` 非空；空白字符串归一化为 `null`）与 `formatEnrollmentSuccessHeading(deviceName)`（有名称返回 `已连接:<trimmed>`，缺失或空白返回 `"新设备已连接"`）。
  - **B2 防回归硬约束**：`formatEnrollmentSuccessHeading` **绝不回落**到 `usedById` 或原始设备 ID。
  - `app/_components/enroll-flow-card.tsx`：接入 `resolveClaimedEnrollment` 与 `formatEnrollmentSuccessHeading`，允许 `ResponseDevice.name` 为 `string | null`。
  - `tests/shared/enrollment-status.test.ts`：移除第 14 行恒真断言，新增覆盖未认领、正常名称（含首尾空白）、缺失/空白名称仍判成功且标题不含 `usedById` 的行为单测。

### F004 · 撤除 `POST /api/harness/gates` 200 响应 `sig` 回显并迁移断言（`executor: generator`）
- **评估与设计**：`app/harness/gate-actions.tsx` 与所有产品前端/服务端调用方均不消费 `POST /api/harness/gates` 响应体中的 `sig`，唯一合法签名中继通道为设备 token 鉴权的 `GET /api/harness/decisions`。
- **实现要点**：
  - `app/api/harness/gates/route.ts`：从 200 JSON 响应中移除 `sig` 字段，保留 `prisma.harnessGate.updateMany` 对 `decisionSig` 的写入与原注释说明单通道投递边界。
  - 同步迁移全仓 5 处消费该响应 `.sig` 的测试，改断言响应体不包含 `sig` 属性，并通过持久化记录校验 `decisionSig` 与 `decisionAt`：
    - `tests/server/harness-gates-route.test.ts`
    - `tests/server/harness-gates-route-db.probe.test.ts`
    - `tests/evaluator/bl-security-p1-f008-probes.test.ts`
    - `tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts`
    - `tests/evaluator/backend-review/falsify-s3-r2-01.probe.test.ts`
- **全量 L1 门禁**：`npm run lint`、`npm run verify`、`env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test`、`env -u AUTH_SECRET npm run build` 全部通过后置 `progress.status = "verifying"`。

### F005 · 独立隔离 Evaluator 验收与多轮 SIGTERM 压测（`executor: evaluator`）
- 隔离 fresh-context Evaluator subagent 对 `${BASE_SHA}..HEAD` 全量改动审计，新增 shallow-clone-safe 的 `tests/evaluator/bl-ci-sigterm-hygiene.test.ts`（禁止在测试中执行 `git diff <sha>..HEAD`），对 `tests/cli/agent-lifecycle.test.ts` 连续 10 轮压测，独立复验全量 L1（`lint` / `verify` / `test` / `build`），生成 `docs/test-reports/BL-CI-SIGTERM-HYGIENE-verdict-2026-12-08.json` 与 `docs/test-reports/BL-CI-SIGTERM-HYGIENE-signoff-2026-12-08.md`，全部通过后将状态收口为 `done`（不执行 `git push`）。
