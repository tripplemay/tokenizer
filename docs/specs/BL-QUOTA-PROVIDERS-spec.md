# BL-QUOTA-PROVIDERS · Kimi Code 配额采集展示与 Quota 域加固

## 1. 背景与目标

基于 Batch 2a（`BL-QUOTA-PROVIDERS-PROBE`，[探测报告](file:///Users/yixingzhou/project/tokenizer/docs/test-reports/BL-QUOTA-PROVIDERS-PROBE-report-2026-12-08.md)）的实证结论实施 Batch 2b：

1. **按 PROBE 裁决裁剪 provider 范围**：Claude (`claude-code`) 因 macOS Keychain ACL 阻塞风险、宿主机空凭据/未登录及跨平台存储碎片化已实证 `NO-GO`，**本批次正式剔除 Claude**；专注落地 **`kimi-code`（Kimi Code）** 全链路配额采集、展示与等效月用量估值。
2. **协同收口 `frontend-code-review-2026-08-10.md` 零迁移高性价比项**：
   - **`F-36` 零迁移子集**：将 `codex-chatgpt`、`grok-build`、`cursor` 与新增 `kimi-code` 统一切换为 `agentFetch` 代理感知链，并为 `codex-chatgpt` 补齐空响应 `invalid_payload` 校验、error 300 字符截断、token 脱敏及错误路径 `accountKey`。
   - **`F-38` 写入边界加固**：为 `POST /api/quota/snapshots/batch` 增加运行时 schema 与边界校验（数组长度 ≤100、字段长度与控制字符限制、`utilization ∈ [0,1]`、`BigInt` 安全整数、`resetsAt` 合法日期、`rawJson` ≤16 KiB），消除 Prisma 500 风险。
   - **空态引导泛化**：将 `subscription.empty.title`/`hint` 改为通用多工具提示文案。

## 2. 边界核查、车道与兼容性承诺

- **§0a 用户反馈**：`docs/test-reports/user_report/` 无新增未处理反馈报告。
- **§0b Backlog 处理**：本批锁盘同步从 `backlog.json` 移除 `BL-QUOTA-PROVIDERS`（剩余 11 条保留）。
- **§0c 模式意图核查**：`harness.json.project.mode_defaults` 为 `null`（台账已消费 2 条），`resolve-active-mode-role.sh --role planner` 返回 `{}` → 本批次无待消费 mode intent，按本机默认快车道执行（Coordinator 规划 + 当前主上下文串行 Generator F001–F004 + 隔离 fresh-context subagent Evaluator F005）。
- **基线提交（`BASE_SHA`）**：`afbe7de91218f6a3cb8b81ac73c51cd5224b938d`
- **兼容性与红线**：
  - 零 Prisma / DB schema 迁移；
  - 零 `AGENT_FEATURE_VERSION` 变更（维持 `9 / 9`）；
  - 零 `framework/`、`src/server/quota.ts`、`app/page.tsx` 修改；
  - **严格只读零刷新**：绝不写 `~/.kimi-code`，绝不读取或调用 `refresh_token`，绝不调用外部 `kimi` 二进制或 macOS Keychain，绝不在错误消息或 `accountKey` 中泄露原始 `access_token` 或邮箱 PII。

## 3. 详细设计与验收要点

### F001 · Kimi Code Provider + `agentFetch` 统一与 Codex 加固（`executor: generator`）
- 新增 `src/quota/kimi-code.ts` 并注册到 `src/quota/registry.ts`：
  - `resolveKimiCodeHome`（支持 `KIMI_CODE_HOME` 与 `~/` 展开）、`readKimiCodeConfig`（解析 `config.toml` `base_url` 与 `oauth.key`，防御 `..` / `/` / `\` 路径穿越并限定凭据名 `/^[A-Za-z0-9._-]+$/`，读取可选 `region`）、`resolveKimiCodeUsagesUrl`（优先级 `KIMI_CODE_BASE_URL` > `config.toml` > `region=="cn" ? api.kimi.com : api.kimi.ai`，拼接 `/usages`）。
  - `readKimiCodeAuth`：只读 `credentials/<name>.json`，解析秒/毫秒 `expires_at` 或 JWT `exp`；从 JWT payload 提取非 PII（无 `@`、无控制字符、≤128）`user_id`/`sub` 作为 `accountKey`，否则回落 `kimi-<sha256前12位>`。
  - **900s 短效期过期静默跳过**：`fetch()` 在发起请求前校验 `expiresAtMs <= nowMs()` 时直接跳过网络请求且**不返回 `error`**（不发 HTTP 401，不污染 `state.json.lastQuotaRefreshStatus`），等待用户下次活跃 `kimi` 会话自动恢复刷新。
  - `mapKimiUsagesToSnapshots`：映射 `limit_5h`（18000s）、`limit_7d`（604800s）、`limit_month_total`（2592000s）、`limit_month_code`（2592000s）四窗口（`used_ratio ∈ [0,1]`）与可选 `boosterWallet`（`1e6 = 1 cent`，支持 `monthlyChargeLimitEnabled`）。
  - 全路径脱敏 `access_token` 并限制错误体 300 字符；使用 `agentFetch`。
- `grok-build.ts`、`cursor.ts` 与 `codex-chatgpt.ts`（新增导出 `createCodexChatgptProvider`）默认均切至 `agentFetch`；`codex-chatgpt.ts` 补齐 `{}` `invalid_payload` 防护、300 字符截断 + `sanitizeMessage` 与错误路径 `accountKey`。
- 新增 `tests/quota/kimi-code.test.ts` 并更新 `tests/quota/codex-chatgpt.test.ts` 覆盖全部分支。

### F002 · `/api/quota/snapshots/batch` 运行时校验与边界加固（`F-38`，`executor: generator`）
- 新增 `src/shared/quota-batch.ts` 并接入 `app/api/quota/snapshots/batch/route.ts`：
  - 限制 `snapshots.length <= 100`；校验 `device.id`（可选）、`provider`（`1..64`）、`accountKey`（`1..128`）、`windowKey`（`1..128`）、`unit`（`<=32`）均无控制字符；`utilization ∈ [0, 1]` 有限数；`usedRaw`/`limitRaw` 为非负安全整数；`resetsAt` 为有效日期字符串；`rawJson` 序列化字节 `<= 16_384`。
  - 非法请求统一返回 `400` 且绝不触及 `prisma.quotaSnapshot.createMany`；保留既有 `401`/`403`/空数组 `200`/缓存失效契约。
- 新增 `tests/server/quota-snapshots-batch-route.test.ts`。

### F003 · 共享呈现与订阅等效月用量接入 `kimi-code`（`executor: generator`）
- `src/shared/quota-presentation.ts`：`QuotaProviderId` 扩展 `"kimi-code"`，`PROVIDER_RATE_WINDOW_KEYS["kimi-code"]` 为 `Set(["limit_5h", "limit_7d", "limit_month_total", "limit_month_code"])`（排除 `"booster_wallet"`）。
- `src/shared/subscription-equivalent.ts`：`EQUIVALENT_PROVIDER_SPECS["kimi-code"]` 绑定 `source: "kimicode"`、`supportsPlanScoping: false`、`preferredWindowOrder: ["limit_month_code", "limit_month_total", "limit_7d", "limit_5h"]`、`grokProductKey: null`，并将 `"kimi-code"` 追加到 `EQUIVALENT_PROVIDER_ORDER`。
- `src/server/subscription-equivalent.ts`：`isQuotaProviderId` 与 Query 1 SQL `WHERE` 子句纳入 `'kimi-code'` 及其 4 个百分比窗口。
- 补充对应共享与服务端单测。

### F004 · 首页 `SubscriptionCard` Kimi 卡片、双语 i18n 与全量 L1 移交（`executor: generator`）
- `messages/zh-CN.json` 与 `messages/en.json`：对称新增 `subscription.summary.providers["kimi-code"]`、`subscription.kimi.*`，并将 `subscription.empty.title`/`hint` 改为通用多工具提示。
- `app/_components/subscription-card.tsx`：接入 `kimiAccounts` 与顶部折叠胶囊，实现 `KimiSubscriptionCard`（渲染四窗口进度条、可选 `booster_wallet` 余额摘要、内嵌 `EquivalentMonthlyCallout`、多账号 `<details>` 与页脚），无 Kimi 快照时零影响。
- 更新 `tests/shared/subscription-card.test.ts` 与 `tests/shared/subscription-equivalent-ui.test.ts`，跑通全量 `lint` / `verify` / `npm test` / `next build` 后移交 `verifying`。

### F005 · 独立隔离 Evaluator 审计、对抗探针与 L1 复验（`executor: evaluator`）
- 独立审计 `afbe7de..HEAD` 全部源码改动，新增 shallow-clone 安全的 `tests/evaluator/bl-quota-providers.test.ts` 并全过，复验全量 `lint` / `verify` / `npm test` / `next build`，产出合规 verdict JSON 与 signoff 报告（附 `[L2]` 用户活跃 Kimi 会话下 live GET `/usages` 200 烟测指引）并置 `progress.status = "done"`（不 `git push`）。
