---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-HOMEPAGE-REALTIME-SYNC：done（5/5，2026-12-07，fix_rounds=0，本地提交待推送部署）**。根治首页信息卡滞后：新增 `globalThis` 单例零 SWR 写穿失效缓存 `src/server/fresh-cache.ts`（30s Hard TTL + 单调递增 Epoch），`summaries.ts`/`quota.ts`/`model-prices.ts`/`agent-version.ts` 全切换至 `withFreshCache` 并接通 9 处写入端同步失效；新增 0-DB `GET /api/dashboard/version`，升级 `AutoRefresh`（3s 切回冷却、15s 探针、`pageshow`），`ClientRelativeTime` 复用共享时钟与秒级提示，数据质量卡秒级对齐，`RangeSelector`/`GitFilterToggle` `prefetch={false}`。Evaluator 12 项回归与 L1 全绿。signoff：`docs/test-reports/BL-HOMEPAGE-REALTIME-SYNC-signoff-2026-12-07.md`。
- **BL-BACKEND-FIX-PERF-INDEX：done（8/8，2026-12-07，已部署于 `8d85501`）**。17 条 `CONCURRENTLY`/统计迁移与 7 项 P1 + 4 项性能闭环。
- **BL-BACKEND-FIX-SECURITY-DATA / BL-BACKEND-REVIEW / BL-GROK-SUPPORT / BL-ANTIGRAVITY-SUPPORT / BL-HOMEPAGE-FRESHNESS：done**。

## 已知边界

- `BL-HOMEPAGE-REALTIME-SYNC` 本地提交尚未推送 `origin/main` 与部署生产（待按用户授权推送与执行 `Deploy VPS`）。
- Windows CI `install-agent-lifecycle` 既有失败使 workflow 总结论恒 failure（Linux Verify/Deploy 不受影响）——已排入 `BL-AGENT-SUPPLY-CHAIN` F006。
- `mode intent`：`harness.json.project.mode_defaults=null`，本机按手工默认车道；`.claude/dispatch/agents-registry.example.json` 保留不提交。
- `AGENT_FEATURE_VERSION` 维持 `9`、`LATEST_AGENT_RELEASE` 维持 `1.6.0`；`tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-perf-index-db.probe.test.ts` 以 `EVAL_PERF_INDEX_DB_URL` 门控。
