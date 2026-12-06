# 后端与 Agent 端全量 Code Review

> 审查日期：2026-12-07
> 锁定基线：`efa13f51e5aeb61a1167097d3c793a6b1d9f30fc`（工作区 `HEAD` 为规格锁定提交 `7927e8e`，`git -c core.filemode=false diff efa13f51e5aeb61a1167097d3c793a6b1d9f30fc..HEAD -- src/ app/ prisma/ public/ messages/ framework/` 为空，产品代码与基线完全一致）
> 审查范围：`app/api/**`、被读路径直接调用的 App Router 服务端数据层、`src/server/**`、`src/shared/**`、`prisma/schema.prisma` 与迁移脚本、部署运行期配置（`docker-compose.yml`、`.github/workflows/deploy-vps.yml`），以及本机 Agent 端全量代码（`src/cli/**`、`src/parsers/**`、`src/quota/**`）。
> 方法论：7 个独立切片子代理（S1 写入链路、S2 读取与聚合、S3 Harness 控制面、S4 鉴权/注册/管理/定价、S5 数据模型与运维、S6a Agent CLI/守护进程、S6b 解析器/Quota 采集）各自执行多轮 loop-until-dry 审查（每切片 3 轮），所有 P0/P1 发现均由独立对抗复核子代理尝试证伪（只许证伪或降级，不许放宽口径）。

## 结论

当前代码可通过编译（`tsc --noEmit`）、ESLint 校验及现有默认单元测试，但**不能直接作为多租户高数据量（50 万+ 事件 / 长期驻留 Agent）环境下的无风险版本放行**。本次全量审查在扣除 4 项跨切片真重复并对全部 P0/P1 项完成独立对抗复核（0 项证伪、11 项从 P1 降级为 P2）后，共确认 **97 项后端与 Agent 端缺陷**：

- **按优先级统计**：**P0 1 项，P1 24 项，P2 68 项，P3 4 项，共 97 项**（原始 101 项发现中，11 项经对抗复核降级为 P2，4 项跨切片真重复合并去重，0 项完全证伪）。
- **核心阻断项（P0 / P1）**：
  1. **数据丢失与计费正确性阻断（P0/P1）**：`parseOpenCodeUsage`（`B-01` [P0]）将增量游标锚定在 `time_created` 且游标严格递增推进，导致采集 tick 瞬间仍在流式输出（streaming）的 OpenCode 助手回合在结束后被永久跳过且永不计费；`POST /api/harness/report`（`B-05`）跨项目共享 `dispatch:<taskId>` 唯一键导致第二仓库用量被吞并改写第一仓库模型；`parseCodexUsage`（`B-11`）跳过旧 rollout 文件时丢失跨文件 `highWater` 引发重复放大量；`parseAiderUsage`（`B-12`）截断重写时 `sourceEventId` 碰撞且追加重发全历史；`ingestUsageEvents`（`B-02`、`B-03`）缺少运行时字段边界与完整 NUL 字节清洗并在并发时产生重复 `Project` 行；`readRegistry`（`B-10`）错误推导 `tool-integrations/1` 标识导致自定义集成及 subagent/a2a dispatch 归因 100% 丢失。
  2. **安全与控制面重放/越权阻断（P1）**：`POST /api/harness/report`（`B-24`）在已中继但 `consumedAt` 为空的 gate 以更新 `raisedAt` 重提时保留旧 `decisionSig`，可重放陈旧 Ed25519 审批绕过人工闸门；未清洗的 `UsageEvent.model`（`B-25`）可通过 NUL 字节打断整批模型价格检测、污染全局 `ModelPrice` 队列并向定价 LLM 注入 prompt；`POST /api/admin/pricing/scan`（`B-06`）永不重试卡在 `failed`/`detected` 状态的模型。
  3. **数据库热路径全表扫描与连接/IO 放大（P1）**：`/events` 游标分页 OR 谓词退化为 O(offset) 反向扫描（`B-17`，6 个月历史单页读取 ~615 MB / 776 ms）；`/models/[model]` 并发执行 9 条无 `(userId, model, occurredAt)` 索引查询（`B-15`，单次加载累计扫 ~2.5 GB 缓冲）；`loadPhaseUsage` 缺少标量 `occurredAt` 上下界与 `(userId, repoKey, occurredAt)` 索引（`B-16`，热点项目单页累计读取 ~8.3 GB）；`summaries.ts` 存在 2x–3x 重复全量扫描与不可走索引的 `AT TIME ZONE` 表达式外排落盘（`B-13`、`B-14`）；`UsageEvent`/`QuotaSnapshot` 存在 7 个冗余索引（约 163 MB）同时缺少高选择性复合/部分索引（`B-18`）；`/api/summary` 与 `/api/summary/daily` 硬编码 `Asia/Shanghai` 忽略 `User.timezone`（`B-04`）；`GET /api/events?take=-N` 绕过 500 行上限可一次性拖垮内存（`B-21`）。
  4. **并发事务与本机 Agent 守护进程稳定性阻断（P1）**：`POST /api/harness/mode-intents` 遗漏 `retrySerializableTransaction` 且重试工具无退避抖动导致 4–5 并发下 22.5%–40% 请求抛出未捕获 `P2034` 500 错误（`B-22`）；Agent `runOnce`/`collect`/`sync` 并发竞态在游标推进后覆写 `queue.jsonl` 导致本地用量永久丢失（`B-07`）；`writeQueue` 每 25 条全量重写造成 `O(N^2/25)` 磁盘风暴（`B-19`）；`readJsonlFile` 整文件读入内存并在每次追加时全量重解析（`B-20`）；`git.ts` 进程级缓存冻结分支/仓库元数据（`B-08`）；`applyHarnessDecisions` 缺少文件锁且吞掉 `git commit` 失败（`B-09`）；`fetch.ts` 顶层未保护 `new ProxyAgent()` 导致异常环境变量直接崩溃全部 CLI 子命令（`B-23`）。

## 验证基线

### 1. L1 基线（默认测试跳过本批次门控探针）

- `npm run lint`：npm run lint -> '✔ No ESLint warnings or errors', exit 0 (only 'next lint is deprecated' notice)
- `npm run verify`：npm run verify -> 'Generated Prisma Client (v5.22.0)', tsc --noEmit printed 0 errors, exit 0
- `env -u BACKEND_REVIEW_DB_URL npm test`：env -u BACKEND_REVIEW_DB_URL npm test -> 'Test Files  118 passed | 73 skipped (191)', 'Tests  1547 passed | 204 skipped (1751)', Duration 12.92s, exit 0（所有 66 个 `tests/evaluator/backend-review/*.probe.test.ts` 均以 `BACKEND_REVIEW_DB_URL` 门控并自动跳过，与基线 118 通过文件完全一致）
- `env -u AUTH_SECRET DATABASE_URL=postgresql://tokenizer:tokenizer@localhost:5432/tokenizer npm run build`：env -u AUTH_SECRET DATABASE_URL=postgresql://tokenizer:tokenizer@localhost:5432/tokenizer npm run build -> Next.js 15.5.18 '✓ Compiled successfully in 9.8s', '✓ Generating static pages (6/6)', exit 0

### 2. 合成数据与探针执行基线

- **临时库配置**：PostgreSQL 16.16（Docker 容器 `backend-review-pg`，`127.0.0.1:55460->5432`，`--shm-size=1g`，`shared_buffers=256MB`，`max_connections=200`），通过 `npx prisma migrate deploy` 应用全部 28 个迁移，数据库架构处于最新状态。
- **合成数据量**（固定锚点 `SEED_ANCHOR=2026-12-06T19:00:00.000Z`，覆盖 180 天窗口 `2026-06-09T19:00Z ~ 2026-12-06T19:00Z`）：`UsageEvent` **503,239**（其中重度用户 `review-seed-heavy` 481,494 行，表+索引约 815 MB）、`QuotaSnapshot` **124,417**、`HarnessDispatchRun` **4,063**、`HarnessTransition` **4,062**、`HarnessGate` **1,751**、`HarnessBatchArchive` **750**、`Project` **130**、`CollectorState` **102**、`HarnessModeIntent` **96**、`ModelPrice` **36**、`EnrollmentToken` **30**、`DeviceToken` **12**、`HarnessProject` **12**、`Session` **12**、`Device` **6**、`User` **4**、`Account` **4**、`VerificationToken` **4**。
- **探针复现全量验证**：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review --no-file-parallelism` -> **66 个探针文件、132 个测试套件全部通过，184 passed | 0 failed | 0 skipped**（注：不使用 `--no-file-parallelism` 并发跑全量探针时，4 个重度写锁/慢查询测试因多 worker 同时争抢同库 `Serializable` SSI 锁及 CPU 竞争超时，在 `--no-file-parallelism` 顺序文件模式下全部 100% 稳定复现通过）。
- **审查方法**：7 个独立切片子代理（S1/S2/S3/S4/S5/S6a/S6b）每切片执行 3 轮 loop-until-dry 审查；所有 37 项原报 P0/P1 发现均由独立对抗复核子代理逐一验证（26 项确认、11 项降级为 P2、0 项证伪、0 项未复核）。

## 最终编号映射表（B-01 ～ B-97）

| 最终编号 | 级别 | 类别 | 来源 ID（合并去重） | 对抗复核 | 对应探针文件（均已实测通过） |
|---|---|---|---|---|---|
| B-01 | P0 | bug | S6b-R1-01 | confirmed (P0->P0) | `s6b-r1-parsers-correctness.probe.test.ts` (5/5 pass), `falsify-s6b-r1-01-opencode-cursor.probe.test.ts` (2/2 pass) |
| B-02 | P1 | bug | S1-R1-01 | confirmed (P1->P1) | `s1-r1-write-path.probe.test.ts` (11/11 pass), `falsify-s1-r1-01.probe.test.ts` (7/7 pass) |
| B-03 | P1 | bug | S1-R1-04 | confirmed (P1->P1) | `s1-r1-write-path.probe.test.ts` (11/11 pass), `falsify-S1-R1-04.probe.test.ts` (2/2 pass) |
| B-04 | P1 | bug | S2-R1-07 | confirmed (P1->P1) | `s2-r1-read-path.probe.test.ts` (10/10 pass), `falsify-s2-r1-07.probe.test.ts` (2/2 pass) |
| B-05 | P1 | bug | S3-R3-01 | confirmed (P1->P1) | `s3-r3-dispatch-collision-and-report-bounds.probe.test.ts` (3/3 pass), `falsify-s3-r3-01.probe.test.ts` (1/1 pass) |
| B-06 | P1 | bug | S4-R1-02 | confirmed (P1->P1) | `s4-r1-pricing-pipeline.probe.test.ts` (6/6 pass), `falsify-s4-r1-02.probe.test.ts` (2/2 pass) |
| B-07 | P1 | bug | S6a-R1-01 | confirmed (P1->P1) | `s6a-r1-sync-queue-and-fetch.probe.test.ts` (5/5 pass), `falsify-S6a-R1-01-concurrency.probe.test.ts` (1/1 pass) |
| B-08 | P1 | bug | S6a-R1-02 | confirmed (P1->P1) | `s6a-r1-git-cache.probe.test.ts` (2/2 pass), `falsify-s6a-r1-02-git-cache.probe.test.ts` (2/2 pass) |
| B-09 | P1 | bug | S6a-R1-04 | confirmed (P1->P1) | `s6a-r1-harness-relay-and-scan.probe.test.ts` (3/3 pass), `falsify-s6a-r1-04.probe.test.ts` (3/3 pass) |
| B-10 | P1 | bug | S6a-R2-01 | confirmed (P1->P1) | `s6a-r2-cli-daemon.probe.test.ts` (5/5 pass), `falsify-s6a-r2-01.probe.test.ts` (1/1 pass) |
| B-11 | P1 | bug | S6b-R1-03 | confirmed (P1->P1) | `s6b-r1-parsers-correctness.probe.test.ts` (5/5 pass), `falsify-s6b-r1-03.probe.test.ts` (3/3 pass) |
| B-12 | P1 | bug | S6b-R1-04 | confirmed (P1->P1) | `s6b-r1-parsers-correctness.probe.test.ts` (5/5 pass), `falsify-s6b-r1-04.probe.test.ts` (2/2 pass) |
| B-13 | P1 | performance | S2-R1-04 | confirmed (P1->P1) | `s2-r1-read-path.probe.test.ts` (10/10 pass), `falsify-s2-r1-04.probe.test.ts` (1/1 pass) |
| B-14 | P1 | performance | S2-R1-05 | confirmed (P1->P1) | `s2-r1-read-path.probe.test.ts` (10/10 pass), `falsify-s2-r1-05.probe.test.ts` (4/4 pass) |
| B-15 | P1 | performance | S2-R2-02 | confirmed (P1->P1) | `falsify-S2-R2-02.probe.test.ts` (3/3 pass), `s2-r2-read-edge-cases.probe.test.ts` (5/5 pass) |
| B-16 | P1 | performance | S2-R3-01 | confirmed (P1->P1) | `s2-r3-harness-cost-scan.probe.test.ts` (3/3 pass) |
| B-17 | P1 | performance | S5-R1-01, S2-R1-03 | confirmed (P1->P1) | `s5-r1-data-ops.probe.test.ts` (9/9 pass), `falsify-s5-r1-01-events-cursor.probe.test.ts` (1/1 pass), `s2-r1-read-path.probe.test.ts` (10/10 pass), `falsify-s2-r1-03-events-cursor.probe.test.ts` (1/1 pass) |
| B-18 | P1 | performance | S5-R1-02 | confirmed (P1->P1) | `s5-r1-data-ops.probe.test.ts` (9/9 pass) |
| B-19 | P1 | performance | S6a-R1-03 | confirmed (P1->P1) | `s6a-r1-sync-queue-and-fetch.probe.test.ts` (5/5 pass), `falsify-s6a-r1-03.probe.test.ts` (1/1 pass) |
| B-20 | P1 | performance | S6b-R1-02 | confirmed (P1->P1) | `s6b-r1-jsonl-memory.probe.test.ts` (1/1 pass), `falsify-s6b-r1-02-jsonl-memory.probe.test.ts` (1/1 pass) |
| B-21 | P1 | reliability | S2-R1-01 | confirmed (P1->P1) | `s2-r1-read-path.probe.test.ts` (10/10 pass) |
| B-22 | P1 | reliability | S5-R1-03, S3-R1-02 | confirmed (P1->P1) | `s5-r1-data-ops.probe.test.ts` (9/9 pass), `falsify-S5-R1-03.probe.test.ts` (2/2 pass), `s3-r1-control-plane-races.probe.test.ts` (5/5 pass), `falsify-s3-r1-02-mode-intent-race.probe.test.ts` (3/3 pass) |
| B-23 | P1 | reliability | S6a-R2-03 | confirmed (P1->P1) | `s6a-r2-cli-daemon.probe.test.ts` (5/5 pass), `falsify-s6a-r2-03.probe.test.ts` (3/3 pass) |
| B-24 | P1 | security | S3-R2-01 | confirmed (P1->P1) | `s3-r2-gate-lifecycle.probe.test.ts` (2/2 pass), `falsify-s3-r2-01.probe.test.ts` (1/1 pass) |
| B-25 | P1 | security | S4-R1-04 | confirmed (P1->P1) | `s4-r1-pricing-pipeline.probe.test.ts` (6/6 pass), `falsify-s4-r1-04.probe.test.ts` (2/2 pass) |
| B-26 | P2 | bug | S1-R1-03 | downgraded (P1->P2) | `s1-r1-write-path.probe.test.ts` (11/11 pass), `falsify-s1-r1-03.probe.test.ts` (2/2 pass) |
| B-27 | P2 | bug | S1-R2-01 | P2/P3 未走 P0/P1 复核 | `s1-r2-ingest-edge-cases.probe.test.ts` (2/2 pass) |
| B-28 | P2 | bug | S2-R1-02 | downgraded (P1->P2) | `s2-r1-read-path.probe.test.ts` (10/10 pass) |
| B-29 | P2 | bug | S2-R1-06 | downgraded (P1->P2) | `s2-r1-read-path.probe.test.ts` (10/10 pass), `falsify-s2-r1-06.probe.test.ts` (2/2 pass) |
| B-30 | P2 | bug | S2-R1-08 | downgraded (P1->P2) | `s2-r1-read-path.probe.test.ts` (10/10 pass), `falsify-S2-R1-08.probe.test.ts` (2/2 pass) |
| B-31 | P2 | bug | S2-R1-10 | P2/P3 未走 P0/P1 复核 | `s2-r1-read-path.probe.test.ts` (10/10 pass) |
| B-32 | P2 | bug | S2-R2-01, S5-R2-01 | downgraded (P1->P2) | `s2-r2-read-edge-cases.probe.test.ts` (5/5 pass), `falsify-s2-r2-01.probe.test.ts` (2/2 pass), `s5-r2-data-ops.probe.test.ts` (3/3 pass) |
| B-33 | P2 | bug | S2-R2-04 | P2/P3 未走 P0/P1 复核 | `s2-r2-read-edge-cases.probe.test.ts` (5/5 pass) |
| B-34 | P2 | bug | S2-R2-05 | P2/P3 未走 P0/P1 复核 | `s2-r2-read-edge-cases.probe.test.ts` (5/5 pass) |
| B-35 | P2 | bug | S3-R1-03 | P2/P3 未走 P0/P1 复核 | `s3-r1-report-amplification.probe.test.ts` (4/4 pass) |
| B-36 | P2 | bug | S3-R1-04 | P2/P3 未走 P0/P1 复核 | `s3-r1-control-plane-races.probe.test.ts` (5/5 pass) |
| B-37 | P2 | bug | S3-R1-05 | P2/P3 未走 P0/P1 复核 | `s3-r1-control-plane-races.probe.test.ts` (5/5 pass) |
| B-38 | P2 | bug | S3-R2-03 | P2/P3 未走 P0/P1 复核 | `s3-r2-mode-intent-relay.probe.test.ts` (3/3 pass) |
| B-39 | P2 | bug | S3-R2-04 | P2/P3 未走 P0/P1 复核 | `s3-r2-mode-intent-relay.probe.test.ts` (3/3 pass) |
| B-40 | P2 | bug | S3-R3-02 | P2/P3 未走 P0/P1 复核 | `s3-r3-dispatch-collision-and-report-bounds.probe.test.ts` (3/3 pass) |
| B-41 | P2 | bug | S3-R3-03 | P2/P3 未走 P0/P1 复核 | `s3-r3-dispatch-collision-and-report-bounds.probe.test.ts` (3/3 pass) |
| B-42 | P2 | bug | S4-R1-03 | downgraded (P1->P2) | `s4-r1-pricing-pipeline.probe.test.ts` (6/6 pass), `falsify-s4-r1-03.probe.test.ts` (3/3 pass) |
| B-43 | P2 | bug | S4-R1-06 | P2/P3 未走 P0/P1 复核 | `s4-r1-pricing-pipeline.probe.test.ts` (6/6 pass) |
| B-44 | P2 | bug | S4-R1-09 | P2/P3 未走 P0/P1 复核 | `s4-r1-auth-admin.probe.test.ts` (3/3 pass) |
| B-45 | P2 | bug | S4-R2-01, S2-R2-03 | P2/P3 未走 P0/P1 复核 | `s4-r2-edge-cases.probe.test.ts` (1/1 pass), `s2-r2-read-edge-cases.probe.test.ts` (5/5 pass) |
| B-46 | P2 | bug | S4-R3-01 | P2/P3 未走 P0/P1 复核 | `s4-r3-auth-enroll-pricing.probe.test.ts` (2/2 pass) |
| B-47 | P2 | bug | S4-R3-02 | P2/P3 未走 P0/P1 复核 | `s4-r3-auth-enroll-pricing.probe.test.ts` (2/2 pass) |
| B-48 | P2 | bug | S5-R1-04 | P2/P3 未走 P0/P1 复核 | `s5-r1-data-ops.probe.test.ts` (9/9 pass) |
| B-49 | P2 | bug | S5-R3-01 | P2/P3 未走 P0/P1 复核 | `s5-r3-tz-and-cleanup.probe.test.ts` (2/2 pass) |
| B-50 | P2 | bug | S6a-R1-09 | P2/P3 未走 P0/P1 复核 | `s6a-r1-harness-relay-and-scan.probe.test.ts` (3/3 pass) |
| B-51 | P2 | bug | S6a-R2-04 | P2/P3 未走 P0/P1 复核 | `s6a-r2-cli-daemon.probe.test.ts` (5/5 pass) |
| B-52 | P2 | bug | S6a-R2-05 | P2/P3 未走 P0/P1 复核 | `s6a-r2-cli-daemon.probe.test.ts` (5/5 pass) |
| B-53 | P2 | bug | S6a-R3-03 | P2/P3 未走 P0/P1 复核 | `s6a-r3-service-cron-and-cli-args.probe.test.ts` (2/2 pass) |
| B-54 | P2 | bug | S6a-R3-04 | P2/P3 未走 P0/P1 复核 | `s6a-r3-agent-stale-config-and-beat.probe.test.ts` (1/1 pass) |
| B-55 | P2 | bug | S6a-R3-05 | P2/P3 未走 P0/P1 复核 | `s6a-r3-mode-intent-retry-order.probe.test.ts` (1/1 pass) |
| B-56 | P2 | bug | S6b-R1-08 | P2/P3 未走 P0/P1 复核 | `s6b-r1-parsers-correctness.probe.test.ts` (5/5 pass) |
| B-57 | P2 | bug | S6b-R2-01 | P2/P3 未走 P0/P1 复核 | `s6b-r2-parsers.probe.test.ts` (2/2 pass) |
| B-58 | P2 | bug | S6b-R3-01 | P2/P3 未走 P0/P1 复核 | `s6b-r3-parsers-and-quota.probe.test.ts` (3/3 pass) |
| B-59 | P2 | bug | S6b-R3-02 | P2/P3 未走 P0/P1 复核 | `s6b-r3-parsers-and-quota.probe.test.ts` (3/3 pass) |
| B-60 | P2 | bug | S6b-R3-04 | P2/P3 未走 P0/P1 复核 | 无独立探针（`static` 证据） |
| B-61 | P2 | maintainability | S5-R1-08 | P2/P3 未走 P0/P1 复核 | `s5-r1-data-ops.probe.test.ts` (9/9 pass) |
| B-62 | P2 | performance | S1-R1-05 | P2/P3 未走 P0/P1 复核 | `s1-r1-query-count.probe.test.ts` (1/1 pass) |
| B-63 | P2 | performance | S2-R1-09 | P2/P3 未走 P0/P1 复核 | `s2-r1-read-path.probe.test.ts` (10/10 pass) |
| B-64 | P2 | performance | S2-R2-06 | P2/P3 未走 P0/P1 复核 | 无独立探针（`static` 证据） |
| B-65 | P2 | performance | S3-R1-01 | downgraded (P1->P2) | `s3-r1-report-amplification.probe.test.ts` (4/4 pass), `falsify-s3-r1-01-check.probe.test.ts` (2/2 pass) |
| B-66 | P2 | performance | S4-R1-01 | downgraded (P1->P2) | `falsify-s4-r1-01-pricing-scan.probe.test.ts` (2/2 pass) |
| B-67 | P2 | performance | S4-R1-07 | P2/P3 未走 P0/P1 复核 | 无独立探针（`explain` 证据） |
| B-68 | P2 | performance | S5-R1-05 | P2/P3 未走 P0/P1 复核 | `s5-r1-data-ops.probe.test.ts` (9/9 pass) |
| B-69 | P2 | performance | S5-R1-06 | P2/P3 未走 P0/P1 复核 | `s5-r1-data-ops.probe.test.ts` (9/9 pass) |
| B-70 | P2 | performance | S6a-R1-08 | P2/P3 未走 P0/P1 复核 | `s6a-r1-harness-relay-and-scan.probe.test.ts` (3/3 pass) |
| B-71 | P2 | performance | S6b-R1-06 | P2/P3 未走 P0/P1 复核 | `s6b-r1-quota.probe.test.ts` (3/3 pass) |
| B-72 | P2 | reliability | S1-R1-02 | P2/P3 未走 P0/P1 复核 | `s1-r1-write-path.probe.test.ts` (11/11 pass) |
| B-73 | P2 | reliability | S1-R2-02 | P2/P3 未走 P0/P1 复核 | `s1-r2-ingest-edge-cases.probe.test.ts` (2/2 pass) |
| B-74 | P2 | reliability | S3-R1-06 | P2/P3 未走 P0/P1 复核 | `s3-r1-report-amplification.probe.test.ts` (4/4 pass) |
| B-75 | P2 | reliability | S3-R1-07 | P2/P3 未走 P0/P1 复核 | `s3-r1-control-plane-races.probe.test.ts` (5/5 pass) |
| B-76 | P2 | reliability | S3-R1-08 | P2/P3 未走 P0/P1 复核 | `s3-r1-control-plane-races.probe.test.ts` (5/5 pass) |
| B-77 | P2 | reliability | S3-R2-02 | P2/P3 未走 P0/P1 复核 | `s3-r2-gate-lifecycle.probe.test.ts` (2/2 pass) |
| B-78 | P2 | reliability | S4-R1-05 | P2/P3 未走 P0/P1 复核 | `s4-r1-pricing-pipeline.probe.test.ts` (6/6 pass) |
| B-79 | P2 | reliability | S4-R1-08 | P2/P3 未走 P0/P1 复核 | `s4-r1-auth-admin.probe.test.ts` (3/3 pass) |
| B-80 | P2 | reliability | S5-R1-07 | P2/P3 未走 P0/P1 复核 | `s5-r1-data-ops.probe.test.ts` (9/9 pass) |
| B-81 | P2 | reliability | S5-R2-02 | P2/P3 未走 P0/P1 复核 | `s5-r2-data-ops.probe.test.ts` (3/3 pass) |
| B-82 | P2 | reliability | S5-R2-03 | P2/P3 未走 P0/P1 复核 | `s5-r2-data-ops.probe.test.ts` (3/3 pass) |
| B-83 | P2 | reliability | S6a-R1-05 | P2/P3 未走 P0/P1 复核 | `s6a-r1-sync-queue-and-fetch.probe.test.ts` (5/5 pass) |
| B-84 | P2 | reliability | S6a-R1-06 | P2/P3 未走 P0/P1 复核 | `s6a-r1-sync-queue-and-fetch.probe.test.ts` (5/5 pass) |
| B-85 | P2 | reliability | S6a-R1-07 | P2/P3 未走 P0/P1 复核 | `s6a-r1-sync-queue-and-fetch.probe.test.ts` (5/5 pass) |
| B-86 | P2 | reliability | S6a-R2-02 | downgraded (P1->P2) | `s6a-r2-cli-daemon.probe.test.ts` (5/5 pass), `falsify-s6a-r2-02-queue-runonce.probe.test.ts` (3/3 pass) |
| B-87 | P2 | reliability | S6b-R1-05 | downgraded (P1->P2) | `s6b-r1-parsers-correctness.probe.test.ts` (5/5 pass), `falsify-s6b-r1-05-parsers.probe.test.ts` (3/3 pass) |
| B-88 | P2 | reliability | S6b-R2-02 | P2/P3 未走 P0/P1 复核 | `s6b-r2-parsers.probe.test.ts` (2/2 pass) |
| B-89 | P2 | security | S1-R1-06 | P2/P3 未走 P0/P1 复核 | `s1-r1-write-path.probe.test.ts` (11/11 pass) |
| B-90 | P2 | security | S6a-R3-01 | P2/P3 未走 P0/P1 复核 | `s6a-r3-git-remote-credentials.probe.test.ts` (2/2 pass) |
| B-91 | P2 | security | S6a-R3-02 | P2/P3 未走 P0/P1 复核 | `s6a-r3-credentials-mode-window.probe.test.ts` (1/1 pass) |
| B-92 | P2 | security | S6b-R1-07 | P2/P3 未走 P0/P1 复核 | `s6b-r1-quota.probe.test.ts` (3/3 pass) |
| B-93 | P2 | security | S6b-R2-03 | P2/P3 未走 P0/P1 复核 | `s6b-r2-quota-sanitization.probe.test.ts` (1/1 pass) |
| B-94 | P3 | bug | S5-R3-02 | P2/P3 未走 P0/P1 复核 | `s5-r3-tz-and-cleanup.probe.test.ts` (2/2 pass) |
| B-95 | P3 | bug | S6b-R3-03 | P2/P3 未走 P0/P1 复核 | `s6b-r3-parsers-and-quota.probe.test.ts` (3/3 pass) |
| B-96 | P3 | maintainability | S4-R1-10 | P2/P3 未走 P0/P1 复核 | `s4-r1-pricing-pipeline.probe.test.ts` (6/6 pass) |
| B-97 | P3 | reliability | S5-R1-09 | P2/P3 未走 P0/P1 复核 | 无独立探针（`static` 证据） |

## Findings

### B-01 [P0] parseOpenCodeUsage permanently loses streaming/in-flight assistant turns when cursor advances past time_created （来源：S6b-R1-01 (S6b R1)）

- **类别**：`bug`
- **证据位置**：`src/parsers/opencode.ts:97-130`、`src/parsers/opencode.ts:192`、`src/cli/cursor.ts:19`
- **触发路径**：tokenizer agent daemon tick -> runOnce() -> collectEvents() -> parseOpenCodeUsage()
- **问题描述**：parseOpenCodeUsage queries `WHERE m.time_created > ? ORDER BY m.time_created ASC` using `cursor.opencodeLastTimeCreated`, and unconditionally updates `maxTimeCreated = row.time_created` (src/parsers/opencode.ts:124) BEFORE filtering out non-assistant rows (line 127) and assistant rows with `totalTokens === 0` (line 130). When OpenCode is mid-turn/streaming, the `message` row already exists in `opencode.db` with `time_created = T1` and `tokens.total = 0`; when the turn finishes later, OpenCode updates `data` and `time_updated = T2` while `time_created` stays `T1`. On the next agent tick, `WHERE m.time_created > T1` excludes the completed row forever. Additionally, strict `>` misses any row sharing the exact same millisecond as `maxTimeCreated`.
- **源码/运行态证据**：src/parsers/opencode.ts:97-130, 192 advances `opencodeLastTimeCreated` to `1700000001000` on a streaming assistant message with `tokens.total = 0`; after updating `time_updated` and `tokens.total = 1950`, the second `parseOpenCodeUsage` call returns 0 events.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-01): tick1 emitted 0 events, advanced cursor.opencodeLastTimeCreated to 1700000001000, and tick2 after updating tokens.total=1950 emitted 0 events.
- **影响量化**：Any OpenCode LLM turn that is in-flight during a `tokenizer` collection tick (`runOnce` / `tokenizer run`) is permanently dropped and never billed or synced once it completes.
- **修复方案**：
  - **摘要**：Anchor OpenCode incremental cursor on `time_updated` with `>=` (or only advance past completed/terminal rows) so streaming messages completed after a tick are never skipped.
  - **草案（Code / SQL / Index）**：Track `opencodeLastTimeUpdated` (or `>= cutoff` on `COALESCE(m.time_updated, m.time_created)`), do not advance the high-water cursor past rows with `role === 'assistant' && totalTokens === 0` (or track pending message IDs / use `>= cutoff` relying on `opencode:<message_id>` server dedup), and stop advancing cursor on skipped unfinished rows.
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts (flip expectation on tick2.events to length 1)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P0` -> 最终 `P0`）。Confirmed at P0. In src/parsers/opencode.ts:118-130 and 192, `parseOpenCodeUsage` queries `WHERE m.time_created > ?` and updates `maxTimeCreated` at line 124 before filtering `message.role !== "assistant"` (line 127) and `totalTokens === 0` (line 130). In the production `runOnce()` loop (`src/cli/agent.ts:54-67`, `src/cli/collect.ts:36`), any in-flight OpenCode assistant turn observed while `tokens.total === 0` (or created in the same millisecond as a preceding message, or completing after a newer concurrent message) advances and persists `opencodeLastTimeCreated` in `~/.tokenizer/cursor.json`. Once OpenCode updates `data` (`tokens`, `cost`) and `time_updated` on completion while `time_created` stays immutable, the message is permanently excluded from all subsequent ticks with no automatic recovery, causing unrecoverable usage data loss and billing/cost undercounting (not an environment false positive and not covered by any known issue).
  - 复核实测：Code inspection at HEAD (7927e8e2cedb4b836b1bdba9ea1c171d168bc985, identical to baseline efa13f51e5aeb61a1167097d3c793a6b1d9f30fc across src/ app/ prisma/ public/ messages/ framework/):
- src/parsers/opencode.ts:97-130: `cutoff = config.cursor?.opencodeLastTimeCreated ?? 0`, SQL filters `where m.time_created > ? order by m.time_created asc` (lines 118-119), and line 124 unconditionally executes `if (row.time_created > maxTimeCreated) maxTimeCreated = row.time_created;` BEFORE skipping non-assistant messages (line 127: `if (message.role !== "assistant") continue;`), zero-token/streaming assistant messages (line 130: `if (totalTokens === 0) continue;`), and JSON parse errors (line 182). Line 192 writes `config.cursor.opencodeLastTimeCreated = maxTimeCreated;`. Although `m.time_updated` is selected at line 106, it is never used.
- src/cli/cursor.ts:19,38,104: `ParserCursor` persists `opencodeLastTimeCreated` without tracking `time_updated` or pending message IDs.
- src/cli/agent.ts:54-67: `runOnce()` reads the cursor, calls `collectEvents(config, cursor)` (`src/cli/collect.ts:36`), and persists the mutated cursor via `writeCursor(cursor)` on every sync tick, with no periodic reset or full rescan.

Commands run and observed outputs:
1. Re-ran existing probe:
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts`
   Output: `Test Files  1 passed (1)`, `Tests  5 passed (5)` (including `reproduces S6b-R1-01: parseOpenCodeUsage permanently drops streaming assistant message once cursor advances past time_created`).
2. Ran independent adversarial falsification probe `tests/evaluator/backend-review/falsify-s6b-r1-01-opencode-cursor.probe.test.ts`:
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-01-opencode-cursor.probe.test.ts`
   Output: `Test Files  1 passed (1)`, `Tests  2 passed (2)` — confirmed via full `runOnce()` path (with mkdtemp HOME and mocked `@/cli/fetch`, `@/quota/run`, `@/cli/harness`) that an in-flight assistant message (`tokens.total = 0` at `time_created = 1700000001000`) causes `cursor.json` to persist `opencodeLastTimeCreated: 1700000001000`, and after updating `time_updated = 1700000008000` and `tokens.total = 3100, cost = 0.042`, tick 2 uploads `[]` (`uploadedSourceEventIds = []`). Also confirmed same-ms `time_created` drop after a user message and out-of-order parallel session completion drop (`msg-stream-older` at `T=2000` dropped once `msg-done-newer` at `T=3000` advances cursor).
3. Verified default suite skip gate and TypeScript check:
   - `npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-01-opencode-cursor.probe.test.ts` -> `Test Files  1 skipped (1)`, `Tests  2 skipped (2)` (exit code 0).
   - `npx tsc --noEmit -p .` -> exit code 0.

### B-02 [P1] ingestUsageEvents lacks runtime field bounds and full NUL-byte sanitization, allowing one bad event to abort the entire batch （来源：S1-R1-01 (S1 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/usage/events/batch/route.ts:14-18`、`src/server/ingest.ts:17-30`、`src/server/ingest.ts:113-135`、`src/server/ingest.ts:138-179`、`src/server/ingest.ts:199-202`、`src/server/ingest.ts:218-258`、`src/shared/input-sanitization.ts:28-36`、`src/shared/usage.ts:72-85`
- **触发路径**：POST /api/usage/events/batch -> ingestUsageEvents -> ensureDevice / ensureProject / toRow / prisma.usageEvent.createMany / detectAndTrackUnpricedModels
- **问题描述**：ingestUsageEvents attempts defensive sanitization so one malformed event cannot pin an agent's queue forever, but validation and NUL-byte stripping are incomplete across multiple fields and createMany is not row-isolated: (1) invalid occurredAt produces Invalid Date and crashes createMany; (2) costUsd of NaN/Infinity throws DecimalError and >=1e10 overflows DECIMAL(18,8) (Postgres 22003); (3) normalizeTokenCount and computeTotalTokens do not clamp to INT4 max (2,147,483,647), so large token sums overflow INTEGER; (4) stripNullBytesDeep strips NUL bytes from object values but not object keys (Postgres 22P05); (5) non-string sourceEventId or optional string fields (e.g. model: 123) throw TypeError in stripNullBytesFromString; (6) sanitizeDeviceForIngest only cleans device.name, leaving NUL bytes in device.hostname/platform/metadata to crash ensureDevice; (7) ensureProject runs before toRow using unsanitized repoKey/workspacePath/projectName/gitRemote, so NUL bytes fail ensureProject and drop projectId to null; (8) detectAndTrackUnpricedModels receives unsanitized event.model, so one NUL-byte model aborts price detection for the whole batch.
- **源码/运行态证据**：Real-Postgres probe tests S1-R1-01a through S1-R1-01e all passed against postgresql://review:review@127.0.0.1:55460/backend_review: invalid occurredAt, costUsd=1e10 (Postgres 22003 numeric field overflow), costUsd=NaN, inputTokens+outputTokens=3_000_000_000, rawJson key containing \u0000, and non-string model each aborted the entire batch with 0 valid rows inserted; device.hostname with \u0000 rejected ensureDevice; repoKey with \u0000 set projectId=null; model with \u0000 suppressed tracking of another unpriced model in the same batch.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts`
  - 观察结果：11 passed (11), including reproduces S1-R1-01a..S1-R1-01e
- **影响量化**：Because src/cli/sync.ts retries failed 500 batches and keeps them in ~/.tokenizer/queue.jsonl, a single malformed event in a 25-event batch permanently blocks queue drainage for all 25 events, or silently drops projectId / model price detection.
- **修复方案**：
  - **摘要**：Validate and bound all ingest fields, strip NUL bytes from JSON keys and device/project/model fields before DB calls, and isolate or 400-reject malformed events.
  - **草案（Code / SQL / Index）**：Add runtime schema validation at the route boundary and inside toRow/sanitize: reject non-object/non-array payloads with 400; validate/clamp occurredAt (valid finite Date within sane bounds), costUsd (finite, >=0, <1e10), and token counts (clamp <= 2_147_483_647 in normalizeTokenCount and computeTotalTokens); update stripNullBytesDeep to sanitize object keys (`out[stripNullBytesFromString(k)]`); sanitize device.hostname/platform/metadata and event project/model strings before ensureDevice/ensureProject/detectAndTrackUnpricedModels; optionally isolate individual bad rows when createMany fails.
  - **回归测试**：Flip tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts S1-R1-01a..e into regression assertions verifying malformed events are rejected with 400 or isolated without failing valid sibling events, and NUL bytes in keys/device/project/model fields are stripped cleanly.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。All 8 failure modes in S1-R1-01 were verified at HEAD (7927e8e) via direct code inspection and real-Postgres HTTP-boundary tests through `POST /api/usage/events/batch`. The only nuance found during falsification is that raw JS `number` `NaN`/`Infinity` becomes `null` under `JSON.stringify`, so it cannot arrive as a JSON number over HTTP; however, `costUsd >= 1e10` (valid JSON number) and `costUsd: "NaN"` / `"Infinity"` (valid JSON strings accepted due to missing runtime schema validation in `app/api/usage/events/batch/route.ts:14-18`) still crash `ingestUsageEvents` and abort the entire batch. Real parsers (`src/parsers/claude.ts:222`, `src/parsers/aider.ts:25-60,132`, `src/parsers/opencode.ts:158,166`, `src/parsers/codex.ts:110`, `src/parsers/kimicode.ts:114`) can emit unvalidated `occurredAt`, unbounded tokens/cost, or `rawJson` with `\u0000` keys, and `src/cli/sync.ts:42-51,88,106-115` + `src/cli/agent.ts:69-72` retain failed 25-event batches in `queue.jsonl` without advancing `onBatchSynced`, permanently wedging queue drainage. This directly violates the module's stated invariant (`src/server/ingest.ts:10-12`, `src/shared/input-sanitization.ts:3-5`), justifying P1 severity.
  - 复核实测：1) Re-ran existing probe: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts` -> exit 0, 1 passed (11/11 tests passed, including `reproduces S1-R1-01a` through `S1-R1-01e`).
2) Wrote and ran independent HTTP-route falsification probe `tests/evaluator/backend-review/falsify-s1-r1-01.probe.test.ts` calling `POST /api/usage/events/batch` (`app/api/usage/events/batch/route.ts:10-33`) with `JSON.stringify` payloads against real Postgres (`backend-review-pg`): `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s1-r1-01.probe.test.ts` -> exit 0, 1 passed (7/7 tests passed). Verified over HTTP JSON: (a) `occurredAt: ""` aborts the whole batch (0 valid rows inserted); (b) `costUsd: Number.NaN` serializes to `null` via `JSON.stringify` (returns 200), so JS `NaN` as a number cannot cross HTTP JSON, BUT `costUsd: 1e10` (overflows `DECIMAL(18,8)`) and `costUsd: "NaN"` (valid JSON string accepted by unvalidated `request.json() as BatchUsageRequest`) both abort the entire batch (0 valid rows inserted); (c) `inputTokens: 3_000_000_000` (> INT4 max 2,147,483,647) aborts the entire batch; (d) `rawJson: { ["bad\u0000key"]: "ok" }` aborts the entire batch; (e) non-string `sourceEventId: 12345` and `model: 999` throw `TypeError` in `stripNullBytesFromString` (`src/server/ingest.ts:14-16`); (f) `\u0000` in `device.hostname`, `device.platform`, or `device.metadata` crashes `ensureDevice` (`src/server/ingest.ts:113-135`, `src/shared/input-sanitization.ts:28-31`); (g) `\u0000` in `repoKey` fails `ensureProject` (`src/server/ingest.ts:156-165`) leaving `projectId=null`, and `\u0000` in `model` causes `detectAndTrackUnpricedModels` (`src/server/ingest.ts:199`) to fail and return `newModelKeys: []` without creating a `ModelPrice` row for a valid unpriced sibling model in the same batch.
3) Verified `npx tsc --noEmit -p .` exited 0, `git -c core.filemode=false diff efa13f51e5aeb61a1167097d3c793a6b1d9f30fc..HEAD -- src/ app/ prisma/ public/ messages/ framework/` is empty, and `psql` confirmed 0 residual `review-falsify-%` rows.

### B-03 [P1] ensureProject creates duplicate name-only Project rows under concurrency and clobbers canonical repoKey names （来源：S1-R1-04 (S1 R1)）

- **类别**：`bug`
- **证据位置**：`src/server/ingest.ts:62-111`、`src/server/ingest.ts:156-165`、`prisma/schema.prisma:84-102`
- **触发路径**：POST /api/usage/events/batch -> ingestUsageEvents -> ensureProject
- **问题描述**：ensureProject has three data-integrity defects: (1) For name-only projects (repoKey=null, workspacePath=null), it executes non-atomic findFirst + create without any uniqueness constraint (Postgres @@unique([userId, workspacePath]) allows unlimited NULL workspacePaths). Concurrent device syncs race past findFirst and create duplicate Project rows for the same (userId, name), splitting UsageEvent.projectId across duplicates (already observed in seed data: 3 'Unknown Project' rows for review-seed-heavy); (2) An event with workspacePath and repoKey=null executes prisma.project.upsert({ where: { userId_workspacePath }, update: { name: fallbackName } }), which overwrites the canonical repoKey-derived Project.name with the local folder name; (3) The P2002 catch block in the repoKey branch (lines 78-92) does not handle a concurrent P2002 on userId_repoKey during prisma.project.update, causing ingestUsageEvents to catch the error at line 160 and ingest events with projectId=null.
- **源码/运行态证据**：Real-Postgres probes S1-R1-04a and S1-R1-04b passed: (a) concurrent ingestUsageEvents from Device A and Device B for a name-only project created >=2 duplicate Project rows for the same (userId, name, workspacePath=null); (b) an event with repoKey='github.com/org/canonical-repo-...' set Project.name='canonical-repo-...', and a subsequent event with repoKey=null and the same workspacePath overwrote Project.name to 'local-folder-...'. Seed DB inspection also showed 3 duplicate 'Unknown Project' rows (seed-prj-0088, seed-prj-0092, seed-prj-0096) for review-seed-heavy.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts`
  - 观察结果：Passed reproduces S1-R1-04a (>=2 duplicate Project rows) and S1-R1-04b (Project.name overwritten from canonical-repo to local-folder)
- **影响量化**：Duplicate Project rows fragment project cost/token dashboards, canonical project names flap between repo names and local directory names, and concurrent repoKey adoption drops projectId to null.
- **修复方案**：
  - **摘要**：Prevent duplicate name-only Project rows via partial unique index/upsert, stop workspacePath-only updates from clobbering repoKey project names, and handle concurrent P2002 in repoKey adoption.
  - **草案（Code / SQL / Index）**：1) In ensureProject's workspacePath-only branch, only set name on create or when existing.repoKey IS NULL (do not overwrite canonical repoKey names in update). 2) Add a partial unique index on Project (userId, name) WHERE workspacePath IS NULL AND repoKey IS NULL (via migration) and use INSERT ... ON CONFLICT DO NOTHING + SELECT (or advisory/serializable retry) for name-only projects. 3) Handle P2002 on userId_repoKey inside the adoption update fallback by re-reading by (userId, repoKey).
  - **回归测试**：Flip S1-R1-04a and S1-R1-04b probes to assert single Project row under concurrent name-only sync and preservation of canonical repoKey Project.name when workspacePath-only events arrive.
  - **需数据库迁移**：`是` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。All three data-integrity defects in ensureProject (src/server/ingest.ts:62-111) and ingestUsageEvents (src/server/ingest.ts:156-165) are real, reachable in production, and directly reproduced against PostgreSQL. (1) The name-only branch (lines 108-110) uses non-atomic findFirst + create with no uniqueness constraint on (userId, name) when workspacePath is null, creating duplicate Project rows under concurrent device syncs and fragmenting projectId-grouped summaries (src/server/summaries.ts:118,732-788). (2) The workspacePath-only branch (lines 100-105) unconditionally updates Project.name to fallbackName, clobbering canonical repoKey names whenever events arrive with workspacePath and repoKey=null (e.g. after a local folder is deleted/unlinked and src/cli/git.ts:39-43 returns null). (3) The repoKey P2002 catch block (lines 78-92) does not handle a concurrent P2002 on (userId, repoKey) during prisma.project.update (line 88), causing ingestUsageEvents (line 160) to swallow the error and store events with projectId=null. P1 severity holds because these are high-probability races and wrong-result/data-fragmentation defects on the primary usage ingest path.
  - 复核实测：Re-read src/server/ingest.ts:62-111,156-165, prisma/schema.prisma:84-102, src/cli/git.ts:34-71, src/server/summaries.ts:118,728-788, tests/evaluator/backend-review/seed.ts:391, and tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts:429-524; inspected Postgres table "Project" via psql and re-ran both the original probe and a new adversarial probe (tests/evaluator/backend-review/falsify-S1-R1-04.probe.test.ts):
1) Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts` -> 11/11 passed (including `reproduces S1-R1-04a` and `reproduces S1-R1-04b`).
2) Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-S1-R1-04.probe.test.ts` -> 2/2 passed:
   - `checks (1)`: concurrent name-only `ingestUsageEvents` calls created >=2 duplicate `Project` rows and `prisma.usageEvent.groupBy({ by: ["projectId"] })` returned >=2 groups for the same project name (matching `getProjectSummaryImpl` at `src/server/summaries.ts:732-788`).
   - `checks (3)`: concurrent repoKey adoption (Device A adopting `repoKey` on an existing `workspacePath` row while Device B simultaneously synced another `workspacePath` with the same `repoKey`) triggered `Unique constraint failed on the fields: (userId, repoKey)` (P2002) at `src/server/ingest.ts:88` on the first iteration, caught by `ingestUsageEvents` at `src/server/ingest.ts:160`, logging `ensureProject failed for repo:...; ingesting events without project link` and persisting `UsageEvent.projectId = null`.
3) DB inspection (`psql ... -c '\d "Project"'`): `"Project_userId_workspacePath_key" UNIQUE, btree ("userId", "workspacePath")` has no NULLS NOT DISTINCT or partial unique index for `(userId, name) WHERE workspacePath IS NULL`. Note: the 3 `'Unknown Project'` rows (`seed-prj-0088`, `seed-prj-0092`, `seed-prj-0096`) in the seeded DB were explicitly created by `tests/evaluator/backend-review/seed.ts:391` (`i % 4 === 0 ? "Unknown Project" : slug`), not via `ensureProject`, though the underlying `ensureProject` race itself is independently confirmed by the probes.
4) Code-level trigger realism: `src/cli/git.ts:39-43,60-71` leaves `repoKey` unset whenever `git rev-parse --show-toplevel` fails (e.g. deleted/moved folder or missing `.git`/remote), so a subsequent sync with `workspacePath` and `repoKey=null` realistically hits `src/server/ingest.ts:100-105` and overwrites the canonical `repoKey`-derived `Project.name` with `fallbackName`.

### B-04 [P1] /api/summary and /api/summary/daily ignore User.timezone and hardcode Asia/Shanghai （来源：S2-R1-07 (S2 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/summary/route.ts:13`、`app/api/summary/daily/route.ts:16`
- **触发路径**：GET /api/summary, GET /api/summary/daily
- **问题描述**：`GET /api/summary` (`app/api/summary/route.ts:13`) and `GET /api/summary/daily` (`app/api/summary/daily/route.ts:16`) call `getDailySummary(tenantId)` / `getDailySummary(session.user.id, range)` without passing the user's configured `User.timezone`, so `getDailySummaryImpl` falls back to `"Asia/Shanghai"`. In contrast, `app/page.tsx:84` passes `await getUserTimezone(tenantId)`, causing API daily buckets and `localDateRange` dates to diverge by up to a full day from the web UI for users outside UTC+8.
- **源码/运行态证据**：app/api/summary/route.ts:13, app/api/summary/daily/route.ts:16 vs app/page.tsx:84, 344; probe `reproduces S2-R1-07` sets `User.timezone = "America/Los_Angeles"` with an event at `2026-12-06T18:00:00Z` (`2026-12-06 10:00` LA) and observes both `/api/summary/daily` and `/api/summary` bucket it under `"2026-12-07"`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `/api/summary/daily` and `/api/summary` bucketed a `2026-12-06T18:00:00Z` event for an `America/Los_Angeles` user under `["2026-12-07"]`.
- **影响量化**：All non-UTC+8 users querying `/api/summary` or `/api/summary/daily` receive daily series aligned to China Standard Time instead of their configured timezone.
- **修复方案**：
  - **摘要**：Look up `await getUserTimezone(userId)` in `app/api/summary/route.ts` and `app/api/summary/daily/route.ts` and pass it to `getDailySummary`.
  - **草案（Code / SQL / Index）**：const tz = await getUserTimezone(userId);
const daily = await getDailySummary(userId, range, tz);
  - **回归测试**：Flip `reproduces S2-R1-07` to assert the event at `2026-12-06T18:00:00Z` is bucketed under `"2026-12-06"` for `America/Los_Angeles`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Finding S2-R1-07 holds as stated and could not be disproved. Neither app/api/summary/route.ts:13 nor app/api/summary/daily/route.ts:16 resolves User.timezone via getUserTimezone() before calling getDailySummary(), causing getDailySummaryImpl (src/server/summaries.ts:912) to fall back to "Asia/Shanghai". Git history confirms that commit 7da0cb0 threaded getUserTimezone() through page components (including app/page.tsx:84,344) while leaving the two documented API endpoints untouched. Although the Next.js web UI uses Server Components rather than fetching /api/summary*, these endpoints are documented read APIs whose daily series return systematically wrong per-day totals and x-axis dates (diverging by up to 1 full calendar day from the web UI) for 100% of requests from non-UTC+8 users, matching P1 ("high-probability wrong results").
  - 复核实测：Verified directly in code at HEAD:
1. app/api/summary/route.ts:13 calls `getDailySummary(tenantId)` without `getUserTimezone(tenantId)`.
2. app/api/summary/daily/route.ts:16 calls `getDailySummary(session.user.id, range)` without `getUserTimezone(session.user.id)`.
3. src/server/summaries.ts:909-946 (`getDailySummaryImpl`) defaults `timezone` to `"Asia/Shanghai"`, affecting both SQL `AT TIME ZONE ${timezone}` (line 919) and `localDateRange(timezone, days)` (line 935).
4. In contrast, app/page.tsx:84,344 loads `const tz = await getUserTimezone(tenantId)` and passes `tz` to `getDailySummary(tenantId, range, tz)`.
5. README.md:154-156 documents `GET /api/summary` and `GET /api/summary/daily` as public read endpoints, and docs/analysis/2026-08-08-repo-strategy/batch-plans/BL-DEVICE-DECOUPLE.md:88,114 treats `/api/summary` as a supported downstream contract.

Commands run and observed outputs:
- `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts -t "S2-R1-07"` -> `1 passed | 9 skipped (10)` (`reproduces S2-R1-07` passed, duration 776ms).
- `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s2-r1-07.probe.test.ts` -> `Test Files 1 passed (1), Tests 2 passed (2)` (duration 1.27s): confirmed >50 differing dates on seeded user `review-seed-light-1` (`America/Los_Angeles`) between `/api/summary` + `/api/summary/daily` vs `getDailySummary(seedUserId, "all", tz)`, and confirmed both the event bucket and `localDateRange` end date shift from `2026-12-06` to `2026-12-07` at `2026-12-06T18:00:00.000Z`.
- `npx vitest run tests/evaluator/backend-review/falsify-s2-r1-07.probe.test.ts` -> `Test Files 1 skipped (1), Tests 2 skipped (2)` (default `npm test` remains unaffected).

### B-05 [P1] Cross-project dispatch taskId collision in POST /api/harness/report drops second project UsageEvent and mutates first project model （来源：S3-R3-01 (S3 R3)）

- **类别**：`bug`
- **证据位置**：`app/api/harness/report/route.ts:837-898`、`prisma/schema.prisma:218`、`prisma/schema.prisma:536`、`framework/templates/claude/autonomous/gate-arbiter.workflow.js:402-413`
- **触发路径**：Agent runHarnessSync -> reportHarnessState -> POST /api/harness/report with dispatchRuns[].usageCapture = "materialize" across two repositories on the same device
- **问题描述**：Dispatch usage materialization in POST /api/harness/report derives UsageEvent.sourceEventId solely from `dispatch:${run.taskId}` under the device-scoped unique key `@@unique([deviceId, source, sourceEventId])` (`deviceId_source_sourceEventId`), without scoping by `harnessProjectId` or `repoKey`. Meanwhile, `HarnessDispatchRun` is scoped per `harnessProjectId` (`@@unique([harnessProjectId, runId])`), and the framework's dispatch task ID generator (`makeDispatchTaskId(batch, role, wakeN, fixRound)` in `gate-arbiter.workflow.js:402-413`) omits any repository identifier (producing deterministic IDs like `BL-001-evaluator-w1-r0`). When two harness projects on the same device share a `taskId`, the second project's `tx.usageEvent.upsert` collides with the first project's row and executes `update: {}`, silently dropping the second project's materialized `UsageEvent`. In addition, the `model: null` backfill `tx.usageEvent.updateMany` (`app/api/harness/report/route.ts:850-860`) lacks a `projectId`/`repoKey` predicate, so the second project's report overwrites the first project's `UsageEvent.model`.
- **源码/运行态证据**：In `app/api/harness/report/route.ts:850-897`, both `tx.usageEvent.updateMany` and `tx.usageEvent.upsert` key solely on `(deviceId: token.deviceId, source: dispatchUsageSource, sourceEventId: `dispatch:${run.taskId}`)`. In the probe, Repo A and Repo B on the same device both report `taskId = "BL-001-evaluator-w1-r0"` with `usageCapture = "materialize"`: `harnessDispatchRun` contains 2 rows, `usageEvent` for Repo B has 0 rows, and Repo A's `usageEvent.model` (originally `null`) is overwritten to `"gpt-5.4"` by Repo B's report while keeping Repo A's `inputTokens = 1000`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r3-dispatch-collision-and-report-bounds.probe.test.ts`
  - 观察结果：Passed (3/3 tests, 476ms): `reproduces S3-R3-01` verified 2 HarnessDispatchRun rows, 0 UsageEvents for Repo B, and Repo A's UsageEvent.model mutated from null to "gpt-5.4".
- **影响量化**：Two repositories on the same device using matching batch/task IDs (e.g., `BL-001-evaluator-w1-r0`) silently lose all materialized Codex/Kimi dispatch token usage and batch cost for the second repository, and the second repository can overwrite the first repository's `UsageEvent.model`.
- **修复方案**：
  - **摘要**：Scope dispatch UsageEvent sourceEventId and model backfill per harnessProjectId/repoKey while retaining backward compatibility with existing same-repo `dispatch:<taskId>` rows.
  - **草案（Code / SQL / Index）**：Scope materialized dispatch `sourceEventId` by project identity while preserving idempotency for existing rows: check for a legacy `dispatch:${run.taskId}` row matching `repoKey: report.repoKey` (or `projectId: linked?.id`) before falling back to `dispatch:${project.id}:${run.taskId}` for new rows, and constrain the `model: null` backfill `updateMany` with `repoKey: report.repoKey` (or `harnessProject`'s linked `projectId`) so one repository never mutates another's `UsageEvent.model`.
  - **回归测试**：tests/evaluator/backend-review/s3-r3-dispatch-collision-and-report-bounds.probe.test.ts (flip assertions to expect 1 UsageEvent per project and isolated model backfills)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Falsification failed: the defect is real and holds at P1. Both code inspection and end-to-end execution from agent `scanHarnessDispatchRuns` through `POST /api/harness/report` and `getBatchCost` confirm that `UsageEvent` materialization keys solely on `(deviceId, source, "dispatch:" + taskId)` while `makeDispatchTaskId` omits repo identity and `HarnessDispatchRun` is project-scoped. When two repositories on the same device share a deterministic `taskId` (such as `BL-001-evaluator-w1-r0`) with `usageCapture = "materialize"` (codex), the second repository's `UsageEvent` is silently dropped (making its `getBatchCost` and usage summaries omit the dispatch usage) and its `model: null` backfill `updateMany` overwrites the first repository's `UsageEvent.model`.
  - 复核实测：1) Direct code inspection at HEAD (7927e8e2cedb4b836b1bdba9ea1c171d168bc985, diff vs baseline efa13f51e5aeb61a1167097d3c793a6b1d9f30fc across src/ app/ prisma/ public/ messages/ framework/ is empty):
- `framework/templates/claude/autonomous/gate-arbiter.workflow.js:402-413`: `makeDispatchTaskId(batch, role, wakeN, fixRound)` generates `${batch}-${role}-w${wake}-r${round}` without any repository identifier.
- `framework/templates/claude/dispatch/sandbox-profile.sh:978,994`: writes `.harness-dispatch/run-meta-${E_TASK_ID}.json` per repository without a `run_id` field (`src/cli/harness-dispatch.ts:383-384` falls back `runId = safeId(run.run_id) ?? taskId`).
- `framework/templates/claude/dispatch/extract-run-usage.py:120-123`: codex adapter sets `usage_capture = "materialize"` because sandboxed codex runs `--ephemeral` and leaves no home session files.
- `prisma/schema.prisma:536`: `HarnessDispatchRun` uses `@@unique([harnessProjectId, runId])` (project-scoped), whereas `prisma/schema.prisma:218`: `UsageEvent` uses `@@unique([deviceId, source, sourceEventId])` (device-scoped).
- `app/api/harness/report/route.ts:850-897`: `tx.usageEvent.updateMany` (lines 850-860) filters only by `{ deviceId: token.deviceId, source: dispatchUsageSource, sourceEventId: "dispatch:${run.taskId}", model: null }` without `projectId` or `repoKey`, and `tx.usageEvent.upsert` (lines 861-897) keys on `deviceId_source_sourceEventId` with `sourceEventId: "dispatch:${run.taskId}"` and `update: {}`.
- `src/server/harness-cost.ts:185-223`: `loadPhaseUsage` aggregates batch compute tokens and cost from `UsageEvent` filtered by `projectId` / `repoKey`.

2) Commands run and observed outputs:
- Re-ran existing probe:
  `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r3-dispatch-collision-and-report-bounds.probe.test.ts`
  -> Exit 0: `Test Files  1 passed (1)`, `Tests  3 passed (3)` (`473ms`).
- Created and ran independent end-to-end probe `tests/evaluator/backend-review/falsify-s3-r3-01.probe.test.ts` (two real temp git repos via `scanHarnessDispatchRuns` -> `POST /api/harness/report` -> `getBatchCost`):
  `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s3-r3-01.probe.test.ts`
  -> Exit 0: `Test Files  1 passed (1)`, `Tests  1 passed (1)` (`955ms`), confirming 2 `HarnessDispatchRun` rows, 0 `UsageEvent` rows for Repo B, Repo A's `UsageEvent.model` mutated from `null` to `"gpt-5.4"`, and `getBatchCost` returning `totalComputeTokens = 0` and `totalCostUsd = 0` for Repo B despite 59,000 reported dispatch tokens.
- Type check: `npx tsc --noEmit -p .` -> Exit 0.
- DB cleanup check via `psql`: `SELECT count(*) FROM "User" WHERE id LIKE 'review-falsify-s3r301-%';` -> `0`.

### B-06 [P1] POST /api/admin/pricing/scan never retries existing 'failed' or 'detected' ModelPrice rows （来源：S4-R1-02 (S4 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/admin/pricing/scan/route.ts:25-51`、`src/server/pricing/detect.ts:35`、`src/shared/model-price.ts:33-38`、`src/server/pricing/trigger.ts:16-17`
- **触发路径**：POST /api/admin/pricing/scan (dryRun=false) / Scan now button on /admin/pricing
- **问题描述**：POST /api/admin/pricing/scan filters out all existing ModelPrice keys before planning and only passes newly inserted detectedKeys to maybeTriggerPriceLookup(). Existing rows in status 'failed' (from transient catalog/LLM failures) or 'detected' (accumulated while PRICING_AUTO_ENABLED=0) are never retried by Scan now, contradicting REPROCESSABLE_STATUSES and trigger.ts documentation.
- **源码/运行态证据**：app/api/admin/pricing/scan/route.ts:25-33 excludes existingKeys via planModelPriceDetection(..., existingKeys) and lines 49-51 only trigger maybeTriggerPriceLookup(detectedKeys). Probe S4-R1-02 confirmed that with pre-existing 'failed' and 'detected' ModelPrice rows and PRICING_AUTO_ENABLED=1, POST /api/admin/pricing/scan ({ dryRun: false }) returns toDetect: 0, omits both keys from summary.newKeys, and schedules 0 after() callbacks.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-02): scan returned summary.toDetect=0, excluded pre-existing failed/detected keys, and scheduled 0 after() lookup tasks.
- **影响量化**：Transient lookup failures ('failed') and models detected during dark-launch ('detected' while PRICING_AUTO_ENABLED=0) are permanently stuck and never retried by Scan now; admins must manually click Re-lookup row by row.
- **修复方案**：
  - **摘要**：Include all ModelPrice rows in REPROCESSABLE_STATUSES ('detected', 'failed') when scheduling lookups in POST /api/admin/pricing/scan.
  - **草案（Code / SQL / Index）**：In app/api/admin/pricing/scan/route.ts, fetch existing rows with status: true (or query prisma.modelPrice.findMany({ where: { status: { in: REPROCESSABLE_STATUSES } }, select: { modelKey: true } }) after createMany) and pass all reprocessable modelKeys to maybeTriggerPriceLookup(reprocessableKeys).
  - **回归测试**：Add integration test verifying POST /api/admin/pricing/scan ({ dryRun: false }) enqueues pre-existing 'failed' and 'detected' ModelPrice rows into maybeTriggerPriceLookup.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Finding S4-R1-02 could not be disproved and is confirmed at P1. POST /api/admin/pricing/scan filters out all existing ModelPrice keys before planning and only triggers maybeTriggerPriceLookup() for newly inserted detectedKeys, so pre-existing 'failed' rows and 'detected' backlog rows (e.g., from dark-launch with PRICING_AUTO_ENABLED=0) are deterministically ignored even when active UsageEvent rows exist, violating the retry contract documented in src/shared/model-price.ts:16,33-38, src/server/pricing/trigger.ts:16-17, and docs/auto-pricing.md:78-83 and leaving models unpriced until manually clicked one-by-one via Re-lookup.
  - 复核实测：Code inspection at HEAD (7927e8e, product code identical to baseline efa13f5):
- app/api/admin/pricing/scan/route.ts:23-33 queries `prisma.modelPrice.findMany({ select: { modelKey: true } })`, builds `existingKeys`, and calls `planModelPriceDetection(distinct.map(...), existingKeys)` which skips every key in `existingKeys` at src/server/pricing/detect.ts:35 (`if (existingKeys.has(key)) continue;`).
- app/api/admin/pricing/scan/route.ts:49-51 only invokes `maybeTriggerPriceLookup(detectedKeys)` where `detectedKeys` (line 33) contains solely newly planned `detected` rows.
- Cross-repo search (`rg -n "REPROCESSABLE_STATUSES|pricing/scan|maybeTriggerPriceLookup|runPriceLookups" src/ app/`) confirms only 3 callers of `maybeTriggerPriceLookup`: `app/api/usage/events/batch/route.ts:29` (only newly inserted keys), `app/api/admin/pricing/review/route.ts:58` (single-row manual `relookup`), and `app/api/admin/pricing/scan/route.ts:50`. No caller ever passes `failed` rows to `runPriceLookups()`, leaving `MODEL_PRICE_STATUS.failed` in `REPROCESSABLE_STATUSES` (`src/shared/model-price.ts:35-38`, `src/server/pricing/lookup.ts:27,45`) unreachable and contradicting `src/shared/model-price.ts:16` ("retried on the next scan"), `src/server/pricing/trigger.ts:16-17` ("left as `failed` rows for the next scan to retry"), and the dark-launch rollout in `docs/auto-pricing.md:78-83`.

Live DB & probe outputs observed:
1. Seeded DB query via `DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c "SELECT mp.\"modelKey\", mp.status, count(ue.id) AS usage_rows FROM \"ModelPrice\" mp LEFT JOIN \"UsageEvent\" ue ON lower(ue.model) = mp.\"modelKey\" WHERE mp.status IN ('detected', 'failed') GROUP BY mp.\"modelKey\", mp.status ORDER BY mp.status, mp.\"modelKey\";"` returned 11 reprocessable rows (7 `detected` including `gemini-3.5-flash-exp` with 5055 `UsageEvent` rows and `gpt-5.6-codex-preview` with 3757 `UsageEvent` rows; 4 `failed`).
2. Existing probe `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts` exited 0 (6 passed, including `reproduces S4-R1-02: pricing/scan ignores existing failed and detected ModelPrice rows`).
3. Independent falsification probe `tests/evaluator/backend-review/falsify-s4-r1-02.probe.test.ts` run with `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s4-r1-02.probe.test.ts` exited 0 (2 passed):
   - Confirmed even when active `UsageEvent` rows exist for pre-existing `failed` and `detected` `ModelPrice` rows under `PRICING_AUTO_ENABLED=1`, `POST /api/admin/pricing/scan` (`dryRun: false`) returns `summary.toDetect=0`, omits both keys from `summary.newKeys`, and schedules 0 `after()` callbacks — while calling `runPriceLookups([failedKey, detectedKey])` directly with mocked catalog `fetch` transitions both rows to `auto_applied`.
   - Confirmed `POST /api/admin/pricing/scan` (`dryRun: true`) on the seeded DB returns `summary.toDetect=0` and `summary.newKeys=[]` despite 11 `ModelPrice` rows in `REPROCESSABLE_STATUSES`.
4. Confirmed gating and cleanup: `npx vitest run tests/evaluator/backend-review/falsify-s4-r1-02.probe.test.ts` (without `BACKEND_REVIEW_DB_URL`) exited 0 with `2 skipped`; post-test `psql` check `SELECT count(*) FROM "ModelPrice" WHERE "modelKey" LIKE 'review-%';` returned `0`.

### B-07 [P1] Overlapping runOnce/collect/sync clobbers queue.jsonl after cursor.json advances, permanently losing events （来源：S6a-R1-01 (S6a R1)）

- **类别**：`bug`
- **证据位置**：`src/cli/agent.ts:54-72`、`src/cli/index.ts:49-72`、`src/cli/collect.ts:72-75`、`src/cli/sync.ts:11-21`、`src/cli/sync.ts:92-117`
- **触发路径**：`tokenizer agent` (`runAgent` -> `runOnce`) or cron `tokenizer run` overlapping with manual `tokenizer run` / `tokenizer collect` / `tokenizer sync`
- **问题描述**：acquireAgentLock() only guards `runAgent()` (`tokenizer agent`), leaving `runOnce()` (`tokenizer run`), `tokenizer collect`, `tokenizer sync`, and cron fallback runs completely uncoordinated on `queue.jsonl` and `cursor.json`. While `updateState()` wraps `state.json` with `withFileLock()`, `readQueue`/`writeQueue`/`readCursor`/`writeCursor`/`clearQueue` only use per-write `writeFileAtomic()` without a read-modify-write lock. If a manual `tokenizer run`/`tokenizer collect` or an overlapping cron `tokenizer run` runs while `runOnce()` is mid-`syncEvents()` (awaiting network batch upload or retry backoff), Run 2 reads the already-committed cursor, collects new events E2, writes E2 into `queue.jsonl`, and advances `cursor.json`; when Run 1 finishes its batch, `onBatchSynced` (`writeQueue(remaining)`) and `clearQueue()` overwrite `queue.jsonl` with Run 1's stale slice and then truncate it empty—permanently losing E2 while `cursor.json` remains advanced past E2.
- **源码/运行态证据**：`src/cli/agent.ts:54-72` performs unlocked `readCursor() -> collectEvents() -> readQueue() -> writeQueue(events) -> writeCursor(cursor) -> syncEvents(..., { onBatchSynced: ({ remaining }) => writeQueue(remaining) }) -> clearQueue()`. `src/cli/index.ts:49-72` invokes `collect`, `sync`, and `runOnce()` with no lock. `src/cli/atomic-file.ts:9-10` and `src/cli/config.ts:148-150` document that scheduled runs and manual `tokenizer run` overlap by design, yet only `state.json` uses `withFileLock`. Probe `s6a-r1-sync-queue-and-fetch.probe.test.ts` verified that `codex-e2` collected during an active `runOnce()` upload is wiped from `queue.jsonl` (`[]`) while `cursor.json` stays at byte offset 200 and a subsequent `runOnce()` collects 0 events.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-01): `syncedByServer` received only `["codex-e1"]`, `queue.jsonl` became empty (`[]`), `cursor.json` stayed at size 200, and a subsequent `runOnce()` collected 0 events.
- **影响量化**：Permanent silent local loss of usage events whenever a manual `tokenizer run`/`collect` or overlapping cron run executes while a background sync is in flight (including during 5s/15s batch retries or multi-batch backfills).
- **修复方案**：
  - **摘要**：Coordinate `runOnce`/`collect`/`sync` with a sync lock and perform set-difference removal of synced event IDs under `withFileLock(queuePath)` instead of blind `writeQueue(remaining)`/`clearQueue()` overwrites.
  - **草案（Code / SQL / Index）**：// Guard collect/cursor/queue phase with withFileLock(queuePath) and remove only synced IDs on batch completion:\nfunction removeSyncedFromQueue(syncedIds: Set<string>) {\n  updateFileAtomic(queuePath, (raw) => {\n    const remaining = parseQueueLines(raw).filter((e) => !syncedIds.has(`${e.source}:${e.sourceEventId}`));\n    return remaining.length ? remaining.map((e) => JSON.stringify(e)).join("\\n") + "\\n" : "";\n  });\n}\n// Plus acquire a non-blocking/timed sync.lock around runOnce()/sync()/collect() so overlapping runs serialize or skip cleanly.
  - **回归测试**：Flip `reproduces S6a-R1-01` in `tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts` to assert `codex-e2` survives in `queue.jsonl` or is uploaded by Run 2 without clobbering, and add a concurrent `runOnce` + `collect` test in `tests/cli/agent-sync-checkpoint.test.ts`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Confirmed at P1. `acquireAgentLock()` only guards `runAgent()`, while `runOnce()` (`tokenizer run` / cron fallback), `tokenizer collect`, and `tokenizer sync` read/write `queue.jsonl` and `cursor.json` without `withFileLock()` or a sync coordination lock. Adversarial check nuance: `tokenizer collect` (`src/cli/index.ts:49-57`) calls `collectEvents(config)` without `cursor` so it does not itself advance `cursor.json` (unlike the original probe's manual `collectEvents`+`writeCursor` sequence), and if two overlapping `runOnce()` calls both succeed, Run 2 still uploads `E2` from its in-memory `events` array. However, an independent probe using two genuine `runOnce()` calls (`falsify-S6a-R1-01-concurrency.probe.test.ts`) proves permanent event loss occurs cleanly without manual helper stitching whenever Run 2 (`runOnce()`, or `runOnce()` overlapping `tokenizer sync`) persists `queue.jsonl` and advances `cursor.json` while Run 1 is mid-`syncEvents()` (up to 60s timeout + 5s/15s retries per 25-event batch, or multi-batch backfills) and Run 2 fails `syncEvents()` or is interrupted before uploading `E2`, after which Run 1's `onBatchSynced` (`writeQueue(remaining)`) and `clearQueue()` truncate `queue.jsonl` while `cursor.json` stays advanced past `E2`. Because overlapping scheduled and manual `tokenizer run` invocations are explicitly by design (`src/cli/atomic-file.ts:9-10`, `src/cli/config.ts:148-150`), this high-probability concurrency race on the durable write-ahead queue and cursor checkpoint holds at P1.
  - 复核实测：Source verification at HEAD:
- `src/cli/agent.ts:131`: `acquireAgentLock()` is only called in `runAgent()`. `runOnce()` (`src/cli/agent.ts:39-112`) acquires no lock and runs unlocked `readCursor()` (L54) -> `collectEvents(config, cursor)` (L55) -> `readQueue()` (L56) -> `writeQueue(events)` (L61) -> `writeCursor(cursor)` (L67) -> `syncEvents(..., { onBatchSynced: ({ remaining }) => writeQueue(remaining) })` (L69-71) -> `clearQueue()` (L72).
- `src/cli/index.ts:49-72`: `collect`, `sync`, and `run` (`runOnce()`) invoke queue/cursor operations with no lock. `src/cli/service-cron.ts:22` schedules `*/${syncMinutes} * * * * ${binPath} run`.
- `src/cli/collect.ts:72-75`, `src/cli/sync.ts:11-21,92-117`, `src/cli/cursor.ts:32-48`: all queue/cursor reads are unlocked and writes use bare `writeFileAtomic()` (no `withFileLock()`), unlike `updateState()` (`src/cli/config.ts:147-164`) which uses `updateFileAtomic()`. `src/cli/atomic-file.ts:9-10` and `src/cli/config.ts:148-150` confirm scheduled runs and manual `tokenizer run` overlap by design.

Commands run & observed outputs:
1. Original probe (`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts`): exited 0, `Test Files 1 passed (1)`, `Tests 5 passed (5)` (615ms), including `reproduces S6a-R1-01` (333ms).
2. Independent adversarial probe (`tests/evaluator/backend-review/falsify-S6a-R1-01-concurrency.probe.test.ts`) using two genuine `runOnce()` calls (Run 1 held mid-`syncEvents()` with `codex-e1`, Run 2 collecting `codex-e2`, writing `queue.jsonl` + advancing `cursor.json` to size 200, then failing `syncEvents()` with 413 before Run 1 finishes and runs `writeQueue(remaining)` + `clearQueue()`):
   - Combined run (`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts tests/evaluator/backend-review/falsify-S6a-R1-01-concurrency.probe.test.ts`): exited 0, `Test Files 2 passed (2)`, `Tests 6 passed (6)` (633ms) — `syncedByServer` had only `["codex-e1"]`, `queue.jsonl` became `[]`, `cursor.json` remained at size 200, and Run 3 `runOnce()` sent `0` events.
   - Default skip gate (`npx vitest run tests/evaluator/backend-review/falsify-S6a-R1-01-concurrency.probe.test.ts` without `BACKEND_REVIEW_DB_URL`): exited 0, `Test Files 1 skipped (1)`, `Tests 1 skipped (1)` (257ms).

### B-08 [P1] Unbounded module-level git.ts cache freezes gitBranch, gitCommit, and null repo lookups for daemon lifetime （来源：S6a-R1-02 (S6a R1)）

- **类别**：`bug`
- **证据位置**：`src/cli/git.ts:13`、`src/cli/git.ts:15-21`、`src/cli/git.ts:34-58`、`src/cli/agent.ts:55`
- **触发路径**：`tokenizer agent` (`runAgent` -> `tick` -> `sync` -> `runOnce` -> `collectEvents` -> `enrichEventsWithGit`)
- **问题描述**：`src/cli/git.ts` stores `GitInfo | null` in an unbounded module-level `const cache = new Map<string, GitInfo | null>()` with zero TTL or invalidation. In the long-running `tokenizer agent` daemon (which runs for days/weeks), the first `collectEvents()` call for a workspace permanently freezes `gitBranch`, `gitCommit`, `gitRemote`, and `repoKey` (or `null` if initialized later) to the values observed at daemon startup. Additionally, `git()` (`git.ts:15-21`) invokes `execFileSync("git", ...)` without a `timeout`, and keying by `workspacePath` rather than repo root spawns 4 `git` subprocesses per distinct subdirectory.
- **源码/运行态证据**：`src/cli/git.ts:13,34-58` caches `{ localWorkspacePath, repoKey, gitRemote, gitBranch, gitCommit }` or `null` into `cache` indefinitely. `src/cli/agent.ts:55,223-225` calls `collectEvents` -> `enrichEventsWithGit` on every sync tick inside the persistent `runAgent()` process. Probe `s6a-r1-git-cache.probe.test.ts` verified that after `git checkout -b feat/new-work` and a new commit, `enrichEventsWithGit` still stamps `gitBranch="main"` and the initial `gitCommit`, and after `git init` + `git remote add origin` in a previously uninitialized directory, `repoKey` and `gitCommit` remain `null`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-git-cache.probe.test.ts`
  - 观察结果：PASS (2/2 in `s6a-r1-git-cache.probe.test.ts`): after `git checkout -b feat/new-work` + new commit, `enrichEventsWithGit` returned `gitBranch="main"` and `firstCommit`; after `git init` + remote add, `repoKey` and `gitCommit` stayed `null`.
- **影响量化**：Every UsageEvent recorded after the user switches branches, commits, or runs `git init` carries stale startup `gitBranch`/`gitCommit` (or missing `repoKey`) for the remaining lifetime of the daemon process.
- **修复方案**：
  - **摘要**：Scope git enrichment cache to a single `collectEvents` / `enrichEventsWithGit` invocation (or use a short 30-60s bounded LRU keyed by path/root) and pass `timeout: 5_000` to `execFileSync`.
  - **草案（Code / SQL / Index）**：const GIT_INFO_TTL_MS = 30_000;\nconst MAX_GIT_CACHE_ENTRIES = 500;\nfunction git(args: string[], cwd: string): string | null {\n  try { return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { return null; }\n}\n// In enrichEventsWithGit(): create a per-run Map (or check Date.now() - entry.at < GIT_INFO_TTL_MS and evict oldest beyond MAX_GIT_CACHE_ENTRIES).
  - **回归测试**：Flip both tests in `tests/evaluator/backend-review/s6a-r1-git-cache.probe.test.ts` to assert updated `gitBranch`/`gitCommit`/`repoKey` after branch switch, commit, and late `git init`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Confirmed as P1. `src/cli/git.ts:13,34-58` caches `GitInfo | null` indefinitely in an unbounded module-level `Map` keyed by `pathCacheKey(workspacePath)` with no TTL, size bound, or invalidation, and `src/cli/git.ts:15-21` calls `execFileSync("git", ...)` without a `timeout`. In the long-running `tokenizer agent` daemon (`src/cli/agent.ts:55,130,213,225`; `src/cli/service.ts:108,113,140-141`), normal everyday developer actions—switching branches, creating commits, running `git init` after initial collection, or running `git remote add origin` after initial collection—result in high-probability wrong `gitBranch`, `gitCommit`, `gitRemote`, and `repoKey` values being permanently stamped onto `UsageEvent` rows (`src/server/ingest.ts:233-236`), breaking `(userId, repoKey)` project unification (`src/server/ingest.ts:62-111`), `gitOnly` filtering (`src/server/summaries.ts:786`), `ProjectIcon` repo links, and `repoKey` harness cost attribution (`src/server/harness-cost.ts:187-192`), with no retroactive correction on re-sync (`COMPARABLE_FIELDS` at `src/server/ingest.ts:263-278` omits these columns). Neither a testing-env artifact nor an impossible precondition applies.
  - 复核实测：Code verified at HEAD:
- `src/cli/git.ts:13`: `const cache = new Map<string, GitInfo | null>();` (module-level, unbounded, no TTL, no `clear()`/`delete()` anywhere).
- `src/cli/git.ts:15-21`: `execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })` has no `timeout`.
- `src/cli/git.ts:34-58`: `getGitInfo` keys `cache` by `pathCacheKey(workspacePath)` and permanently caches either `null` (`!root`) or `{ localWorkspacePath, repoKey, gitRemote, gitBranch, gitCommit }`.
- `src/cli/collect.ts:66`: `collectEvents` calls `enrichEventsWithGit(events)`.
- `src/cli/agent.ts:55,130,171,213,225` and `src/cli/service.ts:108,113,140-141`: `tokenizer agent` (`runAgent`) runs as a persistent daemon (`KeepAlive: true` launchd / `Restart=always` systemd) invoking `runOnce()` -> `collectEvents()` every `syncMinutes` in the same Node process.
- `src/server/ingest.ts:62-111,233-236,263-278`: `repoKey`, `gitRemote`, `gitBranch`, `gitCommit` are persisted on `UsageEvent`, `repoKey` drives `ensureProject` `(userId, repoKey)` merging, and `COMPARABLE_FIELDS` does not retroactively update those fields on re-sync.

Commands executed and observed output:
1. `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-git-cache.probe.test.ts tests/cli/git.test.ts` -> exited 0 (`Test Files 2 passed (2)`, `Tests 19 passed (19)` — 17 in `tests/cli/git.test.ts`, 2 in `tests/evaluator/backend-review/s6a-r1-git-cache.probe.test.ts`).
2. `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6a-r1-02-git-cache.probe.test.ts tests/evaluator/backend-review/s6a-r1-git-cache.probe.test.ts` -> exited 0 (`Test Files 2 passed (2)`, `Tests 4 passed (4)`), proving via full `collectEvents(config, cursor)` with an isolated `mkdtempSync` HOME (`vi.doMock("node:os", ...)`) and Claude JSONL sessions that (a) switching to `feat/second` + committing `c2` still stamps `gitBranch="main"` and `firstCommit` on tick 2, and (b) running `git remote add origin` after `git init` + tick 1 still leaves `repoKey=null` and `gitRemote=null` on tick 2.
3. `npx vitest run tests/evaluator/backend-review/falsify-s6a-r1-02-git-cache.probe.test.ts` (without `BACKEND_REVIEW_DB_URL`) -> exited 0 (`Test Files 1 skipped (1)`, `Tests 2 skipped (2)`).
4. `npx tsc --noEmit -p .` -> exited 0.
5. `git -c core.filemode=false status` -> only untracked `tests/evaluator/backend-review/`.

### B-09 [P1] applyHarnessDecisions lacks file lock, bypasses harnessInFlight in runOnce, and swallows git commit failures （来源：S6a-R1-04 (S6a R1)）

- **类别**：`bug`
- **证据位置**：`src/cli/agent.ts:101`、`src/cli/agent.ts:228-243`、`src/cli/harness.ts:127-133`、`src/cli/harness.ts:230-231`、`src/cli/harness.ts:523-601`
- **触发路径**：`runAgent` (`tick` harness sync or `runOnce` -> `runHarnessSync`) or `tokenizer harness` -> `applyHarnessDecisions`
- **问题描述**：`applyHarnessDecisions()` (`harness.ts:523-602`) has three compounding defects: (1) unlike `stageHarnessModeIntent()`, it acquires no `withFileLock` around `git status -> readJson(progress.json) -> writeFileAtomic(progress.json) -> git add -> git commit`; (2) `runOnce()` (`agent.ts:101`) invokes `runHarnessSync(config)` without checking or setting `runAgent()`'s `harnessInFlight` guard (`agent.ts:228`), allowing two concurrent `runHarnessSync` executions in the same process (in addition to `tokenizer harness` / cron overlap); and (3) `git()` (`harness.ts:127-133`) swallows all `execFileSync` failures and returns `null`, so when `git add` or `git commit` fails (e.g. `.git/index.lock` collision or missing git author config), `applyHarnessDecisions` silently ignores the failure, increments `applied += 1` (`harness.ts:595`), and leaves `progress.json` dirty/uncommitted—causing the next `buildReport` (`harness.ts:231`) to omit `pending_gate` and trigger server-side `consumedAt` marking (`app/api/harness/report/route.ts:753-763`) without a commit.
- **源码/运行态证据**：`src/cli/harness.ts:127-133` catches and returns `null`; `src/cli/harness.ts:591-595` calls `writeFileAtomic(progressPath, ...)` then `git(["add", ...])` and `git(["commit", ...])` without checking results and unconditionally executes `applied += 1`. `src/cli/agent.ts:101` calls `runHarnessSync(config)` outside `harnessInFlight` (`agent.ts:228-243`). Probe `s6a-r1-harness-relay-and-scan.probe.test.ts` placed `.git/index.lock` to simulate concurrent git contention: `applyHarnessDecisions` returned `applied=1, issues=[]`, left `M progress.json` uncommitted (`HEAD` stayed at `init`), and `buildReport` returned `gate=null`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-harness-relay-and-scan.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-04): with `.git/index.lock` present, `applyHarnessDecisions` returned `applied: 1, issues: []`, left `progress.json` dirty (`M progress.json`), `HEAD` remained `init`, and `buildReport` emitted `gate: null`.
- **影响量化**：Gate relay `git commit` failures or `.git/index.lock` races are silently reported as `applied=1`, leaving `progress.json` uncommitted/dirty and causing the server to mark the gate `consumedAt` prematurely while subsequent ticks skip relaying due to dirty `progress.json`.
- **修复方案**：
  - **摘要**：Share a single-flight/lock gate across `runHarnessSync`, wrap `applyHarnessDecisions` `progress.json` + git commit in `withFileLock(progressPath)`, check `git add`/`git commit` exit status, and roll back `progress.json` on failure.
  - **草案（Code / SQL / Index）**：// 1. In harness.ts, guard runHarnessSync with an in-process single-flight lock + cross-process withFileLock(progressPath) in applyHarnessDecisions.\n// 2. Use a throwing git helper for write/commit with rollback:\nconst original = readFileSync(progressPath, "utf8");\ntry {\n  writeFileAtomic(progressPath, next);\n  runGitOrThrow(["add", "--", "progress.json"], repo.path);\n  runGitOrThrow(["commit", "-m", `chore(gate): relay ${item.gate_id} from console`, "--", "progress.json"], repo.path);\n  applied += 1;\n} catch {\n  writeFileAtomic(progressPath, original);\n  git(["reset", "-q", "HEAD", "--", "progress.json"], repo.path);\n  appendIssue(issues, makeIssue("relay", repo.name, "local_write_rejected", true));\n}
  - **回归测试**：Flip `reproduces S6a-R1-04` in `tests/evaluator/backend-review/s6a-r1-harness-relay-and-scan.probe.test.ts` to assert `applied === 0`, `local_write_rejected` issue recorded, and `progress.json` restored cleanly when `git commit` fails.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。All three compounding defects in S6a-R1-04 are verified in source and reproduced by independent execution at HEAD (7927e8e). (1) `applyHarnessDecisions` (`src/cli/harness.ts:523-602`) acquires no `withFileLock` around `git status -> readJson(progress.json) -> writeFileAtomic -> git add -> git commit` (leaving cross-process `tokenizer harness` / `tokenizer run` / coding-agent git writes unprotected, even though single-threaded JS serializes lines 537-600 in-process after `await response.json()`). (2) `runOnce()` (`src/cli/agent.ts:101`) invokes `runHarnessSync(config)` without checking or setting `runAgent()`'s `harnessInFlight` guard (`src/cli/agent.ts:228-243`), allowing `sync()` and `tick()` to execute `runHarnessSync` concurrently inside the same daemon process (`maxInFlight === 2` confirmed). (3) `git()` (`src/cli/harness.ts:127-133`) swallows all `execFileSync` failures and returns `null`, so when `git add` or `git commit` fails (proven both via `.git/index.lock` and via a failing `pre-commit` hook where `progress.json` is left staged as `M  progress.json`), `applyHarnessDecisions` still returns `applied: 1, issues: []`, omits `pending_gate` in `buildReport` (`src/cli/harness.ts:230-231`), and causes `POST /api/harness/report` (`app/api/harness/report/route.ts:753-763`) to mark `consumedAt` without a git relay commit. This produces false-positive relay results, dirty/staged worktrees, spurious `already_decided` health failures on overlapping ticks, and premature server-side gate consumption — matching P1 (high-probability wrong results / races).
  - 复核实测：1. Code verified directly at HEAD (7927e8e2cedb4b836b1bdba9ea1c171d168bc985):
   - `src/cli/harness.ts:127-133`: `git()` catches all `execFileSync` errors and returns `null`.
   - `src/cli/harness.ts:523-602`: `applyHarnessDecisions` performs `git status --porcelain -- progress.json` (line 565) -> `readJson(progressPath)` (line 571) -> `writeFileAtomic(progressPath, ...)` (line 591) -> `git(["add", ...])` (line 593) -> `git(["commit", ...])` (line 594) -> `applied += 1` (line 595) with no `withFileLock` and no check on `git add`/`git commit` failure. (By contrast, `stageHarnessModeIntent` in `src/cli/harness-mode-intents.ts:341` uses `withFileLock(harnessPath, ...)` and throwing `runGit` with rollback.)
   - `src/cli/harness.ts:229-243`: `buildReport` sets `reportGate = null` whenever `gate.decision` is truthy.
   - `app/api/harness/report/route.ts:753-763` and `app/api/harness/decisions/route.ts:60-65`: `GET /api/harness/decisions` sets `relayedAt`, and a subsequent `POST /api/harness/report` with `gate: null` marks `consumedAt: now`.
   - `src/cli/agent.ts:101, 167-177, 200, 228-243`: `runAgent()` guards its tick-driven `runHarnessSync(config)` with `harnessInFlight`, whereas `runOnce()` (`agent.ts:101`, called by `sync()` at `agent.ts:171` and `tokenizer run` at `src/cli/index.ts:70`) invokes `runHarnessSync(config)` without checking or setting `harnessInFlight`; `runHarnessCommand()` (`src/cli/harness-command.ts:73`) also calls `runHarnessSync(config)` without a lock.

2. Executed probes:
   - Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6a-r1-04.probe.test.ts tests/evaluator/backend-review/s6a-r1-harness-relay-and-scan.probe.test.ts`
   - Observed output: `Test Files  2 passed (2) / Tests  6 passed (6)` (`2.27s`):
     - `s6a-r1-harness-relay-and-scan.probe.test.ts` (`reproduces S6a-R1-04`): passed — with `.git/index.lock` present, `applyHarnessDecisions` returned `applied=1, issues=[]`, left `M progress.json` dirty with `HEAD` at `init`, and `buildReport` returned `gate=null`.
     - `falsify-s6a-r1-04.probe.test.ts`:
       1) Failing `pre-commit` hook (no synthetic `.git/index.lock`): `git add` succeeded (`M  progress.json` staged), `git commit` failed, yet `applyHarnessDecisions` returned `applied=1, issues=[]`, `HEAD` stayed `init`, and `buildReport` returned `gate=null`.
       2) In-process `Promise.all([applyHarnessDecisions, applyHarnessDecisions])`: because lines 537-600 are synchronous after `await response.json()`, JS event-loop execution serialized them (`r1.applied + r2.applied === 1`), while the second invocation emitted spurious `{ operation: "relay", project: "concurrent-proj", code: "already_decided", retryable: false }`; cross-process contenders (`tokenizer agent` + `tokenizer run`/`tokenizer harness`/git) lack `withFileLock` and still collide.
       3) `runAgent({ heartbeatSeconds: 60, syncMinutes: 1 })`: advancing 60s fired both `sync() -> runOnce() -> runHarnessSync` and `tick() -> runHarnessSync` simultaneously (`callCount === 3, maxInFlight === 2`).
   - Baseline CLI suite: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/cli/harness.test.ts` -> `Test Files  1 passed (1) / Tests  27 passed (27)`.
   - Tree check: `git -c core.filemode=false diff efa13f5..HEAD -- src/ app/ prisma/ public/ messages/ framework/` was empty; `git -c core.filemode=false status -s` showed only `?? tests/evaluator/backend-review/`.

### B-10 [P1] readRegistry in harness-dispatch.ts mis-derives tool-integrations/1 agent IDs and drops subagent/a2a dispatch runs and usage （来源：S6a-R2-01 (S6a R2)）

- **类别**：`bug`
- **证据位置**：`src/cli/harness-dispatch.ts:167-179`、`src/cli/harness-dispatch.ts:394-395`、`framework/templates/claude/dispatch/tool-catalog.py:1388`、`framework/templates/claude/dispatch/tool-catalog.py:1423`、`framework/templates/claude/dispatch/tool-catalog.py:1490`
- **触发路径**：runAgent / runOnce / tokenizer harness -> runHarnessSync -> reportHarnessState -> buildReport -> scanHarnessDispatchRuns -> readRegistry
- **问题描述**：In tool-integrations/1 format, framework/templates/claude/dispatch/tool-catalog.py generates target_id/agent_id from integration.id (`local-cli--<integration.id>--<role>`), external subagent bridges (`subagent--<integration.id>--<role>`), and `a2a_targets` (`a2a--<target.id>--<role>`). However, readRegistry() in src/cli/harness-dispatch.ts:167-179 (a) prefers `integration.tool` over `integration.id` (`safeId(integration?.tool) ?? safeId(integration?.id)`), (b) skips integrations without `local_cli`, (c) never registers `subagent--*` entries, and (d) ignores `registry.a2a_targets` (`a2a--*`) completely. Consequently, summarizeRun() at line 394-395 sees `registry.get(agentId) === undefined` and returns null, silently dropping all matching dispatch runs.
- **源码/运行态证据**：src/cli/harness-dispatch.ts:167-179 registers only `local-cli--${tool}--${role}` for entries with `local_cli`, while tool-catalog.py:1388,1423,1490 emits `local-cli--${integration_id}--${role}`, `subagent--${integration.id}--${role}`, and `a2a--${target_id}--${role}`. Probe s6a-r2-cli-daemon.probe.test.ts confirms scanHarnessDispatchRuns() returns `[]` for all three valid run-meta files (`local-cli--codex-heavy--generator`, `subagent--codex-heavy--evaluator`, `a2a--remote-kimi--evaluator`).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts`
  - 观察结果：reproduces S6a-R2-01 passed (5 passed / 5 total in 844ms): scanHarnessDispatchRuns returned [] for valid local-cli--codex-heavy--generator, subagent--codex-heavy--evaluator, and a2a--remote-kimi--evaluator run-meta files.
- **影响量化**：100% of dispatch runs and their materialized UsageEvent billing/cost attribution are silently dropped for any tool-integrations/1 repo using custom integration IDs (id !== tool), external subagent bridges, or A2A targets.
- **修复方案**：
  - **摘要**：Align readRegistry() tool-integrations/1 ID derivation with tool-catalog.py (use integration.id, register subagent bridges and a2a_targets).
  - **草案（Code / SQL / Index）**：In readRegistry() (src/cli/harness-dispatch.ts:167-179): (1) key local-cli targets on `const integrationId = safeId(integration?.id)` (`local-cli--${integrationId}--${role}`); (2) when `record(integration?.subagent)` has a valid `bridge` string, register `subagent--${integrationId}--${role}` with `transport: "subagent"`; (3) iterate `registry.a2a_targets` (up to 100), resolve `source = integrationsById.get(integration_id)`, and register `a2a--${targetId}--${role}` for `planner` and `evaluator` with `transport: "a2a"`.
  - **回归测试**：Flip S6a-R2-01 in tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts and extend tests/cli/harness-dispatch.test.ts to assert id !== tool, subagent bridge, and a2a_targets run-meta summaries are retained.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Confirmed at P1. readRegistry() in src/cli/harness-dispatch.ts:167-179 keys tool-integrations/1 local-cli targets on integration.tool instead of integration.id and omits both subagent--<integration.id>--<role> bridges and a2a--<target.id>--<role> targets from registry.a2a_targets. Real tool-catalog.py outputs for local-cli (when id !== tool), subagent bridges, and a2a_targets fail registry.get(agentId) at summarizeRun() (src/cli/harness-dispatch.ts:394-395) and are silently dropped from reportHarnessState() payloads, losing 100% of matching HarnessDispatchRun mirrors and (for custom-id local-cli runs with usage_capture="materialize") materialized UsageEvent attribution.
  - 复核实测：Code & contract verification:
- src/cli/harness-dispatch.ts:167-179 registers only `local-cli--${tool}--${role}` using `const tool = safeId(integration?.tool) ?? safeId(integration?.id)` when `record(integration?.local_cli)` is present, and ignores `subagent` bridges and `registry.a2a_targets`. At line 394-395, `summarizeRun()` returns `null` when `registry.get(agentId)` is undefined, with no fallback in `scanHarnessDispatchRuns()` (lines 471-486).
- framework/templates/claude/dispatch/tool-catalog.py:653-654,1388,1423,1490 emits `local-cli--<integration.id>--<role>`, `subagent--<integration.id>--<role>`, and `a2a--<target.id>--<role>`. Repo config `.agents-registry.json` itself defines `subagent: { bridge: "kimi-acp-native-agent" }` (line 31) and 3 `a2a_targets` (lines 60-91), and `tests/cli/harness-modes.test.ts:47-87` uses `id !== tool` (`future-local`/`future-cli`, `kimi-local`/`kimi`).
- Downstream trigger path verified: `src/cli/harness.ts:279` (`buildReport` -> `scanHarnessDispatchRuns`) -> `reportHarnessState` (line 342-350) -> `app/api/harness/report/route.ts:798-898` (`tx.harnessDispatchRun.upsert` and `tx.usageEvent.upsert` when `usageCapture === "materialize"`). Note on nuance: in `tool-catalog.py:934,1370,1470`, selectable subagent bridges and `a2a_targets` require `local_cli` on the integration, and `a2a-client.py:784-805` / `vm-bridge-provider.py:3064-3089` do not emit `usage`/`usage_capture`; however, `local-cli` integrations with `id !== tool` DO emit `usage_capture: "materialize"` via `sandbox-profile.sh:966-995`, so both their `HarnessDispatchRun` and `UsageEvent` records are dropped, and 100% of `subagent--*` and `a2a--*` `HarnessDispatchRun` records are dropped.

Commands run & observed outputs:
1. `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts` -> exited 0, `1 passed (1)`, `5 passed (5)` in 976ms (`reproduces S6a-R2-01` passed).
2. Independent falsification probe `tests/evaluator/backend-review/falsify-s6a-r2-01.probe.test.ts` (invokes real `tool-catalog.py resolve` and `generated_target_id`, verifies `scanHarnessDispatchRuns` and `reportHarnessState` drop `local-cli--codex-heavy--generator`, `subagent--kimi--evaluator`, and `a2a--kimi-reviewer-a2a--evaluator` while retaining only a bogus `local-cli--codex--generator` control):
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6a-r2-01.probe.test.ts` -> exited 0, `1 passed (1)`, `861ms` (Duration `1.14s`).
3. `npx vitest run tests/evaluator/backend-review/falsify-s6a-r2-01.probe.test.ts` (without env gate) -> exited 0, `1 skipped`.
4. `npx vitest run tests/cli/harness-dispatch.test.ts` -> exited 0, `23 passed (23)` in 2.90s.
5. `npx tsc --noEmit -p .` -> exited 0 (no output).
6. `git -c core.filemode=false status --short` -> `?? tests/evaluator/backend-review/`.

### B-11 [P1] parseCodexUsage loses cross-file highWater state when prior rollout files are skipped by cursor （来源：S6b-R1-03 (S6b R1)）

- **类别**：`bug`
- **证据位置**：`src/parsers/codex.ts:34-37`、`src/parsers/codex.ts:74-89`
- **触发路径**：tokenizer agent daemon tick -> runOnce() -> collectEvents() -> parseCodexUsage() -> /api/usage/events/batch
- **问题描述**：`parseCodexUsage` allocates `highWater = new Map<string, CodexUsageCounters>()` per invocation (`src/parsers/codex.ts:34`) and skips unchanged rollout files at line 37 (`if (config.cursor && shouldSkipAppendOnlyFile(file, config.cursor)) continue;`). When a resumed or secondary rollout file shares the same `sessionId` and replays a cumulative `total_token_usage` snapshot from an earlier skipped rollout file, `highWater.get(sessionId)` is `undefined`, so line 76 falls back to `lastUsage` instead of `positiveCodexDelta`. On the server (`src/server/ingest.ts:190-191`), `correctStaleDuplicates` matches the canonical `sourceEventId` (`codex:v2:<sessionId>:...`) and overwrites the prior turn's delta with the inflated `last_token_usage`.
- **源码/运行态证据**：In probe `reproduces S6b-R1-03`: `a-rollout.jsonl` emits turns of 100 and 50 tokens (`total=150`). Cold parse with `b-rollout.jsonl` (replaying `total_token_usage=150, last_token_usage=150`) filters the replay and emits `[100, 50]`. Incremental parse with `cursor` skips `a-rollout.jsonl`, leaving `highWater` empty, and emits 1 event with `totalTokens=150` and the exact `sourceEventId` of Turn 2 (`50` tokens).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-03): incrementalTick emitted 1 event with totalTokens=150 and sourceEventId matching Turn 2 (50 tokens), whereas cold parse emitted [100, 50].
- **影响量化**：Resumed Codex sessions sharing a `sessionId` across rollout files emit spurious or inflated token events under incremental cursor runs and overwrite prior billed turns via `correctStaleDuplicates`.
- **修复方案**：
  - **摘要**：Persist per-session Codex highWater counters in ParserCursor so skipped rollout files still protect resumed rollout files from replay inflation.
  - **草案（Code / SQL / Index）**：Persist per-session `codexHighWater` (keyed by `sessionId`) inside `ParserCursor` (updated only after queue persistence like file fingerprints), or scan earlier files sharing the same `sessionId` when reconstructing `highWater` if not cached in cursor. Also apply `seenFingerprints` when `sourceEventId` falls back to `legacySourceEventId` regardless of `totalUsage`.
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts (flip expectation so incrementalTick.events has length 0)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。All attempts to disprove S6b-R1-03 failed; end-to-end execution against parseCodexUsage and ingestUsageEvents on PostgreSQL confirms both cross-file highWater loss under incremental cursor runs and silent billing-row overwrite via correctStaleDuplicates. The precondition (multiple rollout files sharing a sessionId with replayed snapshots and inaccurate last_token_usage) is documented in production data in CODEX-USAGE-OVERCOUNT-AUDIT-2026-08-06.md, justifying P1 severity.
  - 复核实测：Verified code at HEAD (identical to baseline efa13f5 across src/app/prisma):
1) src/parsers/codex.ts:34 allocates `highWater = new Map<string, CodexUsageCounters>()` per call, line 37 skips unchanged files via `shouldSkipAppendOnlyFile(file, config.cursor)`, and lines 74-78 fall back to `lastUsage` whenever `highWater.get(sessionId)` is undefined.
2) src/cli/agent.ts:54-67 persists `cursor` via `writeCursor(cursor)` after `writeQueue`, and `src/cli/sync.ts:151` sends `agentFeatureVersion: AGENT_FEATURE_VERSION` (9 >= `PARSER_CORRECTION_FEATURE_VERSION` 2).
3) src/server/ingest.ts:188-191,280-356 runs `correctStaleDuplicates` on `result.count < rows.length` for all sources including `codex`, overwriting any differing `COMPARABLE_FIELDS` (`inputTokens`, `outputTokens`, `totalTokens`, `model`, etc.) on the canonical `codex:v2:...` row.
4) Production precondition is confirmed in `docs/test-reports/CODEX-USAGE-OVERCOUNT-AUDIT-2026-08-06.md` (184 rollout files across 58 logical sessions in 14 days, up to 87 rollout files per sessionId, plus stale `last_token_usage` values).

Commands run and observed outputs:
- `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts tests/parsers/codex.test.ts` -> Test Files 2 passed (2), Tests 16 passed (16).
- `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-03.probe.test.ts` -> Test Files 1 passed (1), Tests 3 passed (3). Observed `correctStaleDuplicates` stderr audit logs: `codex/codex:v2:sess-falsify-e2e-...:120:0:0:30:0:150 inputTokens: 40 -> 120, outputTokens: 10 -> 30, totalTokens: 50 -> 150` and `codex/codex:v2:sess-falsify-model-...:120:0:0:30:0:150 model: gpt-5.6-codex-preview -> null`, plus resumed turn inflation `50 -> 200`.
- `npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-03.probe.test.ts` (ungated check) -> Test Files 1 skipped (1), Tests 3 skipped (3).
- `DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c "SELECT count(*) FROM \"User\" WHERE id LIKE 'review-falsify-s6b-r1-03-%';"` -> count 0.

### B-12 [P1] parseAiderUsage collides sourceEventId on history truncation, re-emits full history on append, and advances cursor on read error （来源：S6b-R1-04 (S6b R1)）

- **类别**：`bug`
- **证据位置**：`src/parsers/aider.ts:84-91`、`src/parsers/aider.ts:121`、`src/parsers/aider.ts:146-148`
- **触发路径**：tokenizer agent daemon tick -> runOnce() -> collectEvents() -> parseAiderUsage() -> /api/usage/events/batch
- **问题描述**：`parseAiderUsage` (`src/parsers/aider.ts:121`) constructs `sourceEventId` solely from `aider:${file}:${index + 1}` (file path + 1-based line number, with no timestamp, session header, or line hash). Additionally, line 146 uses `shouldSkipFile` rather than `shouldSkipAppendOnlyFile` / `appendStartOffset`, re-emitting 100% of historical events in `.aider.chat.history.md` whenever a turn is appended; and line 148 unconditionally calls `recordFile(file, config.cursor)` even when `parseHistoryFile` failed to read the file and returned early at line 90.
- **源码/运行态证据**：Probe `reproduces S6b-R1-04` shows appending 1 line re-emits both events (`length === 2` with identical `oldId`), and truncating/restarting `.aider.chat.history.md` produces the exact same `sourceEventId` (`oldId`) with new `model: "gpt-5"` and `totalTokens: 10887`, which collides with the old event on the server (either dropped by `skipDuplicates` or overwriting the historical row via `correctStaleDuplicates`).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-04): append re-emitted 2 events including oldId; truncation reused oldId with model='gpt-5' and totalTokens=10887.
- **影响量化**：Clearing or rotating `.aider.chat.history.md` silently drops new usage turns or corrupts historical DB rows via `correctStaleDuplicates`; every appended turn re-queues and re-uploads full file history; transient read errors permanently skip the file.
- **修复方案**：
  - **摘要**：Stabilize Aider sourceEventId against file truncation/rotation, emit only appended turns incrementally, and skip `recordFile` when `readFileSync` fails.
  - **草案（Code / SQL / Index）**：Include `sessionTimestamp` (or content hash of the turn/line + occurrence count within session) in Aider's `sourceEventId` (versioned if needed, or hashed with `occurredAt`); use `appendStartOffset` tracking `sessionTimestamp`/`currentModel` prefix or only emitting `endOffset > emitAfter`; and return a boolean from `parseHistoryFile` so `recordFile` is skipped on read error.
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts (verify distinct sourceEventId after truncation, incremental emission on append, and cursor not advanced on read failure)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。All three defects in S6b-R1-04 are real, reachable on the default agent sync path, and verified end-to-end against both the parser and real PostgreSQL ingest: (1) line-number-only `sourceEventId` collides on `.aider.chat.history.md` truncation/rotation and causes `correctStaleDuplicates` (active for `AGENT_FEATURE_VERSION = 9 >= 2`) to overwrite historical `UsageEvent` rows with new tokens/model while keeping old `occurredAt`/`costUsd` (or drop identical turns via `skipDuplicates`); (2) `shouldSkipFile` re-emits 100% of historical turns on every appended line, scaling upload batches and server-side `correctStaleDuplicates` queries linearly with history size; (3) unconditional `recordFile` after a `readFileSync` error poisons `cursor.files` so the file is permanently skipped until modified. Severity P1 holds.
  - 复核实测：Verified by direct code inspection and execution of both the original probe and an independent end-to-end Postgres + filesystem probe:

1. Code inspection at HEAD (`git -c core.filemode=false diff efa13f5..HEAD -- src/ app/ prisma/ public/ messages/ framework/` empty):
- `src/parsers/aider.ts:121` builds `sourceEventId: \`aider:${file}:${index + 1}\`` from file path + 1-based line index only.
- `src/parsers/aider.ts:146` uses `shouldSkipFile(file, config.cursor)` instead of `shouldSkipAppendOnlyFile` / `appendStartOffset` (unlike `src/parsers/codex.ts:37-38,116`, `src/parsers/claude.ts:149-150,213`, `src/parsers/kimicode.ts:66-67,120`, `src/parsers/antigravity.ts:204-205,284`, `src/parsers/grok-build.ts:226-227,325`, `src/parsers/cursor.ts:68-71,157`), causing every appended turn to re-emit all prior lines from index 0.
- `src/parsers/aider.ts:84-91` catches `readFileSync` errors in `parseHistoryFile` and returns `undefined`, while `src/parsers/aider.ts:148` unconditionally calls `if (config.cursor) recordFile(file, config.cursor)` (`src/cli/cursor.ts:90-99`), which uses `statSync` and records `{ mtimeMs, size }` even when the file could not be read.
- Trigger path: `src/cli/config.ts:38` enables `sources.aider: true` by default -> `src/cli/agent.ts:55` (`runOnce`) -> `src/cli/collect.ts:41` (`collectEvents`) -> `src/cli/sync.ts:77,79,151` (`POST /api/usage/events/batch` with `agentFeatureVersion: AGENT_FEATURE_VERSION` = 9) -> `app/api/usage/events/batch/route.ts:22` -> `src/server/ingest.ts:176-191,280-356` (`createMany({ skipDuplicates: true })` on `prisma/schema.prisma:218` `@@unique([deviceId, source, sourceEventId])` followed by `correctStaleDuplicates` when `agentFeatureVersion >= PARSER_CORRECTION_FEATURE_VERSION` (2)).

2. Re-ran original probe:
`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts`
Observed: `Test Files  1 passed (1)`, `Tests  5 passed (5)` (including `reproduces S6b-R1-04: parseAiderUsage re-emits full history on append and collides sourceEventId on truncation`).

3. Executed independent adversarial probe `tests/evaluator/backend-review/falsify-s6b-r1-04.probe.test.ts`:
`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-04.probe.test.ts`
Observed: `Test Files  1 passed (1)`, `Tests  2 passed (2)`:
- End-to-end DB test confirmed:
  - Tick 1 ingested `aider:${historyFile}:3` (`model: "qwen3-coder-plus"`, `totalTokens: 120`, `occurredAt: 2026-05-17T10:00:00.000Z`, `costUsd: 0.01`).
  - Tick 2 after 1 appended line re-emitted both turns (`tick2.events` length 2; server `inserted: 1, duplicates: 1`).
  - Tick 3 after truncating `.aider.chat.history.md` emitted `kimi-k3-preview` (`totalTokens: 10887`, `occurredAt: 2026-05-18T12:00:00.000Z`, `costUsd: 0.50`) with the colliding `sourceEventId`, and `ingestUsageEvents` logged `usage-event correction ... model: qwen3-coder-plus -> kimi-k3-preview, inputTokens: 100 -> 9999, outputTokens: 20 -> 888, totalTokens: 120 -> 10887`, returning `{ inserted: 0, updated: 1 }`. Postgres still had only 2 rows, with the May 17 row overwritten to `kimi-k3-preview` / `10887` tokens while `occurredAt` (`2026-05-17T10:00:00.000Z`) and `costUsd` (`0.01`) remained pinned to the overwritten event.
- Permission-error test confirmed: `chmodSync(historyFile, 0o000)` caused `parseAiderUsage` to emit 0 events + warning `"Failed to read Aider history ..."`, yet populated `cursor.files`; after `chmodSync(historyFile, 0o644)` (which leaves `mtimeMs` and `size` unchanged), `parseAiderUsage` permanently skipped the file (`0` events).
- Also verified `npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-04.probe.test.ts` without `BACKEND_REVIEW_DB_URL` skips (`Test Files  1 skipped (1)`, `Tests  2 skipped (2)`), and `SELECT count(*) FROM "User" WHERE id LIKE 'review-falsify-s6b-r1-04-%';` returned `0`.

### B-13 [P1] Redundant full-user UsageEvent scans across getBreakdown("model"), getDeviceDetail, getProjectDetail, getDeviceSummary, and getSummary （来源：S2-R1-04 (S2 R1)）

- **类别**：`performance`
- **证据位置**：`src/server/summaries.ts:104-129`、`src/server/summaries.ts:177-189`、`src/server/summaries.ts:248-293`、`src/server/summaries.ts:795-824`、`src/server/summaries.ts:1048-1064`
- **触发路径**：app/page.tsx, app/api/summary/route.ts, app/devices/[id]/page.tsx, app/projects/[id]/page.tsx
- **问题描述**：Read aggregators execute redundant full-user `UsageEvent` scans per call: (1) `getBreakdownImpl(tenantId, "model")` runs `groupBy({ by: ["model"] })` AND `groupBy({ by: ["model", "model"] })` (`GROUP BY "model", "model"`), scanning all user rows twice even though `rows` already has all token columns; (2) `getDeviceDetail` and `getProjectDetail` each run three separate `groupBy(["model"])` queries (`byModel`, `modelCostRows`, `costForWhere`) plus two `groupBy(["source"])`/`(["source", "model"])` queries; (3) `getDeviceSummaryImpl` runs two full scans (`groupBy(["deviceId"])` + `groupBy(["deviceId", "model"])`); (4) `getSummaryImpl` runs 9-10 parallel queries on the same `where`, including separate `total`, `eventCount`, `unknownModel`, and `costByModel`, plus an unindexed `count({ fallbackFromModel: { not: null } })` (`Parallel Seq Scan` removing 502,377 rows in 204.782 ms). A cold `/` load or `GET /api/summary` launches 14-20 concurrent scans (~417 MB heap per scan, 1,064.8 ms on warm local PG for 481k rows).
- **源码/运行态证据**：src/server/summaries.ts:104-129, 177-189, 248-293, 795-824, 1048-1064; probe `reproduces S2-R1-04` verifies `by: ["model", "model"]` in `getBreakdown("model")`, 3x `by: ["model"]` in `getDeviceDetail` & `getProjectDetail`, and `Parallel Seq Scan` on `fallbackFromModel IS NOT NULL` (204.782 ms, 53,360 buffers).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `getBreakdown("model")` calls `groupBy` with `["model"]` and `["model", "model"]`; `getDeviceDetail` and `getProjectDetail` each execute 3 `groupBy(["model"])` calls; `fallbackFromModel IS NOT NULL` runs Parallel Seq Scan (204.782 ms, Rows Removed by Filter: 167459 x 3).
- **影响量化**：Multiplies DB CPU/IO on every cold summary/API/detail request by 2x-3x (14-20 full-user scans per `/` or `/api/summary` request, ~1,065 ms on warm 481k-row DB), compounding F-07/F-29.
- **修复方案**：
  - **摘要**：Eliminate duplicate `groupBy(["model", "model"])` and redundant 2x-3x `groupBy` scans in `getSummary`, `getBreakdown`, `getDeviceSummary`, `getDeviceDetail`, and `getProjectDetail`, and add a partial index for `fallbackFromModel IS NOT NULL`.
  - **草案（Code / SQL / Index）**：// 1. In getBreakdownImpl: skip costRows when field === "model"; compute cost directly from `rows`.
// 2. In getDeviceDetail / getProjectDetail: compute `byModel` (including cacheWriteTokens) once and derive `modelCostMap` and total cost from it; compute `bySource` from `sourceCostRows`.
// 3. In getDeviceSummaryImpl: run single `groupBy(["deviceId", "model"], _sum: ..., _count: true, _max: { occurredAt: true })` and roll up per-device in JS.
// 4. In getSummaryImpl: derive `total`, `eventCount`, `unknownModel` from `costByModel` (or combine into 1 raw SQL query with FILTER clauses), and add partial index `CREATE INDEX "UsageEvent_userId_fallbackFromModel_idx" ON "UsageEvent" ("userId") WHERE "fallbackFromModel" IS NOT NULL`.
  - **回归测试**：Assert `getBreakdown("model")` runs 1 `groupBy`, `getDeviceDetail` / `getProjectDetail` run 1 `groupBy(["model"])` (or combine breakdowns in 1 SQL query), and `getSummary` runs <= 3 queries.
  - **需数据库迁移**：`是` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Adversarial review confirms S2-R1-04 at P1. All four redundant-scan patterns exist verbatim at HEAD: (1) `getBreakdownImpl(tenantId, "model")` executes both `groupBy(["model"])` and `groupBy(["model", "model"])` (verified SQL `GROUP BY "public"."UsageEvent"."model", "public"."UsageEvent"."model"`), scanning the user's UsageEvent rows twice; (2) `getDeviceDetail` (10 UsageEvent queries, uncached, with 30s AutoRefresh) and `getProjectDetail` (7 UsageEvent queries, uncached) each execute 3 separate `groupBy(["model"])` passes plus separate `source` and `source+model` passes (note: `modelCostRows` + `costForWhere` overlap with registered known issue F-29 / BL-COST-PERF, whereas the 3rd `byModel` pass and parts 1/3/4 are new); (3) `getDeviceSummaryImpl` runs 2 full scans (`["deviceId"]` + `["deviceId", "model"]`); (4) `getSummaryImpl` runs 9 (`all`) or 10 (`7d`/`30d`) parallel UsageEvent queries on the same `where`, including separate `aggregate`, `count`, `aggregate(model: null)`, `groupBy(["model"])`, and an unindexed `count({ fallbackFromModel: { not: null } })` that triggers a `Parallel Seq Scan` across all 53,365 heap pages (417 MB PostgreSQL table heap, removing 502,377 rows) on `review-seed-heavy` and scans all 7,033 user heap rows on `review-seed-light-1`. Cold `/` loads (`app/page.tsx`) launch 20–21 UsageEvent queries (~939 ms warm on 481k rows vs 24.6 ms on 7k rows) and `GET /api/summary` launches 18 (~741 ms warm), satisfying the P1 criterion (clear degradation with data growth and EXPLAIN proving a full scan on a hot path). Clarification for precision: the cited "~417 MB heap per scan" refers to PostgreSQL relation heap size (`pg_relation_size('"UsageEvent"') = 417 MB`), not Node.js V8 heap.
  - 复核实测：1) Verified at HEAD (src/server/summaries.ts:104-129, 174-200, 245-293, 792-824, 1048-1064; app/page.tsx; app/api/summary/route.ts; app/devices/[id]/page.tsx; app/projects/[id]/page.tsx; prisma/schema.prisma:178-231).
2) Existing probe passed: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts` -> 10/10 tests passed in 1.54s (reproduces S2-R1-04 PASS).
3) Independent falsification probe `tests/evaluator/backend-review/falsify-s2-r1-04.probe.test.ts` (ran with DB env: 1 passed in 2.80s; without DB env: 1 skipped in 392ms):
   - Confirmed Prisma emits literal duplicate GROUP BY SQL for `getBreakdown("model")`: `SELECT SUM("public"."UsageEvent"."inputTokens"), SUM("public"."UsageEvent"."cachedInputTokens"), SUM("public"."UsageEvent"."cacheWriteTokens"), SUM("public"."UsageEvent"."outputTokens"), "public"."UsageEvent"."model" FROM "public"."UsageEvent" WHERE "public"."UsageEvent"."userId" = $1 GROUP BY "public"."UsageEvent"."model", "public"."UsageEvent"."model" OFFSET $2`.
   - Measured query counts & warm local PG timings (`review-seed-heavy`, 481,494 rows): `getSummary("all")` = 9 UsageEvent calls (253.1 ms), `getSummary("7d")` = 10 calls (16.3 ms); `getBreakdown("model")` = 2 calls (124.4 ms); `getDeviceSummary` = 2 calls (127.9 ms); `getDeviceDetail("seed-dev-heavy-mbp")` = 10 calls uncached (396.7 ms); `getProjectDetail("seed-prj-0000")` = 7 calls uncached (52.4 ms); `GET /api/summary` = 18 UsageEvent queries (17 Prisma + 1 $queryRaw, 740.7 ms); `/` cold summary bundle (`range="all"`) = 20 UsageEvent queries (17 Prisma + 3 $queryRaw, 938.8 ms; `range="30d"` = 21 queries, 208.9 ms; `range="7d"` = 21 queries, 54.2 ms). On `review-seed-light-1` (7,033 rows, `range="all"`): same 20 queries take 24.6 ms (~38x-40x degradation for 68x row growth).
4) `psql` schema & `EXPLAIN (ANALYZE, BUFFERS)` on `backend_review`:
   - `pg_relation_size('"UsageEvent"')` = 417 MB (`total_size` 818 MB, 503,239 rows, no index on `fallbackFromModel`).
   - `SELECT COUNT(*) FROM "UsageEvent" WHERE "userId" = 'review-seed-heavy' AND "fallbackFromModel" IS NOT NULL`: `Parallel Seq Scan on "UsageEvent"`, `Rows Removed by Filter: 167459` (x3 workers = 502,377), `Buffers: shared hit=31155 read=22210` (53,365 8KB heap pages = ~417 MB), `Execution Time: 44.949 ms` (standalone warm).
   - Same query on `review-seed-light-1` (7,033 rows): `Index Scan using "UsageEvent_userId_idx"`, `Rows Removed by Filter: 7010`, `Buffers: shared hit=2963 read=1788`, `Execution Time: 10.836 ms`; on `review-seed-heavy` `30d`: `Index Scan using "UsageEvent_occurredAt_idx"`, `Rows Removed by Filter: 107781`, `Buffers: shared hit=17104 read=507`, `Execution Time: 34.472 ms`.
   - `SELECT "model", SUM(...) ... WHERE "userId" = 'review-seed-heavy' GROUP BY "model"`: `Parallel Seq Scan on "UsageEvent"`, `Buffers: shared hit=31267 read=22114`, `Execution Time: 68.909 ms`.
   - `SELECT "deviceId", "model", SUM(...) ... WHERE "userId" = 'review-seed-heavy' GROUP BY "deviceId", "model"`: `Parallel Seq Scan on "UsageEvent"`, `Buffers: shared hit=31363 read=22018`, `Execution Time: 64.271 ms`.
5) `git -c core.filemode=false status` confirms only `tests/evaluator/backend-review/` is untracked and no product code was modified.

### B-14 [P1] Daily chart queries force Seq Scan + external disk merge sorts and scan the same 180d window 3-4 times separately （来源：S2-R1-05 (S2 R1)）

- **类别**：`performance`
- **证据位置**：`src/server/summaries.ts:633-645`、`src/server/summaries.ts:682-695`、`src/server/summaries.ts:917-929`、`src/server/summaries.ts:968-980`、`src/server/summaries.ts:1018-1027`
- **触发路径**：app/page.tsx:283, 344, 359, 510; app/devices/page.tsx:131; app/devices/[id]/page.tsx:89
- **问题描述**：The five daily chart aggregators (`getDailySummaryImpl`, `getDailyCostImpl`, `getDailyBySourceImpl`, `getDailyByDeviceImpl`, `getDailyForDevice`) group by the unindexed expression `date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE $tz)::date`. PostgreSQL has no expression statistics on this `AT TIME ZONE` chain, estimates `rows=478854` groups instead of 181 days, rejects `HashAggregate`, and forces `Seq Scan on "UsageEvent"` + `Sort Method: external merge Disk: 14-21MB` + `GroupAggregate`. On `review-seed-heavy` (481k rows), each query takes 345-777 ms independently, and `app/page.tsx` runs three of them (`getDailySummary`, `getDailyCost`, `getDailyBySource`) in separate passes (and calls each from two Suspense components without `React.cache` dedup).
- **源码/运行态证据**：src/server/summaries.ts:633-645, 682-695, 917-929, 968-980, 1018-1027; EXPLAIN (ANALYZE, BUFFERS) on `review-seed-heavy`: `getDailySummary` 777.022 ms (`external merge Disk: 14176kB`, 53,363 buffers), `getDailyCost` 458.159 ms (`external merge Disk: 21664kB`), `getDailyBySource` 398.557 ms (`external merge Disk: 13528kB`), `getDailyForDevice` 324.560 ms (`external merge Disk: 5192kB`); also probe `reproduces S2-R1-05`.
- **复现方法与实测结果（`kind=explain`）**：
  - 命令：`DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c "EXPLAIN (ANALYZE, BUFFERS) SELECT date_trunc('day', (\"occurredAt\" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date, SUM(\"totalTokens\")::bigint FROM \"UsageEvent\" WHERE \"occurredAt\" >= '2026-06-09T19:00:00'::timestamp AND \"userId\" = 'review-seed-heavy' GROUP BY 1 ORDER BY 1 ASC;"`
  - 观察结果：Seq Scan on "UsageEvent" (481,494 rows) -> Sort Method: external merge Disk: 14176kB -> GroupAggregate; Execution Time: 777.022 ms. Also reproduced by probe S2-R1-05.
- **影响量化**：Every cold dashboard/devices render triggers 3-4 separate 481k-row sequential scans and 5-22 MB external disk sorts (~1.5s cumulative DB time), saturating disk I/O and temp space under concurrent users.
- **修复方案**：
  - **摘要**：Combine the overlapping daily scans (`getDailySummary`, `getDailyCost`, `getDailyBySource`) into a single pass (or hourly rollup table), avoid external disk sort by pre-truncating/hinting or grouping by UTC hour first, and wrap with React `cache()`.
  - **草案（Code / SQL / Index）**：// Option A (no migration): combine daily summary + cost + source into one CTE / query grouping by (day, source, model) and wrapping `date_trunc` in a HashAggregate-friendly subquery or pre-aggregating by UTC hour first, plus wrapping exported getters in React `cache()` for same-render Suspense dedup.
// Option B (scalable): maintain an hourly/daily summary rollup table or materialized view updated on ingest.
  - **回归测试**：Add EXPLAIN check confirming daily aggregation uses HashAggregate without external disk sort and homepage daily series share one DB pass or pre-bucketed UTC hour rollups.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Adversarial verification confirms S2-R1-05 at P1. All five daily chart aggregators in src/server/summaries.ts group by the unindexed AT TIME ZONE expression, causing PostgreSQL to misestimate group cardinality (~479k instead of 181-15k), reject HashAggregate, Seq Scan ~481k rows (or Index Scan on 30d), and spill 8.6-30.8 MB external merge sorts to disk on every cold query (325-749 ms each). Additionally, app/page.tsx invokes three separate daily aggregators across the same 180d window and calls each from two concurrent Suspense boundaries without React.cache, and Next.js 15 unstable_cache does not deduplicate concurrent cold misses.
  - 复核实测：Verified at HEAD (7927e8e, product code identical to baseline efa13f5):
1. Code locations confirmed:
   - `src/server/summaries.ts:633-645` (`getDailyForDevice`), `682-695` (`getDailyByDeviceImpl`), `917-929` (`getDailySummaryImpl`), `968-980` (`getDailyCostImpl`), `1018-1027` (`getDailyBySourceImpl`) all group by `date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date`.
   - Trigger paths confirmed: `app/page.tsx:283` (`HeroSection`: `getDailySummary`, `getDailyCost`), `:344` (`DailyUsageSection`: `getDailySummary`), `:359` (`DailyCostAndSourceSection`: `getDailyCost`, `getDailyBySource`), `:510` (`SourcesGridSection`: `getDailyBySource`); `app/devices/page.tsx:131` (`getDailyByDevice`); `app/devices/[id]/page.tsx:89` (`getDailyForDevice`, which is not even wrapped in `unstable_cache`).
   - `src/server/summaries.ts:1` imports only `unstable_cache` from `next/cache` (no `React.cache`). Next.js 15.1.4 `node_modules/next/dist/esm/server/web/spec-extension/unstable-cache.js:138-207` only tracks `workStore.pendingRevalidates` for stale hits, not concurrent cold misses (`cacheEntry == null`).
2. Direct psql `EXPLAIN (ANALYZE, BUFFERS)` on `backend-review-pg` (`work_mem=4MB`, `review-seed-heavy` 481,494 rows, `seed-dev-heavy-mbp` 293,804 rows):
   - `getDailySummaryImpl`: `Seq Scan on "UsageEvent"` -> `Sort Method: external merge Disk: 14176kB` -> `GroupAggregate` (estimated `rows=478899`, actual `rows=181`, buffers `shared hit=27656 read=25712`, `temp read=1772 written=1780`, Execution Time `748.601 ms`).
   - `getDailyCostImpl`: `Seq Scan` -> `Sort Method: external merge Disk: 21656kB` -> `GroupAggregate` (estimated `rows=478899`, actual `rows=5396`, Execution Time `559.183 ms`).
   - `getDailyBySourceImpl`: `Seq Scan` -> `Sort Method: external merge Disk: 13520kB` -> `GroupAggregate` (estimated `rows=478899`, actual `rows=1447`, Execution Time `423.704 ms`).
   - `getDailyByDeviceImpl`: `Seq Scan` -> `Sort Method: external merge Disk: 30824kB` -> `GroupAggregate` (estimated `rows=478899`, actual `rows=15439`, Execution Time `730.683 ms`).
   - `getDailyForDevice` (`seed-dev-heavy-mbp`): `Seq Scan` -> `Sort Method: external merge Disk: 8648kB` -> `GroupAggregate` (estimated `rows=280926`, actual `rows=181`, Execution Time `295.458 ms`).
   - Even on 30d (`103,321` rows) where PG uses `Index Scan using "UsageEvent_occurredAt_idx"`, PG still estimates `rows=105265` vs actual `31` and falls back to `Sort Method: external merge Disk: 1824kB` (`92.756 ms`). With `SET work_mem = '256MB'`, PG still estimates `rows=478899` and picks `Sort` (34,859kB memory) + `GroupAggregate` (`503.679 ms`), whereas UTC-hour CTE pre-aggregation uses `HashAggregate` in memory (`230.582 ms`, zero temp disk).
3. Probes executed:
   - Existing probe: `BACKEND_REVIEW_DB_URL=... DATABASE_URL=... npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts -t "S2-R1-05"` -> 1 passed (689ms), 9 skipped.
   - New falsification probe `tests/evaluator/backend-review/falsify-s2-r1-05.probe.test.ts`: `BACKEND_REVIEW_DB_URL=... DATABASE_URL=... npx vitest run --reporter=verbose tests/evaluator/backend-review/falsify-s2-r1-05.probe.test.ts` -> 4 passed (3.98s total; EXPLAIN summary: `getDailySummaryImpl` 738.897ms / 14176kB, `getDailyCostImpl` 562.604ms / 21656kB, `getDailyBySourceImpl` 465.225ms / 13528kB, `getDailyByDeviceImpl` 696.504ms / 30832kB, `getDailyForDevice` 324.916ms / 8648kB; real Next.js `unstable_cache` concurrent cold-miss test recorded `invocations = 2` for 2 concurrent calls; cold parallel execution of all 5 daily aggregators took `1057.9ms`).
   - Without `BACKEND_REVIEW_DB_URL`: `npx vitest run tests/evaluator/backend-review/falsify-s2-r1-05.probe.test.ts` -> 1 skipped (4 skipped).
   - `npx tsc --noEmit -p .` -> exited 0.

### B-15 [P1] getModelDetail and getDailyForModel execute 9 unindexed queries per /models/[model] load, scanning ~360 MB of heap blocks per query with external disk sorts （来源：S2-R2-02 (S2 R2)）

- **类别**：`performance`
- **证据位置**：`src/server/summaries.ts:404-451`、`src/server/summaries.ts:575-614`、`app/models/[model]/page.tsx:66-70`、`prisma/schema.prisma:220-230`
- **触发路径**：GET /models/[model] (app/models/[model]/page.tsx:66-70) -> getModelDetail() + getDailyForModel()
- **问题描述**：app/models/[model]/page.tsx calls getModelDetail() (8 separate UsageEvent queries: aggregate, count, findMany, groupBy projectId, groupBy deviceId, groupBy source, groupBy fallbackToModel, groupBy fallbackFromModel) and getDailyForModel() (a 9th raw SQL query) concurrently on the exact same { userId, model, occurredAt: { gte, lt } } predicate. UsageEvent has (model) and (occurredAt, model) without userId, and (userId, occurredAt) without model, so for hot models over 90d-180d PostgreSQL falls back to Bitmap Heap Scan on UsageEvent_model_idx (reading ~46,100 heap blocks / ~360 MB per query across 7-8 parallel queries) or UsageEvent_occurredAt_idx (discarding 267,222 non-matching rows in 90d getDailyForModel) plus external disk merge sort.
- **源码/运行态证据**：EXPLAIN (ANALYZE, BUFFERS) on backend_review for review-seed-heavy: (1) 180d getDailyForModel(claude-opus-4-8): Bitmap Heap Scan via UsageEvent_model_idx, 93,644 rows, Buffers: shared hit=10449 read=35662 (46,111 blocks = ~360 MB), Sort Method: external merge Disk: 2392kB, Execution Time: 417.449 ms; (2) 180d byProject: Parallel Bitmap Heap Scan via UsageEvent_model_idx, Buffers: shared hit=7258 read=38869, 189.229 ms; (3) 180d fallbackToModel: Buffers: shared hit=6020 read=40104, 98.882 ms; (4) 180d bySource: Buffers: shared hit=1427 read=44697, 93.767 ms; (5) 90d getDailyForModel(claude-sonnet-4-6): Index Scan on UsageEvent_occurredAt_idx discarding 267,222 rows, Buffers: shared hit=17560 read=31518, 116.019 ms.
- **复现方法与实测结果（`kind=explain`）**：
  - 命令：`DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c "EXPLAIN (ANALYZE, BUFFERS) SELECT to_char(date_trunc('week', (\"occurredAt\" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok'), 'YYYY-MM-DD') AS bucket, SUM(\"totalTokens\")::bigint AS \"totalTokens\" FROM \"UsageEvent\" WHERE \"occurredAt\" >= '2026-06-09T19:00:00Z' AND \"occurredAt\" < '2026-12-06T19:00:00Z' AND \"userId\" = 'review-seed-heavy' AND model = 'claude-opus-4-8' GROUP BY 1 ORDER BY 1 ASC;"`
  - 观察结果：Bitmap Heap Scan on UsageEvent_model_idx (actual rows=93644, Heap Blocks: exact=46030, Buffers: shared hit=10449 read=35662, temp read=299 written=300), Sort Method: external merge Disk: 2392kB, Execution Time: 417.449 ms; vitest probe confirmed UsageEvent_model_idx + external merge.
- **影响量化**：A single /models/[model] load on a 180d window issues 9 uncached queries reading ~360 MB of heap buffers per parallel query (~2.5 GB cumulative buffer scans), external disk sorts, and 100-417 ms per query, degrading rapidly with multi-tenant data growth.
- **修复方案**：
  - **摘要**：Add composite (userId, model, occurredAt) index and consolidate getModelDetail's 8 redundant queries on the identical filter predicate
  - **草案（Code / SQL / Index）**：1. Add composite index CREATE INDEX CONCURRENTLY "UsageEvent_userId_model_occurredAt_idx" ON "UsageEvent" ("userId", "model", "occurredAt" DESC); (replace single-column @@index([model]) / @@index([occurredAt, model]) per S5-R1-02). 2. Consolidate getModelDetail's separate aggregate + count + fallback queries into fewer single-pass SQL/CTE queries and derive bySource/totals from one rollup.
  - **回归测试**：EXPLAIN (ANALYZE, BUFFERS) verifying index-only/index scan on UsageEvent_userId_model_occurredAt_idx and consolidated query count <= 4 for getModelDetail + getDailyForModel
  - **需数据库迁移**：`是` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Adversarial verification confirms S2-R2-02 at P1. Both the missing (userId, model, occurredAt) composite index and the 9 concurrent UsageEvent queries on the identical predicate reproduce on HEAD against the 503k-row seeded database: 8 of the 9 queries perform ~46,111-block (~360 MB, 86% of the 417 MB table) Bitmap Heap Scans via UsageEvent_model_idx over 180d (or UsageEvent_occurredAt_idx discarding 267,222 non-matching rows over 90d), and getDailyForModel spills its sort to disk (external merge Disk: 3488kB). Because neither UsageEvent_model_idx nor UsageEvent_occurredAt_idx scopes by (userId, model, occurredAt), scan volume degrades linearly with multi-tenant table growth. Existing known issue F-29 only covers getDeviceDetail/getProjectDetail modelCostRows+costForWhere duplication and does not cover getModelDetail/getDailyForModel or this missing index.
  - 复核实测：Code verified at HEAD: app/models/[model]/page.tsx:66-70 calls Promise.all([..., getModelDetail(tenantId, model, fromMs, toMs), getDailyForModel(tenantId, model, fromMs, toMs, tz)]); src/server/summaries.ts:404-451 issues 8 prisma.usageEvent queries (aggregate, count, findMany, 5 groupBy) and src/server/summaries.ts:575-614 issues a 9th raw SQL query on the identical { userId, model, occurredAt } predicate. prisma/schema.prisma:219-230 and pg_indexes on UsageEvent confirm 14 indexes with none covering both userId and model.

Vitest probe created & run:
1) `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-S2-R2-02.probe.test.ts` -> 3 passed (3), Duration 1.05s (tests 744ms): confirmed concurrent getModelDetail + getDailyForModel emits 9 UsageEvent SQL queries (returning eventCount=93644), pg_indexes has no (userId, model) index, and EXPLAIN assertions pass.
2) `env -u BACKEND_REVIEW_DB_URL npx vitest run tests/evaluator/backend-review/falsify-S2-R2-02.probe.test.ts` -> 3 skipped (3).
3) `BACKEND_REVIEW_DB_URL=... DATABASE_URL=... npx vitest run tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts` -> 5 passed (5), Duration 945ms.
4) `npx tsc --noEmit -p .` -> exited 0.

Direct EXPLAIN (ANALYZE, BUFFERS) on backend-review-pg (UsageEvent relpages=53360, reltuples=503135, 417 MB; work_mem=4MB):
- 180d getDailyForModel(review-seed-heavy, claude-opus-4-8): Bitmap Heap Scan via UsageEvent_model_idx, actual rows=93644, Rows Removed by Filter=2515, Heap Blocks: exact=46033, Buffers: shared hit=14 read=46100 (46,114 blocks ~360 MB), Sort Method: external merge Disk: 3488kB, Execution Time: 162.943 ms.
- 180d byProject: Parallel Bitmap Heap Scan via UsageEvent_model_idx, Buffers: shared hit=23 read=46107, Execution Time: 68.428 ms.
- 180d byDevice: Parallel Bitmap Heap Scan via UsageEvent_model_idx, Buffers: shared hit=5055 read=41075, Execution Time: 58.153 ms.
- 180d bySource: Parallel Bitmap Heap Scan via UsageEvent_model_idx, Buffers: shared hit=20 read=46107, Execution Time: 58.729 ms.
- 180d totals aggregate: Parallel Bitmap Heap Scan via UsageEvent_model_idx, Buffers: shared hit=3604 read=42507, Execution Time: 58.702 ms.
- 180d count: Bitmap Heap Scan via UsageEvent_model_idx, Buffers: shared read=46111, Execution Time: 115.618 ms.
- 180d fallbackToModel / fallbackFromModel: Parallel Bitmap Heap Scan via UsageEvent_model_idx, Buffers: 46127 each, 54.281 ms / 55.767 ms.
- 90d getDailyForModel(review-seed-heavy, claude-sonnet-4-6): Index Scan using UsageEvent_occurredAt_idx, actual rows=32573, Rows Removed by Filter: 267222, Buffers: shared hit=37322 read=11760, Execution Time: 95.624 ms.
- 7d default getDailyForModel(review-seed-heavy, claude-opus-4-8): Index Scan using UsageEvent_occurredAt_idx, Rows Removed by Filter: 23105, Buffers: shared hit=3958 read=575, Execution Time: 10.417 ms.

### B-16 [P1] loadPhaseUsage omits scalar occurredAt bounds (causing full-table Parallel Seq Scan on hot projects) and lacks (userId, repoKey, occurredAt) index for repoKey fallback （来源：S2-R3-01 (S2 R3)）

- **类别**：`performance`
- **证据位置**：`src/server/harness-cost.ts:190-222`、`src/server/harness-cost.ts:248-261`、`app/projects/[id]/page.tsx:82-91`、`app/harness/[id]/page.tsx:49-63`、`prisma/schema.prisma:225`
- **触发路径**：GET /projects/[id] -> getBatchCost() -> loadPhaseUsage(); GET /harness/[id]?view=overview -> getBatchCost() -> loadPhaseUsage()
- **问题描述**：loadPhaseUsage() in src/server/harness-cost.ts joins a VALUES CTE of up to 60 phase intervals onto UsageEvent using only `ON usage."occurredAt" >= intervals."startAt" AND usage."occurredAt" < intervals."endAt"` without outer scalar bounds (`usage."occurredAt" >= minStart AND usage."occurredAt" < maxEnd`). PostgreSQL cannot derive a scalar index range from the multi-row VALUES CTE, so it falls back to scanning 100% of all historical UsageEvent rows for the project (or a full-table Parallel Seq Scan once a project exceeds ~15-20% of the table, such as `seed-prj-0001` with 111,865/503,239 rows) and performs N_events × N_intervals nested-loop filter checks. Additionally, (1) when `link.projectId` is null and `loadPhaseUsage` falls back to `usage."repoKey" = ${link.repoKey}`, UsageEvent only has `@@index([repoKey])` (no `[userId, repoKey, occurredAt]`), scanning all events for that repoKey across all time and all users; and (2) `done`-only batches produce a single zero-width `[T, T)` interval yet `getBatchCostImpl` still invokes `loadPhaseUsage` and executes the full scan to return 0 rows. On `/projects/[id]`, up to `MAX_LINKED_HARNESS_PROJECTS = 20` linked batches fire `getBatchCost` concurrently via `Promise.all`.
- **源码/运行态证据**：On the seeded DB (`backend_review`, 503,239 UsageEvent rows):
1. EXPLAIN (ANALYZE, BUFFERS) for `loadPhaseUsage` on `seed-prj-0001` (10 hourly intervals in 2026-10-01):
   `Parallel Seq Scan on "UsageEvent" usage` (`Rows Removed by Filter: 130458` per worker across 3 workers = 391,374 rows discarded, `Buffers: shared hit=27063 read=26322` = 53,415 buffers / ~417 MB, `Rows Removed by Join Filter: 372682` per worker, `Execution Time: 107.379 ms`).
2. Adding outer scalar bounds (`usage."occurredAt" >= minStart AND usage."occurredAt" < maxEnd`) to the exact same query on `seed-prj-0001` switched to `Index Scan using "UsageEvent_occurredAt_idx"` (`Buffers: shared hit=214 read=240` = 454 buffers / ~3.5 MB, `Execution Time: 2.859 ms`, 37.5x faster and 117x fewer buffers).
3. EXPLAIN (ANALYZE, BUFFERS) for the `repoKey` fallback (`github.com/seeddev/d-heavy-repo-001`, 5 intervals):
   `Bitmap Index Scan on "UsageEvent_repoKey_idx"` (`actual rows=112435`), `Parallel Bitmap Heap Scan` (`Buffers: shared hit=5075 read=43416 written=86` = 48,521 buffers / ~379 MB, `Execution Time: 94.370 ms`).
4. `prisma.$queryRaw` spy on `getBatchCost` for a `done`-only transition confirmed 1 SQL execution returning `totalComputeTokens: 0, totalCostUsd: 0`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r3-harness-cost-scan.probe.test.ts`
  - 观察结果：3 passed (3): verified Parallel Seq Scan (>40k buffers) on seed-prj-0001 vs <2k buffers with outer occurredAt bounds; verified UsageEvent_repoKey_idx scans >100k all-time rows (>40k buffers); verified done-only zero-width batch still executes loadPhaseUsage query.
- **影响量化**：Every `/harness/[id]?view=overview` and `/projects/[id]` load for hot projects or unlinked repos scans the full project history or entire 503k-row UsageEvent table (~417 MB per call, 107 ms on 10 intervals), amplified up to 20x concurrently via `Promise.all` on `/projects/[id]` (~8.3 GB buffer reads per page load on a single hot project).
- **修复方案**：
  - **摘要**：Add scalar minStart/maxEnd occurredAt bounds to loadPhaseUsage, short-circuit zero-width intervals, and add a composite (userId, repoKey, occurredAt) index on UsageEvent.
  - **草案（Code / SQL / Index）**：1. In `src/server/harness-cost.ts` (`getBatchCostImpl` & `loadPhaseUsage`):
   - Short-circuit before `getEffectivePrices()` / `loadPhaseUsage()` if `intervals.every((iv) => iv.end.getTime() <= iv.start.getTime())`, returning zero-cost `BatchCost`.
   - Compute `minStart` (`intervals[0].start`) and `maxEnd` (max `iv.end`), and add scalar bounds to `loadPhaseUsage` WHERE clause:
     `AND usage."occurredAt" >= ${minStart}::timestamptz AND usage."occurredAt" < ${maxEnd}::timestamptz`
2. In `prisma/schema.prisma` (new migration, `CREATE INDEX CONCURRENTLY` in prod):
   - Replace/augment `@@index([repoKey])` on `UsageEvent` with `@@index([userId, repoKey, occurredAt])` so `repoKey` fallback queries are tenant- and time-bounded via index range scan.
  - **回归测试**：Flip tests/evaluator/backend-review/s2-r3-harness-cost-scan.probe.test.ts assertions to assert zero Seq Scan on loadPhaseUsage with outer occurredAt bounds, index-bounded scan on repoKey fallback, and zero DB queries when all intervals are zero-width (`done`-only).
  - **需数据库迁移**：`是` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Confirmed at P1. `loadPhaseUsage()` in `src/server/harness-cost.ts:190-222` joins a multi-row `VALUES` CTE onto `UsageEvent` without outer scalar `occurredAt` bounds (`minStart`/`maxEnd`). PostgreSQL cannot push a multi-row `VALUES` range into a single outer index scan, so on the hot `/harness/[id]?view=overview` (which auto-refreshes every 30s, matching the 30s cache TTL) and `/projects/[id]` paths: (1) projects with >=10% of the table (`seed-prj-0001` at >=3 intervals, `seed-prj-0007` at 10 intervals) degrade to a full-table `Parallel Seq Scan` (53,415 buffers, 70-115 ms on 503k rows); (2) smaller projects (`seed-prj-0003`, `seed-prj-0014` at 10 intervals) scan 100% of all historical rows for that project via `UsageEvent_projectId_occurredAt_idx` + join filter; and (3) the `repoKey` fallback (`projectId == null`) scans all historical rows for that `repoKey` via `UsageEvent_repoKey_idx` (112,435 rows, >48k buffers). Adversarial nuance checks: (a) the `done`-only 1-interval `[T, T)` sub-claim does execute 1 redundant DB query + `getEffectivePrices()`, though PostgreSQL inlines a 1-row `VALUES` CTE into an empty `Index Scan` (6-9 buffers, 0.06-0.10 ms) rather than a full scan; (b) 20x concurrent amplification on `/projects/[id]` requires up to 20 `(deviceId, repoKey)` `HarnessProject` rows linked to one `Project`. Neither nuance invalidates the core P1 hot-path full-scan / unbounded-history degradation.
  - 复核实测：1. Code inspection at HEAD:
   - src/server/harness-cost.ts:190-222 (`loadPhaseUsage`): joins `VALUES ${intervalValues}` onto `"UsageEvent" AS usage` on `usage."occurredAt" >= intervals."startAt" AND usage."occurredAt" < intervals."endAt"` with `WHERE usage."userId" = ${userId} AND ${linkPredicate}` and no outer scalar `occurredAt` bounds.
   - src/server/harness-cost.ts:248-261 (`getBatchCostImpl`): calls `getEffectivePrices()` and `loadPhaseUsage()` even when all intervals are zero-width (`start == end`).
   - prisma/schema.prisma:225: `UsageEvent` only has `@@index([repoKey])` (no composite `[userId, repoKey, occurredAt]`).
   - app/projects/[id]/page.tsx:82-91: calls `Promise.all(harnessProjects.map(... getBatchCost(...)))` up to `MAX_LINKED_HARNESS_PROJECTS = 20`.
   - app/harness/[id]/page.tsx:49-63,73: calls `getBatchCost` on `view === "overview"` with `<AutoRefresh intervalMs={30000} />`.

2. Vitest probe run:
   Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r3-harness-cost-scan.probe.test.ts`
   Observed output: `Test Files 1 passed (1)`, `Tests 3 passed (3)` in 352ms.

3. Independent psql EXPLAIN (ANALYZE, BUFFERS) verification on `backend-review-pg` (`503,239` UsageEvent rows):
   - `seed-prj-0001` (111,865 rows), 10 hourly intervals (unbounded): `Parallel Seq Scan on "UsageEvent" usage`, `Rows Removed by Filter: 130458` (per worker x3), `Rows Removed by Join Filter: 372682` (per worker x3), `Buffers: shared hit=27987 read=25428` (53,415 buffers), `Execution Time: 115.455 ms`.
   - `seed-prj-0001`, 3 intervals (unbounded): already switches to `Parallel Seq Scan on "UsageEvent" usage`, `Buffers: shared hit=23711 read=29704` (53,415 buffers), `Execution Time: 69.964 ms`.
   - `seed-prj-0007` (52,252 rows, 10.4% of table), 10 intervals (unbounded): `Parallel Seq Scan on "UsageEvent" usage`, `Buffers: shared hit=23807 read=29608` (53,415 buffers), `Execution Time: 75.493 ms`.
   - `seed-prj-0003` (24,386 rows, 4.8% of table), 10 intervals (unbounded): `Bitmap Index Scan on "UsageEvent_projectId_occurredAt_idx"` (24,386 rows) -> `Parallel Bitmap Heap Scan`, `Buffers: shared hit=3166 read=17005` (20,171 buffers), `Execution Time: 51.476 ms`.
   - `seed-prj-0014` (5,736 rows, 1.1% of table), 10 hourly VALUES intervals (unbounded): `Bitmap Index Scan on "UsageEvent_projectId_occurredAt_idx"` (5,736 rows) -> `Bitmap Heap Scan`, `Rows Removed by Join Filter: 57329`, `Buffers: shared hit=5494`, `Execution Time: 11.549 ms`.
   - `seed-prj-0001`, 7-day window WITH outer scalar `occurredAt` bounds: `Index Scan using "UsageEvent_occurredAt_idx"`, `Buffers: shared hit=2186 read=1343` (3,529 buffers), `Execution Time: 11.981 ms` (10.669 ms with `::timestamp`).
   - `repoKey` fallback (`github.com/seeddev/d-heavy-repo-001`), 5 hourly intervals WITH outer scalar `occurredAt` bounds: `Index Scan using "UsageEvent_occurredAt_idx"`, `Buffers: shared hit=182`, `Execution Time: 0.772 ms`; 30-day window WITH outer scalar bounds: `Index Scan using "UsageEvent_occurredAt_idx"` with `Rows Removed by Filter: 22912`, `Buffers: shared hit=10172 read=4356` (14,528 buffers), `Execution Time: 36.824 ms` (would be avoided by `(userId, repoKey, occurredAt)`).
   - Falsification check on `done`-only 1-interval `[T, T)` query: PostgreSQL inlines 1-row `VALUES` to `Index Scan using "UsageEvent_userId_occurredAt_idx"` (`Buffers: shared hit=9`, `Execution Time: 0.058 ms` for `projectId`; `Buffers: shared hit=6 read=3`, `Execution Time: 0.098 ms` for `repoKey`), scanning 0 rows (redundant DB call, not a full scan).

### B-17 [P1] /events cursor pagination OR predicate causes O(offset) backward scan (776 ms / 615 MB read at 6 months) （合并来源：S5-R1-01 (S5 R1), S2-R1-03 (S2 R1)）

- **类别**：`performance`
- **证据位置**：`src/server/events-cursor.ts:32-41`、`app/events/page.tsx:39-45`、`prisma/schema.prisma:220`、`src/server/events-cursor.ts:32-40`
- **触发路径**：GET /events?cursor=<iso>_<id> (EventsPage -> eventsCursorWhere)
- **问题描述**：eventsCursorWhere builds an OR predicate ({ occurredAt < c } OR { occurredAt == c, id < cid }) without an upper bound on occurredAt or a (userId, occurredAt, id) index. PostgreSQL cannot perform an index seek to the cursor timestamp; instead it runs Index Scan Backward using UsageEvent_occurredAt_idx from MAX(occurredAt) and discards every newer row via Filter. On the seeded 508k-row DB, paginating to 2026-07-01 for review-seed-heavy discards 465,416 rows, reads 78,658 buffers (~615 MB), and takes 776.23 ms for 200 rows.
- **合并来源补充描述（`S2-R1-03`）**：`eventsCursorWhere` produces `OR: [{ occurredAt: { lt: cursor.occurredAt } }, { occurredAt: cursor.occurredAt, id: { lt: cursor.id } }]` without a top-level `occurredAt <= cursor.occurredAt` bound or a composite `(userId, occurredAt, id)` index (`UsageEvent` only has `@@index([userId, occurredAt])`). To satisfy `ORDER BY "occurredAt" DESC, id DESC LIMIT 201` without sorting all prior rows, PostgreSQL performs an `Index Scan Backward using "UsageEvent_occurredAt_idx"` starting at the newest event in the table and discards every newer row via `Filter`. On `review-seed-heavy` (481,494 rows) with a deep cursor (`2026-06-15`), it removes 494,756 rows by filter and touches 83,689 buffers (~654 MB) in 322.975 ms for a single 200-row page.
- **源码/运行态证据**：EXPLAIN (ANALYZE, BUFFERS) on backend_review for cursor 2026-07-01T00:00:00Z: Index Scan Backward using "UsageEvent_occurredAt_idx" on "UsageEvent", Rows Removed by Filter: 465416, Buffers: shared hit=49245 read=29413 written=533, Execution Time: 776.230 ms. Reproduced by probe S5-R1-01. Adding occurredAt <= cursor.occurredAt alone dropped Execution Time to 0.325 ms (65 buffers).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-01"`
  - 观察结果：PASS: probe confirmed Index Scan Backward on UsageEvent_occurredAt_idx discarded >400,000 rows (465,416 observed in psql) and touched >50,000 buffers (78,658 observed).
  - 合并来源实测（`S2-R1-03`, `kind=explain`）：`DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c "EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM \"UsageEvent\" WHERE \"userId\" = 'review-seed-heavy' AND (\"occurredAt\" < '2026-06-15T00:00:00'::timestamp OR (\"occurredAt\" = '2026-06-15T00:00:00'::timestamp AND id < 'cmzzzzzzzzzzzzzzzzzzzzzzz')) ORDER BY \"occurredAt\" DESC, id DESC LIMIT 201;"` -> Index Scan Backward using "UsageEvent_occurredAt_idx" on "UsageEvent" (actual time=322.714..322.807 rows=202 loops=1); Rows Removed by Filter: 494756; Buffers: shared hit=44126 read=39567; Execution Time: 322.975 ms. Also reproduced by probe S2-R1-03.
- **影响量化**：Degrades /events cursor pagination from O(log N) to O(offset) table/index scan (~776 ms and ~615 MB I/O per page at 6 months history on 508k rows, worsening linearly with data growth).
- **修复方案**：
  - **摘要**：Add (userId, occurredAt, id) index and upper-bound occurredAt <= cursor.occurredAt (or tuple comparison) in eventsCursorWhere so cursor pagination executes an O(log N) seek.
  - **草案（Code / SQL / Index）**：1) In prisma/schema.prisma replace @@index([userId, occurredAt]) with @@index([userId, occurredAt(sort: Desc), id(sort: Desc)]). 2) In src/server/events-cursor.ts add occurredAt: { lte: cursor.occurredAt } alongside the OR (or use raw SQL tuple comparison ("occurredAt", "id") < (${cursor.occurredAt}, ${cursor.id})).
  - **回归测试**：Assert EXPLAIN plan for eventsCursorWhere deep cursor uses an index seek with Rows Removed by Filter < 1000 and < 500 buffers on seeded DB.
  - **需数据库迁移**：`是` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Falsification attempts failed; S5-R1-01 is confirmed at P1. Both the cited raw query and the exact SQL emitted by Prisma for EventsPage (app/events/page.tsx:39-45 -> src/server/events-cursor.ts:32-41) lack an upper-bound predicate on occurredAt and a (userId, occurredAt, id) index (prisma/schema.prisma:220). PostgreSQL cannot perform an index seek to the cursor timestamp: for review-seed-heavy it runs Index Scan Backward on UsageEvent_occurredAt_idx discarding 465,416 rows and reading 78,711 buffers (~615 MB; 247-771 ms), and even for light user review-seed-light-1 (7k rows, 1.4% of table) at 2026-09-01 it runs Index Scan Backward on UsageEvent_userId_occurredAt_idx with Index Cond (userId = ...) only, discarding 4,405 newer rows via Filter. Adding occurredAt <= cursor.occurredAt reduces the heavy-user query to 65 buffers, 72 filtered rows, and 0.769 ms. This matches the spec P1 criterion (EXPLAIN proves O(offset) linear degradation on a primary navigation route /events, not in known issues).
  - 复核实测：1. Code verification at HEAD (7927e8e2cedb4b836b1bdba9ea1c171d168bc985):
- `src/server/events-cursor.ts:32-41` (`eventsCursorWhere`) returns `{ OR: [{ occurredAt: { lt: cursor.occurredAt } }, { occurredAt: cursor.occurredAt, id: { lt: cursor.id } }] }` with no top-level `occurredAt: { lte: cursor.occurredAt }` bound.
- `app/events/page.tsx:39-45` passes `where: { userId: tenantId, ...(cursor ? eventsCursorWhere(cursor) : {}) }`, `take: EVENTS_PAGE_SIZE + 1` (201), `orderBy: [{ occurredAt: "desc" }, { id: "desc" }]`.
- `prisma/schema.prisma:220` defines `@@index([userId, occurredAt])` (and `:221` `@@index([occurredAt])`), without `id` in the composite index; confirmed via `psql -c '\d "UsageEvent"'` on `backend_review` (503,239 rows).

2. Re-run of cited reproduction probe:
- Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-01"`
- Output: `Test Files 1 passed (1)`, `Tests 1 passed | 8 skipped (9)` (`reproduces S5-R1-01` passed in 305ms).

3. Live Prisma SQL + EXPLAIN (ANALYZE, BUFFERS) verification (heavy user AND light user):
- Captured exact SQL from `prisma.usageEvent.findMany` (`app/events/page.tsx:39-45` shape): `WHERE ("public"."UsageEvent"."userId" = $1 AND ("public"."UsageEvent"."occurredAt" < $2 OR ("public"."UsageEvent"."occurredAt" = $3 AND "public"."UsageEvent"."id" < $4))) ORDER BY "public"."UsageEvent"."occurredAt" DESC, "public"."UsageEvent"."id" DESC LIMIT $5 OFFSET $6`; heavy user query took `771 ms` in Prisma.
- Command: `DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c 'EXPLAIN (ANALYZE, BUFFERS) SELECT ... WHERE ("public"."UsageEvent"."userId" = '\''review-seed-heavy'\'' AND ("public"."UsageEvent"."occurredAt" < '\''2026-07-01 00:00:00'\''::timestamp OR ("public"."UsageEvent"."occurredAt" = '\''2026-07-01 00:00:00'\''::timestamp AND "public"."UsageEvent"."id" < '\''cm00000000000000000000000'\''))) ORDER BY "public"."UsageEvent"."occurredAt" DESC, "public"."UsageEvent"."id" DESC LIMIT 201 OFFSET 0;'`
  Observed: `Index Scan Backward using "UsageEvent_occurredAt_idx" on "UsageEvent"`, `Rows Removed by Filter: 465416`, `Buffers: shared hit=27627 read=51052 written=32` (78,711 total blocks ~615 MB), `Execution Time: 247.409 ms` (and with real cursor `2026-06-30 23:58:45.144` / `cmr1b5cwo0s25dxur6mzdip2u`: `Rows Removed by Filter: 465417`, `Buffers: shared hit=54566 read=24107`, `Execution Time: 339.415 ms`).
- Light-user multi-tenant falsification check (`review-seed-light-1`, 7,033 rows = 1.4% of table, cursor `2026-09-01 00:00:00`):
  Observed: `Index Scan Backward using "UsageEvent_userId_occurredAt_idx" on "UsageEvent"`, `Index Cond: ("userId" = 'review-seed-light-1'::text)`, `Rows Removed by Filter: 4405`, `Buffers: shared hit=1932 read=1290`, `Execution Time: 13.550 ms` — confirming the planner still cannot seek to `occurredAt <= cursor` even when using the per-user index.
- Upper-bound fix verification (`AND "public"."UsageEvent"."occurredAt" <= '2026-07-01 00:00:00'::timestamp`):
  Observed on `review-seed-heavy`: `Index Cond: ("occurredAt" <= '2026-07-01 00:00:00'::timestamp without time zone)`, `Rows Removed by Filter: 72`, `Buffers: shared hit=63 read=2` (65 total blocks), `Execution Time: 0.769 ms`.

4. Independent falsification probe:
- Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s5-r1-01-events-cursor.probe.test.ts` -> `Test Files 1 passed (1)`, `Tests 1 passed (1)` (756ms).
- Command (ungated check): `npx vitest run tests/evaluator/backend-review/falsify-s5-r1-01-events-cursor.probe.test.ts` -> `Test Files 1 skipped (1)`, `Tests 1 skipped (1)`.
  - 合并来源 `S2-R1-03` 复核结论：`confirmed`（最终 `P1`）。All adversarial falsification checks failed to disprove S2-R1-03. Executing the real EventsPage server component and capturing Prisma's exact parameterized SQL confirms that GET /events?cursor=... emits `WHERE ("userId" = $1 AND ("occurredAt" < $2 OR ("occurredAt" = $3 AND "id" < $4))) ORDER BY "occurredAt" DESC, "id" DESC LIMIT 201`. Because `occurredAt` is inside an unhoisted `OR` and no `(userId, occurredAt, id)` index exists, PostgreSQL cannot bound `occurredAt` in `Index Cond`. On `review-seed-heavy` (481,494 rows) with a deep cursor (`2026-06-15`), Postgres falls back to `Index Scan Backward using "UsageEvent_occurredAt_idx"` with zero `Index Cond`, discarding 494,756 rows via `Filter` and touching ~84k-85k shared buffers in ~223-235 ms (`EXPLAIN ANALYZE`). Even on `review-seed-light-1` (7,033 rows, midpoint `2026-09-01`) where Postgres uses `UsageEvent_userId_occurredAt_idx`, `Index Cond` binds only `userId` and omits `occurredAt`, still scanning backward and discarding 4,405 newer rows via `Filter` — proving the O(N) degradation is structural rather than an artifact of single-tenant data skew.

### B-18 [P1] UsageEvent/QuotaSnapshot index bloat (163 MB redundant) paired with full scans on summary/model hot paths （来源：S5-R1-02 (S5 R1)）

- **类别**：`performance`
- **证据位置**：`prisma/schema.prisma:219-230`、`prisma/schema.prisma:251-252`、`prisma/migrations/20260517300000_add_range_groupby_indexes/migration.sql:8-11`、`src/server/summaries.ts:127`、`src/server/summaries.ts:586-598`、`src/server/summaries.ts:968-980`
- **触发路径**：POST /api/usage/events/batch (writes) and GET / or /models/[model] (reads)
- **问题描述**：UsageEvent carries 14 B-tree indexes totaling 398 MB against a 417 MB table (nearly 1:1 write amplification). Six of those indexes (148 MB, 37% of index footprint) are redundant or pre-multi-tenant leftovers from 20260517300000 before userId was added: UsageEvent_userId_idx (6 MB, strict left-prefix of [userId, occurredAt]), UsageEvent_occurredAt_idx (16 MB, strict left-prefix of [occurredAt, ...]), and all four [occurredAt, model/source/deviceId/projectId] indexes (31+28+37+30 = 126 MB) which omit userId while zero codebase queries filter by occurredAt without userId. QuotaSnapshot also keeps a superseded 15 MB index (QuotaSnapshot_userId_provider_windowKey_capturedAt_idx) alongside the 20 MB account-scoped index. Simultaneously, hot queries lack matching indexes: fallbackFromModel IS NOT NULL runs a Parallel Seq Scan over all 508k rows (55.5 ms, 53,360 buffers), getDailyCost(range="all") runs a Seq Scan + 21.6 MB disk sort (501.4 ms), and getDailyForModel("claude-opus-4-8") discards 87,815 rows (163.9 ms, 17,602 buffers).
- **源码/运行态证据**：pg_indexes/pg_stat_user_indexes on backend_review: UsageEvent table=417 MB, indexes=398 MB; 6 redundant indexes = 148 MB. EXPLAIN ANALYZE: fallbackFromModel IS NOT NULL -> Parallel Seq Scan (53,360 buffers, 55.54 ms); getDailyCost 180d -> Seq Scan + external merge Disk 21,656 kB (501.42 ms); getDailyForModel 30d -> Index Scan UsageEvent_occurredAt_idx discarding 87,815 rows (163.92 ms). Verified by probe S5-R1-02.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-02"`
  - 观察结果：PASS: confirmed 14 UsageEvent indexes (6 redundant >140 MB), superseded QuotaSnapshot index, Seq Scan on fallbackFromModel, and Seq Scan + Disk Sort on getDailyCost.
- **影响量化**：Wastes 163 MB of index storage and slows every UsageEvent batch insert across 14 indexes, while leaving getSummary fallback count (55.5 ms full scan), getDailyCost (501.4 ms disk sort), and getDailyForModel (163.9 ms) unindexed.
- **修复方案**：
  - **摘要**：Drop 7 redundant/pre-multi-tenant indexes (163 MB) and add tenant-scoped partial/composite indexes CONCURRENTLY for fallbackFromModel and model-time queries.
  - **草案（Code / SQL / Index）**：Drop UsageEvent_userId_idx, UsageEvent_occurredAt_idx, UsageEvent_occurredAt_{model,source,deviceId,projectId}_idx, and QuotaSnapshot_userId_provider_windowKey_capturedAt_idx using DROP INDEX CONCURRENTLY. Add CONCURRENTLY: (1) partial index on "UsageEvent"("userId", "occurredAt") WHERE "fallbackFromModel" IS NOT NULL; (2) "UsageEvent"("userId", "model", "occurredAt"); (3) covering/rollup strategy or ("userId", "occurredAt") INCLUDE ("model", "inputTokens", "cachedInputTokens", "cacheWriteTokens", "outputTokens") for index-only summary scans.
  - **回归测试**：Verify index list drops the 6 redundant UsageEvent indexes and QuotaSnapshot_userId_provider_windowKey_capturedAt_idx, and EXPLAIN shows index-only/index scans on fallbackFromModel and (userId, model, occurredAt).
  - **需数据库迁移**：`是` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。All core claims of S5-R1-02 hold at HEAD against the source code and seeded 503k-row PostgreSQL database: UsageEvent has 14 B-tree indexes (403 MB vs 417 MB table) including 6 redundant/pre-multi-tenant indexes (156.5 MB / ~149 MiB) with zero codebase queries filtering occurredAt without userId, QuotaSnapshot keeps the superseded 15.4 MiB 4-column index alongside the 5-column account-scoped index, and EXPLAIN (ANALYZE, BUFFERS) confirms full Parallel Seq Scan on getSummary's fallbackFromModel query (53,380 buffers, 339 ms), Seq Scan + 21.6 MB disk sort on getDailyCost(range="all") (660 ms), and unindexed filtering discarding 87,815 rows (30d) / scanning 46,030 heap blocks (180d) on getDailyForModel. This meets the P1 bar ("clear degradation with data growth; EXPLAIN proves a full scan on a hot path").
  - 复核实测：1) Probe run: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-02"` -> PASS (`1 passed | 8 skipped (9)`, 828ms for S5-R1-02).
2) Schema/code verification at HEAD: `prisma/schema.prisma:218-230` defines 14 indexes on `UsageEvent` including `@@index([userId])` (redundant prefix of `@@index([userId, occurredAt])`), `@@index([occurredAt])`, and 4 `@@index([occurredAt, model/source/deviceId/projectId])` from `prisma/migrations/20260517300000_add_range_groupby_indexes/migration.sql:9-12`. `rg -n "occurredAt" src/ app/` confirms zero queries filter on `occurredAt` without `userId`. `prisma/schema.prisma:251-252` keeps `QuotaSnapshot_userId_provider_windowKey_capturedAt_idx` alongside `QuotaSnapshot_user_provider_account_window_captured_idx`, while `src/server/quota.ts:47-57` only queries `(provider, accountKey, windowKey, capturedAt)` scoped by `userId`.
3) Live `backend_review` psql measurements (`docker exec backend-review-pg psql -U review -d backend_review`):
   - Table/index sizes: `UsageEvent` table = 417 MB (`437,288,960` bytes), 14 indexes = 403 MB (`422,060,032` bytes). `QuotaSnapshot` table = 32 MB, indexes = 45 MB.
   - 7 redundant/superseded indexes (`UsageEvent_userId_idx` 6,209,536 B, `UsageEvent_occurredAt_idx` 17,186,816 B, `UsageEvent_occurredAt_{model,source,deviceId,projectId}_idx` 32,841,728 + 29,409,280 + 39,288,832 + 31,596,544 B, `QuotaSnapshot_userId_provider_windowKey_capturedAt_idx` 16,171,008 B) total `172,711,936` bytes (165 MB / 164.7 MiB).
   - `EXPLAIN (ANALYZE, BUFFERS)` on `src/server/summaries.ts:127` (`fallbackFromModel IS NOT NULL` for `review-seed-heavy`): `Parallel Seq Scan on "UsageEvent"`, `Buffers: shared hit=27153 read=26227` (53,380 buffers), `Execution Time: 339.015 ms` (30d window uses `UsageEvent_occurredAt_idx`, discarding 107,781 rows in 126.704 ms).
   - `EXPLAIN (ANALYZE, BUFFERS)` on `src/server/summaries.ts:968-980` (`getDailyCost` 180d for `review-seed-heavy`): `Seq Scan on "UsageEvent"`, `Buffers: shared hit=27373 read=26007`, `Sort Method: external merge Disk: 21656kB`, `Execution Time: 660.001 ms` (30d also spills `4648kB` to disk). Note: for `review-seed-heavy` (95.7% of rows), a non-covering `(userId, occurredAt)` index would still not avoid Seq Scan or Disk Sort on `range="all"`, which is why the finding's covering/rollup recommendation is warranted.
   - `EXPLAIN (ANALYZE, BUFFERS)` on `src/server/summaries.ts:586-598` (`getDailyForModel` `claude-opus-4-8`): 30d uses `UsageEvent_occurredAt_idx`, `Rows Removed by Filter: 87815`, `Buffers: shared hit=17611`, `Execution Time: 38.762 ms`; 180d uses `Bitmap Heap Scan` on `UsageEvent_model_idx`, `Heap Blocks: exact=46030`, `Buffers: shared hit=20790 read=25318`, `Execution Time: 239.512 ms`.

### B-19 [P1] Per-batch writeQueue(remaining) causes quadratic O(N^2/25) synchronous queue.jsonl rewrites during backfill/drain （来源：S6a-R1-03 (S6a R1)）

- **类别**：`performance`
- **证据位置**：`src/cli/agent.ts:69-71`、`src/cli/index.ts:62-64`、`src/cli/sync.ts:27`、`src/cli/sync.ts:92-117`、`src/cli/collect.ts:72-75`
- **触发路径**：`runOnce` / `tokenizer sync` -> `syncEvents` -> `onBatchSynced` -> `writeQueue`
- **问题描述**：`syncEvents()` slices events into batches of 25 (`BATCH_SIZE = 25`) and invokes `onBatchSynced({ remaining: ordered.slice(synced) })` after every batch. Both `runOnce()` (`agent.ts:70`) and `tokenizer sync` (`index.ts:63`) pass `writeQueue(remaining)`, which synchronously `JSON.stringify`s and atomically writes + renames the entire remaining queue on every 25-event batch. For `N` queued events, this performs `ceil(N / 25)` full-file rewrites totaling `O(N^2 / 25)` bytes serialized and flushed to disk. Because events carry `rawJson` (5–15 KB per event per `sync.ts:24`), draining a 4,210-event backlog (matching `seed-dev-heavy-srv`'s `queueDepth: 4210`) or 200+ batch parser-v2 backfill rewrites gigabytes synchronously on the event loop.
- **源码/运行态证据**：`src/cli/sync.ts:27,92-117` (`BATCH_SIZE = 25`, `ordered.slice(synced)`), `src/cli/agent.ts:69-71` (`onBatchSynced: ({ remaining }) => writeQueue(remaining)`), `src/cli/collect.ts:72-75` (`writeFileAtomic(queuePath, ...)`). Probe `s6a-r1-sync-queue-and-fetch.probe.test.ts` drained 250 events (~1.0 MB queue with 4 KB `rawJson` each): `writeQueue` executed 10 full rewrites and rewrote >4x the initial queue size synchronously.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-03): 250 events (10 batches) triggered 10 full `writeQueue` rewrites totaling >4x the initial queue byte size.
- **影响量化**：Quadratic `O(N^2 / 25)` synchronous serialization and disk I/O during backfills or queue recovery (e.g. ~3.5 GB written to drain 4,210 10 KB events; ~20 GB for 10,000 events), blocking the daemon event loop and starving heartbeats/timers.
- **修复方案**：
  - **摘要**：Avoid per-batch full-file rewrites by recording synced event IDs in an append-only ack sidecar (or periodic compaction every K batches) and compacting `queue.jsonl` once at completion.
  - **草案（Code / SQL / Index）**：// Append synced sourceEventIds to an ack journal (queue.ack.jsonl) per batch instead of rewriting queue.jsonl:\n// onBatchSynced: ({ batchIds }) => appendFileSync(queueAckPath, batchIds.map((id) => id + "\\n").join(""))\n// On readQueue(): subtract IDs in queue.ack.jsonl; on full completion or every ~20 batches: compact queue.jsonl once and clear queue.ack.jsonl.
  - **回归测试**：Update `s6a-r1-sync-queue-and-fetch.probe.test.ts` to assert total bytes written during multi-batch drain is `O(N)` rather than `> 4 * initialQueueBytes`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。The finding holds at P1. Both `runOnce()` (`src/cli/agent.ts:69-71`) and `tokenizer sync` (`src/cli/index.ts:62-64`) invoke `syncEvents` (`src/cli/sync.ts:92-117`) with `onBatchSynced: ({ remaining }) => writeQueue(remaining)`. Because `BATCH_SIZE = 25` and `writeQueue` (`src/cli/collect.ts:72-75`) synchronously `JSON.stringify`s and atomically writes+renames the entire remaining queue on every batch, draining `N` events performs `ceil(N / 25)` full-file rewrites totaling `O(N^2 / 25)` bytes. Real parser outputs attach full raw rows in `rawJson` (5-15 KB per event) and historical/backfill drains (`claudeParserVersion` bumps in `src/cli/cursor.ts:20-25`, or offline backlogs) reach thousands of events (`200+` batches noted in `src/cli/sync.ts:35-36`), causing clear quadratic degradation with data growth (84.7x write amplification, 3.554 GB written, and 14.28 s synchronous `writeFileAtomic` blocking with up to 1.86 s single-call stalls for 4,210 10 KB events on NVMe). Note also that `postBatch` -> `deviceWithDiagnostics()` -> `readDiagnostics()` (`src/cli/sync.ts:77,119-132,159-161`) additionally reads the entire `queue.jsonl` synchronously on every batch (1.81 s for 4,210 events), compounding the per-batch synchronous I/O.
  - 复核实测：Verified every cited location at HEAD (7927e8e): `src/cli/sync.ts:27,92-117` (`BATCH_SIZE = 25`, `onBatchSynced?.({ synced, total: ordered.length, remaining: ordered.slice(synced) })`), `src/cli/agent.ts:69-71` (`runOnce` passing `onBatchSynced: ({ remaining }) => writeQueue(remaining)`), `src/cli/index.ts:62-64` (`tokenizer sync` passing `onBatchSynced: ({ remaining }) => writeQueue(remaining)`), and `src/cli/collect.ts:72-75` (`writeQueue` serializing all events via `JSON.stringify` + `writeFileAtomic` in `src/cli/atomic-file.ts:49-80` using synchronous `openSync`/`writeSync`/`closeSync`/`renameSync`). Also verified `rawJson` sizes and 200+ batch backfill trigger in `src/parsers/claude.ts:81,272,293`, `src/parsers/codex.ts:110`, `src/cli/cursor.ts:20-25`, and `src/cli/sync.ts:23-26,35-36`.

Commands run and observed outputs:
1. Re-ran existing probe:
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts`
   Output: `Test Files  1 passed (1)`, `Tests  5 passed (5)` (including `reproduces S6a-R1-03`).
2. Wrote and ran independent end-to-end `runOnce()` probe `tests/evaluator/backend-review/falsify-s6a-r1-03.probe.test.ts` (with `N=1000` events, 8 KB `rawJson` pad each):
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts tests/evaluator/backend-review/falsify-s6a-r1-03.probe.test.ts`
   Observed stdout: `[Falsify S6a-R1-03] N=1000, initialBytes=8182890, writeCount=42, totalBytesWritten=167747250, ratio=20.50x, elapsedMs=275.4` (and `475.9` ms on initial run); `Test Files  2 passed (2)`, `Tests  6 passed (6)`.
3. Verified default vitest run skips the gated probe:
   `npx vitest run tests/evaluator/backend-review/falsify-s6a-r1-03.probe.test.ts`
   Output: `Test Files  1 skipped (1)`, `Tests  1 skipped (1)`.
4. Benchmarked `N=4210` events (~10 KB each, 169 batches) with `writeFileAtomic` + `readDiagnostics` `readFileSync` simulation (`npx tsx /tmp/bench-s6a-r1-03.ts`, then removed `/tmp/bench-s6a-r1-03.ts`):
   Output: `{"N":4210,"batches":169,"initialBytesMB":41.96,"totalBytesGB":3.554,"amplificationRatio":84.7,"totalWriteMs":14281.3,"maxSingleWriteMs":1858.6,"totalReadDiagMs":1813.7}`.
5. `git -c core.filemode=false status` shows only untracked `tests/evaluator/backend-review/`.

### B-20 [P1] readJsonlFile and JSONL parsers materialize entire multi-hundred-MB files in RAM and re-parse full history on every append （来源：S6b-R1-02 (S6b R1)）

- **类别**：`performance`
- **证据位置**：`src/parsers/jsonl.ts:16-45`、`src/parsers/claude.ts:163-213`、`src/parsers/codex.ts:43-116`、`src/parsers/antigravity.ts:209-284`、`src/parsers/cursor.ts:75-157`、`src/parsers/grok-build.ts:231-325`、`src/parsers/kimicode.ts:75-120`
- **触发路径**：tokenizer agent daemon tick -> runOnce() -> collectEvents() -> parseClaudeUsage/parseCodexUsage/parseAntigravityUsage/parseCursorUsage/parseGrokBuildUsage/parseKimiCodeUsage
- **问题描述**：`readJsonlFile` (`src/parsers/jsonl.ts:16-45`) calls `readFileSync(path)` on the entire file and eagerly decodes every line from byte 0 into `JsonlLine[]` UTF-8 JS strings in memory. All 6 JSONL parsers invoke `readJsonlFile` on every append even when `emitAfter > 0`: `cursor.ts:91`, `grok-build.ts:251`, and `kimicode.ts:79` do not use prefix lines at all yet still allocate the full file Buffer and decode every historical line; `claude.ts:163`, `codex.ts:43`, and `antigravity.ts:209` additionally `JSON.parse` every historical line from byte 0 on every single append (and `claude.ts` retains full `firstRow`/`lastRow` objects including `message.content` in memory for all messages in the file).
- **源码/运行态证据**：Probe on a synthetic 200.3 MB Claude JSONL file with 1 appended 250-byte line (cursor already at 200.3 MB): `parseClaudeUsage` took 667.7 ms with heapDelta=+372.8 MB and rssDelta=+681.5 MB (peak RSS 816.9 MB). On a 120.1 MB Cursor JSONL file with 1 appended line: `parseCursorUsage` took 220.4 ms and `readJsonlFile` materialized 57,901 line strings despite skipping every historical line.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-jsonl-memory.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-02): [S6b-R1-02] claude 1-line append on 200.3MB file: elapsed=667.7ms, heapDelta=372.8MB, rssDelta=681.5MB, rss=816.9MB; cursor 1-line append on 120.1MB file: elapsed=220.4ms, totalLinesMaterialized=57901.
- **影响量化**：Every single-line append to a large session log causes O(fileSize) I/O, multi-hundred-MB RSS/heap spikes (~3.4x file size RSS delta), and ~0.7s+ synchronous event-loop stalls in the launchd daemon, risking OOM on long-lived sessions with large tool outputs.
- **修复方案**：
  - **摘要**：Replace whole-file `readJsonlFile` materialization with chunked streaming and seek directly to `emitAfter` for offset-independent JSONL parsers (and stream/cache prefix state for context-dependent parsers).
  - **草案（Code / SQL / Index）**：Add an offset-seeking streaming reader (`readJsonlLinesFrom(path, startOffset)` using `openSync`/`readSync` in 64KB chunks) for `cursor.ts`, `grok-build.ts`, and `kimicode.ts` when `emitAfter > 0`; for `claude.ts`, `codex.ts`, and `antigravity.ts`, stream lines without buffering the whole file or `lines[]`, skip `JSON.parse` on lines `<= emitAfter` unless needed (or persist lightweight per-file `highWater`/`lastModel`/message-index state in cursor so prefix lines are not re-parsed at all), and drop `firstRow`/`lastRow` heavy `content` payloads immediately.
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-jsonl-memory.probe.test.ts (assert bounded heapDelta and sub-20ms incremental parse on 1-line append)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Unable to falsify S6b-R1-02. All 6 JSONL parsers call readJsonlFile (whole-file readFileSync + eager UTF-8 string decoding for all historical lines) on every append regardless of emitAfter > 0. Three parsers (cursor, grok-build, kimicode) discard all prefix lines immediately after materialization, and three (claude, codex, antigravity) additionally JSON.parse every historical line from byte 0 (with claude retaining full firstRow/lastRow objects including message.content for the entire file). Because session logs and cursor-usage.jsonl are unbounded append-only files, every single-line append causes O(fileSize) memory spikes (~3.5x file size RSS delta), synchronous ~510ms+ event-loop stalls per large file, and clear degradation with data growth, matching P1 severity.
  - 复核实测：Code inspection at HEAD (7927e8e) and two independent probe runs confirm every claim in S6b-R1-02:
1. Code verification:
   - src/parsers/jsonl.ts:16-45 (`readJsonlFile`) calls `readFileSync(path)` on the entire file into a Buffer and decodes every line from byte 0 via `bytes.subarray(start, textEnd).toString("utf8")` into `JsonlLine[]`.
   - src/parsers/cursor.ts:75,90-91, src/parsers/grok-build.ts:231,250-251, and src/parsers/kimicode.ts:75,77-79 call `readJsonlFile(file)` even when `emitAfter > 0` and immediately return on `endOffset <= emitAfter`, never using prefix lines.
   - src/parsers/claude.ts:163-213, src/parsers/codex.ts:43-116, and src/parsers/antigravity.ts:209-284 call `readJsonlFile(file)` and `JSON.parse` every non-empty line from byte 0 before filtering on `emitAfter`; `claude.ts:179-200` retains `firstRow` and `lastRow` (including `message.content`) in `groups` for all messages in the file before filtering at line 211.
   - Trigger path verified: `src/cli/agent.ts:39,55,171,223-226` -> `src/cli/collect.ts:20-64` (`collectEvents`) invokes all 6 JSONL parsers on every sync tick (default `--sync-minutes 15`), and `src/cli/cursor.ts:67-88` (`shouldSkipAppendOnlyFile`) returns `false` on any size growth, passing `emitAfter = prev.size`.
2. Re-run of cited probe:
   Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-jsonl-memory.probe.test.ts`
   Observed output: `1 passed (1)` — `[S6b-R1-02] claude 1-line append on 200.3MB file: elapsed=510.1ms, heapDelta=399.6MB, rssDelta=709.2MB, rss=825.1MB` and `[S6b-R1-02] cursor 1-line append on 120.1MB file: elapsed=223.5ms, totalLinesMaterialized=57901`.
3. Independent falsification probe across all 6 JSONL parsers (`tests/evaluator/backend-review/falsify-s6b-r1-02-jsonl-memory.probe.test.ts`):
   Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-02-jsonl-memory.probe.test.ts`
   Observed output: `1 passed (1)` — `[falsify-S6b-R1-02] historyLines=2000: claude JSON.parse=2001, codex JSON.parse=2001, antigravity JSON.parse=2001; cursor strings=2001/parse=1, grok strings=2001/parse=1, kimi strings=2001/parse=1`.
   Without `BACKEND_REVIEW_DB_URL`, `npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-02-jsonl-memory.probe.test.ts` exited 0 with `1 skipped`.

### B-21 [P1] GET /api/events negative `take` bypasses the 500-row cap and returns oldest rows （来源：S2-R1-01 (S2 R1)）

- **类别**：`reliability`
- **证据位置**：`app/api/events/route.ts:10-16`
- **触发路径**：GET /api/events?take=-100000
- **问题描述**：`GET /api/events` computes `const take = Math.min(Number(request.nextUrl.searchParams.get("take") ?? "100"), 500)` and passes `Number.isFinite(take) ? take : 100` directly to `prisma.usageEvent.findMany`. Negative numbers such as `-100000` pass `Math.min(..., 500)` and `Number.isFinite(...)` unchanged; Prisma interprets negative `take` as taking the last N rows from the end of `ORDER BY`, completely bypassing the 500-row cap, returning up to all user events (including `rawJson` and joined `project`) in reversed selection order.
- **源码/运行态证据**：app/api/events/route.ts:10-16; probe `reproduces S2-R1-01` shows `?take=-1000` on a user with 550 events returns all 550 events (>500 cap) and `?take=-2` returns the 2 oldest events instead of latest.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `?take=-1000` returned 550 events (>500 cap) and `?take=-2` returned `[cap-...-1, cap-...-0]` (oldest 2 events).
- **影响量化**：Any authenticated user (e.g. `review-seed-heavy` with 481,494 events) requesting `GET /api/events?take=-500000` forces a full-user fetch + JSON serialization of all rows and `rawJson`, risking server OOM / DoS.
- **修复方案**：
  - **摘要**：Parse `take` as an integer and clamp to `[1, 500]` (falling back to `100` on non-finite/non-positive inputs) and avoid unbounded `rawJson` projection.
  - **草案（Code / SQL / Index）**：const rawTake = request.nextUrl.searchParams.get("take");
const parsed = rawTake == null ? 100 : Number.parseInt(rawTake, 10);
const take = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 500) : 100;
// Also consider explicit `select` omitting `rawJson` unless explicitly requested.
  - **回归测试**：Flip `reproduces S2-R1-01` in `tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts` to assert `take` is clamped to `[1, 500]` and non-integer/negative values never bypass 500 or return oldest rows.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Confirmed at HEAD (7927e8e / efa13f5). app/api/events/route.ts:10-16 applies only Math.min(..., 500) and Number.isFinite(...) with no lower bound, so any authenticated user passing negative `take` bypasses the 500-row cap, fetches up to all of their UsageEvent rows (including `rawJson` and joined `project`), and receives the oldest rows instead of the latest. Not an environment artifact; severity P1 accurately reflects wrong results and unbounded memory/payload growth on heavy users.
  - 复核实测：1) Code inspection of app/api/events/route.ts:10-16 at HEAD (7927e8e, identical product code to efa13f5):
`const take = Math.min(Number(request.nextUrl.searchParams.get("take") ?? "100"), 500);`
`take: Number.isFinite(take) ? take : 100`
Negative numbers pass both `Math.min(..., 500)` and `Number.isFinite(...)` unchanged; `include: { project: true }` returns all scalar columns including `rawJson`.

2) Probe re-run:
Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts -t "S2-R1-01"`
Observed output: `Test Files 1 passed (1) | Tests 1 passed | 9 skipped (10)` — `✓ reproduces S2-R1-01: GET /api/events negative take bypasses the 500-row cap and inverts order` (verified `?take=-1000` returned 550 events > 500 cap, and `?take=-2` returned oldest 2 events `[cap-...-1, cap-...-0]`).

3) Live seeded DB measurement on `review-seed-heavy` (481,494 UsageEvent rows):
Command: `DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c "SELECT count(*), pg_size_pretty(pg_total_relation_size('\"UsageEvent\"')) FROM \"UsageEvent\" WHERE \"userId\" = 'review-seed-heavy';"` -> `count: 481494`, `pg_total_relation_size: 818 MB` (`total_row_bytes: 386 MB`, `raw_json_bytes: 164 MB`).
Independent `npx tsx` check against `prisma.usageEvent.findMany` on `review-seed-heavy`:
- `take: 500`: `count500: 500`, `ms500: 16`, `jsonMB500: '0.75'`, `firstOccurredAt500: 2026-12-06T18:59:28.453Z`, `lastOccurredAt500: 2026-12-06T10:16:18.553Z`.
- `take: -10000`: `count10k: 10000`, `ms10k: 275`, `jsonMB10k: '14.95'`, `firstOccurredAt: 2026-06-16T01:02:09.214Z`, `lastOccurredAt: 2026-06-09T19:26:07.480Z` (oldest rows in reversed selection order; `EXPLAIN (ANALYZE, BUFFERS)` showed `Index Scan using "UsageEvent_occurredAt_idx"` returning 10,000 rows in 3.665 ms, buffers `shared hit=1632`). At 481,494 rows (`?take=-500000`), this scales to ~720 MB of JSON payload plus Prisma object allocations in memory (and potentially more in production where `src/cli/sync.ts:24` notes Claude `rawJson` can be 5-15 KB per event).

### B-22 [P1] mode-intents POST omits retrySerializableTransaction and retry helper lacks backoff/jitter (unhandled P2034 500s) （合并来源：S5-R1-03 (S5 R1), S3-R1-02 (S3 R1)）

- **类别**：`reliability`
- **证据位置**：`app/api/harness/mode-intents/route.ts:215-240`、`src/server/serializable-transaction.ts:1-24`
- **触发路径**：POST /api/harness/mode-intents concurrently with /api/harness/mode-intents/relay or /api/harness/report, or concurrent device sync ticks
- **问题描述**：Two defects in Serializable transaction handling: (1) app/api/harness/mode-intents/route.ts:215 executes prisma.$transaction(..., { isolationLevel: Serializable }) WITHOUT retrySerializableTransaction and without catching P2034, causing unhandled 500s whenever a concurrent relay/report/issue touches the same project's active intents; (2) src/server/serializable-transaction.ts sets MAX_SERIALIZABLE_ATTEMPTS = 3 with zero backoff or jitter, which reliably exhausts retries and throws P2034 when >=5 device requests (e.g. heartbeat + report across repos + decisions + relay) contend on the same Device row simultaneously.
- **合并来源补充描述（`S3-R1-02`）**：Every other Serializable transaction in S3 (report, heartbeat, relay, decisions, enroll) wraps prisma.$transaction in retrySerializableTransaction(), but POST /api/harness/mode-intents calls prisma.$transaction(..., { isolationLevel: Serializable }) directly without retry handling. Concurrent mode-intent issuance, relay GET/POST, or report ACK on the same harnessProjectId triggers PostgreSQL serialization failure 40001 (Prisma P2034), which escapes as an unhandled 500 error.
- **源码/运行态证据**：Probe S5-R1-03 fired concurrent POST /api/harness/mode-intents requests against backend_review and caught unhandled Prisma P2034 rejections directly from modeIntentsPOST. Probe S5-R1-03b ran 8 concurrent Device-row Serializable transactions wrapped in retrySerializableTransaction and reproduced P2034 retry exhaustion.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-03"`
  - 观察结果：PASS: both S5-R1-03 (modeIntentsPOST unhandled P2034) and S5-R1-03b (retrySerializableTransaction exhaustion) passed.
  - 合并来源实测（`S3-R1-02`, `kind=probe`）：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-control-plane-races.probe.test.ts` -> PASSED (5/5): reproduces S3-R1-02 caught PrismaClientKnownRequestError P2034 on concurrent POST /api/harness/mode-intents
- **影响量化**：Unhandled HTTP 500 crashes on mode-intent issuance during concurrent agent relay/report, and transient 500s on heartbeat/report/relay bursts on multi-repo devices.
- **修复方案**：
  - **摘要**：Wrap mode-intents POST transaction in retrySerializableTransaction and add jittered backoff + higher retry budget (and 409/503 mapping on exhaustion) in retrySerializableTransaction.
  - **草案（Code / SQL / Index）**：1) Wrap app/api/harness/mode-intents/route.ts:215 in retrySerializableTransaction(...). 2) In src/server/serializable-transaction.ts increase MAX_SERIALIZABLE_ATTEMPTS (e.g. 5-6) and add randomized exponential backoff (e.g. 10-50 ms * 2^attempt + jitter) before retrying P2034, and map exhausted P2034 to HTTP 409/503 instead of unhandled 500.
  - **回归测试**：Keep S5-R1-03 and S5-R1-03b probes as regression tests asserting 0 unhandled P2034 errors under concurrency.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Both defects in S5-R1-03 hold at P1 severity under independent falsification against real route handlers and live PostgreSQL without artificial transaction sleeps: (1) POST /api/harness/mode-intents omits retrySerializableTransaction and P2034 handling, causing unhandled P2034 rejections (HTTP 500) whenever it overlaps with relay GET, relay POST ACK, report POST, or another POST; (2) retrySerializableTransaction (MAX_SERIALIZABLE_ATTEMPTS=3, 0ms backoff/jitter) fails with unhandled P2034 even under 4-way real mixed Device-row concurrency (9/40 = 22.5% failure) and deterministically fails 20/50 (40%) under 5-way concurrency (including staggered arrivals behind a 50-run report). While reportHarnessState itself iterates repos sequentially rather than in parallel, concurrent Device-row contention remains reachable via runAgent's overlapping beat()/runHarnessSync()/runOnce() timers and concurrent CLI/cron runs.
  - 复核实测：1) Code inspection at HEAD:
- `app/api/harness/mode-intents/route.ts:215-240` calls `prisma.$transaction(..., { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })` directly without `retrySerializableTransaction` and without catching `P2034`.
- `src/server/serializable-transaction.ts:1-24` sets `MAX_SERIALIZABLE_ATTEMPTS = 3` with an immediate retry loop (zero backoff/jitter) and rethrows `P2034` on attempt 3; none of `app/api/devices/heartbeat/route.ts:185-188`, `app/api/harness/report/route.ts:906-909`, `app/api/harness/decisions/route.ts:70-73`, `app/api/harness/mode-intents/relay/route.ts:77-80,167-170`, or `app/api/devices/enroll/route.ts:26-94` catch `P2034`.
- Note on trigger detail: `src/cli/harness.ts:340-390` reports repos sequentially (`for (const repo of repos)`), not in parallel across repos, while concurrency arises from `src/cli/agent.ts:101,219-243` (`beat()`, `runHarnessSync()`, and `runOnce()` which calls `heartbeat()` and `runHarnessSync()` without checking `harnessInFlight`) plus overlapping manual/cron CLI calls.

2) Original probe re-run:
Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-03"`
Observed output: `Test Files 1 passed (1)`, `Tests 2 passed | 7 skipped (9)` (both `S5-R1-03` and `S5-R1-03b` passed).

3) Independent adversarial falsification probe (`tests/evaluator/backend-review/falsify-S5-R1-03.probe.test.ts`, NO artificial `setTimeout` inside transactions):
Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-S5-R1-03.probe.test.ts`
Observed output: `Test Files 1 passed (1)`, `Tests 2 passed (2)`:
- Part 1 (`modeIntentsPOST` vs concurrent endpoints on same project): `{ postVsRelayGet: 1, postVsRelayAck: 3, postVsReport: 1, postVsPost: 10 }` unhandled `P2034` rejections.
- Part 2 (real route handlers contending on the same `Device` row via `retrySerializableTransaction`, 10 rounds each):
  - `4-way mixed` (`reportPOST` 50 runs + `heartbeatPOST` + `decisionsGET` + `relayGET`): 40 requests -> `ok200: 31, internalP2034: 56, unhandledP2034: 9` (22.5% unhandled `P2034`).
  - `5-way mixed (report+2hb+dec+relay)`: 50 requests -> `ok200: 30, internalP2034: 88, unhandledP2034: 20` (40% unhandled `P2034`).
  - `5-way staggered behind report(50 runs)` (2/4/6/8ms offsets): 50 requests -> `ok200: 30, internalP2034: 90, unhandledP2034: 20` (40% unhandled `P2034`).
  - `5-way heartbeatPOST`: 50 requests -> `ok200: 30, internalP2034: 90, unhandledP2034: 20`.
  - `8-way heartbeatPOST`: 80 requests -> `ok200: 31, internalP2034: 178, unhandledP2034: 49`.
  - `5-way decisionsGET`: 50 requests -> `ok200: 30, internalP2034: 90, unhandledP2034: 20`.

4) Gate & typecheck verification:
- `npx vitest run tests/evaluator/backend-review/falsify-S5-R1-03.probe.test.ts` (without `BACKEND_REVIEW_DB_URL`): `Test Files 1 skipped (1)`, `Tests 2 skipped (2)`.
- `npx tsc --noEmit -p .`: exit code 0.
- `git -c core.filemode=false status --short`: `?? tests/evaluator/backend-review/`.
  - 合并来源 `S3-R1-02` 复核结论：`downgraded`（最终 `P2`）。The defect is real: `POST /api/harness/mode-intents` (`app/api/harness/mode-intents/route.ts:215-240`) runs a `Serializable` `prisma.$transaction` without `retrySerializableTransaction()`, unlike every other `Serializable` transaction in S3 (`heartbeat`, `enroll`, `report`, `harness-relay-identity`). Independent probing confirms unhandled `PrismaClientKnownRequestError` `P2034` escapes `POST` even under 2-way `POST` concurrency (9/10 pairs) and when `POST` overlaps with `GET /api/harness/mode-intents/relay` (2/36) or `POST /api/harness/mode-intents/relay` ACK (5/36), while the relay endpoints recover via `retrySerializableTransaction`.

However, P1 severity ('high-probability wrong results / races') does not hold and is downgraded to P2 ('edge-case bugs, moderate waste, robustness/observability gaps'):
1. Single-tab UI double-clicks claimed in the finding's impact are prevented by `app/harness/[id]/mode-editor.tsx:205,214,241,494` (`disabled={submitDisabled}` while `busy !== null || refreshing`).
2. Only `app/harness/[id]/mode-editor.tsx` calls `POST /api/harness/mode-intents`, so it is a low-frequency manual console action; colliding with the 60s agent relay/report poll requires both an active non-terminal intent and millisecond-level transaction overlap.
3. On `P2034`, PostgreSQL rolls back cleanly with zero data corruption or wrong results; the user receives an HTTP 500 error banner (`requestFailed`) and can retry.

### B-23 [P1] Top-level unguarded new ProxyAgent() in fetch.ts crashes entire tokenizer CLI on scheme-less or whitespace proxy env vars （来源：S6a-R2-03 (S6a R2)）

- **类别**：`reliability`
- **证据位置**：`src/cli/fetch.ts:27-28`、`src/cli/proxy-env.ts:66-76`、`src/cli/index.ts:13-16`
- **触发路径**：Any `tokenizer` CLI invocation -> src/cli/index.ts static import -> agent.ts -> sync.ts -> fetch.ts top-level evaluation
- **问题描述**：src/cli/fetch.ts:27-28 evaluates `const proxyUrl = resolveProxyUrl(); const proxyAgent = proxyUrl ? new ProxyAgent(proxyUrl) : null;` unconditionally at module top level with no try/catch. When HTTPS_PROXY/HTTP_PROXY (or ~/.tokenizer/proxy.json) contains a scheme-less host:port such as `"127.0.0.1:7890"` or whitespace `"   "`, `new ProxyAgent(proxyUrl)` synchronously throws `TypeError [ERR_INVALID_URL]: Invalid URL` during module import. Because src/cli/index.ts:13-14 statically imports enroll.ts and agent.ts -> sync.ts -> fetch.ts, the entire tokenizer CLI crashes before parsing argv.
- **源码/运行态证据**：src/cli/fetch.ts:27-28 constructs ProxyAgent at top level; src/cli/index.ts:13-14 imports enroll and agent unconditionally. Probe S6a-R2-03 shows importing `@/cli/fetch` with `HTTPS_PROXY="127.0.0.1:7890"` or `"   "` rejects with `TypeError [ERR_INVALID_URL]: Invalid URL`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts`
  - 观察结果：reproduces S6a-R2-03 passed: dynamic import of @/cli/fetch rejected with Invalid URL for both HTTPS_PROXY="127.0.0.1:7890" and HTTPS_PROXY="   ".
- **影响量化**：Any user shell or saved proxy.json containing a scheme-less proxy (`127.0.0.1:7890`) or whitespace breaks every tokenizer CLI subcommand (including offline commands like `status`, `collect`, `cursor-hook`, and `install-service`) at startup.
- **修复方案**：
  - **摘要**：Guard ProxyAgent construction against invalid/scheme-less proxy URLs so agentFetch falls back to directAgent instead of crashing CLI module load.
  - **草案（Code / SQL / Index）**：Wrap `new ProxyAgent(proxyUrl)` in a helper `createProxyAgent(proxyUrl)` inside try/catch (returning `null` on invalid URL, or normalizing scheme-less `host:port` to `http://host:port` only when valid `http:`/`https:` URL parses cleanly), so invalid proxy values fall back to `directAgent` instead of crashing CLI startup.
  - **回归测试**：Add unit tests for malformed/scheme-less/whitespace proxy env vars verifying CLI boot and directAgent fallback succeed.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Adversarial falsification failed to disprove S6a-R2-03. The defect is real in product code at HEAD and is not caused by Node version drift, missing prisma generate, or test isolation issues (undici@7.25.0 ProxyAgent synchronously invokes `new URL(opts)` in its constructor). Because src/cli/index.ts statically imports sync/enroll/agent which import src/cli/fetch.ts, and fetch.ts evaluates `new ProxyAgent(proxyUrl)` unguarded at module top level on the unvalidated/untrimmed string returned by resolveProxyUrl(), any scheme-less host:port (e.g. `127.0.0.1:7890`, common in shell/Clash configs) or whitespace in HTTPS_PROXY/HTTP_PROXY or ~/.tokenizer/proxy.json crashes the entire CLI before commander parses argv—breaking offline commands (`--help`, `status`, `cursor-hook`, `uninstall-service`), causing daemon restart loops, and defeating fetch.ts's directAgent self-healing fallback. Severity P1 stands.
  - 复核实测：1. Code inspection at HEAD: src/cli/fetch.ts:27-28 evaluates `const proxyUrl = resolveProxyUrl(); const proxyAgent = proxyUrl ? new ProxyAgent(proxyUrl) : null;` at module top level without try/catch. src/cli/proxy-env.ts:66-76 returns the first truthy string from process.env or ~/.tokenizer/proxy.json without trimming or URL validation. node_modules/undici/lib/dispatcher/proxy-agent.js:110,254-262 calls `new URL(opts)` synchronously inside `new ProxyAgent(opts)`. src/cli/index.ts:6,13,14 statically imports ./sync, ./enroll, and ./agent (sync.ts:8 and enroll.ts:5 import ./fetch; agent.ts:5 imports ./sync).
2. Existing probe run: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts` -> exited 0, 5/5 passed including `reproduces S6a-R2-03: module-level ProxyAgent construction throws ERR_INVALID_URL when HTTPS_PROXY lacks scheme`.
3. Live CLI reproduction with temp HOME:
   - `HOME="$TMPHOME" HTTPS_PROXY="127.0.0.1:7890" HTTP_PROXY="" https_proxy="" http_proxy="" node ./bin/tokenizer status` -> exited with EXIT=1 and `TypeError: Invalid URL` (`code: 'ERR_INVALID_URL', input: '127.0.0.1:7890'`) at `src/cli/fetch.ts:28:31`.
   - `echo '{"HTTPS_PROXY":"   "}' > "$TMPHOME/.tokenizer/proxy.json"; HOME="$TMPHOME" HTTPS_PROXY="" HTTP_PROXY="" https_proxy="" http_proxy="" node ./bin/tokenizer --help` -> exited with EXIT=1 and `TypeError: Invalid URL` (`code: 'ERR_INVALID_URL', input: '   '`) at `src/cli/fetch.ts:28:31`.
4. Independent falsification probe `tests/evaluator/backend-review/falsify-s6a-r2-03.probe.test.ts`:
   - `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6a-r2-03.probe.test.ts` -> exited 0, 3/3 passed (verifies `--help`, `status`, `cursor-hook` with `HTTPS_PROXY="127.0.0.1:7890"`, `HTTPS_PROXY="   "`, and `~/.tokenizer/proxy.json` `{"HTTPS_PROXY":"127.0.0.1:7890"}` all exit 1 with `ERR_INVALID_URL` at `src/cli/fetch.ts:28`).
   - `env -u BACKEND_REVIEW_DB_URL npx vitest run tests/evaluator/backend-review/falsify-s6a-r2-03.probe.test.ts` -> exited 0, 3 skipped.
5. Typecheck & tree cleanliness: `npx tsc --noEmit -p .` exited 0; `git -c core.filemode=false diff -- src/ app/ prisma/ public/ messages/ framework/ package*.json features.json progress.json backlog.json` produced empty output.

### B-24 [P1] POST /api/harness/report preserves decisionSig on re-raised relayed gate when consumedAt is null, allowing stale Ed25519 approval replay （来源：S3-R2-01 (S3 R2)）

- **类别**：`security`
- **证据位置**：`app/api/harness/report/route.ts:714-752`、`app/api/harness/decisions/route.ts:32-57`、`src/server/harness-sign.ts:16-23`、`src/cli/harness.ts:558-595`
- **触发路径**：POST /api/harness/report -> GET /api/harness/decisions -> applyHarnessDecisions
- **问题描述**：POST /api/harness/report only resets decisionAction, decisionSig, relayedAt, consumedAt, and notifiedAt for a re-raised gate when existing?.consumedAt && raisedAt > existing.raisedAt (app/api/harness/report/route.ts:729). If a gate with a reusable/deterministic gateId (e.g. gate-phase-advance) is approved, relayed via GET /api/harness/decisions (setting relayedAt), consumed locally, and re-raised with a strictly newer raised_at within one 60s poll interval before an intermediate report with gate: null runs, existing.consumedAt is still null. The else branch (lines 746-752) updates detail and evidence while leaving decisionAction, decisionSig, relayedAt, and consumedAt: null intact. Because HarnessDecisionPayload (src/server/harness-sign.ts:16-23) signs only { gate_id, action, by, at, note?, scope } without raised_at or detail, GET /api/harness/decisions immediately re-delivers the old Ed25519 signature, which verifyDecision and applyHarnessDecisions accept to auto-approve or auto-reject the newly raised gate without human approval (and notifiedAt is not reset, suppressing email notification).
- **源码/运行态证据**：Probe tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts ('reproduces S3-R2-01'): after approving gateId='gate-phase-advance' (raised_at=t1), relaying via GET /api/harness/decisions, and calling POST /api/harness/report with raised_at=t2 > t1 and detail='Approve batch 2 (new gate)' without an intervening gate:null report, HarnessGate retains decisionAction='approve', decisionSig=oldSig, consumedAt=null, and GET /api/harness/decisions returns the same oldSig passing verifyDecisionSig()=true.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run --no-file-parallelism tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts`
  - 观察结果：2 passed (2): reproduces S3-R2-01 passed, confirming old decisionSig is preserved on re-raised gate and re-delivered with valid Ed25519 verification.
- **影响量化**：Control-plane bypass: a stale Ed25519 human approval from an earlier gate cycle silently auto-approves (or auto-rejects) a newly raised gate sharing the same gateId, and suppresses pending-gate email notification.
- **修复方案**：
  - **摘要**：Reset HarnessGate decision/relay/notification fields when a previously relayed gate is re-raised with a newer raisedAt even if consumedAt is still null.
  - **草案（Code / SQL / Index）**：In app/api/harness/report/route.ts:729, reset gate state whenever existing has already consumed OR relayed a prior decision and the incoming gate is strictly newer: `if (existing && (existing.consumedAt !== null || existing.relayedAt !== null) && raisedAt > existing.raisedAt) { ... }`. Optionally include `raised_at` in HarnessDecisionPayload in a future protocol bump for defense-in-depth.
  - **回归测试**：Flip tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts S3-R2-01 test to assert that re-raising a relayed gate with raisedAt > existing.raisedAt (or raisedAt > existing.decisionAt) clears decisionAction/decisionBy/decisionAt/decisionNote/decisionSig/relayedAt/consumedAt/notifiedAt and is not returned by GET /api/harness/decisions.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。Adversarial falsification failed to disprove S3-R2-01; the defect and its P1 severity are confirmed end-to-end. Re-raising a gate with the same gateId and a newer raised_at is an explicitly supported lifecycle path (app/api/harness/report/route.ts:729), and pending-gate.schema.json only recommends (does not require) unique wake suffixes. Because runHarnessSync runs reportHarnessState before applyHarnessDecisions, every relayed decision leaves the server with relayedAt != null and consumedAt == null for at least one full poll interval (60s in daemon mode, longer under backoff or cron mode). If the local machine consumes the gate and re-raises the same gateId within that window before a gate:null report, the next runHarnessSync sends the new gate to POST /api/harness/report (skipping the consumedAt-only reset at line 729), suppresses email notification in notifyPendingGate, and immediately pulls and commits the stale Ed25519 signature via GET /api/harness/decisions and applyHarnessDecisions—passing both validate-pending-gate.sh schema and guard without human approval of the new gate. Note for the fix: even if relayedAt === null && decisionAction !== null (e.g., local approve-gate.sh consumption colliding with a pending console approval), checking raisedAt > existing.raisedAt when existing.decisionAction !== null || existing.consumedAt !== null || existing.relayedAt !== null is safer than checking relayedAt/consumedAt alone.
  - 复核实测：1. Code inspection at HEAD (7927e8e, product code identical to baseline efa13f5):
   - app/api/harness/report/route.ts:713-763: resets decisionAction/decisionBy/decisionAt/decisionNote/decisionOnce/decisionSig/relayedAt/consumedAt/notifiedAt ONLY when `existing?.consumedAt && raisedAt > existing.raisedAt` (line 729). When `existing.consumedAt` is null (even if `existing.relayedAt` is non-null), the else branch (lines 746-752) only updates `detail` and `evidence`, leaving `decisionAction`, `decisionSig`, `relayedAt`, `consumedAt: null`, `notifiedAt`, and `raisedAt` intact.
   - app/api/harness/decisions/route.ts:32-57: returns all rows with `decisionSig: { not: null }` and `consumedAt: null`.
   - src/server/harness-sign.ts:16-23: `HarnessDecisionPayload` signs `{ gate_id, action, by, at, note?, scope }` without `raised_at` or `detail`.
   - src/cli/harness.ts:558-595 & 637-655: `runHarnessSync` calls `reportHarnessState` before `applyHarnessDecisions`; `applyHarnessDecisions` accepts any decision matching `gate.id === item.gate_id`, `!gate.decision`, and valid Ed25519 signature against `.claude/console/console.pub`, then commits `progress.json`.
   - src/server/harness-gate-notify.ts:61-69: `notifyPendingGate` requires `notifiedAt: null`, `consumedAt: null`, and `decisionAction: null`, so email notification is suppressed.
   - .claude/console/validate-pending-gate.sh:87-89, 106-162 & .claude/console/pending-gate.schema.json:22: schema only recommends `<batch>-<from>-<to>-w<wake_n>` without enforcing uniqueness, and both `schema` and `guard` pass the replayed signature.
2. Re-ran existing probe:
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run --no-file-parallelism tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts` -> exit 0, `Test Files  1 passed (1)`, `Tests  2 passed (2)`.
3. Ran new independent full end-to-end probe `tests/evaluator/backend-review/falsify-s3-r2-01.probe.test.ts` (real `runHarnessSync` + real git repo + mocked `agentFetch` to real `reportPOST`/`gatesPOST`/`decisionsGET` + PostgreSQL + `.claude/console/validate-pending-gate.sh schema/guard` + mocked Resend fetch):
   - `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run --no-file-parallelism tests/evaluator/backend-review/falsify-s3-r2-01.probe.test.ts` -> exit 0, `Test Files  1 passed (1)`, `Tests  1 passed (1)` (confirmed Gate 2 received Gate 1's `oldSig` in `progress.json`, passed `validate-pending-gate.sh schema` and `guard`, and `resendEmailsSent` stayed `1`).
   - `npx vitest run tests/evaluator/backend-review/falsify-s3-r2-01.probe.test.ts` -> exit 0, `Test Files  1 skipped (1)` (default gate clean).
   - `npx tsc --noEmit -p .` -> exit 0.
   - DB cleanup verified: `SELECT count(*) FROM "User" WHERE id LIKE 'review-falsify-s3-r2-01%';` -> `0`.

### B-25 [P1] Unsanitized UsageEvent.model breaks batch detection on NUL byte, pollutes global ModelPrice, and enables LLM prompt injection & lookup storm （来源：S4-R1-04 (S4 R1)）

- **类别**：`security`
- **证据位置**：`src/server/ingest.ts:199`、`src/server/pricing/detect.ts:60-85`、`src/shared/model-pricing.ts:125-136`、`src/server/pricing/lookup.ts:56-87`、`src/server/pricing/llm-fallback.ts:25-39`
- **触发路径**：POST /api/usage/events/batch -> ingestUsageEvents() -> detectAndTrackUnpricedModels() -> maybeTriggerPriceLookup() -> runPriceLookups()
- **问题描述**：Untrusted UsageEvent.model from any authenticated non-admin device passes into global ModelPrice detection and serial LLM lookup without sanitization or bounds: (1) ingest.ts:199 passes raw unstripped event.model (while toRow strips NUL bytes later), so one event with '\u0000' causes Postgres 22021 UTF8 error in detectAndTrackUnpricedModels and drops detection for all valid new models in the batch; (2) normalizeModelKey imposes no max length or character whitelist, allowing any tenant to pollute the global ModelPrice table and inject newlines/prompt instructions verbatim into lookupPriceViaLLM(); (3) runPriceLookups executes an unbounded serial loop of 30s-timeout LLM calls per detected key.
- **源码/运行态证据**：Probe S4-R1-04 passed against PostgreSQL: (1) ingestUsageEvents with ['review-s4-...-nul\u0000model', 'review-s4-...-valid-after-nul'] inserted 2 UsageEvents (after toRow stripped NUL), crashed detect.ts:72 with Postgres code 22021, and returned newModelKeys=[] leaving the valid model untracked; (2) a multi-line prompt-injection model string persisted to global ModelPrice and was interpolated verbatim into the /chat/completions prompt body, landing as pending_review with input=0.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-04): ingestRes.inserted=2, newModelKeys=[], validNewModel absent from ModelPrice; prompt-injection string persisted to ModelPrice and sent raw to LLM endpoint.
- **影响量化**：Any non-admin device token can silently break price detection for an entire batch using a NUL byte, pollute the admin's global pricing queue with arbitrary strings, inject instructions into LLM pricing prompts, and trigger unbounded serial LLM API requests.
- **修复方案**：
  - **摘要**：Sanitize and validate model strings (strip NUL, enforce length and safe charset) before global ModelPrice tracking and LLM prompt construction, and bound batch lookup fan-out.
  - **草案（Code / SQL / Index）**：Strip NUL bytes and enforce length/character bounds in normalizeModelKey or a dedicated isValidTrackableModelKey() guard (e.g. <= 128 chars, /^[a-z0-9][a-z0-9._:/-]{0,127}$/i, no whitespace/control chars) before ModelPrice insertion and LLM prompting; cap detectedKeys per batch/window in maybeTriggerPriceLookup and pass modelKey via structured JSON in the LLM prompt.
  - **回归测试**：Test that NUL-byte models do not abort batch detection for valid models, invalid/oversized/control-char model names are rejected from ModelPrice/LLM lookup, and per-batch lookup size is bounded.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`confirmed`（原报 `P1` -> 最终 `P1`）。All three components of S4-R1-04 are directly reproducible at HEAD via the public device ingest endpoint POST /api/usage/events/batch using a non-admin (`role: "user"`) device token. There is no environment false positive or impossible precondition. While downstream safeguards prevent the LLM prompt injection from directly setting a billable price on existing models or injecting non-http(s) URLs (LLM results land as `pending_review` on the injected `modelKey` itself and `sourceUrl` goes through `safeHttpUrl`), the cross-tenant trust-boundary breach remains P1: any non-admin device can abort batch price detection for valid models with a single NUL byte, pollute the global unbounded `ModelPrice` admin queue with arbitrary/oversized strings, inject raw instructions into LLM pricing prompts, and trigger unbounded serial 30s-timeout LLM API calls when auto-pricing is enabled.
  - 复核实测：Verified at HEAD (7927e8e2cedb4b836b1bdba9ea1c171d168bc985):
1. Code inspection:
   - src/shared/input-sanitization.ts:33-36 (`sanitizeUsageEventForIngest`) only sanitizes `event.source`, leaving `event.model` untouched.
   - src/server/ingest.ts:172,237 (`toRow`) strips NUL bytes on `event.model` only for the `UsageEvent` insert payload, while src/server/ingest.ts:199 calls `detectAndTrackUnpricedModels(safeEvents.map((event) => event.model))` with the unstripped `event.model` values.
   - src/shared/model-pricing.ts:125-136 (`normalizeModelKey`) only applies `.toLowerCase().trim()` and suffix/prefix regexes; it does not strip NUL/control characters or enforce max length or character allowlists.
   - src/server/pricing/detect.ts:60-85 (`detectAndTrackUnpricedModels`) passes `candidateKeys` directly into `prisma.modelPrice.findMany({ where: { modelKey: { in: [...candidateKeys] } } })` (line 72) and inserts all unpriced keys into global `ModelPrice` (line 81) without batch caps.
   - app/api/usage/events/batch/route.ts:10-33 accepts any authenticated non-admin `DeviceToken` (`authenticateDeviceToken` + `body.device.id !== token.deviceId`), does not bound `body.events`, and calls `maybeTriggerPriceLookup(result.newModelKeys)` (line 29).
   - src/server/pricing/trigger.ts:18-27 and src/server/pricing/lookup.ts:56-114 (`runPriceLookups`) iterate serially over every `pending` key with no count cap, interpolating `modelKey` verbatim into `lookupPriceViaLLM()` (`src/server/pricing/llm-fallback.ts:25-39`) with `timeoutMs: 30000`.
2. Re-ran original probe:
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts` -> 6 passed (6), including `reproduces S4-R1-04`.
3. Wrote and ran independent end-to-end HTTP probe `tests/evaluator/backend-review/falsify-s4-r1-04.probe.test.ts` using a `role: "user"` device token against `POST /api/usage/events/batch`:
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s4-r1-04.probe.test.ts` -> 2 passed (2):
   - Test 1 observed Postgres error `22021: invalid byte sequence for encoding "UTF8": 0x00` at `src/server/pricing/detect.ts:72`, returning HTTP 200 with `inserted: 2`, `newModelKeys: []`, `scheduledAfter` empty, and valid model absent from `ModelPrice`.
   - Test 2 observed an injected multi-line model (`...ignore previous instructions...`), a >500-char model, and 12 fan-out models all inserted into global `ModelPrice` and triggering 14 serial LLM `/chat/completions` requests (`maxConcurrentLlm === 1`) with raw prompt interpolation landing as `pending_review` (`input=0`).
4. Confirmed skip gate without `BACKEND_REVIEW_DB_URL`: `npx vitest run tests/evaluator/backend-review/falsify-s4-r1-04.probe.test.ts` -> 2 skipped (2), and verified 0 leftover probe rows via `psql`.

### B-26 [P2] correctStaleDuplicates regresses final billing rows on intra-batch duplicates and non-monotonic uploads （来源：S1-R1-03 (S1 R1)）

- **类别**：`bug`
- **证据位置**：`src/server/ingest.ts:188-191`、`src/server/ingest.ts:280-356`、`src/cli/sync.ts:63-72`
- **触发路径**：POST /api/usage/events/batch -> ingestUsageEvents -> createMany(skipDuplicates) -> correctStaleDuplicates
- **问题描述**：When an agent with agentFeatureVersion >= 2 sends events with duplicate (source, sourceEventId), correctStaleDuplicates has two correctness defects: (1) Intra-batch last-wins inversion: src/cli/sync.ts sorts events newestFirst, so createMany(..., skipDuplicates: true) inserts the FIRST (newest/final) occurrence, then result.count < rows.length triggers correctStaleDuplicates, which inserts all rows into a Map (overwriting with the LAST/oldest/partial occurrence) and updates the newly-inserted final row back to the partial snapshot; (2) Non-monotonic cross-batch overwrite: COMPARABLE_FIELDS uses strict inequality (!==) rather than monotonic progression, so any out-of-order upload or stale re-parse with smaller token counts overwrites completed billing rows. Additionally, findMany runs outside prisma.$transaction(updates), and updates issues N individual UPDATE statements.
- **源码/运行态证据**：Real-Postgres probe S1-R1-03 passed: (1) submitting [finalEvent(outputTokens=500, model='claude-opus-4-8', fallbackFromModel='claude-fable-5'), partialEvent(outputTokens=5, model='claude-fable-5', fallbackFromModel=null)] with same sourceEventId in one batch left DB row with outputTokens=5, model='claude-fable-5', fallbackFromModel=null; (2) submitting partialEvent(outputTokens=12) in a later batch downgraded an existing row from outputTokens=800 to 12.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts`
  - 观察结果：Passed reproduces S1-R1-03: intra-batch final row downgraded from 500->5 outputTokens; cross-batch row downgraded from 800->12 outputTokens
- **影响量化**：Silent billing and model-attribution data loss/regression whenever two snapshots for the same message arrive in one batch (newest-first) or out-of-order across batches from fv>=2 agents.
- **修复方案**：
  - **摘要**：Deduplicate intra-batch events monotonically before createMany and enforce monotonic progression in correctStaleDuplicates.
  - **草案（Code / SQL / Index）**：Deduplicate rows by (source, sourceEventId) before createMany using a monotonic merge comparator (preferring higher totalTokens/outputTokens or non-null fallbackFromModel, matching the newest-first intent), and in correctStaleDuplicates only apply an update when the incoming row is monotonically richer (e.g., incoming.totalTokens >= current.totalTokens && incoming.outputTokens >= current.outputTokens, or inside a transaction with conditional WHERE/SELECT FOR UPDATE).
  - **回归测试**：Flip S1-R1-03 probe into regression test ensuring intra-batch duplicates keep the highest/newest final snapshot and cross-batch partial snapshots never regress higher token totals.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The server-side defects in src/server/ingest.ts are real, but the claimed P1 high-probability CLI trigger is partially falsified: (1) Claim (1) attributes intra-batch duplicate inversion to src/cli/sync.ts sorting newestFirst, yet every standard CLI caller (runOnce in src/cli/agent.ts:57 and collect in src/cli/index.ts:53) runs dedupeBySourceEventId before syncEvents, and parseClaudeUsage groups per message.id — so normal CLI runs do not send intra-batch duplicates (confirmed by falsify-s1-r1-03.probe.test.ts). Intra-batch inversion only triggers on direct API callers bypassing CLI dedup (or rare legacy-Codex-queue canonicalization collisions). (2) Claim (2) (non-monotonic overwrite in COMPARABLE_FIELDS using !==, plus findMany outside prisma.$transaction) is real, but under a normal fv=9 daemon (serialized by acquireAgentLock and syncing flag, advancing append-only cursors) partial snapshots are not uploaded after final snapshots; triggering it requires an edge-case race (e.g., unlocked `tokenizer run` / `collect+sync` overlapping `tokenizer agent` mid-stream, delayed retry after a newer upload, or fv=2..8 concurrent instances). Per the spec rubric, an edge-case race rather than a high-probability trigger is P2 rather than P1.
  - 复核实测：1. Code inspection:
- `src/cli/agent.ts:55-69` (`runOnce`) and `src/cli/index.ts:49-67` (`collect` + `sync`) both invoke `dedupeBySourceEventId([...queued, ...collected.events])` (`src/cli/collect.ts:77-83`) before `writeQueue` and `syncEvents` (`src/cli/sync.ts:92-117`), and `src/parsers/claude.ts:160-212` groups rows per `message.id` into a single `MessageGroup` per file. Thus the standard CLI pipeline does not send intra-batch duplicate `(source, sourceEventId)` events through `newestFirst` (`src/cli/sync.ts:63-72`).
- `src/server/ingest.ts:176-191, 280-356`: `createMany({ data: rows, skipDuplicates: true })` inserts the first row per `(deviceId, source, sourceEventId)`, while `correctStaleDuplicates` builds `bySource` with `forSource.set(row.sourceEventId, row)` (last-wins), compares `COMPARABLE_FIELDS` (`src/server/ingest.ts:263-278`) via strict `!==` (`src/server/ingest.ts:318`) without monotonicity checks, runs `findMany` (`src/server/ingest.ts:293`) outside `prisma.$transaction(updates)` (`src/server/ingest.ts:354`), and issues N individual `update` calls.
- `src/cli/agent.ts:39, 130-169` and `src/cli/service-cron.ts:20-25`: `runAgent` acquires `acquireAgentLock()` and guards with `if (syncing) return;`, whereas `runOnce()` (`tokenizer run`) and `tokenizer collect`/`sync` do not acquire `agentLock`, leaving an edge-case cross-batch race if concurrent CLI invocations or `fv=2..8` agents upload a mid-stream partial snapshot after a final snapshot.
- `tests/server/ingest-upsert.test.ts:175-194`: Note that in Claude mid-request model fallback, the legitimate final row can have lower `inputTokens`/`totalTokens` (`69461`/`70228`) than the partial placeholder (`71133`/`71141`) while `outputTokens` rises (`8 -> 767`) and `fallbackFromModel` becomes non-null.

2. Commands executed & observed output:
- `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts`: passed 11/11 tests (752ms), including `reproduces S1-R1-03`.
- `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s1-r1-03.probe.test.ts`: passed 2/2 tests (1.23s):
  - Test 1 (`refutes CLI intra-batch premise`): `dedupeBySourceEventId([queuedPartial, collectedFinal])` collapsed to 1 event (`outputTokens=500`), `syncEvents` sent 1 event (`received=1, inserted=1, updated=0`), and Postgres retained `outputTokens=500, model='claude-opus-4-8', fallbackFromModel='claude-fable-5'`.
  - Test 2 (`confirms direct API/ingest intra-batch inversion and cross-batch fallback regression`): direct `POST /api/usage/events/batch` with `[final(500), partial(5)]` downgraded the DB row (`500 -> 5`), and cross-batch `ingestUsageEvents` with `fv=9` downgraded a fallback row (`outputTokens: 767 -> 8`, `model: claude-opus-4-8 -> claude-fable-5`, `fallbackFromModel: 'claude-fable-5' -> null`).
- `npx vitest run tests/evaluator/backend-review/falsify-s1-r1-03.probe.test.ts` (without `BACKEND_REVIEW_DB_URL`): skipped cleanly (`1 skipped`, `2 skipped`).
- `npx tsc --noEmit -p .`: exited 0 with no errors.
- `git -c core.filemode=false status`: only untracked `tests/evaluator/backend-review/`; `SELECT count(*) FROM "User" WHERE id LIKE 'review-falsify-s1-r1-03%'` returned `0`.

### B-27 [P2] ensureProject adoption fallback overwrites an existing repository's repoKey and name when a workspacePath is reused （来源：S1-R2-01 (S1 R2)）

- **类别**：`bug`
- **证据位置**：`src/server/ingest.ts:78-92`、`prisma/schema.prisma:98-99`
- **触发路径**：POST /api/usage/events/batch -> ingestUsageEvents -> ensureProject
- **问题描述**：In ensureProject (src/server/ingest.ts:78-92), when repoKey is present and prisma.project.upsert hits a P2002 unique violation on (userId, workspacePath), the catch block assumes the conflicting Project row is repoKey-less and unconditionally updates its repoKey, name, and repoRemote. If the same workspacePath previously belonged to a different git repository (existing.repoKey !== null && existing.repoKey !== repoKey), ensureProject overwrites the existing Project's repoKey and name in place, deleting the old Project's repoKey identity and silently re-attributing all historical UsageEvent rows (and any linked HarnessProject) to the new repository while leaving UsageEvent.repoKey inconsistent with Project.repoKey.
- **源码/运行态证据**：Probe tests/evaluator/backend-review/s1-r2-ingest-edge-cases.probe.test.ts ('reproduces S1-R2-01') ingested an event for old-repo at /tmp/reused-workspace-<runId> and then an event for new-repo at the same workspacePath. After the second ingest, Project lookup by oldRepoKey returned null, the original Project row's repoKey was overwritten to newRepoKey and name to new-repo-<runId>, and the historical old-repo UsageEvent (repoKey=oldRepoKey) remained linked to that hijacked Project (project.repoKey=newRepoKey).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r2-ingest-edge-cases.probe.test.ts`
  - 观察结果：PASS (reproduces S1-R2-01 passed in 908ms run; 2/2 tests passed)
- **影响量化**：100% of historical UsageEvent rows (and linked HarnessProject rows) under the reused workspacePath are silently relabeled under the new repository name and repoKey, with Project.repoKey diverging from UsageEvent.repoKey.
- **修复方案**：
  - **摘要**：Guard the P2002 workspacePath adoption fallback in ensureProject so it only adopts rows where existing.repoKey is null (or matches repoKey), creating a repoKey-only Project row otherwise.
  - **草案（Code / SQL / Index）**：In src/server/ingest.ts:84-91, only adopt when existing.repoKey == null (or existing.repoKey === repoKey); otherwise create the new Project with workspacePath: null (so the new repo is keyed by userId_repoKey without colliding on userId_workspacePath or mutating the old Project):
if (existing.repoKey && existing.repoKey !== repoKey) {
  return prisma.project.upsert({
    where: { userId_repoKey: { userId, repoKey } },
    update: { name: canonicalName, repoRemote: event.gitRemote ?? undefined },
    create: { userId, name: canonicalName, repoKey, repoRemote: event.gitRemote ?? null, workspacePath: null }
  });
}
  - **回归测试**：Flip the S1-R2-01 probe in tests/evaluator/backend-review/s1-r2-ingest-edge-cases.probe.test.ts (plus a unit test in tests/server/ingest-project.test.ts) to assert existing.repoKey !== null is never overwritten and both repositories retain distinct Project rows.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-28 [P2] getProjectSummary("gitOnly") post-filters after `take: 40`, dropping git projects when >40 local projects have higher usage （来源：S2-R1-02 (S2 R1)）

- **类别**：`bug`
- **证据位置**：`src/server/summaries.ts:732-746`、`src/server/summaries.ts:786-787`
- **触发路径**：app/page.tsx:401 (`/?gitOnly=1`) -> getProjectSummary(tenantId, range, "gitOnly")
- **问题描述**：`getProjectSummaryImpl` runs `prisma.usageEvent.groupBy({ by: ["projectId"], where, ..., orderBy: { _sum: { totalTokens: "desc" } }, take: 40 })` across ALL projects (both git and local-only) and only filters `filter === "gitOnly"` in JS afterwards (`out.filter((row) => row.repoKey && row.repoKey.trim() !== "")`). Whenever a user has more than 40 local-only projects whose token counts exceed their git projects, all 40 returned groups are non-git and `getProjectSummary(..., "gitOnly")` returns `[]` despite active git project usage. Additionally, `costRows` groups `(projectId, model)` for all projects without limiting to the selected `projectId`s.
- **源码/运行态证据**：src/server/summaries.ts:732-745, 786-787; probe `reproduces S2-R1-02` creates 41 local-only projects (1,500 tokens each) and 1 git project (150 tokens) and observes `getProjectSummary(USER_ID, "all", "gitOnly")` returns `[]`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `getProjectSummary(USER_ID, "all", "gitOnly")` returned `[]` with 41 local projects and 1 git project present.
- **影响量化**：Users with >40 local folders (e.g. temp/scratch directories) see an empty "Git repositories only" project ranking table on `/` even when they have active git projects.
- **修复方案**：
  - **摘要**：Push `gitOnly` filter into the Prisma `where` clause before `take` and scope `costRows` to the top project IDs.
  - **草案（Code / SQL / Index）**：const effectiveWhere =
  filter === "gitOnly"
    ? { ...where, project: { repoKey: { not: null }, NOT: { repoKey: "" } } }
    : where;
const rows = await prisma.usageEvent.groupBy({ by: ["projectId"], where: effectiveWhere, ..., take: 20 });
const projectIds = rows.map((r) => r.projectId).filter((id): id is string => Boolean(id));
// Then scope `costRows` to `{ ...where, projectId: projectIds.length ? { in: projectIds } : null }` (handling null if present in `rows`).
  - **回归测试**：Flip `reproduces S2-R1-02` to assert the git project is returned even when >40 higher-token local projects exist.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The defect in `src/server/summaries.ts:731-746, 786-787` is real and reproduces as claimed (and is not a test-environment false positive), but its stated P1 severity is inflated relative to the batch rubric (`P1` = high-probability wrong results / hot-path full scan degradation; `P2` = edge-case bugs, moderate waste).

1. **Wrong-result probability (edge-case, not high-probability):** Returning `[]` requires a user to have >=40 non-git projects (or 39 + `projectId: null`) whose individual token totals ALL exceed the user's highest-token git project; even truncating a single item from the top-20 git list requires >20 non-git projects to outrank the 20th git project. On the review's own realistic heavy-user seed (`review-seed-heavy`, 481k events, 56 git / 44 non-git projects), `top40` contains 30-31 git projects and `missing_from_actual = 0` in both `all` and `7d`; all three light users only have 4 non-git projects total.
2. **`costRows` scope (moderate waste, not a P1 full-table scan):** Grouping `(projectId, model)` for all projects of the tenant wastes work (3,001 group rows in 113.7 ms vs top-20/40 projects on `review-seed-heavy`), but it uses `UsageEvent_userId_idx` for normal-sized tenants (`10.3 ms` on `review-seed-light-1`) and runs in parallel with the primary `groupBy(["projectId"])` pass over the same tenant rows (`70.1 ms`). Therefore the finding is real and worth fixing, at severity **P2**.
  - 复核实测：1. Code verified at HEAD (7927e8e):
- `src/server/summaries.ts:728-746, 759-788`: `getProjectSummaryImpl` runs `prisma.usageEvent.groupBy({ by: ["projectId"], where, ..., orderBy: { _sum: { totalTokens: "desc" } }, take: 40 })` without any `repoKey` / git filter, and `costRows` groups `by: ["projectId", "model"]` over the same unscoped `where`. Filtering for `filter === "gitOnly"` happens only in JS at line 786 (`out.filter((row) => row.repoKey && row.repoKey.trim() !== "")`) followed by `.slice(0, 20)`.
- `app/page.tsx:65-68, 80, 401`: `/?gitOnly=1` resolves `gitFilter = "gitOnly"` and calls `getProjectSummary(tenantId, range, gitFilter)`.
- `src/server/ingest.ts:62-111`: Projects without `repoKey` (non-git folders or local git repos without a remote) create distinct `Project` rows with `repoKey: null`.

2. Probe reproduction verified:
Command:
`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
Observed output:
`Test Files  1 passed (1)` / `Tests  10 passed (10)`, including `✓ reproduces S2-R1-02: getProjectSummary(gitOnly) filters after take:40, returning [] when >40 local projects have higher usage`.

3. Seeded DB distribution & EXPLAIN checks (testing P1 vs P2 threshold):
- Project counts for `review-seed-heavy` (`psql`): `git_projects = 56`, `nongit_projects = 44`; for `review-seed-light-1/2/3`: `git_used = 6`, `nongit_used = 4` each.
- Comparing true top-20 git projects (`JOIN "Project" ... WHERE repoKey IS NOT NULL`) vs `take: 40` + post-filter on `review-seed-heavy`:
  - `all`: `total_in_top40 = 40`, `git_in_top40 = 31`, `nongit_in_top40 = 9`, `null_project_in_top40 = 1`; `true_cnt = 20`, `actual_cnt = 20`, `missing_from_actual = 0`.
  - `30d` (`occurredAt >= '2026-11-06T19:00:00'`): `git_in_top40 = 30`, `nongit_in_top40 = 10`.
  - `7d` (`occurredAt >= '2026-11-29T19:00:00'`): `git_in_top40 = 30`, `nongit_in_top40 = 10`; `true_cnt = 20`, `actual_cnt = 20`, `missing_from_actual = 0`.
- `EXPLAIN (ANALYZE, BUFFERS)` on `costRows` (`GROUP BY "projectId", model`):
  - `review-seed-heavy` (481,494 / 503,239 rows, 95.7% of table): `Parallel Seq Scan on "UsageEvent"`, `actual time=109.643..113.516 rows=3001`, `Buffers: shared hit=31699 read=21682` (note `rows` `GROUP BY "projectId"` also runs `Parallel Seq Scan` in `70.077 ms`).
  - `review-seed-light-1` (7,033 / 503,239 rows, 1.4% of table): `Index Scan using "UsageEvent_userId_idx" on "UsageEvent"`, `Execution Time: 10.278 ms`, `rows=132`.

### B-29 [P2] getSummaryImpl omits `projectId: null` events from `unknownProjectTokens` / `unknownProjectBillable` （来源：S2-R1-06 (S2 R1)）

- **类别**：`bug`
- **证据位置**：`src/server/summaries.ts:121`、`src/server/summaries.ts:166-167`
- **触发路径**：app/page.tsx:86, 205-211; app/api/summary/route.ts:11
- **问题描述**：`getSummaryImpl` computes `unknownProject` using `where: { ...where, project: { name: "Unknown Project" } }`, which generates an inner `EXISTS` join against `Project` and excludes all events with `projectId IS NULL`. Everywhere else in the dashboard (`getProjectSummaryImpl:769`, `getDeviceDetail:361`, `getModelDetail:502`, `app/events/page.tsx:90`), `projectId === null` rows are displayed as `"Unknown Project"`. On `review-seed-heavy`, `projectId IS NULL` has 2,410 events (158,500,956 tokens) vs `Project.name = 'Unknown Project'` with 2,310 events (149,688,769 tokens), undercounting the Data Quality card by >51%.
- **源码/运行态证据**：src/server/summaries.ts:121, 166-167; probe `reproduces S2-R1-06` shows `summary.unknownProjectTokens === 600` when 1,200 additional tokens have `projectId: null`, and `review-seed-heavy` has >100M `projectId: null` tokens excluded from `unknownProjectTokens`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `summary.totalTokens === 1800` while `summary.unknownProjectTokens === 600` (missing the 1200-token `projectId: null` event).
- **影响量化**：Data Quality card (`unknownProjectBillable`) and `/api/summary` underreport unattributed-project token usage by >50% when events have `projectId = null`.
- **修复方案**：
  - **摘要**：Include `projectId: null` in the `unknownProject` aggregate `OR` condition in `getSummaryImpl`.
  - **草案（Code / SQL / Index）**：prisma.usageEvent.aggregate({
  where: {
    ...where,
    OR: [{ projectId: null }, { project: { name: "Unknown Project" } }]
  },
  _sum: { totalTokens: true, inputTokens: true, outputTokens: true, cachedInputTokens: true }
})
  - **回归测试**：Flip `reproduces S2-R1-06` to assert both `projectId: null` and `Project.name === "Unknown Project"` events are included in `unknownProjectTokens` and `unknownProjectBillable`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The bug is real and cannot be refuted: `getSummaryImpl` (`src/server/summaries.ts:121, 166-167`) filters `unknownProject` with `project: { name: "Unknown Project" }`, which forces `j1.id IS NOT NULL` and excludes `UsageEvent` rows with `projectId IS NULL`, while `getProjectSummaryImpl`, `getDeviceDetail`, `getModelDetail`, and `app/events/page.tsx` all classify `projectId: null` as "Unknown Project" / "Unknown". However, P1 ("high-probability wrong results") is overstated and should be downgraded to P2 ("edge-case bugs"): (1) The cited ">51% undercount" on `review-seed-heavy` comes from `seed.ts:666` (`rand() < 0.005 ? null : project.id`), not normal production ingestion; (2) in production `ingestUsageEvents` (`src/server/ingest.ts:54, 99-111, 156-172`), normal unattributed events without `repoKey`/`workspacePath`/`projectName` are linked to a `Project` row named `"Unknown Project"` and ARE counted by `getSummaryImpl`; (3) `projectId` only becomes `null` in edge cases—when `ensureProject` throws (`ingest.ts:160-164`, e.g., concurrent P2002 race or pre-sanitization NUL byte), when `POST /api/harness/report` materializes dispatch usage before a `Project` row exists (`app/api/harness/report/route.ts:492-495, 875`), or on manual `Project` deletion (`prisma/schema.prisma:215` `onDelete: SetNull`, with no product delete API); and (4) impact is confined to the secondary Data Quality card metric (`unknownProjectBillable` / `unknownProjectTokens`) with zero effect on billing/cost, total/billable token KPIs, or rankings.
  - 复核实测：Code inspection & SQL/EXPLAIN verification:
1. `src/server/summaries.ts:121, 166-167` queries `where: { ...where, project: { name: "Unknown Project" } }`, which Prisma compiles to `LEFT JOIN "Project" AS "j1" ... WHERE ... ("j1"."name" = $2 AND ("j1"."id" IS NOT NULL))` (observed via `DATABASE_URL=... npx tsx -e ...` query event logging), excluding `projectId IS NULL` rows, unlike `getDeviceDetail` (`src/server/summaries.ts:361`), `getModelDetail` (`src/server/summaries.ts:502`), `getProjectSummaryImpl` (`src/server/summaries.ts:769`), and `app/events/page.tsx:90`.
2. Re-ran original probe: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts` -> 10/10 passed (`reproduces S2-R1-06` passed in 450ms).
3. Verified `review-seed-heavy` counts in `backend-review-pg`: `null_events = 2410` (158,500,956 total / 19,409,849 billable tokens), `named_events = 2310` (149,688,769 total / 19,051,023 billable tokens) out of 481,494 total events (4,173,615,155 billable tokens); `tests/evaluator/backend-review/seed.ts:666` synthetically sets `projectId: rand() < 0.005 ? null : project.id`.
4. Ran independent falsification probe `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s2-r1-06.probe.test.ts` -> 2/2 passed (and default `npx vitest run tests/evaluator/backend-review/falsify-s2-r1-06.probe.test.ts` -> 2 skipped):
   - Test 1 proved `ingestUsageEvents` (`src/server/ingest.ts:49-56, 99-111, 156-172`) on an unattributed event links a `Project` row with `name = "Unknown Project"` (`projectId` non-null), which `getSummary` counts (`unknownProjectTokens = 500`, `unknownProjectBillable = 500`).
   - Test 2 proved an injected `projectId = null` event (1000 tokens) is labeled `"Unknown Project"` in `getProjectSummary`, `getDeviceDetail`, and `getModelDetail`, while `getSummary` still returns `unknownProjectTokens = 500` out of `totalTokens = 1500`.
5. `npx tsc --noEmit -p .` exited 0; `git -c core.filemode=false status --short` shows only `?? tests/evaluator/backend-review/`; test user cleaned up (0 rows remaining).
6. EXPLAIN (ANALYZE, BUFFERS) on `review-seed-heavy` note: naive `OR: [{ projectId: null }, { project: { name: "Unknown Project" } }]` shifts the query from a 12.26 ms Bitmap Index Scan (2,322 buffers) to a 153.68 ms Parallel Seq Scan (53,508 buffers).

### B-30 [P2] buildPhaseIntervals reverses same-millisecond transitions loaded in desc order （来源：S2-R1-08 (S2 R1)）

- **类别**：`bug`
- **证据位置**：`src/server/harness-cost.ts:88`、`app/projects/[id]/page.tsx:46`、`src/server/harness-detail.ts:85`
- **触发路径**：app/projects/[id]/page.tsx:89, app/harness/[id]/page.tsx:50 -> getBatchCost -> buildPhaseIntervals
- **问题描述**：`app/projects/[id]/page.tsx:46` and `src/server/harness-detail.ts:85` both fetch `HarnessTransition` rows ordered `[{ observedAt: "desc" }, { id: "desc" }]`. `buildPhaseIntervals` (`src/server/harness-cost.ts:88`) only sorts by `a.observedAt.getTime() - b.observedAt.getTime()`. When two transitions occur in the same millisecond, stable `Array.prototype.sort` preserves their descending order (`[newer, older]`). If the newer transition has `batchBoundary: true` (starting a new batch) and the older transition was `done` for the previous batch, `buildPhaseIntervals` processes `batchBoundary: true` first (resetting intervals) and then processes `done` second, misattributing the project's batch cost to the closed `BL-OLD/done` state instead of `BL-NEW/planning`.
- **源码/运行态证据**：src/server/harness-cost.ts:88, app/projects/[id]/page.tsx:46, src/server/harness-detail.ts:85; probe `reproduces S2-R1-08` feeds `[newBatch(batchBoundary=true, toStatus="planning"), oldBatch(toStatus="done")]` with equal `observedAt` and observes `intervals.at(-1)` is `{ batch: "BL-OLD", phase: "done", openEnded: false }`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `intervals.at(-1)` returned `{ batch: "BL-OLD", phase: "done", openEnded: false }` instead of `BL-NEW/planning`.
- **影响量化**：Rapid same-millisecond state transitions (e.g., batch switch or quick phase step) invert phase intervals and attribute batch costs to the wrong phase or closed old batch.
- **修复方案**：
  - **摘要**：Include transition `id` (or fetch ascending / reverse before sorting) so `buildPhaseIntervals` deterministically tie-breaks equal `observedAt` timestamps in ascending `id` order.
  - **草案（Code / SQL / Index）**：// Include `id` in TransitionLike (selected in both app/projects/[id]/page.tsx and src/server/harness-detail.ts),
// or fetch transitions ascending when feeding buildPhaseIntervals, and tiebreak equal timestamps by `id` ascending:
const ordered = [...transitions].sort((a, b) => {
  const diff = a.observedAt.getTime() - b.observedAt.getTime();
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
});
  - **回归测试**：Flip `reproduces S2-R1-08` to assert same-millisecond transitions retain chronological order (`BL-NEW`, `planning`, `openEnded: true`).
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The defect is real and end-to-end reproducible: `src/server/harness-detail.ts:85` and `app/projects/[id]/page.tsx:46` load `HarnessTransition` in `[{ observedAt: "desc" }, { id: "desc" }]` order, while `buildPhaseIntervals` (`src/server/harness-cost.ts:88`) sorts only by `observedAt` ascending and preserves descending `id` order for same-millisecond rows (and `TransitionLike` omits `id`). Concurrent `POST /api/harness/report` requests landing in the same 1ms `new Date()` at `app/api/harness/report/route.ts:491` (outside `retrySerializableTransaction`) can indeed write two transitions with equal `observedAt`. However, severity P1 ("high-probability wrong results / races") does not hold: the daemon polls single-flight every 60s (`HARNESS_BASE_MS = 60_000`), sequential `POST /api/harness/report` calls exceed 1ms each, the seeded DB has 0 same-ms collisions across 4,062 transitions, and hitting the bug in production requires two separate callers reading different `progress.json` snapshots to execute `new Date()` on the server within the same 1-millisecond window (or an NTP backward clock step). Under the rubric, this is a P2 edge-case bug.
  - 复核实测：Verified real bug on read & write paths, but downgraded P1 -> P2 as a low-probability edge case:
1. Original probe reproduced: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts` -> 10 passed (`reproduces S2-R1-08` passed).
2. Independent end-to-end & write-path probe (`tests/evaluator/backend-review/falsify-S2-R1-08.probe.test.ts`):
   - Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-S2-R1-08.probe.test.ts` -> 2 passed.
   - Test 1 confirms `ownedHarnessProjectDetailQuery` (`src/server/harness-detail.ts:85`) and `app/projects/[id]/page.tsx:46` both return `[{ observedAt: "desc" }, { id: "desc" }]`, and `getBatchCost` -> `buildPhaseIntervals` (`src/server/harness-cost.ts:88`) misattributes active `BL-NEW/planning` usage (`110,000` tokens) to closed `BL-OLD/done` (`totalComputeTokens: 0`) when both transitions share `observedAt` (`newer.id > older.id`).
   - Test 2 confirms sequential `POST /api/harness/report` calls each exceed 1ms (`seq1Ms > 1`, `seq2Ms > 1`), while concurrent calls hitting the same 1ms `new Date()` (`app/api/harness/report/route.ts:491`, captured outside `retrySerializableTransaction`) trigger a Postgres P2034 retry and commit two rows with identical `observedAt`, which `getBatchCost` then reverses.
3. Production probability check:
   - `src/cli/agent.ts:228` + `src/cli/harness-backoff.ts:6` poll single-flight every 60,000ms (`HARNESS_BASE_MS = 60_000`), and `src/cli/harness.ts:349` awaits reports sequentially.
   - Seeded DB check: `SELECT count(*) AS total, count(*) - count(distinct ("harnessProjectId", "observedAt")) AS same_ms_dups FROM "HarnessTransition";` -> `total = 4062, same_ms_dups = 0`.
4. Gate & typecheck: `npx vitest run tests/evaluator/backend-review/falsify-S2-R1-08.probe.test.ts` -> 2 skipped; `npx tsc --noEmit -p .` -> exit 0.

### B-31 [P2] getBreakdown null-vs-"unknown" key collision, half-open toMs bucket boundary off-by-one, and /api/quota/latest 307 redirect （来源：S2-R1-10 (S2 R1)）

- **类别**：`bug`
- **证据位置**：`src/server/summaries.ts:595`、`src/server/summaries.ts:1068`、`src/server/summaries.ts:1083`、`src/server/time-buckets.ts:121`、`app/api/quota/latest/route.ts:8`
- **触发路径**：app/page.tsx:531, app/models/[model]/page.tsx:69, app/api/quota/latest/route.ts:8
- **问题描述**：Two edge-case bugs in breakdown/bucketing: (1) `getBreakdownImpl` (`src/server/summaries.ts:1068, 1083`) maps `row[field] ?? "unknown"`, so if a tenant has both `model: null` and literal `model: "unknown"` events, both merge into `costByKey.get("unknown")` while emitting two rows with `name: "unknown"` (causing double-counted cost and a React duplicate `key` in `app/page.tsx:551`); (2) `bucketKeys(fromMs, toMs, ...)` (`src/server/time-buckets.ts:121`) loops `cursor.getTime() <= endFake.getTime()` while `getDailyForModel` (`src/server/summaries.ts:595`) queries `occurredAt < to`, emitting an always-empty trailing bucket when `toMs` aligns with a bucket boundary (e.g. `00:00:00Z`). Also `app/api/quota/latest/route.ts:8` calls `requireSession()` (307 redirect to `/login`) rather than `auth()` + `401` JSON.
- **源码/运行态证据**：src/server/summaries.ts:595, 602, 1068, 1083; src/server/time-buckets.ts:121; app/api/quota/latest/route.ts:8; probe `reproduces S2-R1-10` verifies two `"unknown"` rows in `getBreakdown("model")` and trailing `"2026-12-08"` bucket in `getDailyForModel` for `[2026-12-01T00:00Z, 2026-12-08T00:00Z)`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `getBreakdown(USER_UNK_ID, "model")` returned 2 rows with `name === "unknown"`, and `getDailyForModel(..., Dec 1, Dec 8)` included `"2026-12-08"`.
- **影响量化**：Edge-case duplicate rows / cost inflation when literal `"unknown"` model appears alongside `null`, trailing zero-drop on aligned model-detail ranges, and HTML redirect instead of 401 on `/api/quota/latest`.
- **修复方案**：
  - **摘要**：Use distinct sentinel `__null__` for null model/source keys in `getBreakdownImpl`, align `bucketKeys` to half-open `[fromMs, toMs)` via `toMs - 1`, and return 401 JSON in `/api/quota/latest`.
  - **草案（Code / SQL / Index）**：// 1. In getBreakdownImpl: key costByKey by `row[field] ?? "__null__"` (and keep `model: string | null` or merge safely).
// 2. In bucketKeys (or getDailyForModel): use `toMs > fromMs ? toMs - 1 : toMs` when computing `endFake` for half-open `[from, to)` ranges.
// 3. In app/api/quota/latest/route.ts: use `auth()` and return 401 JSON when unauthenticated.
  - **回归测试**：Flip `reproduces S2-R1-10` to assert distinct keys (`__null__` internally, distinct label or merged row) and exclusive `toMs` bucket exclusion.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-32 [P2] isValidIanaTimezone accepts ICU legacy aliases rejected by PostgreSQL and ISO offsets with inverted POSIX signs, causing 500 crashes or 16-hour bucket shifts across all daily charts （合并来源：S2-R2-01 (S2 R2), S5-R2-01 (S5 R2)）

- **类别**：`bug`
- **证据位置**：`src/server/timezone.ts:7-15`、`src/server/timezone.ts:17-19`、`src/server/timezone.ts:38-44`、`src/server/summaries.ts:588`、`src/server/summaries.ts:635`、`src/server/summaries.ts:684`、`src/server/summaries.ts:919`、`src/server/summaries.ts:970`、`src/server/summaries.ts:1020`、`app/api/me/timezone/route.ts:14-17`、`app/api/usage/events/batch/route.ts:20`、`app/api/devices/heartbeat/route.ts:190`、`src/server/summaries.ts:887-896`
- **触发路径**：app/_components/timezone-reporter.tsx:11-13 -> PATCH /api/me/timezone (or src/cli/sync.ts:77,173 -> POST /api/usage/events/batch | POST /api/devices/heartbeat) -> updateUserTimezoneIfValid -> GET / | /devices | /devices/[id] | /models/[model] -> src/server/summaries.ts AT TIME ZONE ${timezone}
- **问题描述**：isValidIanaTimezone() validates timezone strings only via V8/ICU Intl.DateTimeFormat, which accepts 18 legacy IANA zone names from Intl.supportedValuesOf('timeZone') (including Asia/Calcutta, Asia/Saigon, Europe/Kiev, America/Buenos_Aires, Asia/Katmandu, Asia/Rangoon) that are absent from PostgreSQL 16 pg_timezone_names (Alpine/Debian tzdata without tzdata-legacy). Critically, Chromium/Node Intl.DateTimeFormat().resolvedOptions().timeZone canonicalizes Asia/Kolkata -> Asia/Calcutta, Asia/Ho_Chi_Minh -> Asia/Saigon, Europe/Kyiv -> Europe/Kiev, etc. Both the browser timezone reporter and the CLI agent automatically send resolvedOptions().timeZone, which gets persisted to User.timezone and passed verbatim to PostgreSQL AT TIME ZONE in all six daily aggregation SQL queries, causing PostgreSQL SQLSTATE 22023 (time zone not recognized) and permanently returning HTTP 500 on /, /devices, /devices/[id], and /models/[model]. Additionally, Intl.DateTimeFormat accepts ISO offset strings (+08:00, -05:00) that PostgreSQL AT TIME ZONE parses with inverted POSIX sign (UTC-8 instead of UTC+8), shifting SQL day buckets by 16 hours relative to localDateRange().
- **合并来源补充描述（`S5-R2-01`）**：isValidIanaTimezone() validates timezones solely via `new Intl.DateTimeFormat("en-US", { timeZone: tz })`. In Node/ICU this accepts: (1) numeric offset strings like `+08:00` and `-05:00`, where JS `Intl.DateTimeFormat` treats `+08:00` as UTC+8 while PostgreSQL `AT TIME ZONE '+08:00'` uses POSIX inverted-sign semantics (UTC-8), shifting all SQL daily buckets 16 hours (1 day) off from `localDateRange()`; and (2) 20 legacy IANA link names (such as `Asia/Calcutta`, `Asia/Saigon`, `Europe/Kiev`, `America/Buenos_Aires`, `US/Eastern`) that Node/browser `Intl.DateTimeFormat().resolvedOptions().timeZone` actively emits in affected locales, which crash every daily chart `$queryRaw` with PostgreSQL SQLSTATE 22023 (`time zone "..." not recognized`) on Debian/cloud PostgreSQL builds lacking `tzdata-legacy` (such as `postgres:16`, though `postgres:16-alpine` includes backward links). Once persisted to `User.timezone`, affected dashboard pages (`/`, `/devices`, `/devices/[id]`, `/models/[model]`) fail with 500 or misbucket days.
- **源码/运行态证据**：Node v25: new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata' }).resolvedOptions().timeZone === 'Asia/Calcutta'. Comparing Intl.supportedValuesOf('timeZone') (418 zones) against PostgreSQL pg_timezone_names in backend-review-pg found 18 zones rejected by Postgres AT TIME ZONE with ERROR: time zone "..." not recognized (22023). Probe S2-R2-01 persisted Asia/Calcutta via updateUserTimezoneIfValid() and confirmed getDailySummary, getDailyCost, getDailyBySource, getDailyByDevice, getDailyForDevice, and getDailyForModel all reject with SQLSTATE 22023 once >= 1 UsageEvent exists, while +08:00 passes validation yet buckets 2026-12-06T20:00:00Z into 2026-12-06 in SQL vs 2026-12-07 in localDateRange().
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts`
  - 观察结果：PASS (reproduced): getDailySummary/getDailyCost/getDailyBySource/getDailyByDevice/getDailyForDevice/getDailyForModel threw 'Code: 22023. Message: ERROR: time zone "Asia/Calcutta" not recognized'; +08:00 produced localDateRange=['2026-12-07'] vs Postgres date='2026-12-06'.
  - 合并来源实测（`S5-R2-01`, `kind=probe`）：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r2-data-ops.probe.test.ts` -> 3 passed (1 file); `reproduces S5-R2-01` verified `+08:00` 16h JS-vs-SQL day mismatch and `Asia/Calcutta` SQLSTATE 22023 crash on `getDailySummary` and `getDailyForDevice`.
- **影响量化**：100% permanent HTTP 500 crash on /, /devices, /devices/[id], and /models/[model] for any user in India, Vietnam, Ukraine, Argentina, Nepal, Myanmar, or other affected legacy zones as soon as browser or CLI agent syncs their timezone; silent 16h bucket shift for ISO offset strings.
- **修复方案**：
  - **摘要**：Canonicalize ICU legacy IANA aliases to modern Postgres-supported names, reject bare offset strings, and normalize on read in resolveTimezone()
  - **草案（Code / SQL / Index）**：1. In src/server/timezone.ts, add a canonicalization map for the 18 ICU legacy links (Asia/Calcutta -> Asia/Kolkata, Asia/Saigon -> Asia/Ho_Chi_Minh, Europe/Kiev -> Europe/Kyiv, America/Buenos_Aires -> America/Argentina/Buenos_Aires, Asia/Katmandu -> Asia/Kathmandu, Asia/Rangoon -> Asia/Yangon, etc.) and reject bare offset strings (/^[+-]\d{2}:\d{2}$/) in isValidIanaTimezone()/normalizeTimezone(). 2. Normalize User.timezone in resolveTimezone() as a read-time safety net for already-persisted rows (or query pg_timezone_names / fallback to Asia/Shanghai on 22023).
  - **回归测试**：tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts (flip S2-R2-01 assertions so legacy zones canonicalize to Postgres-supported IANA names and offset strings like '+08:00' are rejected or normalized before persistence/query)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The P1 headline claim ("100% permanent HTTP 500 crash on /, /devices, /devices/[id], and /models/[model] for any user in India, Vietnam, Ukraine, Argentina, Nepal, Myanmar... absent from PostgreSQL 16 pg_timezone_names (Alpine/Debian tzdata without tzdata-legacy)") is false for the production and standard local Docker environment: docker-compose.yml:3 uses `postgres:16-alpine`, where all 418 `Intl.supportedValuesOf('timeZone')` zones (including all 18 legacy links such as Asia/Calcutta, Asia/Saigon, Europe/Kiev, America/Buenos_Aires, Asia/Katmandu, Asia/Rangoon) are present in `pg_timezone_names` and work in `AT TIME ZONE`. The 22023 failure only occurred on the audit scratch container `backend-review-pg` because it runs Debian 13 `postgres:16` (`16.16-1.pgdg13+1`) without `tzdata-legacy`. However, the secondary defect is real on `postgres:16-alpine` as well: `isValidIanaTimezone()` (`src/server/timezone.ts:7-15`) accepts bare ISO offset strings (`+08:00`, `-05:00`) via `PATCH /api/me/timezone`, `POST /api/usage/events/batch`, and `POST /api/devices/heartbeat` (and `TZ=GMT+8` in Node resolves to `+08:00`), which PostgreSQL `AT TIME ZONE` interprets with inverted POSIX sign (UTC-8) vs JS `Intl.DateTimeFormat` (`localDateRange`, `wallClockToUtc`, `utcToWallClock`, `bucketKeys`, `formatDateTime`) using ISO sign (UTC+8), shifting buckets by 16h; additionally, legacy ICU aliases remain a portability hazard on Debian 13+ Postgres without `tzdata-legacy`. Because normal browser/CLI IANA zones do not crash production `postgres:16-alpine` and offset strings are an edge case, severity downgrades from P1 to P2.
  - 复核实测：1. Production DB image check: docker-compose.yml:3 specifies `image: postgres:16-alpine` (deployed via .github/workflows/deploy-vps.yml:232 `docker compose up -d postgres`).
2. Ephemeral `postgres:16-alpine` test (`DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker run --rm -i postgres:16-alpine ...`):
   - `PostgreSQL 16.16 on aarch64-unknown-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit` (`--with-system-tzdata=/usr/share/zoneinfo`).
   - All 418 zones from `Intl.supportedValuesOf('timeZone')` plus all `.resolvedOptions().timeZone` canonicalizations exist in `pg_timezone_names` (599 rows; `ALL_PRESENT_IN_PG_TIMEZONE_NAMES`, 0 missing).
   - `SELECT ('2026-12-06T20:00:00Z'::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Calcutta';` succeeded and returned `2026-12-07 01:30:00`.
   - However, `SELECT ('2026-12-06T20:00:00Z'::timestamp AT TIME ZONE 'UTC') AT TIME ZONE '+08:00';` returned `2026-12-06 12:00:00` (POSIX UTC-8), while Node `Intl.DateTimeFormat('en-CA', { timeZone: '+08:00', ... }).format(new Date('2026-12-06T20:00:00Z'))` returned `2026-12-07, 04:00` (ISO UTC+8).
3. Scratch DB check (`docker exec backend-review-pg psql ...`): `PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1)` (Debian 13 image `postgres:16`, not `postgres:16-alpine`) lacks the 18 legacy zone links (`Africa/Asmera`, `America/Buenos_Aires`, `Asia/Calcutta`, `Asia/Saigon`, `Europe/Kiev`, `Asia/Katmandu`, `Asia/Rangoon`, etc.).
4. Node `TZ` env check: `TZ=+08:00` resolved to `Asia/Jakarta`, whereas `TZ=GMT+8` resolved to `+08:00`.
5. Independent falsification probe (`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s2-r2-01.probe.test.ts`): 2 passed (377ms), confirming `docker-compose.yml` uses `postgres:16-alpine` vs Debian scratch DB, and confirming `isValidIanaTimezone('+08:00') === true` + `getDailySummary(..., '+08:00')` puts the `2026-12-06T20:00:00.000Z` event in `2026-12-06` (`totalTokens: 150`) while `localDateRange('+08:00', 1, eventTime)` returns `['2026-12-07']` (`totalTokens: 0`). Default `npx vitest run tests/evaluator/backend-review/falsify-s2-r2-01.probe.test.ts` skipped 2/2 cleanly and DB cleanup left 0 probe rows.

### B-33 [P2] Daily chart queries drop up to 1 hour of the first displayed day across DST Fall Back when viewed in local 23:00-23:59 （来源：S2-R2-04 (S2 R2)）

- **类别**：`bug`
- **证据位置**：`src/server/summaries.ts:631-632`、`src/server/summaries.ts:650`、`src/server/summaries.ts:680-681`、`src/server/summaries.ts:718`、`src/server/summaries.ts:914-915`、`src/server/summaries.ts:935`、`src/server/summaries.ts:965-966`、`src/server/summaries.ts:995`、`src/server/summaries.ts:1015-1016`、`src/server/summaries.ts:1036`
- **触发路径**：GET / | GET /devices | GET /devices/[id] -> getDailySummary / getDailyCost / getDailyBySource / getDailyByDevice / getDailyForDevice
- **问题描述**：getDailySummaryImpl, getDailyCostImpl, getDailyBySourceImpl, getDailyByDeviceImpl, and getDailyForDevice compute `since = new Date(Date.now() - days * DAY_MS)` (exact 24h multiples) while zero-filling against `localDateRange(timezone, days)` which spans `[today_local - (days - 1) 00:00, now]`. Across a 25-hour DST Fall Back transition in America/Los_Angeles or Europe/Berlin, when `now` is between 23:00 and 23:59 local time within `days` days after Fall Back, `(today_local - (days - 1)) 00:00` is up to `days * 24h + 59m59s` before `now`, so `WHERE "occurredAt" >= ${since}` silently excludes up to the first 1 hour of events on the first displayed calendar day. (Conversely, on non-DST days `since` queries up to 24h prior to the first displayed day, aggregating an extra day row in SQL that JS discards.)
- **源码/运行态证据**：Probe S2-R2-04 inserted a UsageEvent at 2026-10-30 00:15:00 PDT (2026-10-30T07:15:00Z) for an America/Los_Angeles user and froze `now` at 2026-11-05 23:30:00 PST (2026-11-06T07:30:00Z, 4 days after 2026-11-01 DST Fall Back). localDateRange('America/Los_Angeles', 7) started on '2026-10-30', yet getDailySummary, getDailyCost, and getDailyForDevice all returned 0 tokens / $0 for '2026-10-30' because `since` was 2026-10-30T07:30:00Z (00:30 PDT).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts`
  - 观察结果：PASS (reproduced): getDailySummary[0].totalTokens === 0, getDailyCost[0].cost === 0, getDailyForDevice[0].totalTokens === 0 for '2026-10-30' despite event at 2026-10-30 00:15 PDT.
- **影响量化**：Up to 1 hour of usage and cost on the first chart day is silently omitted during local 23:00-23:59 for up to 7/30/180 days after DST Fall Back, and an unused preceding-day SQL bucket is computed and discarded on normal days.
- **修复方案**：
  - **摘要**：Anchor daily chart SQL lower bound `since` to local midnight of `dates[0]` via wallClockToUtc instead of `Date.now() - days * DAY_MS`
  - **草案（Code / SQL / Index）**：Compute `const dates = localDateRange(timezone, days, now); const since = wallClockToUtc(`${dates[0]}T00:00:00`, timezone);` using a single `now = new Date()`, aligning the SQL lower bound directly to local midnight of the first rendered bucket.
  - **回归测试**：tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts (assert 2026-10-30 00:15 PDT event is included in getDailySummary/getDailyCost/getDailyForDevice when now is 2026-11-05 23:30 PST)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-34 [P2] ModelDetailPage double-decodes params.model (500 on '%') and wallClockToUtc throws RangeError on boundary dates （来源：S2-R2-05 (S2 R2)）

- **类别**：`bug`
- **证据位置**：`app/models/[model]/page.tsx:42-43`、`app/_components/model-link.tsx:19`、`src/server/time-buckets.ts:70-80`
- **触发路径**：GET /models/foo%25bar or GET /models/claude-opus-4-8?from=%2B275760-09-13T00:00&to=%2B275760-09-13T12:00
- **问题描述**：ModelDetailPage calls `decodeURIComponent(rawModel)` even though Next.js App Router already decodes dynamic route `params`. Any model name containing '%' (encoded by ModelLink via encodeURIComponent as '%25') is decoded by Next.js to '%' and then throws `URIError: URI malformed` (HTTP 500) on the second decodeURIComponent() call; literal '%XX' substrings are also double-decoded. Separately, wallClockToUtc() checks `Number.isNaN(guess.getTime())` but does not check `Number.isNaN(first.getTime())` before calling `tzOffsetMs(tz, first)`, so boundary inputs like `+275760-09-13T00:00` in a negative-offset timezone overflow JS Date max (8.64e15 ms) and throw `RangeError: Invalid time value` instead of returning `Invalid Date` for page.tsx:59's fallback.
- **源码/运行态证据**：Probe S2-R2-05 confirmed `decodeURIComponent(decodeURIComponent(encodeURIComponent('foo%bar')))` throws URIError, and `wallClockToUtc('+275760-09-13T00:00', 'America/Los_Angeles')` throws RangeError: Invalid time value.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts`
  - 观察结果：PASS (reproduced): decodeURIComponent(decodeURIComponent(encodeURIComponent('foo%bar'))) threw URIError; wallClockToUtc('+275760-09-13T00:00', 'America/Los_Angeles') threw RangeError.
- **影响量化**：HTTP 500 crash on /models/[model] for any model string containing '%' or malformed percent sequences, and HTTP 500 on out-of-range `from`/`to` query parameters near JS Date bounds.
- **修复方案**：
  - **摘要**：Remove double decodeURIComponent in ModelDetailPage and guard NaN on intermediate Date in wallClockToUtc
  - **草案（Code / SQL / Index）**：1. In app/models/[model]/page.tsx:43, use `rawModel` directly (or wrap `decodeURIComponent` in try/catch if supporting pre-encoded legacy links, only decoding when safe). 2. In src/server/time-buckets.ts:78-79, check `if (Number.isNaN(first.getTime())) return new Date(NaN);` before calling `tzOffsetMs(tz, first)`.
  - **回归测试**：tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts (assert safe route param handling and wallClockToUtc returning NaN without throwing on boundary timestamps)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-35 [P2] Dispatch UsageEvent materialization misses projectId backfill (dropping batch cost) and can overflow INT4 totalTokens （来源：S3-R1-03 (S3 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/harness/report/route.ts:492-495`、`app/api/harness/report/route.ts:861-897`、`src/server/harness-cost.ts:190-192`、`src/server/harness-mode-intent-api.ts:1080-1135`
- **触发路径**：POST /api/harness/report -> dispatch usage materialization -> getBatchCost
- **问题描述**：Two defects in dispatch usage materialization: (1) tx.usageEvent.upsert uses update: {} so when a dispatch run is materialized before any regular UsageEvent creates the Project row, UsageEvent.projectId stays null permanently; once regular ingest creates Project and the next report links HarnessProject.projectId, getBatchCost switches its predicate to usage."projectId" = link.projectId and drops the materialized dispatch tokens/cost. (2) parseDispatchUsage allows input_tokens and output_tokens up to 2,000,000,000 each, but report computes totalTokens: run.usageInputTokens + run.usageOutputTokens (up to 4,000,000,000), overflowing PostgreSQL INT4 on UsageEvent.totalTokens and failing the entire report transaction.
- **源码/运行态证据**：Probe S3-R1-03a observed UsageEvent.projectId remain null after Project creation and HarnessProject linking, causing getBatchCost.totalComputeTokens to return 0 instead of 110,000. Probe S3-R1-03b observed Prisma fail with 'Unable to fit integer value 2500000000 into an INT4 (32-bit signed integer)' for valid input_tokens=1.5e9 + output_tokens=1e9.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-report-amplification.probe.test.ts`
  - 观察结果：PASSED (4/4): S3-R1-03a got totalComputeTokens=0 with projectId=null; S3-R1-03b threw INT4 ConversionError on 2500000000
- **影响量化**：Silent undercounting of codex dispatch tokens/cost in batch cost attribution when dispatch precedes regular ingest; persistent 500 report failure on large token sums.
- **修复方案**：
  - **摘要**：Backfill UsageEvent.projectId on link and bound totalTokens to INT4_MAX.
  - **草案（Code / SQL / Index）**：When linked?.id is non-null, backfill projectId on existing dispatch UsageEvent rows (where: { deviceId, source, sourceEventId, projectId: null }, data: { projectId: linked.id }) or allow getBatchCost to match OR repoKey; in parseDispatchUsage, enforce input_tokens + output_tokens <= 2_147_483_647 (or clamp totalTokens in report/route.ts).
  - **回归测试**：Verify materialized UsageEvent backfills projectId when linked becomes non-null, and sum > INT4_MAX is rejected with 400 or clamped safely.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-36 [P2] POST /api/devices/heartbeat overwrites Device metadata on rejected stale daemons and crashes on unvalidated fields （来源：S3-R1-04 (S3 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/devices/heartbeat/route.ts:58-62`、`app/api/devices/heartbeat/route.ts:145-170`
- **触发路径**：POST /api/devices/heartbeat
- **问题描述**：POST /api/devices/heartbeat calls request.json() without a byte limit, lacks type/range/NUL validation on hostname, platform, metadata, agentVersion, lastError, lastSyncStatus, and queueDepth (crashing Prisma on INT4 overflow or NUL bytes instead of returning 400), and unconditionally overwrites Device.name, hostname, platform, and metadata even when isReporterAccepted returns accepted: false for a stale pre-upgrade daemon.
- **源码/运行态证据**：Probe S3-R1-04 sent a stale daemon heartbeat (1.0.0 / fv 3) to a current device (fv 9) and got { accepted: false } while Device.name, hostname, platform, and metadata were overwritten in Postgres; sending queueDepth: 1e20 / NUL hostname threw an unhandled Prisma error instead of 400.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-control-plane-races.probe.test.ts`
  - 观察结果：PASSED (5/5): S3-R1-04 verified stale overwrite of name/hostname/platform/metadata and unhandled Prisma crash on queueDepth=1e20 / NUL hostname
- **影响量化**：A lingering pre-upgrade daemon can overwrite Device display name/platform/metadata; malformed diagnostic values trigger unhandled 500s.
- **修复方案**：
  - **摘要**：Gate Device metadata/identity overwrites on accepted reporter status and validate/bound all heartbeat fields.
  - **草案（Code / SQL / Index）**：Use readBoundedJson for heartbeat; validate string types/lengths/NULs and safeInt(queueDepth, 0, 2_147_483_647) + lastSyncStatus enum; move name/hostname/platform/metadata updates inside if (accepted) or gate them on accepted || !hasStoredIdentity.
  - **回归测试**：Assert accepted: false heartbeats only touch lastSeenAt (not name/hostname/platform/metadata) and invalid queueDepth/NUL/oversized bodies return 400/413.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-37 [P2] POST /api/harness/gates throws TypeError 500 on non-string id/note and lacks note/body size limits （来源：S3-R1-05 (S3 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/harness/gates/route.ts:63-91`
- **触发路径**：POST /api/harness/gates
- **问题描述**：POST /api/harness/gates parses request.json() without a body size bound, calls .trim() directly on body?.id and body?.note without typeof string guards (throwing unhandled TypeError 500 on non-string values), and enforces no length limit on decisionNote (signing and persisting arbitrary multi-100KB strings).
- **源码/运行态证据**：Probe S3-R1-05 observed TypeError on { id: 12345, action: 'approve' } and observed a 200,000-char note signed and persisted into HarnessGate.decisionNote.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-control-plane-races.probe.test.ts`
  - 观察结果：PASSED (5/5): S3-R1-05 caught TypeError on non-string id and persisted 200,000-char decisionNote
- **影响量化**：Unhandled 500 TypeError on malformed client requests and unbounded Ed25519 signing/DB storage for decisionNote.
- **修复方案**：
  - **摘要**：Add bounded JSON parsing, typeof string guards, and note length limit to POST /api/harness/gates.
  - **草案（Code / SQL / Index）**：Use readBoundedJson(request, HARNESS_API_MAX_BYTES), require typeof body?.id === 'string' (max 128) and optional string note (max 2000, NUL-free).
  - **回归测试**：Assert non-string id/note return 400 and oversized body/note return 413/400.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-38 [P2] Mode-intent relay expires staged rows before pre-expiry applied ACKs, omits expiry check on staged ACKs, and diverges from report on applied transitions （来源：S3-R2-03 (S3 R2)）

- **类别**：`bug`
- **证据位置**：`app/api/harness/mode-intents/relay/route.ts:32-40`、`app/api/harness/mode-intents/relay/route.ts:131-162`、`src/server/harness-mode-intent-api.ts:31`、`src/server/harness-mode-intent-api.ts:686-690`
- **触发路径**：GET /api/harness/mode-intents/relay -> POST /api/harness/mode-intents/relay / POST /api/harness/report
- **问题描述**：Three state-machine inconsistencies in mode-intent relay: (1) GET /api/harness/mode-intents/relay (app/api/harness/mode-intents/relay/route.ts:32-40) expires all HARNESS_MODE_INTENT_ACTIVE_STATUSES (['issued', 'relayed', 'staged'], src/server/harness-mode-intent-api.ts:31) when intentExpiresAt <= now. If a staged intent was applied locally before expiry while offline or during a transient report failure, running GET /relay after intentExpiresAt overwrites status to 'expired', permanently blocking both POST /api/harness/report (line 788) and POST /relay ('applied' ACK) with 409 invalid_transition. (2) POST /api/harness/mode-intents/relay (lines 131-162) never checks intentExpiresAt on 'staged' ACKs, allowing expired intents to transition issued/relayed -> staged (unlike report/route.ts:772). (3) relayAckSourceStatuses('applied') (src/server/harness-mode-intent-api.ts:688) permits only ['staged'], rejecting issued/relayed -> applied with 409 even though report/route.ts:788 allows ['issued', 'relayed', 'staged'] -> applied.
- **源码/运行态证据**：Probe tests/evaluator/backend-review/s3-r2-mode-intent-relay.probe.test.ts ('reproduces S3-R2-03' and 'reproduces S3-R2-03b'): GET /relay overwrites 'staged' to 'expired', after which reportPOST (with pre-expiry appliedAt) leaves status='expired' and relayPOST('applied') returns HTTP 409 { code: 'invalid_transition' }; relayPOST('staged') on an expired intent returns HTTP 200; relayPOST('applied') from 'relayed' returns HTTP 409 { code: 'invalid_transition' }.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run --no-file-parallelism tests/evaluator/backend-review/s3-r2-mode-intent-relay.probe.test.ts`
  - 观察结果：3 passed (3): S3-R2-03 and S3-R2-03b probes passed, reproducing all three state-machine inconsistencies.
- **影响量化**：Mode-intent records applied before expiry can be permanently misclassified as 'expired' and generate recurring 409 invalid_transition errors on agent sync ticks; expired intents can be ACKed as 'staged'; valid 'applied' ACKs from 'relayed' fail with 409.
- **修复方案**：
  - **摘要**：Align mode-intent relay transition guards with report ingestion and enforce intentExpiresAt on staged ACKs without losing pre-expiry applied records.
  - **草案（Code / SQL / Index）**：In POST /api/harness/mode-intents/relay: reject 'staged' ACKs when `intent.intentExpiresAt <= ack.stagedAt` (using `intentExpiresAt: { gt: ack.stagedAt }` in updateMany); allow `relayAckSourceStatuses('applied')` to return `['issued', 'relayed', 'staged']` (matching report/route.ts:788); and allow 'expired' -> 'applied' in both report/route.ts:788 and POST /relay when `appliedAt < intentExpiresAt` (with `stagedAt` present or `intentExpiresAt: { gt: appliedAt }`).
  - **回归测试**：Flip tests/evaluator/backend-review/s3-r2-mode-intent-relay.probe.test.ts S3-R2-03 and S3-R2-03b tests to verify pre-expiry applied ACKs/reports succeed even after expiry sweep, expired staged ACKs are rejected, and applied ACKs from issued/relayed succeed.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-39 [P2] POST /api/harness/mode-intents reads HarnessProject outside its Serializable transaction (TOCTOU) and fails on whitespace user.name （来源：S3-R2-04 (S3 R2)）

- **类别**：`bug`
- **证据位置**：`app/api/harness/mode-intents/route.ts:114-125`、`app/api/harness/mode-intents/route.ts:175-178`、`app/api/harness/mode-intents/route.ts:215-240`、`app/api/harness/gates/route.ts:88`
- **触发路径**：POST /api/harness/mode-intents (concurrent with POST /api/harness/report)
- **问题描述**：POST /api/harness/mode-intents reads HarnessProject and Device (headSha, modes, reportedAt, agentFeatureVersion) at lines 114-125 outside the Serializable transaction at lines 215-240. Because the transaction only writes to HarnessModeIntent without reading HarnessProject or Device, PostgreSQL Serializable isolation detects no conflict when a concurrent POST /api/harness/report updates headSha or mode capabilities between line 114 and line 215, causing the intent to be committed against stale state. Additionally, line 175 computes `(session.user.email || session.user.name || session.user.id).trim()`, so a user with null email and whitespace-only name evaluates to '' and is rejected with 409 invalid_identity instead of falling back to session.user.id (while app/api/harness/gates/route.ts:88 writes untrimmed whitespace to decisionBy).
- **源码/运行态证据**：Probe tests/evaluator/backend-review/s3-r2-mode-intent-relay.probe.test.ts ('reproduces S3-R2-04'): when concurrent reportPOST commits HEAD_B after modeIntentsPOST read HEAD_A and before prisma.$transaction executes, modeIntentsPOST still commits HTTP 201 with payload.expected_head_sha === HEAD_A while HarnessProject.headSha is HEAD_B; with email=null and name='   ', modeIntentsPOST returns HTTP 409 { code: 'invalid_identity' }.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run --no-file-parallelism tests/evaluator/backend-review/s3-r2-mode-intent-relay.probe.test.ts`
  - 观察结果：3 passed (3): reproduces S3-R2-04 passed, confirming stale HEAD_A commit after concurrent HEAD_B report and 409 invalid_identity on whitespace name.
- **影响量化**：Issued mode intents can be committed against stale headSha or mode capabilities already superseded on the server (leading to immediate terminal head_mismatch on the agent), and valid sessions with whitespace-only name receive 409 on mode-intent issuance.
- **修复方案**：
  - **摘要**：Verify HarnessProject snapshot freshness/headSha inside the Serializable transaction and trim user identity candidates before fallback.
  - **草案（Code / SQL / Index）**：Move the HarnessProject read and validation inside `retrySerializableTransaction(() => prisma.$transaction(..., { isolationLevel: Serializable }))` (or re-verify `headSha === project.headSha` inside `tx` before creating the intent, using `retrySerializableTransaction` per S3-R1-02), and trim each fallback candidate individually: `session.user.email?.trim() || session.user.name?.trim() || session.user.id`.
  - **回归测试**：Flip tests/evaluator/backend-review/s3-r2-mode-intent-relay.probe.test.ts S3-R2-04 test to verify stale headSha is detected/re-read inside the Serializable transaction and whitespace user.name falls back to session.user.id.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-40 [P2] POST /api/harness/report rejects documented autonomy.last_halt.at field and empty nullable strings with HTTP 400 （来源：S3-R3-02 (S3 R3)）

- **类别**：`bug`
- **证据位置**：`app/api/harness/report/route.ts:110-114`、`app/api/harness/report/route.ts:292-299`、`src/server/harness-mode-intent-api.ts:194-203`、`src/cli/harness.ts:264`
- **触发路径**：Agent buildReport -> POST /api/harness/report when progress.json contains `autonomy.last_halt.at` or empty string on nullable fields
- **问题描述**：`parseLastHalt` in `app/api/harness/report/route.ts:292-299` parses `state.lastHalt` with `exactRecord(value, "state.lastHalt", ["condition", "detail"])`, rejecting any additional key with HTTP 400 `unknown_field`. However, `framework/templates/claude/autonomous/progress.autonomy-fields.md:28` defines `autonomy.last_halt` as `{condition, at, detail}`, and the agent's `buildReport` (`src/cli/harness.ts:264`) forwards `progress.autonomy?.last_halt ?? null` verbatim. Additionally, `stringValue(..., nullable = true)` (`app/api/harness/report/route.ts:110-114`) calls `safePersistedSummary` (`src/server/harness-mode-intent-api.ts:194-203`), which throws `400 invalid_string` on `""` or whitespace-only strings even for nullable fields (`state.signoff`, `state.dashboardUrl`, `state.lastHalt.detail`, `gate.batch`).
- **源码/运行态证据**：`app/api/harness/report/route.ts:294` rejects `{ condition: "budget_breach:tokens", at: "2026-12-06T10:00:00.000Z", detail: "token budget reached" }` with HTTP 400 `{"code":"unknown_field"}`, and `app/api/harness/report/route.ts:110-114` + `src/server/harness-mode-intent-api.ts:200-203` rejects `state.signoff: ""` with HTTP 400 `{"code":"invalid_string"}`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r3-dispatch-collision-and-report-bounds.probe.test.ts`
  - 观察结果：Passed (3/3 tests, 476ms): `reproduces S3-R3-02` observed HTTP 400 `unknown_field` for `state.lastHalt.at` and HTTP 400 `invalid_string` for `state.signoff: ""`.
- **影响量化**：Any project whose `progress.json` records `autonomy.last_halt` with the documented `at` timestamp (or an empty string in a nullable optional field like `docs.signoff: ""`) fails `POST /api/harness/report` with HTTP 400 on every sync tick, freezing its console mirror and flagging sync health as failed/degraded.
- **修复方案**：
  - **摘要**：Accept optional `at` timestamp on `state.lastHalt` and treat empty/whitespace strings as `null` for nullable report summary fields.
  - **草案（Code / SQL / Index）**：Allow optional `at` (validated via `parseUtcDate` when non-null) in `parseLastHalt`, project `{ condition, detail }` in `buildReport` (`src/cli/harness.ts:264`), and normalize blank strings (`value.trim() === ""`) to `null` inside `stringValue` when `nullable === true`.
  - **回归测试**：tests/evaluator/backend-review/s3-r3-dispatch-collision-and-report-bounds.probe.test.ts
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-41 [P2] readBoundedJson 5,000-node limit rejects valid 256KB POST /api/harness/report payloads within schema array caps （来源：S3-R3-03 (S3 R3)）

- **类别**：`bug`
- **证据位置**：`src/server/harness-mode-intent-api.ts:74-112`、`app/api/harness/report/route.ts:486`
- **触发路径**：POST /api/harness/report -> readBoundedJson(request, HARNESS_REPORT_MAX_BYTES) -> assertJsonBounds
- **问题描述**：`readBoundedJson` (`src/server/harness-mode-intent-api.ts:95-112`) calls `assertJsonBounds` (`lines 74-93`) with a fixed global limit of `state.nodes > 5_000` regardless of whether the caller is a 64KB mode-intent route (`HARNESS_API_MAX_BYTES`) or the 256KB `POST /api/harness/report` route (`HARNESS_REPORT_MAX_BYTES`). The report schema's own per-array bounds permit up to 500 `state.features` (~2,500 nodes), 50 `dispatchRuns` with `usage` (~1,450 nodes), 150 `toolCatalog` entries (~1,800 nodes), 50 `integrations` (~1,000 nodes), and 50 `agents` (~500 nodes), totaling >7,000 JSON nodes while remaining well under 256KB. Consequently, valid reports within every route-level limit are rejected with HTTP 400 `payload_too_complex`.
- **源码/运行态证据**：In the probe, a valid `POST /api/harness/report` payload with 500 features, 50 dispatchRuns (with usage), and 150 toolCatalog entries measured `< HARNESS_REPORT_MAX_BYTES` (256KB) and satisfied every route schema bound, yet `POST /api/harness/report` returned HTTP 400 `{"code":"payload_too_complex"}` from `assertJsonBounds` at `src/server/harness-mode-intent-api.ts:76`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r3-dispatch-collision-and-report-bounds.probe.test.ts`
  - 观察结果：Passed (3/3 tests, 476ms): `reproduces S3-R3-03` confirmed payload size < 256KB and HTTP 400 `payload_too_complex`.
- **影响量化**：Large projects approaching the documented report array bounds (e.g., 500 features + 50 dispatch runs + tool catalog) are rejected with HTTP 400 `payload_too_complex` even when the JSON body is under 256KB.
- **修复方案**：
  - **摘要**：Make the `assertJsonBounds` node budget configurable per endpoint so 256KB harness reports up to schema array caps are accepted.
  - **草案（Code / SQL / Index）**：Pass `maxNodes` as a parameter to `readBoundedJson(request, maxBytes, maxNodes)` (defaulting to `5_000` for 64KB control APIs and raising to e.g. `20_000` for `HARNESS_REPORT_MAX_BYTES` in `app/api/harness/report/route.ts:486`).
  - **回归测试**：tests/evaluator/backend-review/s3-r3-dispatch-collision-and-report-bounds.probe.test.ts
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-42 [P2] Empty/whitespace price strings coerce to $0 in perMillion and LLM fallback, triggering auto_applied $0 billing （来源：S4-R1-03 (S4 R1)）

- **类别**：`bug`
- **证据位置**：`src/server/pricing/sources.ts:17-21,39-46,70-77`、`src/server/pricing/llm-fallback.ts:53-61`
- **触发路径**：runPriceLookups() via POST /api/usage/events/batch, POST /api/admin/pricing/scan, or POST /api/admin/pricing/review (relookup)
- **问题描述**：perMillion() in src/server/pricing/sources.ts and numeric parsing in src/server/pricing/llm-fallback.ts use Number(value) without rejecting empty/whitespace strings or booleans. In JS, Number('') === 0 and Number('   ') === 0, so omitted fields serialized as '' in OpenRouter/LiteLLM JSON (e.g. input_cache_read: '', input_cache_write: '') convert to $0 instead of null. Because cacheRead/cacheWrite become non-null 0, deriveCacheTiers reports derived=false and classifyStructuredCandidates emits status='auto_applied' with $0 billing rates without human review.
- **源码/运行态证据**：Probe S4-R1-03 passed: parseOpenRouterPrice with pricing { prompt: '0.000005', completion: '0.000025', input_cache_read: '', input_cache_write: '   ' } returned cacheRead=0, cacheWrite=0, and classifyStructuredCandidates returned status='auto_applied' with cacheRead=0, cacheWrite=0. lookupPriceViaLLM with { found: true, input: '', output: false, cacheRead: ' ', cacheWrite: true } returned { input: 0, output: 0, cacheRead: 0, cacheWrite: 1 }.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-03): classifyStructuredCandidates returned status='auto_applied' with cacheRead=0/cacheWrite=0; lookupPriceViaLLM returned input=0, output=0, cacheRead=0, cacheWrite=1.
- **影响量化**：Upstream feeds using '' for unquoted pricing or cache tiers silently auto-apply $0 billing rates into live cost calculations without human review; LLM responses with '' or booleans similarly produce bogus $0/$1 candidates.
- **修复方案**：
  - **摘要**：Reject empty/whitespace strings and non-numeric types in perMillion() and lookupPriceViaLLM() instead of coercing them to $0/$1.
  - **草案（Code / SQL / Index）**：In src/server/pricing/sources.ts:17-21:
function perMillion(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return n * 1_000_000;
}
Apply the same strict number/non-empty-string check in src/server/pricing/llm-fallback.ts:53-61.
  - **回归测试**：Add unit tests in tests/server/pricing-sources.test.ts and llm-fallback tests asserting '', '   ', booleans, and arrays parse as null (rejecting the candidate or falling back to deriveCacheTiers).
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The underlying numeric-coercion bug is real, so it is not refuted, but P1 (high-probability wrong results) is overstated and downgrades to P2 (edge-case / input-validation robustness bug): (1) Contrary to the description, `perMillion()` in `src/server/pricing/sources.ts:18` already rejects booleans, null, and arrays (`Number.NaN` -> `null`); only empty/whitespace strings (`""`, `"   "`) coerce to `0`. (2) Standard OpenRouter (`/api/v1/models`) and LiteLLM (`model_prices_and_context_window.json`) schemas omit unsupported cache fields or emit `null`/floats rather than `""`, and `PRICING_AUTO_ENABLED` defaults to `0` (`docker-compose.yml:54`, `.github/workflows/deploy-vps.yml:208`). Even if OpenRouter emitted `""`, any LiteLLM match with valid or `null` cache tiers takes `primary = litellm` and routes to `pending_review` via conflict or `derived: true`; `auto_applied` `$0` requires `primary` itself to carry `""`/`"   "` with all four tiers non-null. (3) `lookupPriceViaLLM()` (`src/server/pricing/llm-fallback.ts:53-61`) does coerce `""`, `" "`, booleans, `[]`, and `null` (for `input`/`output`), but `runPriceLookups()` (`src/server/pricing/lookup.ts:88-100`) always saves LLM output as `status: "pending_review"`, which is excluded from `BILLABLE_STATUSES` (`src/shared/model-price.ts:28-31`) and `loadEffectivePrices()` (`src/server/model-prices.ts:19`), so it cannot auto-apply $0 billing without human review.
  - 复核实测：1. Code inspection at HEAD (7927e8e, identical to baseline efa13f5):
- src/server/pricing/sources.ts:17-21: `perMillion(value)` checks `typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN`, so booleans/null/arrays already return `null`, whereas empty/whitespace strings (`""`, `"   "`) coerce to `0` (`Number("") === 0`). When `parseOpenRouterPrice` (lines 70-77) or `parseLiteLLMPrice` (lines 39-46) returns `0` for `cacheRead`/`cacheWrite`, `deriveCacheTiers` (lines 86-94) returns `derived: false` and `classifyStructuredCandidates` (lines 145-155) returns `status: "auto_applied"`.
- src/server/pricing/llm-fallback.ts:53-61: `Number(parsed.input)`, `Number(parsed.output)`, and `readNumOrNull` coerce `""`, `" "`, `false`, `[]`, and (for input/output) `null` to `0`, and `true` to `1`. However, `src/server/pricing/lookup.ts:88-100` always writes LLM candidates with `status: MODEL_PRICE_STATUS.pendingReview`, and `src/server/model-prices.ts:18-19` (`BILLABLE_STATUSES` in `src/shared/model-price.ts:28-31`) excludes `pending_review` from billing.
- `docker-compose.yml:54` and `.github/workflows/deploy-vps.yml:208`: `PRICING_AUTO_ENABLED` defaults to `0`.

2. Existing probe run:
Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts`
Observed output: `Test Files 1 passed (1), Tests 6 passed (6)` (including `reproduces S4-R1-03`).

3. Independent falsification probe run (`tests/evaluator/backend-review/falsify-s4-r1-03.probe.test.ts`):
Command: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s4-r1-03.probe.test.ts`
Observed output: `Test Files 1 passed (1), Tests 3 passed (3)`:
- `verifies perMillion rejects booleans/null/arrays while accepting empty/whitespace strings` passed: `parseOpenRouterPrice` returned `cacheRead: null, cacheWrite: null` for `false`/`true`, `cacheRead: 0, cacheWrite: 0` for `""`/`"   "`, and `classifyStructuredCandidates` returned `status: "auto_applied"` with `{ input: 5, output: 25, cacheRead: 0, cacheWrite: 0 }`.
- `verifies llm-fallback coerces '', booleans, null, [] to 0/1, but lands as pending_review (non-billable)` passed: `lookupPriceViaLLM` returned `{ input: 0, output: 0, cacheRead: 0, cacheWrite: 1 }`, `runPriceLookups` persisted `status: "pending_review"`, and `loadEffectivePrices()` returned `undefined` for that `modelKey`.
- `verifies runPriceLookups end-to-end auto-applies $0 into loadEffectivePrices when OpenRouter returns empty strings` passed: `ModelPrice` persisted `status: "auto_applied"` with `cacheRead=0, cacheWrite=0` and `loadEffectivePrices()` returned `{ input: 5, output: 25, cacheRead: 0, cacheWrite: 0 }`.

4. Gating check without env var:
Command: `npx vitest run tests/evaluator/backend-review/falsify-s4-r1-03.probe.test.ts`
Observed output: `Test Files 1 skipped (1), Tests 3 skipped (3)`.

### B-43 [P2] Missing upper-bound validation against Decimal(14, 8) causes numeric field overflow on ModelPrice writes （来源：S4-R1-06 (S4 R1)）

- **类别**：`bug`
- **证据位置**：`prisma/schema.prisma:283-286`、`src/server/pricing/review.ts:14-33`、`src/server/pricing/sources.ts:17-21`、`src/server/pricing/llm-fallback.ts:53-61`、`app/api/admin/pricing/review/route.ts:43-50`
- **触发路径**：POST /api/admin/pricing/review (action='edit') and runPriceLookups()
- **问题描述**：ModelPrice.{input,cacheRead,cacheWrite,output} are @db.Decimal(14, 8), which rejects values >= 1,000,000. Neither normalizePrice(), perMillion(), nor lookupPriceViaLLM() enforces an upper bound (< 1,000,000). Submitting >= 1,000,000 via admin review edit causes an unhandled Postgres 22003 numeric field overflow (HTTP 500), and upstream feeds quoting per-1M values (multiplied by 1e6 in perMillion) fail lookup with 22003.
- **源码/运行态证据**：Probe S4-R1-06 passed against PostgreSQL: POST /api/admin/pricing/review with action='edit', price={ input: 1_000_000, output: 10 } threw unhandled Prisma error PostgresError { code: '22003', message: 'numeric field overflow' }.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-06): reviewPost rejected with PostgresError code 22003 'numeric field overflow'.
- **影响量化**：Admin price edits >= 1,000,000 return unhandled HTTP 500; malformed external feed prices >= 1/token fail DB writes with numeric overflow.
- **修复方案**：
  - **摘要**：Enforce upper bound < 1,000,000 matching @db.Decimal(14, 8) in normalizePrice, perMillion, and lookupPriceViaLLM.
  - **草案（Code / SQL / Index）**：Enforce n < 1_000_000 (e.g. MAX_PRICE_PER_MILLION = 999_999.99999999 or 100_000) in normalizePrice() (src/server/pricing/review.ts:14-16), perMillion() (src/server/pricing/sources.ts:17-21), and lookupPriceViaLLM() (src/server/pricing/llm-fallback.ts:55-60).
  - **回归测试**：Unit and route tests asserting values >= 1,000,000 are rejected with 400 in review/route.ts and ignored in sources.ts / llm-fallback.ts.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-44 [P2] PATCH /api/me/timezone calls page-level requireSession() redirect instead of returning 401 JSON （来源：S4-R1-09 (S4 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/me/timezone/route.ts:12`、`src/server/auth-session.ts:26-32`、`app/admin-shell.tsx:53`
- **触发路径**：PATCH /api/me/timezone (unauthenticated)
- **问题描述**：PATCH /api/me/timezone calls page-level requireSession(), which executes redirect('/login') when unauthenticated. In a Route Handler, this returns HTTP 307 Temporary Redirect to /login (HTML) rather than 401 Unauthorized JSON; browser fetch() with default redirect:'follow' replays PATCH /login resulting in 405 Method Not Allowed.
- **源码/运行态证据**：Probe S4-R1-09 passed: calling PATCH /api/me/timezone with null session threw NEXT_REDIRECT:/login via next/navigation redirect('/login') instead of returning a 401 Response.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-auth-admin.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-09): PATCH /api/me/timezone rejected with NEXT_REDIRECT:/login and called redirect('/login').
- **影响量化**：Unauthenticated API calls to PATCH /api/me/timezone receive a 307 HTML redirect (and 405 when fetch follows redirect with PATCH) instead of standard 401 JSON.
- **修复方案**：
  - **摘要**：Use auth() and return 401 JSON in PATCH /api/me/timezone instead of calling page-level requireSession() redirect.
  - **草案（Code / SQL / Index）**：In app/api/me/timezone/route.ts:12, replace `const session = await requireSession();` with `const session = await auth(); if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });`.
  - **回归测试**：Add unit test asserting PATCH /api/me/timezone returns status 401 JSON when auth() returns null.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-45 [P2] Prototype-key model names ('constructor' / '__proto__') bypass pricing detection, drop DB overrides, and poison tenant cost totals to NaN （合并来源：S4-R2-01 (S4 R2), S2-R2-03 (S2 R2)）

- **类别**：`bug`
- **证据位置**：`src/server/pricing/detect.ts:34`、`src/server/pricing/detect.ts:68`、`src/server/model-prices.ts:23-43`、`src/shared/model-pricing.ts:162`、`src/shared/model-pricing.ts:182`、`src/shared/model-pricing.ts:204`、`src/shared/model-pricing.ts:224-228`、`src/server/summaries.ts:74`、`src/server/summaries.ts:92-93`、`src/server/summaries.ts:198-199`、`src/server/summaries.ts:304-327`、`src/server/summaries.ts:708-711`、`src/server/summaries.ts:756-757`、`src/server/summaries.ts:834-846`、`src/server/summaries.ts:992-993`、`src/server/summaries.ts:1075-1076`
- **触发路径**：POST /api/usage/events/batch (ingestUsageEvents -> detectAndTrackUnpricedModels) followed by any cost read path (getSummary / getDeviceSummary / getProjectSummary / getDailyCost / getBreakdown -> getEffectivePrices -> sumCostAcrossModels -> estimateCost)
- **问题描述**：`planModelPriceDetection` (`src/server/pricing/detect.ts:34`) and `detectAndTrackUnpricedModels` (`src/server/pricing/detect.ts:68`) check `MODEL_PRICES[key]` without `Object.hasOwn(MODEL_PRICES, key)`, while `estimateCost`, `getModelPrice`, and `decomposeCost` (`src/shared/model-pricing.ts:162,182,204`) read `prices[key]` without `Object.hasOwn(prices, key)`. Additionally, `loadEffectivePrices` (`src/server/model-prices.ts:23-43`) populates a plain `{}` object via `overlay[row.modelKey] = ...` and merges `{ ...MODEL_PRICES, ...overlay }`. Because `normalizeModelKey` lowercases model strings, a UsageEvent with `model: "constructor"` or `model: "__proto__"` resolves `MODEL_PRICES[key]` to `Object` / `Object.prototype` (truthy), so detection skips creating a `ModelPrice` row, `loadEffectivePrices` silently drops any `"__proto__"` row from `overlay` (mutating the prototype instead of defining an own property), and `estimateCost` multiplies token counts by `undefined` (`price.input`), returning `NaN` instead of `null`. `sumCostAcrossModels` then adds `NaN` into `cost`, poisoning the entire tenant's aggregated cost metrics to `NaN` (`null` in JSON responses).
- **合并来源补充描述（`S2-R2-03`）**：estimateCost(), getModelPrice(), and decomposeCost() index the plain object `prices` via `prices[key]` without an own-property check (Object.hasOwn(prices, key)). Because normalizeModelKey() lowercases input, `model = "constructor"` resolves `prices["constructor"]` to `Object` (truthy) and `model = "__proto__"` resolves to `Object.prototype` (truthy). Accessing `price.input` / `price.output` yields `undefined`, so arithmetic returns `NaN` rather than `null`. Every cost aggregator in summaries.ts and sumCostAcrossModels() guards with `if (c == null)` (false for `NaN`), letting `cost += NaN` poison the entire tenant/device/project/day cost total to `NaN` (serialized to `null` by JSON/unstable_cache).
- **源码/运行态证据**：`src/server/pricing/detect.ts:34,68` uses `MODEL_PRICES[key]`; `src/server/model-prices.ts:23,30,43` constructs `const overlay: Record<string, ModelPriceRow> = {}` and writes `overlay[row.modelKey] = ...`; `src/shared/model-pricing.ts:162,182,204` reads `prices[key]`. Probe verified `detectAndTrackUnpricedModels(["constructor", "__proto__"]) === []`, `estimateCost("constructor", ...)` and `sumCostAcrossModels([validEvent, constructorEvent]).cost` return `NaN`, and `Object.hasOwn(await loadEffectivePrices(), "__proto__") === false` even with an approved `"__proto__"` row in `ModelPrice`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r2-edge-cases.probe.test.ts`
  - 观察结果：1 passed (1) in 612ms: `reproduces S4-R2-01: prototype-key model ('constructor' / '__proto__') skips detection, drops __proto__ in loadEffectivePrices, and poisons cost totals to NaN` passed against scratch Postgres; skipped cleanly (1 skipped) when BACKEND_REVIEW_DB_URL is unset.
  - 合并来源实测（`S2-R2-03`, `kind=probe`）：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts` -> PASS (reproduced): estimateCost('constructor') === NaN, sumCostAcrossModels(mixed) === NaN, and getSummary(USER_PROTO_ID).totalCost === NaN.
- **影响量化**：A single `UsageEvent` with `model: "constructor"` or `"__proto__"` causes `sumCostAcrossModels` to return `NaN` for the entire tenant across summary, device, project, daily cost, and breakdown endpoints (rendering `null` in JSON APIs or `$NaN` in UI), while also bypassing `ModelPrice` detection and dropping `"__proto__"` overrides in `loadEffectivePrices`.
- **修复方案**：
  - **摘要**：Use `Object.hasOwn` (or `Object.create(null)` / `Map`) for `MODEL_PRICES` and `overlay` lookups/writes in pricing detection, loading, and cost calculation.
  - **草案（Code / SQL / Index）**：1. In `src/server/pricing/detect.ts:34,68`, replace `MODEL_PRICES[key]` with `Object.hasOwn(MODEL_PRICES, key)`.
2. In `src/shared/model-pricing.ts:162,182,204`, look up prices via `Object.hasOwn(prices, key) ? prices[key] : undefined` (or convert `prices` lookup to a helper `ownPrice(prices, key)`).
3. In `src/server/model-prices.ts:23,43`, build `overlay` with `Object.create(null)` or `Object.defineProperty(overlay, row.modelKey, { value: ..., enumerable: true, configurable: true, writable: true })` and merge into `Object.assign(Object.create(null), MODEL_PRICES, ...)` (or a `Map`).
  - **回归测试**：Flip `tests/evaluator/backend-review/s4-r2-edge-cases.probe.test.ts` (or add unit tests in `tests/server/model-detect.test.ts` and `tests/shared/model-pricing.test.ts`) to assert `estimateCost("constructor", ...)` / `estimateCost("__proto__", ...)` return `null` (or the approved overlay price for `__proto__`), `sumCostAcrossModels` does not produce `NaN`, and `planModelPriceDetection` handles prototype keys safely or rejects them.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-46 [P2] normalizePrice and pricing review edit silently coerce invalid/negative/NaN cache tiers to base input instead of rejecting with 400 （来源：S4-R3-01 (S4 R3)）

- **类别**：`bug`
- **证据位置**：`src/server/pricing/review.ts:14-33`、`app/admin/pricing/pricing-actions.tsx:47`、`app/admin/pricing/pricing-actions.tsx:70-75`、`app/api/admin/pricing/review/route.ts:35-39`
- **触发路径**：POST /api/admin/pricing/review (action: "edit") <- app/admin/pricing/pricing-actions.tsx (Save button)
- **问题描述**：In src/server/pricing/review.ts, normalizePrice uses `coerce(price.cacheRead) ?? input` and `coerce(price.cacheWrite) ?? input`, where `coerce` returns `null` both when a field is omitted (`undefined`) and when it is invalid (negative, `NaN`, `null`, or non-numeric). As a result, explicitly passing an invalid `cacheRead` or `cacheWrite` (e.g. `-1` or `NaN` serialized as `null`) succeeds with HTTP 200 and silently sets the cache tier to `input` while marking the model `approved`. In the admin UI (app/admin/pricing/pricing-actions.tsx:47), `numOrUndef` converts any non-empty typo (e.g. `"0,3"` or `"abc"`) via `Number(value)` to `NaN`, which `JSON.stringify` sends as `null`, causing a silent 10x cache-read overcharge on Anthropic-style models instead of a validation error.
- **源码/运行态证据**：src/server/pricing/review.ts:14-33 (`coerce` returns null for negative/NaN/null; `normalizePrice` falls back to `input` via `??` even when `price.cacheRead !== undefined`); app/admin/pricing/pricing-actions.tsx:47,70-75 (`Number(value)` produces `NaN` for non-numeric input, serialized to `null` in JSON). Probe `S4-R3-01` verified `normalizePrice({ input: 3, cacheRead: -5, cacheWrite: Number.NaN, output: 15 })` returns `{ input: 3, cacheRead: 3, cacheWrite: 3, output: 15 }` and `POST /api/admin/pricing/review` with `{ action: "edit", price: { input: 3, cacheRead: Number("0,3"), cacheWrite: -1, output: 15 } }` returns 200 and persists `status: "approved"`, `cacheRead: 3`, `cacheWrite: 3`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r3-auth-enroll-pricing.probe.test.ts`
  - 观察结果：✓ tests/evaluator/backend-review/s4-r3-auth-enroll-pricing.probe.test.ts (2) -> ✓ reproduces S4-R3-01: normalizePrice and review edit silently coerce invalid/negative/NaN cache tiers to base input (2 passed, 353ms)
- **影响量化**：Admin typo in cacheRead/cacheWrite input or invalid API payload silently saves `cacheRead = input` as `approved` (e.g. $3/M instead of $0.30/M, a 10x cache-read billing overcharge) with HTTP 200 and no error.
- **修复方案**：
  - **摘要**：Distinguish omitted (`undefined`) cache tiers from invalid (`null`/negative/NaN/non-number) values in `normalizePrice` and reject invalid cache tiers with 400.
  - **草案（Code / SQL / Index）**：In `src/server/pricing/review.ts`:
```ts
function parseOptionalCacheTier(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return coerce(value);
}

export function normalizePrice(price?: Partial<PriceInput> | null): PriceInput | null {
  if (!price) return null;
  const input = coerce(price.input);
  const output = coerce(price.output);
  if (input == null || output == null) return null;
  const cacheRead = parseOptionalCacheTier(price.cacheRead, input);
  const cacheWrite = parseOptionalCacheTier(price.cacheWrite, input);
  if (cacheRead == null || cacheWrite == null) return null;
  return { input, cacheRead, cacheWrite, output };
}
```
And in `app/admin/pricing/pricing-actions.tsx`, validate `Number.isFinite` and `>= 0` before calling `postReview` (sending `null` or surfacing an inline validation error when invalid).
  - **回归测试**：Flip tests/evaluator/backend-review/s4-r3-auth-enroll-pricing.probe.test.ts (S4-R3-01) and extend tests/server/pricing-review.test.ts to assert `normalizePrice({ input: 3, cacheRead: -1, output: 15 }) === null`, `normalizePrice({ input: 3, cacheRead: null as unknown as number, output: 15 }) === null`, and `POST /api/admin/pricing/review` returns 400 on negative/null/NaN cache tiers.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-47 [P2] POST /api/admin/pricing/review lacks optimistic concurrency fencing, allowing approve vs relookup race to create an approved row with null prices （来源：S4-R3-02 (S4 R3)）

- **类别**：`bug`
- **证据位置**：`app/api/admin/pricing/review/route.ts:29-50`、`app/admin/pricing/page.tsx:38-40`
- **触发路径**：POST /api/admin/pricing/review (concurrent approve + relookup)
- **问题描述**：app/api/admin/pricing/review/route.ts reads `current` with `prisma.modelPrice.findUnique` (lines 29-34) to validate `hasExistingPrice` and compute `pricedAt: current.pricedAt ?? now`, then performs an unguarded `prisma.modelPrice.update({ where: { modelKey } })` (lines 43-50) with no status or `updatedAt` CAS predicate. If a concurrent `relookup` commits between `findUnique` and `update` (resetting `status` to `"detected"` and clearing `input`/`cacheRead`/`cacheWrite`/`output` to `null`), the `approve` call overwrites `status` to `"approved"` while leaving all four price columns `null` (and persists stale `pricedAt`). While `loadEffectivePrices` skips rows with null `input`/`output`, the row leaves the actionable queue (`pending_review`/`detected`/`failed`) on `/admin/pricing` and appears approved with `—` price.
- **源码/运行态证据**：app/api/admin/pricing/review/route.ts:29-50 (`findUnique` followed by blind `update` keyed only by `modelKey`). Probe `S4-R3-02` interleaved a `relookup` POST between `approve`'s `findUnique` and `update`, and observed `POST /api/admin/pricing/review` (approve) return 200 and leave the DB row at `{ status: "approved", input: null, output: null, cacheRead: null, cacheWrite: null }`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r3-auth-enroll-pricing.probe.test.ts`
  - 观察结果：✓ tests/evaluator/backend-review/s4-r3-auth-enroll-pricing.probe.test.ts (2) -> ✓ reproduces S4-R3-02: concurrent approve vs relookup on /api/admin/pricing/review produces an approved row with null prices (2 passed, 353ms)
- **影响量化**：Concurrent `approve` vs `relookup` produces an `approved` ModelPrice row with all four price columns `null`, hiding an unpriced model from the actionable admin queue (`pending_review` / `detected` / `failed`).
- **修复方案**：
  - **摘要**：Use optimistic concurrency (`updatedAt` + non-null price guard for `approve`) via `updateMany` in `POST /api/admin/pricing/review`.
  - **草案（Code / SQL / Index）**：In `app/api/admin/pricing/review/route.ts`, wrap the read-check-write in a conditional `updateMany` (or transaction) fenced on `updatedAt` and/or `status` (plus `input: { not: null }, output: { not: null }` when `action === "approve"`):
```ts
const updated = await prisma.modelPrice.updateMany({
  where: {
    modelKey,
    updatedAt: current.updatedAt,
    ...(action === "approve" ? { input: { not: null }, output: { not: null } } : {})
  },
  data: {
    ...resolution.data,
    reviewedById: authz.userId ?? null,
    ...(becomesApproved ? { pricedAt: current.pricedAt ?? now, verifiedAt: now } : {})
  }
});
if (updated.count !== 1) {
  return Response.json({ error: "model price changed concurrently; refresh and retry" }, { status: 409 });
}
```
  - **回归测试**：Flip tests/evaluator/backend-review/s4-r3-auth-enroll-pricing.probe.test.ts (S4-R3-02) to assert the racing `approve` returns 409 Conflict instead of overwriting a null-price row to `approved`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-48 [P2] cleanup-claude-legacy crashes with P2002 on null-sessionId stable rows and scans full UsageEvent table （来源：S5-R1-04 (S5 R1)）

- **类别**：`bug`
- **证据位置**：`app/api/admin/cleanup-claude-legacy/route.ts:14-55`、`src/server/cleanup.ts:19-54`
- **触发路径**：POST /api/admin/cleanup-claude-legacy (dryRun: false)
- **问题描述**：app/api/admin/cleanup-claude-legacy/route.ts queries existing stable rows with sourceEventId LIKE 'claude-legacy:%', then builds existingStableKeys using `${row.deviceId}:${row.sessionId}` (filtering out row.sessionId === null) instead of parsing the session suffix from sourceEventId. If any existing claude-legacy:<sid> row has sessionId=null (or differing sessionId), selectClaudeLegacyCleanup plans an update to sourceEventId='claude-legacy:<sid>', causing prisma.$transaction to crash with P2002 (unique constraint violation on (deviceId, source, sourceEventId)). In addition, both findMany queries trigger Parallel Seq Scans across the entire 508k-row UsageEvent table (51.8 ms each), run outside a transaction (TOCTOU against concurrent ingest), and construct a single unchunked $transaction([...]) array with unbounded deleteMany IN (...) bind parameters.
- **源码/运行态证据**：Probe S5-R1-04 inserted a claude:<sid>:1 row and a claude-legacy:<sid> row with sessionId=null on backend_review and called cleanupClaudeLegacyPOST({ dryRun: false }), which rejected with Prisma error code P2002. EXPLAIN ANALYZE on the route's query showed Parallel Seq Scan on UsageEvent (53,360 buffers, 51.86 ms).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-04"`
  - 观察结果：PASS: cleanupClaudeLegacyPOST rejected with { code: "P2002" } and EXPLAIN confirmed Parallel Seq Scan on UsageEvent.
- **影响量化**：Admin cleanup endpoint fails with P2002 500 when any legacy target row lacks sessionId, risks bind-parameter overflow/timeouts on large backlogs, and runs two 417 MB full-table scans per invocation.
- **修复方案**：
  - **摘要**：Derive existingStableKeys from sourceEventId suffix in cleanup-claude-legacy and chunk mutations instead of one unbounded $transaction array.
  - **草案（Code / SQL / Index）**：1) In app/api/admin/cleanup-claude-legacy/route.ts select sourceEventId on existingStableRows and derive the key from sourceEventId.slice('claude-legacy:'.length) (plus sessionId if present). 2) Scope/chunk updates and deleteMany into batches (e.g. <=1000 ids per batch) inside a transaction or execute cleanup via set-based SQL.
  - **回归测试**：Regression test inserting claude-legacy:<sid> with sessionId=null and asserting cleanup deletes the claude:<sid> duplicate instead of throwing P2002, plus chunked deleteMany/update execution.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-49 [P2] $queryRaw queries compare UsageEvent.occurredAt (timestamp without time zone) against timestamptz without pinning PostgreSQL TimeZone=UTC, shifting windows under non-UTC DB sessions （来源：S5-R3-01 (S5 R3)）

- **类别**：`bug`
- **证据位置**：`prisma/schema.prisma:210`、`src/server/db.ts:1-11`、`docker-compose.yml:2-16`、`docker-compose.yml:38`、`src/server/harness-cost.ts:196`、`src/server/harness-cost.ts:216-217`、`src/server/summaries.ts:595`、`src/server/summaries.ts:642`、`src/server/summaries.ts:692`、`src/server/summaries.ts:926`、`src/server/summaries.ts:977`、`src/server/summaries.ts:1024`
- **触发路径**：GET / (daily charts), GET /api/summary/daily, /models/[model], /devices/[id], /harness/[id] (overview batch cost), /projects/[id] (linked harness batch costs)
- **问题描述**：All DateTime columns in prisma/schema.prisma (such as UsageEvent.occurredAt) map to PostgreSQL TIMESTAMP(3) WITHOUT TIME ZONE storing UTC values. Prisma ORM queries (aggregate/count/groupBy/findMany) bind JS Date parameters as timestamp without time zone in UTC, whereas Prisma $queryRaw binds JS Date parameters as timestamptz, and loadPhaseUsage (src/server/harness-cost.ts:196,216-217) explicitly casts interval bounds to ::timestamptz without applying AT TIME ZONE 'UTC' to usage."occurredAt". Meanwhile neither src/server/db.ts nor docker-compose.yml pins PostgreSQL TimeZone to UTC (e.g. PGTZ=UTC / postgres -c timezone=UTC). When PostgreSQL runs with any non-UTC session TimeZone (common in local dev or managed PG instances), comparing timestamp without time zone to timestamptz invokes timestamp_to_timestamptz using the session TimeZone, shifting $queryRaw time windows by the DB offset so chart/batch-cost queries silently diverge from ORM KPI totals on the same page. Even under UTC, cross-type timestamptz comparison adds planner/index coercion overhead compared to matching timestamp without time zone bounds.
- **源码/运行态证据**：1. prisma/schema.prisma:210 defines UsageEvent.occurredAt as DateTime (TIMESTAMP(3) WITHOUT TIME ZONE in migrations/20260515000000_init:32). 2. src/server/db.ts:1-11 and docker-compose.yml:2-16,38 do not set TimeZone=UTC. 3. src/server/harness-cost.ts:196 casts interval.start/end to ::timestamptz and joins ON usage."occurredAt" >= intervals."startAt" AND usage."occurredAt" < intervals."endAt". 4. src/server/summaries.ts:595,642,692,926,977,1024 compare "occurredAt" >= ${from/since} via $queryRaw (timestamptz-bound JS Date). 5. Live probe on backend-review-pg for seed-prj-0000 [2026-12-05T19:00Z, 2026-12-06T19:00Z): under UTC, ORM count=41 and $queryRaw=41; under SET LOCAL TIME ZONE 'Asia/Shanghai', ORM count stays 41 while both summaries-style $queryRaw and harness-cost ::timestamptz join drop to 33, and (::timestamptz AT TIME ZONE 'UTC') restores 41.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r3-tz-and-cleanup.probe.test.ts`
  - 观察结果：PASS (defect reproduced): ormUtc=41, rawUtc=41, ormShanghai=41, summariesRawShanghai=33, harnessCostRawShanghai=33, fixedShanghai=41 (1 file passed, 2 tests passed in 611ms).
- **影响量化**：When PostgreSQL session TimeZone is not Etc/UTC (e.g. local non-UTC Postgres or managed cloud Postgres without explicit UTC pin), all 6 $queryRaw daily chart aggregators in summaries.ts and loadPhaseUsage in harness-cost.ts shift UsageEvent.occurredAt filters by the DB server timezone offset (measured 41 -> 33 rows under Asia/Shanghai), causing silent chart/batch-cost mismatches against ORM KPI totals. Even under UTC, cross-type timestamp vs timestamptz operators add execution overhead (7.1 ms vs 2.7 ms in EXPLAIN).
- **修复方案**：
  - **摘要**：Pin PostgreSQL session TimeZone to UTC and convert $queryRaw timestamptz bounds via AT TIME ZONE 'UTC' so timestamp without time zone comparisons are timezone-invariant.
  - **草案（Code / SQL / Index）**：1. In docker-compose.yml postgres service add `command: ["postgres", "-c", "timezone=UTC"]` and `environment: TZ: UTC, PGTZ: UTC` (and document `options=-c timezone=UTC` / `SET TIME ZONE 'UTC'` for external Postgres). 2. In src/server/harness-cost.ts:196 use `(${interval.start}::timestamptz AT TIME ZONE 'UTC')` and `(${interval.end}::timestamptz AT TIME ZONE 'UTC')` so interval bounds are UTC `timestamp without time zone` matching UsageEvent."occurredAt". 3. In src/server/summaries.ts:595,642,692,926,977,1024 wrap `${from}`, `${to}`, `${since}` with `(${param}::timestamptz AT TIME ZONE 'UTC')`.
  - **回归测试**：Flip tests/evaluator/backend-review/s5-r3-tz-and-cleanup.probe.test.ts S5-R3-01 to assert fixed queries (harness-cost.ts and summaries.ts) return identical counts under UTC and SET LOCAL TIME ZONE 'Asia/Shanghai'.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-50 [P2] reportHarnessState posts redundant applied mode-intent ACK every tick forever and degrades on 404 （来源：S6a-R1-09 (S6a R1)）

- **类别**：`bug`
- **证据位置**：`src/cli/harness.ts:216-227`、`src/cli/harness.ts:363-382`
- **触发路径**：`runAgent` / `runOnce` / `tokenizer harness` -> `runHarnessSync` -> `reportHarnessState`
- **问题描述**：`reportHarnessState()` (`harness.ts:363-382`) sends a `POST /api/harness/mode-intents/relay` (`status: "applied"`) ACK on EVERY 60s tick as long as `progress.json` retains `mode_intent` as an audit record—even though the immediately preceding `POST /api/harness/report` (`app/api/harness/report/route.ts:782-796`) already carries `state.modeIntent` and transitions the server row to `"applied"`. Moreover, if the intent row is absent server-side (e.g. re-enrolled/migrated project or locally consumed intent), `POST /api/harness/mode-intents/relay` returns HTTP 404 (`app/api/harness/mode-intents/relay/route.ts:125`), causing `runHarnessSync` to report `status: "degraded"` with `applied_ack` `http_404` on every tick forever.
- **源码/运行态证据**：`src/cli/harness.ts:216-227,363-382` unconditionally extracts `progress.mode_intent` and calls `postModeIntentAck(..., { status: "applied", ... })` after every `POST /api/harness/report` response containing `harnessProjectId`. `app/api/harness/report/route.ts:782-796` already updates `harnessModeIntent` from `state.modeIntent`. Probe `s6a-r1-harness-relay-and-scan.probe.test.ts` verified two consecutive `runHarnessSync()` calls both posted `{ intentId: "mi-consumed-1", status: "applied" }` and reported `snapshot.status === "degraded"` with `applied_ack` `http_404`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-harness-relay-and-scan.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-09): both consecutive `runHarnessSync` ticks posted `status: "applied"` to `/api/harness/mode-intents/relay` and yielded `snapshot.status === "degraded"` with `{ operation: "applied_ack", project: "ack-proj", code: "http_404", retryable: false }`.
- **影响量化**：Unnecessary Serializable DB transaction + HTTP round-trip every 60s per harness project forever, and permanent false `"degraded"` health status whenever a local `progress.json.mode_intent` has no matching server row.
- **修复方案**：
  - **摘要**：Stop sending redundant `applied` `postModeIntentAck` calls on every tick once `/api/harness/report` or an initial ACK/404 has settled that `intentId`.
  - **草案（Code / SQL / Index）**：// Track acknowledged applied intents in memory/state.json keyed by `${harnessProjectId}:${intentId}` (and/or stop calling postModeIntentAck for historical applied intents since /api/harness/report already applies state.modeIntent atomically).
  - **回归测试**：Flip `reproduces S6a-R1-09` in `tests/evaluator/backend-review/s6a-r1-harness-relay-and-scan.probe.test.ts` to assert `POST /api/harness/mode-intents/relay` is not called repeatedly after `POST /api/harness/report` succeeds (or once ACKed/404'd for that `intentId`).
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-51 [P2] applyHarnessModeIntents silently overwrites duplicate repoKey checkouts instead of rejecting ambiguous targets （来源：S6a-R2-04 (S6a R2)）

- **类别**：`bug`
- **证据位置**：`src/cli/harness.ts:425-445`、`src/cli/harness.ts:485-489`、`src/cli/harness.ts:546-551`
- **触发路径**：runAgent / runOnce / tokenizer harness -> runHarnessSync -> applyHarnessModeIntents
- **问题描述**：applyHarnessDecisions() in src/cli/harness.ts:485-489,546-551 uses exactRelayRepoForKey() to reject duplicate local checkouts sharing a repoKey with `repo_identity_ambiguous`. In contrast, applyHarnessModeIntents() at src/cli/harness.ts:426-441 populates a single-value Map `byRepoKey.set(normalizeHarnessRepoKey(repo.repoKey), repo)`, silently overwriting earlier clones with whichever directory readdirSync yields last.
- **源码/运行态证据**：src/cli/harness.ts:426-441 vs src/cli/harness.ts:485-489,546-551. Probe S6a-R2-04 sets up two clones (`alpha-clone` at expected_head_sha and `beta-clone` one commit ahead) sharing `github.com/org/dup-repo`; applyHarnessModeIntents() routes the intent to `beta-clone`, ACKs `head_mismatch`, and never stages `alpha-clone`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts`
  - 观察结果：reproduces S6a-R2-04 passed: applyHarnessModeIntents staged 0 intents and ACKed failureCode="head_mismatch" because beta-clone overwrote alpha-clone in byRepoKey.
- **影响量化**：When a user has two local clones/checkouts of the same remote under projectRoots, signed mode intents are silently routed to the last-scanned checkout instead of failing safely with `repo_identity_ambiguous`.
- **修复方案**：
  - **摘要**：Detect duplicate normalized repoKey checkouts in applyHarnessModeIntents() and reject with repo_identity_ambiguous instead of silently overwriting.
  - **草案（Code / SQL / Index）**：Group discovered repos by `normalizeHarnessRepoKey(repo.repoKey)` into `Map<string, HarnessRepo[]>`; when `matches.length > 1`, skip staging and emit a `repo_identity_ambiguous` failure/issue consistent with applyHarnessDecisions().
  - **回归测试**：Extend tests/cli/harness.test.ts to assert applyHarnessModeIntents rejects duplicate normalized repoKey checkouts with `repo_identity_ambiguous`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-52 [P2] inferProjectName and findWorkspaceFromPath in project.ts mishandle trailing-slash projectRoots and Windows separators （来源：S6a-R2-05 (S6a R2)）

- **类别**：`bug`
- **证据位置**：`src/cli/project.ts:4-18`
- **触发路径**：collectEvents -> parsers (claude/codex/opencode/cursor) -> findWorkspaceFromPath / inferProjectName
- **问题描述**：src/cli/project.ts:4-7 (`inferProjectName`) only strips trailing forward slashes (`/+$`), leaving Windows backslash paths un-split on POSIX and trailing backslashes unhandled; and `findWorkspaceFromPath` (lines 9-18) compares `current === root || dirname(current) === root` with raw string equality instead of normalized path comparison (`pathCacheKey`/`isPathUnder`). Trailing slashes in `config.projectRoots` or mixed separators/drive casing on Windows prevent workspace resolution, falling back to returning the deep file path itself.
- **源码/运行态证据**：src/cli/project.ts:4-18. Probe S6a-R2-05 verifies `inferProjectName("C:\\Users\\alice\\my-app\\")` returns `"C:\\Users\\alice\\my-app\\"` on POSIX and `findWorkspaceFromPath(nestedFile, [`${root}/`])` returns `nestedFile` instead of `${root}/my-app`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts`
  - 观察结果：reproduces S6a-R2-05 passed: inferProjectName returned full Windows path string and findWorkspaceFromPath returned nestedFile when projectRoots had a trailing slash.
- **影响量化**：Non-git projects under a trailing-slash projectRoot or Windows mixed-separator paths resolve to deep file paths instead of project directories, fragmenting Project rows and project names.
- **修复方案**：
  - **摘要**：Normalize separators and strip trailing slashes in inferProjectName() and findWorkspaceFromPath() using src/shared/path.ts helpers.
  - **草案（Code / SQL / Index）**：In inferProjectName(): normalize via `normalizeWorkspacePath(workspacePath)` and extract the last non-empty segment split on `[\\/]`. In findWorkspaceFromPath(): normalize `projectRoots` once with `pathCacheKey` (stripping trailing separators) and compare `pathCacheKey(current)` / `pathCacheKey(dirname(current))` against normalized roots; also normalize separators before checking `.git`.
  - **回归测试**：Add tests in tests/cli/collect.test.ts or tests/cli/project.test.ts for trailing-slash projectRoots and Windows paths in inferProjectName/findWorkspaceFromPath.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-53 [P2] serviceStatus/uninstallService mismanage crontab.tmp and index.ts passes unvalidated NaN/out-of-range intervals to agent and service installers （来源：S6a-R3-03 (S6a R3)）

- **类别**：`bug`
- **证据位置**：`src/cli/service.ts:157-206`、`src/cli/service-cron.ts:20-36`、`src/cli/index.ts:79-85`、`src/cli/agent.ts:219-226`
- **触发路径**：tokenizer install-service / uninstall-service / service-status; tokenizer agent --heartbeat-seconds <v> --sync-minutes <v>
- **问题描述**：1) In src/cli/service.ts:184-205, `uninstallService` writes `buildCronUninstall(current, binPath)` (which returns at minimum `"\n"`) into `~/.tokenizer/crontab.tmp`, never deletes `crontab.tmp`, unconditionally runs `crontab <tmp>` even when no tokenizer entry existed, and always appends `"Removed cron fallback"`; meanwhile `serviceStatus` (line 204) checks `readFileSync("~/.tokenizer/crontab.tmp")` instead of inspecting `crontab -l`. 2) In src/cli/index.ts:79-85, `--heartbeat-seconds` and `--sync-minutes` are converted with bare `Number(...)` without validating `Number.isFinite` / `> 0` / integer: invalid values like `abc` produce `NaN` in `runAgent`'s `tick()` (`now - lastBeatAt >= NaN` is always `false`, disabling periodic beats/syncs) and emit `*/NaN * * * *` or `*/120 * * * *` in `tokenizerCronLines` (src/cli/service-cron.ts:20-25).
- **源码/运行态证据**：In s6a-r3-service-cron-and-cli-args.probe.test.ts: after `installService` + `uninstallService`, `crontab.tmp` remained on disk with `"# user cron\n0 * * * * echo keep-me\n"`, `serviceStatus()` still returned `"cron fallback configured"`, a second `uninstallService()` call rewrote `crontab` and again reported `"Removed cron fallback"`. `tokenizerCronLines` emitted `*/NaN * * * *` for `--sync-minutes abc` and `*/120 * * * *` for `120`, and `tokenizer agent --heartbeat-seconds abc --sync-minutes xyz` entered `runAgent` without rejecting invalid arguments.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r3-service-cron-and-cli-args.probe.test.ts`
  - 观察结果：2 passed (2): verified stale `crontab.tmp` persistence after `uninstallService`, bogus `serviceStatus` output, redundant `crontab` rewrite, invalid `*/NaN` and `*/120` cron lines, and unrejected `NaN` CLI args entering `runAgent`.
- **影响量化**：`tokenizer service-status` permanently reports `"cron fallback configured"` after `tokenizer uninstall-service`, `uninstall-service` needlessly mutates user crontabs on launchd/systemd hosts, and non-numeric or out-of-range `--heartbeat-seconds` / `--sync-minutes` silently disable daemon scheduling or write malformed cron/plist/systemd definitions.
- **修复方案**：
  - **摘要**：Validate positive integer CLI interval options, clean up crontab.tmp and skip no-op crontab rewrites in uninstallService, and read live `crontab -l` in serviceStatus.
  - **草案（Code / SQL / Index）**：1. Add `parsePositiveIntOption(value, name)` in `src/cli/index.ts` (and validate `syncMinutes <= 59` or emit hourly/custom cron schedules in `service-cron.ts`). 2. In `uninstallService()`, only invoke `crontab` if `buildCronUninstall(current, binPath) !== current`, and always `rmSync(tmp, { force: true })` in `finally` in both `installCron` and `uninstallService`. 3. In `serviceStatus()`, inspect `execFileSync("crontab", ["-l"])` for `binPath` instead of reading `crontab.tmp`.
  - **回归测试**：Update tests/evaluator/backend-review/s6a-r3-service-cron-and-cli-args.probe.test.ts to verify `serviceStatus()` reflects `crontab -l` accurately after uninstall, `uninstallService()` is a no-op when no tokenizer cron lines exist, and invalid `--heartbeat-seconds` / `--sync-minutes` exit non-zero.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-54 [P2] runAgent caches startup config for harness/quota ticks and lacks a single-flight guard on beat() （来源：S6a-R3-04 (S6a R3)）

- **类别**：`bug`
- **证据位置**：`src/cli/agent.ts:163`、`src/cli/agent.ts:179-185`、`src/cli/agent.ts:219-253`
- **触发路径**：tokenizer agent -> runAgent -> tick() -> beat() / runHarnessSync(config) / runQuotaRefresh(config)
- **问题描述**：In src/cli/agent.ts:163, `runAgent` calls `const config = readConfig()` once at startup and passes that snapshot to `runHarnessSync(config)` (line 231) and `runQuotaRefresh(config)` (line 250) on every subsequent tick, whereas `runOnce()` (line 40) and `runHeartbeat()` (line 115) re-read `readConfig()` dynamically. In addition, `beat()` (lines 179-185) lacks a single-flight guard (unlike `syncing`, `harnessInFlight`, and `runQuotaRefresh`'s `inflight`), allowing overlapping heartbeats to race `updateState` when `heartbeatSeconds < REQUEST_TIMEOUT_MS` (60s) and requests stall.
- **源码/运行态证据**：In s6a-r3-agent-stale-config-and-beat.probe.test.ts: after calling `configure({ serverUrl: "http://new-server.local" })` while `runAgent` was running, the next tick still invoked `runHarnessSync` against `http://old-server.local/api/harness/...` and `runQuotaRefresh` with `http://old-server.local`; simultaneously, advancing 5s ticks while a heartbeat request was in flight drove `maxHeartbeatConcurrent` to 2.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r3-agent-stale-config-and-beat.probe.test.ts`
  - 观察结果：1 passed (1): `maxHeartbeatConcurrent >= 2` and `harnessUrls` / `quota` still used `http://old-server.local` after `configure({ serverUrl: "http://new-server.local" })`.
- **影响量化**：Running `tokenizer configure --project-root ...` or `--server-url ...` without restarting the launchd/systemd daemon causes usage sync and heartbeat to use the new config while harness sync and quota refresh stay stuck on the startup config indefinitely; short `--heartbeat-seconds` intervals during network stalls can overlap heartbeats and write `state.json.lastHeartbeatStatus` / `lastError` out of order.
- **修复方案**：
  - **摘要**：Reload config in runAgent ticks for harness/quota sync and add a single-flight guard to `beat()`.
  - **草案（Code / SQL / Index）**：Call `readConfig()` inside `tick()` (or inside `runHarnessSync` / `runQuotaRefresh` wrappers in `runAgent`) so config updates take effect without restarting the daemon, and guard `beat()` with a `let beating = false;` single-flight flag just like `sync()`.
  - **回归测试**：Update tests/evaluator/backend-review/s6a-r3-agent-stale-config-and-beat.probe.test.ts to assert tick() picks up updated `config.json` for harness/quota and enforces `maxHeartbeatConcurrent === 1`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-55 [P2] stageHarnessModeIntent checks live validation before exactStoredIntent, turning ACK retries of already-staged intents into terminal failures （来源：S6a-R3-05 (S6a R3)）

- **类别**：`bug`
- **证据位置**：`src/cli/harness-mode-intents.ts:318-375`、`src/cli/harness.ts:446-475`、`src/server/harness-mode-intent-api.ts:686-690`
- **触发路径**：runHarnessSync -> applyHarnessModeIntents -> stageHarnessModeIntent -> postModeIntentAck
- **问题描述**：In src/cli/harness-mode-intents.ts:318-375, `stageHarnessModeIntent` runs `validateHarnessModeIntentPayload(rawPayload, { now, ...registry })` (line 322) BEFORE checking `exactStoredIntent(parsed.project, item.intent)` (line 359). If an intent was already staged and committed to `harness.json` locally, and the initial `POST /api/harness/mode-intents/relay` (`staged` ACK) failed transiently, then on retry in a later tick (while `intent_expires_at` is still valid on the server) any expiration of `desired.autonomy.expires_at` or transient change in `readRegistryModeContext` causes `stageHarnessModeIntent` to return `{ status: "failed" }` instead of the idempotent `{ status: "staged" }` result; `applyHarnessModeIntents` (src/cli/harness.ts:469) then sends a terminal `status: "failed"` ACK to the server (`relayAckSourceStatuses("failed")` permits `relayed -> failed`).
- **源码/运行态证据**：In s6a-r3-mode-intent-retry-order.probe.test.ts: `stageHarnessModeIntent` succeeded and committed `intent_retry_1` into `harness.json` at `2026-12-07T00:01:00.000Z`; retrying the exact same relayed intent at `2026-12-07T00:06:00.000Z` (before `intent_expires_at = 01:00Z`, after `autonomy.expires_at = 00:05Z`) returned `{ status: "failed", failureCode: "expired_autonomy" }` even though `harness.json` already had `mode_defaults.intent.intent_id === "intent_retry_1"` committed.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r3-mode-intent-retry-order.probe.test.ts`
  - 观察结果：1 passed (1): first call returned `status: "staged"`; retry at 00:06Z returned `status: "failed"` with `failureCode: "expired_autonomy"` while `harness.json` held `intent_retry_1`.
- **影响量化**：Desynchronizes control plane and device state: an intent that is already staged and committed in local `harness.json` (and will be consumed on `/plan`) gets marked `failed` on the server after a single transient ACK failure.
- **修复方案**：
  - **摘要**：Check `exactStoredIntent` (after signature and repoKey verification) before `validateHarnessModeIntentPayload` so ACK retries for an already-committed stage remain idempotent.
  - **草案（Code / SQL / Index）**：In `stageHarnessModeIntent`, after `verifySignedModeIntent` and repoKey normalization checks (and before `validateHarnessModeIntentPayload`), acquire the `harness.json` lock and check `exactStoredIntent` + `git log -1` first; only run full `validateHarnessModeIntentPayload` (live expiry and registry catalog check) when staging a new intent not already committed in `harness.json`.
  - **回归测试**：Flip tests/evaluator/backend-review/s6a-r3-mode-intent-retry-order.probe.test.ts to expect `{ status: "staged", idempotent: true }` on ACK retry after `autonomy.expires_at` has elapsed.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-56 [P2] parseAntigravityUsage emits un-normalized timestamps and diverges on duplicate step_index across ticks （来源：S6b-R1-08 (S6b R1)）

- **类别**：`bug`
- **证据位置**：`src/parsers/antigravity.ts:154-159`、`src/parsers/antigravity.ts:199`、`src/parsers/antigravity.ts:245-265`
- **触发路径**：tokenizer agent daemon tick -> runOnce() -> collectEvents() -> parseAntigravityUsage()
- **问题描述**：`parseAntigravityUsage` (`src/parsers/antigravity.ts:154-159`) returns the raw `created_at` string `s` verbatim whenever `Date.parse(s)` is finite, rather than normalizing to UTC ISO 8601 via `new Date(ms).toISOString()` as done in `aider.ts`, `cursor.ts`, `grok-build.ts`, `kimicode.ts`, and `opencode.ts`. In addition, `seenEventIds` (`antigravity.ts:199,245,263-265`) only records rows with `endOffset > emitAfter`: if a `transcript.jsonl` receives a second row sharing `(step_index, rowType)`, cold start keeps the first row while incremental parsing emits the second row and overwrites the first via `correctStaleDuplicates`.
- **源码/运行态证据**：Probe `reproduces S6b-R1-08` shows `created_at: "2026-12-06T10:00:00+07:00"` passes through un-normalized (`occurredAt === "2026-12-06T10:00:00+07:00"`), and appending a duplicate `step_index: 1` row yields `inputTokens: 100` on cold parse vs `inputTokens: 500` on incremental parse with identical `sourceEventId`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-08): occurredAt retained +07:00 offset; cold parse emitted 100 tokens while incremental parse emitted 500 tokens for same sourceEventId.
- **影响量化**：Non-UTC or space-separated `created_at` timestamps violate client UTC ISO-8601 normalization; duplicate `(step_index, rowType)` rows behave inconsistently between initial backfill and incremental daemon ticks.
- **修复方案**：
  - **摘要**：Normalize Antigravity `occurredAt` to UTC ISO 8601 and align duplicate `(step_index, rowType)` semantics across cold and incremental runs.
  - **草案（Code / SQL / Index）**：Return `new Date(ms).toISOString()` in `parseOccurredAt` (only when `ms > 0`), and populate `seenEventIds` for prefix rows `<= emitAfter` (or intentionally overwrite only if streaming semantics require keeping the latest row).
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts (assert UTC `.toISOString()` normalization and consistent duplicate handling)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-57 [P2] parseCursorUsage and parseGrokBuildUsage skip prefix lines before populating seenEventIds, diverging on duplicate IDs across ticks （来源：S6b-R2-01 (S6b R2)）

- **类别**：`bug`
- **证据位置**：`src/parsers/cursor.ts:90-91`、`src/parsers/cursor.ts:116-124`、`src/parsers/grok-build.ts:250-251`、`src/parsers/grok-build.ts:298-300`
- **触发路径**：agent tick / tokenizer run -> collectEvents() -> parseCursorUsage() / parseGrokBuildUsage() -> POST /api/usage/events/batch -> correctStaleDuplicates()
- **问题描述**：Both parseCursorUsage and parseGrokBuildUsage return early on prefix lines (endOffset <= emitAfter) before tracking sourceEventId in seenEventIds. Within a single parse (or cold parse without cursor), seenEventIds keeps the first occurrence of a duplicate ID and discards subsequent ones. Across incremental ticks, however, the first occurrence lies in the skipped prefix, so a duplicate row appended later is emitted with the same sourceEventId and overwrites the original row server-side via correctStaleDuplicates (this is the same bug pattern reported for antigravity.ts in S6b-R1-08, missed in cursor.ts and grok-build.ts).
- **源码/运行态证据**：Probe s6b-r2-parsers.probe.test.ts passed: for Cursor (conv-1/gen-1) and Grok Build (sess-g1/evt-1), cold parse kept the first row (outputTokens=20 and 15), while incremental parse after appending a duplicate ID emitted the second row (outputTokens=999 and 888) with the identical sourceEventId.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r2-parsers.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R2-01): cold parse keeps first row (20 / 15), incremental parse emits second row (999 / 888) with same sourceEventId
- **影响量化**：Duplicate Cursor hook events (e.g. afterAgentResponse + stop) or Grok Build turn_completed retries appended on a later tick diverge between cold and incremental runs and silently overwrite stored token counts.
- **修复方案**：
  - **摘要**：Populate seenEventIds on prefix lines before applying the endOffset <= emitAfter emission gate in cursor.ts and grok-build.ts
  - **草案（Code / SQL / Index）**：Either record sourceEventIds from prefix lines before skipping on endOffset <= emitAfter (matching codex.ts seenFingerprints), or persist/consult seen IDs so incremental parses preserve first-wins semantics consistent with cold parses.
  - **回归测试**：tests/evaluator/backend-review/s6b-r2-parsers.probe.test.ts (flip assertions to expect empty incremental events for duplicate IDs)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-58 [P2] Grok Build and Cursor parsers, diagnostics, hook logger, and singleton quota providers ignore process.env overrides because env defaults to undefined （来源：S6b-R3-01 (S6b R3)）

- **类别**：`bug`
- **证据位置**：`src/parsers/grok-build.ts:52-55`、`src/parsers/grok-build.ts:209-215`、`src/parsers/grok-build.ts:352-356`、`src/quota/grok-build.ts:112-119`、`src/quota/grok-build.ts:273-279`、`src/quota/grok-build.ts:338`、`src/parsers/cursor.ts:59-65`、`src/parsers/cursor.ts:161-190`、`src/quota/cursor.ts:72-100`、`src/quota/cursor.ts:311-320`、`src/quota/cursor.ts:385`、`src/cli/collect.ts:56`、`src/cli/collect.ts:61`、`src/cli/index.ts:120`、`src/cli/index.ts:125`、`src/cli/index.ts:147`、`src/cli/cursor-hook.ts:19-25`、`src/cli/cursor-hook.ts:59-68`
- **触发路径**：`tokenizer run` / `tokenizer agent` (`collectEvents` -> `parseGrokBuildUsage`/`parseCursorUsage`; `runQuotaRefresh` -> `grokBuildProvider`/`cursorProvider`), `tokenizer diagnose`, and `tokenizer cursor-hook`.
- **问题描述**：Grok Build and Cursor parsers, diagnostics, hook writer, and singleton quota providers accept an optional `env` / `deps.env` parameter without defaulting to `process.env`, while every production caller (`collectEvents`, `tokenizer diagnose`, `tokenizer cursor-hook`, `grokBuildProvider`, `cursorProvider`) omits `env`. As a result, `GROK_HOME`, `TOKENIZER_CURSOR_USAGE_PATH`, `CURSOR_AUTH_FILE`, `XDG_CONFIG_HOME`, and `APPDATA` are completely ignored in production CLI/daemon execution (contrast with `resolveAgyBinary` in `src/quota/antigravity.ts:113`, which properly defaults `env` to `process.env`).
- **源码/运行态证据**：In `src/parsers/grok-build.ts:52-55,209-215,352-356` (`resolveGrokHome`, `parseGrokBuildUsage`, `diagnoseGrokBuild`), `src/quota/grok-build.ts:112-119,273-279,338` (`readGrokAuthFile`, `createGrokBuildProvider`, `grokBuildProvider`), `src/parsers/cursor.ts:59-65,161-190` (`parseCursorUsage`, `hasCursorFileCredentials`, `diagnoseCursor`), `src/cli/cursor-hook.ts:19-25,59-68` (`defaultCursorUsagePath`, `recordCursorHookPayload`), and `src/quota/cursor.ts:72-100,311-320,385` (`candidateAuthPaths`, `candidateStateDbPaths`, `createCursorProvider`, `cursorProvider`), `env` defaults to `undefined`. Production callers `src/cli/collect.ts:56,61` and `src/cli/index.ts:120,125,147` pass no `env`, and singleton providers invoke `createGrokBuildProvider()` / `createCursorProvider()` with no `deps`. Probe `S6b-R3-01` verified all 7 paths ignore `process.env.GROK_HOME`, `TOKENIZER_CURSOR_USAGE_PATH`, `CURSOR_AUTH_FILE`, and `XDG_CONFIG_HOME`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r3-parsers-and-quota.probe.test.ts`
  - 观察结果：Passed (3/3): `reproduces S6b-R3-01` verified `parseGrokBuildUsage`, `diagnoseGrokBuild`, `parseCursorUsage`, `diagnoseCursor`, `recordCursorHookPayload`, `grokBuildProvider.isConfigured()`, and `cursorProvider.isConfigured()` all ignore `process.env` overrides.
- **影响量化**：Users configuring `GROK_HOME`, `TOKENIZER_CURSOR_USAGE_PATH`, `CURSOR_AUTH_FILE`, or non-default `XDG_CONFIG_HOME` / `APPDATA` (including standard XDG Linux setups and custom Windows AppData paths) silently emit 0 Grok Build / Cursor usage events, fail diagnostics, write hooks to `~/.tokenizer`, and fail quota discovery.
- **修复方案**：
  - **摘要**：Default `env` to `process.env` in all Grok Build and Cursor parsers, hook helpers, diagnostics, and quota provider factories.
  - **草案（Code / SQL / Index）**：Default `env = process.env` in `resolveGrokHome`, `parseGrokBuildUsage`, `diagnoseGrokBuild`, `readGrokAuthFile`, `createGrokBuildProvider`, `defaultCursorUsagePath`, `recordCursorHookPayload`, `parseCursorUsage`, `hasCursorFileCredentials`, `diagnoseCursor`, `candidateAuthPaths`, `candidateStateDbPaths`, `readCursorAuth`, and `createCursorProvider`.
  - **回归测试**：Flip probe `S6b-R3-01` in `tests/evaluator/backend-review/s6b-r3-parsers-and-quota.probe.test.ts` to assert that `parseGrokBuildUsage`, `diagnoseGrokBuild`, `grokBuildProvider`, `parseCursorUsage`, `diagnoseCursor`, `recordCursorHookPayload`, and `cursorProvider` resolve files from `process.env` overrides when `env` is omitted.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-59 [P2] codexChatgptProvider treats empty access_token as configured and accepts empty/overlong account_id without fallback or cap （来源：S6b-R3-02 (S6b R3)）

- **类别**：`bug`
- **证据位置**：`src/quota/codex-chatgpt.ts:35-48`、`src/quota/codex-chatgpt.ts:71`、`src/quota/auth-file.ts:28-36`
- **触发路径**：`runQuotaRefresh` -> `runConfiguredProviders` -> `codexChatgptProvider.isConfigured()` / `codexChatgptProvider.fetch()`.
- **问题描述**：`codexChatgptProvider.isConfigured()` checks `accessToken != null` instead of non-empty trimmed string, so an empty/whitespace `tokens.access_token` in `~/.codex/auth.json` is treated as configured and fails `fetch()` on every quota tick (recording `lastQuotaRefreshStatus="failed"` in `state.json`). In addition, `codexChatgptProvider.fetch()` uses raw `data.account_id ?? ...` without trimming, empty-string rejection, or the 128-char cap enforced by `cursor`, `grok-build`, and `antigravity`, allowing `""` to suppress the fallback `auth.tokens.accountId` and allowing unbounded `accountKey` strings.
- **源码/运行态证据**：At `src/quota/codex-chatgpt.ts:35-37`, `isConfigured()` returns `readCodexAuthFile()?.tokens?.accessToken != null`, while `fetch()` at `:42` checks `if (!token)`. At `:71`, `accountKey` uses `data.account_id ?? auth.tokens?.accountId ?? auth.accountId ?? "unknown"` without trimming or capping. Probe `S6b-R3-02` verified `access_token: ""` returns `isConfigured() === true` then `fetch().error.code === "no_auth"`, `account_id: ""` emits `accountKey === ""` instead of `"acct-fallback"`, and a 300-char `account_id` is emitted uncapped.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r3-parsers-and-quota.probe.test.ts`
  - 观察结果：Passed (3/3): `reproduces S6b-R3-02` confirmed `isConfigured() === true` with `access_token: ""` followed by `no_auth`, `accountKey === ""` on empty `data.account_id`, and 300-char uncapped `accountKey`.
- **影响量化**：Logged-out or blank-token `~/.codex/auth.json` states cause perpetual `no_auth` quota refresh failures every 60–300s, and empty/overlong upstream `account_id` values split or bloat `QuotaSnapshot.accountKey`.
- **修复方案**：
  - **摘要**：Require non-empty trimmed `accessToken` in `codexChatgptProvider.isConfigured()` and trim/non-empty/length-cap `accountKey`.
  - **草案（Code / SQL / Index）**：Normalize `accessToken` in `readCodexAuthFile()` (`src/quota/auth-file.ts`) and `isConfigured()` (`typeof token === "string" && token.trim().length > 0`), and normalize `accountKey` via `cleanString(...)?.slice(0, 128)` before fallback.
  - **回归测试**：Flip probe `S6b-R3-02` to assert `isConfigured()` returns `false` on empty/whitespace `access_token`, and `accountKey` trims, ignores empty strings, and caps to 128 chars.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-60 [P2] antigravityProvider resolves agy.cmd on Windows but spawns via execFile without shell/cmd.exe, failing with EINVAL on modern Node （来源：S6b-R3-04 (S6b R3)）

- **类别**：`bug`
- **证据位置**：`src/quota/antigravity.ts:121`、`src/quota/antigravity.ts:198-201`
- **触发路径**：Windows agent `runQuotaRefresh` -> `antigravityProvider.fetch()` when `agy.cmd` is on `PATH`.
- **问题描述**：`resolveAgyBinary` in `src/quota/antigravity.ts` explicitly searches for `"agy.cmd"` on Windows (`plat === "win32"`), yet `createAntigravityProvider` invokes `execFileAsync(bin, ["usage", "--json"], { timeout, maxBuffer })` without `shell: true` (or `cmd.exe /c`). On Windows Node.js (>= 18.20.2 / 20.12.2 / 22+ / 25, CVE-2024-27980 hardening), `execFile` rejects `.cmd`/`.bat` scripts without `shell: true` and throws `EINVAL`.
- **源码/运行态证据**：At `src/quota/antigravity.ts:121`, `const names = plat === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];`. At `src/quota/antigravity.ts:198-201`, `execFileAsync(bin, ["usage", "--json"], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES })` omits `shell` handling for `.cmd`. Because execution is on macOS, this is verified statically (`kind: "static"`).
- **复现方法与实测结果（`kind=static`）**：
  - 命令：`Static inspection of `src/quota/antigravity.ts:121,198-201` (Windows `execFile` CVE-2024-27980 `.cmd` `EINVAL` cannot be executed directly on macOS host).`
  - 观察结果：Confirmed `resolveAgyBinary` selects `"agy.cmd"` on `win32` while `createAntigravityProvider` calls `execFileAsync(bin, ["usage", "--json"], { timeout, maxBuffer })` without `shell: true` or `cmd.exe /c`.
- **影响量化**：Antigravity quota polling fails on Windows whenever `agy` is installed as an npm/batch shim (`agy.cmd`), returning `EINVAL` on every tick.
- **修复方案**：
  - **摘要**：Handle `.cmd`/`.bat` `agy` shims on Windows via `cmd.exe /d /s /c` or `shell: true`.
  - **草案（Code / SQL / Index）**：When `process.platform === "win32"` and `/\.(cmd|bat)$/i.test(bin)`, invoke `execFileAsync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", bin, "usage", "--json"], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsVerbatimArguments: false })` (or pass `shell: true` when `bin` is resolved from `resolveAgyBinary` without untrusted user args).
  - **回归测试**：Add a unit test in `tests/quota/antigravity.test.ts` verifying `.cmd` resolution invokes `cmd.exe /c` (or `shell: true`) on `win32`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-61 [P2] Append-only operational/auth tables lack retention cleanup and loadCurrentBatchTransitions is unbounded （来源：S5-R1-08 (S5 R1)）

- **类别**：`maintainability`
- **证据位置**：`prisma/schema.prisma:63-80`、`prisma/schema.prisma:139-176`、`prisma/schema.prisma:357-541`、`src/server/harness-cost.ts:335-348`
- **触发路径**：Long-running production operation (harness report / login / enrollment) and loadCurrentBatchTransitions
- **问题描述**：Beyond the already-registered QuotaSnapshot (F-37), all other append-only operational and auth tables lack any retention/TTL cleanup job (HarnessTransition, HarnessDispatchRun, consumed HarnessGate, terminal HarnessModeIntent, expired/used EnrollmentToken, revoked DeviceToken, expired Auth.js Session and VerificationToken). In addition, loadCurrentBatchTransitions (src/server/harness-cost.ts:335-348) queries HarnessTransition by harnessProjectId with no `take` cap or `toBatch` filter, loading all historical transitions across batches.
- **源码/运行态证据**：Codebase grep for delete/deleteMany across src/ and app/ shows zero cleanup paths outside cleanup-claude-legacy; probe S5-R1-08 verified loadCurrentBatchTransitions omits `take` and `toBatch` filtering.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-08"`
  - 观察结果：PASS: confirmed unbounded loadCurrentBatchTransitions and absence of retention cleanup.
- **影响量化**：Monotonic storage and index growth across operational/auth tables and unbounded transition reads in loadCurrentBatchTransitions.
- **修复方案**：
  - **摘要**：Introduce scheduled TTL pruning for expired auth/enrollment/token rows and old harness logs, and bound loadCurrentBatchTransitions.
  - **草案（Code / SQL / Index）**：Add a scheduled retention endpoint/cron (guarded by ADMIN_TOKEN or container cron) pruning expired Session/VerificationToken/EnrollmentToken rows, old revoked DeviceToken rows, and archiving/pruning old HarnessTransition/HarnessDispatchRun rows beyond retention window; bound loadCurrentBatchTransitions or filter from latest batchBoundary.
  - **回归测试**：Unit test for retention sweep eligibility rules and bounded loadCurrentBatchTransitions.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-62 [P2] Hot ingest path executes serial per-project upserts and redundant User/Device writes on every batch （来源：S1-R1-05 (S1 R1)）

- **类别**：`performance`
- **证据位置**：`src/server/auth.ts:40-49`、`app/api/usage/events/batch/route.ts:20`、`src/server/timezone.ts:38-44`、`src/server/ingest.ts:113-165`
- **触发路径**：POST /api/usage/events/batch -> authenticateDeviceToken / updateUserTimezoneIfValid / ingestUsageEvents
- **问题描述**：Every POST /api/usage/events/batch executes unnecessary per-batch DB reads and writes even on unchanged re-sync/backfill batches: (1) authenticateDeviceToken uses include: { device: true }, fetching full Device rows (including harnessDiagnostics and metadata JSON) even though usage/events/batch and quota/snapshots/batch never access token.device; (2) updateUserTimezoneIfValid unconditionally executes UPDATE User SET timezone = ... on every batch; (3) ensureDevice executes an unconditional Device upsert even though an authenticated DeviceToken already guarantees Device exists; (4) ingestUsageEvents iterates projectByKey with serial await ensureProject(...) calls, issuing P sequential Project upserts per batch.
- **源码/运行态证据**：Real-Postgres probe S1-R1-05 captured 19 SQL statements for a single 25-event, 10-project duplicate batch (unchanged timezone, device, projects, and events): 1 Auth Device SELECT, 1 User UPDATE, 1 Device INSERT/UPDATE, 1 DeviceToken UPDATE, and 10 serial Project upserts.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-query-count.probe.test.ts`
  - 观察结果：Passed reproduces S1-R1-05: 19 SQL statements captured for 1 duplicate 25-event/10-project batch (1 User UPDATE, 1 Device upsert, 1 DeviceToken UPDATE, 10 Project queries, 1 Auth Device SELECT)
- **影响量化**：Multiplies DB write load and request latency during multi-project syncs and 200+ batch backfills (src/cli/sync.ts), competing with dashboard queries and device heartbeats.
- **修复方案**：
  - **摘要**：Batch-lookup existing Projects instead of serial per-project upserts, drop unused Device join in token auth, and skip unchanged User.timezone writes.
  - **草案（Code / SQL / Index）**：Remove unused `include: { device: true }` from authenticateDeviceToken (or add a lightweight authenticateDeviceTokenOnly helper for ingest routes); update User.timezone only when `user.timezone !== tz`; batch-lookup existing Projects for the batch's repoKeys/workspacePaths in 1-2 queries before upserting only missing/changed projects; update Device with a single UPDATE (skipping upsert since DeviceToken FK guarantees Device existence).
  - **回归测试**：Add query-count assertion verifying unchanged User.timezone and already-known Projects are read via a single batch SELECT and skipped from redundant writes.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-63 [P2] getDeviceSummary loses totalTokens-desc sort, getProjectDetail byModel is unsorted, 404s run detail scans, and /api/projects is unbounded （来源：S2-R1-09 (S2 R1)）

- **类别**：`performance`
- **证据位置**：`src/server/summaries.ts:201-205`、`src/server/summaries.ts:807-812`、`app/projects/[id]/page.tsx:26-59`、`app/devices/[id]/page.tsx:86-90`、`app/api/projects/route.ts:9-12`
- **触发路径**：app/page.tsx:402, app/devices/page.tsx:148, app/projects/[id]/page.tsx:29, app/api/projects/route.ts:9
- **问题描述**：Several secondary query/ordering inefficiencies exist across detail and listing paths: (1) `getDeviceSummaryImpl` (`src/server/summaries.ts:183, 204`) constructs `ids = new Set([...devices.map(d => d.id), ...rows.map(r => r.deviceId)])` where `devices` has no `orderBy`, overriding `rows`'s `orderBy: { _sum: { totalTokens: "desc" } }` with arbitrary heap order; (2) `getProjectDetail` (`src/server/summaries.ts:807-812`) has no `orderBy` or `take` on `byModel`; (3) `app/projects/[id]/page.tsx:26-59` and `app/devices/[id]/page.tsx:86-90` run all 7-11 `UsageEvent` detail queries concurrently with the existence check, scanning `UsageEvent` even on 404/cross-tenant IDs; (4) `app/api/projects/route.ts:9-12` issues an unbounded `prisma.project.findMany` without `take`.
- **源码/运行态证据**：src/server/summaries.ts:183, 201-205, 807-812; app/projects/[id]/page.tsx:26-59; app/devices/[id]/page.tsx:86-90; app/api/projects/route.ts:9-12; probe `reproduces S2-R1-09` shows `devA` (150 tokens, created first) precedes `devB` (15,000 tokens) in `getDeviceSummary` output.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts`
  - 观察结果：PASS (bug reproduced): `idxA < idxB` in `getDeviceSummary` even though `devB` has 100x more tokens than `devA`.
- **影响量化**：Devices render out of usage rank on `/` and `/devices`, project models render in arbitrary hash order, invalid IDs waste 7-11 queries, and `/api/projects` is unbounded.
- **修复方案**：
  - **摘要**：Preserve `totalTokens desc` order in `getDeviceSummary`, sort `getProjectDetail.byModel`, gate detail aggregates behind ownership check, and bound `/api/projects`.
  - **草案（Code / SQL / Index）**：// 1. In getDeviceSummaryImpl: seed `ids` from `rows` first, then `devices` (or sort output by totalTokens desc).
// 2. In getProjectDetail: add `orderBy: { _sum: { totalTokens: "desc" } }` on `byModel` (and `bySource`).
// 3. In app/projects/[id]/page.tsx & app/devices/[id]/page.tsx: await ownership lookup before launching heavy aggregate queries.
// 4. In app/api/projects/route.ts: add `take: 500` (or pagination).
  - **回归测试**：Assert `getDeviceSummary` orders by `totalTokens` descending, `getProjectDetail.byModel` is sorted descending, and `/api/projects` is bounded.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-64 [P2] app/page.tsx Suspense siblings trigger duplicate concurrent unstable_cache misses without React.cache(), and /api/summary fragments cache keys by omitting defaults （来源：S2-R2-06 (S2 R2)）

- **类别**：`performance`
- **证据位置**：`src/server/summaries.ts:99`、`src/server/summaries.ts:175`、`src/server/summaries.ts:697`、`src/server/summaries.ts:729`、`src/server/summaries.ts:982`、`src/server/summaries.ts:1065`、`src/server/summaries.ts:1121-1128`、`app/page.tsx:283`、`app/page.tsx:344`、`app/page.tsx:359`、`app/page.tsx:509-510`、`app/api/summary/route.ts:11-16`、`src/server/model-prices.ts:49-51`
- **触发路径**：GET / (app/page.tsx) on cold cache or after revalidateTag(MODEL_PRICES_CACHE_TAG), and GET /api/summary (app/api/summary/route.ts)
- **问题描述**：Next.js `unstable_cache` (node_modules/next/dist/server/web/spec-extension/unstable-cache.js:141-213) neither deduplicates concurrent cold cache misses (pendingRevalidates is only populated for stale-while-revalidate hits) nor caches nested `unstable_cache` calls (`isNestedUnstableCache = true` bypasses cache). In app/page.tsx, streaming Suspense siblings HeroSection, DailyUsageSection, DailyCostAndSourceSection, and SourcesGridSection concurrently invoke `getDailySummary(tenantId, range, tz)`, `getDailyCost(tenantId, range, tz)`, and `getDailyBySource(tenantId, range, tz)` twice each without `React.cache()` per-request deduplication, doubling cold-miss heavy SQL executions (6 scans instead of 3) and bypassing `getEffectivePrices()`'s `unstable_cache` inside every summary cache miss. Additionally, app/api/summary/route.ts omits default arguments (`getSummary(tenantId)` vs `getSummary(tenantId, "all")`), fragmenting `unstable_cache` keys via `JSON.stringify(args)`.
- **源码/运行态证据**：Static inspection of node_modules/next/dist/server/web/spec-extension/unstable-cache.js:82,131-143,166-213, app/page.tsx:283,344,359,509-510, src/server/summaries.ts:99,175,697,729,982,1065,1121-1128, and app/api/summary/route.ts:11-16.
- **复现方法与实测结果（`kind=static`）**：
  - 命令：`rg -n "getDailySummary|getDailyCost|getDailyBySource" app/page.tsx src/server/summaries.ts && sed -n '131,213p' node_modules/next/dist/server/web/spec-extension/unstable-cache.js`
  - 观察结果：Confirmed unstable-cache.js skips caching when isNestedUnstableCache=true (lines 132,141-143), lacks in-flight cold-miss dedup (lines 203-213), and keys on JSON.stringify(args) (line 82); app/page.tsx invokes getDailySummary, getDailyCost, getDailyBySource twice each concurrently across Suspense sections.
- **影响量化**：On every cold cache miss or tag invalidation, app/page.tsx executes getDailySummary, getDailyCost, and getDailyBySource twice concurrently (doubling full-user Seq Scan / external sort load), bypasses getEffectivePrices() cache inside summary wrappers, and duplicates cache entries between /api/summary and /.
- **修复方案**：
  - **摘要**：Wrap unstable_cache summary exports in React cache() with normalized default args to deduplicate concurrent SSR Suspense misses and avoid nested unstable_cache bypass
  - **草案（Code / SQL / Index）**：1. Wrap each exported unstable_cache summary/price helper in React's `cache()` (and normalize default arguments before calling unstable_cache so `getSummary(id)` and `getSummary(id, "all")` share one key). 2. Pass loaded effective prices or call `loadEffectivePrices()` / `cache(getEffectivePrices)` explicitly rather than relying on nested `unstable_cache`.
  - **回归测试**：Unit test verifying per-request deduplication wrapper calls underlying DB impl once when invoked concurrently with identical normalized arguments
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-65 [P2] POST /api/harness/report executes 157 sequential queries and rewrites 50 unchanged dispatchRuns inside Serializable Device-locked transaction （来源：S3-R1-01 (S3 R1)）

- **类别**：`performance`
- **证据位置**：`app/api/harness/report/route.ts:499-526`、`app/api/harness/report/route.ts:611-615`、`app/api/harness/report/route.ts:753-763`、`app/api/harness/report/route.ts:798-899`、`src/cli/harness-dispatch.ts:444-487`
- **触发路径**：POST /api/harness/report (60s agent sync tick)
- **问题描述**：On every 60s report tick, scanHarnessDispatchRuns resends the newest 50 run-meta files, and POST /api/harness/report runs the entire report ingestion inside a single Serializable transaction that locks Device (line 509) and DeviceToken (line 520) up front, unconditionally rewrites HarnessProject (line 611) and runs harnessGate.updateMany (line 754), then sequentially upserts all 50 HarnessDispatchRun rows (lines 798-835) and sequentially runs usageEvent.updateMany + usageEvent.upsert for each materialize run (lines 841-898). An identical zero-change repeat report with 50 codex dispatch runs executes 157 sequential Prisma operations and rewrites all 50 existing HarnessDispatchRun rows while holding the Device row lock in Serializable isolation, contending with heartbeat, relay, decisions, and enroll.
- **源码/运行态证据**：Probe S3-R1-01 measured 157 sequential Prisma tx calls in 121.6ms on local Postgres and confirmed all 50/50 unchanged HarnessDispatchRun rows had updatedAt bumped on an identical repeat report.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-report-amplification.probe.test.ts`
  - 观察结果：PASSED (4/4): [S3-R1-01 probe] { queryCount: 157, elapsedMs: 121.6, rewrittenRuns: 50 }
- **影响量化**：157 sequential queries and 51+ unconditional row rewrites per project per 60s tick under Serializable Device row lock; causes WAL/dead-tuple churn and P2034/lock contention across heartbeat, relay, decisions, and multi-project report ticks.
- **修复方案**：
  - **摘要**：Skip unchanged HarnessDispatchRun/UsageEvent rewrites via batch existence check and shorten Serializable Device lock hold time.
  - **草案（Code / SQL / Index）**：Pre-fetch existing runIds for (harnessProjectId, runId IN [...]) and existing UsageEvent sourceEventIds in two batch queries outside or at start of tx; skip HarnessDispatchRun upsert when run already exists with terminal outcome and unchanged fields (or use createMany({ skipDuplicates: true }) for immutable runs); move Device.lastSeenAt/DeviceToken.lastUsedAt lock scope or skip redundant HarnessProject/HarnessGate updates when state/gate is unchanged.
  - **回归测试**：Assert an identical repeat report with 50 existing dispatchRuns performs <=15 DB queries and 0 HarnessDispatchRun row rewrites.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The write amplification and 157 sequential Prisma operations inside a Serializable Device-locked transaction are real (`app/api/harness/report/route.ts:499-526,611-615,753-763,798-899`, `src/cli/harness-dispatch.ts:444-487`), rewriting 50 unchanged `HarnessDispatchRun` rows (`changedDispatchXmins: 50`) plus `HarnessProject`/`Device`/`DeviceToken` every 60s. However, it does not meet either P1 criterion in `BL-BACKEND-REVIEW-spec.md`: (1) no wrong results or high-probability race failures — `src/cli/agent.ts:200,228-231` single-flights `runHarnessSync` and `src/cli/harness.ts:340` reports projects sequentially before relay/decisions, so normal daemon overlap is at most 2-way (`heartbeat` + `report`), which `retrySerializableTransaction` (`MAX_SERIALIZABLE_ATTEMPTS = 3`) deterministically recovers (both 2-way and 4-way collision tests returned 100% HTTP 200); (2) no degradation with data growth or full-table scan on a hot path — `dispatchRuns` is capped at 50 client/server-side, `EXPLAIN (ANALYZE, BUFFERS)` confirms index scans (`0.040 ms` on `HarnessDispatchRun`, `0.235 ms` on `UsageEvent`, `0.627 ms` on `HarnessGate`), and warmed report latency is flat at `50` vs `2,050` historical runs (`134.4–208.4 ms` vs `110.7–136.8 ms`). Also `UsageEvent.upsert({ update: {} })` does not rewrite existing `UsageEvent` rows (`changedUsageXmins: 0`), though it still adds 100 no-op query round-trips. Therefore this is moderate performance waste and unnecessary lock-hold/WAL churn, matching P2.
  - 复核实测：1) Existing probe re-run: `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-report-amplification.probe.test.ts` -> PASSED (4/4), stdout: `[S3-R1-01 probe] { queryCount: 157, elapsedMs: 137.5, rewrittenRuns: 50 }`.
2) Independent falsification probe (`tests/evaluator/backend-review/falsify-s3-r1-01-check.probe.test.ts`) with same DB env -> PASSED (2/2):
   - `[falsify-s3r101 scale] { changedDispatchXmins: 50, changedUsageXmins: 0, times50: [ 158, 140.8, 208.4, 134.4, 148.9 ], times2050: [ 128.1, 117.4, 136.8, 110.7, 111.4 ] }` (50/50 HarnessDispatchRun rows rewritten; UsageEvent update:{} did not rewrite rows; latency stayed flat O(1) across 50 vs 2050 historical runs).
   - `[falsify-s3r101 concurrency] { p2034TwoWay: 2, twoWayResults: [ 200, 200, 200, 200, 200, 200 ], p2034FourWay: 4, fourWayStatuses: [ 200, 200, 200, 200 ] }` (2-way report+heartbeat and 4-way simultaneous report+report+heartbeat+decisions all succeeded with HTTP 200 via `retrySerializableTransaction` in `src/server/serializable-transaction.ts:14-21`).
3) `EXPLAIN (ANALYZE, BUFFERS)` on seeded 500k-row `backend_review` DB via `psql`:
   - `HarnessDispatchRun` lookup (`harnessProjectId`, `runId`): `Index Scan using "HarnessDispatchRun_harnessProjectId_runId_key"`, Execution Time `0.040 ms`.
   - `UsageEvent` lookup (`deviceId`, `source`, `sourceEventId`): `Index Scan using "UsageEvent_deviceId_source_sourceEventId_key"`, Execution Time `0.235 ms`.
   - `HarnessGate` lookup (`consumedAt IS NULL`): `Bitmap Index Scan on "HarnessGate_consumedAt_idx"`, Execution Time `0.627 ms`.
   - `Project` lookup (`userId`, `repoKey`): `Seq Scan` on 130 rows, Execution Time `0.108 ms`.
4) Client/daemon concurrency & bounds verified at HEAD: `src/cli/agent.ts:200,228-231` single-flights `runHarnessSync` (`harnessInFlight`); `src/cli/harness.ts:340` loops repos sequentially before relay/decisions; `src/cli/harness-dispatch.ts:16,468` caps `dispatchRuns` at 50 and `src/server/harness-mode-intent-api.ts:1171` enforces `<= 50`.
5) Default skip & clean tree: `npx vitest run tests/evaluator/backend-review/falsify-s3-r1-01-check.probe.test.ts` -> 1 skipped (2 skipped); `git -c core.filemode=false status` shows only untracked `tests/evaluator/backend-review/`.

### B-66 [P2] Full-table Parallel Seq Scan on UsageEvent in getPricingQueue and pricing/scan (unused _sum) （来源：S4-R1-01 (S4 R1)）

- **类别**：`performance`
- **证据位置**：`src/server/pricing/queue.ts:50-57`、`app/api/admin/pricing/scan/route.ts:24-31`、`app/admin/pricing/page.tsx:38`、`app/admin/pricing/pricing-actions.tsx:40,150`
- **触发路径**：GET /admin/pricing (via getPricingQueue) and POST /api/admin/pricing/scan
- **问题描述**：getPricingQueue() runs an uncached, unbounded global groupBy with SUM() across the entire UsageEvent table on every /admin/pricing render (including every router.refresh() after row actions or scan). Additionally, POST /api/admin/pricing/scan runs prisma.usageEvent.groupBy({ by: ['model'], _sum: { totalTokens: true } }) and discards _sum (reading only row.model), forcing a full Parallel Seq Scan instead of an Index Only Scan on UsageEvent_model_idx.
- **源码/运行态证据**：EXPLAIN (ANALYZE, BUFFERS) on the 503,239-row seeded backend_review DB: getPricingQueue() executes Parallel Seq Scan on "UsageEvent" reading 53,376 buffers (shared hit=13703 read=39673) in 248.394 ms; pricing/scan groupBy with unused _sum executes Parallel Seq Scan reading 53,376 buffers (shared hit=13799 read=39577) in 57.597 ms, whereas SELECT DISTINCT "model" uses Parallel Index Only Scan using "UsageEvent_model_idx" (Heap Fetches: 0) reading 542 buffers (shared hit=146 read=396) in 23.803 ms (~98x fewer buffers).
- **复现方法与实测结果（`kind=explain`）**：
  - 命令：`DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c 'EXPLAIN (ANALYZE, BUFFERS) SELECT "model", SUM("totalTokens"), SUM("inputTokens"), SUM("cachedInputTokens"), SUM("outputTokens") FROM "UsageEvent" GROUP BY "model"; EXPLAIN (ANALYZE, BUFFERS) SELECT "model", SUM("totalTokens") FROM "UsageEvent" GROUP BY "model"; EXPLAIN (ANALYZE, BUFFERS) SELECT DISTINCT "model" FROM "UsageEvent";'`
  - 观察结果：getPricingQueue groupBy: Parallel Seq Scan on "UsageEvent", Buffers: shared hit=13703 read=39673 (53,376), Execution Time: 248.394 ms. scan groupBy: Parallel Seq Scan, Buffers: shared hit=13799 read=39577 (53,376), Execution Time: 57.597 ms. SELECT DISTINCT "model": Parallel Index Only Scan using "UsageEvent_model_idx", Heap Fetches: 0, Buffers: shared hit=146 read=396 (542), Execution Time: 23.803 ms.
- **影响量化**：Every /admin/pricing page load and every approve/edit/reject/relookup/scan click triggers an uncached ~417 MB full-table scan across all tenants' UsageEvent rows (degrading linearly as UsageEvent grows), and pricing/scan performs ~98x more buffer I/O than necessary.
- **修复方案**：
  - **摘要**：Drop unused _sum in pricing/scan to enable Index Only Scan on UsageEvent_model_idx, and cache global volume aggregates in getPricingQueue().
  - **草案（Code / SQL / Index）**：In app/api/admin/pricing/scan/route.ts:24, replace groupBy({ by: ["model"], _sum: { totalTokens: true } }) with prisma.$queryRaw<Array<{ model: string | null }>>`SELECT DISTINCT "model" FROM "UsageEvent"`. In src/server/pricing/queue.ts:50-57, wrap the global UsageEvent groupBy volume query in unstable_cache with a 60s-300s revalidate TTL (or bounded time window / rollup) so admin button clicks triggering router.refresh() do not re-scan the entire UsageEvent table.
  - **回归测试**：Assert scan/route.ts uses distinct model query without _sum (verified via EXPLAIN Index Only Scan) and queue.ts caches global volume aggregates via unstable_cache invalidated on a TTL.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The technical defect is real and verified: getPricingQueue() runs an uncached global UsageEvent groupBy with SUM() on every /admin/pricing render and router.refresh() (~347 ms, 53,368 heap pages / 417 MB Parallel Seq Scan on 503k rows), and POST /api/admin/pricing/scan passes an unused _sum: { totalTokens: true } that forces a Parallel Seq Scan (~78-248 ms, 53,368 heap pages) instead of a Parallel Index Only Scan on UsageEvent_model_idx (~52 ms). However, P1 requires a full scan on a hot path ("EXPLAIN proves a full scan on a hot path"). Both /admin/pricing and /api/admin/pricing/scan are strictly admin-only (requireAdmin / authorizeAdminRequest), navbar linking uses prefetch={false} (src/components/navbar/index.tsx:138), and /admin/pricing has no AutoRefresh polling—queries execute only on manual admin navigation or manual button clicks. Per the spec rubric and repo precedent (docs/test-reports/frontend-code-review-2026-08-10.md F-13 and F-29, where uncached user-facing UsageEvent groupBy scans even with 30s AutoRefresh were rated P2), this is moderate waste on a low-frequency admin surface rather than a hot-path P1. Also note the "~98x fewer buffers" claim for Index Only Scan holds only when the table is vacuumed (Heap Fetches=0); with unvacuumed writes (observed live: n_dead_tup=7583, Heap Fetches=74782), PostgreSQL still hits shared buffers for visibility checks, though it still avoids reading/summing totalTokens across all rows.
  - 复核实测：Code verification at HEAD:
- src/server/pricing/queue.ts:50-57: getPricingQueue() runs uncached prisma.usageEvent.groupBy({ by: ["model"], _sum: { totalTokens: true, inputTokens: true, cachedInputTokens: true, outputTokens: true } }) without tenant/time bounds.
- app/api/admin/pricing/scan/route.ts:24-31: POST runs prisma.usageEvent.groupBy({ by: ["model"], _sum: { totalTokens: true } }) and discards _sum (line 29 reads only row.model).
- app/admin/pricing/page.tsx:10,37-38: export const dynamic = "force-dynamic"; calls await requireAdmin() then await getPricingQueue(). No <AutoRefresh /> is mounted.
- app/admin/pricing/pricing-actions.tsx:40,150: router.refresh() is called after row review actions and scan completion.
- src/components/navbar/index.tsx:137-138: Link to /admin/pricing is admin-only and sets prefetch={false}.
- app/models/[model]/page.tsx:154-157: Link to /admin/pricing is rendered only when isAdmin && price == null.

Observed command outputs:
1. Table/index stats via psql on backend_review (503,239+ seeded UsageEvent rows):
   Command: DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c 'SELECT pg_size_pretty(pg_relation_size('"'"'"UsageEvent"'"'"')) AS heap_size, pg_size_pretty(pg_indexes_size('"'"'"UsageEvent"'"'"')) AS indexes_size, pg_relation_size('"'"'"UsageEvent"'"'"') / 8192 AS heap_pages, pg_relation_size('"'"'"UsageEvent_model_idx"'"'"') / 8192 AS model_idx_pages, (SELECT count(*) FROM "UsageEvent") AS total_rows, (SELECT count(*) FROM "ModelPrice") AS model_price_rows;'
   Output: heap_size=417 MB, indexes_size=402 MB, heap_pages=53368, model_idx_pages=445, total_rows=503239, model_price_rows=36.

2. EXPLAIN (ANALYZE, BUFFERS) on exact Prisma SQL queries:
   Command: DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c 'EXPLAIN (ANALYZE, BUFFERS) SELECT "model", SUM("totalTokens"), SUM("inputTokens"), SUM("cachedInputTokens"), SUM("outputTokens") FROM "UsageEvent" GROUP BY "model"; ...' and exact Prisma SQL with WHERE 1=1 ... OFFSET 0:
   - getPricingQueue query: Parallel Seq Scan on "UsageEvent", Buffers: shared hit=27564 read=25820 (53,384), Execution Time: 346.974 ms.
   - scan/route.ts query (with _sum totalTokens): Parallel Seq Scan on "UsageEvent", Buffers: shared hit=27670 read=25714 (53,384), Execution Time: 248.160 ms (cold) / 77.835 ms (warm).
   - groupBy({ by: ["model"] }) without _sum: Parallel Index Only Scan using "UsageEvent_model_idx" on "UsageEvent", Execution Time: 51.922 ms / 53.627 ms (106.893 ms for SELECT DISTINCT "model"). Note: with n_dead_tup=7583 from concurrent probes since last_vacuum, Heap Fetches was 64,309-74,782 (Buffers: shared hit=54950), whereas right after VACUUM (Heap Fetches=0) only the ~445 index pages + visibility map (~542 buffers) are read.

3. Independent vitest probe (tests/evaluator/backend-review/falsify-s4-r1-01-pricing-scan.probe.test.ts):
   - Command (with DB): BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s4-r1-01-pricing-scan.probe.test.ts
     Output: Test Files 1 passed (1), Tests 2 passed (2) (672ms + 591ms). Verified getPricingQueue() calls prisma.usageEvent.groupBy twice across consecutive calls (uncached) hitting Seq Scan >50,000 blocks, and scanPost({ dryRun: true }) passes unused _sum: { totalTokens: true } forcing Seq Scan instead of Index Only Scan on UsageEvent_model_idx.
   - Command (default env, no BACKEND_REVIEW_DB_URL): npx vitest run tests/evaluator/backend-review/falsify-s4-r1-01-pricing-scan.probe.test.ts
     Output: Test Files 1 skipped (1), Tests 2 skipped (2).
   - Command: npx tsc --noEmit -p . -> exit code 0.

### B-67 [P2] Unbounded UsageEvent full scans and unchunked $transaction in POST /api/admin/cleanup-claude-legacy （来源：S4-R1-07 (S4 R1)）

- **类别**：`performance`
- **证据位置**：`app/api/admin/cleanup-claude-legacy/route.ts:9,14-27,46-54`、`src/server/cleanup.ts:19-64`
- **触发路径**：POST /api/admin/cleanup-claude-legacy
- **问题描述**：POST /api/admin/cleanup-claude-legacy runs two unbounded cross-tenant queries on UsageEvent filtering source='claude-code' and sourceEventId LIKE 'claude:%' / 'claude-legacy:%' without an index on (source, sourceEventId) or pagination, then executes all updates and a single deleteMany({ where: { id: { in: plan.toDelete } } }) inside one prisma.$transaction([...]), risking memory bloat, transaction timeout, and Postgres bind-parameter overflow at scale. Also gates only on legacy ADMIN_TOKEN (isAdminAuthorized) rather than authorizeAdminRequest.
- **源码/运行态证据**：EXPLAIN (ANALYZE, BUFFERS) on the 503,239-row seeded backend_review DB for SELECT id, "deviceId", "sessionId", "totalTokens", "sourceEventId" FROM "UsageEvent" WHERE source = 'claude-code' AND "sourceEventId" LIKE 'claude:%': Parallel Seq Scan on "UsageEvent", Buffers: shared hit=13879 read=39481 (53,360 buffers per query = 106,720 buffers for both queries), Execution Time: 37.955 ms.
- **复现方法与实测结果（`kind=explain`）**：
  - 命令：`DOCKER_HOST=unix:///Users/yixingzhou/.colima/tokenizer-homepage-repair-20261025/docker.sock docker exec backend-review-pg psql -U review -d backend_review -c 'EXPLAIN (ANALYZE, BUFFERS) SELECT id, "deviceId", "sessionId", "totalTokens", "sourceEventId" FROM "UsageEvent" WHERE source = '\''claude-code'\'' AND "sourceEventId" LIKE '\''claude:%'\'';'`
  - 观察结果：Parallel Seq Scan on "UsageEvent", Buffers: shared hit=13879 read=39481 (53,360 blocks per query), Execution Time: 37.955 ms.
- **影响量化**：Every dry-run or execution scans the entire UsageEvent table twice (~834 MB buffer reads on 503k rows), and large cleanups risk OOM, long row locks, or bind-parameter failure in a single unchunked transaction.
- **修复方案**：
  - **摘要**：Chunk cleanup-claude-legacy queries and mutations into bounded batches (and optionally index legacy sourceEventId prefix).
  - **草案（Code / SQL / Index）**：Process legacy cleanup in bounded chunks (e.g., per-deviceId or cursor batches of <= 1,000 rows for update/deleteMany) instead of one unbounded $transaction([...]), optionally add a partial text_pattern_ops index on UsageEvent("sourceEventId" text_pattern_ops) WHERE source = 'claude-code', and switch auth to authorizeAdminRequest(request) if web admins should be permitted.
  - **回归测试**：Add integration test exercising cleanup-claude-legacy across >1 chunk (e.g. chunk size 500) and verifying admin session authorization if switched to authorizeAdminRequest.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-68 [P2] UsageEvent.rawJson unpruned bloat and unprojected SELECT * over-fetching across read paths （来源：S5-R1-05 (S5 R1)）

- **类别**：`performance`
- **证据位置**：`prisma/schema.prisma:211`、`src/server/ingest.ts:253-256`、`app/events/page.tsx:39-45`、`app/api/events/route.ts:11-17`、`src/server/summaries.ts:255`、`src/server/summaries.ts:413`、`src/server/summaries.ts:800`
- **触发路径**：GET /events, GET /api/events, /devices/[id], /models/[model], /projects/[id]
- **问题描述**：UsageEvent.rawJson is persisted on every ingested event (~141 MB / 34% of the 417 MB table in synthetic data, and up to 5-15 KB per Claude tool-use row in production per src/cli/sync.ts:24) with zero retention/pruning and zero runtime readers. Despite no UI or summary code reading rawJson, five runtime findMany queries (app/events/page.tsx:39, app/api/events/route.ts:11, and src/server/summaries.ts:255,413,800) omit select, pulling full rawJson payloads from PostgreSQL on every render, and GET /api/events serializes up to 500 rawJson blobs into the HTTP response.
- **源码/运行态证据**：Probe S5-R1-05 measured >500k rows with non-null rawJson totaling >100 MB (exact psql sum: 141 MB across 503,239 rows) and verified via source inspection that events/page.tsx, api/events/route.ts, and summaries.ts detail queries call prisma.usageEvent.findMany without select.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-05"`
  - 观察结果：PASS: confirmed >100 MB rawJson in UsageEvent and missing select projection across all 5 findMany sites.
- **影响量化**：Unbounded database/TOAST storage bloat and unnecessary I/O + wire serialization (and raw payload exposure on GET /api/events) on every detail/events query.
- **修复方案**：
  - **摘要**：Exclude rawJson from all runtime findMany queries via explicit select and add a retention policy to null out old UsageEvent.rawJson payloads.
  - **草案（Code / SQL / Index）**：1) Add explicit select clauses omitting rawJson on app/events/page.tsx, app/api/events/route.ts, and src/server/summaries.ts (getDeviceDetail, getModelDetail, getProjectDetail). 2) Add a retention/nullification sweep setting UsageEvent.rawJson = NULL after e.g. 30 days (or stop persisting rawJson for parsers whose canonical fields are already extracted).
  - **回归测试**：Add unit/integration test asserting /api/events and detail queries do not return rawJson and use explicit column select.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-69 [P2] Unindexed SET NULL foreign keys (QuotaSnapshot.capturedBy, HarnessProject.projectId) cause full Seq Scan on delete （来源：S5-R1-06 (S5 R1)）

- **类别**：`performance`
- **证据位置**：`prisma/schema.prisma:245-250`、`prisma/schema.prisma:316`、`prisma/schema.prisma:341`
- **触发路径**：DELETE FROM "Device" or DELETE FROM "Project" (including User cascade deletes)
- **问题描述**：Two nullable FK columns with ON DELETE SET NULL lack indexes: QuotaSnapshot.capturedBy -> Device(id) and HarnessProject.projectId -> Project(id). Deleting a Device forces PostgreSQL's FK trigger (QuotaSnapshot_capturedBy_fkey) to execute a full Sequential Scan across all 124k+ QuotaSnapshot rows, alongside synchronous ON DELETE CASCADE of up to hundreds of thousands of UsageEvent rows across 14 indexes in one transaction.
- **源码/运行态证据**：Probe S5-R1-06 ran EXPLAIN (ANALYZE, BUFFERS) DELETE FROM "Device" on backend_review, confirming Trigger for constraint QuotaSnapshot_capturedBy_fkey and Seq Scan on QuotaSnapshot, and confirmed zero indexes covering QuotaSnapshot.capturedBy or HarnessProject.projectId in pg_indexes.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-06"`
  - 观察结果：PASS: EXPLAIN DELETE confirmed QuotaSnapshot_capturedBy_fkey trigger and pg_indexes confirmed both FK columns are unindexed.
- **影响量化**：Deleting a Device or Project triggers full table scans on QuotaSnapshot (growing unbounded) and long-held cascade locks if User/Device deletion is invoked.
- **修复方案**：
  - **摘要**：Add partial indexes on QuotaSnapshot(capturedBy) and HarnessProject(projectId) CONCURRENTLY to eliminate Seq Scans on parent delete.
  - **草案（Code / SQL / Index）**：CREATE INDEX CONCURRENTLY "QuotaSnapshot_capturedBy_idx" ON "QuotaSnapshot" ("capturedBy") WHERE "capturedBy" IS NOT NULL; CREATE INDEX CONCURRENTLY "HarnessProject_projectId_idx" ON "HarnessProject" ("projectId") WHERE "projectId" IS NOT NULL; (and chunk cascade deletes before deleting Device/User if deletion endpoints are added).
  - **回归测试**：Verify pg_indexes includes indexes on QuotaSnapshot(capturedBy) and HarnessProject(projectId) and EXPLAIN DELETE FROM Device uses an index scan for QuotaSnapshot_capturedBy_fkey.
  - **需数据库迁移**：`是` | **需协议变更**：`否` | **预估工作量**：`S`

### B-70 [P2] Redundant per-tick harness scanning reads all run-meta files, spawns 50+ git cat-file calls, and invokes tool-catalog up to 3x per repo （来源：S6a-R1-08 (S6a R1)）

- **类别**：`performance`
- **证据位置**：`src/cli/harness.ts:215`、`src/cli/harness.ts:273`、`src/cli/harness.ts:279`、`src/cli/harness.ts:332`、`src/cli/harness.ts:425`、`src/cli/harness.ts:537`、`src/cli/harness.ts:640`、`src/cli/harness-modes.ts:190`、`src/cli/harness-modes.ts:417`、`src/cli/harness-mode-intents.ts:226`、`src/cli/harness-mode-intents.ts:493`、`src/cli/harness-mode-intents.ts:515`、`src/cli/harness-mode-intents.ts:551`、`src/cli/harness-dispatch.ts:391`、`src/cli/harness-dispatch.ts:460-485`
- **触发路径**：`runAgent` (`tick` -> `runHarnessSync`) / `tokenizer harness` -> `reportHarnessState` -> `buildReport`
- **问题描述**：Each 60s `runHarnessSync()` tick performs redundant synchronous scanning and subprocess spawns per harness repository: (1) `discoverHarnessRepos()` is invoked 2–4 times per `runHarnessSync` (`harness.ts:640,332,425,537`); (2) `buildReport()` -> `buildModeSnapshot()` + `readModeDefaultsReportSummary()` triggers `readDispatchToolInventory`/`readDispatchToolCatalog` up to 3 times per repo when `harness.json` has `mode_defaults` (even after `/plan` consumed it, because `readPendingModeDefaults` runs `readValidatedDefaults` before checking `consumedModeIntentId`), which invokes `execFileSync("/usr/bin/python3", ["-I", ... "catalog-attest"])` each time when a VM subagent bridge is configured; and (3) `scanHarnessDispatchRuns()` (`harness-dispatch.ts:460-485`) opens/reads/validates EVERY `run-meta-*.json` file in `.harness-dispatch/` and sorts on every loop iteration before capping at 50, then runs `execFileSync("git", ["cat-file", "-t", sha])` 50 times and hashes up to 50 artifact files (<=2 MB each) with zero caching across ticks.
- **源码/运行态证据**：`src/cli/harness.ts:215,273,279,332,425,537,640`, `src/cli/harness-modes.ts:190,417`, `src/cli/harness-mode-intents.ts:226,493,515,551`, `src/cli/harness-dispatch.ts:391,460-485`. Probe `s6a-r1-harness-relay-and-scan.probe.test.ts` on a single repo with `mode_defaults` + 60 `run-meta-*.json` files verified `.agents-registry.json` was read >=4 times, all 60 `run-meta-*.json` files were opened/read despite `MAX_RUN_META_FILES=50`, and `git cat-file -t` was spawned 50 times per `buildReport` call (100 times across 2 consecutive calls).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-harness-relay-and-scan.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-08): `.agents-registry.json` read >=4 times, 60/60 `run-meta-*.json` files opened, and 50 `git cat-file -t` spawns executed per `buildReport()` call (100 over 2 calls).
- **影响量化**：Substantial synchronous CPU, disk I/O, and subprocess spawn overhead (50+ `git` + up to 3 `python3` invocations per repo) every 60s on the daemon main thread, stalling event-loop timers on machines with multiple harness projects or accumulated `.harness-dispatch` history.
- **修复方案**：
  - **摘要**：Reuse `discoverHarnessRepos` result within `runHarnessSync`, compute `readDispatchToolInventory` once per `buildReport`, `statSync` before reading top-50 `run-meta-*` files, and cache immutable `commitExists`/`run-meta` summaries across ticks.
  - **草案（Code / SQL / Index）**：// 1. Pass pre-discovered repos into reportHarnessState/applyHarnessModeIntents/applyHarnessDecisions.\n// 2. Check consumedModeIntentId before readValidatedDefaults in readPendingModeDefaults, and share catalog across buildReport.\n// 3. In scanHarnessDispatchRuns: statSync(path).mtimeMs first -> sort -> slice(0, 50) -> readStableRegularFile only top 50, plus cache commitExists(repoPath, sha) & immutable run-meta summaries by (path, mtimeMs, size).
  - **回归测试**：Update `reproduces S6a-R1-08` in `tests/evaluator/backend-review/s6a-r1-harness-relay-and-scan.probe.test.ts` to assert single `readDispatchToolInventory` per `buildReport`, only top-50 `run-meta-*` files opened after `statSync` sort, and `commitExists` / parsed `run-meta` memoized across ticks.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-71 [P2] runConfiguredProviders executes quota providers sequentially, accumulating up to 45s timeout latency （来源：S6b-R1-06 (S6b R1)）

- **类别**：`performance`
- **证据位置**：`src/quota/registry.ts:23-47`、`src/quota/run.ts:15`、`src/cli/agent.ts:94`
- **触发路径**：tokenizer agent daemon tick / runOnce() -> runQuotaRefresh() -> runConfiguredProviders()
- **问题描述**：`runConfiguredProviders` (`src/quota/registry.ts:23-47`) loops through `providers` sequentially (`for (const provider of providers) { await provider.isConfigured(); await provider.fetch(); }`). With 4 providers (`codex-chatgpt` 10s timeout, `antigravity` 15s subprocess timeout, `grok-build` 10s timeout, `cursor` 10s timeout), worst-case provider scraping latency sums to 45 seconds (plus 30s `syncQuotaSnapshots` = 75s). Because `runOnce()` (`src/cli/agent.ts:94`) awaits `runQuotaRefresh(config)` while holding `syncing = true`, slow/unreachable quota providers stall the usage/harness sync loop.
- **源码/运行态证据**：Probe `reproduces S6b-R1-06` runs 4 mock providers each taking 60ms through `runConfiguredProviders`: execution order is strictly serialized (`p1:start, p1:end, p2:start, p2:end, ...`) and total elapsed time is >= 210ms (~4x single provider latency).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-quota.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-06): strictly sequential start/end order and elapsedMs >= 210ms for 4 x 60ms providers.
- **影响量化**：Quota refresh stalls up to 45s instead of 15s when multiple providers time out (e.g., offline or blocked upstream), delaying `runOnce()` completion and subsequent daemon syncs.
- **修复方案**：
  - **摘要**：Execute quota providers concurrently via `Promise.allSettled` in `runConfiguredProviders` to bound worst-case scrape latency to max(provider timeout).
  - **草案（Code / SQL / Index）**：Run configured checks and fetches concurrently using `Promise.allSettled(providers.map(async (provider) => { ... }))`, then merge `snapshots` and `errors` deterministically in provider order.
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-quota.probe.test.ts (assert concurrent execution and total time < 2 * delayMs)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-72 [P2] POST /api/usage/events/batch throws 500 on invalid JSON and enforces no payload or event-count limits （来源：S1-R1-02 (S1 R1)）

- **类别**：`reliability`
- **证据位置**：`app/api/usage/events/batch/route.ts:14-18`、`src/server/ingest.ts:17-26`、`src/server/ingest.ts:172-179`
- **触发路径**：POST /api/usage/events/batch
- **问题描述**：POST /api/usage/events/batch awaits request.json() without a parse error handler (returning an unhandled 500 instead of 400 on malformed JSON, unlike app/api/quota/snapshots/batch/route.ts:27) and enforces no request body byte limit, events array length cap, or rawJson size/nesting cap. An authenticated device can submit arbitrarily large batches or deeply nested rawJson, amplifying memory usage, single-transaction DB work, and downstream ModelPrice lookup loops.
- **源码/运行态证据**：Real-Postgres probe S1-R1-02 passed: sending '{not-json' to POST /api/usage/events/batch threw SyntaxError instead of returning 400, and sending 500 events in a single batch succeeded with HTTP 200 (received: 500, inserted: 500).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts`
  - 观察结果：Passed reproduces S1-R1-02: invalid JSON rejected with SyntaxError; 500-event batch accepted with status 200
- **影响量化**：Malformed client bodies trigger 500s instead of 400s, and oversized batches can exhaust Next.js route memory or hold DB/pricing resources excessively.
- **修复方案**：
  - **摘要**：Return 400 on malformed JSON and enforce bounded request body size, event count limit, and rawJson depth/size limits on POST /api/usage/events/batch.
  - **草案（Code / SQL / Index）**：Use bounded JSON body reader (matching readBoundedJson in app/api/harness/report/route.ts, e.g. 2 MiB max), return 400 on invalid JSON, and enforce a max batch length (e.g. MAX_USAGE_BATCH_EVENTS = 200 or 500) plus a bounded recursion depth/byte cap on rawJson.
  - **回归测试**：Flip S1-R1-02 probe to assert 400 on malformed JSON and 413/400 when events.length or body size exceeds bounds.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-73 [P2] ingestUsageEvents commits Device.lastSyncAt before batch ingestion succeeds and ensureDevice lacks monotonic reporter guards （来源：S1-R2-02 (S1 R2)）

- **类别**：`reliability`
- **证据位置**：`src/server/ingest.ts:113-143`、`src/server/ingest.ts:172-191`、`app/api/usage/events/batch/route.ts:22`、`app/devices/[id]/page.tsx:147`
- **触发路径**：POST /api/usage/events/batch -> ingestUsageEvents -> ensureDevice
- **问题描述**：ingestUsageEvents calls ensureDevice (src/server/ingest.ts:141) and deviceToken.update({ lastUsedAt: now }) (:142) before toRow() validation/mapping, usageEvent.createMany(), and correctStaleDuplicates(). When any event in the batch throws during toRow() or createMany() (returning HTTP 500 with 0 events inserted and leaving the agent's queue.jsonl undrained), Device.lastSyncAt and DeviceToken.lastUsedAt have already committed with the current timestamp. Additionally, ensureDevice (:113-135) unconditionally overwrites Device.name, hostname, platform, metadata, lastSeenAt, and lastSyncAt without any reporter version check (unlike /api/devices/heartbeat at AGENT_FEATURE_VERSION=9), allowing an orphaned pre-upgrade daemon to overwrite newer device metadata and advance lastSyncAt on failed batches.
- **源码/运行态证据**：Probe tests/evaluator/backend-review/s1-r2-ingest-edge-cases.probe.test.ts ('reproduces S1-R2-02') posted a failing batch (invalid occurredAt) from a legacy daemon payload (name='Orphaned Legacy Daemon', agentFeatureVersion=1) against a device initialized at agentFeatureVersion=9 with sentinel lastSyncAt/lastUsedAt=2026-11-01T00:00:00Z. POST /api/usage/events/batch threw and inserted 0 UsageEvent rows, yet Device.lastSyncAt and DeviceToken.lastUsedAt advanced past the sentinel and Device.name/hostname/platform were overwritten to the stale daemon's values.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r2-ingest-edge-cases.probe.test.ts`
  - 观察结果：PASS (reproduces S1-R2-02 passed in 908ms run; 2/2 tests passed)
- **影响量化**：Failed or poison-pill batches that return 500 and stall queue drainage still advance Device.lastSyncAt on every retry, falsely showing 'Last sync: just now' on /devices/[id] while events are missing; orphaned legacy daemons can also overwrite current Device metadata on every sync attempt.
- **修复方案**：
  - **摘要**：Defer Device.lastSyncAt advancement until row mapping and batch insert succeed, and gate Device metadata overwrites in ensureDevice on monotonic reporter capability.
  - **草案（Code / SQL / Index）**：1) Build rows via safeEvents.map(toRow) and perform usageEvent.createMany (plus correctStaleDuplicates) BEFORE updating Device.lastSyncAt (or wrap lastSyncAt update after createMany succeeds). 2) In ensureDevice, apply the same monotonic agentFeatureVersion/agentReleaseVersion guard as app/api/devices/heartbeat/route.ts before mutating Device name/hostname/platform/metadata, and only touch lastSeenAt/lastSyncAt when accepted or after batch persistence succeeds.
  - **回归测试**：Assert in tests/evaluator/backend-review/s1-r2-ingest-edge-cases.probe.test.ts (flipped) that a failed batch leaves Device.lastSyncAt unchanged and an older agentFeatureVersion does not overwrite Device name/hostname/platform/metadata.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-74 [P2] Harness API string validators allow U+0000 NUL bytes, causing unhandled Postgres 22021 errors on report ingestion （来源：S3-R1-06 (S3 R1)）

- **类别**：`reliability`
- **证据位置**：`src/server/harness-mode-intent-api.ts:138-145`、`src/server/harness-mode-intent-api.ts:194-227`、`app/api/harness/report/route.ts:486`
- **触发路径**：POST /api/harness/report
- **问题描述**：Unlike src/server/ingest.ts (which strips U+0000 bytes), boundedString and safePersistedSummary in src/server/harness-mode-intent-api.ts do not reject or strip NUL bytes (\u0000). Any NUL byte in report fields (e.g. name, gate.detail, lastHalt.detail, dispatchRuns[].agentId) passes validation and triggers Postgres error 22021 ('invalid byte sequence for encoding UTF8: 0x00'), returning 500 and wedging every subsequent 60s report for that repo.
- **源码/运行态证据**：Probe S3-R1-06 sent name='probe\u0000repo' and lastHalt.detail='err\u0000detail' to POST /api/harness/report, passed input validation, and crashed at prisma.harnessProject.upsert with PostgresError 22021 (0x00).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-report-amplification.probe.test.ts`
  - 观察结果：PASSED (4/4): S3-R1-06 triggered PostgresError 22021 invalid byte sequence 0x00 inside prisma.harnessProject.upsert
- **影响量化**：Any U+0000 byte in harness report metadata causes repeated unhandled 500 failures on every 60s sync cycle.
- **修复方案**：
  - **摘要**：Reject U+0000 NUL bytes in boundedString and safePersistedSummary before Postgres writes.
  - **草案（Code / SQL / Index）**：Reject value.includes('\u0000') in boundedString and safePersistedSummary in src/server/harness-mode-intent-api.ts (returning 400 via HarnessApiInputError).
  - **回归测试**：Assert NUL bytes in report fields are rejected with 400 invalid_string/sensitive_summary_data instead of crashing Postgres with 500.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-75 [P2] GET /api/harness/mode-intents/relay can exceed Agent's 64KB MAX_RELAY_BYTES while already marking intents relayed （来源：S3-R1-07 (S3 R1)）

- **类别**：`reliability`
- **证据位置**：`app/api/harness/mode-intents/relay/route.ts:42-75`、`src/cli/harness-mode-intents.ts:20`、`src/cli/harness-mode-intents.ts:136-144`
- **触发路径**：GET /api/harness/mode-intents/relay -> Agent applyHarnessModeIntents
- **问题描述**：GET /api/harness/mode-intents/relay returns up to take: 50 active intents across all projects on a device with no byte-size cap and transitions issued rows to relayed before responding, whereas the Agent parser (parseModeIntentRelayResponse) enforces MAX_RELAY_BYTES = 64KB on the entire response. When ~35-50 intents with wake_interval_s/role_bindings exceed 64KB, the Agent rejects the entire relay response ('relay_response_too_large') and wedges all mode-intent delivery on that device.
- **源码/运行态证据**：Probe S3-R1-07 created 50 issued intents with 30 wake_interval_s keys each, called GET /api/harness/mode-intents/relay (200 OK, >64KB), observed all 50 rows flipped to status='relayed', and confirmed parseModeIntentRelayResponse threw 'relay_response_too_large'.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-control-plane-races.probe.test.ts`
  - 观察结果：PASSED (5/5): S3-R1-07 verified >64KB relay response, 50/50 rows flipped to relayed, and parseModeIntentRelayResponse threw relay_response_too_large
- **影响量化**：At >~35-50 concurrent active intents on one device, mode-intent relay fails completely across all projects until intents expire.
- **修复方案**：
  - **摘要**：Bound GET /api/harness/mode-intents/relay response size below the Agent 64KB ceiling and mark only emitted rows relayed.
  - **草案（Code / SQL / Index）**：In GET /api/harness/mode-intents/relay, accumulate serialized intents up to a safe response byte budget (e.g. 48KB, leaving headroom under Agent's 64KB MAX_RELAY_BYTES) and only mark those returned rows' issuedIds as relayed.
  - **回归测试**：Assert GET /api/harness/mode-intents/relay never emits >60KB (or <=50KB) in one response and only marks actually returned rows as relayed.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-76 [P2] notifyPendingGate silently swallows Resend errors without logging and blocks report responses up to 8s on failure （来源：S3-R1-08 (S3 R1)）

- **类别**：`reliability`
- **证据位置**：`src/server/harness-gate-notify.ts:104-129`、`app/api/harness/report/route.ts:913-920`
- **触发路径**：POST /api/harness/report -> notifyPendingGate
- **问题描述**：notifyPendingGate catches all errors (Resend HTTP 4xx/5xx, AbortSignal.timeout 8s, network errors) in a bare catch {} block without logging, making gate email outages invisible; additionally, POST /api/harness/report awaits notifyPendingGate synchronously, so when Resend stalls/fails and resets notifiedAt to null, every 60s report with a pending gate repeats an up-to-8s stall.
- **源码/运行态证据**：Probe S3-R1-08 mocked Resend HTTP 500, called notifyPendingGate, and confirmed console.error and console.warn had 0 calls while notifiedAt was reset to null.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s3-r1-control-plane-races.probe.test.ts`
  - 观察结果：PASSED (5/5): S3-R1-08 verified HTTP 500 swallowed with 0 console.error/warn calls and notifiedAt reset to null
- **影响量化**：Gate email delivery failures go completely unlogged and degraded Resend connectivity adds up to 8s latency per pending gate per 60s report tick.
- **修复方案**：
  - **摘要**：Log Resend notification failures in notifyPendingGate and avoid blocking report HTTP responses on 8s Resend timeouts.
  - **草案（Code / SQL / Index）**：Log sanitized failure context (status/error name, gateId) via console.warn in notifyPendingGate's catch block; optionally schedule notifyPendingGate via Next.js after() or bounded background promise so Resend 8s stalls do not delay report 200 responses.
  - **回归测试**：Assert Resend delivery failures log a structured warning/error (without secrets/PII) and reset notifiedAt.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-77 [P2] POST /api/harness/report never consumes relayed gate G1 when replaced by gate G2, causing perpetual gate_mismatch loop （来源：S3-R2-02 (S3 R2)）

- **类别**：`reliability`
- **证据位置**：`app/api/harness/report/route.ts:713-763`、`app/api/harness/decisions/route.ts:32-42`、`src/cli/harness.ts:578-581`
- **触发路径**：POST /api/harness/report (with new gate.id) -> GET /api/harness/decisions
- **问题描述**：POST /api/harness/report only marks relayed gates as consumedAt: now in the else branch when report.gate is null (app/api/harness/report/route.ts:753-763). When a relayed gate G1 (relayedAt !== null, consumedAt === null) is replaced locally by a different gate G2 (report.gate.id === 'gate-2') without an intervening gate:null report, POST /api/harness/report executes the if (gate) branch for G2 and never sets consumedAt on G1. Consequently, GET /api/harness/decisions continues returning G1 on every tick while G2 is pending, causing applyHarnessDecisions (src/cli/harness.ts:578-581) to emit gate_mismatch and degrade Device.harnessSyncStatus to degraded/failed, while GET /api/harness/gates and /harness still display G1 as an unconsumed decided gate.
- **源码/运行态证据**：Probe tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts ('reproduces S3-R2-02'): after raising, approving, and relaying 'gate-1', reporting 'gate-2' leaves gate-1 with relayedAt != null and consumedAt = null, and GET /api/harness/decisions continues returning gate-1.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run --no-file-parallelism tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts`
  - 观察结果：2 passed (2): reproduces S3-R2-02 passed, confirming gate-1 remains consumedAt=null and is still returned by GET /api/harness/decisions after gate-2 is reported.
- **影响量化**：Every 60s sync tick emits gate_mismatch and degrades device harnessSyncStatus while G2 awaits approval; /harness UI shows stale decided gate G1; >=50 orphaned relayed gates on a device starve GET /api/harness/decisions (take: 50).
- **修复方案**：
  - **摘要**：Mark previously relayed unconsumed gates on the same project as consumed when a different gateId is reported as pending_gate.
  - **草案（Code / SQL / Index）**：In app/api/harness/report/route.ts inside the `if (gate)` branch, after upserting/resetting `gate.id`, mark any other relayed unconsumed gates on the same project as consumed: `await tx.harnessGate.updateMany({ where: { userId: token.userId, harnessProjectId: project.id, gateId: { not: gate.id }, consumedAt: null, relayedAt: { not: null } }, data: { consumedAt: now } });`.
  - **回归测试**：Flip tests/evaluator/backend-review/s3-r2-gate-lifecycle.probe.test.ts S3-R2-02 test to assert gate-1 has consumedAt != null once gate-2 is reported and GET /api/harness/decisions no longer returns gate-1.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-78 [P2] Pricing lookup lacks concurrency deduplication and updatedAt fencing against stale overwrites （来源：S4-R1-05 (S4 R1)）

- **类别**：`reliability`
- **证据位置**：`src/server/pricing/lookup.ts:22-56,68-113`、`src/server/pricing/trigger.ts:18-26`、`app/api/admin/pricing/review/route.ts:56-59`
- **触发路径**：Concurrent POST /api/usage/events/batch, POST /api/admin/pricing/scan, and POST /api/admin/pricing/review (relookup)
- **问题描述**：runPriceLookups() has no in-flight deduplication/lock and updateIfPending() only checks status IN ('detected', 'failed') without generation/updatedAt fencing. Concurrent triggers (e.g. parallel uploads, double-clicked Scan, or relookup) download both external catalogs and call the LLM multiple times for the same key. Furthermore, if an admin runs edit -> relookup (resetting status to 'detected') while an earlier slow lookup is still in flight, the older lookup's stale result satisfies status IN ('detected', 'failed') and overwrites the row.
- **源码/运行态证据**：Probe S4-R1-05 passed against PostgreSQL: overlapping runPriceLookups([modelKey]) calls made 4 catalog fetches and 2 LLM calls for the same key; after resetting the row via approved -> detected while lookup 1 was awaiting LLM, lookup 1 resolved and overwrote ModelPrice to status='pending_review', input=1.23.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-05): catalogFetchCount=4, llmCallCount=2, and stale lookup 1 overwrote post-relookup ModelPrice row to input=1.23.
- **影响量化**：Redundant multi-MB catalog downloads and duplicate paid LLM calls under concurrent triggers; stale lookup responses can overwrite rows reset by an admin relookup.
- **修复方案**：
  - **摘要**：Deduplicate concurrent runPriceLookups calls and fence updateIfPending with updatedAt so stale in-flight lookups cannot overwrite a newer relookup.
  - **草案（Code / SQL / Index）**：Add an in-process single-flight/queue coordinator keyed by modelKey (or Postgres advisory lock / 'looking_up' claim state), and read { modelKey, updatedAt } in lookup.ts:44 so updateIfPending includes updatedAt: expectedUpdatedAt in its WHERE clause.
  - **回归测试**：Probe/unit test verifying single-flight deduplication of concurrent lookups and rejection of stale writes after a concurrent relookup bumps updatedAt.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-79 [P2] Malformed JSON / field types cause unhandled 500s in enroll/admin routes, and admin/login omits Secure cookie flag behind TLS proxy （来源：S4-R1-08 (S4 R1)）

- **类别**：`reliability`
- **证据位置**：`app/api/devices/enroll/route.ts:17-31`、`app/api/admin/login/route.ts:9-21`、`app/api/admin/enrollment-tokens/route.ts:20-23`、`app/api/admin/pricing/review/route.ts:22-25`、`app/api/admin/pricing/scan/route.ts:20-21`、`app/api/admin/cleanup-claude-legacy/route.ts:11-12`
- **触发路径**：POST /api/devices/enroll, POST /api/admin/login, POST /api/admin/enrollment-tokens, POST /api/admin/pricing/review, POST /api/admin/pricing/scan, POST /api/admin/cleanup-claude-legacy
- **问题描述**：Enroll and admin routes perform truthy or .catch(() => ({})) parsing without checking for JSON null or field primitive types/NUL bytes: (1) /api/devices/enroll crashes with TypeError in hashToken() when enrollToken is non-string (e.g. 123) and Prisma/Postgres error when device.id/hostname/platform is non-string or contains NUL bytes; (2) /api/admin/login, /api/admin/enrollment-tokens, /api/admin/pricing/review, /api/admin/pricing/scan, and /api/admin/cleanup-claude-legacy crash with TypeError on JSON null, and login/enrollment-tokens crash on non-string token/label or non-numeric expiresInMinutes; (3) /api/admin/login sets cookie secure: request.nextUrl.protocol === 'https:', which evaluates to false behind the VPS TLS proxy (127.0.0.1:3010) even with x-forwarded-proto: https, omitting the Secure attribute on the raw ADMIN_TOKEN cookie.
- **源码/运行态证据**：Probe S4-R1-08a and S4-R1-08b passed: enrollPost rejected with TypeError on enrollToken=12345 and threw on device.id=12345; adminLoginPost, enrollTokensPost, pricingReviewPost, pricingScanPost, and cleanupPost all threw on JSON null / non-string fields; adminLoginPost with x-forwarded-proto: https emitted admin_token cookie with options.secure === false.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-auth-admin.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-08a and S4-R1-08b): all malformed JSON/type calls rejected with TypeError/Prisma error instead of 400/401; proxied https login set secure=false.
- **影响量化**：Malformed JSON payloads (null or wrong field types) trigger unhandled 500s across enroll and admin endpoints; /api/admin/login sets the raw ADMIN_TOKEN cookie without the Secure flag behind the production TLS reverse proxy.
- **修复方案**：
  - **摘要**：Validate JSON object and field types across enroll/admin routes to return 400/401 instead of 500, and honor x-forwarded-proto for the admin_token cookie Secure flag.
  - **草案（Code / SQL / Index）**：Use a shared helper to parse JSON as a non-null plain object (returning 400 otherwise), validate string types/lengths/no-NUL on enrollToken, device.id, hostname, platform, token, label, and finite positive integer on expiresInMinutes. In app/api/admin/login/route.ts:17, compute secure as request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https".
  - **回归测试**：Add route tests sending JSON null, non-string fields, and x-forwarded-proto: https, asserting 400/401 responses and secure=true cookie option.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-80 [P2] Live deploy migrations lack CONCURRENTLY and lock_timeout on large-table indexes and multi-table FK alters （来源：S5-R1-07 (S5 R1)）

- **类别**：`reliability`
- **证据位置**：`.github/workflows/deploy-vps.yml:196`、`.github/workflows/deploy-vps.yml:231-245`、`docker-compose.yml:17-27`、`prisma/migrations/20260517300000_add_range_groupby_indexes/migration.sql:8-11`、`prisma/migrations/20260810120000_align_fk_referential_actions/migration.sql:1-60`、`prisma/migrations/20260810130000_add_quota_account_index/migration.sql:2-3`
- **触发路径**：.github/workflows/deploy-vps.yml deploy job (`docker compose run --rm migrate` while live `app` serves traffic)
- **问题描述**：.github/workflows/deploy-vps.yml runs `docker compose run --rm migrate` (`npx prisma migrate deploy`) while the live `app` container continues serving traffic, and then recreates `app` in place on port 3010 (`docker compose up -d app`). However, large-table index migrations (20260517300000, 20260518000000, 20260810130000) build indexes WITHOUT CONCURRENTLY (acquiring SHARE locks that block all UsageEvent/QuotaSnapshot writes), and 20260810120000_align_fk_referential_actions drops and recreates 10 FKs across 10 tables in one transaction without lock_timeout or statement_timeout. Any concurrent long read (e.g. 501 ms getDailyCost or 776 ms events scan) causes a lock queue pile-up that stalls the 20-connection pool and /api/health. Also, deploy-vps.yml:196 writes `DATABASE_URL=...@localhost:5432/...` into `.env` (unused only because docker-compose.yml hardcodes `postgres:5432`).
- **源码/运行态证据**：Probe S5-R1-07 verified non-CONCURRENTLY CREATE INDEX statements on UsageEvent and QuotaSnapshot in migrations 20260517300000, 20260518000000, and 20260810130000, and 10 DROP/ADD CONSTRAINT statements in 20260810120000 without lock_timeout/statement_timeout.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r1-data-ops.probe.test.ts -t "S5-R1-07"`
  - 观察结果：PASS: confirmed non-CONCURRENTLY indexes on UsageEvent/QuotaSnapshot and 10-table FK lock chain without lock_timeout.
- **影响量化**：Write outages / lock-queue stalls during deploys touching UsageEvent/QuotaSnapshot indexes or FKs, plus brief single-container restart downtime during `docker compose up -d app`.
- **修复方案**：
  - **摘要**：Enforce CONCURRENTLY for large-table index migrations, set lock_timeout on DDL migrations, and add a CI check on migration SQL.
  - **草案（Code / SQL / Index）**：For future migrations: (1) run large-table index builds with CREATE INDEX CONCURRENTLY (in standalone non-transactional migration or pre-deploy step); (2) prepend `SET lock_timeout = '5s'; SET statement_timeout = '30s';` to DDL migrations; (3) align .env DATABASE_URL host or remove misleading localhost value in deploy-vps.yml:196.
  - **回归测试**：Add a CI lint/test check on new prisma/migrations/*/migration.sql ensuring index builds on UsageEvent/QuotaSnapshot use CONCURRENTLY (with Prisma migration `-- CreateIndex` non-transactional header or manual run) and DDL sets lock_timeout.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-81 [P2] Serializable transactions omit maxWait/timeout options and retrySerializableTransaction ignores P2028, turning Device-lock queuing into unhandled 500s at 5s （来源：S5-R2-02 (S5 R2)）

- **类别**：`reliability`
- **证据位置**：`src/server/serializable-transaction.ts:1-24`、`app/api/harness/report/route.ts:499-905`、`app/api/devices/heartbeat/route.ts:113-184`、`app/api/devices/enroll/route.ts:26-94`、`src/server/harness-relay-identity.ts:132-183`
- **触发路径**：Concurrent POST /api/harness/report + POST /api/devices/heartbeat + GET /api/harness/decisions + GET|POST /api/harness/mode-intents/relay on the same deviceId
- **问题描述**：All callers of `retrySerializableTransaction` (`report`, `heartbeat`, `enroll`, `withHarnessRelayIdentity`) invoke `prisma.$transaction(..., { isolationLevel: Serializable })` without specifying `{ maxWait, timeout }`, inheriting Prisma's implicit defaults of `maxWait: 2000` ms and `timeout: 5000` ms. Because `report`, `heartbeat`, `decisions`, and `mode-intents/relay` all take an exclusive row lock on the same `Device` row via `tx.device.updateMany` at transaction start, concurrent requests for the same device (e.g., multi-project `POST /api/harness/report` with up to 50 dispatchRuns / ~160 sequential queries alongside `heartbeat` or `decisions` relay) or pool queueing (`connection_limit=20`) exceeding 2s `maxWait` or 5s total `timeout` abort with Prisma `P2028`. `retrySerializableTransaction` only catches `P2034` and routes do not catch `P2028`, causing unhandled HTTP 500s.
- **源码/运行态证据**：Vitest probe `reproduces S5-R2-02` against `backend-review-pg`: while a `Serializable` transaction holds the `Device` row lock for 5.3s, both `retrySerializableTransaction(() => prisma.$transaction(..., { isolationLevel: Serializable }))` and `POST /api/devices/heartbeat` reject with `PrismaClientKnownRequestError` `code: "P2028"` (`Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 5194 ms passed since the start of the transaction.`).
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r2-data-ops.probe.test.ts`
  - 观察结果：`reproduces S5-R2-02` passed: both `retrySerializableTransaction` and `heartbeatPost` rejected with `code: "P2028"` at ~5194-5196ms while blocked on a `Device` row lock.
- **影响量化**：Under multi-repo agent reporting or DB I/O spikes, queued `heartbeat`, `decisions`, `mode-intents/relay`, and `report` calls sharing a `Device` lock fail with unhandled `P2028` 500s once cumulative wait + execution crosses 5s (or 2s pool wait).
- **修复方案**：
  - **摘要**：Configure explicit transaction timeouts (`maxWait`/`timeout`) on `Serializable` `$transaction` calls, shorten `Device` lock hold time, and handle `P2028` cleanly instead of unhandled 500s.
  - **草案（Code / SQL / Index）**：1) Reduce lock hold duration in `app/api/harness/report/route.ts` (batch dispatchRun/usageEvent writes per S3-R1-01) and avoid holding `Device` row locks across read-only relay queries where possible. 2) Pass explicit `{ maxWait: 5_000, timeout: 15_000 }` (aligned with `statement_timeout`) on `Serializable` `$transaction` calls. 3) In `retrySerializableTransaction` or route error boundaries, treat `P2028` (`maxWait` expiry before first write, or bounded retries on clean timeout) cleanly and map exhausted `P2034`/`P2028` to HTTP 503 `Retry-After` instead of uncaught 500.
  - **回归测试**：Add explicit `{ maxWait, timeout }` options and a probe verifying transient `P2028` does not surface as an unhandled 500 when `Device`-locked work completes within configured bounds or returns 503/409 retryable response.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-82 [P2] docker-compose and deploy-vps omit PostgreSQL shm_size (64MB /dev/shm), query/idle-tx timeouts, app healthcheck, and deploy rollback （来源：S5-R2-03 (S5 R2)）

- **类别**：`reliability`
- **证据位置**：`docker-compose.yml:1-16`、`docker-compose.yml:29-62`、`.github/workflows/deploy-vps.yml:231-246`、`src/server/db.ts:1-11`
- **触发路径**：Production Docker Compose runtime (VACUUM ANALYZE / parallel queries / slow queries) and .github/workflows/deploy-vps.yml deploy job
- **问题描述**：Operational gaps in `docker-compose.yml`, `.github/workflows/deploy-vps.yml`, and `src/server/db.ts`: (1) `docker-compose.yml` `postgres:16-alpine` service sets no `shm_size` (leaving Docker's 64MB `/dev/shm` default while `dynamic_shared_memory_type = posix` and `maintenance_work_mem = 64MB`, which caused `SQLSTATE 53100: could not resize shared memory segment ... No space left on device` during `VACUUM ANALYZE` on the 500k-row seed DB); (2) neither `docker-compose.yml` nor `src/server/db.ts` configures `statement_timeout` or `idle_in_transaction_session_timeout` (`0` = unbounded in PG), allowing stalled queries/transactions to pin the 20-connection pool indefinitely, and `src/server/db.ts` lacks a `SIGTERM` `prisma.$disconnect()` shutdown hook; (3) `docker-compose.yml` `app` service has no `healthcheck` or `depends_on: migrate`, and `.github/workflows/deploy-vps.yml` replaces the running `app` container in-place after forward-only `migrate` and exits 1 if `/api/health` fails after 30s with zero rollback, leaving production down.
- **源码/运行态证据**：Verified `postgres:16-alpine` default `/dev/shm` is `64.0M` (`docker run --rm ... df -h /dev/shm`), and Vitest probe `reproduces S5-R2-03` confirmed `docker-compose.yml` lacks `shm_size`, `statement_timeout`, `idle_in_transaction_session_timeout`, `app` `healthcheck`, and `migrate` dependency; `deploy-vps.yml` lacks rollback on healthcheck failure; `src/server/db.ts` lacks `SIGTERM`/`$disconnect`; and live `pg_settings` confirmed `dynamic_shared_memory_type=posix`, `maintenance_work_mem=65536` (64MB), `statement_timeout=0`, `idle_in_transaction_session_timeout=0`. Setup seed run on 500k rows with 64MB `/dev/shm` also failed `VACUUM ANALYZE` with SQLSTATE 53100.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r2-data-ops.probe.test.ts`
  - 观察结果：`reproduces S5-R2-03` passed: verified missing `shm_size`/timeouts/`healthcheck`/rollback/`$disconnect` in repo configs and live `pg_settings` (`dynamic_shared_memory_type=posix`, `maintenance_work_mem=65536`, `statement_timeout=0`, `idle_in_transaction_session_timeout=0`), plus `postgres:16-alpine` default `64.0M` `/dev/shm`.
- **影响量化**：Parallel `VACUUM ANALYZE` / index maintenance / heavy parallel queries risk crashing with SQLSTATE 53100 under the 64MB `/dev/shm` limit; stuck queries can permanently exhaust the 20-conn pool; and any bad deploy leaves production down with no automated rollback.
- **修复方案**：
  - **摘要**：Add `shm_size` and PG statement/idle-tx timeouts to `docker-compose.yml`, add `app` healthcheck + `SIGTERM` `$disconnect()`, and add automatic image rollback on failed `/api/health` in `deploy-vps.yml`.
  - **草案（Code / SQL / Index）**：In `docker-compose.yml`: add `shm_size: 256m` (or `512m`) and `command: ["postgres", "-c", "statement_timeout=30000", "-c", "idle_in_transaction_session_timeout=60000"]` on `postgres`; add `healthcheck` (`curl`/`node` fetch to `http://127.0.0.1:3000/api/health`) on `app`. In `src/server/db.ts`: register `process.once("SIGTERM", () => void prisma.$disconnect())`. In `.github/workflows/deploy-vps.yml`: tag current `app` image as `:previous` before `docker compose build`, and if the 30s `/api/health` loop fails, re-tag `:previous` and `docker compose up -d app` before exiting 1.
  - **回归测试**：Keep a config-assertion test verifying `docker-compose.yml` specifies `shm_size`, PG timeouts, and `app` `healthcheck`, and `deploy-vps.yml` tags/restores the previous `app` image on `/api/health` failure.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-83 [P2] agentFetch shares one AbortSignal.timeout across proxy and direct attempts, breaking timeout fallback （来源：S6a-R1-05 (S6a R1)）

- **类别**：`reliability`
- **证据位置**：`src/cli/fetch.ts:45-63`、`src/cli/sync.ts:86`、`src/cli/sync.ts:175`、`src/cli/harness.ts:311`、`src/cli/harness.ts:353`、`src/cli/harness.ts:419`、`src/cli/harness.ts:529`、`src/cli/enroll.ts:37`
- **触发路径**：`agentFetch` called from `sync.ts` / `harness.ts` / `src/quota/sync.ts` with `AbortSignal.timeout(...)`
- **问题描述**：`agentFetch(url, init)` (`fetch.ts:45-63`) iterates through `[preferred, fallback]` strategies (`proxy` and `direct`) passing the caller's `init` object (including `init.signal` from `AbortSignal.timeout(REQUEST_TIMEOUT_MS)` used by `sync.ts`, `harness.ts`, and `src/quota/sync.ts`) unmodified to each `undiciFetch` attempt. If the preferred strategy (e.g. a stalled/blackholed proxy) hits the timeout, `init.signal` becomes permanently aborted; `agentFetch` then invokes the fallback strategy with the already-aborted signal, causing the fallback to reject immediately without attempting a network connection and leaving `preferred` stuck on the broken strategy. Also note `enrollDevice()` (`enroll.ts:37`) passes no timeout signal at all.
- **源码/运行态证据**：`src/cli/fetch.ts:45-63` spreads `...(init as UndiciRequestInit)` into `undiciFetch` inside the `for (const strategy of orderFor(preferred))` loop. Callers `src/cli/sync.ts:86,175` and `src/cli/harness.ts:311,353,419,529` pass `signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)`. Probe `s6a-r1-sync-queue-and-fetch.probe.test.ts` verified that when strategy 1 (`proxy`) stalls past `AbortSignal.timeout(25)`, strategy 2 (`direct`) receives `init.signal.aborted === true` (`observedAbortedStates: [false, true]`) and rejects instead of recovering `preferred` to `"direct"`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-05): `observedAbortedStates` was `[false, true]`, `agentFetch` rejected, and `preferred` remained `"proxy"`.
- **影响量化**：Self-healing proxy-to-direct (or direct-to-proxy) recovery fails completely whenever the first strategy times out/stalls rather than failing fast with ECONNREFUSED, locking the daemon out of the server on every tick.
- **修复方案**：
  - **摘要**：Construct a fresh per-attempt `AbortSignal.timeout` inside `agentFetch` instead of sharing a single `AbortSignal.timeout` across proxy and direct fallback strategies, and add a timeout in `enrollDevice`.
  - **草案（Code / SQL / Index）**：export async function agentFetch(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {\n  const { timeoutMs, signal: callerSignal, ...rest } = init;\n  for (const strategy of orderFor(preferred)) {\n    if (callerSignal?.aborted) break;\n    const perAttempt = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;\n    const signal = callerSignal && perAttempt ? AbortSignal.any([callerSignal, perAttempt]) : (perAttempt ?? callerSignal);\n    // pass signal into undiciFetch\n  }\n}
  - **回归测试**：Flip `reproduces S6a-R1-05` in `tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts` to assert `direct` succeeds with a fresh non-aborted signal and `preferred` switches to `"direct"`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-84 [P2] syncBatchWithRetry retries non-retryable 4xx responses and blocks older batches behind poison-pill events （来源：S6a-R1-06 (S6a R1)）

- **类别**：`reliability`
- **证据位置**：`src/cli/sync.ts:42-51`、`src/cli/sync.ts:74-90`、`src/cli/sync.ts:92-117`
- **触发路径**：`runOnce` / `tokenizer sync` -> `syncEvents` -> `syncBatchWithRetry` -> `postBatch`
- **问题描述**：`postBatch()` (`sync.ts:88`) throws a generic `Error` on any `!response.ok`, and `syncBatchWithRetry()` (`sync.ts:42-51`) unconditionally retries every error with 5s + 15s delays. Permanent 4xx responses (400 Bad Request, 401 Unauthorized, 403 Forbidden, 413 Payload Too Large, 422) are retried 3 times per run (wasting 20s per failure), and because `syncEvents()` processes `newestFirst` batches sequentially and aborts on throw, a single oversized/malformed newest event causing 400/413 becomes a poison pill at batch 0 that permanently blocks all older batches in `queue.jsonl`.
- **源码/运行态证据**：`src/cli/sync.ts:42-51,74-90,92-117`. Probe `s6a-r1-sync-queue-and-fetch.probe.test.ts` verified that when batch 0 (`poison-newest`) returns HTTP 413 and batch 1 (`valid-older-*`) would return HTTP 200, `syncEvents` calls `agentFetch` 3 times for batch 0 with full retry timers and throws before ever attempting batch 1.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-06): `fetchMock` was called 3 times on HTTP 413 and threw before syncing the 25 valid older events in batch 1.
- **影响量化**：Wasted 20s retry loops on revoked/unauthorized devices and permanent head-of-line queue blockage if a single event triggers 400/413.
- **修复方案**：
  - **摘要**：Skip retries on non-retryable 4xx HTTP errors and bisect/quarantine poison-pill events on 400/413 so older valid batches can still sync.
  - **草案（Code / SQL / Index）**：class HttpSyncError extends Error {\n  constructor(readonly status: number, message: string) { super(message); }\n  get retryable() { return this.status === 408 || this.status === 429 || this.status >= 500; }\n}\n// In syncBatchWithRetry: if (error instanceof HttpSyncError && !error.retryable) throw error;\n// On 413/400 with batch.length > 1: bisect batch to isolate the bad event to a dead-letter file so remaining batches drain.
  - **回归测试**：Flip `reproduces S6a-R1-06` in `tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts` to assert 4xx is not retried and valid subsequent batches still sync.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`M`

### B-85 [P2] runHeartbeat unconditionally clears state.json.lastError on success, erasing active sync error diagnostics （来源：S6a-R1-07 (S6a R1)）

- **类别**：`reliability`
- **证据位置**：`src/cli/agent.ts:108`、`src/cli/agent.ts:121`、`src/cli/agent.ts:179-185`、`src/cli/agent.ts:219-222`、`src/cli/sync.ts:139-143`
- **触发路径**：`runAgent` -> `tick` -> `beat()` (`runHeartbeat`) after `sync()` (`runOnce`) failure
- **问题描述**：`runHeartbeat()` (`agent.ts:121`) unconditionally writes `lastError: null` into `state.json` on every successful heartbeat. Because `runAgent()` fires `runHeartbeat()` every 60s while `runOnce()` runs every 15m, a usage sync failure (`lastSyncStatus: "failed"`, `lastError: "Sync failed: ..."` at `agent.ts:108`) has its `lastError` erased within <=60s by the next healthy heartbeat, causing subsequent heartbeats (`sync.ts:139-143`) to report `lastSyncStatus: "failed"` with `lastError: null`. Additionally, `beat()` in `runAgent()` (`agent.ts:179-185,219-222`) lacks a single-flight guard (`beating` flag), unlike `sync()`, `harness`, and `runQuotaRefresh`.
- **源码/运行态证据**：`src/cli/agent.ts:108` sets `lastError` on sync failure; `src/cli/agent.ts:121` overwrites `lastError: null` on heartbeat success; `src/cli/sync.ts:139-143` reads both `lastError` and `lastSyncStatus` from `state.json`. Probe `s6a-r1-sync-queue-and-fetch.probe.test.ts` ran a failing `runOnce()` (`500`) followed by a succeeding `runHeartbeat()`, and verified `readDiagnostics()` returned `{ lastSyncStatus: "failed", lastError: null }`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts`
  - 观察结果：PASS (reproduces S6a-R1-07): after `runOnce()` failed with 500 and `runHeartbeat()` succeeded, `readDiagnostics().lastSyncStatus` was `"failed"` and `lastError` was `null`.
- **影响量化**：Dashboard device diagnostics lose the actual sync error message within 60 seconds whenever `/api/devices/heartbeat` succeeds while `/api/usage/events/batch` or local queue collection is failing.
- **修复方案**：
  - **摘要**：Preserve `state.json.lastError` in `runHeartbeat()` while `lastSyncStatus === "failed"` (or separate heartbeat vs sync error fields) and add a `beating` single-flight guard in `runAgent()`.
  - **草案（Code / SQL / Index）**：// In runHeartbeat():\nconst state = readState();\nupdateState({\n  lastHeartbeatAt: new Date().toISOString(),\n  lastHeartbeatStatus: "success",\n  ...(state.lastSyncStatus !== "failed" ? { lastError: null } : {})\n});\n// Also guard beat() in runAgent() with `if (beating) return; beating = true; try { ... } finally { beating = false; }`.
  - **回归测试**：Flip `reproduces S6a-R1-07` in `tests/evaluator/backend-review/s6a-r1-sync-queue-and-fetch.probe.test.ts` to assert `lastError` is preserved when `lastSyncStatus === "failed"`, and cleared only when `lastSyncStatus === "success"`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-86 [P2] readQueue crashes permanently on whitespace/corrupt JSONL lines and runOnce leaves it outside try/catch so daemon sync fails silently （来源：S6a-R2-02 (S6a R2)）

- **类别**：`reliability`
- **证据位置**：`src/cli/sync.ts:11-17`、`src/cli/agent.ts:54-68`、`src/cli/agent.ts:167-176`
- **触发路径**：runAgent -> sync() -> runOnce() -> readQueue() (also tokenizer sync / collect / status)
- **问题描述**：readQueue() in src/cli/sync.ts:11-17 filters lines with `.filter(Boolean)` (so whitespace-only lines like `"   "` pass) and calls `JSON.parse(line)` with no per-line try/catch. Any single corrupted, truncated, or whitespace line in queue.jsonl throws an uncaught SyntaxError. Furthermore, runOnce() in src/cli/agent.ts:54-67 invokes collectEvents(), readQueue(), writeQueue(), and writeCursor() outside its try/catch block (lines 68-111). When daemon sync() (agent.ts:167-176) calls runOnce(), its catch block silently swallows the error assuming runOnce() already logged and updated state.json.
- **源码/运行态证据**：src/cli/sync.ts:11-17 has no trim check or try/catch around JSON.parse; src/cli/agent.ts:54-67 precedes try at line 68; src/cli/agent.ts:171-173 silently ignores exceptions. Probe S6a-R2-02 demonstrates readQueue() and runOnce() throw SyntaxError on a trailing `"   \n"` line while state.json retains `lastSyncStatus: "success"`, `lastError: null`, and agent.log is never written.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts`
  - 观察结果：reproduces S6a-R2-02 passed: readQueue() and runOnce() threw SyntaxError on `"   \n"`, state.json remained `{ lastSyncStatus: "success", lastError: null }`, and agent.log was not created.
- **影响量化**：A single malformed or whitespace line in queue.jsonl permanently halts all usage collection, sync, quota refresh (cron), and status/collect commands, while daemon mode silently swallows the failure and keeps reporting lastSyncStatus="success".
- **修复方案**：
  - **摘要**：Harden readQueue() against whitespace/corrupt JSONL lines and move collect/readQueue inside runOnce() error reporting try/catch.
  - **草案（Code / SQL / Index）**：1) In readQueue() (src/cli/sync.ts:11-17): trim lines before filtering (`map((l) => l.trim()).filter(Boolean)`) and parse each line in try/catch, skipping/logging malformed lines instead of aborting the whole queue. 2) In runOnce() (src/cli/agent.ts:54-111): wrap the entire collect/readQueue/sync body (from line 54 onward) in the try/catch so any collection or queue read error records `lastSyncStatus: "failed"`, `lastError`, and writes to agent.log.
  - **回归测试**：Add unit/integration tests for whitespace and malformed lines in queue.jsonl and failed collectEvents/readQueue inside runOnce().
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。Both underlying code defects are real and verified, but the finding is downgraded from P1 to P2 under the audit severity rubric (`P1 = high-probability wrong results / races, or clear degradation with data growth`; `P2 = edge-case bugs, moderate waste, robustness/observability gaps`). All writers to `queue.jsonl` at HEAD (`writeQueue` in src/cli/collect.ts:72-75 and `clearQueue` in src/cli/sync.ts:19-21) serialize objects via `JSON.stringify` and write via `writeFileAtomic` (temp file per PID/counter + `renameSync`), so whitespace-only or truncated lines do not occur in normal operation and require an edge-case trigger (legacy pre-atomic corruption, un-fsynced power loss/crash, or manual editing). Similarly, `runOnce()` leaving lines 40 and 54-67 outside `try/catch` while `runAgent()`'s `sync()` swallows errors is an observability/robustness gap that only misreports `lastSyncStatus: "success"` / omits `agent.log` when a pre-sync local step throws (and in daemon mode `runQuotaRefresh` and `runHarnessSync` in `tick()` continue running independently, unlike cron-mode `runOnce()`).
  - 复核实测：1. Code inspection at HEAD:
- src/cli/sync.ts:11-17: `readQueue()` runs `readFileSync(queuePath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as UsageEventInput)`. Whitespace-only lines pass `.filter(Boolean)` and `JSON.parse(line)` has no `try/catch`. Contrast with `readCursor()` (src/cli/cursor.ts:34-43), `readState()` (src/cli/config.ts:140-144), and `readDiagnostics()` (src/cli/sync.ts:125-147), which wrap parsing in `try/catch`.
- src/cli/collect.ts:72-75 & src/cli/sync.ts:19-21: All HEAD writes to `queue.jsonl` go through `writeQueue()` (`events.map(JSON.stringify).join("\n") + "\n"`) or `clearQueue()` (`""`), both calling `writeFileAtomic(queuePath, content)` (src/cli/atomic-file.ts:49-80), which writes to `${path}.${process.pid}.${tempCounter++}.tmp` and atomically replaces via `renameSync` (though without `fsyncSync`).
- src/cli/agent.ts:40,54-67 & 68-111: `readConfig()`, `readCursor()`, `collectEvents()`, `readQueue()`, `writeQueue()`, and `writeCursor()` execute before `try { ... } catch (error)` at lines 68-111.
- src/cli/agent.ts:167-177 & 211-255: `runAgent()`'s `sync()` catches and ignores errors from `runOnce()` under `// Errors are already written to state/log; keep the agent alive.` Meanwhile, `runQuotaRefresh()` and `runHarnessSync()` in `tick()` run independently of `sync()`, and `beat()` (`runHeartbeat()`) keeps reading `state.json` via `readDiagnostics()`.

2. Original probe execution:
`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r2-cli-daemon.probe.test.ts` -> exited 0; 5 passed (including `reproduces S6a-R2-02: readQueue crashes on whitespace/corrupt line and runOnce skips state.json error recording`, duration 682ms).

3. Independent falsification probe execution (`tests/evaluator/backend-review/falsify-s6a-r2-02-queue-runonce.probe.test.ts`):
`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6a-r2-02-queue-runonce.probe.test.ts` -> exited 0; 3 passed (duration 497ms):
- Confirmed `writeQueue()` itself writes valid JSONL atomically and `readQueue()` reads it cleanly, whereas a whitespace-only line (`"   \n"`) or truncated JSON line (`{"source":"codex"\n`) throws `SyntaxError` and blocks reading valid events in `queue.jsonl`.
- Confirmed in `runAgent()` with fake timers that `sync()` swallows `runOnce()`'s pre-try `SyntaxError`: `/api/usage/events/batch` is never called, `heartbeat()` continues reporting `lastSyncStatus: "success"`, `lastError: null`, `queueDepth: 2` from `state.json`, `agent.log` contains no `"sync failed"`, and daemon `runQuotaRefresh` still runs in `tick()`.
- Confirmed pre-try errors in `collectEvents()` (e.g. unguarded `SqliteError: database is locked` in `src/parsers/opencode.ts:92`) likewise reject out of `runOnce()` before updating `state.json` or writing `agent.log`.

4. Clean workspace verification: `git -c core.filemode=false status` shows only untracked `tests/evaluator/backend-review/`.

### B-87 [P2] Uncaught SQLite open in parseOpenCodeUsage and unguarded file reads crash entire collectEvents pipeline （来源：S6b-R1-05 (S6b R1)）

- **类别**：`reliability`
- **证据位置**：`src/parsers/opencode.ts:92-99`、`src/parsers/claude.ts:91`、`src/parsers/claude.ts:151-163`、`src/parsers/codex.ts:20`、`src/parsers/codex.ts:42-43`、`src/parsers/kimicode.ts:16`、`src/parsers/kimicode.ts:74-75`、`src/cli/collect.ts:25-64`
- **触发路径**：tokenizer agent daemon tick -> runOnce() -> collectEvents() -> parseOpenCodeUsage()
- **问题描述**：`parseOpenCodeUsage` calls `new Database(dbPath, { readonly: true, fileMustExist: true })` at `src/parsers/opencode.ts:92` BEFORE entering its `try { ... } catch` block at line 99. Similarly, `claude.ts:91,151,163`, `codex.ts:20,42,43`, and `kimicode.ts:16,74,75` perform `readdirSync`/`statSync`/`readJsonlFile` without `try/catch`, and `collectEvents` (`src/cli/collect.ts:25-64`) calls all 8 parsers sequentially with no per-parser error boundary. A corrupt/locked/unreadable `opencode.db` or a single vanished `.jsonl` file throws uncaught and aborts the entire `collectEvents` and `runOnce` cycle, discarding events collected from all other sources.
- **源码/运行态证据**：Probe `reproduces S6b-R1-05` verifies `parseOpenCodeUsage` throws an uncaught error when `opencode.db` is unreadable/corrupt (`mkdirSync` at dbPath); static inspection confirms `src/parsers/opencode.ts:92` is outside `try/catch` (unlike `antigravity.ts:83` and `quota/cursor.ts:139`) and `src/cli/collect.ts:25-64` has no per-parser `try/catch`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-05): parseOpenCodeUsage threw uncaught instead of returning warnings.
- **影响量化**：A single corrupted/locked `opencode.db` or transient ENOENT on one session file aborts collection and upload for all 8 AI tools on that machine until resolved.
- **修复方案**：
  - **摘要**：Move SQLite `new Database` inside `try/catch` in `opencode.ts`, guard per-file FS reads in `claude.ts`/`codex.ts`/`kimicode.ts`, and isolate per-parser failures in `collectEvents`.
  - **草案（Code / SQL / Index）**：Move `new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 })` inside the `try` block in `src/parsers/opencode.ts` (initializing `let db: Database.Database | null = null`), wrap per-file `statSync`/`readJsonlFile` in `claude.ts`, `codex.ts`, and `kimicode.ts` with `try/catch` + `warnings.push(...)`, and add per-source `try/catch` isolation in `src/cli/collect.ts`.
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts (expect parseOpenCodeUsage to return empty events + warning instead of throwing)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`
- **独立对抗复核结论**：`downgraded`（原报 `P1` -> 最终 `P2`）。The underlying missing try/catch guards (opencode.ts:92 before try/catch, unguarded readdirSync/statSync/readJsonlFile in claude.ts/codex.ts/kimicode.ts, and no per-parser try/catch in collect.ts:25-64) are real and can abort collectEvents/runOnce, discarding events from other sources. However, the P1 premise that corrupt or locked opencode.db throws uncaught at line 92 is falsified: both corrupt bytes (SQLITE_NOTADB) and exclusive locks (SQLITE_BUSY) succeed at `new Database(...)` and are caught by `try/catch` at opencode.ts:99-190, returning a warning without crashing. Only low-probability edge cases—SQLITE_CANTOPEN on open (EACCES, directory at dbPath, or sub-ms TOCTOU unlink after existsSync) or TOCTOU ENOENT/EACCES on user-owned session files—escape uncaught. Per BL-BACKEND-REVIEW-spec.md, edge-case bugs and missing fault-isolation/robustness gaps without a high-probability trigger are P2 rather than P1.
  - 复核实测：1. Code verification at HEAD (commit 7927e8e, product code unchanged from efa13f5):
   - src/parsers/opencode.ts:92 calls `new Database(dbPath, { readonly: true, fileMustExist: true })` before the `try { ... } catch` block at lines 99-190.
   - src/parsers/claude.ts:91 (`readdirSync` in `walkJsonl`), 151 (`statSync`), 163 (`readJsonlFile`); src/parsers/codex.ts:20 (`readdirSync` in `walk`), 42 (`statSync`), 43 (`readJsonlFile`); src/parsers/kimicode.ts:16 (`readdirSync` in `walkWire`), 31 (`readFileSync` in `loadSessionIndex`), 74 (`statSync`), 75 (`readJsonlFile`) have no `try/catch`.
   - src/cli/collect.ts:25-64 calls all 8 parsers sequentially with no per-parser `try/catch`; src/cli/agent.ts:55 (`runOnce`) calls `collectEvents` without `try/catch`, and `runAgent` (lines 171-174) catches `runOnce()` errors without updating `state.json` or logging.
2. Existing probe run:
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-parsers-correctness.probe.test.ts` -> 1 passed (5 tests passed, 325ms). Note that its S6b-R1-05 test uses `mkdirSync(join(dir, "opencode.db"))` (a directory, triggering `SQLITE_CANTOPEN`).
3. Independent falsification probe (`tests/evaluator/backend-review/falsify-s6b-r1-05-parsers.probe.test.ts`):
   `BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-05-parsers.probe.test.ts` -> 1 passed (3 tests passed, 5.51s; test 1 took 5189ms due to better-sqlite3's default 5000ms busy timeout):
   - Test 1 proved that corrupt bytes in `opencode.db` (`SQLITE_NOTADB`) and an exclusive lock (`BEGIN EXCLUSIVE` -> `SQLITE_BUSY`) do NOT throw at `new Database(...)` (line 92); instead `db.prepare(...)` throws inside the `try/catch` (lines 99-190) and returns `{ events: [], warnings: ["Failed to read OpenCode database ..."] }`. Only `SQLITE_CANTOPEN` on open (tested via `chmod 0o000` / `EACCES`) throws uncaught at line 92.
   - Test 2 proved `parseClaudeUsage`, `parseCodexUsage`, and `parseKimiCodeUsage` throw uncaught `EACCES` on unreadable session files.
   - Test 3 proved `collectEvents` aborts with `SQLITE_CANTOPEN` and discards valid Claude events when `opencode.db` has `chmod 0o000`.
4. Gate & typecheck:
   - `npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-05-parsers.probe.test.ts` (without `BACKEND_REVIEW_DB_URL`) -> 1 skipped (3 skipped).
   - `npx tsc --noEmit -p .` -> exit code 0.
   - `git -c core.filemode=false status --short` -> `?? tests/evaluator/backend-review/`.

### B-88 [P2] Uncaught RangeError in parseGrokBuildUsage (resolveTimestamp) on out-of-range numeric timestamps crashes collectEvents （来源：S6b-R2-02 (S6b R2)）

- **类别**：`reliability`
- **证据位置**：`src/parsers/grok-build.ts:139-154`、`src/parsers/grok-build.ts:255-273`
- **触发路径**：agent tick / tokenizer run / tokenizer collect -> collectEvents() -> parseGrokBuildUsage()
- **问题描述**：In parseGrokBuildUsage, only JSON.parse(line) is wrapped in try/catch (lines 255-260); the subsequent call to resolveTimestamp(row, meta, fallbackTime) at line 272 runs outside any try/catch. resolveTimestamp passes numeric _meta.agentTimestampMs or row.timestamp directly into new Date(ms).toISOString() without checking JS Date bounds (|ms| <= 8.64e15). A single line with a nanosecond timestamp (e.g. 1794346719251000000) or out-of-range epoch throws an uncaught RangeError: Invalid time value, crashing parseGrokBuildUsage and aborting collectEvents() before subsequent parsers (parseCursorUsage) run.
- **源码/运行态证据**：Probe s6b-r2-parsers.probe.test.ts passed: writing one updates.jsonl row with _meta.agentTimestampMs = 1794346719251000000 causes parseGrokBuildUsage() to throw uncaught RangeError: Invalid time value.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r2-parsers.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R2-02): parseGrokBuildUsage throws uncaught RangeError on nanosecond agentTimestampMs
- **影响量化**：One malformed or nanosecond-unit numeric timestamp in any Grok Build session file crashes the entire collectEvents() pass and prevents Cursor usage collection and runOnce() sync.
- **修复方案**：
  - **摘要**：Validate numeric timestamp bounds in resolveTimestamp and isolate per-row processing in try/catch in grok-build.ts
  - **草案（Code / SQL / Index）**：Guard new Date(ms) in resolveTimestamp (check Math.abs(ms) <= 8.64e15 and Number.isFinite(d.getTime()), falling back to fallbackIso) AND wrap per-row extraction (lines 263-322) in try/catch pushing to warnings, matching kimicode.ts and opencode.ts.
  - **回归测试**：tests/evaluator/backend-review/s6b-r2-parsers.probe.test.ts (flip to expect warning + non-throwing return)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-89 [P2] ingestUsageEvents lacks post-auth revokedAt re-check before mutating Device and inserting UsageEvents （来源：S1-R1-06 (S1 R1)）

- **类别**：`security`
- **证据位置**：`src/server/ingest.ts:141-142`、`app/api/usage/events/batch/route.ts:11-22`、`app/api/devices/heartbeat/route.ts:129-133`
- **触发路径**：POST /api/usage/events/batch -> authenticateDeviceToken -> ingestUsageEvents
- **问题描述**：Unlike app/api/devices/heartbeat/route.ts:129-133 and app/api/harness/report/route.ts:518-524 (which conditionally update DeviceToken with `where: { id, revokedAt: null }` inside a transaction before mutating state), ingestUsageEvents unconditionally runs `prisma.deviceToken.update({ where: { id: deviceTokenId }, data: { lastUsedAt: now } })` after ensureDevice and outside any transaction with usageEvent.createMany. If force-enrollment or revocation revokes the token between authenticateDeviceToken and ingestUsageEvents, the revoked token still overwrites Device, advances lastUsedAt, and inserts UsageEvents.
- **源码/运行态证据**：Real-Postgres probe S1-R1-06 passed: calling ingestUsageEvents with a token ID whose revokedAt had been set after authentication succeeded with inserted=1, updated Device.name to 'Stale Name After Revoke', and set lastUsedAt on the revoked token.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts`
  - 观察结果：Passed reproduces S1-R1-06: revoked token inserted=1 event and mutated lastUsedAt/Device.name
- **影响量化**：Narrow TOCTOU race during force-enrollment or token revocation allows an in-flight batch from a revoked credential to mutate Device metadata and persist events.
- **修复方案**：
  - **摘要**：Guard DeviceToken.lastUsedAt with `revokedAt: null` before Device/UsageEvent writes in ingestUsageEvents, matching heartbeat/report routes.
  - **草案（Code / SQL / Index）**：Wrap the DeviceToken `updateMany({ where: { id: deviceTokenId, revokedAt: null }, data: { lastUsedAt: now } })` check and Device update inside a transaction (or check count === 1 before ensureDevice/createMany) and throw a typed error mapped to 401 in the route handler.
  - **回归测试**：Flip S1-R1-06 probe to assert that a revoked token returns 401 and inserts 0 UsageEvents without updating Device or lastUsedAt.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-90 [P2] normalizeGitRemote, getGitInfo, and normalizeHarnessRepoKey retain embedded URL userinfo credentials, leaking git tokens to DB and fragmenting repoKey （来源：S6a-R3-01 (S6a R3)）

- **类别**：`security`
- **证据位置**：`src/cli/git.ts:23-32`、`src/cli/git.ts:45-55`、`src/cli/harness.ts:158-163`、`src/shared/harness-mode-intent.ts:299-311`
- **触发路径**：collectEvents -> enrichEventsWithGit -> syncEvents (/api/usage/events/batch); runHarnessSync -> discoverHarnessRepos -> reportHarnessState (/api/harness/report)
- **问题描述**：normalizeGitRemote (src/cli/git.ts:23-32) and normalizeHarnessRepoKey (src/shared/harness-mode-intent.ts:299-311) only strip `ssh://git@`, `git@host:`, `https?://`, and `git://`, leaving any `userinfo@` segment (e.g. `https://x-access-token:ghp_...@github.com/org/repo.git`, `https://user:pass@gitlab.com/org/repo.git`, or `ssh://deploy@host/org/repo.git`) intact. Additionally, getGitInfo (src/cli/git.ts:45-55) persists the raw `origin` URL in `gitRemote` without redacting credentials, and discoverHarnessRepos (src/cli/harness.ts:158-163) derives `HarnessProject.repoKey` via normalizeGitRemote.
- **源码/运行态证据**：In src/cli/git.ts:26-31: `ssh://deploy@github.com/Acme/Project.git` returns `ssh://deploy@github.com/acme/project`; `https://oauth2:glpat-secret999@gitlab.example.com/team/app.git` returns `oauth2:glpat-secret999@gitlab.example.com/team/app` in both `enriched.repoKey` and `discovered[0].repoKey`, while `enriched.gitRemote` retains `glpat-secret999` verbatim. Confirmed by s6a-r3-git-remote-credentials.probe.test.ts.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r3-git-remote-credentials.probe.test.ts`
  - 观察结果：2 passed (2): normalizeGitRemote, normalizeHarnessRepoKey, enrichEventsWithGit, and discoverHarnessRepos all emitted plaintext `ghp_SuperSecretToken123` / `glpat-secret999` credentials in `repoKey` and `gitRemote` and failed to match SSH `repoKey`.
- **影响量化**：1) Plaintext Git PATs/passwords embedded in `origin` remotes are uploaded to the server and stored in PostgreSQL across `UsageEvent.gitRemote`, `UsageEvent.repoKey`, `Project.repoRemote`, `Project.repoKey`, `HarnessProject.repoKey`, and `HarnessTransition.repoKey`. 2) Cross-machine `repoKey` matching breaks between token-authenticated HTTPS clones and SSH clones (`git@github.com:org/repo.git`).
- **修复方案**：
  - **摘要**：Strip URL userinfo credentials in normalizeGitRemote / normalizeHarnessRepoKey and redact credentials from UsageEvent.gitRemote before caching or uploading.
  - **草案（Code / SQL / Index）**：In src/cli/git.ts and src/shared/harness-mode-intent.ts, strip `^[a-z0-9+.-]+://(?:[^/@]+@)?` (and for `ssh://` strip any `user@`) before normalizing host/path, and add a `redactGitRemoteCredentials(remote)` helper in `git.ts` (using `new URL(remote)` for `http/https/ssh/git` URLs to clear `username`/`password`) before setting `gitRemote` in `getGitInfo`.
  - **回归测试**：Flip tests/evaluator/backend-review/s6a-r3-git-remote-credentials.probe.test.ts assertions to verify userinfo credentials are stripped from gitRemote, normalizeGitRemote, normalizeHarnessRepoKey, and discoverHarnessRepos repoKey.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-91 [P2] writeCredentials publishes deviceToken with default 0o644 permissions before restrictToCurrentUser tightens access （来源：S6a-R3-02 (S6a R3)）

- **类别**：`security`
- **证据位置**：`src/cli/config.ts:118-126`、`src/cli/atomic-file.ts:49-80`
- **触发路径**：tokenizer enroll -> enrollDevice -> writeCredentials
- **问题描述**：writeCredentials (src/cli/config.ts:118-126) writes `deviceToken` via `writeFileAtomic(credentialsPath, ...)` before calling `restrictToCurrentUser(credentialsPath)`. In `writeFileAtomic` (src/cli/atomic-file.ts:49-79), `openSync(temp, "w")` defaults to mode `0o666 & ~umask` (typically `0o644`) and `renameSync(temp, credentialsPath)` publishes the secret file world-readable on disk until `restrictToCurrentUser` runs `chmodSync` or spawns `icacls`.
- **源码/运行态证据**：Spying on `restrictToCurrentUser` in s6a-r3-credentials-mode-window.probe.test.ts under umask `0o022` observed `statSync(credentialsPath).mode & 0o777 === 0o644` before `restrictToCurrentUser` executed.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6a-r3-credentials-mode-window.probe.test.ts`
  - 观察结果：1 passed (1): `observedModeBeforeRestrict` was `0o644` (`0o077` group/other read bits set) on `credentials.json` prior to `restrictToCurrentUser`.
- **影响量化**：Creates a local-user race window (longer on Windows where `restrictToCurrentUser` spawns `icacls.exe`) during `tokenizer enroll` where `credentials.json` and its temp file contain the plaintext `deviceToken` with `0o644` / inherited ACLs, and leaves it permanently readable if killed between `writeFileAtomic` and `restrictToCurrentUser`.
- **修复方案**：
  - **摘要**：Create the temporary credentials file with mode `0o600` inside `writeFileAtomic` (and apply ACL restrictions before rename on Windows) so `deviceToken` is never published world-readable.
  - **草案（Code / SQL / Index）**：Add an optional `{ mode?: number }` parameter to `writeFileAtomic(path, content, options)` passing `options?.mode ?? 0o666` to `openSync(temp, "w", mode)`. In `writeCredentials`, pass `{ mode: 0o600 }` (and on Windows optionally run `restrictToCurrentUser(temp)` before `renameSync`, or ensure `~/.tokenizer` directory ACLs are restricted).
  - **回归测试**：Flip tests/evaluator/backend-review/s6a-r3-credentials-mode-window.probe.test.ts to assert `credentials.json` is already `0o600` (on POSIX) before post-write hook / rename completes.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-92 [P2] codexChatgptProvider lacks secret redaction/truncation on errors and unsafe utilization/resetsAt parsing can crash batch sync （来源：S6b-R1-07 (S6b R1)）

- **类别**：`security`
- **证据位置**：`src/quota/codex-chatgpt.ts:63-81`、`src/quota/codex-chatgpt.ts:140-150`、`prisma/schema.prisma:239`
- **触发路径**：tokenizer agent daemon tick -> runQuotaRefresh() -> codexChatgptProvider.fetch() -> syncQuotaSnapshots()
- **问题描述**：Unlike `src/quota/cursor.ts:45-47,356,378` and `src/quota/grok-build.ts:81-83,313,331`, `codexChatgptProvider.fetch()` (`src/quota/codex-chatgpt.ts:67,80`) returns `await response.text()` and `err.message` verbatim with neither `accessToken` redaction nor body length truncation. Additionally, `snapshotFromWindow` (`codex-chatgpt.ts:146-148`) performs no finite/bounds validation on `used_percent` or `resets_at`/`reset_at`: a non-numeric `resets_at` throws `RangeError: Invalid time value` aborting all Codex quota windows; `resets_at: 0` emits epoch `1970-01-01T00:00:00.000Z`; non-numeric `used_percent` emits `NaN`; and `used_percent >= 10000` emits `utilization >= 100` which overflows Postgres `@db.Decimal(6, 4)` in `/api/quota/snapshots/batch` (failing the entire batch across all providers). Also lines 66 & 79 omit `auth.tokens?.accountId` in error `accountKey`.
- **源码/运行态证据**：Probes `reproduces S6b-R1-07a` and `reproduces S6b-R1-07b` confirm: HTTP 401 error message retains raw bearer token and >2000-byte body with `accountKey: null`; string `resets_at` crashes `fetch()` with `RangeError: Invalid time value`; `used_percent: "N/A"` produces `utilization: NaN` and `used_percent: 12000` produces unclamped `utilization: 120`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r1-quota.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R1-07a & S6b-R1-07b): raw token and >2000-char error leaked with accountKey=null; ISO resets_at triggered RangeError; NaN and 120 utilization emitted unclamped.
- **影响量化**：Raw OAuth access tokens and megabyte error pages can be exposed in `QuotaProviderError.message`; a malformed field in one ChatGPT rate-limit window drops all Codex windows or sends out-of-range utilization (`>=100`) that fails the shared `/api/quota/snapshots/batch` insert for all providers.
- **修复方案**：
  - **摘要**：Redact bearer token and truncate error text in `codex-chatgpt.ts`, preserve `auth.tokens.accountId` on errors, and clamp/validate `used_percent` and `resets_at`.
  - **草案（Code / SQL / Index）**：Add `sanitizeMessage(text.slice(0, 300), token)` to both error paths in `codex-chatgpt.ts`, use `auth.tokens?.accountId ?? auth.accountId ?? null` on error paths, validate `used_percent` as finite number clamped to `[0, 1]` (`Number(Math.min(1, Math.max(0, n / 100)).toFixed(6))`), and validate `resets_at`/`reset_at` > 0 and finite (matching `cursor.ts`/`grok-build.ts`/`antigravity.ts`).
  - **回归测试**：tests/evaluator/backend-review/s6b-r1-quota.probe.test.ts (assert token redaction, 300-char cap, valid accountKey, graceful timestamp/utilization clamping)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-93 [P2] cursorProvider and grokBuildProvider truncate HTTP error bodies before sanitizeMessage, leaking OAuth token prefixes （来源：S6b-R2-03 (S6b R2)）

- **类别**：`security`
- **证据位置**：`src/quota/cursor.ts:45-47`、`src/quota/cursor.ts:352-357`、`src/quota/grok-build.ts:81-83`、`src/quota/grok-build.ts:309-314`
- **触发路径**：agent tick / runOnce() -> runQuotaRefresh() -> runConfiguredProviders() -> cursorProvider.fetch() / grokBuildProvider.fetch()
- **问题描述**：Both createCursorProvider and createGrokBuildProvider truncate non-OK HTTP error bodies via text.slice(0, 300) BEFORE calling sanitizeMessage(..., auth.accessToken). sanitizeMessage performs an exact substring replacement of the full auth.accessToken. If the upstream response contains auth.accessToken starting before index 300 and extending past index 300, slicing first truncates the token so sanitizeMessage fails to match it, returning up to 299 characters of the raw OAuth bearer token prefix in error.message.
- **源码/运行态证据**：Probe s6b-r2-quota-sanitization.probe.test.ts passed: with a 260-char preamble before a 108-char JWT in a 401 response, both cursorProvider.fetch() and grokBuildProvider.fetch() returned error.message containing the unredacted 20-char JWT prefix (eyJhbGciOiJSUzI1NiIs) and no [REDACTED] marker.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r2-quota-sanitization.probe.test.ts`
  - 观察结果：PASS (reproduces S6b-R2-03): both cursorProvider and grokBuildProvider leak unredacted JWT prefix when token spans 300-char boundary
- **影响量化**：Partial OAuth JWT/bearer token prefixes leak into QuotaProviderResult.error.message on HTTP error responses that echo credentials after a ~250-char preamble.
- **修复方案**：
  - **摘要**：Run sanitizeMessage on full response text before truncating to 300 chars in quota/cursor.ts and quota/grok-build.ts
  - **草案（Code / SQL / Index）**：Call sanitizeMessage(text, auth.accessToken).slice(0, 300) (redact before slicing), and also truncate sanitized fetch_error messages in both providers.
  - **回归测试**：tests/evaluator/backend-review/s6b-r2-quota-sanitization.probe.test.ts (flip to assert secretJwt prefix is absent and [REDACTED] is present)
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-94 [P3] selectClaudeLegacyCleanup includes untouched rowsSkippedNoSession tokens in tokensBefore, overstating tokensReclaimed （来源：S5-R3-02 (S5 R3)）

- **类别**：`bug`
- **证据位置**：`src/server/cleanup.ts:27-32`、`src/server/cleanup.ts:41-53`、`app/api/admin/cleanup-claude-legacy/route.ts:37-40`
- **触发路径**：POST /api/admin/cleanup-claude-legacy
- **问题描述**：In selectClaudeLegacyCleanup (src/server/cleanup.ts:27-32), tokensBefore accumulates row.totalTokens for every input row in oldRows, including rows with !row.sessionId that are skipped (rowsSkippedNoSession += 1) and never updated or deleted. Meanwhile tokensAfterCleanup only accumulates kept rows from groups (lines 41-53). Consequently app/api/admin/cleanup-claude-legacy/route.ts:39 computes tokensReclaimed = plan.tokensBefore - plan.tokensAfterCleanup and includes all untouched null-sessionId rows' tokens in tokensReclaimed, misreporting the cleanup impact to operators.
- **源码/运行态证据**：1. src/server/cleanup.ts:27-32 adds row.totalTokens to tokensBefore before checking if (!row.sessionId) continue. 2. src/server/cleanup.ts:41-53 only adds keep.totalTokens for non-existing groups to tokensAfterCleanup. 3. app/api/admin/cleanup-claude-legacy/route.ts:39 computes tokensReclaimed: plan.tokensBefore - plan.tokensAfterCleanup. 4. Probe with one 500,000-token null-sessionId row and two 1,000/2,000-token duplicate rows yields rowsSkippedNoSession=1, toDelete=['evt-dup-1'] (1,000 tokens deleted), yet tokensBefore=503,000, tokensAfterCleanup=2,000, and tokensReclaimed=501,000.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s5-r3-tz-and-cleanup.probe.test.ts`
  - 观察结果：PASS (defect reproduced): rowsSkippedNoSession=1, toDelete=['evt-dup-1'], tokensBefore=503000, tokensAfterCleanup=2000, tokensReclaimed=501000.
- **影响量化**：Admin dry-run and execution responses from POST /api/admin/cleanup-claude-legacy overstate tokensReclaimed by 100% of the token volume of skipped rows with null sessionId, potentially misleading operators about how much duplicate data will be removed.
- **修复方案**：
  - **摘要**：Include untouched rowsSkippedNoSession tokens in tokensAfterCleanup (or compute tokensReclaimed solely from deleted rows) so dry-run and execution summaries accurately report reclaimed tokens.
  - **草案（Code / SQL / Index）**：In src/server/cleanup.ts:28-32, either move `tokensBefore += row.totalTokens;` below the `!row.sessionId` guard (or add `tokensAfterCleanup += row.totalTokens;` when skipping `!row.sessionId`, or track `tokensReclaimed` explicitly from `toDelete` rows).
  - **回归测试**：Flip tests/evaluator/backend-review/s5-r3-tz-and-cleanup.probe.test.ts S5-R3-02 to assert tokensAfterCleanup includes skipped no-session rows (or compute tokensReclaimed directly from deleted rows).
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-95 [P3] parseAiderUsage passes history file path instead of dirname(file) to findWorkspaceFromPath, misnaming root-level projects （来源：S6b-R3-03 (S6b R3)）

- **类别**：`bug`
- **证据位置**：`src/parsers/aider.ts:93`、`src/cli/project.ts:9-18`
- **触发路径**：`collectEvents` -> `parseAiderUsage` -> `parseHistoryFile` on a `.aider.chat.history.md` directly inside a non-git `projectRoot`.
- **问题描述**：`parseAiderUsage` passes the `.aider.chat.history.md` file path (`file`) instead of its parent directory (`dirname(file)`) to `findWorkspaceFromPath(file, config.projectRoots)`. When `.aider.chat.history.md` lives directly inside a configured `projectRoot` without a `.git` directory, `findWorkspaceFromPath` checks `dirname(current) === root` on the first iteration and returns the markdown file path itself as `workspacePath` and `".aider.chat.history.md"` as `projectName`.
- **源码/运行态证据**：`src/parsers/aider.ts:93` calls `findWorkspaceFromPath(file, config.projectRoots) ?? null` (whereas `src/cli/project.ts:14` matches `dirname(current) === root`). Probe `S6b-R3-03` placed `.aider.chat.history.md` inside a `projectRoot` temp dir without `.git` and observed `workspacePath === "<projectRoot>/.aider.chat.history.md"` and `projectName === ".aider.chat.history.md"`.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s6b-r3-parsers-and-quota.probe.test.ts`
  - 观察结果：Passed (3/3): `reproduces S6b-R3-03` confirmed `workspacePath` is `<projectRoot>/.aider.chat.history.md` and `projectName` is `".aider.chat.history.md"`.
- **影响量化**：Aider history files located directly inside a non-git `projectRoot` create a bogus `Project` row named `".aider.chat.history.md"` with a file path as `workspacePath`.
- **修复方案**：
  - **摘要**：Pass `dirname(file)` instead of `file` to `findWorkspaceFromPath` in `src/parsers/aider.ts:93`.
  - **草案（Code / SQL / Index）**：Import `dirname` from `"node:path"` in `src/parsers/aider.ts` and pass `dirname(file)` to `findWorkspaceFromPath(dirname(file), config.projectRoots)` at line 93.
  - **回归测试**：Flip probe `S6b-R3-03` to assert `workspacePath === projectRoot` and `projectName === basename(projectRoot)`.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-96 [P3] ADMIN_TOKEN review/relookup leaves stale reviewedById and manual edit retains stale lookup notes/sourceUrl （来源：S4-R1-10 (S4 R1)）

- **类别**：`maintainability`
- **证据位置**：`app/api/admin/pricing/review/route.ts:43-50`、`src/server/pricing/review.ts:53-94`
- **触发路径**：POST /api/admin/pricing/review via ADMIN_TOKEN or action='edit'
- **问题描述**：In POST /api/admin/pricing/review, setting reviewedById: authz.userId ?? undefined omits the update when an ADMIN_TOKEN caller (userId=null) reviews or relookups a row, leaving the previous user's reviewedById attached to the modified/reset row. Additionally, edit does not clear stale notes, sourceUrl, or rawLookup from prior automated/LLM lookups.
- **源码/运行态证据**：Probe S4-R1-10 passed against PostgreSQL: after an ADMIN_TOKEN relookup on a row previously reviewed by 'previous-human-admin', ModelPrice.reviewedById remained 'previous-human-admin'.
- **复现方法与实测结果（`kind=probe`）**：
  - 命令：`BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review npx vitest run tests/evaluator/backend-review/s4-r1-pricing-pipeline.probe.test.ts`
  - 观察结果：PASS (reproduces S4-R1-10): updated.reviewedById remained 'previous-human-admin' after ADMIN_TOKEN relookup.
- **影响量化**：Audit trail inaccurately attributes ADMIN_TOKEN actions or reset rows to an earlier human reviewer, and manual edits retain stale LLM warning notes.
- **修复方案**：
  - **摘要**：Set reviewedById explicitly (null for ADMIN_TOKEN / relookup) and clear stale automated lookup metadata on manual price edit.
  - **草案（Code / SQL / Index）**：In app/api/admin/pricing/review/route.ts:47, set reviewedById: authz.userId (explicit null when authorized via ADMIN_TOKEN) or null on relookup, and clear notes/sourceUrl/rawLookup on manual edit in src/server/pricing/review.ts.
  - **回归测试**：Assert ADMIN_TOKEN review/relookup clears reviewedById to null (or 'admin_token') and edit clears stale notes/sourceUrl/rawLookup.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

### B-97 [P3] DB pool sizing vs SSR fan-out, unguarded /api/health error message, and unused CollectorState table （来源：S5-R1-09 (S5 R1)）

- **类别**：`reliability`
- **证据位置**：`docker-compose.yml:38`、`src/server/db.ts:1-11`、`app/api/health/route.ts:13-27`、`app/page.tsx:82-198`、`app/projects/[id]/page.tsx:26-91`、`prisma/schema.prisma:255-268`
- **触发路径**：Concurrent dashboard renders (`/` and `/projects/[id]`) and `GET /api/health` on DB error
- **问题描述**：(1) docker-compose.yml:38 configures `connection_limit=20&pool_timeout=20` on the single Next.js app instance without a `statement_timeout`, whereas a single cold HomePage render (`app/page.tsx`) fans out ~27 concurrent Prisma queries across streamed Suspense sections (`getSummary` alone issues 10 parallel UsageEvent queries) and `app/projects/[id]/page.tsx:86` fans out up to 20 parallel `getBatchCost` queries + 9 other queries (~29 concurrent queries). Under concurrent users/AutoRefresh + slow queries (`501 ms` getDailyCost, `254 ms` getQuotaLatest, `776 ms` events), the 20-connection pool can queue and starve `/api/health` (whose `curl -fsS` in deploy-vps.yml:238 also has no `--max-time` and shares the same pool). (2) `app/api/health/route.ts:25` returns raw `error.message` unauthenticated on DB failure, potentially exposing internal DB details; `CollectorState` (`prisma/schema.prisma:255-268`) is an unused dead table with zero references in `src/` or `app/`.
- **源码/运行态证据**：Static inspection of docker-compose.yml:38, app/page.tsx (getSummary 10 parallel queries + 6 other cached summary calls + getQuotaLatest + requireSession + getUserTimezone), app/projects/[id]/page.tsx:86 (Promise.all over up to 20 harnessProjects), app/api/health/route.ts:13-27, and grep showing 0 references to collectorState in src/ and app/.
- **复现方法与实测结果（`kind=static`）**：
  - 命令：`rg -n "collectorState" src/ app/ && sed -n '38p' docker-compose.yml && sed -n '20,28p' app/api/health/route.ts`
  - 观察结果：Confirmed 0 references to collectorState in src/ and app/, connection_limit=20&pool_timeout=20 in docker-compose.yml:38, and raw error.message returned in app/api/health/route.ts:25.
- **影响量化**：Pool queueing under multi-user/AutoRefresh bursts, potential slow-query pile-up without statement_timeout, and minor internal error disclosure on /api/health.
- **修复方案**：
  - **摘要**：Size DB pool/statement_timeout for Next.js query fan-out, sanitize /api/health 503 error output, and clean up dead CollectorState model.
  - **草案（Code / SQL / Index）**：1) Tune connection_limit (e.g. 30-40, within Postgres max_connections=100) and set `statement_timeout=10000` (10s) on app connections (or pooler/PgBouncer) while reducing per-page query fan-out in summaries.ts. 2) Sanitize 503 error response in app/api/health/route.ts (log details server-side, return generic `database unavailable`) and add `--max-time 5` to deploy-vps.yml health check. 3) Drop unused CollectorState model when convenient.
  - **回归测试**：Unit test verifying /api/health returns a generic error string on DB failure without leaking raw Postgres connection errors.
  - **需数据库迁移**：`否` | **需协议变更**：`否` | **预估工作量**：`S`

## 已知问题复核状态表

以下为 `BL-BACKEND-REVIEW-spec.md` 与任务提示中预先登记的已知问题（不计入上述 97 项新发现），经本轮代码与临时库复核确认状态如下：

| 已知问题编号 | 描述摘要 | @HEAD 状态 | 核实依据 |
|---|---|---|---|
| F-07 | 30s `router.refresh()` 整树刷新放大全局查询与重渲染 | 仍在（still_present） | `app/page.tsx:45,106`、`app/devices/page.tsx:86`、`app/devices/[id]/page.tsx:127`、`app/harness/[id]/page.tsx:73` 仍挂载 `<AutoRefresh />`。 |
| F-08 | Harness/Devices 列表无界查询与渲染、gate 缺少复合索引 | 仍在（still_present） | `app/harness/page.tsx:44-64`、`app/devices/page.tsx:145-149` 仍无 `take`/cursor 分页，`prisma/schema.prisma:456-459` 仍无 `(userId, consumedAt, decisionAt, raisedAt)` 复合索引。 |
| F-14 | 全局待批徽章后台轮询 + 每次挂载/上报无条件写 timezone | 仍在（still_present） | `app/_components/pending-gates-badge.tsx:17-35` 无可见性守卫；`app/api/usage/events/batch/route.ts:20` -> `src/server/timezone.ts:38-44` 每次 batch POST 仍无条件执行 `prisma.user.update`。 |
| F-29 | 详情页 uncached 聚合重复扫描相同数据 | 仍在（still_present） | `src/server/summaries.ts:245,404,575,625,792`（`getDeviceDetail`、`getModelDetail`、`getDailyForModel`、`getDailyForDevice`、`getProjectDetail`）仍未缓存。 |
| F-36 | Quota 采集失败/授权失效不到达 UI，且绕过代理感知 fetch | 仍在（still_present） | `src/quota/codex-chatgpt.ts:59`、`src/quota/cursor.ts:312,340`、`src/quota/grok-build.ts:274,299` 仍直接调原生 `fetch`；`src/quota/run.ts:29-59` 仅写本地 `state.json`，无任何服务端/UI 读取。 |
| F-37 | `QuotaSnapshot` 仅追加写入，最新窗口查询随历史无界增长 | 仍在（still_present） | `app/api/quota/snapshots/batch/route.ts:55` 仍执行 `createMany` 追加；`src/server/quota.ts:47-57` 在 `review-seed-heavy`（118,657 行）上执行 `Seq Scan` + 24MB 磁盘外排耗时 308.8 ms。 |
| F-38 | Quota 批量入库 API 缺少运行时 schema 与负载上限 | 仍在（still_present） | `app/api/quota/snapshots/batch/route.ts:27-56` 无体量/数组上限及类型校验；探针 `s1-r1-write-path.probe.test.ts` 发送 `utilization=100` 仍触发未捕获 Postgres `22003` numeric overflow 500。 |
| BL-COST-PERF | F-07 / F-08 / F-14 / F-29 性能治理集群 | 仍在（still_present） | 见上述 F-07/F-08/F-14/F-29 核实结果。 |
| BL-FRONTEND-REVIEW-REMAINDER | 2026-08-10 前端审查剩余项（如 `/api/quota/latest` 重定向等前端交互与边界） | 仍在（部分涉及后端入口） | 前后端剩余非安全项尚未立项执行；其中 `app/api/quota/latest/route.ts` 307 重定向等细节仍在（归入 `B-43`）。 |
| BL-CI-SIGTERM-FLAKE | `agent-lifecycle` SIGTERM 锁竞态 | 仍在（still_present） | `src/cli/agent.ts:131-160` 仍在安装 `process.on('SIGTERM', shutdown)` 之前调用 `acquireAgentLock()`。 |
| BL-ENROLL-SUCCESS-PREDICATE | 注册成功判断强依赖 `deviceName` | 仍在（still_present） | `app/_components/enroll-flow-card.tsx:97` 仍要求 `status.deviceName`，`app/api/admin/enrollment-tokens/[id]/route.ts:21-34` 仍返回 `deviceName`。 |
| BL-GATE-SIG-ECHO-REVIEW | `POST /api/harness/gates` 响应回显 `sig` | 仍在（still_present） | `app/api/harness/gates/route.ts:132-142` 仍在响应 JSON 中返回 `sig`。 |
| BL-DEVICE-DECOUPLE | `Device` 表与 Harness 同步列耦合 | 仍在（still_present） | `prisma/schema.prisma:123-125` 与 `app/api/devices/heartbeat/route.ts:153-170` 仍将 `lastHarnessSyncAt`/`harnessSyncStatus`/`harnessDiagnostics` 存在 `Device` 表。 |
| BL-MODE-INTENT-DELIVERY | `head_mismatch` 终态化、被拒 intent 未持久化、缺少失败通知 | 仍在（still_present） | `src/cli/harness-mode-intents.ts:383` 与 `src/cli/harness.ts:461-469` 仍将 `head_mismatch` 报为终态 `failed`，`relay/route.ts:144-149` 仍置终态。 |
| BL-AGENT-SUPPLY-CHAIN | 安装脚本版本固定 / SHA 校验 / `--purge` / Windows CI | 仍在（still_present） | `src/cli/index.ts:87-89` 与 `src/cli/service.ts:170-192` 仍无 `uninstall-service --purge` 选项。 |
| BL-SECURITY-P1 (F001–F008) | 安全与一致性 P1 批次（`AUTH_SECRET` fail-closed、`callbackUrl`、深链、enroll 绑定、tooltip XSS、gate CAS、quota accountKey 分组、closed-batch 缓存等） | 已修复（fixed） | 代码核实 `harness/gates/route.ts:112-130` CAS、`harness-cost.ts:293-323` `getClosedBatchCost`、`app/projects/[id]/page.tsx:36` `MAX_LINKED_HARNESS_PROJECTS = 20`、`src/server/quota.ts:48,89-99` `accountKey` 分组均已实装。 |

## 建议修复顺序与批次拆分

基于依赖关系（数据库迁移、Agent 能力版本 `AGENT_FEATURE_VERSION`、热路径耦合度），建议拆分为以下 **7 个修复批次** 并按序推进：

### 1. `BL-BACKEND-FIX-SECURITY-DATA`（阻断级：安全漏洞与核心计费/写入正确性，最优先）
- **包含**：`B-01` [P0] OpenCode streaming 游标丢失、`B-24` [P1] 闸门重提保留旧 `decisionSig` 重放、`B-25` [P1] 未清洗 `model` 污染 `ModelPrice` 与 LLM 注入、`B-02` [P1] `ingestUsageEvents` 字段边界/NUL 清洗、`B-03` [P1] `ensureProject` 并发重复行与改名、`B-05` [P1] 跨项目 `dispatch:<taskId>` 碰撞、`B-06` [P1] 定价扫描卡死 `failed`/`detected`、`B-04` [P1] `/api/summary` 时区硬编码、`B-21` [P1] `/api/events?take=-N` 越界。
- **配套纳入 P2**：`B-45`（原型键 `constructor`/`__proto__` `NaN` 污染）、`B-26`/`B-27`/`B-29`/`B-30`/`B-31`/`B-32`（`ingest` 一致性与回退修复、时区校验收紧）、`B-87`（`ADMIN_TOKEN`/cookie/malformed JSON 500 收口）。
- **数据库迁移**：需 1 个轻量约束迁移（`B-03` 名称唯一部分索引；其余为纯代码校验与隔离）。
- **协议 / `AGENT_FEATURE_VERSION`**：服务端可兼容旧格式 `dispatch:<taskId>` 读取，**无需升级 `AGENT_FEATURE_VERSION`**。

### 2. `BL-BACKEND-FIX-PERF-INDEX`（性能阻断级：热路径索引治理、冗余扫描消除与并发事务稳定性）
- **包含**：`B-18` [P1] 清理 7 个冗余索引（~163 MB）并补齐缺失复合/部分索引、`B-17` [P1] `/events` 游标分页去 OR + `(userId, occurredAt, id)` 索引、`B-15` [P1] `/models/[model]` 9 查询合并 + `(userId, model, occurredAt)` 索引、`B-16` [P1] `loadPhaseUsage` 标量时间界 + `(userId, repoKey, occurredAt)` 索引、`B-13` [P1] 消除 `summaries.ts` 2x–3x 重复扫描、`B-14` [P1] 日图合并单次扫描与优化排序、`B-22` [P1] `mode-intents` 补 `retrySerializableTransaction` 与指数退避抖动。
- **配套纳入 P2**：`B-60`/`B-61`/`B-62`/`B-63`/`B-64`/`B-65`/`B-66`（`rawJson` 投影裁剪、详情 404 前置、`Suspense` `React.cache()` 去重、外键补索引、`Serializable` `maxWait`/`timeout` 与 `P2028` 处理、迁移 `CONCURRENTLY` + `lock_timeout`、`docker-compose` `shm_size` 与 PG 时区固定）。
- **数据库迁移**：**需要**（建议作为独立索引迁移执行，严格遵循 `B-65`：`CREATE INDEX CONCURRENTLY` + `DROP INDEX CONCURRENTLY`，避免线上锁表）。建议与 `BL-COST-PERF` 统筹排期。
- **协议 / `AGENT_FEATURE_VERSION`**：纯服务端，**无需升级**。

### 3. `BL-BACKEND-FIX-AGENT-RELIABILITY`（Agent 端 P0/P1：本地队列防丢、大文件流式化、Parser/Dispatch 修复）
- **包含**：`B-07` [P1] `runOnce`/`collect`/`sync` 队列竞态丢数、`B-19` [P1] `writeQueue` `O(N^2)` 改 ack sidecar/定期压缩、`B-20` [P1] JSONL 解析器流式寻址（替代整文件驻留内存）、`B-08` [P1] `git.ts` 缓存作用域化与超时、`B-09` [P1] `applyHarnessDecisions` 文件锁与 `git commit` 失败回滚、`B-10` [P1] `readRegistry` 修复 `tool-integrations/1` / subagent / a2a 识别、`B-11` [P1] Codex 跨文件 `highWater` 持久化、`B-12` [P1] Aider 截断碰撞与增量游标、`B-23` [P1] 顶层 `new ProxyAgent()` 异常保护。
- **配套纳入 Agent P2**：`B-47`～`B-57`（`cursor`/`grok-build` 前缀去重与 `env` 读取、antigravity 时间戳与 Windows `execFile`、4xx 毒丸队列隔离、`agentFetch` 独立超时、`state.json.lastError` 保留、Git URL 凭据脱敏、`credentials.json` `0o600` 权限、`runAgent` 单飞锁与热配置、quota provider 并行与 token 脱敏等）。
- **数据库迁移**：不需要。
- **`AGENT_FEATURE_VERSION` 评估**：`B-01`（OpenCode 增量修复）、`B-10`（`tool-integrations/1` 报告修复）、`B-11`（Codex highWater）、`B-12`（Aider 截断稳定 ID）属于“老版本 Agent 会持续少报/错报并与新数据冲突的解析器与控制面修复”（参照 `src/shared/agent-feature-version.ts:14-17,21-23` 先例），**建议在此批次发版时评估将 `AGENT_FEATURE_VERSION` 与 `MIN_AGENT_FEATURE_VERSION` 同步从 `9` 升至 `10`**，提示本机常驻 daemon 升级。

### 4. `BL-BACKEND-FIX-HARNESS-CONTROL`（Harness 控制面 P2 健壮性与协议边缘对齐）
- **包含**：`B-34`～`B-38`、`B-67`～`B-72`（`report` 50 条 dispatchRun 增量差分避免每分钟重写 157 次、`relay` 64KB 截断前不标 relayed、`mode-intents` 事务外 TOCTOU 与 whitespace `user.name`、gate G1->G2 替换防死循环、`relay` 过期竞态、`autonomy.last_halt.at` 校验修正、`readBoundedJson` 节点上限调优、`notifyPendingGate` 异步化与日志、`dispatch` `projectId` 回填与 `INT4` 防溢出、`heartbeat` 拒绝陈旧 daemon 时不覆盖元数据）。
- **数据库迁移**：不需要（可选对 `UsageEvent` 汇总列或 `HarnessBatchArchive` 保留策略另行评估）。可与 `BL-MODE-INTENT-DELIVERY` / `BL-GATE-SIG-ECHO-REVIEW` 合并处理。

### 5. `BL-BACKEND-FIX-PRICING-OPS`（定价流水线、管理端点与历史清理 P2）
- **包含**：`B-39`～`B-44`、`B-73`～`B-78`（定价 `normalizePrice` 拒绝负值/`NaN`、`review` 乐观并发防 `approve` vs `relookup` 竞态、`lookup` 并发去重与 `updatedAt` 围栏、`Decimal(14,8)` 上限校验、`sources`/`llm-fallback` 空字符串不再 coercion 为 `$0`、`cleanup-claude-legacy` 修复 `null sessionId` `P2002` 崩溃并分批事务、`getPricingQueue` 消除冗余 `_sum` 全扫）。

### 6. `BL-BACKEND-FIX-READ-CORRECTNESS`（统计口径边缘修正与数据保留 P2）
- **包含**：`B-28`、`B-33`、`B-43`、`B-46`、`B-58`、`B-59`（`getProjectSummary('gitOnly')` SQL 下推、`unknownProjectTokens` 纳入 `projectId: null`、`buildPhaseIntervals` 同毫秒序列号、`getBreakdown` `null` vs `'unknown'` 键碰撞、半开区间 `toMs` 桶边界、DST Fall Back 首日丢 1 小时、`wallClockToUtc` 边界保护、`model` 双重 `decodeURIComponent`、`App`/归档/Session/Token 保留期清理策略）。

### 7. `BL-BACKEND-FIX-P3`（低风险代码健康与可维护性 P3）
- **包含**：`B-94`、`B-95`、`B-96`、`B-97`（`parseAiderUsage` 传 `dirname(file)`、`ADMIN_TOKEN` 审阅元数据清理、`selectClaudeLegacyCleanup` `tokensBefore` 统计口径、DB 连接池/`/api/health` 错误脱敏/废弃 `CollectorState` 表评估）。

## 已证伪 / 剔除附录

- **完全证伪剔除项**：**0 项**。37 项原报 P0/P1 发现经独立对抗子代理编写真实数据库/代码探针复核后，无一完全证伪。
- **跨切片真重复合并项（4 项，保留最强证据并合并源 ID）**：
  1. `S2-R1-03` 合并入 `B-17`（主源 `S5-R1-01`，同为 `src/server/events-cursor.ts:32-41` OR 游标谓词退化为反向扫）。
  2. `S3-R1-02` 合并入 `B-22`（主源 `S5-R1-03`，同为 `app/api/harness/mode-intents/route.ts:215-240` 缺失 `retrySerializableTransaction`；注：`S3-R1-02` 单独在对抗复核中因仅由人工低频调用且可重试而降级为 P2，而 `S5-R1-03` 连同 `serializable-transaction.ts` 无退避抖动在真实 4–5 并发下实测 22.5%–40% 500 失败而被确认为 P1）。
  3. `S5-R2-01` 合并入 `B-32`（主源 `S2-R2-01`，同为 `src/server/timezone.ts:7-15` 接受 PG 拒绝的 ICU 别名及 16 小时 POSIX 反号偏移）。
  4. `S2-R2-03` 合并入 `B-45`（主源 `S4-R2-01`，同为 `src/shared/model-pricing.ts:162,182,204` 等明文对象属性访问导致 `constructor`/`__proto__` `NaN` 污染）。
- **对抗复核降级项（11 项，均已按降级后的最终级别 `P2` 编入正文）**：
  - `S1-R1-03` -> 现 `B-26`（原报 `P1` 降级为 `P2`）：The server-side defects in src/server/ingest.ts are real, but the claimed P1 high-probability CLI trigger is partially falsified: (1) Claim (1) attributes intra-batch duplicate inversion to src/cli/sync.ts sorting newestFirst, yet every standard CLI caller (runOnce in src/cli/agent.ts:57 and collect in src/cli/index.ts:53) runs dedupeBySourceEventId before syncEvents, and parseClaudeUsage groups per message.id — so normal CLI runs do not send intra-batch duplicates (confirmed by falsify-s1-r1-03.probe.test.ts). Intra-batch inversion only triggers on direct API callers bypassing CLI dedup (or rare legacy-Codex-queue canonicalization collisions). (2) Claim (2) (non-monotonic overwrite in COMPARABLE_FIELDS using !==, plus findMany outside prisma.$transaction) is real, but under a normal fv=9 daemon (serialized by acquireAgentLock and syncing flag, advancing append-only cursors) partial snapshots are not uploaded after final snapshots; triggering it requires an edge-case race (e.g., unlocked `tokenizer run` / `collect+sync` overlapping `tokenizer agent` mid-stream, delayed retry after a newer upload, or fv=2..8 concurrent instances). Per the spec rubric, an edge-case race rather than a high-probability trigger is P2 rather than P1.
  - `S2-R1-02` -> 现 `B-28`（原报 `P1` 降级为 `P2`）：The defect in `src/server/summaries.ts:731-746, 786-787` is real and reproduces as claimed (and is not a test-environment false positive), but its stated P1 severity is inflated relative to the batch rubric (`P1` = high-probability wrong results / hot-path full scan degradation; `P2` = edge-case bugs, moderate waste).
  - `S2-R1-06` -> 现 `B-29`（原报 `P1` 降级为 `P2`）：The bug is real and cannot be refuted: `getSummaryImpl` (`src/server/summaries.ts:121, 166-167`) filters `unknownProject` with `project: { name: "Unknown Project" }`, which forces `j1.id IS NOT NULL` and excludes `UsageEvent` rows with `projectId IS NULL`, while `getProjectSummaryImpl`, `getDeviceDetail`, `getModelDetail`, and `app/events/page.tsx` all classify `projectId: null` as "Unknown Project" / "Unknown". However, P1 ("high-probability wrong results") is overstated and should be downgraded to P2 ("edge-case bugs"): (1) The cited ">51% undercount" on `review-seed-heavy` comes from `seed.ts:666` (`rand() < 0.005 ? null : project.id`), not normal production ingestion; (2) in production `ingestUsageEvents` (`src/server/ingest.ts:54, 99-111, 156-172`), normal unattributed events without `repoKey`/`workspacePath`/`projectName` are linked to a `Project` row named `"Unknown Project"` and ARE counted by `getSummaryImpl`; (3) `projectId` only becomes `null` in edge cases—when `ensureProject` throws (`ingest.ts:160-164`, e.g., concurrent P2002 race or pre-sanitization NUL byte), when `POST /api/harness/report` materializes dispatch usage before a `Project` row exists (`app/api/harness/report/route.ts:492-495, 875`), or on manual `Project` deletion (`prisma/schema.prisma:215` `onDelete: SetNull`, with no product delete API); and (4) impact is confined to the secondary Data Quality card metric (`unknownProjectBillable` / `unknownProjectTokens`) with zero effect on billing/cost, total/billable token KPIs, or rankings.
  - `S2-R1-08` -> 现 `B-30`（原报 `P1` 降级为 `P2`）：The defect is real and end-to-end reproducible: `src/server/harness-detail.ts:85` and `app/projects/[id]/page.tsx:46` load `HarnessTransition` in `[{ observedAt: "desc" }, { id: "desc" }]` order, while `buildPhaseIntervals` (`src/server/harness-cost.ts:88`) sorts only by `observedAt` ascending and preserves descending `id` order for same-millisecond rows (and `TransitionLike` omits `id`). Concurrent `POST /api/harness/report` requests landing in the same 1ms `new Date()` at `app/api/harness/report/route.ts:491` (outside `retrySerializableTransaction`) can indeed write two transitions with equal `observedAt`. However, severity P1 ("high-probability wrong results / races") does not hold: the daemon polls single-flight every 60s (`HARNESS_BASE_MS = 60_000`), sequential `POST /api/harness/report` calls exceed 1ms each, the seeded DB has 0 same-ms collisions across 4,062 transitions, and hitting the bug in production requires two separate callers reading different `progress.json` snapshots to execute `new Date()` on the server within the same 1-millisecond window (or an NTP backward clock step). Under the rubric, this is a P2 edge-case bug.
  - `S3-R1-01` -> 现 `B-65`（原报 `P1` 降级为 `P2`）：The write amplification and 157 sequential Prisma operations inside a Serializable Device-locked transaction are real (`app/api/harness/report/route.ts:499-526,611-615,753-763,798-899`, `src/cli/harness-dispatch.ts:444-487`), rewriting 50 unchanged `HarnessDispatchRun` rows (`changedDispatchXmins: 50`) plus `HarnessProject`/`Device`/`DeviceToken` every 60s. However, it does not meet either P1 criterion in `BL-BACKEND-REVIEW-spec.md`: (1) no wrong results or high-probability race failures — `src/cli/agent.ts:200,228-231` single-flights `runHarnessSync` and `src/cli/harness.ts:340` reports projects sequentially before relay/decisions, so normal daemon overlap is at most 2-way (`heartbeat` + `report`), which `retrySerializableTransaction` (`MAX_SERIALIZABLE_ATTEMPTS = 3`) deterministically recovers (both 2-way and 4-way collision tests returned 100% HTTP 200); (2) no degradation with data growth or full-table scan on a hot path — `dispatchRuns` is capped at 50 client/server-side, `EXPLAIN (ANALYZE, BUFFERS)` confirms index scans (`0.040 ms` on `HarnessDispatchRun`, `0.235 ms` on `UsageEvent`, `0.627 ms` on `HarnessGate`), and warmed report latency is flat at `50` vs `2,050` historical runs (`134.4–208.4 ms` vs `110.7–136.8 ms`). Also `UsageEvent.upsert({ update: {} })` does not rewrite existing `UsageEvent` rows (`changedUsageXmins: 0`), though it still adds 100 no-op query round-trips. Therefore this is moderate performance waste and unnecessary lock-hold/WAL churn, matching P2.
  - `S3-R1-02` -> 现 `B-22`（原报 `P1` 降级为 `P2`）：The defect is real: `POST /api/harness/mode-intents` (`app/api/harness/mode-intents/route.ts:215-240`) runs a `Serializable` `prisma.$transaction` without `retrySerializableTransaction()`, unlike every other `Serializable` transaction in S3 (`heartbeat`, `enroll`, `report`, `harness-relay-identity`). Independent probing confirms unhandled `PrismaClientKnownRequestError` `P2034` escapes `POST` even under 2-way `POST` concurrency (9/10 pairs) and when `POST` overlaps with `GET /api/harness/mode-intents/relay` (2/36) or `POST /api/harness/mode-intents/relay` ACK (5/36), while the relay endpoints recover via `retrySerializableTransaction`.
  - `S4-R1-01` -> 现 `B-66`（原报 `P1` 降级为 `P2`）：The technical defect is real and verified: getPricingQueue() runs an uncached global UsageEvent groupBy with SUM() on every /admin/pricing render and router.refresh() (~347 ms, 53,368 heap pages / 417 MB Parallel Seq Scan on 503k rows), and POST /api/admin/pricing/scan passes an unused _sum: { totalTokens: true } that forces a Parallel Seq Scan (~78-248 ms, 53,368 heap pages) instead of a Parallel Index Only Scan on UsageEvent_model_idx (~52 ms). However, P1 requires a full scan on a hot path ("EXPLAIN proves a full scan on a hot path"). Both /admin/pricing and /api/admin/pricing/scan are strictly admin-only (requireAdmin / authorizeAdminRequest), navbar linking uses prefetch={false} (src/components/navbar/index.tsx:138), and /admin/pricing has no AutoRefresh polling—queries execute only on manual admin navigation or manual button clicks. Per the spec rubric and repo precedent (docs/test-reports/frontend-code-review-2026-08-10.md F-13 and F-29, where uncached user-facing UsageEvent groupBy scans even with 30s AutoRefresh were rated P2), this is moderate waste on a low-frequency admin surface rather than a hot-path P1. Also note the "~98x fewer buffers" claim for Index Only Scan holds only when the table is vacuumed (Heap Fetches=0); with unvacuumed writes (observed live: n_dead_tup=7583, Heap Fetches=74782), PostgreSQL still hits shared buffers for visibility checks, though it still avoids reading/summing totalTokens across all rows.
  - `S4-R1-03` -> 现 `B-42`（原报 `P1` 降级为 `P2`）：The underlying numeric-coercion bug is real, so it is not refuted, but P1 (high-probability wrong results) is overstated and downgrades to P2 (edge-case / input-validation robustness bug): (1) Contrary to the description, `perMillion()` in `src/server/pricing/sources.ts:18` already rejects booleans, null, and arrays (`Number.NaN` -> `null`); only empty/whitespace strings (`""`, `"   "`) coerce to `0`. (2) Standard OpenRouter (`/api/v1/models`) and LiteLLM (`model_prices_and_context_window.json`) schemas omit unsupported cache fields or emit `null`/floats rather than `""`, and `PRICING_AUTO_ENABLED` defaults to `0` (`docker-compose.yml:54`, `.github/workflows/deploy-vps.yml:208`). Even if OpenRouter emitted `""`, any LiteLLM match with valid or `null` cache tiers takes `primary = litellm` and routes to `pending_review` via conflict or `derived: true`; `auto_applied` `$0` requires `primary` itself to carry `""`/`"   "` with all four tiers non-null. (3) `lookupPriceViaLLM()` (`src/server/pricing/llm-fallback.ts:53-61`) does coerce `""`, `" "`, booleans, `[]`, and `null` (for `input`/`output`), but `runPriceLookups()` (`src/server/pricing/lookup.ts:88-100`) always saves LLM output as `status: "pending_review"`, which is excluded from `BILLABLE_STATUSES` (`src/shared/model-price.ts:28-31`) and `loadEffectivePrices()` (`src/server/model-prices.ts:19`), so it cannot auto-apply $0 billing without human review.
  - `S6b-R1-05` -> 现 `B-87`（原报 `P1` 降级为 `P2`）：The underlying missing try/catch guards (opencode.ts:92 before try/catch, unguarded readdirSync/statSync/readJsonlFile in claude.ts/codex.ts/kimicode.ts, and no per-parser try/catch in collect.ts:25-64) are real and can abort collectEvents/runOnce, discarding events from other sources. However, the P1 premise that corrupt or locked opencode.db throws uncaught at line 92 is falsified: both corrupt bytes (SQLITE_NOTADB) and exclusive locks (SQLITE_BUSY) succeed at `new Database(...)` and are caught by `try/catch` at opencode.ts:99-190, returning a warning without crashing. Only low-probability edge cases—SQLITE_CANTOPEN on open (EACCES, directory at dbPath, or sub-ms TOCTOU unlink after existsSync) or TOCTOU ENOENT/EACCES on user-owned session files—escape uncaught. Per BL-BACKEND-REVIEW-spec.md, edge-case bugs and missing fault-isolation/robustness gaps without a high-probability trigger are P2 rather than P1.
  - `S2-R2-01` -> 现 `B-32`（原报 `P1` 降级为 `P2`）：The P1 headline claim ("100% permanent HTTP 500 crash on /, /devices, /devices/[id], and /models/[model] for any user in India, Vietnam, Ukraine, Argentina, Nepal, Myanmar... absent from PostgreSQL 16 pg_timezone_names (Alpine/Debian tzdata without tzdata-legacy)") is false for the production and standard local Docker environment: docker-compose.yml:3 uses `postgres:16-alpine`, where all 418 `Intl.supportedValuesOf('timeZone')` zones (including all 18 legacy links such as Asia/Calcutta, Asia/Saigon, Europe/Kiev, America/Buenos_Aires, Asia/Katmandu, Asia/Rangoon) are present in `pg_timezone_names` and work in `AT TIME ZONE`. The 22023 failure only occurred on the audit scratch container `backend-review-pg` because it runs Debian 13 `postgres:16` (`16.16-1.pgdg13+1`) without `tzdata-legacy`. However, the secondary defect is real on `postgres:16-alpine` as well: `isValidIanaTimezone()` (`src/server/timezone.ts:7-15`) accepts bare ISO offset strings (`+08:00`, `-05:00`) via `PATCH /api/me/timezone`, `POST /api/usage/events/batch`, and `POST /api/devices/heartbeat` (and `TZ=GMT+8` in Node resolves to `+08:00`), which PostgreSQL `AT TIME ZONE` interprets with inverted POSIX sign (UTC-8) vs JS `Intl.DateTimeFormat` (`localDateRange`, `wallClockToUtc`, `utcToWallClock`, `bucketKeys`, `formatDateTime`) using ISO sign (UTC+8), shifting buckets by 16h; additionally, legacy ICU aliases remain a portability hazard on Debian 13+ Postgres without `tzdata-legacy`. Because normal browser/CLI IANA zones do not crash production `postgres:16-alpine` and offset strings are an edge case, severity downgrades from P1 to P2.
  - `S6a-R2-02` -> 现 `B-86`（原报 `P1` 降级为 `P2`）：Both underlying code defects are real and verified, but the finding is downgraded from P1 to P2 under the audit severity rubric (`P1 = high-probability wrong results / races, or clear degradation with data growth`; `P2 = edge-case bugs, moderate waste, robustness/observability gaps`). All writers to `queue.jsonl` at HEAD (`writeQueue` in src/cli/collect.ts:72-75 and `clearQueue` in src/cli/sync.ts:19-21) serialize objects via `JSON.stringify` and write via `writeFileAtomic` (temp file per PID/counter + `renameSync`), so whitespace-only or truncated lines do not occur in normal operation and require an edge-case trigger (legacy pre-atomic corruption, un-fsynced power loss/crash, or manual editing). Similarly, `runOnce()` leaving lines 40 and 54-67 outside `try/catch` while `runAgent()`'s `sync()` swallows errors is an observability/robustness gap that only misreports `lastSyncStatus: "success"` / omits `agent.log` when a pre-sync local step throws (and in daemon mode `runQuotaRefresh` and `runHarnessSync` in `tick()` continue running independently, unlike cron-mode `runOnce()`).

## 保留项与覆盖缺口

- **各切片审查状态**：S1、S2、S3、S4、S5、S6a、S6b 共 7 个切片全部完成 3 轮扫描，各切片 `errors` 均为空（0 个报错）。
- **文件覆盖率**：对照仓库 `git ls-files src/ app/api/ prisma/` 共 281 个受管文件，排除纯前端 UI 组件/样式目录（`src/components/`、`src/styles/`、`src/theme/`、`src/contexts/`、`src/types/`、`src/variables/`、`src/views/`、`src/utils/`、`src/routes.*`、`src/i18n/`）后，全部服务端 API、服务层、CLI、解析器、Quota 采集器、Schema 及全部 28 个迁移脚本均已覆盖审查；仅 `prisma/migrations/migration_lock.toml`、`src/AppWrappers.tsx`、`src/Fonts.tsx` 及 5 个极简共享 UI 类型/辅助文件（`src/shared/chart-type.ts`、`enrollment-status.ts`、`framework-version.ts`、`html-escape.ts`、`repo-link.ts`）未列入后端切片审查清单，不影响后端审查完整性。
- **运行态边界与并行说明**：所有数据库探针均针对本机临时 PostgreSQL 16（`503,239` 条合成 `UsageEvent`）实测完成；外部供应商 API（OpenAI/Codex、Cursor、Grok、Resend、LLM 定价回退）及代理通道按规格要求全部采用本地 mock，未向生产环境或第三方真实接口发起网络请求。此外，全部 66 个探针文件需在 `--no-file-parallelism` 顺序文件模式下运行（避免多 worker 对同库发起跨测试 `Serializable` 争抢导致测试间 SSI 误碰撞）。
