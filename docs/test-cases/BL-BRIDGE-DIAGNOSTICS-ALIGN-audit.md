# BL-BRIDGE-DIAGNOSTICS-ALIGN Cross-Repo Independent Audit & Test Cases (F005)

- **Batch**: `BL-BRIDGE-DIAGNOSTICS-ALIGN` (Batch 10)
- **Cross-Repo Scope**:
  - `harness-template`: `/Volumes/ORICO/project/harness-template` (`BASE_SHA=027c369` → `v1.10.2` HEAD `4e8bfd74bfd2914ba4fe5737e69934cbec021806`, local tag `v1.10.2` → `4e8bfd7`)
  - `tokenizer`: `/Users/yixingzhou/project/tokenizer` (`BASE_SHA=ce94c256` → verifying HEAD `9dce681232d46c676b797787eb3eca7247679786`)
- **Spec**: `docs/specs/BL-BRIDGE-DIAGNOSTICS-ALIGN-spec.md`
- **Evaluator Probe Suite**: `tests/evaluator/bl-bridge-diagnostics-align.test.ts` (4/4 PASS, shallow-clone & CRLF-safe, executed via `python3 -I` against live `.claude/dispatch/transports/`)

---

## 1. Cross-Repo Hard Boundary Audit

### 1.1 `tokenizer` (`git -c core.fileMode=false diff --name-only ce94c256..HEAD`)

| Boundary Rule | Expected | Observed | Verdict |
|---|---|---|---|
| `prisma/**` | 0 changes | 0 files touched | PASS |
| `src/cli/**` | 0 changes | 0 files touched | PASS |
| `src/shared/agent-feature-version.ts` | Untouched (`10` / `9`) | 0 changes (`AGENT_FEATURE_VERSION=10`, `MIN_AGENT_FEATURE_VERSION=9`) | PASS |
| `src/shared/agent-releases.json` | Untouched (`1.8.0` / `fv=10`) | 0 changes (latest `"1.8.0"`, `agent_feature_version=10`) | PASS |
| `app/**`, `messages/**` | 0 changes | 0 files touched | PASS |
| `git push` / history mutation | None | All commits strictly local; working tree clean before evaluator artifacts | PASS |

### 1.2 `harness-template` (`git -C /Volumes/ORICO/project/harness-template -c core.fileMode=false diff --name-only 027c369..4e8bfd7`)

| Boundary Rule | Expected | Observed | Verdict |
|---|---|---|---|
| Release version & tag | `VERSION === "1.10.2"`, local tag `v1.10.2` → `4e8bfd7` | `VERSION = 1.10.2`, `git rev-parse HEAD` == `git rev-parse v1.10.2^{commit}` == `4e8bfd74bfd2914ba4fe5737e69934cbec021806` | PASS |
| `RUNNER_NAMES` invariant | Exact 3 files `("session-bridge.py", "session_bridge_kimi.py", "vm-bridge-worker.py")` | Verified in both `harness-template` and `tokenizer` `vm-bridge-provider.py` (`python3 -I` probe) | PASS |
| Release artifacts | `VERSION`, `CHANGELOG.md`, `harness/framework-releases.json`, `contract-fixtures/fixtures.json` aligned | All aligned to `1.10.2` / `2026-12-09`; `validate-framework-release-contract.py` & `validate-contract-fixtures.py` PASS | PASS |
| Framework-to-live parity | Byte-for-byte parity between `harness-template/templates/claude/dispatch/`, `tokenizer/framework/templates/claude/dispatch/`, and `tokenizer/.claude/dispatch/` | 55/56 files byte-for-byte identical (only `transports/adapters/codex.json` has intentional local `-c` proxy customization, tracked cleanly in `modified 1` by `.claude/harness.sh verify`; `227` files `ok`) | PASS |

---

## 2. Adversarial Probes (`tests/evaluator/bl-bridge-diagnostics-align.test.ts`)

| Probe ID | Target Feature | Procedure & Adversarial Vector | Observed Result | Verdict |
|---|---|---|---|---|
| `PROBE-01` | `F001` | Dynamically load all 4 live `.claude/dispatch/transports/` Python modules under `python3 -I`; compare `GUEST_FAILURE_EXIT_CODES`, `GUEST_FAILURE_CATEGORY_BY_EXIT_CODE`, `FALLBACK_GUEST_FAILURE_CATEGORY`, and `RUNNER_NAMES` | Identical 16-entry map (`10..25`), fallback `"guest_unit_failed"`, exact 3-file `RUNNER_NAMES` | PASS |
| `PROBE-02` | `F001` | Mock `_run_vm` in live `vm-bridge-provider.py` across exit codes `10..25`, unknown codes (`1`, `2`, `127`, `137`, `255`), and `0`, injecting toxic secrets (`SENSITIVE_GUEST_STDOUT_PAYLOAD`, `SENSITIVE_GUEST_STDERR_PAYLOAD`, `sk-live-secret-token-9999`, `HARNESS_PROVIDER_BROKER_LEASE=secret-lease-value`, credential path, prompt body) into `stdout` & `stderr` | Every `10..25` mapped to exact `failure_category` and `VM restricted provider unit failed (<category>)`; all unknown codes mapped to `guest_unit_failed`; 0 toxic substrings in `str(exc)` or `repr(exc)`; `0` returned normally | PASS |
| `PROBE-03` | `F002` | Live `python3 -I` calls to `session_bridge_kimi.py` `_materialize_terminal_message` & `run_acp_native_agent` against: (1) fresh nested path, (2) pre-existing `0644` regular single-link file (`st_nlink=1`), (3) symlink to victim file, (4) multi-link hardlink (`st_nlink=2`), (5) directory, (6) POSIX FIFO, (7) symlinked parent directory, (8) whitespace-only & `> 1 MiB` payloads over existing file, (9) mocked ACP end-to-end with `deliverable_sink` | Regular file atomically replaced with new inode + `0600` + `st_nlink=1`; symlink, hardlink, dir, FIFO, symlinked parent all raised `KimiBridgeError(category="terminal_message_write_failed")` leaving targets untouched; empty/oversized raised `terminal_message_empty`/`terminal_message_too_large` without touching existing file; zero leftover `*.tmp` files; ACP receipt digest-only | PASS |
| `PROBE-04` | `F002` / `F004` | CRLF-normalized, shallow-clone-safe checks on `session-bridge.md`, `external-bridge-provider.md`, `agents-registry.schema.json`, `agents-registry.example.json`, `.agents-registry.json`, `framework/VERSION`, `harness.json`, `LATEST_FRAMEWORK_VERSION`, `agent-feature-version.ts`, `agent-releases.json`, and 55-file `framework/templates` vs `.claude/dispatch` parity | Stale planner->`coder` sentence removed; D8/D9 + 16 enums + `local_cli.sandbox` boundary documented; `kimi.local_cli.sandbox.env_set.KIMI_CODE_HOME == "~/.kimi-code"` preserved; `kimi.notes` clarifies boundary; all parity & untouched constant checks PASS | PASS |

---

## 3. Cross-Repo Suite & L1 Gate Re-Verification (Post-Test-Creation)

### 3.1 `harness-template` (`4e8bfd7` / `v1.10.2`)

| Check | Command | Result |
|---|---|---|
| Release contract | `python3 scripts/validate-framework-release-contract.py` | PASS (`[release-contract] ok`) |
| Release contract tests | `python3 -m unittest tests/test-framework-release-contract.py` | PASS (`12/12` OK) |
| Contract fixtures | `python3 scripts/validate-contract-fixtures.py` | PASS (`[contract-fixtures] ok`) |
| Contract fixture tests | `python3 -m unittest tests/test-contract-fixtures.py` | PASS (`6/6` OK) |
| VM Kimi L2 probe unit tests | `python3 -m unittest tests/test-vm-kimi-l2-probe.py` | PASS (`20/20` OK) |
| Mode intent ledger tests | `python3 -m unittest tests/test-consume-mode-intent-ledger.py` | PASS (`3/3` OK) |
| Local state e2e shell test | `bash templates/claude/dispatch/test-local-state.sh` | PASS (`4/4` ok) |
| Dispatch Python suite (13 files) | `for f in templates/claude/dispatch/test-*.py; do python3 -m unittest "$f"; done` | PASS (all 13 files OK; `test-lifecycle.py`: `56` passed / `2` skipped of `58`) |

### 3.2 `tokenizer` (`9dce6812` + evaluator artifacts)

| Gate | Command | Result |
|---|---|---|
| Framework verify | `bash .claude/harness.sh verify` | PASS (`v1.10.2 (4e8bfd7)`, `modified 1` `codex.json`, `ok 227`) |
| Dispatch registry & catalog | `bash .claude/dispatch/validate-dispatch.sh registry .agents-registry.json` & `python3 .claude/dispatch/tool-catalog.py catalog ...` | PASS (`15` role capabilities; JSON catalog valid) |
| Evaluator probe suite | `npx vitest run tests/evaluator/bl-bridge-diagnostics-align.test.ts` | PASS (`4/4` tests) |
| Lint | `npm run lint` | PASS (`0` warnings, `0` errors) |
| Typecheck & Prisma generate | `npm run verify` | PASS (exit `0`) |
| Full test suite | `env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test` | PASS (`177 passed \| 75 skipped (252)` files, `2072 passed \| 221 skipped (2293)` tests) |
| Production build | `env -u AUTH_SECRET npm run build` | PASS (`7/7` static pages + dynamic App Router routes) |
