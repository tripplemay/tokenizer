# BL-DATA-COST-HARDENING 规格书（F-37 + F-31）

- **批次**：`BL-DATA-COST-HARDENING`（Batch 8）
- **基线 SHA**：`69ec78fb74b212703c76b783197334248e54a6bd`
- **执行通道**：同会话快车道（`F001–F004` generator，`F005` 独立隔离 evaluator）
- **来源**：`docs/test-reports/frontend-code-review-2026-08-10.md` 剩余高优先后端/数据遗留项（`F-37` + `F-31`）

---

## 1. 硬边界（Non-Goals / Invariants）

1. **零 CLI / Wire / 能力版本变更**：不修改 `src/cli/`、`src/shared/agent-feature-version.ts`（保持 `AGENT_FEATURE_VERSION = 10`、`MIN_AGENT_FEATURE_VERSION = 9`）、`src/shared/agent-releases.json`（保持 `1.8.0`）。
2. **零 `framework/` 改动**：不修改任何 `framework/**` 文件或 `harness.lock`。
3. **零历史迁移修改**：仅新增一个纯增量迁移目录 `prisma/migrations/20261209120000_add_quota_latest_and_retention_index/migration.sql`。
4. **45 天留存安全余量**：`QUOTA_SNAPSHOT_RETENTION_DAYS = 45` 严格大于 `src/server/subscription-equivalent.ts` 的 `EQUIVALENT_LOOKBACK_DAYS + EQUIVALENT_SNAPSHOT_BUFFER_DAYS = 38` 天窗口，不破坏 30 天等效月费滞后变点压缩；同时已回填进 `QuotaLatest` 的最新配额卡在历史快照超期后仍保留。
5. **向后兼容**：现有只 mock `prisma.quotaSnapshot.createMany` 的轻量单元测试路径与直接写入 `QuotaSnapshot` 的历史 DB 探针（`tests/server/quota-account-db.probe.test.ts`）均保持 100% 兼容。

---

## 2. 技术设计（F001–F004）

### F001：`QuotaLatest` 当前态表 + 索引 + 单调 UPSERT + 限频 45 天清理
- **Schema (`prisma/schema.prisma`)**：
  - 新增 `model QuotaLatest`：`id`、`userId`、`provider`、`accountKey`、`windowKey`、`utilization Decimal? @db.Decimal(6, 4)`、`usedRaw BigInt?`、`limitRaw BigInt?`、`unit String?`、`resetsAt DateTime?`、`capturedAt DateTime @default(now())`、`capturedBy String?`、`rawJson Json?`、`updatedAt DateTime @updatedAt`。
  - 关系：`user` (`onDelete: Cascade`)、`device` (`onDelete: SetNull`)；同步在 `User`、`Device` 补 `quotaLatests QuotaLatest[]`。
  - 唯一约束与索引：`@@unique([userId, provider, accountKey, windowKey], map: "QuotaLatest_user_provider_account_window_key")`、`@@index([userId], map: "QuotaLatest_userId_idx")`。
  - `QuotaSnapshot` 保留既有 5 列复合索引并新增 `@@index([userId, capturedAt(sort: Desc)], map: "QuotaSnapshot_userId_capturedAt_idx")`。
- **增量迁移 (`20261209120000_add_quota_latest_and_retention_index`)**：
  - 建表/建索引/建外键后，使用 `INSERT INTO "QuotaLatest" (...) SELECT DISTINCT ON ("userId", "provider", "accountKey", "windowKey") ... FROM "QuotaSnapshot" ORDER BY "userId", "provider", "accountKey", "windowKey", "capturedAt" DESC, "id" DESC ON CONFLICT (...) DO NOTHING` 完成幂等全量回填。
- **写入路径 (`src/server/quota-retention.ts` + `app/api/quota/snapshots/batch/route.ts`)**：
  - `persistQuotaSnapshotBatch`：同批内去重（按 `(provider, accountKey, windowKey)` 保留最新 `capturedAt`），在 `$transaction` 内先 `quotaSnapshot.createMany`（统一写入同一 `now` 作为 `capturedAt`），再执行单条参数化 `INSERT INTO "QuotaLatest" ... ON CONFLICT (...) DO UPDATE SET ... WHERE EXCLUDED."capturedAt" >= "QuotaLatest"."capturedAt"`（单调不倒退）。
  - 提交后每用户每 `6h` 最多触发一次有界清理：`DELETE FROM "QuotaSnapshot" WHERE ctid IN (SELECT ctid FROM "QuotaSnapshot" WHERE "userId" = $userId AND "capturedAt" < $cutoff LIMIT 2000)`；清理失败记录日志但不阻塞入库，不推进节流时钟。

### F002：`getQuotaLatest` 主路径切换与兼容回落
- `src/server/quota.ts`：`getQuotaLatestImpl(userId)` 优先单次查询 `QuotaLatest LEFT JOIN Device WHERE userId = $userId`（O(窗口数)）；仅当 `rows.length === 0` 时回落 `QuotaSnapshot` `DISTINCT ON` 查询。保持返回值类型与缓存标签完全一致。

### F003：`src/server/harness-cost.ts` 四项 `F-31` 口径加固
1. **失联非终态封口**：新增 `HARNESS_COST_STALE_WINDOW_MS = 15 * 60 * 1000`。`buildPhaseIntervals` / `getBatchCost` 接受可选 `{ reportedAt, staleAfterMs, transitionsTruncated }`。非 `done` 批次若 `now - reportedAt > staleAfterMs`，最后阶段封口至 `max(open.start, reportedAt)` 并置 `staleClosed: true` / `openEnded: false`、`staleCapped: true`、`staleCappedAtIso`；`batchCostCacheNowMs` 将其缓存键时间冻结在 `reportedAtMs`（未继续上报时不再每 30 秒飘动），未传 `reportedAt` 时保持向后兼容。
2. **当前批次边界全量加载器**：新增 `loadCurrentBatchTransitionsMap(userId, harnessProjectIds)`（单条 Postgres CTE SQL，零 N+1），按每项目最新 `batchBoundary = true` 边界加载当前批次流转（上限 `MAX_CURRENT_BATCH_TRANSITIONS = 500`，超出才置 `truncated: true` 并截取最新 500 条），消除 100 条截断；同时保持 `loadCurrentBatchTransitions` 向后兼容。
3. **零阶段改标**：移除原 `while (intervals.length > MAX_PHASE_INTERVALS)` 把最老区间并入后继并改写 `phase`/`fixRounds` 的循环；对全部区间（≤500）单次 SQL 精确汇总总成本与返工成本，仅在展示行数 >60 时通过 `aggregateOverflowPhases` 按 `(phase, fixRounds)` 同标签同轮次归并并标记 `phasesAggregated: true`。
4. **`observedAfter` 边界间隙披露**：`TransitionLike` 纳入 `observedAfter`，计算当前批次最大间隙 `maxBoundaryGapMs`，当 `>= HARNESS_COST_BOUNDARY_GAP_WARN_MS (5 min)` 时置 `hasLargeBoundaryGap: true`。

### F004：页面联动接入与对称双语披露
- `app/harness/[id]/page.tsx`（`overview`）与 `app/projects/[id]/page.tsx` 共用 `loadCurrentBatchTransitionsMap` 并传入 `project.reportedAt` 与 `transitionsTruncated`，保证两页同一 30s 窗口内缓存键与金额严格一致。
- `app/harness/[id]/views.tsx`（`BatchCostSection`）与 `app/projects/[id]/page.tsx`、`messages/{en,zh-CN}.json`：展示失联封口徽标与精确时间、停报封口/离线跨边界间隙/同相归并/>500 截断提示，并更新过时的 “100 条截断” `precisionNote`。

---

## 3. L1 验证与 F005 验收标准

- **L1 门禁**：`npm run lint`、`npm run verify`、`env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test`、`env -u AUTH_SECRET npm run build` 全部通过。
- **F005 独立 Evaluator**：临时 `postgres:16-alpine` 容器实测历史种子 → `migrate deploy` → 回填一致、`migrate diff --exit-code` 为 0、单调 UPSERT 防回滚、45 天清理不误伤 38 天等效订阅与 `QuotaLatest`、`EXPLAIN` 索引命中、`loadCurrentBatchTransitionsMap` >100 条不截断；新增 shallow-clone / CRLF 安全对抗探针 `tests/evaluator/bl-data-cost-hardening.test.ts` 并复验全量 L1。
