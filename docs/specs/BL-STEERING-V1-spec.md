# BL-STEERING-V1 Spec — Signed Task Steering Channel (`pause` / `cancel` / `note`)

- **Batch ID**: `BL-STEERING-V1`
- **Repos**: `/Volumes/ORICO/project/harness-template` (`v1.10.2` / `4e8bfd7` -> `v1.11.0`) + `/Users/yixingzhou/project/tokenizer` (`8a821a0a`)
- **Agent Feature Version**: `AGENT_FEATURE_VERSION`: `10 -> 11`; `MIN_AGENT_FEATURE_VERSION`: **`9` (unchanged)**; `MIN_STEERING_AGENT_FEATURE_VERSION`: **`11`** (UI/API issuance gating); **Agent CLI Release**: **`v1.9.0`**
- **Deployment Constraint**: **Zero `git push`** until user confirms unified deployment after local closeout.

---

## 1. Security & Architectural Invariants

1. **Advisory-Only Channel**: Steering directives are a **third signed downlink channel** (alongside `pending_gate` decisions and `mode_intent`). Neither the Agent CLI nor the console steering validator ever modifies `progress.json.status`, `features.json`, `autonomy-policy.json`, or creates git commits on receipt of a steering directive.
2. **File Ownership & Permissions**: Agent sync Step 5 writes exclusively `<repo>/.claude/console/steering.json` using atomic `0600` temp + `fsync` + `rename`. `.claude/console/steering.json` is listed in `.gitignore`.
3. **Ed25519 Fail-Closed Verification**: Every active directive envelope written to `steering.json` carries `sig` computed over recursive sorted-key compact canonical JSON (`canonicalJson()` in TypeScript / `json.dumps(..., sort_keys=True, separators=(",", ":"), ensure_ascii=False)` in Python) with `HARNESS_CONSOLE_SIGNING_KEY` and verified locally against `.claude/console/console.pub` via OpenSSL `pkeyutl -verify`.
4. **Revocation / Expiry**: Revoking or expiring all directives clears `.claude/console/steering.json` cleanly on agent sync (`rm` if present).
5. **Backward Compatibility**: Keeping `MIN_AGENT_FEATURE_VERSION = 9` preserves active `fv=9`/`fv=10` devices; steering issuance from UI/API requires active linked device with `agent_feature_version >= 11` (`MIN_STEERING_AGENT_FEATURE_VERSION`).

---

## 2. Features

- **F001 (`harness-template` `v1.11.0`)**: Add `templates/claude/console/steering.schema.json`, `validate-steering.sh` (`hook`/`schema`/`guard` fail-closed exit 2), `test-steering.py`, hook into `templates/claude/settings.json`; extend `autodrive/SKILL.md`, `gate-arbiter.workflow.js` (`governor` `steering_pause` / `steering_cancel` + non-halting `steering_note` passthrough), `test-gate-arbiter.mjs`; extend `harness/console-mode.md` (§3.6, §4, §8.1, changelog); add `contract-fixtures/steering/{valid,invalid}` in `make-contract-fixtures.py`, `validate-contract-fixtures.py`, `tests/test-contract-fixtures.py`; release local `v1.11.0` (`VERSION`, `harness/framework-releases.json`, `CHANGELOG.md`, local git tag `v1.11.0`).
- **F002 (`tokenizer` Framework Sync, Prisma Migration, & Steering APIs)**: Sync `.claude` to `v1.11.0` via `harness.sh sync`, gitignore `.claude/console/steering.json`; add `HarnessSteeringDirective` model + additive migration `20261210000000_add_harness_steering_directive`; implement `src/shared/harness-steering.ts` (Zod schemas, types, constants), user API `app/api/harness/steering/route.ts` (`GET`/`POST`/`DELETE`), agent relay API `app/api/harness/steering/relay/route.ts` (`GET` pending/active directives, `POST` delivery ack); extend `tests/contract/fixture-ingest.contract.test.ts` and add `tests/server/harness-steering-api.test.ts`.
- **F003 (`tokenizer` Agent Step 5 Sync, `fv 10->11`, & Agent `v1.9.0`)**: Bump `AGENT_FEATURE_VERSION = 11` (keep `MIN_AGENT_FEATURE_VERSION = 9`), export `MIN_STEERING_AGENT_FEATURE_VERSION = 11`, release `1.9.0` in `src/shared/agent-releases.json`; append `"steering"` to `HARNESS_SYNC_OPERATIONS`; implement `src/cli/harness-steering.ts` and wire Step 5 into `src/cli/harness.ts`, `src/cli/harness-command.ts`, and `src/cli/index.ts`; calibrate the 5 historical hardcoded `10`/`1.8.0`/`1.10.2` assertions in tests and add `tests/cli/harness-steering.test.ts`.
- **F004 (`tokenizer` Web UI `SteeringPanel`, Activity/Live Timeline, i18n, & Full L1)**: Update `src/server/harness-detail.ts` and `src/shared/harness-live.ts` (`mergeLiveTimeline` optional `steeringDirectives` parameter); add symmetric `harness.steering` i18n keys in `src/shared/client-messages.ts` and `messages/{en,zh-CN}.json`; build `app/harness/[id]/steering-panel.tsx` and wire into `page.tsx` + `views.tsx` (`ActivityView` & `LiveView`); add `tests/shared/harness-steering-ui.test.ts`; pass full L1 (`lint`, `verify`, `vitest`, `next build`).
- **F005 (Independent Evaluator Cross-Repo Audit & Local Closeout)**: Verify F001–F004 across both repos, run ephemeral `postgres:16-alpine` `20261210000000_add_harness_steering_directive` migration + `migrate diff` + cascade probe, test Node->OpenSSL cross-language Ed25519 signature round-trip, probe `gate-arbiter` steering outcomes, write `tests/evaluator/bl-steering-v1.test.ts`, re-run all `harness-template` + `tokenizer` L1 suites, produce audit/verdict/signoff artifacts, and close out `status: "done"` locally (0 pushes).

---

## 3. Data & Envelope Contracts

### 3.1 `steering.schema.json`
Signed envelope placed at `.claude/console/steering.json`:
- `schema_version`: `1`
- `directive_id`: non-empty string
- `project_id`: non-empty string
- `repo_key`: non-empty string (`sha256-...`)
- `kind`: `"pause" | "cancel" | "note"`
- `target_batch`: `string | null`
- `reason`: non-empty string (<= 500 chars)
- `issuer`: non-empty string
- `issued_at`: ISO-8601 UTC timestamp
- `expires_at`: ISO-8601 UTC timestamp
- `nonce`: non-empty string (minLength 8)
- `sig`: raw base64 64-byte Ed25519 signature over canonical JSON of all other fields (matching `signHarnessPayload`, `pending-gate`, and `mode-intent`)
- `additionalProperties: false`

### 3.2 `HarnessSteeringDirective` Prisma Model
- Fields: `id`, `userId`, `harnessProjectId`, `directiveId` (unique), `kind` (`"pause" | "cancel" | "note"`), `targetBatch` (`String?`), `reason`, `status` (`"pending" | "delivered" | "revoked" | "expired"`), `issuedBy`, `payload` (`Json`), `signature`, `issuedAt`, `expiresAt`, `deliveredAt` (`DateTime?`), `revokedAt` (`DateTime?`), `createdAt`, `updatedAt`
- Indexes: `(userId)`, `(harnessProjectId, status, expiresAt)`, `(harnessProjectId, createdAt)`
- Relations: `user` (`User`, `onDelete: Cascade`), `harnessProject` (`HarnessProject`, `onDelete: Cascade`).
