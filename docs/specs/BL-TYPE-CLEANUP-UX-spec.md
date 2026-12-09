# BL-TYPE-CLEANUP-UX Spec — 全仓 `strictNullChecks: true`、死依赖与死文件清理、暗色防闪烁与前端无障碍/i18n 收尾

> **批次 ID**：`BL-TYPE-CLEANUP-UX`  
> **基准提交（BASE_SHA）**：`41be8b21f7d69d89d4309e1a5bcec93f7b05b5a8`  
> **参考来源**：[frontend-code-review-2026-08-10.md](file:///Users/yixingzhou/project/tokenizer/docs/test-reports/frontend-code-review-2026-08-10.md)、[backlog.json](file:///Users/yixingzhou/project/tokenizer/backlog.json)

---

## 1. 目标与范围

本批次聚焦零数据库迁移的前端/全仓工程质量收尾（`F-22`、`F-21` 余项、`F-28`、`enroll-flow-card` 与 `admin/pricing` 双语 i18n）：

1. **F001（构建、依赖与类型收紧）**：
   - 清退 13 个零引用 Horizon UI 模板死依赖：`@chakra-ui/hooks`、`@chakra-ui/modal`、`@chakra-ui/popover`、`@chakra-ui/portal`、`@chakra-ui/system`、`@chakra-ui/tooltip`、`@emotion/react`、`@emotion/styled`、`@tanstack/react-table`、`framer-motion`、`react-calendar`、`react-custom-scrollbars-2`、`recharts`。
   - 删除零引用 legacy 模板组件及样式目录（保留实际仍在使用的 `src/components/footer/FooterAdmin.tsx`、`src/components/link/NavLink.tsx`、`src/components/navbar/`、`src/components/rtl/RTL.tsx`、`src/components/scrollbar/Scrollbar.tsx`、`src/components/sidebar/`；清理无用 `MiniCalendar`、`AppWrappers`、未使用 icon/card/menu/charts/fields/separator/dataDisplay/rtl/components 以及 `src/styles/MiniCalendar.css`、`src/styles/Contact.css`），同步更新 `tests/shared/web-perf-resilience.test.ts` 中对 `MiniCalendar.css` 已删除的断言。
   - 将 `package.json` `lint` 脚本从已弃用的 `next lint` 迁移为 `eslint app src --ext .ts,.tsx --max-warnings=0`。
   - 修复全仓 23 处 `tsc --noEmit --strictNullChecks` 报错（5 个生产文件 + 8 个测试文件），并在 `tsconfig.json` 中正式开启 `"strictNullChecks": true`。
2. **F002（F-21 余项：暗色防闪烁与 Client Messages 按需裁剪）**：
   - 新增 [src/shared/theme.ts](file:///Users/yixingzhou/project/tokenizer/src/shared/theme.ts)，定义主题 Cookie 名称（`tokenizer_theme`）、`localStorage` 键名（`darkmode`）、服务端 Cookie 读取/解析函数 `resolveInitialTheme`、以及零 FOUC 的内联引导脚本 `THEME_BOOTSTRAP_SCRIPT`（优先 `localStorage.darkmode`，回退 cookie，并写入 `document.documentElement.classList`）。
   - 在 [app/layout.tsx](file:///Users/yixingzhou/project/tokenizer/app/layout.tsx) 服务端读取 `cookies()` 决定 `<html lang={locale} className={initialTheme === "dark" ? "dark" : undefined} suppressHydrationWarning>`，并在 `<head>` 注入 `<script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} />`。
   - 在 [src/components/navbar/index.tsx](file:///Users/yixingzhou/project/tokenizer/src/components/navbar/index.tsx) 切换暗色时同步写 `localStorage("darkmode")` 与 `tokenizer_theme` Cookie（`path=/; max-age=31536000; SameSite=Lax`），并在客户端挂载后从 DOM `.dark` / `localStorage` 同步状态；同时补全 Navbar 中剩余硬编码中文（`deviceSettings`、`admin`、`pricing`、`signOut`、`signIn`）的双语键。
   - 新增 [src/shared/client-messages.ts](file:///Users/yixingzhou/project/tokenizer/src/shared/client-messages.ts)，导出 `pickClientMessages(messages)`，仅向 `NextIntlClientProvider` 下发 `"use client"` 组件实际消费的命名空间与子键，消除 Server-only 大段文案（`home`、`events`、`project`、`device`、`login`、`subscription`、`harness.detail` 等）的序列化体积开销（目标裁剪 >50%）。
3. **F003（F-28：图表无障碍摘要与可展开数据表）**：
   - 新增 [app/_components/chart-a11y-summary.tsx](file:///Users/yixingzhou/project/tokenizer/app/_components/chart-a11y-summary.tsx) 可复用组件，提供视觉隐藏或可展开 `<details>` 表格视图（含语义 `<table>`、`<caption>`、`<th scope="col">`、`<tbody>`）以及摘要文本，满足屏幕阅读器与键盘无障碍访问。
   - 接入全部 4 个 ApexCharts 图表组件：`app/daily-usage-chart.tsx`、`app/daily-cost-chart.tsx`、`app/daily-source-chart.tsx`、`app/devices/daily-device-cost-chart.tsx`，为其图表面板补充 `role="region"` 与 `aria-label` 并渲染 `ChartA11ySummary`（空态同样保持语义完整）。
   - 在 `messages/en.json` 与 `messages/zh-CN.json` 的 `chart.a11y` 下补齐对称双语文案。
4. **F004（`EnrollFlowCard` 与 `admin/pricing` 全量双语 i18n + 全量 L1）**：
   - 修改 [src/shared/enrollment-status.ts](file:///Users/yixingzhou/project/tokenizer/src/shared/enrollment-status.ts) 的 `formatEnrollmentSuccessHeading`，在保持单参数默认向后兼容行为（`"已连接:..."` / `"新设备已连接"`）的前提下，支持可选第二参数 `labels?: { connectedPrefix?: string; newDeviceConnected?: string }`。
   - 将 [app/_components/enroll-flow-card.tsx](file:///Users/yixingzhou/project/tokenizer/app/_components/enroll-flow-card.tsx)、[app/admin/pricing/page.tsx](file:///Users/yixingzhou/project/tokenizer/app/admin/pricing/page.tsx)、[app/admin/pricing/pricing-actions.tsx](file:///Users/yixingzhou/project/tokenizer/app/admin/pricing/pricing-actions.tsx) 内所有面向用户的硬编码中文全部抽离至 `messages/{en,zh-CN}.json`（`enrollFlow.*` 与 `admin.pricing.*` 保持 100% 键结构对称）。
   - 新增单元与 SSR 集成测试（`tests/shared/client-messages-and-theme.test.ts`、`tests/shared/chart-a11y.test.ts`、`tests/shared/i18n-enroll-pricing.test.ts`），验证 `en`/`zh-CN` 键全量对称、所有 `"use client"` 组件 `useTranslations` 命名空间被 `pickClientMessages` 完整覆盖、暗色 SSR 与无障碍表格输出正确，并跑通全部 4 项 L1 门禁。
5. **F005（独立 Evaluator 审核与探针）**：
   - 独立隔离 Evaluator 核查边界不越界，验证 `strictNullChecks: true`、死依赖与 ESLint CLI 迁移、暗色无闪烁、`pickClientMessages` 体积裁剪及全量 client 键覆盖、4 图表 SSR 无障碍表格、`enrollFlow` / `admin.pricing` 双语 SSR 与 `en`/`zh-CN` 对称性，编写 `tests/evaluator/bl-type-cleanup-ux.test.ts`（shallow-clone 与 CRLF 安全），复验全量 L1 并产出现场 audit / verdict / signoff 文档。

---

## 2. 硬边界与不变式

- **零数据库改动**：严禁修改 `prisma/` 下任何 schema 或迁移文件。
- **零 CLI / 特性版本 / 框架修改**：严禁修改 `src/cli/`、`src/shared/agent-feature-version.ts`（保持 `fv=10`, `MIN=9`）、`src/shared/agent-releases.json`（保持 `1.8.0`）以及 `framework/`。
- **严禁 `git push`**：本批次纯本地完成，所有改动停留在本地 `main`。
- **精确暂存与 CRLF/Shallow-Clone 安全**：永远使用 `git -c core.fileMode=false add <exact files>`；所有读文件的测试规范化 `.replace(/\r\n/g, "\n")` 且不依赖深层 git 历史。
