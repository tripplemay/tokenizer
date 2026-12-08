# BL-MODE-INTENT-DELIVERY Spec

- **Batch**: `BL-MODE-INTENT-DELIVERY`
- **Status**: Spec Locked (`2026-12-08`)
- **Base SHA**: `4ec26a3fadd75fd874afb57c36f08a03ac60813f`
- **Framework Contract**: [`framework/harness/console-mode.md` §3.5](../../framework/harness/console-mode.md#L287-L313) (v1.10.1)

---

## 1. Problem & Goal

In repositories with frequent commits between console issuance and device-agent delivery, `stageHarnessModeIntent` rejected any `HEAD !== expected_head_sha` as a terminal `failed` ACK (`failureCode: "head_mismatch"`), dropped the failure after a single tick's ephemeral `issues` snapshot, and gave the issuer zero server-side notification.

This batch implements the three product-side reliability pillars of contract §3.5:
1. **`head_mismatch` delivery-race semantics** (`F001`):
   - Replay guard against `harness.json.project.consumed_mode_intents` (and active `progress.json.mode_intent`) checked before staging -> immediate terminal `intent_already_consumed`.
   - Linear fast-forward re-evaluation inside the `harness.json` file lock: when `HEAD !== expected_head_sha`, if `expected_head_sha` is an ancestor of current `HEAD` (`git merge-base --is-ancestor`) AND `harness.json` did not change in `expected_head_sha..HEAD` (`git diff --name-only <expected>..<HEAD> -- harness.json` is empty), stage atomically onto current `HEAD` in the same round.
   - Diverged HEAD, `harness.json` modification between expected and current `HEAD`, `harness_dirty`, `head_unavailable`, `git_status_failed`, and `stage_lock_failed` return a non-terminal `status: "retry"` instead of immediately sending a terminal `failed` ACK.
   - Non-retryable terminal failures remain restricted to invalid intent / unrecoverable write errors (`invalid_signature`, payload validation errors, `intent_not_yet_valid`, `repo_mismatch`, `intent_already_consumed`, `repo_not_found`, write/commit/rollback errors).
2. **Bounded retry grace, durable cross-round local trace & CLI inspection** (`F002`):
   - Retry grace bounds: maximum **5 attempts** OR **15 minutes** wall-clock elapsed since `firstSeenAt` (whichever hits first; attempt #1 is always retryable). Once exhausted, escalate to terminal `status: "failed"` ACK with safe ASCII `failureDetail` (`retry grace exhausted after <N> attempts`). If the terminal `failed` ACK POST fails over the network, retain exhausted retry state so the next tick retries the terminal ACK immediately without resetting grace.
   - Durable cross-round local storage in `~/.tokenizer/state.json` under top-level sibling key `modeIntentDelivery` (`retries` map + `failures` ring buffer capped at 50 entries; no secrets, paths, tokens, or signatures stored; clean idle ticks never clobber `failures` and preserve `state.harness` exact 7 keys).
   - Local read-only CLI flag `tokenizer harness --intents` (supports `--json`), reading `~/.tokenizer/state.json` without config or network I/O.
3. **Server-side `failed` terminal notification reusing gate email channel** (`F003`, `F004`):
   - Additive nullable column `notifiedAt DateTime?` on `HarnessModeIntent` (`prisma/migrations/20261208100000_harness_mode_intent_notified_at/migration.sql`).
   - Reuse Resend REST config (`AUTH_RESEND_KEY`, `AUTH_EMAIL_FROM`, 8s timeout) and recipient semantics (`user.email`) in `src/server/harness-gate-notify.ts` via `renderFailedModeIntentEmail` + `notifyFailedModeIntent` with atomic `notifiedAt` claim and fail-open claim reset only after a claimed send fails.
   - Trigger `notifyFailedModeIntent` outside the transaction in `POST /api/harness/mode-intents/relay` whenever `result.status === 200 && ack.status === "failed"`.

---

## 2. Invariants & Non-Goals

- Zero edits to `framework/`.
- Zero changes to `AGENT_FEATURE_VERSION` (relay GET/POST wire protocol stays backward compatible).
- `HarnessSyncSnapshot` (`state.harness`) preserves its exact 7 keys (`attemptedAt`, `status`, `reported`, `failed`, `relayed`, `modeIntents`, `issues`).
- Zero destructive Prisma SQL (pure additive nullable column).
- Notification channel is strictly fail-open: missing key / null email / Resend failure never prevents HTTP 200 on relay ACKs.
