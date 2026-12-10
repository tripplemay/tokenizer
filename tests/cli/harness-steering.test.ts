import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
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
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signHarnessPayload } from "@/server/harness-sign";
import { applyHarnessSteeringDirectives, readLocalSteeringStatus } from "@/cli/harness-steering";
import type { HarnessSteeringPayload } from "@/shared/harness-steering";

const mocks = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  readCredentials: vi.fn(() => ({ deviceToken: "dev-tok-1", deviceId: "dev-1" })),
}));

vi.mock("@/cli/fetch", () => ({
  agentFetch: mocks.fetchMock,
}));

vi.mock("@/cli/config", async () => {
  const actual = await vi.importActual<typeof import("@/cli/config")>("@/cli/config");
  return {
    ...actual,
    readCredentials: mocks.readCredentials,
  };
});

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("CLI Step 5 steering sync (applyHarnessSteeringDirectives)", () => {
  let root: string;
  let repo: string;
  let privatePem: string;
  let publicPem: string;
  let progressInitial: string;
  let featuresInitial: string;
  let initialHead: string;

  beforeEach(() => {
    mocks.fetchMock.mockReset();
    root = mkdtempSync(join(tmpdir(), "tokenizer-steering-cli-"));
    repo = join(root, "repo-one");
    mkdirSync(join(repo, ".claude", "console"), { recursive: true });
    git(["init", "-q"], repo);
    git(["config", "user.email", "test@example.com"], repo);
    git(["config", "user.name", "Tester"], repo);
    git(["remote", "add", "origin", "git@github.com:example/repo-one.git"], repo);

    progressInitial = `${JSON.stringify({ status: "building", current_sprint: "BL-STEERING-V1" }, null, 2)}\n`;
    featuresInitial = `${JSON.stringify({ batch: "BL-STEERING-V1", features: [] }, null, 2)}\n`;
    writeFileSync(join(repo, "progress.json"), progressInitial);
    writeFileSync(join(repo, "features.json"), featuresInitial);
    writeFileSync(join(repo, "harness-rules.md"), "# rules\n");

    const pair = generateKeyPairSync("ed25519");
    privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    publicPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privatePem;
    writeFileSync(join(repo, ".claude", "console", "console.pub"), publicPem);

    git(["add", "."], repo);
    git(["commit", "-m", "init"], repo);
    initialHead = git(["rev-parse", "HEAD"], repo);
  });

  afterEach(() => {
    delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
    rmSync(root, { recursive: true, force: true });
  });

  function makeSignedEnvelope(overrides: Partial<HarnessSteeringPayload> = {}) {
    const now = new Date();
    const payload: HarnessSteeringPayload = {
      schema_version: 1,
      directive_id: "dir-cli-1",
      project_id: "proj-1",
      repo_key: "github.com/example/repo-one",
      kind: "pause",
      target_batch: "BL-STEERING-V1",
      reason: "暂停并检查回归",
      issuer: "operator@example.com",
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 3600_000).toISOString(),
      nonce: "nonce-abcdef12",
      ...overrides,
    };
    const sig = signHarnessPayload(payload);
    return { ...payload, sig };
  }

  const config = () => ({
    serverUrl: "https://console.example.com",
    projectRoots: [root],
    sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false },
  });

  it("verifies Ed25519 signature, writes 0600 steering.json atomically, ACKs delivery, and preserves advisory-only boundaries", async () => {
    const envelope = makeSignedEnvelope();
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
                harnessProjectId: "proj-1",
                repoKey: "github.com/example/repo-one",
                activeDirective: { directiveId: envelope.directive_id, status: "pending", envelope },
              },
            ],
          }),
      };
    });

    const result = await applyHarnessSteeringDirectives(config());
    expect(result.deliveredSteering).toBe(1);
    expect(result.revokedSteering).toBe(0);
    expect(result.issues).toEqual([]);

    const steeringPath = join(repo, ".claude", "console", "steering.json");
    expect(existsSync(steeringPath)).toBe(true);
    expect(lstatSync(steeringPath).isSymbolicLink()).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(steeringPath).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(steeringPath, "utf8"))).toEqual(envelope);

    // Advisory-only guarantees: no edits to progress/features and zero new commits
    expect(readFileSync(join(repo, "progress.json"), "utf8")).toBe(progressInitial);
    expect(readFileSync(join(repo, "features.json"), "utf8")).toBe(featuresInitial);
    expect(git(["rev-parse", "HEAD"], repo)).toBe(initialHead);

    const statusList = readLocalSteeringStatus([
      { name: "repo-one", repoKey: "github.com/example/repo-one", path: repo },
    ]);
    expect(statusList[0]?.active).toBe(true);
    expect(statusList[0]?.directive?.kind).toBe("pause");

    // Revocation / null activeDirective removes local steering.json cleanly
    mocks.fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          projects: [
            { harnessProjectId: "proj-1", repoKey: "github.com/example/repo-one", activeDirective: null },
          ],
        }),
    });
    const cleanup = await applyHarnessSteeringDirectives(config());
    expect(cleanup.revokedSteering).toBe(1);
    expect(existsSync(steeringPath)).toBe(false);
  });

  it("fails closed without writing when signature is invalid, repo_key mismatches, console.pub is missing, or target is a symlink", async () => {
    const steeringPath = join(repo, ".claude", "console", "steering.json");

    // 1. Tampered reason -> invalid signature
    const tampered = makeSignedEnvelope();
    tampered.reason = "forged reason";
    mocks.fetchMock.mockImplementation(async (_url: unknown, init?: { method?: string }) => {
      if (init?.method === "POST") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            projects: [
              {
                harnessProjectId: "proj-1",
                repoKey: "github.com/example/repo-one",
                activeDirective: { directiveId: tampered.directive_id, status: "pending", envelope: tampered },
              },
            ],
          }),
      };
    });
    const badSig = await applyHarnessSteeringDirectives(config());
    expect(badSig.deliveredSteering).toBe(0);
    expect(badSig.issues[0]?.code).toBe("invalid_steering_signature");
    expect(existsSync(steeringPath)).toBe(false);

    // 2. Wrong repo_key
    const wrongRepo = makeSignedEnvelope({ repo_key: "github.com/other/repo" });
    mocks.fetchMock.mockImplementation(async (_url: unknown, init?: { method?: string }) => {
      if (init?.method === "POST") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            projects: [
              {
                harnessProjectId: "proj-1",
                repoKey: "github.com/example/repo-one",
                activeDirective: { directiveId: wrongRepo.directive_id, status: "pending", envelope: wrongRepo },
              },
            ],
          }),
      };
    });
    const repoMismatch = await applyHarnessSteeringDirectives(config());
    expect(repoMismatch.issues[0]?.code).toBe("repo_key_mismatch");
    expect(existsSync(steeringPath)).toBe(false);

    // 3. Missing console.pub
    rmSync(join(repo, ".claude", "console", "console.pub"));
    const valid = makeSignedEnvelope();
    mocks.fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          projects: [
            {
              harnessProjectId: "proj-1",
              repoKey: "github.com/example/repo-one",
              activeDirective: { directiveId: valid.directive_id, status: "pending", envelope: valid },
            },
          ],
        }),
    });
    const missingPub = await applyHarnessSteeringDirectives(config());
    expect(missingPub.issues[0]?.code).toBe("console_pub_missing");
    expect(existsSync(steeringPath)).toBe(false);

    // 4. Symlink target refused
    writeFileSync(join(repo, ".claude", "console", "console.pub"), publicPem);
    const outside = join(root, "outside.json");
    writeFileSync(outside, "{}");
    symlinkSync(outside, steeringPath);
    mocks.fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          projects: [
            {
              harnessProjectId: "proj-1",
              repoKey: "github.com/example/repo-one",
              activeDirective: { directiveId: valid.directive_id, status: "pending", envelope: valid },
            },
          ],
        }),
    });
    const sym = await applyHarnessSteeringDirectives(config());
    expect(sym.issues[0]?.code).toBe("symlink_refused");
    expect(readFileSync(outside, "utf8")).toBe("{}");
  });
});
