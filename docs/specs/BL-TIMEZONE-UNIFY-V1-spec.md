# BL-TIMEZONE-UNIFY-V1 — 全链路时区口径统一与前台桌面自适应时区切换

## 1. 背景与目标

基于全面时区核查结果，本批次按「**方案 A（双层统一）+ 前台桌面自适应与手工切换**」收敛全工程时区口径：

1. **UTC 层（上报 / 存储 / 基础设施 / SQL 比较 / 签名 / 邮件通知）**：全链路严格使用 UTC（`YYYY-MM-DDTHH:mm:ss(.sss)Z`），消除采集机/服务端/数据库会话时区隐式漂移。
2. **显示与日/月统计层（单一权威显示时区）**：
   - 前台所有事件、统计、图表、预算自然月与时间输入框**默认自适应用户当前桌面时区**（浏览器 `Intl.DateTimeFormat().resolvedOptions().timeZone`，规范化为 Postgres 兼容的标准 IANA 名称）。
   - 允许用户**手工切换显示时区**（跨设备持久化 `User.timezoneMode = "manual"`），且自动探测不得覆盖用户的手工选择；用户也可随时切回「跟随桌面时区（auto）」。
   - **停止 CLI `sync` / `heartbeat` 覆盖 `User.timezone`**，彻底消除多设备/无头 VPS/WSL 造成的「时区乒乓」。

## 2. 功能拆分（Features）

### F001 — 共享时区/UTC 规范化核心与 DB 增量迁移
- 新增 `src/shared/timezone.ts`：
  - 单一常量 `DEFAULT_TIMEZONE = "Asia/Shanghai"`、`TIMEZONE_COOKIE_NAME = "tokenizer_tz"`、`TIMEZONE_MODE_COOKIE_NAME = "tokenizer_tz_mode"`、`TIMEZONE_MODES = ["auto", "manual"]`。
  - `normalizeIanaTimezone(value)`：拒绝空值/超长/控制字符/纯偏移量（如 `+08:00`、`UTC+8`、`GMT-5`），将 ICU 旧别名（如 `Asia/Calcutta` → `Asia/Kolkata`、`Asia/Saigon` → `Asia/Ho_Chi_Minh` 等）规范化为 PostgreSQL 可识别的 IANA 名称，并通过 `Intl.DateTimeFormat` 校验。
  - `parseStrictUtcTimestamp(value)`、`parseExplicitOffsetTimestamp(value)`、`normalizeToUtcIso(value)`：严格拦日历溢出（如 `2026-02-31`），拒绝无时区 naive 字符串。
  - 共享 DST 安全的 `wallClockToUtc`、`utcToWallClock`、`tzOffsetMs`（同时修复带 `Z`/偏移量输入拼接 `...ZZ` 失效与极端日期 `RangeError`）。
- `prisma/schema.prisma` 为 `User` 新增 `timezoneMode String @default("auto")`，增量迁移 `prisma/migrations/20261230000000_add_user_timezone_mode/migration.sql`。
- `src/server/timezone.ts`：
  - 新增 `getUserTimezonePreference` / `resolveDisplayTimezone` / `updateUserTimezoneIfValid(userId, tz, { mode? })`。
  - `auto` 模式下优先读取合法的 `tokenizer_tz` cookie（兼容多桌面同时在线且首屏零闪烁），其次 `User.timezone`，最后 `DEFAULT_TIMEZONE`。
  - `manual` 模式下恒定使用 `User.timezone`，拒绝自动上报覆盖。
- `app/api/me/timezone/route.ts`：新增 `GET`，扩展 `PATCH` 支持可选 `mode?: "auto" | "manual"` 并回写 cookie；未传 `mode` 时视作自动桌面同步（绝不覆盖 `manual`）。
- `src/server/fresh-cache.ts`：保持 `getDashboardVersion` 6 段格式不变，并**保持 `CACHE_TAGS.timezone(userId)` 与 `getDashboardVersion` 解耦**（兼容 `tests/evaluator/bl-web-perf-stability.test.ts`；时区切换由 `TimezoneSwitcher` / `TimezoneReporter` 直接触发 `router.refresh()`，`CACHE_TAGS.timezone(userId)` 仍用于失效 `user:timezone:<id>` 与时区相关缓存）。

### F002 — 上报链路、SQL 比较与容器 UTC 加固
- **解除 CLI 覆盖 `User.timezone`**：`src/cli/sync.ts` 不再上报 `timezone`；`app/api/usage/events/batch/route.ts` 与 `app/api/devices/heartbeat/route.ts` 不再调用 `updateUserTimezoneIfValid`（保持 `BatchUsageRequest.timezone?` 字段兼容旧 agent）。
- **上报入库校验加固**：
  - `src/server/ingest.ts`（`parseValidOccurredAt`）与 `src/shared/quota-batch.ts` 改用 `parseExplicitOffsetTimestamp`，拒绝无时区 naive 字符串、非 ISO 文本与日历溢出（兼容旧 agent 可能发送的 `±HH:MM` 与 `Z`）。
  - `src/shared/harness-steering.ts` 增加日历溢出校验。
- **Parser 与 CLI 归一化为规范 UTC ISO `Z`**：
  - `src/parsers/claude.ts`、`codex.ts`、`antigravity.ts`、`aider.ts`、`cursor.ts`、`grok-build.ts` 统一输出 `.toISOString()`（大写 `Z`）。
  - `src/cli/harness-dispatch.ts` 与 `src/cli/harness-modes.ts` 显式校验时区并归一化 UTC。
- **SQL 与基础设施显式钉死 UTC**：
  - `src/server/subscription-equivalent.ts` 将 4 处 `::timestamptz` 比较改为 `(x::timestamptz AT TIME ZONE 'UTC')`，彻底摆脱 Postgres 会话 `TimeZone` 依赖。
  - `docker-compose.yml` 为 `postgres`/`migrate`/`app` 显式配置 `TZ: UTC`（Postgres 另加 `PGTZ: UTC` 与 `command: ["postgres", "-c", "timezone=UTC"]`）；`Dockerfile` 加 `ENV TZ=UTC`。

### F003 — 前台桌面自适应时区与手工切换 UI
- 新增 `src/components/timezone-context.tsx`（`TimezoneProvider` + `useTimezone`，带安全默认上下文，零侵入既有隔离单测）。
- 更新 `app/_components/timezone-reporter.tsx`：兼容既有调用签名；`auto` 模式下检测桌面时区变更时写 `tokenizer_tz` cookie 并 `PATCH /api/me/timezone`（不传 `mode`）后单次 `router.refresh()`；`manual` 模式下绝不上报覆盖并同步锁定 cookie。
- 新增 `src/components/timezone-switcher.tsx` 并接入 `src/components/navbar/index.tsx`：
  - 展示当前时区短标识与自动/手动状态；
  - 支持「跟随桌面时区（自动）」与搜索/选择任意标准 IANA 时区（`Intl.supportedValuesOf("timeZone")` + 常用时区置顶），选择后立即写入 cookie、`PATCH /api/me/timezone { timezone, mode: "manual" }` 并 `router.refresh()`；切回自动发送 `{ timezone: desktopTz, mode: "auto" }`。
- `app/layout.tsx` 与 `app/admin-shell.tsx` 注入 `TimezoneProvider` 与 `initialTimezone`/`initialTimezoneMode`/`initialStoredTimezone`。
- `src/shared/client-messages.ts` 与 `messages/{en,zh-CN}.json` 新增 100% 对称的 `timezoneSwitcher` 客户端命名空间（不含硬编码 `"Asia/Shanghai"`）。

### F004 — 统计窗口对齐、显示一致性收口与文档同步
- `src/server/summaries.ts`：
  - 收敛全部 12 处 `"Asia/Shanghai"` 默认参数至 `DEFAULT_TIMEZONE`。
  - `rangeStart("7d"|"30d", tz)` 与 `priorWindow("7d"|"30d", now, tz)` 统一对齐到 `tz` 本地自然日午夜（与日图/Sparkline 同起点、同边界，确保汇总数字与柱图严格一致）；对应缓存键（`range !== "all"`）纳入 `timezone` 并挂 `CACHE_TAGS.timezone(tenantId)`。
  - 更新 `app/page.tsx`、`app/devices/page.tsx`、`app/devices/[id]/page.tsx` 透传 `tz`；`app/api/summary/daily/route.ts` 响应补充 `timezone`。
- `src/server/budgets.ts`：`getBudgetStatuses` 在进入 `withFreshCache` 前解析 `tz = await getUserTimezone(userId)`，将 `tz` 纳入缓存键，避免 `auto` 模式下多桌面不同 `tokenizer_tz` cookie 共享同一自然月预算窗口。
- `src/server/time-buckets.ts`：复用 `@/shared/timezone` 共享实现；修复 `bucketKeys` 在夏令时春跳时产生不存在的空小时桶问题。
- 显示与输入收口：
  - `src/shared/format.ts` 复用 `DEFAULT_TIMEZONE`，`hour12: false` → `hourCycle: "h23"`。
  - `app/harness/[id]/mode-editor.tsx` 与 `src/shared/harness-detail.ts`：按显示 `timezone` 解释 `datetime-local` 并显式展示当前时区。
  - `app/harness/[id]/steering-panel.tsx` 与 `app/harness/[id]/views.tsx`（`ModeSummary`）：将原始 UTC ISO 字符串改为 `formatDateTimeSeconds(..., timezone)`。
  - `app/admin/setup/setup-form.tsx`：改用 `useTimezone()` + `formatDateTimeSeconds`，不再使用浏览器 `toLocaleString()`。
  - `src/components/footer/Footer.tsx`：基于 `useTimezone().timezone` 计算年份，消除 SSR/客户端跨年水合差异。
  - `app/harness/page.tsx`、`app/harness/[id]/page.tsx`、`app/harness/analytics/analytics-view.tsx`、`app/devices/[id]/page.tsx` 补充 `timezone.note` 显示当前时区。
  - `src/server/harness-gate-notify.ts`：维持 `BL-GATE-INBOX` 冻结的 UTC ISO 格式并显式标注 `UTC`。
- 更新 `CLAUDE.md` 硬约束描述与双层时区说明一致。

### F005 — 独立 Evaluator 验收（全量测试 + Postgres 16 实测）
- 由上下文隔离的 Evaluator subagent 核查全链路代码与测试结果（含临时 `postgres:16-alpine` 验证迁移 `20261230000000_add_user_timezone_mode`、别名时区如 `Asia/Calcutta`→`Asia/Kolkata` 真实 `AT TIME ZONE` 查询、`subscription-equivalent.ts` 在非 UTC 会话时区下不偏移、汇总与日图同起点一致性、手动/自动切换与 CLI 不覆盖），产出报告并本地收口 `done`（零 push）。

## 3. 安全与兼容红线
- 不推送任何远端分支（`push main = 部署生产`）。
- 保持 `getDashboardVersion()` 6 段格式不变。
- 保持 `BatchUsageRequest.timezone?` 可选兼容旧 agent；保持 `TimezoneReporter` 既有一参调用兼容既有测试；保持 `pickClientMessages` 不泄露 `timezone` 服务端命名空间。
- 保持 `BL-GATE-INBOX` 邮件通知 UTC ISO 契约不断言失败。
