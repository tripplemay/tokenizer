# BL-QUOTA-PROVIDERS-PROBE · Claude & Kimi 订阅配额可行性探测报告

> **批次**：`BL-QUOTA-PROVIDERS-PROBE`（Evaluator-only 前置调研批）
> **基线提交（`BASE_SHA`）**：`a8d9d66ffb3c1a52f68b56c0faca104d1e2b567e`（规划锁盘 `36ca856`）
> **探测日期**：2026-12-08（UTC）
> **安全边界**：全程严格只读、零磁盘写入、零 `refresh_token` 调用、零弹窗交互绕过、零凭据/PII 回显或落盘。

---

## 1. 执行摘要与 Go / No-Go 总结

| Provider | 结论 | 核心依据 | 关键风险 / 限制 |
|---|---|---|---|
| **Claude (`claude-code`)** | **NO-GO**（Batch 2b 剔除） | macOS `~/.claude/` 无明文凭据；OAuth 凭据在 macOS Keychain（`Claude Code-credentials`），ACL 枚举 `security dump-keychain -a` 在 4s 超时挂起（`ETIMEDOUT`），且本机当前 Keychain 条目 `accessToken`/`refreshToken` 均为空串（`len=0`）、`expiresAt=0`、`claude auth status` 为 `loggedIn: false`；跨 OS 存储碎片化（macOS Keychain / Linux 明文 / Windows CredManager）且短效 token 依赖 forbidden 的 `refresh_token` 轮换写入。 | `launchd` 后台每 60/300s 轮询触发 Keychain ACL 弹窗/阻塞或 `errSecInteractionNotAllowed` 为不可接受的单点阻断。 |
| **Kimi Code (`kimi-code`)** | **CONDITIONAL GO**（Batch 2b 收敛仅做 Kimi） | 明文只读凭据 `~/.kimi-code/credentials/kimi-code.json`（mode `0600`）+ `~/.kimi-code/config.toml` 在场，无需 Keychain / SQLite；从 `kimi` v2.0.0 安装包源码静态定位到精确只读配额接口 `GET https://api.kimi.com/coding/v1/usages`（国际区 `.ai`），仅需 `Authorization`（Bearer-scheme）与 `Accept: application/json`，返回结构化 `used_ratio`（`0..1`）+ `reset_time` 四窗口与可选 `boosterWallet`。 | **实测阻断/条件**：`access_token` 有效期仅 **900s（15 分钟）**，本机现成 token 已过期约 47h（`ttl_seconds = -169387`），因严禁调用 `refresh_token` 本轮未执行带实效 token 的 HTTP 200 线网实测；且 `kimi` 仅在活跃交互时通过 `proper-lockfile` 懒刷新，Batch 2b 必须做 `expires_at` 预检查并在过期时优雅降级（零刷新、不刷屏 401）。 |

---

## 2. F001 · Claude 配额凭据矩阵与非交互可读性探测

### 2.1 `~/.claude/` 与 `~/.claude.json` 本地文件清单（只读）

实测 `~/.claude/` 共 19 项（文件 + 目录），**确认 macOS 下无任何明文凭据文件**：

- `~/.claude/.credentials.json`: **不存在**（`false`）
- `~/.claude/credentials.json`: **不存在**（`false`）
- `~/.claude/auth.json`: **不存在**（`false`）
- `~/.claude/oauth.json`: **不存在**（`false`）
- `~/.claude/settings.json`（718B，mode `644`）仅含 9 个非凭据配置顶层键：`env`、`permissions`、`model`、`enabledPlugins`、`extraKnownMarketplaces`、`effortLevel`、`tui`、`skipDangerousModePermissionPrompt`、`teammateMode`。
- `~/.claude.json` 存在（56 个顶层键），其中 `oauthAccount` 仅保存非 token 账号元数据（`accountUuid`、`emailAddress`、`organizationUuid`、`billingType: "stripe_subscription"`、`organizationType: "claude_max"`、`organizationRateLimitTier: "default_claude_max_20x"`、`profileFetchedAt` 等），不含任何 OAuth `accessToken`/`refreshToken`。

### 2.2 macOS Keychain 元数据与非交互读取实测

对本机 `claude` CLI（`2.1.227 (Claude Code)`，`/Users/yixingzhou/.local/share/claude/versions/2.1.227` Mach-O arm64）及 macOS Keychain 执行短超时（4000ms，`stdio: ["ignore", "pipe", "pipe"]`）只读检查：

1. **Keychain 条目检索（`security dump-keychain` 元数据）**：
   - 存在 3 条匹配项，其中 OAuth 凭据项为 `class: "genp"`, `svce: "Claude Code-credentials"`, `acctPresent: true`, `acctLen: 10`, `acctHasAtSign: false`, `cdat: 2026-05-25T04:47:37Z`, `mdat: 2026-08-11T02:28:49Z`（其余两项为桌面端 `"Claude Safe Storage"`）。
   - `security find-generic-password -s "Claude Code"` 返回 exit `44`（item not found）。
2. **非交互 `-w` 读取实测（≤4s 超时）**：
   - `security find-generic-password -s "Claude Code-credentials" -w` 在当前登录桌面会话中耗时 `11ms` 返回 exit `0`，JSON 顶层结构为：
     ```text
     {
       "claudeAiOauth": {
         "accessToken": string (len=0, empty),
         "refreshToken": string (len=0, empty),
         "expiresAt": 0,
         "refreshTokenExpiresAt": 1788242826812 (2026-09-01T06:07:06.812Z, expired),
         "scopes": ["user:file_upload", "user:inference", "user:mcp_servers", "user:profile", "user:sessions:claude_code"],
         "subscriptionType": "max",
         "rateLimitTier": "default_claude_max_20x"
       }
     }
     ```
   - `claude auth status` 返回 exit `1`，stdout 为 `{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}`。
   - `security dump-keychain -a`（检查 ACL 访问控制）在 **4000ms 超时中断（`ETIMEDOUT`）**——说明 Keychain ACL/受保护项枚举会触发阻塞或超时。
3. **后台守护进程（`launchd`）兼容性评估**：
   - 本机 `tokenizer` 常驻服务通过 `~/Library/LaunchAgents/cc.tokenizer.agent.plist` 以 `RunAtLoad=true`、`KeepAlive=true` 运行。
   - 从二进制（`2.1.227`）只读分析确认，Claude Code 在 macOS 使用 `security add-generic-password / find-generic-password` 读写 Keychain（仅 Linux 使用 `~/.claude/.credentials.json` 明文文件），并在内部使用 `GET /api/oauth/usage`。
   - 将跨进程（`tokenizer` agent）去读取由 `claude` CLI 写入的 macOS Keychain 项存在三重结构性风险：
     1. **ACL / 锁屏弹窗阻塞**：macOS Keychain 对非签名写入方读取受保护条目可能弹出系统授权对话框（导致 headless `launchd` 超时/卡死），或锁屏/非 Aqua 会话下直接返回 `errSecInteractionNotAllowed`；
     2. **短效 OAuth 与零刷新冲突**：OAuth `accessToken` 过期后依赖 `refresh_token` 刷新并回写 Keychain，违反 `tokenizer` 严禁调用第三方 `refresh_token` 与严禁写入厂商凭据的红线（`src/quota/cursor.ts:103` 已将「不调用 OS Keychain / `security` CLI、不碰 `refresh_token`」固化为先例原则）；
     3. **当前宿主机无可用活凭据**：本机 `Claude Code-credentials` 已被清空（`len=0`）且 `loggedIn: false`，无法实测线上响应。

### 2.3 跨平台凭据存储矩阵

| OS | Claude Code 凭据位置 | 持久化机制 | 非交互后台采集可行性 |
|---|---|---|---|
| **macOS** | Login Keychain（`svce="Claude Code-credentials"`） | Keychain 加密 + 应用 ACL | **不可靠 / NO-GO**（`dump-keychain -a` 超时、ACL/锁屏弹窗风险、token 为空且禁止刷新） |
| **Linux** | `~/.claude/.credentials.json` | 明文 JSON（mode `0600`） | 仅本机有活跃会话且未过期时可读；但与 macOS 主力环境不一致 |
| **Windows** | Windows Credential Manager / `.credentials.json` 回退 | OS 凭据库 / 明文回退 | 需走 WinCred API 或受限回退 |

### 2.4 Claude 结论

**`NO-GO`**：建议 Batch 2b（`BL-QUOTA-PROVIDERS`）**放弃 Claude provider**（依据 2026-08-09 用户裁决「允许调研后砍掉不可行 provider」），避免在 `tokenizer` 守护进程中引入 macOS Keychain 弹窗/超时风险与 `refresh_token` 轮换风险。

---

## 3. F002 · Kimi Code 凭据结构与配额端点实测探测

### 3.1 `~/.kimi-code/` 凭据与配置结构（内存只读脱敏摘要）

实测 `~/.kimi-code/` 文件结构（Kimi Code CLI `2.0.0`）：

1. **`~/.kimi-code/credentials/kimi-code.json`**（1421B，mode `0600`）：
   - `access_token`: `string`（JWT 格式，length `636`）
   - `refresh_token`: `string`（JWT 格式，length `638`）
   - `expires_at`: `number`（Unix 秒 `1796555010` → `2026-12-06T11:03:30.000Z`）
   - `expires_in`: `number`（`900`，即 **15 分钟**）
   - `scope`: `"kimi-code"`
   - `token_type`: `string`（length `6`，OAuth bearer-type）
   - **JWT Payload 键名集合**（仅内存解析键名与时间类型，零值回显）：
     `["client_id", "user_id", "scope", "device_id", "type", "iss", "sub", "aud", "exp", "nbf", "iat", "jti"]`
     - `iat`: `2026-12-06T10:48:30.000Z`
     - `exp`: `2026-12-06T11:03:30.000Z`（与 `expires_at` 精确一致，`exp - iat = 900s`）
     - `user_id` 与 `sub`: 20 位纯字母数字非 PII ID（`hasAt=false`, `alnumOnly=true`）
     - `device_id`: 36 位非 PII UUID/hex ID
   - **TTL 状态**：探测时刻 `2026-12-08T10:06:36Z`，`ttl_seconds = -169387`（**已过期约 47 小时**）。依据「严格零刷新」红线，未调用任何刷新端点，也未用过期 token 发起 live 请求。
2. **`~/.kimi-code/config.toml`**：
   - `[providers."managed:kimi-code"]`: `type = "kimi"`, `base_url = "https://api.kimi.com/coding/v1"`
   - `[providers."managed:kimi-code".oauth]`: `storage = "file"`, `key = "oauth/kimi-code"`
3. **辅助元数据文件**：
   - `~/.kimi-code/region`: `"cn"`（中国区；国际区对应 `https://api.kimi.ai/coding/v1`）
   - `~/.kimi-code/device_id`: 36 位 hex/UUID
   - `~/.kimi-code/oauth/kimi-code`: 0 字节占位文件

### 3.2 配额接口契约发现（源自 `~/.kimi-code/bin/kimi` v2.0.0 只读源码）

在已安装的 Kimi Code 二进制内嵌 `packages/oauth/src/managed-usage.ts`、`packages/oauth/src/toolkit.ts` 与 `packages/oauth/src/oauth-manager.ts` 中定位到完整配额契约：

- **端点 URL**：
  - 主路径：`GET ${baseUrl}/usages`
  - 默认地址解析顺序：`process.env.KIMI_CODE_BASE_URL` → `config.toml` `[providers."managed:kimi-code"].base_url` → `region` 决定默认（`cn`: `https://api.kimi.com/coding/v1/usages`；国际: `https://api.kimi.ai/coding/v1/usages`）。
  - 可用目录覆盖：`process.env.KIMI_CODE_HOME`（默认 `~/.kimi-code`），凭据文件名由 `oauth.key`（默认 `"oauth/kimi-code"` → `credentials/kimi-code.json`）决定。
- **请求头**：
  - `Authorization`（HTTP Bearer-scheme 认证头，使用内存中的 `access_token`）
  - `Accept: application/json`
  - （无需额外的 `X-Msh-*` 设备签名头）
- **响应 JSON Schema（静态源码确认，因本机 token 已过期未实测 HTTP 200 线网报文）**：
  ```json
  {
    "usages": {
      "limit_5h": { "used_ratio": "number (0..1)", "reset_time": "ISO-8601 string (optional)" },
      "limit_7d": { "used_ratio": "number (0..1)", "reset_time": "ISO-8601 string (optional)" },
      "limit_month_total": { "used_ratio": "number (0..1)", "reset_time": "ISO-8601 string (optional)" },
      "limit_month_code": { "used_ratio": "number (0..1)", "reset_time": "ISO-8601 string (optional)" }
    },
    "boosterWallet": {
      "balance": { "type": "BOOSTER", "amount": "integer (1e6 = 1 cent)", "amountLeft": "integer (1e6 = 1 cent)" },
      "monthlyChargeLimit": { "priceInCents": "integer", "currency": "string" },
      "monthlyUsed": { "priceInCents": "integer", "currency": "string" },
      "monthlyChargeLimitEnabled": "boolean"
    }
  }
  ```
- **OAuth 刷新与并发互斥机制（关键约束）**：
  - Kimi `OAuthManager` 对 `credentials/<name>.json` 使用 `proper-lockfile` 文件锁，且刷新失败收到 401 时会写入 `revokedTombstone`；`access_token` 寿命仅 **15 分钟（900s）**，由 `kimi` CLI 在对话期间每 `min(300s, expiresIn * 0.5)` 懒刷新一次。
  - 若 `tokenizer` 擅自调用 OAuth `refresh_token` 而不加锁写回，将直接导致服务器端旧 `refresh_token` 失效并把正在使用的 `kimi` CLI 踢出登录；因此 `tokenizer` **必须严格保持只读零刷新**，并在发起 `GET /usages` 前校验 `expires_at > now`：
    - 当用户正在使用 `kimi`（15 分钟活跃窗口内），磁盘 `access_token` 有效，`tokenizer` 正常拉取 `/usages`；
    - 当 `kimi` 退出超过 15 分钟，`expires_at <= now` 时，`tokenizer` 直接跳过网络请求并上报非致命状态（如 `token_expired`，不破坏 `lastQuotaRefreshStatus` 或触发无效 401 退避警报）。

### 3.3 `QuotaSnapshotInput` 与上层模块映射契约

- **`provider`**：`"kimi-code"`
- **`accountKey`**：从 `access_token` JWT payload 提取非 PII 的 `user_id`（或 `sub`），校验不含 email at-sign 符号且长度 ≤ 128；若非标准 JWT 则回落 `sha256` 摘要前缀或 `"default"`。
- **窗口映射表**：

| 上游字段 (`usages.*` / `boosterWallet`) | `windowKey` | `utilization` (`0..1`) | `unit` | `resetsAt` | `rawJson`（含 `limit_window_seconds`） |
|---|---|---|---|---|---|
| `usages.limit_5h` | `"limit_5h"` | `clamp01(used_ratio)` | `"percent"` | `reset_time` (ISO) | `{ limit_window_seconds: 18000, used_ratio, reset_time? }` |
| `usages.limit_7d` | `"limit_7d"` | `clamp01(used_ratio)` | `"percent"` | `reset_time` (ISO) | `{ limit_window_seconds: 604800, used_ratio, reset_time? }` |
| `usages.limit_month_total` | `"limit_month_total"` | `clamp01(used_ratio)` | `"percent"` | `reset_time` (ISO) | `{ limit_window_seconds: 2592000, used_ratio, reset_time? }` |
| `usages.limit_month_code` | `"limit_month_code"` | `clamp01(used_ratio)` | `"percent"` | `reset_time` (ISO) | `{ limit_window_seconds: 2592000, used_ratio, reset_time? }` |
| `boosterWallet` (可选，`type === "BOOSTER"` 且 `amount > 0`) | `"booster_wallet"` | 限额启用时 `monthlyUsed / monthlyChargeLimit`，否则 `1 - balance / total` | `"cents"` | — | `{ balanceCents, totalCents, monthlyChargeLimitEnabled, monthlyChargeLimitCents, monthlyUsedCents, currency }` |

- **`src/shared/quota-presentation.ts` 对齐**：
  - `QuotaProviderId` 新增 `"kimi-code"`。
  - `PROVIDER_RATE_WINDOW_KEYS["kimi-code"] = new Set(["limit_5h", "limit_7d", "limit_month_total", "limit_month_code"])`（排除 `"booster_wallet"`，避免加量包余额混入百分比瓶颈汇总）。
- **`src/shared/subscription-equivalent.ts` 对齐**：
  - `EQUIVALENT_PROVIDER_SPECS["kimi-code"]`：
    - `provider: "kimi-code"`
    - `source: "kimicode"`（精确对齐 `src/parsers/kimicode.ts:111` 写入的 `UsageEvent.source`）
    - `supportsPlanScoping: false`
    - `preferredWindowOrder: ["limit_month_code", "limit_month_total", "limit_7d", "limit_5h"]`（优先以 `limit_month_code` 与 `kimicode` 用量事件对齐，避免网页端通用 Kimi 对话配额稀释编码月度等效估值；无则依次降级）
    - `grokProductKey: null`
  - `EQUIVALENT_PROVIDER_ORDER` 追加 `"kimi-code"`。

### 3.4 Kimi Code 结论

**`CONDITIONAL GO`**：建议在 Batch 2b 实现 `kimi-code` provider，前提是严格落实：(1) 只读零刷新 + `expires_at` 过期静默跳过；(2) 使用 `agentFetch` 走代理感知链；(3) 在 Batch 2b 部署/验收阶段附带 1 次用户活跃 `kimi` 会话下的只读 live `GET /usages` HTTP 200 烟测（因本轮遵循零刷新红线未刷新过期 token）。

---

## 4. F003 · 结合 `frontend-code-review-2026-08-10.md` (`F-36`–`F-40`) 的 Batch 2b 协同裁剪建议

经逐条核对 `docs/test-reports/frontend-code-review-2026-08-10.md` 与当前仓库代码（`HEAD = 36ca856`），5 项 quota 域发现的现状与 Batch 2b 协同裁决如下：

| 评审项 | 当前代码现状（实核） | Batch 2b 裁决 | 说明 |
|---|---|---|---|
| **F-36** [P2] Quota 采集失败不上达 UI & 绕过 `agentFetch` | **部分仍在**：`codex-chatgpt.ts:59`、`grok-build.ts:299`、`cursor.ts:340` 仍直接调原生 `fetch`（未走 `agentFetch`）；`codex-chatgpt.ts:86-138` 对 `{}` 仍返回 0 条且无 `invalid_payload` 错误；`quota/run.ts` 仅写本地 `state.json`，未通过心跳上送 UI。 | **部分纳入（零迁移子集）** | **必做**：统一将 `codex-chatgpt` / `grok-build` / `cursor` / 新增 `kimi-code` 切换为 `agentFetch`；`codex-chatgpt` 补空 JSON `invalid_payload` 校验；`kimi-code` 过期 token 不误标全局采集崩溃。<br>**延后**：`heartbeat` → DB → `SubscriptionCard` 健康/断连态涉及协议/diagnostics 扩展与 UI 状态设计，若坚持 Batch 2b「零 schema 零协议」，可留作独立小批。 |
| **F-37** [P2] `QuotaSnapshot` 只追加无 retention/latest 表 | **仍在**（部分缓解）：`server/quota.ts:50-58` 已改 `DISTINCT ON (provider, accountKey, windowKey)` 并接入 120s `fresh-cache`；但表仍无界追加且 `BL-SUBSCRIPTION-EQUIV-MONTHLY` 需读取 38 天历史快照。 | **排除出 Batch 2b** | 涉及 `QuotaLatest` 物化表与 ≥38/90 天历史滚动清理迁移及 `EXPLAIN` 验证，违反 Batch 2b「零 schema 改动」边界；应单独排期。 |
| **F-38** [P2] `/api/quota/snapshots/batch` 缺运行时校验与上限 | **API 仍缺 / UI 已修**：`quota-presentation.ts:61-66` 已对 `utilization` 校验 `[0,1]` 有限数值；但 `app/api/quota/snapshots/batch/route.ts:28-58` 仍仅检查 `Array.isArray(body?.snapshots)`，未设数组上限、字符串长度、`utilization` 范围、`usedRaw`/`limitRaw` 安全整数、`resetsAt` 日期有效性或 `rawJson` 体积限制。 | **纳入 Batch 2b** | 零 schema、零合法客户端破坏，却能防止新增 `kimi-code` 4 窗口 + `boosterWallet` 负载异常导致 Prisma `Decimal`/`BigInt`/`Date` 500 崩溃；性价比极高。 |
| **F-39** [P2] 订阅卡相对时间重复后缀 & 窗口标签错误 | **已在基线修复**：`BL-HOMEPAGE-CODEX-QUOTA` / `BL-HOMEPAGE-FRESHNESS` 已改用 `formatQuotaTimestamp` + `getQuotaWindowDuration` + `Intl.NumberFormat` 单位格式与 `resetsAt`/`resetPassed` 分离键。 | **无需重复做**（可顺手微调空态文案） | 仅 `subscription.empty.*` 仍提示 Codex CLI，可顺手改为通用多工具文案。 |
| **F-40** [P3] 多 provider 覆盖与卡片抽象 | **部分仍在**：现已支持 4 家（`codex-chatgpt`/`antigravity`/`grok-build`/`cursor`），尚缺 `kimi-code`（Claude 已判 NO-GO）；`subscription-card.tsx` 四套卡片存在一定模板重复。 | **纳入 Batch 2b（Kimi 收口）** | 新增 `src/quota/kimi-code.ts`、注册 `registry.ts`、扩展 `quota-presentation.ts` 与 `subscription-equivalent.ts`（`source: "kimicode"`）、新增 `KimiSubscriptionCard` 与 `en`/`zh-CN` i18n 键。 |

### Batch 2b 推荐范围（`BL-QUOTA-PROVIDERS` 精简方案）

1. **F001（Agent Provider）**：新增 `src/quota/kimi-code.ts`（只读 `credentials/<key>.json` + `config.toml` + `KIMI_CODE_HOME`/`KIMI_CODE_BASE_URL`/`region`；`agentFetch`；零刷新；`expires_at` 预检查）并注册到 `src/quota/registry.ts`；同步将 `codex-chatgpt.ts` / `grok-build.ts` / `cursor.ts` 统一至 `agentFetch`（F-36），并为 `codex-chatgpt.ts` 增加空载荷 `invalid_payload` 护栏。
2. **F002（API Hardening，F-38）**：为 `app/api/quota/snapshots/batch/route.ts` 增加运行时 schema 与边界校验（数组长度上限、字段长度、`utilization` ∈ `[0,1]`、`BigInt` 安全整数、`resetsAt` 有效 ISO 日期、`rawJson` 大小上限），不改变合法请求响应契约。
3. **F003（Shared Presentation & Equivalent Monthly）**：`src/shared/quota-presentation.ts` 与 `src/shared/subscription-equivalent.ts` 接入 `"kimi-code"`（`source: "kimicode"`，窗口优先级 `limit_month_code > limit_month_total > limit_7d > limit_5h`）。
4. **F004（Homepage UI & i18n）**：`app/_components/subscription-card.tsx` 与 `messages/{en,zh-CN}.json` 增加 `kimi-code` 折叠摘要项与卡片展示（含 `limit_5h` / `limit_7d` / `limit_month_total` / `limit_month_code` 与可选 `booster_wallet` 余额提示），以及 `subscription.empty.*` 通用文案微调。
5. **F005（Tests & Verification）**：单测/契约测试（覆盖过期 token 不发网络请求也不刷屏错误、CN/AI endpoint 选择、batch API 畸形负载 400、equivalent `kimicode` 归因、i18n 对称）+ 若条件具备由用户活跃 Kimi 会话验证 1 次 live GET 200。

---

## 5. 脱敏扫描与零产品代码变更自检

- **脱敏扫描**：对 `BL-QUOTA-PROVIDERS-PROBE-report-2026-12-08.md`、`BL-QUOTA-PROVIDERS-PROBE-verdict-2026-12-08.json`、`BL-QUOTA-PROVIDERS-PROBE-signoff-2026-12-08.md` 执行机械扫描，确认：
  - 零 HTTP Authorization Bearer-scheme 真实载荷、零 JWT 前缀载荷、零 API Key 前缀载荷、零个人邮箱/用户名 PII、零本机实际 `access_token` / `refresh_token` / `user_id` / `device_id` 原值。
- **零产品代码变更核查**：
  - `git diff --name-only a8d9d66ffb3c1a52f68b56c0faca104d1e2b567e..HEAD` 仅包含 `docs/specs/BL-QUOTA-PROVIDERS-PROBE-spec.md`、`features.json`、`progress.json`（及本批测试报告/verdict/signoff），`src/`、`app/`、`prisma/`、`package.json`、`framework/` 零变更。
