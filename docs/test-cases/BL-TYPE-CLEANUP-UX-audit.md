# BL-TYPE-CLEANUP-UX Independent Audit & Test Cases (F005 — Fix Round 1 Re-verification)

- **Batch**: `BL-TYPE-CLEANUP-UX` (Batch 9)
- **Baseline SHA**: `41be8b21f7d69d89d4309e1a5bcec93f7b05b5a8`
- **Audited HEAD**: `68354a3758887bc59b05c77faf6cc2ca8e0bc91d` (`631ab7e8` + `65b36bbd` + `5a9ee59a` + `6043e47f` + `787e0e4f` + `ba05184f` + `68354a37`)
- **Spec**: `docs/specs/BL-TYPE-CLEANUP-UX-spec.md`
- **Evaluator Probe Suite**: `tests/evaluator/bl-type-cleanup-ux.test.ts` (`11/11 PASS`, shallow-clone & CRLF-safe)
- **Overall Verdict**: **PASS** (`5/5 PASS`, `fix_round=1`, `0` blocking defects)

---

## 1. Scope & Boundary Audit (`git -c core.fileMode=false diff --name-only 41be8b21f7d69d89d4309e1a5bcec93f7b05b5a8..HEAD`)

Total changed files between `41be8b21f7d69d89d4309e1a5bcec93f7b05b5a8` and `HEAD`: `130`.

| Boundary Rule | Expected | Observed | Verdict |
|---|---|---|---|
| `prisma/**` | 0 changes | 0 files touched | PASS |
| `src/cli/**` | 0 changes | 0 files touched | PASS |
| `src/shared/agent-feature-version.ts` | Untouched (`10` / `9`) | 0 changes (`AGENT_FEATURE_VERSION = 10`, `MIN_AGENT_FEATURE_VERSION = 9`) | PASS |
| `src/shared/agent-releases.json` | Untouched (`1.8.0` / `fv=10`) | 0 changes (latest `"1.8.0"`, `agent_feature_version = 10`) | PASS |
| `framework/**` | 0 changes | 0 files touched | PASS |

---

## 2. Fix Round 1 Verification (`68354a3758887bc59b05c77faf6cc2ca8e0bc91d`)

- **DEFECT-01 Resolution**: `src/shared/client-messages.ts` now includes `"app"` in `CLIENT_MESSAGE_NAMESPACES`.
  - `pickClientMessages(enMessages)`: `43,647` -> `11,362` bytes (`73.97%` reduction, `> 50%`).
  - `pickClientMessages(zhMessages)`: `42,603` -> `11,010` bytes (`74.16%` reduction, `> 50%`).
  - `Navbar` SSR render with `brandText={getActiveRoute(routes, "/admin/pricing")}` (`"app.name"`) inside `NextIntlClientProvider` fed by `pickClientMessages(...)` resolves `>Tokenizer</p>` with zero `MISSING_MESSAGE` errors.

---

## 3. Feature-by-Feature Verification Matrix

| Feature | Verification Target | Observed Result | Verdict |
|---|---|---|---|
| `F001` | `tsconfig.json` `strictNullChecks: true`, 13 dead deps removed, ESLint CLI, legacy cleanup | `"strictNullChecks": true`; 0 dead deps in `package.json`/`package-lock.json`/`app/`/`src/`; `lint` = `eslint app src --ext .ts,.tsx --max-warnings=0`; dead legacy files removed while all 15 active `src/components/` files remain intact | PASS |
| `F002` | Dark-mode zero-FOUC & `pickClientMessages` payload + completeness | `resolveInitialTheme` + SSR `html.dark` + `suppressHydrationWarning` + static `<script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} />` + Navbar `localStorage`/`cookie` sync; `pickClientMessages` trims `73.97%` (`en`) / `74.16%` (`zh-CN`), excludes server-only namespaces, and resolves all client keys including `app.name` on non-sidebar routes | PASS |
| `F003` | `ChartA11ySummary` + all 4 ApexCharts components | Exactly 4 ApexCharts components (`app/daily-usage-chart.tsx`, `app/daily-cost-chart.tsx`, `app/daily-source-chart.tsx`, `app/devices/daily-device-cost-chart.tsx`) wire `role="region"`, localized `aria-label`, `<p class="sr-only">`, `<details>`, `<summary>`, `<table>`, `<caption class="sr-only">`, `<th scope="col">`, `<th scope="row">` across `en` and `zh-CN`, plus empty states without `<table>` | PASS |
| `F004` | `formatEnrollmentSuccessHeading`, `EnrollFlowCard`, `admin/pricing` localization & i18n parity | 1-arg `formatEnrollmentSuccessHeading` backward compatible + optional `labels`; `EnrollFlowCard`, `PricingAdminPage`, `PricingRowActions`, and `ScanButton` render cleanly in `en` (zero CJK) and `zh-CN` across empty/populated/`autoEnabled` states preserving `try/catch` & `aria-label`/`role="alert"`; `messages/{en,zh-CN}.json` 100% recursive key parity (`995` keys) and `{placeholder}` parity | PASS |
| `F005` | Boundary audit, independent probes & full L1 gates | Zero forbidden boundary edits; `tests/evaluator/bl-type-cleanup-ux.test.ts` `11/11 PASS`; all 4 full L1 gates exit `0` | PASS |

---

## 4. L1 Gate Re-Verification (Fix Round 1, `68354a37`)

| Gate | Command | Exit Code | Observed Result |
|---|---|---|---|
| Probe Suite | `npx vitest run tests/evaluator/bl-type-cleanup-ux.test.ts` | `0` | `11 passed (11)` |
| Lint | `npm run lint` | `0` | `eslint app src --ext .ts,.tsx --max-warnings=0`: 0 warnings, 0 errors |
| Verify | `npm run verify` | `0` | `prisma generate && tsc --noEmit` (`strictNullChecks: true`): 0 errors |
| Full Test Suite | `env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test` | `0` | `175 passed \| 75 skipped (250)` files, `2064 passed \| 221 skipped (2285)` tests |
| Production Build | `env -u AUTH_SECRET npm run build` | `0` | `prisma generate && next build`: compiled cleanly, `7/7` static pages + dynamic routes |
