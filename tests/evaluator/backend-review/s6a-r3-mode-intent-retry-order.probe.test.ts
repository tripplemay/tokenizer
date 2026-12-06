import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageHarnessModeIntent } from "@/cli/harness-mode-intents";
import { canonicalJson } from "@/server/harness-sign";

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R3-05: stageHarnessModeIntent validates expiry before exactStoredIntent idempotency check", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tokenizer-s6a-r3-intent-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reproduces S6a-R3-05: retry after staged ACK failure returns status='failed' if autonomy.expires_at elapsed after commit", () => {
    const repoDir = join(dir, "repo");
    mkdirSync(join(repoDir, ".claude", "console"), { recursive: true });

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(
      join(repoDir, ".claude", "console", "console.pub"),
      publicKey.export({ type: "spki", format: "pem" }).toString()
    );
    writeFileSync(join(repoDir, "harness.json"), JSON.stringify({ project: { name: "demo" } }, null, 2) + "\n");

    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/demo.git"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    const payload = {
      intent_id: "intent_retry_1",
      repo_key: "github.com/acme/demo",
      expected_head_sha: headSha,
      desired: {
        execution: { profile: "fast" as const, role_bindings: null },
        autonomy: {
          enabled: true as const,
          expires_at: "2026-12-07T00:05:00.000Z",
          auto_cross: ["A" as const],
          budget: { max_tokens: 1000, max_cost_usd: 1, max_wakes: 5, max_fix_rounds: 1 }
        }
      },
      issued_by: "user_1",
      issued_at: "2026-12-07T00:00:00.000Z",
      intent_expires_at: "2026-12-07T01:00:00.000Z"
    };
    const sig = edSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64");
    const relayed = {
      projectId: "hp_1",
      repoKey: "github.com/acme/demo",
      intent: { ...payload, sig }
    };
    const target = { path: repoDir, repoKey: "github.com/acme/demo" };

    // First attempt: stages and commits harness.json, imagine staged ACK fails over network.
    const first = stageHarnessModeIntent(target, relayed, new Date("2026-12-07T00:01:00.000Z"));
    expect(first.status).toBe("staged");

    // Second attempt (ACK retry before intent_expires_at, but after autonomy.expires_at):
    // Even though harness.json already has this exact signed intent committed, stageHarnessModeIntent
    // returns status: "failed" (causing applyHarnessModeIntents to send a terminal "failed" ACK!).
    const retry = stageHarnessModeIntent(target, relayed, new Date("2026-12-07T00:06:00.000Z"));
    expect(retry.status).toBe("failed");
    if (retry.status === "failed") {
      expect(retry.failureCode).toBe("expired_autonomy");
    }
    const stored = JSON.parse(readFileSync(join(repoDir, "harness.json"), "utf8"));
    expect(stored.project.mode_defaults.intent.intent_id).toBe("intent_retry_1");
  });
});
