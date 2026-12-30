# BL-GROK-OIDC-QUOTA-COMPAT Signoff 2026-12-30

> 状态：**已通过独立 Evaluator 验收（PASS，fix_rounds=0）** — `progress.json` status=`done`
> 触发：修正 `diagnose grok-build` 对 Cursor OIDC 会话的误报，为 `cursorProvider` 增加 `$GROK_HOME/auth.json` `cursor::session` 只读兜底与 `GetPlanInfo` 套餐名补齐，同时保持 `readGrokAuthFile` 拒绝 `cursor::session` / `auth_mode=oidc`。

---

## 变更背景

本机统一 agent-host 场景下，`$GROK_HOME/auth.json` 可能仅包含 `cursor::session`（Cursor OIDC 会话）而无 xAI OAuth 凭据。该凭据对 `cli-chat-proxy.grok.com` 返回 401，但对 `api2.cursor.sh` 的 `GetCurrentPeriodUsage` 与 `GetPlanInfo` 有效。此前 `diagnose grok-build` 会误报为 `api_key only`，且 `cursorProvider` 在 `~/.cursor/auth.json` / `state.vscdb` 缺失或过期时不会只读回落至 `$GROK_HOME/auth.json`，也未补齐缺失的套餐标签与合并标记。

---

## 变更功能清单

### F001：修正 diagnose grok-build 对 Cursor OIDC 会话的 auth.json 状态识别

**Executor：** generator
**判定：** PASS

**文件：**
- `src/parsers/grok-build.ts`（修改，lines 598-606）

**改动：**
`summarizeGrokAuthStatus` 在原有 xAI OAuth 与 flat OAuth 判定之后、兜底 `api_key only` 之前，识别非 `xai-` 前缀 token 的 `cursor::session` 或 `auth_mode === "oidc"` 且 `oidc_issuer` 含 `"cursor"` 的条目，返回 `"cursor oidc session (quota tracked via cursor provider)"`，不输出 token/email/user_id。

**验收证据：**
- `src/quota/grok-build.ts` 未在 diff 中出现，`readGrokAuthFile` 保持 lines 146-149 / 159-160 的严格 OAuth 过滤，继续拒绝 `cursor::session` 与 `auth_mode: "oidc"`。
- 临时目录探针验证：`xai-` 前缀 token 的 `cursor::session` 仍报 `present (no oauth session; api_key only)`；非 `cursor::session` 键配合 `auth_mode: "oidc"` + `oidc_issuer: "https://authentication.cursor.sh"` 正确返回目标文案且不泄露 email；xAI OAuth / flat OAuth / `xai::api_key` 判定不变。
- 本机只读脱敏核验：`diagnoseGrokBuild(home)` 输出 `auth.json status: cursor oidc session (quota tracked via cursor provider)`，`readGrokAuthFile(home) === null`。
- 低风险记账见 Soft-watch `S1`、`S2`。

---

### F002：为 cursorProvider 增加 cursor::session 只读兜底与 GetPlanInfo 套餐名补齐

**Executor：** generator
**判定：** PASS

**文件：**
- `src/quota/cursor.ts`（修改，+172 lines）

**改动：**
- `readCursorAuth` 新增可选 `nowMs` 注入、`decodeJwtMeta` 与 `isTokenExpired`，保留 `~/.cursor/auth.json` 与 Cursor IDE `state.vscdb` 优先；当首选缺失或 JWT 已过期时只读兜底 `$GROK_HOME/auth.json` 的 `cursor::session`（忽略 `xai-` key 与 `auth_mode === "api_key"`，不调用 `refresh_token`），并在同 JWT `sub` 的过期首选存在时复用其 `accountKey` / `planHint` 防止卡片分裂，不同 `sub` 则独立取值。
- `createCursorProvider` 在 `GetCurrentPeriodUsage` 返回有效快照且缺少 `planName` / `plan_name` / `planHint` 时容错 POST `GetPlanInfo`，将 `planInfo.planName` 与布尔 `isMerged === true` 合并入 `plan` 快照；失败静默降级不影响主快照且不泄露 token。

**验收证据：**
- 静态安全 grep 确认 `src/quota/cursor.ts` 与 `src/quota/grok-build.ts` 零 `child_process` / `execFile` / `execSync` / `spawn` / `find-generic-password` / `writeFile` / `appendFile` / `unlink` 调用，`refresh_token` 仅出现在注释中。
- 独立临时目录探针（全部通过）：
  - `xai-` key 与 `auth_mode: "api_key"` 在 `cursor::session` 中被拒绝；
  - 过期 `~/.cursor/auth.json` + 有效 `state.vscdb` 时 `state.vscdb` 优先胜出；
  - 过期 `state.vscdb` + 同 `sub` 有效 `cursor::session` 时保留 `accountKey` 与 `planHint`；
  - `~/.cursor/auth.json` 与 `cursor::session` 均过期时保留首个过期首选；
  - 过去时间的 `expires_at` 覆盖未来 JWT `exp`；
  - 损坏 base64 / 非对象 JSON JWT payload / 损坏 `auth.json` 均安全处理；
  - `GetPlanInfo` 返回 non-200、缺失 `planInfo`、`isMerged: false` 或抛出含秘密 token 异常时均不影响主快照且零泄露；
  - `GetCurrentPeriodUsage` 已含 `planName` 或 `plan_name` 时跳过 `GetPlanInfo`（仅发起 1 次请求）；空 usage 返回 `unavailable` 且跳过 `GetPlanInfo`；
  - `auth_mode` 缺省 + `access_token` 字段 + `GROK_HOME` 覆盖可读；`win32` + `APPDATA` 路径兼容。
- 本机只读脱敏核验（两份 `auth.json` 读前后 `mtimeMs` 未变，未输出任何 token/key/email/user_id）：
  - `readCursorAuth`: `{ found: true, accountKey: "default", tokenLen: 572, hasPlanHint: false }`
  - `createCursorProvider.fetch`: `errorCode: null`, `snapshotCount: 3`, `accountKey: "default"`：
    - `plan` (`unit: "label"`): `rawJson: { label: "Premium", isMerged: true }`
    - `plan_included` (`unit: "percent"`): `utilization: 0.108776`, `resetsAt: "2027-01-05T09:37:56.039Z"`, `rawJson: { limit_window_seconds: 604800 }`
    - `plan_auto` (`unit: "percent"`): `utilization: 0.108776`, `resetsAt: "2027-01-05T09:37:56.039Z"`, `rawJson: { limit_window_seconds: 604800 }`

---

### F003：补齐全部三项改动及 grok-build 拒绝回归的单元测试

**Executor：** generator
**判定：** PASS

**文件：**
- `tests/parsers/grok-build.test.ts`（修改，+26 lines）
- `tests/quota/cursor.test.ts`（修改，+174 lines）

**改动：**
- `tests/parsers/grok-build.test.ts` 新增 `cursor::session` OIDC 诊断与脱敏用例。
- `tests/quota/cursor.test.ts` 新增 `GROK_HOME` 只读兜底、`readGrokAuthFile` 拒绝回归、`auth_mode: "api_key"` 忽略、优先级、过期同 `sub` 保留 `accountKey`/`planHint`、不同 `sub` 隔离、`GetPlanInfo` 补齐 `planName`+`isMerged` 与抛错降级用例。

**验收证据：**
- 定向测试 `tests/parsers/grok-build.test.ts`（7/7）、`tests/quota/cursor.test.ts`（8/8）、`tests/quota/grok-build.test.ts`（6/6）、`tests/evaluator/bl-grok-support.test.ts`（14/14）全部通过。
- 轻微测试断言覆盖补充见 Soft-watch `S4`。

---

### F004：独立 Evaluator 验收（零 push）

**Executor：** evaluator
**判定：** PASS

隔离上下文 Evaluator 独立完成 diff 审计、静态安全扫描、verify/lint/定向与全量测试、13 项临时目录边缘断言 + 1 项诊断观察、本机 `~/.grok/auth.json` 与 `~/.cursor/auth.json` 严格脱敏只读核验，并落盘 verdict JSON 与本签收报告（零产品/测试代码修改、零 commit、零 push、零 `~/.grok/` / `~/.cursor/` / `~/.tokenizer/` 写入）。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `src/quota/grok-build.ts` | 严格维持拒绝 `cursor::session` / `auth_mode: "oidc"`，未修改 |
| `prisma/` / `app/` / 配置文件 | 本批次为 CLI 配额与诊断兼容改动，不涉及服务端路由、Schema 或部署配置 |
| `src/shared/agent-feature-version.ts` | 未涉及能力版本变更，按仓库规则不动 |
| `pathCacheKey`（Windows 兼容） | 前序 commit `48da26eb` 已修测试断言；本批未改动相关路径键逻辑 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| `diagnose grok-build` 对 `cursor::session` 的状态文案 | `present (no oauth session; api_key only)` | `cursor oidc session (quota tracked via cursor provider)` |
| `readGrokAuthFile` 对 `cursor::session` / `oidc` | 返回 `null` | 保持返回 `null` |
| `cursorProvider` 在首选缺失/过期时的凭证来源 | 无兜底 | 只读兜底 `$GROK_HOME/auth.json` `cursor::session`（同 `sub` 保留 `accountKey` / `planHint`） |
| `cursorProvider` 在 usage 缺套餐名时 | 无 `plan` 快照 | 容错调用 `GetPlanInfo` 补齐 `label` 与 `isMerged: true` |

---

## 类型检查 / CI

```
npm run verify  -> exit 0 (Prisma Client v5.22.0 + tsc --noEmit passed)
npm run lint    -> exit 0 (eslint app src --ext .ts,.tsx --max-warnings=0; 0 errors, 0 warnings)
targeted vitest -> 4 passed (4) files; 35 passed (35) tests (625ms)
  - tests/parsers/grok-build.test.ts (7)
  - tests/quota/cursor.test.ts (8)
  - tests/quota/grok-build.test.ts (6)
  - tests/evaluator/bl-grok-support.test.ts (14)
npm run test    -> exit 0 (185 passed | 75 skipped (260) files; 2119 passed | 222 skipped (2341) tests; 14.77s)
git push / CI   -> N/A（本批按要求零 commit / 零 push，待用户决定提交时机）
```

---

## L2 实测记录

| 项 | 证据 |
|---|---|
| Staging git_sha == main HEAD | N/A（本批零 push / 无服务端部署改动） |
| 本机真实凭证只读核验 | `diagnoseGrokBuild(home)` 返回 `cursor oidc session (quota tracked via cursor provider)`；`readGrokAuthFile(home) === null`；`readCursorAuth` 返回 `found=true, accountKey="default", tokenLen=572, hasPlanHint=false`；两份 `auth.json` 的 `mtimeMs` 读前后完全一致 |
| 真实 Cursor API 只读调用 | `createCursorProvider({ homeDir: home }).fetch()` 返回 3 条快照（`plan: { label: "Premium", isMerged: true }`，`plan_included: 0.108776`，`plan_auto: 0.108776`，`errorCode: null`） |
| 脱敏与零泄露 | 全程未打印、未写入任何 raw token / key / `accessToken` / `refresh_token` / email / `user_id` |

---

## Ops 副作用记录

本批次无数据库 ops，无 `~/.grok/`、`~/.cursor/`、`~/.tokenizer/` 写入操作，无 `refresh_token` 调用，无 commit 或 push。

---

## Harness 说明

本批改动经 Harness 状态机流程（planning → building → verifying → done，首轮 `fix_rounds=0`）完成验收；四条首轮签收条件均满足（Acceptance 全 PASS、L1+本机只读 L2 全 PASS、所有 Soft-watch 均已明文记账处置方案）。`progress.json` 已置 `status: "done"`，`docs.signoff` 已填入本报告路径。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `src/parsers/grok-build.ts:598-605` `summarizeGrokAuthStatus` 在 `k === "cursor::session"` 分支未检查 `mode !== "api_key"`，若人为写入 `auth_mode: "api_key"` 且非 `xai-` 前缀 key 的 `cursor::session`，诊断会误报为 Cursor OIDC 会话（而 `readCursorAuth` 会拒绝）。真实 Grok API key 均以 `xai-` 开头且已被拒绝。 | low | 下次触及 `src/parsers/grok-build.ts` 时顺手补齐 `mode !== "api_key"`，与 `src/quota/cursor.ts:245` 对齐 |
| S2 | `src/parsers/grok-build.ts:604` 与 `src/quota/cursor.ts:246` 使用 `issuer?.includes("cursor")` 子串匹配，理论上会匹配路径/参数中含 `cursor` 的非 Cursor URL（仅限本机 `auth.json`）。 | low | 未来做 auth 加固时改为 `new URL(issuer).hostname` 判定 |
| S3 | `src/quota/cursor.ts:56-65, 259, 495-498` 中 `isTokenExpired` 在 `explicitExpiresAt` 可解析时优先于 JWT `exp`，且同 `sub` 过期首选携带 `planHint` 时 `hasPlanName=true` 会跳过 `GetPlanInfo`（沿用旧 `planHint` 直至首选刷新）。 | low | 按当前设计接受；仅当实际观察到陈旧 `expires_at` 或升级套餐名滞后时再调整 |
| S4 | `tests/quota/cursor.test.ts:104-115` 注释提及拒绝 `xai-` key 但测试体仅构造 `auth_mode: "api_key"` + `grokJwt`；lines 356-375 对 `GetPlanInfo` 降级仅测了抛错场景，未覆盖 non-200 / 缺失 `planInfo` / `isMerged: false` / 已有 `planName` 跳过（上述路径均已由本次 Evaluator 临时目录探针独立验证通过）。 | low | 下次修改 `tests/quota/cursor.test.ts` 时顺手补齐对应单测断言 |

---

## Framework Learnings

本批次无 framework learnings。
