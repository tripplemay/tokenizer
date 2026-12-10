# BL-STEERING-V1 Independent Cross-Repo Audit & Test Cases (F005)

- **Batch**: `BL-STEERING-V1`
- **`harness-template` Audited HEAD**: `bd2c889` (`tag: v1.11.0`, base `4e8bfd7`, `0` commits behind / `4` local commits ahead of `origin/main` — zero push)
- **`tokenizer` Audited HEAD**: `eb1bb7d6` (`base: 8a821a0a`, `0` commits behind / `17` local commits ahead of `origin/main` — zero push)
- **Spec**: `docs/specs/BL-STEERING-V1-spec.md`
- **Evaluator Regression Suite**: `tests/evaluator/bl-steering-v1.test.ts` (8/8 PASS, shallow-clone & CRLF-safe)

---

## 1. Cross-Repo Boundaries & Byte-for-Byte Parity Audit

| Audit Item | Expected | Observed | Verdict |
|---|---|---|---|
| `harness-template` release metadata | `VERSION == 1.11.0`, local tag `v1.11.0`, `framework-releases.json` + `CHANGELOG.md` match | `VERSION` = `1.11.0`, tag `v1.11.0` -> `bd2c889`, `harness/framework-releases.json` & `CHANGELOG.md` include `1.11.0` (`validate-framework-release-contract.py` PASS) | PASS |
| Zero remote push | `0` commits pushed beyond `origin/main` in both repos | `git rev-list --left-right --count origin/main...HEAD`: `0 4` (`harness-template`), `0 17` (`tokenizer`) | PASS |
| `tokenizer` framework sync & `.gitignore` | `framework/VERSION == 1.11.0`, `harness.sh verify` PASS, `.claude/console/steering.json` ignored | `framework/VERSION` = `1.11.0`, `bash .claude/harness.sh verify` exited `0` (233 files OK, 1 pre-existing local adapter `codex.json`), `.gitignore` lists `.claude/console/steering.json` | PASS |
| Byte-for-byte cross-repo parity | `harness-template` templates/docs == `tokenizer` `.claude/` & `framework/` | Exact byte match verified on `steering.schema.json` (2472B), `validate-steering.sh` (9707B), `test-steering.py` (8270B), `gate-arbiter.workflow.js` (43079B), `test-gate-arbiter.mjs` (24216B), `autodrive/SKILL.md` (13824B), `settings.json` (850B), `console-mode.md` (30236B), `framework-releases.json` (2897B), `VERSION` (7B) | PASS |
| Feature versions & Agent release | `AGENT_FEATURE_VERSION=11`, `MIN_AGENT_FEATURE_VERSION=9`, `MIN_STEERING_AGENT_FEATURE_VERSION=11`, Agent `1.9.0` | Verified in `src/shared/agent-feature-version.ts` and `src/shared/agent-releases.json` (`1.9.0` -> `agent_feature_version: 11`) | PASS |
| CLI advisory-only boundary (`src/cli/harness-steering.ts`) | Reads `discoverHarnessRepos`, writes ONLY `.claude/console/steering.json` (`0600` + `fsyncSync` + `O_NOFOLLOW`), never writes `progress.json`, `features.json`, `autonomy-policy.json`, or creates git commits | Verified by source inspection and live `applyHarnessSteeringDirectives` test in `tests/evaluator/bl-steering-v1.test.ts` (mode `0600`, state files & `HEAD` SHA untouched) | PASS |
| Bilingual i18n symmetry & `pickClientMessages` | 100% key symmetry between `messages/en.json` and `messages/zh-CN.json`; `harness.steering` pruned to client | `only_en: []`, `only_zh: []` (38 steering-related keys); `pickClientMessages` forwards `harness.steering` | PASS |

---

## 2. Ephemeral Postgres 16 Migration, Diff & Cascade Probe (`postgres:16-alpine`)

Ephemeral container `eval-steering-pg16-*` bound to `127.0.0.1:15439`, cleanly removed on script exit via `trap`.

| Case ID | Verification Target | Procedure & Input | Observed Result | Verdict |
|---|---|---|---|---|
| `PG-01` | Clean `prisma migrate deploy` | Applied all 52 migrations including `20261210000000_add_harness_steering_directive` | All 52 migrations applied cleanly (`exit 0`) | PASS |
| `PG-02` | Zero schema drift (`prisma migrate diff`) | Ran `npx prisma migrate diff --from-url "$DB_URL" --to-schema-datamodel prisma/schema.prisma --exit-code` | `No difference detected.` (`exit 0`) | PASS |
| `PG-03` | Insert & `ON DELETE CASCADE` from `HarnessProject` | Inserted `User` (`eval_u1`), `Device` (`eval_d1`, `fv=11`), `HarnessProject` (`eval_hp1`), `HarnessSteeringDirective` (`eval_sd1`, UTF-8 Chinese+emoji reason); deleted `eval_hp1` | Before delete: `1` row; after `DELETE FROM "HarnessProject" WHERE id = 'eval_hp1'`: `after_project_delete_count = 0` (`exit 0`) | PASS |

---

## 3. Live Node × OpenSSL Cross-Language Ed25519 Round-Trip & Fail-Closed Probes

Executed both standalone (`tsx` + `bash .claude/console/validate-steering.sh`) and inside `tests/evaluator/bl-steering-v1.test.ts` using Ed25519 keypairs, `signHarnessPayload` (`src/server/harness-sign.ts`), and OpenSSL 3 `pkeyutl -verify`.

| Case ID | Scenario | Expected Exit Code | Observed Exit Code & Output | Verdict |
|---|---|---|---|---|
| `SIG-01` | Valid Node-signed UTF-8 Chinese+emoji (`暂停检查：汉字与表情符号 UTF-8 跨语言验签 🚦🛡️`) via `guard` | `0` | `0` (`[steering] ✓ guard：steering 签名有效（kind=pause，directive_id=dir-cross-lang-001）`) | PASS |
| `SIG-02` | Valid `.claude/console/steering.json` via `hook` | `0` | `0` (`[steering] ✓ guard：steering 签名有效...`) | PASS |
| `SIG-03` | `hook` targeting unrelated file (`tool_input.file_path = "progress.json"`) | `0` | `0` (fast exit without failure) | PASS |
| `SIG-04` | Tampered `reason` via `guard` & `hook` | `2` | `2` (`[steering] ⛔ Ed25519 签名无效`) | PASS |
| `SIG-05` | Expired `expires_at` via `guard` | `2` | `2` (`[steering] ⛔ 指令已于 ... 过期`) | PASS |
| `SIG-06` | Wrong `repo_key` via `guard` | `2` | `2` (`[steering] ⛔ repo_key 与当前仓库不匹配`) | PASS |
| `SIG-07` | Missing `console.pub` via `guard` | `2` | `2` (`[steering] ⛔ console.pub 不存在或非普通文件`) | PASS |
| `SIG-08` | Symlinked `steering.json` via `guard` | `2` | `2` (`[steering] ⛔ 拒绝符号链接`) | PASS |

---

## 4. Live `gate-arbiter.workflow.js` Steering Probes

Executed `.claude/autonomous/gate-arbiter.workflow.js` directly in-process via `AsyncFunction` with `now = "2026-12-10T02:00:00Z"` and `current_sprint = "BL-STEERING-V1"`.

| Case ID | Input Steering | Expected Outcome | Observed Outcome | Verdict |
|---|---|---|---|---|
| `GA-01` | `kind: "pause"`, `target_batch: null`, unexpired | `HALT`, `reasons: ["steering_pause"]`, `0` dispatches | `{"decision":"HALT","reasons":["steering_pause"],"dispatches":0}` | PASS |
| `GA-02` | `kind: "cancel"`, `target_batch: "BL-STEERING-V1"`, unexpired | `HALT`, `reasons: ["steering_cancel"]`, `0` dispatches | `{"decision":"HALT","reasons":["steering_cancel"],"dispatches":0}` | PASS |
| `GA-03` | `kind: "note"`, `target_batch: "BL-STEERING-V1"`, unexpired | `ADVANCE`, non-null `steering_note` passthrough | `{"decision":"ADVANCE","steering_note":{...},"dispatches":2}` | PASS |
| `GA-04` | Expired directive (`now >= expires_at`) | Ignored (`ADVANCE`, `steering_note: null`) | `{"decision":"ADVANCE","steering_note":null,"dispatches":2}` | PASS |
| `GA-05` | Out-of-scope `target_batch` (`"BL-OTHER-BATCH"`) | Ignored (`ADVANCE`, `steering_note: null`) | `{"decision":"ADVANCE","steering_note":null,"dispatches":2}` | PASS |

---

## 5. Full Cross-Repo Re-Verification (Post-`bl-steering-v1.test.ts` Creation)

### 5.1 `harness-template` (`/Volumes/ORICO/project/harness-template`, `v1.11.0` / `bd2c889`)
- `python3 templates/claude/console/test-steering.py`: `7` tests OK (`exit 0`)
- `python3 templates/claude/console/test-pending-gate.py`: `3` tests OK (`exit 0`)
- `python3 templates/claude/console/test-mode-intent.py`: `71/71` TAP ok (`exit 0`)
- `node templates/claude/autonomous/test-gate-arbiter.mjs`: `13/13` checks passed (`exit 0`)
- `python3 scripts/validate-framework-release-contract.py`: OK (`exit 0`)
- `python3 tests/test-framework-release-contract.py`: `12` tests OK (`exit 0`)
- `python3 scripts/validate-contract-fixtures.py`: OK (`exit 0`)
- `python3 tests/test-contract-fixtures.py`: `8` tests OK (`exit 0`)
- `python3 tests/test-consume-mode-intent-ledger.py`: `3` tests OK (`exit 0`)
- `python3 tests/test-vm-kimi-l2-probe.py`: `20` tests OK (`exit 0`)
- `templates/claude/dispatch/test-*.py` (all 13 suites): all `exit 0` (`test-accept-generator-handoff.py` 13 OK, `test-active-return-route.py` 5 OK, `test-external-bridge-receipt.py` 13 OK, `test-extract-run-usage.py` 10 OK, `test-generator-handoff.py` 15 OK, `test-lifecycle.py` 58 ran / `OK (skipped=2)`, `test-planner-proposal.py` 11 OK, `test-session-bridge-codex.py` 9 OK, `test-session-bridge-kimi.py` 25 OK, `test-session-bridge.py` 17 OK, `test-tool-catalog.py` 38 OK, `test-vm-bridge-provider.py` 41 OK, `test-vm-bridge-worker.py` 9 OK)
- `templates/claude/hooks/test-local-state.sh`: not present in `harness-template`

### 5.2 `tokenizer` (`/Users/yixingzhou/project/tokenizer`) L1 Gates
1. `npm run lint`: PASS (`eslint app src --ext .ts,.tsx --max-warnings=0`, `0` warnings, `0` errors, `exit 0`)
2. `DATABASE_URL="postgresql://postgres:postgres@localhost:5432/postgres?schema=public" npm run verify`: PASS (`prisma generate && tsc --noEmit`, `exit 0`)
3. `CONTRACT_FIXTURES_DIR=/Volumes/ORICO/project/harness-template/contract-fixtures env -u BACKEND_REVIEW_DB_URL -u EVAL_PERF_INDEX_DB_URL npm test`: PASS (`183 passed | 72 skipped (255)` test files, `2093 passed | 215 skipped (2308)` tests, including `tests/evaluator/bl-steering-v1.test.ts` 8/8 PASS, `exit 0`)
4. `DATABASE_URL="postgresql://postgres:postgres@localhost:5432/postgres?schema=public" env -u AUTH_SECRET npm run build`: PASS (`prisma generate && next build`, `7/7` static pages + dynamic `/api/harness/steering`, `/api/harness/steering/relay`, `/harness/[id]`, `exit 0`)
