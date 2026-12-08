---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-CI-SIGTERM-HYGIENE：done（本地已完成待用户确认推送部署，2026-12-08，5/5 PASS，`fix_rounds=0`，commit `6816dc5`）**。
  - **F001（`BL-CI-SIGTERM-FLAKE`）**：`src/cli/agent.ts` 在 `acquireAgentLock` 前注册 4 路信号处理器，未持锁终止不覆写 `state.json` 且加锁失败不泄漏监听器；`tests/cli/agent-lifecycle.test.ts` 改为 `node --import tsx`（消除 `tsx` CLI 30ms `SIGKILL` 窗口）并强化 PID/退出态/锁清理断言；连续 10/10 轮 PASS。
  - **F002（`BL-DEAD-FONTS-COMPONENT`）**：`git rm` 删除死组件 `src/Fonts.tsx`（全仓零引用、`public/fonts/dm-sans/` 不存在），`verify` / `lint` 0 错误。
  - **F003（`BL-ENROLL-SUCCESS-PREDICATE`）**：`src/shared/enrollment-status.ts` 新增 `resolveClaimedEnrollment` / `formatEnrollmentSuccessHeading` 并接入 `app/_components/enroll-flow-card.tsx`（仅认 `usedById`，无名称展示「新设备已连接」，绝不回落 `usedById`），清理 `tests/shared/enrollment-status.test.ts` 恒真断言。
  - **F004（`BL-GATE-SIG-ECHO-REVIEW`）**：`app/api/harness/gates/route.ts` 200 响应移除冗余 `sig`（保留 `decisionSig` 落库与 `GET /api/harness/decisions` 单通道中继），5 个测试文件已迁移断言。
  - **F005（独立验收）**：隔离 Evaluator 新增 shallow-clone 安全测试 `tests/evaluator/bl-ci-sigterm-hygiene.test.ts`（`11 passed`）、10 轮 SIGTERM 压测 `10/10`、全量 `vitest` `151 passed | 75 skipped (226)` / `1784 passed | 221 skipped (2005)`、`lint` 0/0、`verify` 0 err、`next build` PASS。
- **前期近期交付**：`BL-SUBSCRIPTION-EQUIV-MONTHLY`（5/5 PASS，已部署生产 `d6a2115`，`#48008826486`）。

## 已知边界与待办队列

- `[L2]` 待推送 `main` 后验证 GitHub Actions CI（Linux + Windows）；`BL-SUBSCRIPTION-EQUIV-MONTHLY` 生产真实订阅 UI 待浏览器抽查。
- `backlog.json` 剩余 12 条（推荐下一批按路线图启动 Batch 2a `BL-QUOTA-PROVIDERS-PROBE`）。
- `tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-perf-index-db.probe.test.ts` 以 `EVAL_PERF_INDEX_DB_URL` 门控。
