# BL-WEB-PERF-STABILITY Spec

- **Batch:** `BL-WEB-PERF-STABILITY`
- **Type:** Frontend & server latency optimization, ApexCharts NaN-storm fix, and network resilience batch
- **Date:** 2026-12-07
- **Trigger:** 生产环境反馈三类性能与稳定性问题：(1) 菜单切换等待数秒才切页；(2) 首页/事件/设备页先显示数秒骨架屏才出数据；(3) 偶发页面无法加载，控制台出现上千条 `Error: <g> attribute transform: Expected number, "translate(NaN, 0) scale(1)"`、`Error: <path> attribute d: Expected number, "M 0 NaN"`、`/?_rsc=... net::ERR_NETWORK_CHANGED -> Uncaught TypeError: network error` 及 `favicon.ico 404`。

---

## 1. 根因总结（源码与构建实证）

1. **菜单切换响应慢**：全仓路由缺少 `loading.tsx` 且动态链接均启用 `prefetch={false}`（F007 防连接池打爆），点击后停留在旧页面直到服务端全量 DB 查询结束；`PendingGatesBadge` 的 `useEffect` 依赖 `[pathname]` 每次切换都重拉 API；`deploy/nginx/tokenizer.conf` `location /` 未关 `proxy_buffering` 且 `Connection` 头阻断 keepalive；`globals.css` 与 `src/styles/index.css` 重复两套 Tailwind（162KB CSS），且含 3 条阻塞型 Google Fonts `@import`。
2. **数据页长期展示骨架屏**：首页 `app/page.tsx` 先 `await getSummary()` 再挂载 6 个独立 `<Suspense>`，形成串行瀑布且冷命中扫描 `UsageEvent` 多达 7 次；常规设备心跳调用 `invalidateUserDevicesCache`，将绑定 `devices` 标签的 `getDeviceSummary`、`getDailyByDevice`（180 天扫描）和 `getQuotaLatest` 重查询缓存频繁打穿；`getStoredUserTimezone` 每次请求直查 DB；`db.ts` 在 `NODE_ENV === "production"` 未设 `globalThis` 单例；`AnimatedNumber` 首帧从 `0` 起跳；7–11 个 Sparkline 均挂载重型 `react-apexcharts`（535KB JS / 139KB gzip）。
3. **偶发崩溃与控制台 NaN 风暴**：`apexcharts@3.54.1` `destroy()` 未清除 `w.globals.resizeTimer`，在 `<Suspense>` 流式切换、`useChartType` 挂载切折线或页面导航卸载后 150ms 触发 `update()` → 对脱离 DOM 节点读 `getComputedStyle()` 得到 `NaN`，且 `Core.js` 遇到 `Math.max("100%", 0)` 产出 `NaN` 渲染全量 SVG 报错风暴；无 `app/error.tsx` / `app/global-error.tsx` 兜底 `ERR_NETWORK_CHANGED`；`AutoRefresh` 未感知 `navigator.onLine === false`；缺少 `app/favicon.ico`。

---

## 2. 模块设计与不变量约束

### 2.1 图表稳定性与首屏零 JS Sparkline（F001）
- `app/_components/sparkline.tsx`：移除 `react-apexcharts` 依赖，改用纯 SSR 内联 `<svg>` + 导出几何构建器 `buildSparklineGeometry`（有限数清洗、单点平线、自适应归一化、零 `NaN`），保留 `color` hex 属性以维持 `SourceCardGrid` 视觉与既有测试兼容。
- `src/components/charts/SafeApexChart.tsx`：`BarChart.tsx` 与 `LineChart.tsx` 统一委托给受控安全容器。关闭 ApexCharts 内置 `redrawOnParentResize` / `redrawOnWindowResize`，仅在 `IntersectionObserver`（`rootMargin: "200px"`）进入视口附近且 `ResizeObserver` 测得 `el.isConnected && width >= 16 && height >= 16` 时传入像素 `width/height` 初始化 `apexcharts`；卸载时强制 `clearTimeout(instance.w?.globals?.resizeTimer)` 并包裹 `destroy()`；清洗系列非有限值（`sanitizeSeriesData`）。
- `app/_components/use-chart-type.ts`：返回 `[type, update, hydrated]`（向后兼容 2 元解构），并将 `ready={hydrated}` 透传给 4 张动态图表（SSR 仍完整渲染 `<BarChart>`/`<LineChart>`，浏览器端等到读取 `localStorage` 后再初始化 ApexCharts，杜绝挂载即卸载换图）。
- `app/_components/animated-number.tsx`：首帧直接以 `value` 渲染，仅在后续 `value` 变化时播放平滑动画。

### 2.2 服务端缓存解耦、单次汇总与并行预热（F002）
- `src/server/db.ts`：使用 `globalThis[Symbol.for("@tokenizer/prisma")]` 在生产与开发环境共享唯一 `PrismaClient` 实例。
- `src/server/fresh-cache.ts` & `src/server/timezone.ts`：新增 `timezone(userId)` 与 `deviceNames(userId)`/`deviceNamesAll()` 标签（保持 `getDashboardVersion()` 6 段格式不变）；缓存 `getStoredUserTimezone`（TTL 300s，变更立即失效）。
- 仅在 `enroll` 及 `heartbeat` 检测到设备 **改名（`nameChanged`）** 时失效 `deviceNames`；日常心跳不再清掉 `getDailyByDevice`、`getQuotaLatest` 与 `getDeviceSummary` 中的 `UsageEvent` 聚合。
- `src/server/summaries.ts`、`src/server/quota.ts`、`src/server/model-prices.ts`、`src/server/agent-version.ts`：保持零 SWR 与同步写穿失效不变，硬 TTL 从 `30s` 提升至 `120s`。
- `summaries.ts` 新增单次扫描 `getHomepageOverviewBundle(tenantId, range)`（一条 `GROUP BY GROUPING SETS (("model"), ("projectId", "model"), ("deviceId", "model"), ("source", "model"))` + 并行 `projects` / `lastEvent` / `prices` + 独立的 `getUserDevicesListCached`），`getDeviceSummary` 也拆分为 `usage` 聚合缓存 + `devices` 元数据缓存；保留 `getProjectSummaryImpl` 既有调用合约不变。
- `app/page.tsx` 与 `app/devices/page.tsx` 顶层并行预热数据，首页项目与设备钻取改用 `<Link prefetch={false}>` 并直接渲染已就绪的排行/客户端/模型表。

### 2.3 导航体验、流式响应、CSS 瘦身与错误兜底（F003）
- `app/_components/navigation-progress.tsx` + `src/components/sidebar/components/Links.tsx` + `src/components/sidebar/index.tsx` + `app/admin-shell.tsx`：点击站内链接立即显示顶部进度条并高亮待跳转菜单、移动端自动收起侧栏（保留全部 `prefetch={false}`）；为 `/`、`/events`、`/devices`、`/harness` 增加路由级 `loading.tsx`。
- `app/_components/pending-gates-badge.tsx`：`useEffect` 依赖从 `[pathname]` 收窄为 `[isHarnessPage]`，跨业务路由跳转不再重复发 `/api/harness/gates/pending-count`。
- `next.config.mjs` & `deploy/nginx/tokenizer.conf`：动态响应加 `X-Accel-Buffering: no`；Nginx `location /` 显式关闭 `proxy_buffering off` 并恢复 `Connection ""` keepalive 与 `text/x-component` gzip。
- `src/styles/*.css`、`app/layout.tsx`、`tailwind.config.cjs`：去除重复 `@tailwind` 声明（CSS 体积减半）、清除 3 条外链 Google Fonts `@import`、移除未使用的 `Contact.css` / `MiniCalendar.css`。
- `app/error.tsx`、`app/global-error.tsx`、`messages/{zh-CN,en}.json`：中英双语友好错误边界，支持 `Retry`（`router.refresh()` + `reset()`）与 `Reload`。
- `app/_components/auto-refresh.tsx`：离线（`navigator.onLine === false`）跳过刷新/探针，监听 `online` 事件恢复同步，全部可变状态继续收敛于单一 `stateRef`。
- `app/favicon.ico`：生成与 `app/icon.svg` 一致的多尺寸 ICO 图标，消除 404。

### 2.4 不可变约束
- 零数据库迁移，不改变既有 API JSON 结构与 `getDashboardVersion` 版本格式。
- `AGENT_FEATURE_VERSION === 9`、`MIN_AGENT_FEATURE_VERSION === 9`、`LATEST_AGENT_RELEASE.version === "1.6.0"` 保持不变。
- 不修改既有 Evaluator 探针（`tests/evaluator/backend-review/*.probe.test.ts`、`bl-homepage-freshness-f007.test.ts`、`bl-homepage-realtime-sync.test.ts`、`bl-grok-support.test.ts`）与 `src/server/harness-cost.ts`。
