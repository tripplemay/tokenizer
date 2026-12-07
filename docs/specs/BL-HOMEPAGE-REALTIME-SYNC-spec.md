# BL-HOMEPAGE-REALTIME-SYNC Spec

- **Batch:** `BL-HOMEPAGE-REALTIME-SYNC`
- **Type:** P1 production freshness & cache-consistency bug-fix batch
- **Date:** 2026-12-07
- **Trigger:** 生产环境事件列表已展示最新事件（如 `15:45:53`），但首页信息卡仍长期停留在 `17 分钟前` 且需要连续刷新多次才能追上最新数据。

---

## 1. 五层根因定位（源码级实证）

1. **Next.js `unstable_cache` 无上限 Stale-While-Revalidate（主因）**
   - `app/events/page.tsx` 直查数据库无缓存；首页 `app/page.tsx`（及 `/devices`、`SubscriptionCard`、`RootLayout`）依赖 `summaries.ts`、`quota.ts`、`model-prices.ts`、`agent-version.ts` 中的 `unstable_cache(..., { revalidate: 30 })`。
   - Next.js 15.5.18 `unstable-cache.js` 没有 `max-stale` 上限：旧快照一旦超过 30 秒变成 `isStale = true`，首次打开/刷新首页仍**直接把 17 分钟前的旧结果返回给当次请求**，只在后台异步触发重算，导致连续刷新多次才看见更新。
2. **全量数据写入端缺少写穿失效 + Next.js `FileSystemCache.revalidateTag()` 二次失效缺陷**
   - `ingestUsageEvents`、`/api/devices/heartbeat`、`/api/devices/enroll`、`/api/quota/snapshots/batch`、`/api/harness/report`、`harness-relay-identity`、`/api/admin/cleanup-claude-legacy` 写入后未失效首页聚合/设备/配额缓存。
   - Next.js 15.5.18 默认 standalone `FileSystemCache.revalidateTag()` 含 `if (!tagsManifest.has(tag)) tagsManifest.set(tag, Date.now())`——同一 tag 在进程生命周期内**第二次及以后失效会被静默忽略**。
3. **首页 7 路独立缓存造成跨卡片时间窗撕裂**
   - `getSummary`、`getHomepageDailyBundle`、`getProjectSummary`、`getDeviceSummary`、`getBreakdown("source"|"model")`、`getQuotaLatest`、`getCachedAgentUpdateSummary` 各自独立缓存与到期，刷新时同一页面不同卡片处于不同快照时刻。
4. **客户端切回冷却过长与历史栈/bfcache 复用**
   - `AutoRefresh` 在 `60_000ms` 页面上将 `visibilitychange` 切回冷却与 `intervalMs` 绑定（离开 15s 切回仍需干等），且浏览器后退/bfcache 恢复不会立即校对最新服务端版本。
5. **相对时间服务端冻结 & 秒级精度缺失**
   - Scale 卡「最近事件」、项目排名「最近活跃」、客户端列表「最近上线」在服务端冻结为静态相对时间字符串；数据质量卡「最近事件」仅显示到分钟，与 `/events` 秒级精度不一致。

---

## 2. 架构设计与边界

### 2.1 `src/server/fresh-cache.ts`（零 SWR 写穿失效进程内缓存）
- 单例挂载于 `globalThis[Symbol.for("@tokenizer/fresh-cache-store")]`，确保 standalone 构建中不同 route/RSC webpack chunk 共享同一份缓存条目、`bootId` 与单调递增 `epochs`。
- **Hard TTL（30s），彻底禁止 SWR**：`Date.now() < entry.expiresAt && entry.versionSnapshot === currentVersionSnapshot` 才命中；否则立即删除旧条目并同步重算，绝不返回过时值。
- **Single-Flight 并发合并 + 在途写入竞态防护**：并发同 key 同版本共用一次 `compute()`；若 `compute()` 期间发生了写穿失效（epoch 推进），新请求不会复用在途旧 promise，且旧 `compute()` 完成后禁止回写污染缓存。
- **单调递增 Epoch 失效（无二次失效限制）**：`usage:<userId>`、`usage:*`、`devices:<userId>`、`devices:*`、`quota:<userId>`、`quota:*`、`agent-update:<userId>`、`agent-update:*`、`model-prices`。
- **Vitest 隔离开关**：默认仅在 `process.env.VITEST !== "true"` 启用，测试可通过 `setFreshCacheEnabledForTests(true)` 显式开启端到端实测，不影响既有 Prisma mock 单测。
- **不改范围**：`src/server/harness-cost.ts` 已有 `quantizedNowMs()` 滚动 key 机制且专属单测耦合 `unstable_cache`，保持不动。

### 2.2 全量写穿失效路径（提交 DB 后、HTTP 响应前同步失效）
- `src/server/ingest.ts`（`POST /api/usage/events/batch`）：必失效 `devices:<userId>`；`inserted > 0 || updated > 0` 失效 `usage:<userId>`。
- `app/api/devices/heartbeat/route.ts`：事务成功后必失效 `devices:<userId>`；`versionChanged` 时失效 `agent-update:<userId>`。
- `app/api/devices/enroll/route.ts`：事务 `kind === "ok"` 后必失效 `devices:<userId>` 与 `agent-update:<userId>`。
- `app/api/quota/snapshots/batch/route.ts`：`result.count > 0` 失效 `quota:<userId>`。
- `app/api/harness/report/route.ts` & `src/server/harness-relay-identity.ts`：失效 `devices:<userId>`；有 dispatch usage 写入时失效 `usage:<userId>`；设备版本提升时失效 `agent-update:<userId>`。
- `app/api/admin/cleanup-claude-legacy/route.ts`：非 `dryRun` 且有行变更时失效 `usage:*`。
- `app/api/admin/pricing/review/route.ts` & `src/server/pricing/lookup.ts`：调用 `invalidateModelPricesCache()` 并保留 `revalidateTag(MODEL_PRICES_CACHE_TAG)`。

### 2.3 零 DB 版本探针与客户端实时协同
- `GET /api/dashboard/version`：Session 鉴权（未登录 401），仅读取内存 `getDashboardVersion(userId)`（**0 次 DB 查询**），响应头带 `Cache-Control: private, no-store, max-age=0`。
- `AutoRefresh`（`app/_components/auto-refresh.tsx`）：
  - 解耦 `visibilityCooldownMs`（默认 `3_000ms`）与 `intervalMs`（首页/设备页保持 `60_000ms`，`/harness` 保持 `30_000ms`）。
  - 首页与 `/devices`、`/devices/[id]` 配置 `versionUrl="/api/dashboard/version"`、`initialVersion={dashboardVersion}`、`versionPollMs={15_000}`（隐藏暂停、`AbortController`、失败退避至 60s），版本变化才触发 `router.refresh()`，挂载即对比以修复浏览器后退/SSR 竞态滞后。
  - 监听 `window.pageshow`（`event.persisted`）覆盖 bfcache 恢复。
- `ClientRelativeTime`（`app/_components/client-relative-time.tsx`）：复用 `subscribeSharedStatusClock` 30 秒共享时钟与秒级 `title` 悬浮提示；数据质量卡改用 `formatDateTimeSeconds`；`RangeSelector` 与 `GitFilterToggle` 添加 `prefetch={false}`。

---

## 3. Features & Acceptance

- **F001**：`src/server/fresh-cache.ts` 与 `tests/server/fresh-cache.test.ts` 实现并通过 Hard TTL 无 SWR、连续多次失效、多租户隔离、Single-Flight 与写竞态防护测试。
- **F002**：`summaries.ts`、`quota.ts`、`model-prices.ts`、`agent-version.ts` 全量切换至 `withFreshCache`（保留 `React.cache()` 去重），全部 9 处写入端接通同步失效，且 `tests/server/cache-invalidation-wiring.test.ts` 与既有单测全绿。
- **F003**：`GET /api/dashboard/version`、`AutoRefresh` 解耦冷却/版本探针/`pageshow`、`ClientRelativeTime`、数据质量卡秒级对齐与 `prefetch={false}` 落地，相关测试全绿。
- **F004**：全量 L1（`lint`、`verify`、`npm test`、`next build`）通过，不可变基线零改动，`progress.json` 进入 `verifying`。
- **F005**：独立隔离 Evaluator 全项审计与端到端写穿防 SWR 复验（`tests/evaluator/bl-homepage-realtime-sync.test.ts` + L1 复验）全部 PASS，产出 signoff 与 verdict 并更新至 `done`。

---

## 4. 不可变约束

- 保持 `AGENT_FEATURE_VERSION === 9`、`MIN_AGENT_FEATURE_VERSION === 9`、`LATEST_AGENT_RELEASE.version === "1.6.0"`。
- 保持 `tests/evaluator/backend-review/*.probe.test.ts` 与 `src/server/harness-cost.ts` 未修改。
- 验收全 PASS 后，按用户授权推送 `origin/main` 并触发 `Deploy VPS` 发布生产且完成线上实测。
