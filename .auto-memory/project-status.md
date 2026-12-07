---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-BACKEND-FIX-PERF-INDEX：done（8/8，2026-12-07，fix_rounds=0，本地提交待授权推送部署）**。修复 `BL-BACKEND-REVIEW` 第 2 批全部 7 项 P1（`B-13..B-18, B-22`）、耦合 `B-63`/`B-64` 并闭环 `BL-COST-PERF` 全部 4 项（`F-07, F-08, F-29, F-14`）：17 条单语句 `CONCURRENTLY`/统计迁移（7 新索引 + 9 冗余索引删除 + `hour`/`15m` 统计）、`/events` 游标 seek + 去 `rawJson`、`loadPhaseUsage` `::timestamp` 界与 `done`-only 零查询短路、`summaries.ts` `GROUPING SETS` 单扫与 404 前置、6 条日图两阶段无外排聚合 + `getHomepageDailyBundle` + `React.cache`、6 路 `Serializable` 6 次 full-jitter 重试 + 503 `Retry-After: 1`、`/harness`/`/devices` 有界分页、共享时钟、徽章退避同步、`timezone` `xmin` 零无效写入、60s/30s `AutoRefresh` 与 4 图表 memo。`eval_clean`/`eval_upgrade`（58k 行）演练、12 单元 + 8 真库探针及 L1 全绿。signoff：`docs/test-reports/BL-BACKEND-FIX-PERF-INDEX-signoff-2026-12-07.md`。
- **BL-BACKEND-FIX-SECURITY-DATA：done（7/7，2026-12-07，fix_rounds=0，本地提交待授权推送部署）**。修复第 1 批全部 9 项 P0/P1（`B-01..B-06, B-21, B-24, B-25`）。
- **BL-BACKEND-REVIEW：done（7/7，2026-12-07，evaluator-only）**。确认 97 项缺陷，第 3 批 `BL-BACKEND-FIX-AGENT-RELIABILITY` 在 `backlog.json` 待排。
- **BL-GROK-SUPPORT / BL-ANTIGRAVITY-SUPPORT / BL-HOMEPAGE-FRESHNESS / BL-SECURITY-P1 / BL-COST-BATCH-V1 / BL-AGENT-LATENCY / BL-GATE-INBOX / BL-DISPATCH-USAGE-CAPTURE / BL-TRANSITION-LOG：done**。

## 已知边界

- 线上生产（`efa13f5`）与 `origin/main`（`363a64d`）尚未包含 `BL-BACKEND-FIX-PERF-INDEX` 本地提交，待用户授权后 `git push origin main` 并触发 `Deploy VPS`（执行 `prisma migrate deploy` 含 `CONCURRENTLY` 索引迁移）。
- Windows CI `install-agent-lifecycle` 既有失败使 workflow 总结论恒 failure（Linux Verify/Deploy 不受影响）——已排入 `BL-AGENT-SUPPLY-CHAIN` F006。
- `mode intent`：`harness.json.project.mode_defaults=null`，本机按手工默认车道；`.claude/dispatch/agents-registry.example.json` 保留不提交。
- `AGENT_FEATURE_VERSION` 维持 `9`、`LATEST_AGENT_RELEASE` 维持 `1.6.0`；`tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-perf-index-db.probe.test.ts` 以 `EVAL_PERF_INDEX_DB_URL` 门控。
