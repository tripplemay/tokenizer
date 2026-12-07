# Agent 两步发布手册（`agent/v*` + Commit SHA 锚点）

为防止升级客户端误装未发布的开发提交（或因 GitHub archive 非确定性导致的哈希漂移），Tokenizer Agent 采用 **Git Tag 命名空间隔离 + 两步防自引用锚点回填** 发布流程。

---

## 1. 设计约定

1. **Tag 命名空间解耦**：
   - Agent 发行使用独立带注释标签 `agent/v<semver>`（例如 `agent/v1.7.0`）。
   - 服务端日常热修复推送 `main` 即部署生产，无需新建 `agent/v*` tag。
2. **避免自引用死锁的两步发布法**：
   - Git commit hash 包含其自身树对象内容，因此一个 commit 无法把自身的 SHA 写入 `src/shared/agent-releases.json`。
   - **Commit A（发布提交）**：在 `src/shared/agent-releases.json` 末尾新增版本条目（此时**不写** `commit` 字段），同步完成对应代码/测试变更并提交，`agent/v<semver>` 标签打在 **Commit A** 上。
   - **Commit B（锚点回填提交）**：读取 `agent/v<semver>` 指向的 40 位 commit SHA 并回填到 `commit` 字段后提交推送。
   - 运行在 Commit A 上的 Agent 只通过 `CURRENT_AGENT_RELEASE_VERSION` 上报 `version`（从 `agent-releases.json` 末尾版本读取，与 `commit` 字段无关）；而安装脚本 `install.sh` / `install.ps1` 通过服务端 `GET /api/agent/releases` 获取 `latest.commit`，精准检出并校验 Commit A。

---

## 2. 标准操作步骤

### 准备与预演
```bash
bash -n public/install.sh
bash -n scripts/release-agent.sh
./scripts/release-agent.sh --dry-run
```

### 第一步：发布提交（Commit A）与打标
1. 在 `src/shared/agent-releases.json` 追加新版本对象（`version`、`released_on`、`agent_feature_version`、`highlights`；若协议未变保持 `agent_feature_version` 不变）。
2. 完成全量测试（`npm run lint && npm run verify && npm test && npm run build`）。
3. 提交 Commit A 并创建带注释的 `agent/v<version>` 标签：
   ```bash
   git -c core.fileMode=false commit -m "release(agent): prepare agent v<version>"
   git -c core.fileMode=false tag -a "agent/v<version>" -m "Agent release v<version>"
   ```

### 第二步：回填锚点（Commit B）与推送
1. 使用辅助脚本把 Commit A 的 40 位 SHA 写入 `agent-releases.json`：
   ```bash
   PIN_SHA="$(git -c core.fileMode=false rev-parse "agent/v<version>^{commit}")"
   ./scripts/release-agent.sh --backfill "<version>" "$PIN_SHA"
   ```
2. 再跑一次校验后提交 Commit B：
   ```bash
   npm run verify
   git -c core.fileMode=false add src/shared/agent-releases.json
   git -c core.fileMode=false commit -m "chore(release): backfill agent/v<version> commit anchor"
   ```
3. 推送分支与标签并确认线上生效：
   ```bash
   git -c core.fileMode=false push origin main
   git -c core.fileMode=false push origin "agent/v<version>"
   ```
4. 生产部署完成后核验：
   ```bash
   curl -fsS https://token.vpanel.cc/api/agent/releases | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.latest.version, d.latest.tag, d.latest.commit);'
   ```

---

## 3. 应急回退与测试逃生口

- **临时安装指定分支/提交**（如发布前在真机验证分支）：
  - POSIX：`TOKENIZER_REF=origin/main curl -fsSL https://token.vpanel.cc/install.sh | bash`（脚本会打印 `WARN` 并跳过清单锁版校验）。
  - Windows：`& ([scriptblock]::Create((irm https://token.vpanel.cc/install.ps1))) -Ref main`（或 `-Branch <name>`）。
- **紧急回滚发布**：回退 `src/shared/agent-releases.json`（移除异常条目或将上一版本设为末项，并将 `latest.commit` 锚定到上一已验证 commit），推送部署即可让后续安装自动锁回旧版本。
