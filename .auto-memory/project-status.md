---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-CI-SIGTERM-HYGIENE：done & 已部署生产（2026-12-08，5/5 PASS，`fix_rounds=0`，commit `20c2162`，`Deploy VPS` `#48029753423`）**。
  - **F001（`BL-CI-SIGTERM-FLAKE`）**：`src/cli/agent.ts` 在 `acquireAgentLock` 前注册 4 路信号处理器，未持锁终止不覆写 `state.json` 且加锁失败不泄漏监听器；`tests/cli/agent-lifecycle.test.ts` 改为 `node --import tsx`（消除 `tsx` CLI 30ms `SIGKILL` 窗口）并强化 PID/退出态/锁清理断言；本地 10/10 轮与 CI Linux/Windows 双端 PASS。
  - **F002（`BL-DEAD-FONTS-COMPONENT`）**：`git rm` 删除死组件 `src/Fonts.tsx`（全仓零引用、`public/fonts/dm-sans/` 不存在）。
  - **F003（`BL-ENROLL-SUCCESS-PREDICATE`）**：`src/shared/enrollment-status.ts` 新增 `resolveClaimedEnrollment` / `formatEnrollmentSuccessHeading` 并接入 `app/_components/enroll-flow-card.tsx`（仅认 `usedById`，无名称展示「新设备已连接」，绝不回落 `usedById`），清理 `tests/shared/enrollment-status.test.ts` 恒真断言。
  - **F004（`BL-GATE-SIG-ECHO-REVIEW`）**：`app/api/harness/gates/route.ts` 200 响应移除冗余 `sig`（保留 `decisionSig` 落库与 `GET /api/harness/decisions` 单通道中继），5 个测试文件已迁移断言。
  - **F005 / Deploy**：隔离 Evaluator 新增 shallow-clone 安全测试 `tests/evaluator/bl-ci-sigterm-hygiene.test.ts`（`11 passed`），`Deploy VPS` `#48029753423` Linux/Windows/Deploy 全绿，`/api/health` 返回 `ok:true`（`20c216281f069ad46e395a1d06bea9e607886139`）。
- **前期近期交付**：`BL-SUBSCRIPTION-EQUIV-MONTHLY`（5/5 PASS，已部署 `#48008826486`）。

## 已知边界与待办队列

- `backlog.json` 剩余 12 条（推荐下一批按路线图启动 Batch 2a `BL-QUOTA-PROVIDERS-PROBE`）。
- `BL-SUBSCRIPTION-EQUIV-MONTHLY` 生产真实订阅 UI 待用户浏览器抽查；`tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-perf-index-db.probe.test.ts` 以 `EVAL_PERF_INDEX_DB_URL` 门控。
