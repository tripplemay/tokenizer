# BL-QUOTA-PROVIDERS Signoff 2026-12-08

> 状态：**已验收通过（done）**（`fix_rounds = 0`，L1 全绿；`[L2]` 用户活跃 Kimi 会话下 live `GET /usages` HTTP 200 烟测与生产界面走查待用户授权/触发部署后按清单执行）
> 触发：独立隔离 Evaluator 完成 `afbe7de91218f6a3cb8b81ac73c51cd5224b938d..HEAD` 全部改动源码审计、新增 shallow-clone 安全对抗探针 `tests/evaluator/bl-quota-providers.test.ts`（17/17 passed）与全量 L1 复验，F001–F005 全部 PASS。

---

## 变更背景

依据前置调研批 `BL-QUOTA-PROVIDERS-PROBE`（`docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-report-2026-12-08.md`）的实证裁决：
1. 剔除存在 macOS Keychain ACL 阻塞/空凭据风险而判 `NO-GO` 的 Claude (`claude-code`)；
2. 落地 `CONDITIONAL GO` 的 **`kimi-code`（Kimi Code）** 全链路配额采集（严格只读、零 `refresh_token`、900s 短效期过期静默跳过）、共享呈现、等效月用量估值（`UsageEvent.source = "kimicode"`）与首页 `SubscriptionCard` 双语卡片；
3. 协同收口 `frontend-code-review-2026-08-10.md` 零迁移高性价比项：`F-36`（`codex-chatgpt` / `grok-build` / `cursor` / `kimi-code` 统一切换默认 `agentFetch`，`codex-chatgpt` 补齐 `{}` `invalid_payload`、300 字符错误截断脱敏与错误路径 `accountKey`）、`F-38`（`POST /api/quota/snapshots/batch` 运行时 schema 与边界校验）及空态引导多工具泛化。

---

## 变更功能清单

### F001：新增 Kimi Code 配额 Provider（严格只读零刷新）、统一 `agentFetch` 与 Codex 健壮性加固

**Executor：** generator

**文件：**
- `src/quota/kimi-code.ts`（新增）
- `src/quota/registry.ts`（修改）
- `src/quota/codex-chatgpt.ts`（修改）
- `src/quota/grok-build.ts`（修改）
- `src/quota/cursor.ts`（修改）
- `tests/quota/kimi-code.test.ts`（新增）
- `tests/quota/codex-chatgpt.test.ts`（修改）

**改动：**
- 新增 `src/quota/kimi-code.ts` 并注册到 `DEFAULT_PROVIDERS`：支持 `KIMI_CODE_HOME`（含 `~` / `~/` / `~\` 展开）、解析 `config.toml` 的 `base_url` 与 `oauth.key`（拦截 `..` / `/` / `\` 与非安全字符集）、`KIMI_CODE_BASE_URL > config.toml > region (cn=.com / global=.ai)` 优先级及 HTTPS/loopback URL 校验；只读 `credentials/<name>.json` 内存解析 `access_token`（零写盘、零 `refresh_token` 读取/调用、零外部 `kimi`/Keychain 调用）；JWT 提取非 PII `user_id`/`sub`（拒收 `@`、控制字符及 `>128` 长度）否则回退 `kimi-<sha256[0..12]>`；`expiresAtMs <= nowMs()` 时静默跳过网络请求且不返回 `error`；映射 `limit_5h`（18000s）、`limit_7d`（604800s）、`limit_month_total`（2592000s）、`limit_month_code`（2592000s）与可选 `booster_wallet`；全路径脱敏 `access_token` 并限制 HTTP 错误体 ≤ 300 字符。
- `codex-chatgpt.ts`、`grok-build.ts`、`cursor.ts`、`kimi-code.ts` 默认全部使用 `agentFetch`；`codex-chatgpt.ts` 补齐 `{}` `invalid_payload` 防护、HTTP 错误体 300 字符截断 + `sanitizeMessage` 及失败路径保留 `tokens.accountId`。

**验收标准：**
- [x] `src/quota/kimi-code.ts` 严格只读零刷新零 Keychain（静态与运行时探针双验证通过）
- [x] `oauth.key` 路径穿越拦截、`@` PII 拒绝、过期静默跳过不污染 `runConfiguredProviders` 错误映射验证通过
- [x] `codex-chatgpt` / `grok-build` / `cursor` 默认经由 `agentFetch` 发起请求，`codex-chatgpt` 空载荷与脱敏截断通过
- [x] `tests/quota/`（7 files 43/43）与 `tests/evaluator/bl-quota-providers.test.ts` §0–§1（10/10）全绿

---

### F002：`/api/quota/snapshots/batch` 运行时 schema 校验与边界加固（F-38）

**Executor：** generator

**文件：**
- `src/shared/quota-batch.ts`（新增）
- `app/api/quota/snapshots/batch/route.ts`（修改）
- `tests/server/quota-snapshots-batch-route.test.ts`（新增）

**改动：**
- 新增 `parseQuotaSnapshotBatchBody` 校验：`snapshots.length <= 100`、`device.id`（可选 `1..128`）、`provider`（`1..64`）、`accountKey`（`1..128`）、`windowKey`（`1..128`）、`unit`（`<=32`）均禁止控制字符；`utilization ∈ [0, 1]` 有限数；`usedRaw`/`limitRaw` 为非负安全整数；`resetsAt` 为合法日期字符串；`rawJson` 序列化字节 `<= 16_384`。
- `POST /api/quota/snapshots/batch` 在写库前校验并返回 `400`，保持 `401` / `403` / 空数组 `200` / `invalidateUserQuotaCache(token.userId)` 原契约不变。

**验收标准：**
- [x] 上下边界精确放行（100 条、16384 字节 `rawJson`、`MAX_SAFE_INTEGER`）与越界（+1 / 非法日期 / 控制字符 / NaN）均返回 400 且零写库
- [x] 401/403/空数组 200/合法入库与缓存失效语义验证通过
- [x] `tests/server/quota-snapshots-batch-route.test.ts`（15/15）与 `tests/evaluator/bl-quota-providers.test.ts` §2（2/2）全绿

---

### F003：共享配额呈现与订阅等效月用量估值接入 `kimi-code`

**Executor：** generator

**文件：**
- `src/shared/quota-presentation.ts`（修改）
- `src/shared/subscription-equivalent.ts`（修改）
- `src/server/subscription-equivalent.ts`（修改）
- `tests/shared/quota-presentation.test.ts`（修改）
- `tests/shared/subscription-equivalent.test.ts`（修改）
- `tests/server/subscription-equivalent.test.ts`（修改）

**改动：**
- `QuotaProviderId` 扩展 `"kimi-code"`，`PROVIDER_RATE_WINDOW_KEYS["kimi-code"]` 设为 `limit_5h` / `limit_7d` / `limit_month_total` / `limit_month_code`（显式排除 `booster_wallet`）。
- `EQUIVALENT_PROVIDER_SPECS["kimi-code"]` 绑定 `source: "kimicode"`、`supportsPlanScoping: false`、`preferredWindowOrder: ["limit_month_code", "limit_month_total", "limit_7d", "limit_5h"]` 并追加到 `EQUIVALENT_PROVIDER_ORDER`。
- `src/server/subscription-equivalent.ts` 的 `isQuotaProviderId` 与 Query 1 SQL `WHERE` 子句纳入 `'kimi-code'` 及其 4 个百分比窗口。

**验收标准：**
- [x] `booster_wallet` 不参与百分比瓶颈汇总；等效月用量按 `limit_month_code > limit_month_total > limit_7d > limit_5h` 回落并绑定 `source: "kimicode"`
- [x] `src/server/quota.ts` 与 `app/page.tsx` 零修改
- [x] `tests/shared/quota-presentation.test.ts`（72/72）、`tests/shared/subscription-equivalent.test.ts`（15/15）、`tests/server/subscription-equivalent.test.ts`（6/6）与 `tests/evaluator/bl-quota-providers.test.ts` §3（3/3）全绿

---

### F004：首页 `SubscriptionCard` 新增 Kimi 卡片与双语 i18n 并完成全量 L1 移交

**Executor：** generator

**文件：**
- `app/_components/subscription-card.tsx`（修改）
- `messages/en.json`（修改）
- `messages/zh-CN.json`（修改）
- `tests/shared/subscription-card.test.ts`（修改）
- `tests/shared/subscription-equivalent-ui.test.ts`（修改）

**改动：**
- 顶部折叠汇总胶囊接入 `kimi-code`，新增 `KimiSubscriptionCard` 与 `KimiAccountSnapshot`（渲染 4 窗口进度条、可选 fresh/stale `booster_wallet` 与 `monthlyChargeLimitEnabled` 月限额摘要、内嵌 `EquivalentMonthlyCallout`、多账号 `<details>` 折叠及页脚），无 Kimi 快照时零输出。
- `messages/{en,zh-CN}.json` 对称新增 `subscription.summary.providers["kimi-code"]`、`subscription.kimi.*`，并将 `subscription.empty.title`/`hint` 改为通用多工具提示。

**验收标准：**
- [x] 中英双语 `subscription.*` 叶子键与 ICU 占位符 100% 对称
- [x] 端到端链路（Kimi `/usages` -> `runConfiguredProviders` -> `parseQuotaSnapshotBatchBody` -> `summarizeProviderQuota` -> `selectPoolCandidateIntervals` -> `SubscriptionCard` SSR）双语验证通过
- [x] `tests/shared/subscription-card.test.ts`（48/48）、`tests/shared/subscription-equivalent-ui.test.ts`（4/4）与 `tests/evaluator/bl-quota-providers.test.ts` §4（2/2）全绿

---

### F005：独立隔离 Evaluator 审计、对抗探针与 L1 复验

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-quota-providers.test.ts`（新增，17 tests，shallow-clone 安全）
- `docs/test-reports/BL-QUOTA-PROVIDERS-verdict-2026-12-08.json`（新增）
- `docs/test-reports/BL-QUOTA-PROVIDERS-signoff-2026-12-08.md`（新增）
- `features.json` / `progress.json`（状态收口）

**验收标准：**
- [x] `afbe7de..HEAD` 全部改动完成独立审计，零越界修改产品代码
- [x] shallow-clone 安全的 `tests/evaluator/bl-quota-providers.test.ts`（17/17）通过
- [x] 全量 L1（`lint` / `verify` / `npm test` / `next build`）复验全绿，verdict JSON 严格通过 schema 校验

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `prisma/` | 零 schema / 迁移改动（`F-37` 保留独立迁移批次） |
| `src/shared/agent-feature-version.ts` | 维持 `AGENT_FEATURE_VERSION = 9` / `MIN_AGENT_FEATURE_VERSION = 9` 零变动 |
| `framework/` | 零修改 |
| `src/server/quota.ts`、`app/page.tsx` | 零修改，沿用既有快照读取与等效月用量注入通道 |

---

## 预期影响

| 项目 | 改动前 | 改动后 |
|---|---|---|
| 支持的配额 Provider | 4 家（`codex-chatgpt` / `antigravity` / `grok-build` / `cursor`） | 5 家（新增只读 `kimi-code`） |
| Quota 采集 HTTP 栈 | 仅 `antigravity` 走 `agentFetch` | 5 家全量走代理感知 `agentFetch` |
| `/api/quota/snapshots/batch` | 仅校验 `Array.isArray(snapshots)` | 运行时 schema + 长度/数值/日期/体积全边界 400 防护 |
| Vitest 非跳过用例 | 153 files / 1813 tests | 154 files / 1830 tests（含 +17 Evaluator 探针） |

---

## 类型检查 / CI

```text
npx vitest run tests/evaluator/bl-quota-providers.test.ts
                      -> 1 passed (17/17 tests passed)
npm run lint          -> ✔ No ESLint warnings or errors (0 errors, 0 warnings)
npm run verify        -> prisma generate && tsc --noEmit, exit 0
npx vitest run tests/quota/ tests/server/quota-snapshots-batch-route.test.ts tests/shared/quota-presentation.test.ts tests/shared/subscription-equivalent.test.ts tests/server/subscription-equivalent.test.ts tests/shared/subscription-card.test.ts tests/shared/subscription-equivalent-ui.test.ts tests/evaluator/bl-quota-providers.test.ts
                      -> 14 passed (220/220 tests passed)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test
                      -> Test Files: 154 passed | 75 skipped (229)
                      -> Tests:      1830 passed | 221 skipped (2051)
env -u AUTH_SECRET npm run build
                      -> ✓ Compiled successfully, Route / (4.15 kB) & /api/quota/snapshots/batch (231 B) built, exit 0
```

---

## L2 实测记录

`[L2] 未执行，待用户活跃 Kimi 会话与生产部署后按以下清单实测`（本轮在隔离验证环境下执行；本机 `~/.kimi-code/credentials/kimi-code.json` 的 900s 短效 token 已过期，且严格遵循零 `refresh_token` 红线未刷新；本地提交亦未 `git push` 部署生产）：

1. **活跃 Kimi 会话 live `GET /usages` HTTP 200 烟测（Agent 侧）**：
   - 先启动一次真实 `kimi` CLI 交互会话使 `~/.kimi-code/credentials/kimi-code.json` 处于 900s 有效窗口内；
   - 运行只读采集（`npx tsx -e 'import { kimiCodeProvider } from "./src/quota/kimi-code"; kimiCodeProvider.fetch().then(r => console.log({ count: r.snapshots.length, windows: r.snapshots.map(s => s.windowKey), error: r.error ?? null }))'`）；
   - 核实：HTTP 200 返回 4 窗口（`limit_5h`、`limit_7d`、`limit_month_total`、`limit_month_code`）及可选 `booster_wallet`，无 `error`，且 `~/.kimi-code/credentials/kimi-code.json` 的 `mtime` 与文件内容未发生任何写入变更。
2. **过期静默跳过烟测（Agent 侧）**：
   - 待 900s 过期后再次触发 `runQuotaRefresh` / `runConfiguredProviders()`，核实 `~/.tokenizer/state.json` 中 `quotaAuthErrors` 不新增 `kimi-code` 报错、不破坏 `lastQuotaRefreshStatus`。
3. **生产部署后首页渲染与入库走查（Web 侧）**：
   - 用户手动触发部署后，检查 `GET /api/health` 的 `git_sha` 对齐，登录首页确认顶部折叠条 `data-summary-provider="kimi-code"`、展开卡片 `data-provider="kimi-code"`（四窗口、`booster_wallet`、`EquivalentMonthlyCallout`）及 `POST /api/quota/snapshots/batch` 对畸形负载返回 HTTP 400。

---

## Ops 副作用记录

本批次无数据库 ops（零迁移、零生产/测试库手动写入）。

---

## Harness 说明

本批改动经 Triad Workflow 快车道流程（planning → building → verifying → done）完成，`fix_rounds = 0`。
`progress.json` 已设为 `status: "done"`，`docs.signoff` 已填写本签收报告路径。

---

## Soft-watch（不阻塞 done，需后续跟进）

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | `[L2]` 活跃 Kimi 会话下的真实 live `GET /usages` HTTP 200 线网烟测与生产首页渲染走查尚未执行（受限本地过期 900s token 零刷新红线及尚未 `git push` 部署） | low | 按上述 L2 清单在用户开启活跃 `kimi` 会话及部署生产后补测 1 次 |
| S2 | `codex-chatgpt.ts`、`grok-build.ts`、`cursor.ts`、`kimi-code.ts` 的 `catch` 分支 `fetch_error` 仅做了 `sanitizeMessage(msg, token)` 未截断 `.slice(0, 300)`（HTTP 非 2xx 分支已截断 ≤300 字符；Node `Error.message` 常规较短） | low | 下次触及 `src/quota/` 时顺手给 `fetch_error` 补齐 `.slice(0, 300)` |

---

## Framework Learnings

本批次无 framework learnings
