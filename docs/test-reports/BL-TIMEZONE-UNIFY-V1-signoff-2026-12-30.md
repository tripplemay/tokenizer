# BL-TIMEZONE-UNIFY-V1 Signoff 2026-12-30

> 状态：**`PASS` — Evaluator 独立复验全部通过（`5/5`，`fix_rounds=1`，零阻断缺陷，零 push）**
> 详细审计证据见 [BL-TIMEZONE-UNIFY-V1-audit.md](file:///Users/yixingzhou/project/tokenizer/docs/test-cases/BL-TIMEZONE-UNIFY-V1-audit.md) 与 [BL-TIMEZONE-UNIFY-V1-verdict-2026-12-30.json](file:///Users/yixingzhou/project/tokenizer/docs/test-reports/BL-TIMEZONE-UNIFY-V1-verdict-2026-12-30.json)。

---

## 1. 功能验收结果（Round 1）

| Feature | Round 0 | Round 1 | 结论摘要 |
|---|---|---|---|
| F001 | PARTIAL | **PASS** | `D1`/`D4`/`D6` 关闭；`src/shared/timezone.ts` 对抗探针全绿；临时 PostgreSQL 16.13 实测 53 迁移与 `migrate diff --exit-code` 通过、`User.timezoneMode` 默认 `'auto'`；`timezone.test.ts`（15/15）与 `timezone-route.test.ts`（5/5，含 TOCTOU 未缓存重读）通过；规格与 `features.json` 已对齐 `fresh-cache.ts` 解耦。 |
| F002 | PASS | **PASS** | CLI 去覆盖、服务端路由忽略 `body.timezone`、入库/配额/steering/parsers/dispatch/modes、`docker-compose.yml`/`Dockerfile` 钉死 UTC；临时 PostgreSQL 16.13 实测 `subscription-equivalent.ts` 的 `(x::timestamptz AT TIME ZONE 'UTC')` 在 `UTC` / `America/Los_Angeles` / `Asia/Kolkata` 会话时区下均为 `1/1/1`（对比旧 `::timestamptz` 为 `1/0/0`）。 |
| F003 | PARTIAL | **PASS** | `D2`/`D7` 关闭；替代测试 `tests/shared/timezone-ui.test.ts` 已在 `npm run test` 内实际执行并通过（`3/3`）；`vitest.config.ts` 增加 `esbuild: { jsx: "automatic" }`；`messages/{en,zh-CN}.json` `1043/1043` 对称且零硬编码 `"Asia/Shanghai"`；规格路径已更新为 `src/components/timezone-context.tsx`。 |
| F004 | PARTIAL | **PASS** | `D3` 关闭；`src/server/budgets.ts` 的 `getBudgetStatuses` 缓存键纳入 `tz`（`budgets-timezone-cache.test.ts` `1/1` 通过）；`summaries.ts` 对齐 `7d`/`30d` 本地午夜且零残留 `Asia/Shanghai`/`hour12`；临时 PG 16.13 实测纽约春跳 DST 与加尔各答 15m `date_bin` 午夜边界与 JS `bucketKeys` 一致。 |
| F005 | FAIL | **PASS** | 全部阻断缺陷闭环、L1 四门禁全绿、临时 PostgreSQL 16.13 核心 SQL 与迁移验证通过、零远端推送（`0 0`）。 |

---

## 2. L1 门禁复验结果

```text
node: v25.7.0 (/opt/homebrew/bin/node)
npm run verify -> exit 0 (prisma generate v5.22.0 + tsc --noEmit)
npm run lint   -> exit 0 (0 warnings, 0 errors)
npm run test   -> exit 0 (184 passed | 75 skipped (259) files, 2111 passed | 222 skipped (2333) tests, Duration 15.32s)
                  incl. timezone-ui.test.ts (3/3), budgets-timezone-cache.test.ts (1/1),
                        timezone-route.test.ts (5/5), timezone.test.ts (15/15 + 6/6),
                        cli/harness.test.ts (32/32), bl-backend-fix-perf-index.test.ts (12/12),
                        bl-web-perf-stability.test.ts (14/14)
npm run build  -> exit 0 (next build compiled in 2.5s, 7/7 static pages)
git rev-list --left-right --count origin/main...HEAD -> 0 0 (zero push)
```

---

## 3. 临时 PostgreSQL 16.13 实测记录

使用 `/opt/homebrew/opt/postgresql@16/bin` 在 scratch 临时目录启动（`LC_ALL=C`、`127.0.0.1:55433`、`unix_socket_directories=`、`timezone=UTC`），脚本 `EXIT` trap 停止并删除（随后 `pg_isready -h 127.0.0.1 -p 55433` 确认无响应）：

- `prisma migrate deploy`：`53` 个迁移全部应用成功（含 `20261230000000_add_user_timezone_mode`）
- `prisma migrate diff --exit-code`：`No difference detected.`（`exit 0`）
- `User.timezoneMode`：`text NOT NULL DEFAULT 'auto'`，缺省插入返回 `'auto'`
- `AT TIME ZONE`：`'Asia/Kolkata'` → `2026-08-10 05:30:00`；`'Asia/Shanghai'` → `2026-08-10 08:00:00`；`'+08:00'` → `2026-08-09 16:00:00`（实证 POSIX 正负号反转）
- `subscription-equivalent.ts` 等价 SQL：
  - `UTC`：旧 `::timestamptz` = `1`，新 `(::timestamptz AT TIME ZONE 'UTC')` = `1`（Quota = `1`）
  - `America/Los_Angeles`：旧 = **`0`**，新 = **`1`**（Quota = `1`）
  - `Asia/Kolkata`：旧 = **`0`**，新 = **`1`**（Quota = `1`）
- DST & 15m 分桶：NY `2026-03-08` 春跳返回 `00:00, 01:00, 03:00, 04:00`；`Asia/Kolkata` `date_bin('15 minutes', ...)` 在 `18:29:59` / `18:30:00` 精确切分 `2026-08-09` / `2026-08-10`

---

## 4. Soft-watch 与未验证项（不阻塞本地收口 `done`）

| ID | 类别 | 描述 |
|---|---|---|
| `D5` | LOW (soft-watch) | `src/parsers/aider.ts:160-161,175-176` 未改（输出 `.toISOString()` 大写 `Z`，但以宿主机 OS 时区解析无偏移头，受 `tests/parsers/aider.test.ts:82` 钉住）；`src/parsers/antigravity.ts:160` 对 `Z` 结尾输入原样保留而非 `.toISOString()`。 |
| `D6-note` | LOW (soft-watch) | 若 DB 异常出现 `timezoneMode='manual'` 且 `timezone=null`，`app/api/me/timezone/route.ts:93` 因守卫要求 `latest.timezone` 会回显 `mode:"auto"`（实际 `updateMany` 仍匹配 0 行，UI 路径不可达）。 |
| `SW-TSX` | LOW (soft-watch) | 既有 `tests/shared/harness-steering-ui.test.tsx` 仍被 `vitest.config.ts:14` 排除且强制运行时存在 `vi.mock` TDZ 问题（本批次范围外）。 |
| `U1` | Unverified | Linux Alpine（`postgres:16-alpine`）精简 tzdata 对 `Asia/Calcutta` / `asia/calcutta` 的行为未实测（应用层已前置规范化为 `Asia/Kolkata`）。 |
| `U2` | Unverified | 运行态浏览器 E2E（`auto` → `manual` → `auto` 切换、刷新持久化与 CLI `sync`/`heartbeat` 不覆盖）待上线或起全栈环境时执行。 |

---

## 5. 历史 Evaluator 测试变动审计

- `tests/evaluator/bl-backend-fix-perf-index.test.ts:220-226`：合规同步 `RootLayout` 的 `getUserTimezonePreference` / `getUserTimezone` 契约变化（`12/12` 通过），未弱化无关断言。
- `tests/evaluator/bl-web-perf-stability.test.ts:609-610`：合规同步 `app/devices/page.tsx` 的 `getDeviceSummary(tenantId, range, tz)`（`14/14` 通过）；`319-326` 行 `fresh-cache.ts` 解耦断言保持原样并通过。
