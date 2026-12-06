# BL-BACKEND-REVIEW Spec

- **Batch:** `BL-BACKEND-REVIEW`
- **Type:** Evaluator-only 审核批次（`F001–F007` 全部 `executor: evaluator`，零产品代码改动）
- **Date:** 2026-12-07
- **Baseline:** `efa13f51e5aeb61a1167097d3c793a6b1d9f30fc`（生产在线版本）
- **Trigger:** 用户要求「后端代码全量审核，重点审核性能缺陷、隐藏 bug，并给出修复方案」；2026-12-07 裁决：纳入 Agent 端、审完只交报告不自动修复、合成数据不放大（约 50 万 `UsageEvent`）。

## 目标

对服务端与本机 Agent 端做一次全量审核，产出带可复现证据与修复方案的分级发现清单，供用户逐条裁决后另行排期修复批次。流程沿用 `docs/test-reports/frontend-code-review-2026-08-10.md` 先例。

## 非目标

- 不修改 `src/`、`app/`、`prisma/`、`public/`、`messages/`、`framework/`，不新增迁移，不升 `AGENT_FEATURE_VERSION`。
- 不连接生产数据库；性能证据只来自本机临时 PostgreSQL（`migrate deploy` 重放 + 合成数据，验后销毁）。
- 审完不自动开修复批次；`backlog.json` 只在用户裁决后写入。
- 不推送远端（docs 提交推送同样触发部署）。

## 范围切片

| Feature | 切片 | 主要文件 |
|---|---|---|
| F001 | S1 写入链路 | `app/api/usage/events/batch`、`app/api/quota/snapshots/batch`、`src/server/ingest.ts`、`src/shared/input-sanitization.ts`、`src/server/pricing/detect.ts` |
| F002 | S2 读取与聚合 | `src/server/summaries.ts`、`time-buckets.ts`、`harness-cost.ts`、`quota.ts`、`events-cursor.ts`、`summary-metrics.ts`、`timezone.ts`、`model-prices.ts`、读取类 API 路由 |
| F003 | S3 Harness 控制面 | `app/api/harness/**`、`app/api/devices/heartbeat`、`src/server/harness-*.ts`、`agent-version.ts` |
| F004 | S4 鉴权 / 注册 / 管理 / 定价 | `src/auth.ts`、`src/server/{auth,auth-session,admin-auth,tokens,auth-secret}.ts`、`app/api/devices/enroll`、`app/api/admin/**`、`app/api/me/timezone`、`src/server/pricing/**` |
| F005 | S5 数据模型与运维 | `prisma/schema.prisma` + migrations、`src/server/{cleanup,db,serializable-transaction}.ts`、`app/api/health`、`.github/workflows/deploy-vps.yml` 运行期配置 |
| F006 | S6 Agent 端 | `src/cli/**`、`src/parsers/**`、`src/quota/**`（两个审核子代理分担：S6a `src/cli`；S6b `src/parsers` + `src/quota`） |
| F007 | 汇总 | 合并去重、修复方案、报告与 verdict、全量 L1 复跑、临时库销毁 |

## 审核维度（每个切片必须覆盖）

- **性能**：查询次数 / N+1、索引对位（`EXPLAIN (ANALYZE, BUFFERS)`）、无界结果集、`unstable_cache` 键稳定性、串行 await、负载 / 内存上限、事务与锁持有时长。
- **隐藏 bug**：竞态 / TOCTOU、幂等、事务边界、时区 / DST、Decimal / BigInt 精度、错误被吞、部分失败、空值、Unicode / 超长输入。
- **可靠性**：外部调用超时 / 重试、降级路径、可观测性缺口。

## 严重度

- **P0**：生产可触发的数据损坏 / 丢失、越权、计费口径错误，或可打挂服务的性能问题。
- **P1**：高概率触发的错误结果 / 竞态，或随数据量明显劣化（EXPLAIN 证实热路径全扫）。
- **P2**：边界条件 bug、中等性能浪费、健壮性 / 可观测性缺口。
- **P3**：代码健康、低风险可维护性。

## 证据要求

每条发现需要：`file:line` 定位与触发路径；复现（门控探针 `tests/evaluator/backend-review/*.probe.test.ts`，以 `BACKEND_REVIEW_DB_URL` 门控；或合成数据上的 EXPLAIN ANALYZE 输出；纯逻辑问题可用不依赖 DB 的单测探针）；影响量化；修复方案（代码 / SQL / 索引草案、回归测试、是否需迁移 / 协议变更 / 升 fv、工作量 S/M/L）。每条 P0/P1 都要经独立子代理对抗复核，复核只许证伪、不许放宽口径。已登记问题（前端审查 F-07/F-08/F-14/F-29/F-36/F-37/F-38、`BL-COST-PERF`、`BL-FRONTEND-REVIEW-REMAINDER`、`BL-CI-SIGTERM-FLAKE`、`BL-ENROLL-SUCCESS-PREDICATE`、`BL-GATE-SIG-ECHO-REVIEW`、`BL-DEVICE-DECOUPLE`、`BL-MODE-INTENT-DELIVERY`）不计为新发现，只标注是否仍在 @HEAD。

## 交付物

- `docs/test-reports/backend-code-review-2026-12-07.md`
- `docs/test-reports/backend-code-review-2026-12-07-verdict.json`（符合 `.claude/autonomous/verdict-artifact.schema.json`）
- `tests/evaluator/backend-review/`（种子脚本 + 门控复现探针，默认跳过，L1 不受影响）

## 验收

- `git -c core.filemode=false diff efa13f5..HEAD -- src/ app/ prisma/ public/ messages/ framework/` 为空。
- verdict JSON 通过 schema 校验，每条 `evidence` / `steps_to_reproduce` 非空。
- 全量 L1（`lint` / `verify` / `test` / 无 `AUTH_SECRET` 的 `build`）与基线一致。
- 临时 PostgreSQL 容器已销毁。
