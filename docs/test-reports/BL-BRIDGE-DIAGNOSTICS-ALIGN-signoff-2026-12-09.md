# BL-BRIDGE-DIAGNOSTICS-ALIGN Signoff 2026-12-09

> 状态：**Evaluator 独立跨仓验收全部 PASS（5/5，`fix_rounds=0`，blocking_defects=0）**
> 触发：`BL-BRIDGE-DIAGNOSTICS-ALIGN`（Batch 10，跨仓 `harness-template` `027c369` → `v1.10.2` / `4e8bfd7` + `tokenizer` `ce94c256` → `9dce6812`）进入 `verifying`，独立 Evaluator 完成跨仓边界核查、零泄露与 D8/D9 对抗探针编写及双仓全量测试与 L1 门禁复验。

---

## 变更背景

用户生产工作流仍在使用 `vm-v1` Kimi bridge。本跨仓小批次落地三项 Bridge / Registry 契约对齐：
1. **受限失败类别枚举回传（零 guest 内容泄露）**：使用 POSIX 保留退出码 `10..25` 回传 16 项封闭 `failure_category` 枚举（未知退出一律回落 `guest_unit_failed`），`vm-bridge-provider.py` 仅查整数退出码，严禁读取或转发 guest `stdout`/`stderr`/prompt/模型正文/路径。
2. **`terminal-message` 原子安全覆盖（D8/D9 对齐）**：`session_bridge_kimi.py` `_materialize_terminal_message` 改为同目录 `O_CREAT | O_EXCL | O_NOFOLLOW` `0600` 临时文件 + `fchmod`/`fchown`/`fsync` + `os.replace` 原子替换普通单链受托文件（`S_ISREG` 且 `st_nlink == 1`），对 symlink、硬链接（`st_nlink != 1`）、目录、FIFO 与 symlink 父目录 fail-closed（`terminal_message_write_failed`）；同步清理 `session-bridge.md` 过时映射描述。
3. **`.agents-registry.json` `KIMI_CODE_HOME` 边界澄清**：保留 `kimi.local_cli.sandbox.env_set.KIMI_CODE_HOME = "~/.kimi-code"` 原契约不变，在 schema / example / docs / `tokenizer/.agents-registry.json` `kimi.notes` 明文澄清 `local_cli.sandbox` 仅供 `local-cli` 兜底，`subagent.bridge`（`vm-v1`）永不读取。

---

## 变更功能清单

### F001：harness-template 实现 vm-v1 保留退出码 10..25 封闭失败类别枚举回传与零泄露单测

**Executor：** generator

**文件：**
- `harness-template/templates/claude/dispatch/transports/session_bridge_kimi.py`（修改）
- `harness-template/templates/claude/dispatch/transports/session-bridge.py`（修改）
- `harness-template/templates/claude/dispatch/transports/vm-bridge-worker.py`（修改）
- `harness-template/templates/claude/dispatch/transports/vm-bridge-provider.py`（修改）
- `harness-template/templates/claude/dispatch/test-session-bridge-kimi.py`、`test-session-bridge.py`、`test-vm-bridge-worker.py`、`test-vm-bridge-provider.py`（修改）

**验收结论：** **PASS** — `python3 -I` 实测 4 个传输模块内联完全一致的 16 项 `GUEST_FAILURE_EXIT_CODES`（`10..25`）与 `FALLBACK_GUEST_FAILURE_CATEGORY = "guest_unit_failed"`；`RUNNER_NAMES` 保持 3 文件不变；`_guest_restricted_unit` 对 `10..25` 与未知退出码（`1`/`2`/`127`/`137`/`255`）映射精确且零 guest `stdout`/`stderr`/prompt/secret 泄露；`test-vm-bridge-provider.py` `41/41` OK。

### F002：harness-template 对齐 terminal-message D9 安全原子覆盖并澄清 registry/文档边界

**Executor：** generator

**文件：**
- `harness-template/templates/claude/dispatch/transports/session_bridge_kimi.py`（修改）
- `harness-template/templates/claude/dispatch/transports/session-bridge.md`（修改）
- `harness-template/templates/claude/dispatch/transports/external-bridge-provider.md`（修改）
- `harness-template/templates/claude/dispatch/agents-registry.schema.json`、`agents-registry.example.json`（修改）
- `harness-template/templates/claude/dispatch/test-session-bridge-kimi.py`、`test-vm-bridge-provider.py`（修改）

**验收结论：** **PASS** — `python3 -I` 实测 `_materialize_terminal_message` 与 `run_acp_native_agent` 支持原子覆盖普通单链受托文件（新 inode、`0600`、`st_nlink=1`、零残留 `.tmp`），并对 symlink、硬链接（`st_nlink=2`）、目录、FIFO 与 symlink 父目录一律 fail-closed（`terminal_message_write_failed`），空/超限输出不破坏既有文件；`session-bridge.md` 移除过时 planner->`coder` 描述并补齐 D8/D9 与 16 项失败枚举；schema/example/provider 文档均明文澄清 `local_cli.sandbox` 边界。

### F003：harness-template 本地发版 v1.10.2 并跑通全部契约与 dispatch/L2 探针套件

**Executor：** generator

**文件：**
- `harness-template/VERSION`、`CHANGELOG.md`、`harness/framework-releases.json`、`contract-fixtures/fixtures.json`（修改）
- `harness-template/scripts/run-vm-kimi-l2-probe.py`（修改：允许 D8 `deliverable_channels` 且强制 generator 为 `file`）

**验收结论：** **PASS** — `harness-template` HEAD 与本地 tag `v1.10.2` 均精确指向 `4e8bfd74bfd2914ba4fe5737e69934cbec021806`（零 push）；`validate-framework-release-contract.py`、`test-framework-release-contract.py`（12/12）、`validate-contract-fixtures.py`、`test-contract-fixtures.py`（6/6）、`test-vm-kimi-l2-probe.py`（20/20）、`test-consume-mode-intent-ledger.py`（3/3）、`test-local-state.sh`（4/4）及全部 13 个 `templates/claude/dispatch/test-*.py` 套件全绿（其中 `test-lifecycle.py` 56 passed, 2 skipped of 58）。

### F004：tokenizer sync 至 v1.10.2、澄清 .agents-registry.json 并在全量 L1 绿灯下移交 verifying

**Executor：** generator

**文件：**
- `tokenizer/framework/**`、`.claude/dispatch/**`、`harness.json`、`harness.lock`（sync 至 `v1.10.2`）
- `tokenizer/.agents-registry.json`（保留 `KIMI_CODE_HOME`，补充 `kimi.notes`）
- `tokenizer/tests/shared/bridge-diagnostics-align.test.ts`（新增，4/4 PASS）

**验收结论：** **PASS** — `.claude/harness.sh verify` 报告 `v1.10.2 (4e8bfd7)`（`ok 227`、`modified 1` `codex.json`）；`framework/templates/claude/dispatch/` 与 `.claude/dispatch/` 除本地定制 `codex.json` 外 `55/55` 字节一致；`framework/VERSION` 与 `harness.json.framework.version` 均为 `"1.10.2"`；`validate-dispatch.sh registry` 与 `tool-catalog.py catalog` 通过；`tests/shared/bridge-diagnostics-align.test.ts` 4/4 PASS。

### F005：独立 Evaluator 跨仓核查边界、零泄露与 D8/D9 覆盖探针并复验两仓全量测试后本地收口

**Executor：** evaluator

**文件：**
- `tests/evaluator/bl-bridge-diagnostics-align.test.ts`（新增，4/4 PASS，shallow-clone & CRLF 安全，经 `python3 -I` 直测 `.claude/dispatch/transports/`）
- `docs/test-cases/BL-BRIDGE-DIAGNOSTICS-ALIGN-audit.md`（新增）
- `docs/test-reports/BL-BRIDGE-DIAGNOSTICS-ALIGN-verdict-2026-12-09.json`（新增，已通过 `validate-verdict-artifact.sh` 校验）
- `docs/test-reports/BL-BRIDGE-DIAGNOSTICS-ALIGN-signoff-2026-12-09.md`（新增）

**验收结论：** **PASS** — 跨仓边界零越界；对抗探针实测全绿；双仓全量测试与 tokenizer 4 项 L1 门禁全部通过；两仓零 push。

---

## 未变更范围

| 事项 | 说明 |
|---|---|
| `tokenizer/prisma/**` | 0 文件改动 |
| `tokenizer/src/cli/**` | 0 文件改动 |
| `tokenizer/src/shared/agent-feature-version.ts` | 保持 `AGENT_FEATURE_VERSION = 10`、`MIN_AGENT_FEATURE_VERSION = 9` |
| `tokenizer/src/shared/agent-releases.json` | 保持最新发行 `"1.8.0"`（`agent_feature_version = 10`） |
| `tokenizer/app/**`、`tokenizer/messages/**` | 0 文件改动 |
| `RUNNER_NAMES` | 保持既有 3 文件 `("session-bridge.py", "session_bridge_kimi.py", "vm-bridge-worker.py")` |
| 远程仓库推送 | 两仓提交及 tag `v1.10.2` 均未 push，保持纯本地 |

---

## 类型检查 / CI / 全量门禁复验

```text
# harness-template (4e8bfd7 / tag v1.10.2)
python3 scripts/validate-framework-release-contract.py   -> ok
python3 -m unittest tests/test-framework-release-contract.py -> Ran 12 tests (OK)
python3 scripts/validate-contract-fixtures.py            -> ok
python3 -m unittest tests/test-contract-fixtures.py      -> Ran 6 tests (OK)
python3 -m unittest tests/test-vm-kimi-l2-probe.py       -> Ran 20 tests (OK)
python3 -m unittest tests/test-consume-mode-intent-ledger.py -> Ran 3 tests (OK)
bash templates/claude/dispatch/test-local-state.sh       -> 4/4 ok
for f in templates/claude/dispatch/test-*.py             -> 13/13 files OK (test-lifecycle: 56 passed, 2 skipped of 58)

# tokenizer (9dce6812 + evaluator artifacts)
bash .claude/harness.sh verify                           -> v1.10.2 (4e8bfd7), modified 1 (codex.json), ok 227
npx vitest run tests/evaluator/bl-bridge-diagnostics-align.test.ts -> 4/4 passed
npm run lint                                             -> 0 warnings, 0 errors
npm run verify                                           -> prisma generate && tsc --noEmit (exit 0)
env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test -> 177 passed | 75 skipped (252) files, 2072 passed | 221 skipped (2293) tests
env -u AUTH_SECRET npm run build                         -> prisma generate && next build PASS (7/7 static pages + dynamic routes)
```

---

## L2 实测记录

| 项 | 证据 |
|---|---|
| `vm-v1` 真机 VM L2 探针 | `[L2]` 本批次纯本地验收未启动真实 `lima-vz` VM 与 Kimi 上游请求；已通过 `harness-template` `test-vm-kimi-l2-probe.py`（20/20 OK）及 `tests/evaluator/bl-bridge-diagnostics-align.test.ts` 的 `python3 -I` 实模块对抗探针验证协议、退出码枚举零泄露与 D9 原子覆盖边界。 |
| 生产环境 L2 | `[L2]` 按批次硬边界，双仓均未 `git push`，未触发生产部署（待 Batch 11 完成后统一推送）。 |

---

## Ops 副作用记录

本批次无数据库 ops 与外部环境变更。

---

## Soft-watch

| ID | 描述 | 风险等级 | 建议处置 |
|---|---|---|---|
| S1 | 真实 `lima-vz` VM 环境下的 `run-vm-kimi-l2-probe.py` 端到端实机探针与 Batch 11（`BL-STEERING-V1`）合并后统一推送前执行 | low | 待 Batch 11 收口或具备 `harness-vm-v1` 真机运行时补充一次 L2 实机跑通 |

---

## Framework Learnings

本批次无 framework learnings。
