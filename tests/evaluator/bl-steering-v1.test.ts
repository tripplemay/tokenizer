/**
 * Independent Evaluator adversarial & cross-layer regression suite for BL-STEERING-V1 (F005).
 *
 * Designed for shallow-clone CI and CRLF/LF cross-filesystem portability:
 * - Never depends on deep git history.
 * - Normalizes all text reads with `.replace(/\r\n/g, "\n")`.
 * - Probes real `.claude/console/validate-steering.sh`, `.claude/autonomous/gate-arbiter.workflow.js`,
 *   `src/cli/harness-steering.ts`, `src/server/harness-sign.ts`, and `src/shared/harness-steering.ts`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import harnessJson from "../../harness.json";
import agentReleases from "../../src/shared/agent-releases.json";
import {
  AGENT_FEATURE_VERSION,
  MIN_AGENT_FEATURE_VERSION,
  MIN_STEERING_AGENT_FEATURE_VERSION
} from "../../src/shared/agent-feature-version";
import { pickClientMessages } from "../../src/shared/client-messages";
import { LATEST_FRAMEWORK_VERSION } from "../../src/shared/framework-version";
import { HARNESS_SYNC_OPERATIONS } from "../../src/shared/harness-health";
import { mergeLiveTimeline } from "../../src/shared/harness-live";
import {
  validateSignedSteeringEnvelope,
  type HarnessSteeringPayload
} from "../../src/shared/harness-steering";

const ROOT = resolve(__dirname, "..", "..");

function readNormalized(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

function flattenKeys(node: unknown, prefix = ""): string[] {
  if (!node || typeof node !== "object" || Array.isArray(node)) return [prefix];
  return Object.entries(node as Record<string, unknown>)
    .flatMap(([key, value]) => flattenKeys(value, prefix ? `${prefix}.${key}` : key))
    .sort();
}

function findOpenSsl(): string | null {
  for (const candidate of [
    process.env.HARNESS_OPENSSL,
    "/opt/homebrew/opt/openssl@3/bin/openssl",
    "/opt/homebrew/bin/openssl",
    "openssl"
  ]) {
    if (!candidate) continue;
    try {
      const out = execFileSync(candidate, ["list", "-public-key-algorithms"], {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8"
      });
      if (out.toUpperCase().includes("ED25519")) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

const mocks = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  readCredentials: vi.fn(() => ({ deviceToken: "eval-dev-tok", deviceId: "eval-dev-1" }))
}));

vi.mock("@/cli/fetch", () => ({
  agentFetch: mocks.fetchMock
}));

vi.mock("@/cli/config", async () => {
  const actual = await vi.importActual<typeof import("@/cli/config")>("@/cli/config");
  return {
    ...actual,
    readCredentials: mocks.readCredentials
  };
});

const { applyHarnessSteeringDirectives } = await import("@/cli/harness-steering");
const { signHarnessPayload } = await import("@/server/harness-sign");

describe("BL-STEERING-V1 Evaluator Probes", () => {
  describe("1. Cross-file versions, framework parity, migration & advisory-only boundaries", () => {
    it("locks AGENT_FEATURE_VERSION=11, MIN_AGENT_FEATURE_VERSION=9, MIN_STEERING_AGENT_FEATURE_VERSION=11 & Agent v1.9.0", () => {
      expect(AGENT_FEATURE_VERSION).toBe(11);
      expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
      expect(MIN_STEERING_AGENT_FEATURE_VERSION).toBe(11);
      expect(HARNESS_SYNC_OPERATIONS).toContain("steering");

      const rel190 = agentReleases.releases.find((r) => r.version === "1.9.0");
      expect(rel190).toBeDefined();
      expect(rel190?.agent_feature_version).toBe(11);

      expect(readNormalized("framework/VERSION").trim()).toBe("1.11.0");
      expect(LATEST_FRAMEWORK_VERSION).toBe("1.11.0");
      expect((harnessJson as { framework?: { version?: string } }).framework?.version).toBe("1.11.0");
    });

    it("enforces CRLF-normalized parity between .claude/ and framework/templates/claude/ & .gitignore coverage", () => {
      const parityPairs: Array<[string, string]> = [
        [".claude/console/steering.schema.json", "framework/templates/claude/console/steering.schema.json"],
        [".claude/console/validate-steering.sh", "framework/templates/claude/console/validate-steering.sh"],
        [".claude/console/test-steering.py", "framework/templates/claude/console/test-steering.py"],
        [".claude/autonomous/gate-arbiter.workflow.js", "framework/templates/claude/autonomous/gate-arbiter.workflow.js"],
        [".claude/autonomous/test-gate-arbiter.mjs", "framework/templates/claude/autonomous/test-gate-arbiter.mjs"],
        [".claude/skills/autodrive/SKILL.md", "framework/templates/claude/skills/autodrive/SKILL.md"],
        [".claude/settings.json", "framework/templates/claude/settings.json"]
      ];
      for (const [installedPath, templatePath] of parityPairs) {
        expect(readNormalized(installedPath), installedPath).toBe(readNormalized(templatePath));
      }

      const gitignoreLines = readNormalized(".gitignore")
        .split("\n")
        .map((line) => line.trim());
      expect(gitignoreLines).toContain(".claude/console/steering.json");
    });

    it("enforces additive HarnessSteeringDirective schema/migration and advisory-only CLI source boundaries", () => {
      const migrationSql = readNormalized(
        "prisma/migrations/20261210000000_add_harness_steering_directive/migration.sql"
      );
      expect(migrationSql).toContain('CREATE TABLE "HarnessSteeringDirective"');
      expect(migrationSql).toContain('CREATE UNIQUE INDEX "HarnessSteeringDirective_directiveId_key"');
      expect(migrationSql).toContain('CREATE INDEX "HarnessSteeringDirective_userId_idx"');
      expect(migrationSql).toContain('CREATE INDEX "HarnessSteeringDirective_harnessProjectId_status_expiresAt_idx"');
      expect(migrationSql).toContain('CREATE INDEX "HarnessSteeringDirective_harnessProjectId_createdAt_idx"');
      expect(migrationSql).toContain('REFERENCES "User"("id") ON DELETE CASCADE');
      expect(migrationSql).toContain('REFERENCES "HarnessProject"("id") ON DELETE CASCADE');
      expect(migrationSql).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);

      const cliSource = readNormalized("src/cli/harness-steering.ts");
      expect(cliSource).toContain("0o600");
      expect(cliSource).toContain("fsyncSync");
      expect(cliSource).toContain("O_NOFOLLOW");
      expect(cliSource).toContain("symlink_refused");
      const nonCommentLines = cliSource
        .split("\n")
        .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
        .join("\n");
      expect(nonCommentLines).not.toContain("progress.json");
      expect(nonCommentLines).not.toContain("features.json");
      expect(nonCommentLines).not.toContain("autonomy-policy.json");
      expect(nonCommentLines).not.toContain("git commit");
    });
  });

  describe("2. Live CLI advisory-only Step 5 sync & fail-closed rejection", () => {
    let tempRoot = "";
    let repoDir = "";
    let privPem = "";
    let pubPem = "";
    let prevKey: string | undefined;

    beforeEach(() => {
      prevKey = process.env.HARNESS_CONSOLE_SIGNING_KEY;
      mocks.fetchMock.mockReset();
      tempRoot = mkdtempSync(join(tmpdir(), "eval-steering-cli-"));
      repoDir = join(tempRoot, "sample-repo");
      mkdirSync(join(repoDir, ".claude", "console"), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "eval@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Evaluator"], { cwd: repoDir });
      execFileSync("git", ["remote", "add", "origin", "https://github.com/eval/sample-repo.git"], { cwd: repoDir });

      writeFileSync(join(repoDir, "progress.json"), '{"status":"building","current_sprint":"BL-STEERING-V1"}\n');
      writeFileSync(join(repoDir, "features.json"), '{"batch":"BL-STEERING-V1","features":[]}\n');
      writeFileSync(join(repoDir, "autonomy-policy.json"), '{"enabled":true}\n');
      writeFileSync(join(repoDir, "harness-rules.md"), "# Harness rules\n");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed"], { cwd: repoDir });

      const pair = generateKeyPairSync("ed25519");
      privPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      pubPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
      process.env.HARNESS_CONSOLE_SIGNING_KEY = privPem;
      writeFileSync(join(repoDir, ".claude", "console", "console.pub"), pubPem);
    });

    afterEach(() => {
      if (prevKey === undefined) delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
      else process.env.HARNESS_CONSOLE_SIGNING_KEY = prevKey;
      rmSync(tempRoot, { recursive: true, force: true });
    });

    function buildEnvelope(overrides: Partial<HarnessSteeringPayload> = {}) {
      const now = new Date();
      const payload: HarnessSteeringPayload = {
        schema_version: 1,
        directive_id: "dir-eval-cli-1",
        project_id: "hp-eval-1",
        repo_key: "github.com/eval/sample-repo",
        kind: "pause",
        target_batch: "BL-STEERING-V1",
        reason: "暂停并核验签名指令 🚦",
        issuer: "eval@example.com",
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 3600_000).toISOString(),
        nonce: "nonce-eval-123456",
        ...overrides
      };
      return { ...payload, sig: signHarnessPayload(payload) };
    }

    const cfg = () => ({
      serverUrl: "https://console.example.invalid",
      projectRoots: [tempRoot],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false }
    });

    it("writes 0600 steering.json atomically, leaves state files & git HEAD untouched, and deletes on revoke", async () => {
      const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
      const progressBefore = readFileSync(join(repoDir, "progress.json"), "utf8");
      const featuresBefore = readFileSync(join(repoDir, "features.json"), "utf8");
      const policyBefore = readFileSync(join(repoDir, "autonomy-policy.json"), "utf8");

      const envelope = buildEnvelope();
      mocks.fetchMock.mockImplementation(async (_url: unknown, init?: { method?: string }) => {
        if (init?.method === "POST") {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              projects: [
                {
                  harnessProjectId: "hp-eval-1",
                  repoKey: "github.com/eval/sample-repo",
                  activeDirective: { directiveId: envelope.directive_id, status: "pending", envelope }
                }
              ]
            })
        };
      });

      const delivered = await applyHarnessSteeringDirectives(cfg());
      expect(delivered.deliveredSteering).toBe(1);
      expect(delivered.issues).toEqual([]);

      const steeringPath = join(repoDir, ".claude", "console", "steering.json");
      expect(existsSync(steeringPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(steeringPath).mode & 0o777).toBe(0o600);
      }
      expect(validateSignedSteeringEnvelope(JSON.parse(readFileSync(steeringPath, "utf8"))).ok).toBe(true);

      // Revoke / clear
      mocks.fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            projects: [
              { harnessProjectId: "hp-eval-1", repoKey: "github.com/eval/sample-repo", activeDirective: null }
            ]
          })
      });
      const revoked = await applyHarnessSteeringDirectives(cfg());
      expect(revoked.revokedSteering).toBe(1);
      expect(existsSync(steeringPath)).toBe(false);

      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim()).toBe(headBefore);
      expect(readFileSync(join(repoDir, "progress.json"), "utf8")).toBe(progressBefore);
      expect(readFileSync(join(repoDir, "features.json"), "utf8")).toBe(featuresBefore);
      expect(readFileSync(join(repoDir, "autonomy-policy.json"), "utf8")).toBe(policyBefore);
    });

    it("rejects tampered signature fail-closed and reports rejected ACK without writing steering.json", async () => {
      const envelope = buildEnvelope();
      const tampered = { ...envelope, reason: "Tampered reason" };
      const ackBodies: unknown[] = [];

      mocks.fetchMock.mockImplementation(async (_url: unknown, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST") {
          ackBodies.push(JSON.parse(init.body ?? "{}"));
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              projects: [
                {
                  harnessProjectId: "hp-eval-1",
                  repoKey: "github.com/eval/sample-repo",
                  activeDirective: { directiveId: tampered.directive_id, status: "pending", envelope: tampered }
                }
              ]
            })
        };
      });

      const res = await applyHarnessSteeringDirectives(cfg());
      expect(res.deliveredSteering).toBe(0);
      expect(res.issues.some((i) => i.code === "invalid_steering_signature")).toBe(true);
      expect(existsSync(join(repoDir, ".claude", "console", "steering.json"))).toBe(false);
      expect(ackBodies).toEqual([
        { directiveId: tampered.directive_id, outcome: "rejected", error: "invalid_signature" }
      ]);
    });
  });

  const opensslBin = findOpenSsl();
  describe.skipIf(!opensslBin || process.platform === "win32")(
    "3. Live Node × OpenSSL cross-language Ed25519 verify & negative fail-closed probes",
    () => {
      let tempRoot = "";
      let repoDir = "";
      let validatorPath = "";
      let prevKey: string | undefined;

      beforeEach(() => {
        prevKey = process.env.HARNESS_CONSOLE_SIGNING_KEY;
        tempRoot = mkdtempSync(join(tmpdir(), "eval-steering-openssl-"));
        repoDir = join(tempRoot, "repo");
        mkdirSync(join(repoDir, ".claude", "console"), { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["remote", "add", "origin", "git@github.com:eval/openssl-probe.git"], { cwd: repoDir });
        validatorPath = join(repoDir, ".claude", "console", "validate-steering.sh");
        copyFileSync(join(ROOT, ".claude", "console", "validate-steering.sh"), validatorPath);
      });

      afterEach(() => {
        if (prevKey === undefined) delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
        else process.env.HARNESS_CONSOLE_SIGNING_KEY = prevKey;
        rmSync(tempRoot, { recursive: true, force: true });
      });

      function runValidator(args: string[], stdin?: string, cwd = repoDir) {
        return spawnSync("bash", [validatorPath, ...args], {
          cwd,
          input: stdin,
          encoding: "utf8",
          env: { ...process.env, HARNESS_OPENSSL: opensslBin! }
        });
      }

      it("verifies UTF-8 Chinese+emoji Node-signed envelope in bash and fails closed (exit 2) on tamper/expiry/repo mismatch/missing pub/symlink", () => {
        const pair = generateKeyPairSync("ed25519");
        process.env.HARNESS_CONSOLE_SIGNING_KEY = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
        const pubPath = join(repoDir, ".claude", "console", "console.pub");
        writeFileSync(pubPath, pair.publicKey.export({ type: "spki", format: "pem" }).toString());

        const now = new Date();
        const validPayload: HarnessSteeringPayload = {
          schema_version: 1,
          directive_id: "dir-openssl-1",
          project_id: "proj-openssl-1",
          repo_key: "github.com/eval/openssl-probe",
          kind: "cancel",
          target_batch: "BL-STEERING-V1",
          reason: "跨语言中文+emoji验签测试 🛡️🚀",
          issuer: "eval@example.com",
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 3600_000).toISOString(),
          nonce: "nonce-openssl-123456"
        };
        const validEnvelope = { ...validPayload, sig: signHarnessPayload(validPayload) };
        const steeringPath = join(repoDir, ".claude", "console", "steering.json");
        writeFileSync(steeringPath, JSON.stringify(validEnvelope, null, 2));

        // 1) guard valid
        const guardOk = runValidator(["guard", steeringPath, pubPath, "--repo-root", repoDir]);
        expect(guardOk.status, guardOk.stderr).toBe(0);

        // 2) hook targeting steering.json -> exit 0
        const hookOk = runValidator(
          ["hook"],
          JSON.stringify({ tool_input: { file_path: ".claude/console/steering.json" } })
        );
        expect(hookOk.status, hookOk.stderr).toBe(0);

        // 3) hook targeting unrelated file -> exit 0 immediately
        const hookUnrelated = runValidator(
          ["hook"],
          JSON.stringify({ tool_input: { file_path: "progress.json" } })
        );
        expect(hookUnrelated.status).toBe(0);

        // 4) tampered reason -> exit 2
        const tamperedPath = join(tempRoot, "tampered.json");
        writeFileSync(tamperedPath, JSON.stringify({ ...validEnvelope, reason: "Evil tampered reason" }));
        expect(runValidator(["guard", tamperedPath, pubPath, "--repo-root", repoDir]).status).toBe(2);

        // 5) expired expires_at -> exit 2
        const expiredPayload: HarnessSteeringPayload = {
          ...validPayload,
          issued_at: new Date(now.getTime() - 120_000).toISOString(),
          expires_at: new Date(now.getTime() - 60_000).toISOString()
        };
        const expiredPath = join(tempRoot, "expired.json");
        writeFileSync(expiredPath, JSON.stringify({ ...expiredPayload, sig: signHarnessPayload(expiredPayload) }));
        expect(runValidator(["guard", expiredPath, pubPath, "--repo-root", repoDir]).status).toBe(2);

        // 6) wrong repo_key -> exit 2
        const wrongRepoPayload: HarnessSteeringPayload = {
          ...validPayload,
          repo_key: "github.com/eval/wrong-repo"
        };
        const wrongRepoPath = join(tempRoot, "wrong-repo.json");
        writeFileSync(wrongRepoPath, JSON.stringify({ ...wrongRepoPayload, sig: signHarnessPayload(wrongRepoPayload) }));
        expect(runValidator(["guard", wrongRepoPath, pubPath, "--repo-root", repoDir]).status).toBe(2);

        // 7) missing console.pub -> exit 2
        expect(runValidator(["guard", steeringPath, join(tempRoot, "missing.pub"), "--repo-root", repoDir]).status).toBe(2);

        // 8) symlinked steering.json -> exit 2
        const symlinkPath = join(tempRoot, "symlink-steering.json");
        symlinkSync(steeringPath, symlinkPath);
        expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
        expect(runValidator(["guard", symlinkPath, pubPath, "--repo-root", repoDir]).status).toBe(2);
      });
    }
  );

  describe("4. Live gate-arbiter.workflow.js steering probe", () => {
    async function runArbiter(steering: unknown) {
      const source = readNormalized(".claude/autonomous/gate-arbiter.workflow.js").replace(
        "export const meta =",
        "const meta ="
      );
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
        ...args: string[]
      ) => (args: unknown, agent: unknown, phase: unknown) => Promise<Record<string, unknown>>;
      const workflow = new AsyncFunction("args", "agent", "phase", source);

      const dispatches: string[] = [];
      const result = await workflow(
        {
          state: {
            status: "building",
            current_sprint: "BL-STEERING-V1",
            fix_rounds: 0,
            features: [{ id: "F001", executor: "generator", status: "pending" }],
            head_sha: "a".repeat(40),
            spec_path: "docs/specs/BL-STEERING-V1-spec.md",
            role_assignments: null
          },
          policy: {
            enabled: true,
            expires_at: "2099-01-01T00:00:00Z",
            batch_scope: "BL-STEERING-V1",
            budget: { max_tokens: 1000, max_cost_usd: 100, max_wakes: 10, max_fix_rounds: 3 },
            auto_cross: ["A", "B"]
          },
          ledger: { tokens: 0, cost_usd: 0, wake_n: 1, same_feature_fail_streak: 0 },
          now: "2026-12-10T02:00:00Z",
          registry: { agents: [] },
          steering
        },
        async (_prompt: string, options: { agentType?: string }) => {
          dispatches.push(options?.agentType ?? "unknown");
          if (options?.agentType === "spec-lock-critic") return { violation: false, detail: "clean" };
          return { status: "completed", summary: "ok", proposed_next: "verifying" };
        },
        () => {}
      );
      return { result, dispatches };
    }

    it("enforces HALT on pause/cancel with 0 dispatches, ADVANCE+passthrough on note, and ignores expired/out-of-scope", async () => {
      const pause = await runArbiter({
        directive_id: "d-pause",
        kind: "pause",
        target_batch: null,
        reason: "Pause batch",
        issued_at: "2026-12-10T01:00:00Z",
        expires_at: "2026-12-10T03:00:00Z"
      });
      expect(pause.result.decision).toBe("HALT");
      expect(pause.result.reasons).toEqual(["steering_pause"]);
      expect(pause.dispatches).toHaveLength(0);

      const cancel = await runArbiter({
        directive_id: "d-cancel",
        kind: "cancel",
        target_batch: "BL-STEERING-V1",
        reason: "Cancel batch",
        issued_at: "2026-12-10T01:00:00Z",
        expires_at: "2026-12-10T03:00:00Z"
      });
      expect(cancel.result.decision).toBe("HALT");
      expect(cancel.result.reasons).toEqual(["steering_cancel"]);
      expect(cancel.dispatches).toHaveLength(0);

      const note = await runArbiter({
        directive_id: "d-note",
        kind: "note",
        target_batch: "BL-STEERING-V1",
        reason: "Check CRLF normalization",
        issued_at: "2026-12-10T01:00:00Z",
        expires_at: "2026-12-10T03:00:00Z"
      });
      expect(note.result.decision).toBe("ADVANCE");
      expect(note.result.steering_note).toMatchObject({
        directive_id: "d-note",
        reason: "Check CRLF normalization"
      });
      expect(note.dispatches.length).toBeGreaterThan(0);

      const expired = await runArbiter({
        directive_id: "d-exp",
        kind: "pause",
        target_batch: null,
        reason: "Expired",
        issued_at: "2026-12-10T00:00:00Z",
        expires_at: "2026-12-10T02:00:00Z"
      });
      expect(expired.result.decision).toBe("ADVANCE");
      expect(expired.result.steering_note).toBeNull();

      const outOfScope = await runArbiter({
        directive_id: "d-oos",
        kind: "cancel",
        target_batch: "BL-OTHER",
        reason: "Other batch",
        issued_at: "2026-12-10T01:00:00Z",
        expires_at: "2026-12-10T03:00:00Z"
      });
      expect(outOfScope.result.decision).toBe("ADVANCE");
      expect(outOfScope.result.steering_note).toBeNull();
    });
  });

  describe("5. Symmetric i18n, client message pruning & Live timeline merge", () => {
    it("verifies full en/zh-CN i18n symmetry and pickClientMessages steering delivery", () => {
      const en = JSON.parse(readNormalized("messages/en.json")) as Record<string, unknown>;
      const zh = JSON.parse(readNormalized("messages/zh-CN.json")) as Record<string, unknown>;
      expect(flattenKeys(en)).toEqual(flattenKeys(zh));

      const clientEn = pickClientMessages(en as never) as { harness?: { steering?: unknown } };
      expect(clientEn.harness?.steering).toBeDefined();

      const merged = mergeLiveTimeline([], [], [
        {
          id: "st-1",
          directiveId: "dir-1",
          kind: "note",
          targetBatch: "BL-STEERING-V1",
          reason: "Operator note",
          status: "delivered",
          issuedBy: "op@example.com",
          issuedAt: "2026-12-10T01:10:00Z",
          expiresAt: "2026-12-10T02:10:00Z"
        }
      ]);
      expect(merged).toHaveLength(1);
      expect(merged[0]).toMatchObject({
        id: "steering:st-1",
        source: "steering",
        kind: "steering_directive",
        fromValue: "note",
        toValue: "delivered",
        detail: "Operator note"
      });
    });
  });
});
