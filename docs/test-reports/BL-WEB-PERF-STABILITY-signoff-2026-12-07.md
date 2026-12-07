# BL-WEB-PERF-STABILITY Signoff 2026-12-07

> 状态：**Evaluator 独立验收全 PASS**（`fix_rounds=0`，产物留存本地 `main`，待 Coordinator / 用户推送部署）
> 触发：根治生产环境三类性能与稳定性问题：(1) 菜单切换等待数秒才切页；(2) 首页/事件/设备页长时间展示骨架屏；(3) ApexCharts 卸载/切换竞态导致上千条 SVG `NaN` 报错风暴、网络抖动 `ERR_NETWORK_CHANGED` 缺错误边界兜底及 `favicon.ico` 404（见 `docs/specs/BL-WEB-PERF-STABILITY-spec.md`）。

---

## 变更背景

1. **菜单切换响应慢**：全仓缺少路由级 `loading.tsx` 且 `prefetch={false}` 下点击等待服务端全量查询完成；`PendingGatesBadge` `useEffect` 依赖 `[pathname]` 每次路由切换重拉 API；Nginx `location /` 未关 `proxy_buffering` 且 `Connection` 头阻断 keepalive；`src/styles/index.css` 重复声明 `@tailwind` 使 CSS 体积翻倍至 ~165KB 并含 3 条阻塞性 Google Fonts `@import`。
2. **首屏与数据页等待久**：`app/page.tsx` 串行等待 `getSummary()` 再挂载 6 个 `<Suspense>`，冷命中扫描 `UsageEvent` 7 次；常规设备心跳调用 `invalidateUserDevicesCache` 打穿 `getDeviceSummary`、`getDailyByDevice`、`getQuotaLatest` 重查询缓存；`getStoredUserTimezone` 无缓存每次直查 DB；`db.ts` 生产环境未挂 `globalThis` 单例；`AnimatedNumber` 首帧从 `0` 起跳；Sparkline 全量引入 `react-apexcharts`。
3. **NaN 报错风暴与弱网兜底**：`apexcharts` 卸载未清 `w.globals.resizeTimer`，在 `<Suspense>` 流式切换与 `useChartType` 挂载切图时触发脱离 DOM `NaN` 风暴；缺少 `app/error.tsx` / `app/global-error.tsx`；`AutoRefresh` 离线仍轮询；缺少 `app/favicon.ico`。

---

## 变更功能清单

### F001：纯 SSR SVG Sparkline、`SafeApexChart` 防 NaN 风暴容器与水合零闪烁修复

**Executor：** generator（commit `5214dac`）

**文件：**
- `app/_components/sparkline.tsx`、`app/_components/use-chart-type.ts`、`app/_components/animated-number.tsx`（修改）
- `src/components/charts/SafeApexChart.tsx`（新增，294 行）
- `src/components/charts/BarChart.tsx`、`src/components/charts/LineChart.tsx`（修改）
- `app/daily-cost-chart.tsx`、`app/daily-source-chart.tsx`、`app/daily-usage-chart.tsx`、`app/devices/daily-device-cost-chart.tsx`（修改）
- `tests/shared/sparkline.test.ts`、`tests/shared/safe-apex-chart.test.ts`（新增）

**验收标准：** PASS — 独立审计与探针确认：
- `app/_components/sparkline.tsx` 零 `react-apexcharts` 与 `next/dynamic` 引用，纯 SSR 内联 `<svg>` + `buildSparklineGeometry` 对空序列、无效宽高、负数/平线、2 点、`NaN`/`Infinity` 均输出有限坐标并保留强调色属性。
- `SafeApexChart.tsx` 禁用 `redrawOnParentResize` / `redrawOnWindowResize`，通过 `IntersectionObserver({ rootMargin: "200px" })` 延迟加载，校验 `ready && el.isConnected && width >= 16 && height >= 16` 后传整数像素宽高初始化，清洗系列非有限点，卸载前清零 `w.globals.resizeTimer` 并置空 `_windowResize` / `update` 后安全包裹 `destroy()`。
- `BarChart.tsx` / `LineChart.tsx` 保留 `{ chartData, chartOptions }` 公共契约，4 张业务图表透传 `ready={chartTypeReady}`；`useChartType` 保持 2 元/3 元解构兼容；`AnimatedNumber` 首帧直出权威 `value`。

---

### F002：服务端 Prisma 单例、时区/设备名缓存解耦、首页单次聚合与并行预热

**Executor：** generator（commit `1050647`）

**文件：**
- `src/server/db.ts`、`src/server/fresh-cache.ts`、`src/server/timezone.ts`、`src/server/summaries.ts`、`src/server/quota.ts`、`src/server/model-prices.ts`、`src/server/agent-version.ts`（修改）
- `app/api/devices/heartbeat/route.ts`、`app/api/devices/enroll/route.ts`（修改）
- `app/page.tsx`、`app/devices/page.tsx`（修改）
- `tests/server/perf-cache-optimization.test.ts`（新增）

**验收标准：** PASS — 源码审计与独立探针确认：
- `src/server/db.ts` 在所有环境（含 `NODE_ENV === "production"`）无条件通过 `globalThis[Symbol.for("@tokenizer/prisma")]` 复用单例。
- `fresh-cache.ts` 保持 6 段 `getDashboardVersion()` 格式不变，新增 `timezone(userId)` 与 `deviceNames(userId)`/`deviceNamesAll()` 标签；`getStoredUserTimezone` 接入 300s 缓存并在变更时失效。
- `heartbeat/route.ts` 安全处理可选 `name` 字段并在改名（`nameChanged`）时才失效 `deviceNames`；常规心跳不触发 `getDeviceSummary` / `getDailyByDevice` / `getQuotaLatest` 重扫 `UsageEvent`/`QuotaSnapshot`，同时 `getDeviceSummary` 拆分 `usage` 聚合与 `devices` 列表缓存，保持心跳首读实时性；硬 TTL 升至 120s。
- `getHomepageOverviewBundle` 单次 `GROUPING SETS` 查询（mask 7/3/5/6）与 `getSummary`、`getProjectSummary`、`getDeviceSummary`、`getBreakdown` 语义全对齐（含 `Unknown Project`、空项目、未知/未定价模型、`gitOnly`、7d `priorCompute`/`priorCost`）；`app/page.tsx` 与 `app/devices/page.tsx` 顶层并行预热并保留钻取 `<Link prefetch={false}>`。

---

### F003：导航即时反馈、流式响应头、CSS 瘦身、错误边界与 `favicon.ico`

**Executor：** generator（commit `a36d567`）

**文件：**
- `app/_components/navigation-progress.tsx`、`app/loading.tsx`、`app/events/loading.tsx`、`app/devices/loading.tsx`、`app/harness/loading.tsx`、`app/error.tsx`、`app/global-error.tsx`、`app/favicon.ico`（新增）
- `app/admin-shell.tsx`、`app/_components/pending-gates-badge.tsx`、`app/_components/auto-refresh.tsx`、`app/layout.tsx`（修改）
- `src/components/sidebar/components/Links.tsx`、`src/components/sidebar/index.tsx`、`src/components/card/index.tsx`（修改）
- `next.config.mjs`、`deploy/nginx/tokenizer.conf`、`src/styles/index.css`、`src/styles/App.css`、`src/styles/MiniCalendar.css`、`tailwind.config.cjs`、`messages/en.json`、`messages/zh-CN.json`（修改）
- `tests/shared/web-perf-resilience.test.ts`、`tests/shared/auto-refresh.test.ts`、`tests/shared/pending-gates-badge.test.ts`（新增/修改）

**验收标准：** PASS — 源码审计、构建产物检查与探针确认：
- `AdminShell` 在登录页与主壳体两分支均以 `<Suspense fallback={null}>` 包裹 `NavigationProgress`；`SidebarLinks` 保持 `prefetch={false}`、即时 pending 高亮与 `onNavigate` 移动端收起；4 条路由 `loading.tsx` 就位；`PendingGatesBadge` 依赖收窄至 `[isHarnessPage]`。
- `next.config.mjs` 为动态路由返回 `X-Accel-Buffering: no`；`deploy/nginx/tokenizer.conf` 在 `location /api/` 与 `location /` 关闭 `proxy_buffering off;`、设置 `Connection ""` 并为 `text/x-component` 开启 gzip。
- 消除重复 `@tailwind` 与全部 `fonts.googleapis.com` `@import`，`.next/static/css/` 构建产物降至 `84,613 B`（`845 B` + `83,768 B`，较改前 ~165.5 KB 减半）。
- `app/error.tsx`、`app/global-error.tsx` 与 `messages/{zh-CN,en}.json` `errorBoundary` 键完全对齐；`AutoRefresh` 离线（`navigator.onLine === false`）跳过请求并在可见态 `online` 恢复；`app/favicon.ico`（314 B，合法 `00 00 01 00` ICO 头）已编译至 `.next/server/app/favicon.ico/route.js`。

---

### F004：全量 L1 门禁验证、CSS 产物核验与移交（`building -> verifying`）

**Executor：** generator（commit `a3ecaf7`）

**验收标准：** PASS — `progress.json`、不可变基线与 L1 门禁状态经独立复验一致。

---

### F005：独立隔离 Evaluator 审校、性能与稳定性探针实证与 L1 复验

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-web-perf-stability.test.ts`（新增，14 tests）
- `docs/test-reports/BL-WEB-PERF-STABILITY-verdict-2026-12-07.json`（新增）
- `docs/test-reports/BL-WEB-PERF-STABILITY-signoff-2026-12-07.md`（本文件）
- `features.json`、`progress.json`、`.auto-memory/project-status.md`（状态更新）

**验收标准：** PASS — 独立 Evaluator 探针 14/14 全过、全量 L1 复验全绿、全部不变量未触碰。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `src/server/harness-cost.ts` | 保持 `5f51b5e` 原样未修改 |
| `src/shared/agent-feature-version.ts` & `src/shared/agent-release-version.ts` | 保持 `AGENT_FEATURE_VERSION=9`、`MIN_AGENT_FEATURE_VERSION=9`、`LATEST_AGENT_RELEASE.version="1.6.0"` |
| `tests/evaluator/backend-review/` 与既往 Evaluator 探针 | 保持 `5f51b5e` 只读未修改 |
| `prisma/migrations/` | 零新增数据库迁移 |

---

## 类型检查 / CI

```text
npm run lint -> ✔ No ESLint warnings or errors (exit 0)
npm run verify -> Generated Prisma Client (v5.22.0), tsc --noEmit 0 errors (exit 0)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test -> Test Files 137 passed | 75 skipped (212), Tests 1699 passed | 221 skipped (1920) (exit 0; bl-web-perf-stability.test.ts 14/14 passed; DB-gated probes skipped cleanly)
env -u AUTH_SECRET npm run build -> Next.js 15.5.18 Compiled successfully in 10.0s, Generating static pages (7/7) (exit 0; .next/static/css/ = 845 B + 83,768 B = 84,613 B; .next/server/app/favicon.ico/route.js = 9,657 B)
```

---

## L2 实测记录（v0.9.9）

本批次代码目前**仅提交于本地 `main` 分支**（Evaluator 未执行 `git push` 或生产部署），线上/Staging L2 实测记为 `N/A（待授权 push + Deploy VPS 后在生产环境完成导航流式响应、图表无 NaN 报错及 favicon 200 实测）`。本地已通过 `tests/evaluator/bl-web-perf-stability.test.ts`（14 项）与全量 `next build` 完成独立复验。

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
| S1 | `app/devices/page.tsx` 的分页与设备名称 `<Link>`、以及 `app/_components/model-link.tsx` 未显式附加 `prefetch={false}`（首页项目/设备钻取与侧边栏均已设为 `prefetch={false}`） | low | 如后续需进一步限制设备列表或模型详情页悬停预取，可统一补充 `prefetch={false}`。 |
| S2 | 本地 Node 环境为 `v25.7.0`（`.nvmrc` 为 Node 20 LTS），且本批次尚未推送部署至生产 VPS | low | 待 Coordinator / 用户推送 `origin/main` 并部署生产（同步更新宿主 `/etc/nginx/sites-available/tokenizer.conf` 并 reload nginx）后，在线上完成 L2 端到端实测。 |

---

## Framework Learnings

本批次无 framework learnings。
