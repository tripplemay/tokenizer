# BL-HOMEPAGE-FRESHNESS Signoff 2026-12-06

> 状态：**已签收（done）**（`fix_rounds=0`，F001–F007 全部 PASS）
> 触发：用户反馈首页停留约 3 小时仍不自动刷新且需要硬刷新才能追上新事件；随后于本批纳入用户批准的 Codex 配额周期热修复（F006）与登录会话脱敏/SSR 直传/防连接池打爆热修复（F007）。

---

## 变更背景

1. 首页展示层原使用固定 `setInterval` 触发 `router.refresh()`，当单次 RSC 请求耗时较长时容易形成刷新排队与状态滞后；同时本机 agent 曾积压大量事件并以 200 条/批从最旧开始上传且整轮成功前不持久化进度，append-only JSONL parser 也会对增长文件重放旧前缀。
2. 批次推进期间按用户授权合入两项热修复：
   - **F006**（来自 `BL-CODEX-QUOTA-WINDOW`）：Codex 配额窗口标签改为严格按 `limit_window_seconds` / `window_minutes` 实际时长显示，不按位置或套餐猜测。
   - **F007**：Auth.js `callbacks.session` 白名单脱敏（剥离 `sessionToken` 与内部 User 列）、`getRequestSession` 请求级 `react.cache` 去重、`RootLayout` 直传 `session` 至带身份 `key` 且关闭 `refetchOnWindowFocus` 的 `AuthProvider`、`Navbar` 区分 `loading` 骨架与 `unauthenticated` 并对动态导航设 `prefetch={false}`、`docker-compose.yml` `app` 服务 `DATABASE_URL` 配置连接池限制。

---

## 变更功能清单

### F001：首页 refresh 串行化：one-shot timer + transition pending + visibility catch-up

**Executor：** generator

**文件：**
- `app/_components/auto-refresh.tsx`（修改）
- `tests/shared/auto-refresh.test.ts`（修改）

**改动：**
改用 one-shot `setTimeout` + `useTransition` 的 `refreshing` 互斥保护，`document.visibilityState !== "visible"` 时停止计时，切回可见时立即 catch-up，unmount 时清理定时器与监听器；首页布局与 DOM 结构保持不变。

**验收标准：**
- 最多一个 `router.refresh` 在途；完成后才重新计时（PASS：`tests/shared/auto-refresh.test.ts` 3/3 + 生产 `pageId: 1` 27 条 `?_rsc` 请求全串行无重叠）。
- hidden/visible/unmount 行为有测试且首页布局不变（PASS）。

---

### F002：事件上传 25 条小批次 + newest-first + per-batch progress callback

**Executor：** generator

**文件：**
- `src/cli/sync.ts`（修改）
- `tests/cli/sync-retry.test.ts`（修改）

**改动：**
上传前复制事件列表按 `occurredAt` 降序稳定排序（不修改调用方数组），单批上限 25 条；空队列仍发一次 POST 保持 `lastSyncAt` 语义；每批成功后回调 `{ synced, total, remaining }`。

**验收标准：**
- 大队列最新事件先到达、每批不超过 25 条、空批/重试/聚合结果与 `remaining` callback 均有回归（PASS：`tests/cli/sync-retry.test.ts` 4/4、`tests/evaluator/bl-homepage-freshness-f002-f003.test.ts` F002 探针 2/2）。

---

### F003：durable queue/cursor 顺序与逐批剩余队列 checkpoint

**Executor：** generator

**文件：**
- `src/cli/agent.ts`、`src/cli/index.ts`（修改）
- `tests/cli/agent-sync-checkpoint.test.ts`（修改）

**改动：**
固定 `collect -> writeQueue(full) -> writeCursor -> syncEvents` 顺序；每批服务端确认后立即通过 `onBatchSynced` 写回 `remaining` tail；任意后续失败不清空未确认队列，`tokenizer sync` 与 `runOnce` 语义一致。

**验收标准：**
- `queue-before-cursor`、每批成功后持久化 `unsent tail`、任意后续失败不清空未确认事件、CLI 与 daemon 语义一致（PASS：`tests/cli/agent-sync-checkpoint.test.ts` 4/4、`tests/evaluator/bl-homepage-freshness-f002-f003.test.ts` F003 探针 3/3 + 实测 `npx tsx src/cli/index.ts run`）。

---

### F004：Codex/Claude/Kimi append-only JSONL UTF-8 byte cursor

**Executor：** generator

**文件：**
- `src/parsers/jsonl-cursor.ts`、`src/parsers/codex.ts`、`src/parsers/claude.ts`、`src/parsers/kimicode.ts`（修改）
- `tests/cli/cursor.test.ts`、`tests/parsers/{codex,claude,kimicode,opencode}.test.ts`（修改）

**改动：**
新增 UTF-8 byte offset cursor helper；Codex/Claude/Kimi 在文件增长时允许扫描前缀重建上下文但仅 emit `endOffset > previousSize` 的记录或最终消息组；`mtime-only` 跳过，文件缩小从 byte 0 重放，未终止末行下一次 append 可重试；OpenCode SQLite 高水位保持不变。

**验收标准：**
- 增长文件只 emit cursor 后记录并保留上下文；same-size touch 跳过、shrink 重放、UTF-8/partial-line/stream continuation 有测试（PASS：`tests/evaluator/bl-homepage-freshness-f004.test.ts` 8/8、`tests/cli/cursor.test.ts` 9/9、`tests/parsers/{codex,claude,kimicode,opencode}.test.ts` 50/50）。

---

### F005：首页 freshness 独立回归、生产部署与浏览器验证

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-homepage-freshness-f002-f003.test.ts`（已有）
- `tests/evaluator/bl-homepage-freshness-f004.test.ts`（已有）
- `tests/evaluator/bl-homepage-freshness-f007.test.ts`（本轮新增独立探针，12 cases）
- `docs/test-reports/BL-HOMEPAGE-FRESHNESS-verdict.json`（更新）
- `docs/test-reports/BL-HOMEPAGE-FRESHNESS-signoff-2026-12-06.md`（本签收报告）

**改动：**
完成 F007 独立审计与探针编写、HEAD `fd2d2b262f3f65c96a38f281322163f582941122` 全量 L1 验证、GitHub Actions / 生产 `/api/health` 对齐核验，以及在用户 L2 授权下完成生产首页登录态不刷新持续观察与真实 CLI 事件同步端到端验证。

**验收标准：**
- 独立验收 F001–F004、F006、F007 全 PASS；L1 全绿；生产 SHA/Deploy 健康；首页无需硬刷新在两个轮询周期内追上新事件（PASS，详见下节实测记录）。

---

### F006：用户批准热修复：Codex 额度周期按实际时长显示

**Executor：** generator

**文件：**
- `src/shared/quota-presentation.ts`、`app/_components/subscription-card.tsx`、`messages/{en,zh-CN}.json`（回流自 `BL-CODEX-QUOTA-WINDOW`）
- `docs/test-reports/BL-CODEX-QUOTA-WINDOW-verdict.json`、`tests/evaluator/bl-codex-quota-window-f001-f002.test.ts`

**改动：**
`limit_window_seconds` 优先、兼容正安全整数 `window_minutes * 60`、未知周期不猜测，保持百分比、账号隔离、freshness 与布局。

**验收标准：**
- 回归 `tests/evaluator/bl-codex-quota-window-f001-f002.test.ts`（19/19）、`quota-presentation`（71/71）、`quota-window-label`（34/34）、`codex-chatgpt`（8/8）、`subscription-card`（36/36）全部 PASS。

---

### F007：用户批准热修复：登录会话脱敏、SSR 直传与防连接池打爆

**Executor：** generator

**文件：**
- `src/shared/auth-session-shape.ts`（新增）
- `src/auth.ts`、`src/server/auth-session.ts`、`app/layout.tsx`、`app/login/page.tsx`、`app/session-provider.tsx`、`src/components/navbar/index.tsx`、`src/components/sidebar/components/Links.tsx`、`docker-compose.yml`（修改）
- `tests/server/auth-session.test.ts`、`tests/shared/navbar-auth.test.ts`（新增）
- `tests/evaluator/bl-homepage-freshness-f007.test.ts`（Evaluator 新增独立探针）

**改动：**
`shapeClientSession` 白名单返回 `expires` 与 `user.{id,email,name,image,role}`；`getRequestSession` 用 `react.cache` 请求级去重；`RootLayout` 直传 `session` 至 `AuthProvider`（按 `user?.id ?? "anon"` 切换 `key` 且 `refetchOnWindowFocus={false}`）；`Navbar` 区分 `loading` 骨架与 `unauthenticated` 并对 `/devices`、`/admin/pricing`、`/login` 及 `SidebarLinks` 设 `prefetch={false}`；`docker-compose.yml` 的 `app` 服务配置 `connection_limit=20&pool_timeout=20`。

**验收标准：**
- `tests/evaluator/bl-homepage-freshness-f007.test.ts`（12/12）、`tests/server/auth-session.test.ts`（4/4）、`tests/shared/navbar-auth.test.ts`（5/5）全 PASS；线上 `/api/auth/session` 返回 HTTP 200、仅含 `["expires","user"]` 且 `hasSessionTokenField=false`。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| 首页布局、视觉样式、图表口径、DB schema | 规格非目标，严格未改 |
| 服务端 `UsageEvent` 去重键与 ingest API 契约 | 规格非目标，保持幂等去重契约 |
| Agent feature-version 常量 | 纯 bug 修复与热修复，不抬升版本常量 |
| OpenCode SQLite 高水位游标逻辑 | 非 append-only JSONL 路径，保持既有实现与回归测试 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| 首页 `AutoRefresh` 并发行为 | 固定 `setInterval` 在慢请求时可排队重叠 | 严格 one-shot 串行（实测 `startTime(n) > responseEnd(n-1)` 间隔 ~30s） |
| 积压事件送达顺序与断点恢复 | 200 条/批从最旧上传，整轮成功前不写 tail | <=25 条/批 newest-first，逐批持久化 `remaining` tail |
| JSONL 增长扫描放大 | 整文件重放旧前缀 | UTF-8 byte offset cursor，仅 emit 新增后缀 |
| `/api/auth/session` 与连接池 | 返回原始 DB session（含 `sessionToken` 风险）且每次渲染多次 `auth()` | 白名单脱敏、`react.cache` 单请求去重、SSR 直传 + `connection_limit=20&pool_timeout=20` |

---

## 类型检查 / CI

```text
> npm run lint
✔ No ESLint warnings or errors

> npm run verify
Prisma schema loaded from prisma/schema.prisma
✔ Generated Prisma Client (v5.22.0) to ./node_modules/@prisma/client in 587ms
tsc --noEmit -> exit 0

> npm test
Test Files  108 passed | 7 skipped (115)
     Tests  1474 passed | 20 skipped (1494)

> env -u AUTH_SECRET DATABASE_URL=postgresql://placeholder:placeholder@localhost:5432/placeholder npm run build
✓ Compiled successfully in 12.7s
✓ Generating static pages (6/6) -> exit 0

> gh run view 47636105931 --json status,conclusion,headSha,url,jobs
headSha: fd2d2b262f3f65c96a38f281322163f582941122
- Verify (Linux): completed / success
- Deploy: completed / success
- Verify (Windows): completed / failure (pre-existing tests/cli/install-agent-lifecycle.test.ts & agent-lifecycle.test.ts; tracked in BL-AGENT-SUPPLY-CHAIN)
```

定向回归组合（7 files / 56 tests PASS）：
`npx vitest run tests/evaluator/bl-homepage-freshness-f002-f003.test.ts tests/evaluator/bl-homepage-freshness-f004.test.ts tests/evaluator/bl-codex-quota-window-f001-f002.test.ts tests/evaluator/bl-homepage-freshness-f007.test.ts tests/shared/auto-refresh.test.ts tests/server/auth-session.test.ts tests/shared/navbar-auth.test.ts --reporter=verbose`

---

## L2 实测记录（v0.9.9 — BL-031 沉淀）

| 项 | 证据 |
|---|---|
| 生产 `git_sha == main HEAD` | `curl -fsS https://token.vpanel.cc/api/health` 返回 `{"ok":true,"timestamp":"2026-12-06T10:47:25.029Z","commit":"fd2d2b262f3f65c96a38f281322163f582941122"}`，与 HEAD `fd2d2b262f3f65c96a38f281322163f582941122` 一致 |
| 端到端 freshness 流验证（不刷新 `pageId: 1`） | T0 基线（`10:47:54Z`）：`事件总数 = 409,470`、`最近事件 = 2026-11-11 10:17`；本地运行 `kimi -p "Reply with OK only."`（exit 0）+ `npx tsx src/cli/index.ts run`（`Synced 1 events: inserted=1, duplicates=0`，结束于 `10:49:58Z`）；未调用 `navigate_page`、保持 `visibilityState === "visible"` 持续观察：经 `10:50:09Z`（`reqid=107`）、`10:50:41Z`（`reqid=109`，触发 30s `unstable_cache` SWR 失效重算）、`10:51:24Z`（`reqid=111`）三个轮询周期后，于 `10:51:51Z` 自动刷新 DOM 为 `事件总数 = 409,471`、Scale 卡 `最近事件 = "2 分钟前"`、数据质量卡 `最近事件 = "2026-12-06 18:48"` |
| 关键 invariant | 1) `AutoRefresh` RSC 请求全程严格串行无重叠（`1166812..1168592` -> `1198644..1200562` -> `1230612..1231332` -> `1273812..1274351`，且含此前慢请求 `347531..383560` -> `413584` 间隔 `30,024ms`）；2) `fetch("/api/auth/session")` 返回 HTTP 200，顶层键 `["expires","user"]`，`user` 键 `["email","id","image","name","role"]`，`hasSessionTokenField: false` |
| 浏览器 DOM 与控制台检查 | 全程保持 `nav button[aria-label="User menu"]`（`T`）在线，无 `nav a[href="/login"]`、无 `navbar-auth-loading`、无 `Application error`；观测窗口内（`reqid=97..113`）所有请求 HTTP 200，新增 console error 为 0 |

---

## Ops 副作用记录（v0.9.9 — BL-030/BL-031 沉淀）

本批次无数据库 SQL ops。经用户 L2 授权执行 1 次真实 CLI 用量产生与同步：

| Agent | 阶段 | 操作摘要 | 副作用对齐 | 用户授权 |
|---|---|---|---|---|
| Evaluator | verifying（L2） | 在本地工作区执行 `kimi -p "Reply with OK only."`（1 条真实会话记录）及 `npx tsx src/cli/index.ts run` 上传至生产环境（`Synced 1 events: inserted=1, duplicates=0`） | 本地 CLI cursor 同步推进；生产控制台 `事件总数` +1（`409,470 -> 409,471`），`最近事件` 更新为 `2026-12-06 18:48` / `2 分钟前`，无重复或孤立数据 ✓ | 用户 L2 明确授权（2026-12-06） |

---

## Harness 说明

本批改动经 Harness 状态机完整流程（`planning -> building -> verifying -> done`）交付，首轮 `fix_rounds=0` 全部 PASS。
`progress.json` 已设为 `status: "done"`，`features.json` 已将 `F005` 设为 `completed`（7/7 完成），signoff 路径已填入 `docs.signoff`。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | GitHub Actions run `47636105931` 中 `Verify (Windows)` 失败（`tests/cli/install-agent-lifecycle.test.ts` 与 `tests/cli/agent-lifecycle.test.ts`），属既有 Windows CI 问题，Linux `Verify` 与 `Deploy` 均成功 | low | 继续由既定批次 `BL-AGENT-SUPPLY-CHAIN`（F006）跟进修复 |
| S2 | 长驻标签页 `pageId: 1` 在本次 T0 观测窗口之前的历史网络记录中存在 3 次 `GET /api/harness/gates/pending-count [401]`（`reqid=82, 89, 91`），导致控制台保留既有 `[error] ... 401 [3 times]`；本次 T0..T+80s+ 观测窗口内（`reqid=97..113`）全部为 200 且未新增 | low | 观察后续是否仍有长驻标签页偶发 401 轮询，若复现可独立排查 `PendingGatesBadge` 轮询与会话边界 |
| S3 | `src/components/sidebar/components/Links.tsx` 第 25 行采用 `route.layout + "/" + route.path` 拼接，若调用方传入带前导 `/` 的 `route.path` 且 `route.layout` 非空会生成双斜杠路径（如 `/console//devices`）；当前所有生产路由 `layout: ""` 不受影响 | low | 后续顺手归一化 `SidebarLinks` 路径拼接 |

---

## Framework Learnings

### 新规律
- **Next.js `unstable_cache`（30s revalidate）具有 stale-while-revalidate 语义**：新事件在 T=0 入库后，紧随其后的首个过期边界请求（`reqid=109`，+43s）可能命中 SWR 并触发后台刷新，直到下一个 `AutoRefresh` 轮询周期（`reqid=111`，+86s）才在 DOM 呈现最新聚合数据。因此涉及 `unstable_cache` 的 L2 freshness 验收应至少覆盖 **2 个以上客户端轮询周期（>=75-95s）**，避免单周期误判为不刷新。
  - 来源：`BL-HOMEPAGE-FRESHNESS` F005 生产浏览器 L2 实测
  - 建议写入：`framework/patterns/testing-env-patterns.md`
