# Tokenizer 设备凭据手动轮换与吊销 SOP

Tokenizer 当前采用 **re-enroll 同事务原子吊销** 机制：当同一台设备（相同 `device.id`）使用新的一次性 Enrollment Token 重新注册时，服务端 `POST /api/devices/enroll` 会在同一个 `Serializable` 事务中将旧有全部有效 `DeviceToken` 置为 `revokedAt = now()`，随后立即返回新的 `dtok_...` 凭据。旧凭据在下一秒发起的任何心跳、用量上报或控制面请求都会立刻收到 `HTTP 401`。

---

## 适用场景
- 怀疑本机 `~/.tokenizer/credentials.json` 泄露或机器转手
- 定期安全轮换设备凭据
- 执行过 `tokenizer uninstall-service --purge` 后仅清理了本机文件、需彻底废止旧设备凭据

---

## 操作步骤

### 1. 查看本机当前凭据前缀（可选，排查用）
```bash
tokenizer status
```
输出中 `Credentials` 行会显示文件路径、前 12 位前缀（例如 `prefix=dtok_AbCdEfG...`，**不会**打印完整明文 token）以及文件最后修改时间，可与 Web 端设备详情页（`/devices/<deviceId>`）展示的 token 前缀核对。

### 2. 在 Web 控制台生成新的一次性 Enrollment Token
1. 登录控制台并进入 **客户端配置 / Admin Setup** 页面（或通过管理员接口签发 enrollment token）。
2. 生成新的一次性 `--enroll-token`（有效期有限，使用一次即自动标记为已消费）。

### 3. 在目标机器执行强制重注册（吊销全部旧 Token）

- **macOS / Linux：**
  ```bash
  curl -fsSL https://token.vpanel.cc/install.sh | bash -s -- --force-enroll --enroll-token <NEW_ENROLL_TOKEN>
  ```
  如本机已安装且仅需原地换签：
  ```bash
  tokenizer enroll --enroll-token <NEW_ENROLL_TOKEN> --yes
  ```

- **Windows (PowerShell)：**
  ```powershell
  & ([scriptblock]::Create((irm https://token.vpanel.cc/install.ps1))) -ForceEnroll -EnrollToken <NEW_ENROLL_TOKEN> -Yes
  ```

### 4. 校验轮换与旧凭据吊销生效
1. 本机执行 `tokenizer status`，确认 `Credentials` 前缀已更新。
2. 如保留有旧凭据副本做验证，向 `/api/devices/heartbeat` 发起请求应立即返回 **HTTP 401**：
   ```bash
   curl -i -X POST https://token.vpanel.cc/api/devices/heartbeat \
     -H "Authorization: Bearer <OLD_DEVICE_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{"device":{"id":"<DEVICE_ID>"}}'
   ```
   预期响应：`HTTP/2 401`。
3. 访问 Web 控制台 `/devices/<deviceId>`，确认最近上报前缀已切换为新前缀且设备状态保持在线。
