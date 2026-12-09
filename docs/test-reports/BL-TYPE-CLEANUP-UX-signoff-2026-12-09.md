# BL-TYPE-CLEANUP-UX Signoff 2026-12-09

> 状态：**Evaluator 独立验收全部 PASS（5/5，`fix_round=1`，0 阻塞缺陷）**
> 触发：`BL-TYPE-CLEANUP-UX`（Batch 9）完成 Fix Round 1（`68354a3758887bc59b05c77faf6cc2ca8e0bc91d`）进入复验，独立 Evaluator 完成边界审计、F001–F005 实测、对抗探针复跑与全量 L1 门禁复验。

---

## 变更背景

本批次为全仓类型收紧与前端工程质量收尾（零数据库变更）：
1. **F001**：清退 13 个零引用 Horizon UI 模板死依赖与无用模板组件/CSS，将 `lint` 从已弃用的 `next lint` 迁移为 `eslint app src --ext .ts,.tsx --max-warnings=0`，修复全仓 `strictNullChecks` 报错并在 `tsconfig.json` 启用 `"strictNullChecks": true`。
2. **F002**：补齐 `F-21` 暗色首屏防闪烁（`tokenizer_theme` Cookie + SSR `html.dark` + 静态 `<head>` 引导脚本 + Navbar 双同步）与 `pickClientMessages` 按需裁剪 `NextIntlClientProvider` 载荷；Fix Round 1 补回 `"app"` 命名空间以覆盖非侧边栏路由的 `Navbar` 标题回退键 `"app.name"`。
3. **F003**：补齐 `F-28` 可访问图表摘要与可展开语义 `<details><table>`（`ChartA11ySummary` 接入全部 4 个 ApexCharts 图表）。
4. **F004**：抽离 `EnrollFlowCard` 与 `/admin/pricing` 全量双语文案并保持 `messages/en.json` 与 `messages/zh-CN.json` 100% 键对称。

---

## 变更功能清单

### F001：清理 13 个零引用模板依赖与无用组件、迁移 ESLint CLI 并启用 strictNullChecks

**Executor：** generator

**验收结论：** **PASS**
- `tsconfig.json` 已开启 `"strictNullChecks": true`，`npm run verify`（`prisma generate && tsc --noEmit`）0 错误通过。
- 13 个死依赖在 `package.json`、`package-lock.json` 与 `app/` / `src/` 中零残留。
- `package.json` `scripts.lint` 为 `eslint app src --ext .ts,.tsx --max-warnings=0`，`npm run lint` 0 warnings / 0 errors。
- `src/AppWrappers.tsx`、`src/styles/MiniCalendar.css`、`src/styles/Contact.css`、`FooterAuthDefault.tsx`、`MiniCalendar.tsx`、`Scrollbar.tsx` 等死模板文件已移除，15 个在用 `src/components/` 文件保留并正常构建。

### F002：F-21 暗色首屏防闪烁与 Client Messages 按需裁剪

**Executor：** generator

**验收结论：** **PASS**（Fix Round 1 `68354a37` 修复后复验通过）
- 暗色防闪烁链路（`src/shared/theme.ts`、`app/layout.tsx`、`src/components/navbar/index.tsx`）实测通过，保留 `aria-label="User menu"` 与 `>登录<`。
- `src/shared/client-messages.ts` 已包含 `"app"` 命名空间：`pickClientMessages` 将 `en` 载荷裁剪 `73.97%`（`43,647 -> 11,362` B）、`zh-CN` 裁剪 `74.16%`（`42,603 -> 11,010` B），剔除 Server-only 命名空间，且在 `/admin/pricing` 等非侧边栏路由上正确将 `Navbar` `brandText`（`"app.name"`）解析为 `"Tokenizer"`，零 `MISSING_MESSAGE`。

### F003：F-28 四个 ApexCharts 图表无障碍区域、摘要与可展开数据表

**Executor：** generator

**验收结论：** **PASS** — `app/_components/chart-a11y-summary.tsx` 已接入全仓全部 4 个 ApexCharts 图表（`DailyUsageChart`、`DailyCostChart`、`DailySourceChart`、`DailyDeviceCostChart`），中英文 SSR 均输出 `role="region"`、`aria-label`、`<p class="sr-only">`、`<details>`/`<summary>` 与语义 `<table>`（含 `<caption class="sr-only">`、`<th scope="col">`、`<th scope="row">`），空数据态保留区域与摘要且不渲染空表。

### F004：EnrollFlowCard 与 admin/pricing 全量双语 i18n、全量键对称及 L1 门禁移交

**Executor：** generator

**验收结论：** **PASS** — `formatEnrollmentSuccessHeading` 保留单参数向后兼容并支持可选 `labels`；`EnrollFlowCard`、`PricingAdminPage`、`PricingRowActions`、`ScanButton` 中英文 SSR 全绿且英文零 CJK 泄漏，保留 `try/catch` 与 `aria-label`/`role="alert"` 契约；`messages/en.json` 与 `messages/zh-CN.json` 995 键 100% 递归与占位符对称。

### F005：独立 Evaluator 边界核查、对抗探针与全量 L1 复验收口

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-type-cleanup-ux.test.ts`（新增，shallow-clone & CRLF-safe，11/11 PASS）
- `docs/test-cases/BL-TYPE-CLEANUP-UX-audit.md`（更新）
- `docs/test-reports/BL-TYPE-CLEANUP-UX-verdict-2026-12-09.json`（更新，schema 校验通过）
- `docs/test-reports/BL-TYPE-CLEANUP-UX-signoff-2026-12-09.md`（更新）

**验收结论：** **PASS** — 边界审计零越界；对抗探针与全部 4 项全量 L1 门禁全部通过；纯本地交付未执行 `git push`。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `prisma/**` | 0 文件改动 |
| `src/cli/**` | 0 文件改动 |
| `src/shared/agent-feature-version.ts` | 保持 `AGENT_FEATURE_VERSION = 10`、`MIN_AGENT_FEATURE_VERSION = 9` |
| `src/shared/agent-releases.json` | 保持最新发行 `"1.8.0"`（`agent_feature_version = 10`） |
| `framework/**` | 0 文件改动 |

---

## 类型检查 / CI / L1 全量复验

```text
npx vitest run tests/evaluator/bl-type-cleanup-ux.test.ts          -> exit 0 (11 passed (11))
npm run lint                                                       -> exit 0 (eslint app src --ext .ts,.tsx --max-warnings=0: 0 warnings, 0 errors)
npm run verify                                                     -> exit 0 (prisma generate && tsc --noEmit)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test    -> exit 0 (175 passed | 75 skipped (250) files, 2064 passed | 221 skipped (2285) tests)
env -u AUTH_SECRET npm run build                                   -> exit 0 (prisma generate && next build, 7/7 static pages + dynamic routes)
```

---

## L2 实测记录

| 项 | 证据 |
|---|---|
| 生产/Staging L2 | `[L2]` 本批次纯本地 L1 验收，未执行 `git push` 或生产/Staging 部署（按项目规则 push `main` 由用户在收口后手动决定）。 |

---

## Ops 副作用记录

本批次无数据库变更或 SQL ops。

---

## Soft-watch

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `Navbar` 首次挂载 `useEffect` 在 `localStorage("darkmode")` 为 `null` 时使用 `domDark \|\| prefersDark`，若仅存在 `tokenizer_theme=light` Cookie 而无 `localStorage` 且系统偏好暗色，挂载后会以系统偏好为准（通过 UI 切换会同时写入 `localStorage` 与 Cookie） | low | 非阻塞；可在后续 UI 清理中改为先检查 cookie 或信任 bootstrap script 设置的 `domDark` |
| S2 | 规格文档 §1.1 括号示例曾写保留 `FooterAdmin.tsx`/`RTL.tsx`/`Scrollbar.tsx`，实际仓库对应在用页脚为 `src/components/footer/Footer.tsx`，而 `Scrollbar.tsx` 依赖已删除的 `react-custom-scrollbars-2` 且仅被死文件引用，故移除合理 | low | 仅文档措辞差异，不影响产品与测试 |

---

## Framework Learnings

- **新规律**：验证 `next-intl` 客户端消息裁剪（`pickClientMessages`）覆盖度时，不能只用正则扫描组件文件中的字面量 `t("...")` 调用，必须结合 `NextIntlClientProvider` + `onError` 运行时渲染带动态键（如 `Navbar` 的 `t(getActiveRoute(routes, pathname))`）的壳层组件。
