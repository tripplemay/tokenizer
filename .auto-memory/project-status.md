---
name: project-status
description: 项目当前状态快照（覆盖写，≤30 行）— 当前批次、计划、决策、遗留问题
type: project
---
## 当前批次与近期交付

- **BL-WEB-PERF-STABILITY：done（5/5，2026-12-07，fix_rounds=0，本地提交待推送部署）**。根治页面切换卡顿、骨架屏久等、ApexCharts NaN 风暴与弱网错误兜底：纯 SSR SVG `Sparkline` + `SafeApexChart`（关闭内置 resize 监听、`IntersectionObserver(200px)`、`isConnected && >=16px`、清理 `resizeTimer` 与非有限数清洗）+ `AnimatedNumber` 首帧直出；生产 `PrismaClient` `Symbol.for` 单例、`timezone`/`deviceNames` 缓存解耦使常规心跳零重扫、120s 硬 TTL、单次 `GROUPING SETS` `getHomepageOverviewBundle` 与 `/` `/devices` 并行预热；`NavigationProgress` + `SidebarLinks` 即时高亮 + 4 路由 `loading.tsx` + `PendingGatesBadge` `[isHarnessPage]` + `X-Accel-Buffering: no`/Nginx 非缓冲 keepalive + CSS 瘦身（165.5KB → 84,613B，零 Google Fonts）+ 双语 `error.tsx`/`global-error.tsx` + `AutoRefresh` 离线防护 + `app/favicon.ico`。Evaluator 14 项探针与 L1 全绿。signoff：`docs/test-reports/BL-WEB-PERF-STABILITY-signoff-2026-12-07.md`。
- **BL-HOMEPAGE-REALTIME-SYNC：done（5/5，2026-12-07，fix_rounds=0，本地提交待推送部署）**。`withFreshCache` 零 SWR 写穿失效 + 0-DB 版本探针 + `AutoRefresh`/`ClientRelativeTime`。
- **BL-BACKEND-FIX-PERF-INDEX / BL-BACKEND-FIX-SECURITY-DATA / BL-BACKEND-REVIEW / BL-GROK-SUPPORT / BL-ANTIGRAVITY-SUPPORT / BL-HOMEPAGE-FRESHNESS：done**。

## 已知边界

- `BL-HOMEPAGE-REALTIME-SYNC` 与 `BL-WEB-PERF-STABILITY` 本地提交尚未推送 `origin/main` 与部署生产（待授权推送、同步 `deploy/nginx/tokenizer.conf` 并执行 `Deploy VPS`）。
- Windows CI `install-agent-lifecycle` 既有失败使 workflow 总结论恒 failure（Linux Verify/Deploy 不受影响）——已排入 `BL-AGENT-SUPPLY-CHAIN` F006。
- `mode intent`：`harness.json.project.mode_defaults=null`，本机按手工默认车道；`.claude/dispatch/agents-registry.example.json` 保留不提交。
- `AGENT_FEATURE_VERSION` 维持 `9`、`LATEST_AGENT_RELEASE` 维持 `1.6.0`；`tests/evaluator/backend-review/` 探针以 `BACKEND_REVIEW_DB_URL` 门控，`bl-backend-fix-perf-index-db.probe.test.ts` 以 `EVAL_PERF_INDEX_DB_URL` 门控。
