# BL-BRIDGE-DIAGNOSTICS-ALIGN Spec — vm-v1 Bridge 失败类别回传、`terminal-message` 覆盖对齐与注册表边界澄清（跨仓）

> **批次 ID**：`BL-BRIDGE-DIAGNOSTICS-ALIGN`  
> **基准提交（BASE_SHA）**：  
> - `harness-template`: `027c369`（`VERSION = 1.10.1` → 本地发版 `1.10.2`）  
> - `tokenizer`: `ce94c256`（sync `v1.10.2` 并本地收口）

---

## 1. 目标与核心决策

本跨仓小批次解决三项已在实仓与历史评审中登记的 vm-v1 Bridge / Registry 契约细节（用户在生产工作流中仍在使用 vm-v1 Kimi bridge）：

1. **受限失败类别枚举回传（零 guest 内容泄露）**：
   - 使用 POSIX 保留退出码 `10..25` 作为单字节封闭信道，从最底层的 guest bridge 驱动与 worker 向上级回传封闭枚举 `failure_category`，`vm-bridge-provider` 仅读取整数退出码，**永不读取或转发** guest `stdout`/`stderr`/prompt/模型正文/路径：
     - `10`: `acp_process_error`
     - `11`: `acp_protocol_error`
     - `12`: `acp_prompt_incomplete`
     - `13`: `acp_swarm_disallowed`
     - `14`: `acp_agent_call_missing`
     - `15`: `acp_agent_binding_mismatch`
     - `16`: `acp_child_incomplete`
     - `17`: `terminal_message_empty`
     - `18`: `terminal_message_too_large`
     - `19`: `terminal_message_write_failed`
     - `20`: `artifact_missing`
     - `21`: `artifact_binding_invalid`
     - `22`: `worker_timeout`
     - `23`: `worker_cancelled`
     - `24`: `receipt_validation_failed`
     - `25`: `worker_setup_failed`
   - 未知非零退出码一律归一 `guest_unit_failed`。`ProviderError` 保留向后兼容前缀并暴露枚举：`VM restricted provider unit failed (<category>)`（携带 `.failure_category` 属性）。
2. **`terminal-message` 原子安全覆盖（对齐 D8/D9）**：
   - 将 `session_bridge_kimi.py` 的 `_materialize_terminal_message` 从只认 `O_EXCL` 改为「受控原子替换」：
     - 若受托 artifact 路径已存在：经 `os.lstat` 检查，仅当其为普通单链文件（`S_ISREG` 且 `st_nlink == 1`）时允许覆盖；若为符号链接、目录、FIFO 或硬链接（`st_nlink != 1`）一律 fail-closed（`category="terminal_message_write_failed"`）。
     - 写入同目录临时文件（`O_CREAT | os.O_EXCL | os.O_WRONLY | O_NOFOLLOW`，`0600`）→ `fchown`（root-supervisor 下同步父目录 owner）→ `fsync` → 复验目标后 `os.replace(tmp, sink)`。
   - 同步清理 `transports/session-bridge.md` 中描述 Kimi planner 映射到 `coder` 的过时文案，补齐 D8/D9 覆盖说明及保留退出码失败枚举契约。
3. **`.agents-registry.json` 中 `KIMI_CODE_HOME` 边界澄清（零破坏 `local_cli`）**：
   - 保留 `kimi.local_cli.sandbox.env_set.KIMI_CODE_HOME = "~/.kimi-code"` 及 `target["sandbox"]` 原契约不变。
   - 在 `harness-template` 的 `agents-registry.schema.json`、`agents-registry.example.json`、`external-bridge-provider.md`、`session-bridge.md` 以及 `tokenizer/.agents-registry.json`（`kimi.notes`）中明文澄清：`local_cli.sandbox` 仅供 `local-cli` 兜底，`subagent.bridge`（`vm-v1`）永不读取。

---

## 2. 硬边界与不变式

- **零 DB 迁移 / 零 Agent 发版**：严禁修改 `prisma/`、`src/cli/`、`src/shared/agent-feature-version.ts`（保持 `fv=10`, `MIN=9`）、`src/shared/agent-releases.json`（保持 `1.8.0`）。
- **保持 `RUNNER_NAMES` 为既有 3 文件**：`("session-bridge.py", "session_bridge_kimi.py", "vm-bridge-worker.py")`，枚举常量内联于各文件以完全兼容 `python3 -I` 隔离模式与现有 L2 探针。
- **严禁 `git push`**：双仓（`harness-template` 与 `tokenizer`）所有提交及本地 tag `v1.10.2` 一律停留在本地，等待 Batch 11 完成后统一推送上线。
