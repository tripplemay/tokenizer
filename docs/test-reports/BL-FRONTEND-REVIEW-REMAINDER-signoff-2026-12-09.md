# BL-FRONTEND-REVIEW-REMAINDER Signoff 2026-12-09

> 状态：**已验收通过（verifying PASS，待编排者收口 `done`）**（`fix_rounds = 0`，L1 全绿；`[L2]` 生产/Staging 浏览器端交互与 Resend 配置异常实网走查待部署后核查）
> 触发：独立隔离 Evaluator 完成 `af3c2ad104cad803a008510e4ed34f36623be2e0..627df95` 全部 15 项修复审计、新增 shallow-clone 安全对抗探针 `tests/evaluator/bl-frontend-review-remainder.test.ts`（34/34 passed）与全部 4 项 L1 门禁复验，`F001`–`F005` 全部 PASS。

---

## 变更背景

本批次（`BL-FRONTEND-REVIEW-REMAINDER`，Batch 5）针对 `docs/test-reports/frontend-code-review-2026-08-10.md` 中尚未处理的全部 4 个 P1（`F-03`/`F-09`/`F-24`/`F-25`）与 11 个高价值 P2（`F-10`/`F-11`/`F-15`/`F-16`/`F-18`/`F-19`/`F-20`/`F-26`/`F-27`/`F-30`/`F-34`）集中修复，同时将需要数据库迁移、Playwright 基建、代码分包或大范围架构重构的 8 项拆出为低优先级 `BL-FRONTEND-TECH-DEBT`（`backlog.json`）。本批次严格保持**零 Prisma 迁移、零 CLI / `AGENT_FEATURE_VERSION` 变更、零 `framework/` 改动**。

---

## 变更功能清单

### F001：登录深链保留、登录配置异常兜底、历史空区间提示与首访时区刷新（`F-03` / `F-16` / `F-24` / `F-25`）

**Executor：** generator

**文件：**
- `src/shared/url.ts`（修改，新增 `buildReturnPath` / `buildLoginRedirectUrl`）
- `src/server/auth-session.ts`（修改，`requireSession` / `requireAdmin` 透传 `callbackPath`）
- `app/login/page.tsx`（修改，隐藏域持久化 `callbackUrl`、`isNextRedirectError` 保护与 `Configuration` 回落）
- `src/server/summaries.ts`（修改，新增 `hasAnyUsageEvent`）
- `app/page.tsx`（修改，历史空区间保留 `RangeSelector` 与 `?range=all` 跳转卡）
- `app/_components/timezone-reporter.tsx`（修改，PATCH 成功后单次 `router.refresh()` 与卸载守卫）
- `app/events/page.tsx`、`app/devices/page.tsx`、`app/devices/[id]/page.tsx`、`app/projects/[id]/page.tsx`、`app/models/[model]/page.tsx`、`app/budgets/page.tsx`、`app/admin/pricing/page.tsx`、`app/harness/page.tsx`、`app/harness/analytics/page.tsx`、`app/harness/[id]/page.tsx`（修改，11 个受保护页面全量接入返回路径）
- `tests/shared/url.test.ts`、`tests/server/auth-session.test.ts`（修改/新增）

**验收标准：**
- [x] `buildReturnPath` 与 `buildLoginRedirectUrl` 均经 `safeCallbackPath` 拦截开放重定向向量（`//`、`/\`、`/%2F`、`/%252F`、`javascript:`、`data:`、控制字符、超深嵌套编码）
- [x] 全部 11 个受保护 App Router 页面将当前路径（及查询参数）透传至 `requireSession` / `requireAdmin`
- [x] `app/login/page.tsx` 隐藏域持久化 `callbackUrl`，`signIn("resend", ...)` 重抛 `NEXT_REDIRECT` 并捕获非重定向异常跳转 `?error=Configuration`
- [x] 历史老用户在 `7d`/`30d` 零事件时保留 `PageBanner` + `RangeSelector` 并展示空区间卡与 `?range=all`（保留 `gitOnly=1`）链接
- [x] `TimezoneReporter` 在 `PATCH /api/me/timezone` 返回 `res.ok` 后调用一次 `router.refresh()`，受 `sessionStorage` 与 `cancelled` 标志保护

---

### F002：统计口径、本地零点下界、时间桶边界、模型跨度限制与 i18n 清理（`F-09` / `F-10` / `F-11` / `F-20` / `F-26` / `F-34`）

**Executor：** generator

**文件：**
- `messages/en.json`、`messages/zh-CN.json`（修改，清除全部 `Asia/Shanghai`，891 键 100% 对称）
- `app/_components/onboarding-card.tsx`（修改，接入 `next-intl` `onboarding.*`）
- `app/page.tsx`、`app/devices/page.tsx`、`app/devices/[id]/page.tsx`（修改，副标题动态展示 `{tz}`/`{days}` 与 `range="all"` 180 天披露）
- `src/server/summaries.ts`（修改，新增 `localRangeStartUtc` 并先过滤 `gitOnly` 再 `take: 20`）
- `src/server/time-buckets.ts`（修改，半开区间 `bucketKeys` 与 `MAX_MODEL_RANGE_DAYS=366` / `clampModelRange`）
- `app/models/[model]/page.tsx`、`app/models/[model]/model-range-picker.tsx`（修改，超限提示与 props/preset 状态同步）
- `tests/server/daily-range.test.ts`、`tests/server/summaries-filters.test.ts`、`tests/server/time-buckets.test.ts`、`tests/shared/frontend-review-fixes.test.ts`（新增）

**验收标准：**
- [x] `messages/{en,zh-CN}.json` 零 `Asia/Shanghai` 残留且 891 个叶子键 100% 对称；`OnboardingCard` 支持中英文切换
- [x] `localRangeStartUtc` 将日聚合 SQL `occurredAt >= since` 对齐用户时区本地零点（已验证 UTC+8、UTC-7/8 DST 及半小时时区 `Asia/Kolkata`）
- [x] `bucketKeys` 严格按半开区间 `[fromMs, toMs)` 生成（`toMs - 1` 截断、`toMs <= fromMs` 返回 `[]`）
- [x] `clampModelRange` 限制最大 366 天并展示 `modelDetail.range.clampedNotice`；`ModelRangePicker` 同步 props 与 preset
- [x] `getProjectSummaryImpl` 与 `getHomepageUsageRollupImpl` 先过滤非空 `repoKey` 再取 Top-20，#41+ Git 项目不被截断

---

### F003：定价扫描异常兜底、表格空态、移动端横滑与无障碍修复（`F-15` / `F-18` / `F-19` / `F-27` / `F-30`）

**Executor：** generator

**文件：**
- `app/admin/pricing/pricing-actions.tsx`（修改，`ScanButton` `try/catch`、`role="alert"` 与输入框 `aria-label`）
- `app/events/page.tsx`（修改，翻页态 `events.subtitlePaged` 与空态行 `events.empty` / `events.emptyPaged`）
- `app/devices/page.tsx`（修改，`devices.empty` 空态行）
- `app/projects/[id]/page.tsx`、`app/devices/[id]/page.tsx`、`app/models/[model]/page.tsx`（修改，全部分项表格 `overflow-x-auto`、`common.emptyTable` 空态行及 `common.recentEventsLimit` 披露）
- `app/harness/page.tsx`（修改，`rejected` 徽章改为语义红）
- `app/harness/gate-actions.tsx`（修改，输入框 `aria-label` 与错误 `role="alert"`）
- `app/harness/[id]/mode-editor.tsx`（修改，修复 `<fieldset><legend>` 直接嵌套结构）

**验收标准：**
- [x] `ScanButton` 捕获 fetch/网络异常并以 `role="alert"` 呈现错误
- [x] `/events` 有效翻页态显示 `events.subtitlePaged`，各页空表格均渲染 `colSpan` 匹配的空态行与最近 100 条披露
- [x] `projects/[id]`（4 表）、`devices/[id]`（4 表）、`models/[model]`（5 表）全部表格均有 `overflow-x-auto` 包裹
- [x] 驳回徽章使用红色样式、错误反馈均带 `role="alert"`、无标签输入框补齐 `aria-label`、`mode-editor.tsx` `<legend>` 为 `<fieldset>` 直接首子元素

---

### F004 & F005：零迁移/零协议门禁、独立隔离 Evaluator 探针与 L1 全量复验

**Executor：** generator（F004）/ evaluator（F005）

**新增质检产物：**
- `tests/evaluator/bl-frontend-review-remainder.test.ts`（新增，34 tests，100% shallow-clone 安全）
- `docs/test-reports/BL-FRONTEND-REVIEW-REMAINDER-verdict-2026-12-09.json`（新增，已通过 schema 校验）
- `docs/test-reports/BL-FRONTEND-REVIEW-REMAINDER-signoff-2026-12-09.md`（新增）

**验收标准：**
- [x] `af3c2ad104cad803a008510e4ed34f36623be2e0..HEAD` 对 `prisma/`、`framework/` 与 `src/shared/agent-feature-version.ts` 零改动
- [x] `backlog.json` 已合法 JSON 将 `BL-FRONTEND-REVIEW-REMAINDER` 拆转为低优 `BL-FRONTEND-TECH-DEBT`
- [x] `tests/evaluator/bl-frontend-review-remainder.test.ts`（34/34）与 Batch 5 定向 suites（7 files / 93 tests）全过
- [x] 4 项全量 L1 门禁（`lint` / `verify` / `npm test` / `next build`）全部通过

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `prisma/` | 零 schema / migration 改动 |
| `src/shared/agent-feature-version.ts` | 零协议版本改动（维持现有版本号） |
| `framework/` | 零框架文件改动 |
| `BL-FRONTEND-TECH-DEBT` 8 项 | 按 spec 延后至低优先级技术债待办（含 `F-37`/`F-22`/`F-23`/`F-12`/`F-21`/`F-28`/`F-29`/`F-31`） |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| 开放重定向与登录回落 | 仅 `/login` 校验，页面未传 `callbackUrl`，缺 Resend key 抛未捕获异常 | 全部 11 页透传校验后 `callbackUrl`，隐藏域持久化，非重定向错误回落 `?error=Configuration` |
| 统计口径与时区展示 | 硬编码 `Asia/Shanghai` 文案，rolling lookback 边界，Top-40 后先过滤 Git，模型区间无上限 | 零硬编码 `Asia/Shanghai`，本地零点下界，半开时间桶，先过滤 `gitOnly` 再 Top-20，366 天上限 |
| 空态、横滑与无障碍 | 多处空表无提示/无横滑容器、`fieldset>div>legend` 错误嵌套、缺 `role="alert"` | 全表空态行 + `overflow-x-auto` + 100 条披露 + 语义红驳回徽章 + 合规 `<fieldset><legend>` |
| Vitest 非跳过用例 | 162 files / 1901 tests（含本批 Generator +6 files） | **163 files / 1935 tests**（含 +34 Evaluator 对抗探针） |

---

## 类型检查 / CI

```text
npx vitest run tests/evaluator/bl-frontend-review-remainder.test.ts
                      -> 1 passed (34/34 tests passed, 764ms)
npx vitest run tests/shared/url.test.ts tests/server/auth-session.test.ts tests/server/daily-range.test.ts tests/server/summaries-filters.test.ts tests/server/time-buckets.test.ts tests/shared/frontend-review-fixes.test.ts tests/evaluator/bl-frontend-review-remainder.test.ts
                      -> 7 passed (93/93 tests passed, 567ms)
npm run lint          -> ✔ No ESLint warnings or errors (0 errors, 0 warnings)
npm run verify        -> prisma generate (146ms) && tsc --noEmit, exit 0
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test
                      -> Test Files: 163 passed | 75 skipped (238)
                      -> Tests:      1935 passed | 221 skipped (2156)
                      -> Duration:   20.19s
env -u AUTH_SECRET npm run build
                      -> ✓ Compiled successfully in 2.8s, 7/7 static pages, exit 0 (15s total)
```

---

## L2 实测记录

`[L2] 未执行，待用户部署后按以下清单核查`（本轮在本地隔离 Evaluator 环境执行 L1 复验，严禁 `git push` 与越界操作；且 `BACKEND_REVIEW_DB_URL` / `EVAL_PERF_INDEX_DB_URL` scratch Postgres 探针按规范以 `env -u` 跳过）：
1. **深链登录与配置错误兜底**：未登录访问 `/models/<model>?from=...&to=...` 确认跳至 `/login?callbackUrl=...`，登录后回跳原页及查询参数；
2. **首访时区同步与历史空区间**：新标签首次登录跨时区自动刷新一次后无重复 `PATCH /api/me/timezone`；历史老用户切换空 `7d` 窗口确认保留 `RangeSelector` 并可一键切回 `All`；
3. **移动端窄屏与详情页空态**：在 375px 视口抽查 `/projects/[id]`、`/devices/[id]`、`/models/[model]` 横向滚动与空表提示正常。

---

## Ops 副作用记录

本批次无数据库 ops（零迁移、零生产/测试库手动写入）。

---

## Harness 说明

本批改动经 Triad Workflow 流程（`planning` → `building` → `verifying`）完成，独立隔离 Evaluator 首轮验收全部 PASS（`fix_rounds = 0`）。依据角色边界，Evaluator 不直接修改 `progress.json` / `features.json`，由编排者依据本 signoff 与 verdict JSON 完成 `status: "done"` 与 `docs.signoff` 收口。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2]` 生产/Staging 部署后深链登录跳转、首访时区单次刷新及 375px 移动端横滑真实浏览器走查尚未执行 | low | 部署上线后按上述 L2 清单抽查 1 次 |
| S2 | `BL-FRONTEND-TECH-DEBT` 中 8 项结构性/迁移待办（`F-37`/`F-22`/`F-23`/`F-12`/`F-21`/`F-28`/`F-29`/`F-31`）已拆出至 `backlog.json`（priority: `low`） | low | 后续按独立批次节奏规划排期 |

---

## Framework Learnings

本批次无 framework learnings
