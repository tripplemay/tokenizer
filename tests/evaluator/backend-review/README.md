# BL-BACKEND-REVIEW 探针与合成数据说明

本目录包含 `BL-BACKEND-REVIEW`（基线提交 `efa13f51e5aeb61a1167097d3c793a6b1d9f30fc`，规格见 `docs/specs/BL-BACKEND-REVIEW-spec.md`，完整报告见 `docs/test-reports/backend-code-review-2026-12-07.md`）的合成数据脚本与门控复现探针。

## 文件组成

- `seed.ts` & `seed-manifest.json`：向临时 PostgreSQL（`migrate deploy` 重放全部 28 个迁移后）写入确定性合成数据集（固定锚点 `SEED_ANCHOR=2026-12-06T19:00:00.000Z`），共 `503,239` 条 `UsageEvent`、`124,417` 条 `QuotaSnapshot`、`12` 个 `HarnessProject`、`4,062` 条 `HarnessTransition`、`4,063` 条 `HarnessDispatchRun`、`1,751` 条 `HarnessGate`、`96` 条 `HarnessModeIntent`、`750` 条 `HarnessBatchArchive`、`130` 个 `Project`、`36` 条 `ModelPrice`、`6` 台 `Device`、`4` 名用户。
- `s1-*.probe.test.ts` ～ `s6b-*.probe.test.ts`（共 33 个文件）：按切片（S1–S6b）与轮次（R1–R3）编写的缺陷复现探针。
- `falsify-*.probe.test.ts`（共 33 个文件）：针对 P0/P1 发现的独立对抗复核探针。

## 门控约定与运行方式

1. **默认 `npm test` 安全跳过**：所有 `*.probe.test.ts` 均以 `describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)(...)` 门控。未设置 `BACKEND_REVIEW_DB_URL` 时，`npm test` 自动跳过全部 66 个探针文件，不影响常规 L1 门禁。
2. **探针语义（Reproduce-First）**：所有探针在**缺陷存在**时通过（`reproduces <ID>: ...`）；后续修复批次在修复对应缺陷后，应将相应探针反转为回归测试（或同步更新断言）。
3. **运行全部探针（需临时 PostgreSQL）**：
   因为多份探针会并发向 `UsageEvent` / `Device` / `HarnessProject` / `HarnessModeIntent` 发起 `Serializable` 事务竞争，或执行重型 `EXPLAIN ANALYZE` 基准，**请使用 `--no-file-parallelism` 顺序执行文件**以避免跨文件 PostgreSQL SSI 误碰撞：

```bash
# 1. 启动临时 Postgres（注意设置 --shm-size=1g，否则并行 hash / VACUUM ANALYZE 会因 64MB /dev/shm 报 53100 错误）
# 2. 重放迁移并灌入合成数据
SEED_ANCHOR=2026-12-06T19:00:00.000Z \
DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
npx prisma migrate deploy && \
SEED_ANCHOR=2026-12-06T19:00:00.000Z \
DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
npx tsx tests/evaluator/backend-review/seed.ts

# 3. 顺序执行全部 66 个探针文件
BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
npx vitest run tests/evaluator/backend-review --no-file-parallelism
```

## 汇总验收实测结果（2026-12-07）

- `--no-file-parallelism` 全量执行：`66` 个文件、`132` 个测试套件全部通过，`184 passed | 0 failed | 0 skipped`。
- 默认无环境变量 `npm test`：全部 `66` 个探针文件自动跳过，L1 保持全绿。
