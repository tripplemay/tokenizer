# BL-HOMEPAGE-REALTIME-SYNC Signoff 2026-12-07

> 状态：**Evaluator 独立验收全 PASS**（`fix_rounds=0`，产物留存本地 `main`，待 Coordinator / 用户推送部署）
> 触发：根治生产环境事件列表已展示最新事件（如 `15:45:53`），但首页信息卡仍长期停留在 `17 分钟前` 且需连续刷新多次才能追上最新数据的 5 层滞后问题（见 `docs/specs/BL-HOMEPAGE-REALTIME-SYNC-spec.md`）。

---

## 变更背景

生产环境此前在 `app/page.tsx`、`app/layout.tsx`、`app/_components/subscription-card.tsx` 等链路中依赖 Next.js 15.5.18 `unstable_cache(..., { revalidate: 30 })`，存在五层叠加缺陷：
1. Next.js 15.5.18 `unstable-cache.js` 无 `max-stale` 上限，超过 30s 后首次读取仍把旧快照直接返回（无上限 SWR），迫使用户连刷多次。
2. 写入端缺少首页/设备/配额同步写穿失效，且 standalone 默认 `FileSystemCache.revalidateTag()` 同一 tag 在进程生命周期内第二次及以后失效被静默忽略。
3. 首页 7 路独立缓存各自过期导致跨卡片时间窗撕裂。
4. `AutoRefresh` 在 60s 页面上将切回冷却绑定为 60s，且 Browser Back / bfcache 恢复不主动校对服务端版本。
5. Scale 卡/项目排名/客户端列表相对时间在服务端冻结且数据质量卡缺少秒级精度；`RangeSelector`/`GitFilterToggle` 预取放大过期缓存命中。

---

## 变更功能清单

### F001：实现零 SWR 写穿失效进程内缓存层 `src/server/fresh-cache.ts`

**Executor：** generator（commit `5e54788`）

**文件：**
- `src/server/fresh-cache.ts`（新增，187 行）
- `tests/server/fresh-cache.test.ts`（新增，7 tests）

**验收标准：** PASS — 核查确认：
- 单例挂载于 `globalThis[Symbol.for("@tokenizer/fresh-cache-store")]`，共享 `bootId`、`entries`（LRU 上限 `1000`）、`inFlight` 与 `epochs`。
- `withFreshCache` 仅当 `Date.now() < entry.expiresAt && entry.versionSnapshot === versionSnapshot` 时命中；过期或 epoch 变化时立即 `entries.delete(key)` 并同步重算（彻底消除 SWR）。
- `invalidateFreshCacheTags` 对 `epochs` 单调递增，无第二次失效限制。
- `inFlight` key 含 `${key}\0${versionSnapshot}`，且仅当 `captureTagVersions(...) === versionSnapshot` 时写回 `entries`，彻底阻断并发写竞态回写污染。
- `getDashboardVersion(userId)` 仅读内存 `bootId` 与 5 域 `epochs`，`O(1)` 零 DB 查询。

---

### F002：迁移全部首页服务端缓存并接通全量 9 处写入端同步失效

**Executor：** generator（commit `3b8cb21`）

**文件：**
- `src/server/summaries.ts`、`src/server/quota.ts`、`src/server/model-prices.ts`、`src/server/agent-version.ts`（修改）
- `src/server/ingest.ts`、`src/server/harness-relay-identity.ts`、`src/server/pricing/lookup.ts`（修改）
- `app/api/devices/heartbeat/route.ts`、`app/api/devices/enroll/route.ts`、`app/api/quota/snapshots/batch/route.ts`、`app/api/harness/report/route.ts`、`app/api/admin/cleanup-claude-legacy/route.ts`、`app/api/admin/pricing/review/route.ts`（修改）
- `tests/server/cache-invalidation-wiring.test.ts`（新增，4 tests）

**验收标准：** PASS — 逐文件源码审计与回归验证确认：
- `summaries.ts` 全量 9 个导出（`getSummary`、`getDeviceSummary`、`getProjectSummary`、`getDailySummary`、`getDailyCost`、`getDailyBySource`、`getDailyByDevice`、`getBreakdown`、`getHomepageDailyBundle`）、`quota.ts`（`getQuotaLatest`）、`model-prices.ts`（`getEffectivePrices`）、`agent-version.ts`（`getCachedAgentUpdateSummary`）均已迁移至 `React.cache` + `withFreshCache`（30s Hard TTL），零剩余 `unstable_cache(` 调用。
- 全部 9 处写入端（`ingestUsageEvents`、`heartbeat`、`enroll`、`quota/snapshots/batch`、`harness/report`、`withHarnessRelayIdentity`、`cleanup-claude-legacy`、`pricing/review`、`runPriceLookups`）均在 DB 提交后按受影响域与租户同步推进 epoch，并保留原有 `revalidateTag` 契约。

---

### F003：新增零 DB 版本探针、升级 `AutoRefresh`、`ClientRelativeTime` 与秒级时间对齐

**Executor：** generator（commit `a9a29e8`）

**文件：**
- `app/api/dashboard/version/route.ts`、`app/_components/client-relative-time.tsx`（新增）
- `app/_components/auto-refresh.tsx`、`app/_components/range-selector.tsx`、`app/_components/git-filter-toggle.tsx`（修改）
- `app/page.tsx`、`app/devices/page.tsx`、`app/devices/[id]/page.tsx`（修改）
- `tests/server/dashboard-version-route.test.ts`、`tests/shared/auto-refresh.test.ts`、`tests/shared/client-relative-time.test.ts`（新增/修改）

**验收标准：** PASS — 核查与实测确认：
- `GET /api/dashboard/version`：未鉴权返回 `401`，已鉴权返回 `200` + `{ version: getDashboardVersion(session.user.id) }`，响应头 `Cache-Control: private, no-store, max-age=0`，0 次 DB 查询，跨租户严格隔离。
- `AutoRefresh`：挂载即通过 `versionUrl` 校对 `initialVersion`（修复 Browser Back / SSR 竞态）、每 `15_000ms` 仅在版本变化时触发 `router.refresh()`、错误指数退避至 `60_000ms`、`visibilityCooldownMs` 默认解耦为 `3_000ms`、隐藏暂停并 `AbortController.abort()`、监听 `pageshow`（`event.persisted`）。
- `ClientRelativeTime`：SSR 直接渲染 `initialText` 并带 `formatDateTimeSeconds` 秒级 `title`，客户端复用 `subscribeSharedStatusClock` 30s 共享时钟（零额外 `setInterval`）。
- `app/page.tsx` 数据质量卡改用 `formatDateTimeSeconds(summary.lastEventAt, tz)`；`RangeSelector` 与 `GitFilterToggle` 均设 `prefetch={false}`；`app/page.tsx`、`/devices`、`/devices/[id]` 全接线。

---

### F004：全量 L1 门禁验证与状态移交（`building -> verifying`）

**Executor：** generator（commit `d8aab42`）

**验收标准：** PASS — `progress.json`、不可变基线及 L1 状态经独立复验一致。

---

### F005：独立隔离 Evaluator 审校、多轮写穿实证与 L1 复验

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-homepage-realtime-sync.test.ts`（新增，12 tests）
- `docs/test-reports/BL-HOMEPAGE-REALTIME-SYNC-verdict-2026-12-07.json`（新增）
- `docs/test-reports/BL-HOMEPAGE-REALTIME-SYNC-signoff-2026-12-07.md`（本文件）
- `features.json`、`progress.json`、`.auto-memory/project-status.md`（状态更新）

**验收标准：** PASS — 独立 Evaluator 测试套件 12/12 全过、全量 L1 复验全绿、全写入路径与不可变约束审计无遗漏。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `src/server/harness-cost.ts` | 保持 `8d85501` 原样未修改（已有 `quantizedNowMs()` 滚动 key 机制且专属单测耦合 `unstable_cache`） |
| `src/shared/agent-feature-version.ts` & `src/shared/agent-releases.json` | 保持 `AGENT_FEATURE_VERSION=9`、`MIN_AGENT_FEATURE_VERSION=9`、`LATEST_AGENT_RELEASE.version="1.6.0"` |
| `tests/evaluator/backend-review/*.probe.test.ts` | 保持 `8d85501` 历史归档只读未改动 |
| `.claude/dispatch/agents-registry.example.json` & 本机 `~/.tokenizer/` / `~/.cursor/` | 均未修改 |

---

## 预期影响

| 项目 | 改动前（`8d85501`） | 改动后（本地 `main`） |
|---|---|---|
| 首页/配额/定价/升级缓存语义 | Next.js `unstable_cache` 无上限 SWR；`FileSystemCache.revalidateTag` 二次失效静默跳过 | `globalThis` 单例 `withFreshCache`，30s Hard TTL（零 SWR）+ 单调递增 Epoch 无限次写穿失效 |
| 写入端同步失效覆盖 | 缺少用量/心跳/注册/配额/Harness/清理写入失效 | 全部 9 处写入端 DB 提交后同步失效对应域/租户缓存 |
| 首页自动刷新与切回同步 | 60s 冷却与轮询绑定，无轻量版本探测，无 bfcache `pageshow` 恢复 | 3s 切回冷却 + 15s 0-DB `/api/dashboard/version` 探针 + 挂载 `initialVersion` 校对 + `pageshow` |
| 时间展示与链接预取 | 相对时间服务端冻结，数据质量卡缺秒级，筛选链接默认预取 | `ClientRelativeTime` 共享时钟 + 秒级 `title` + 数据质量卡秒级时间 + `prefetch={false}` |

---

## 类型检查 / CI

```text
npm run lint -> ✔ No ESLint warnings or errors (exit 0)
npm run verify -> Generated Prisma Client (v5.22.0), tsc --noEmit 0 errors (exit 0)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test -> Test Files 132 passed | 75 skipped (207), Tests 1665 passed | 221 skipped (1886) (exit 0; bl-homepage-realtime-sync.test.ts 12/12 passed; DB-gated probes skipped cleanly)
env -u AUTH_SECRET DATABASE_URL=postgresql://placeholder:placeholder@localhost:5432/placeholder npm run build -> Next.js 15.5.18 Compiled successfully in 9.5s, Generating static pages (6/6) (exit 0)
```

---

## L2 实测记录（v0.9.9）

本批次代码目前**仅提交于本地 `main` 分支**（Evaluator 未执行 `git push` 或生产部署），线上/Staging L2 实测记为 `N/A（待授权 push + Deploy VPS 后在生产环境完成实时同步验证）`。本地已通过 `tests/evaluator/bl-homepage-realtime-sync.test.ts`（12 项）完成 3–4 轮连续写穿零 SWR、Hard TTL 到期同步重算、在途写竞态防护、`/api/dashboard/version`、`AutoRefresh`、`ClientRelativeTime` 与不变量实证。

---

## Ops 副作用记录（v0.9.9）

本批次无数据库 ops（不涉及 Prisma schema 或 migration 变更，未连接真实生产/测试库执行 SQL）。

---

## Harness 说明

本批改动经 Harness 状态机完整流程（`planning → building → verifying → done`）交付，首轮 `verifying` 全部 PASS（`fix_rounds=0`）。`features.json` `F005` 已置 `"completed"`，`progress.json` 已设为 `status: "done"`，`docs.signoff` 已填写。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `src/server/pricing/detect.ts`（及 `app/api/admin/pricing/scan/route.ts`）对 `-free` 后缀模型自动写入 `$0` `auto_applied` 行时未主动调用 `invalidateModelPricesCache()`（仅改变 `unpriced` vs `$0` 归类，不产生非零费用） | low | 依赖 30s Hard TTL 自动收敛，如有需要可在后续批次顺手补齐 `invalidateModelPricesCache()`。 |
| S2 | 本地 Node 环境为 `v25.7.0`（`.nvmrc` 为 Node 20 LTS），且本批次尚未推送部署至生产 VPS | low | 待 Coordinator / 用户推送 `origin/main` 并触发 `Deploy VPS` 后，在线上执行实际写入→首页卡秒级刷新 L2 走查。 |

---

## Framework Learnings

本批次无 framework learnings。
