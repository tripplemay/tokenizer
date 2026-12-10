import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as edSign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    device: { updateMany: vi.fn(), findUnique: vi.fn() },
    deviceToken: { updateMany: vi.fn() },
    harnessModeIntent: { updateMany: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() }
  };
  return {
    fetchMock: vi.fn(),
    state: {} as Record<string, unknown>,
    updateStateSpy: vi.fn(),
    authenticateDeviceToken: vi.fn(),
    tx,
    prisma: {
      $transaction: vi.fn(),
      harnessModeIntent: {
        findFirst: vi.fn(),
        updateMany: vi.fn()
      }
    }
  };
});

vi.mock("@/cli/fetch", () => ({ agentFetch: (...args: unknown[]) => mocks.fetchMock(...args) }));
vi.mock("../../src/cli/fetch", () => ({ agentFetch: (...args: unknown[]) => mocks.fetchMock(...args) }));

vi.mock("@/cli/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cli/config")>();
  return {
    ...actual,
    readCredentials: () => ({ deviceToken: "dev-tok-evaluator" }),
    readState: () => mocks.state,
    updateState: (patch: Record<string, unknown>) => {
      mocks.state = { ...mocks.state, ...patch };
      mocks.updateStateSpy(patch);
    }
  };
});

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authenticateDeviceToken,
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
}));

vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));

import {
  applyHarnessModeIntents,
  readHarnessModeIntentTrace,
  runHarnessSync
} from "@/cli/harness";
import { runHarnessCommand } from "@/cli/harness-command";
import {
  MODE_INTENT_TRACE_LIMIT,
  parseModeIntentDeliveryState,
  recordModeIntentRetry,
  recordModeIntentTerminalFailure,
  type ModeIntentDeliveryState
} from "@/cli/harness-mode-intent-trace";
import { stageHarnessModeIntent, type RelayedModeIntent } from "@/cli/harness-mode-intents";
import type { TokenizerConfig } from "@/cli/config";
import {
  notifyFailedModeIntent,
  renderFailedModeIntentEmail
} from "@/server/harness-gate-notify";
import { canonicalJson } from "@/server/harness-sign";
import { parseHarnessSyncSnapshot } from "@/shared/harness-health";
import { POST as postRelay } from "../../app/api/harness/mode-intents/relay/route";

const NOW = new Date("2026-12-08T10:00:00.000Z");
const REPO_KEY = "github.com/acme/delivery-probe";
const VALID_SHA = "0123456789abcdef0123456789abcdef01234567";
const V9_HEADERS = {
  "x-tokenizer-agent-release-version": "1.2.1",
  "x-tokenizer-agent-feature-version": "9"
};

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitIn(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

function writeRepoFile(repoPath: string, rel: string, content: string): void {
  const full = join(repoPath, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function createTempHarnessRepo(): { root: string; repo: string; privateKey: KeyObject; head: string } {
  const root = makeTempDir("eval-mode-intent-root-");
  const repo = join(root, "my-project");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  gitIn(repo, ["config", "user.email", "eval@example.test"]);
  gitIn(repo, ["config", "user.name", "Evaluator"]);
  gitIn(repo, ["remote", "add", "origin", `https://${REPO_KEY}.git`]);

  const keys = generateKeyPairSync("ed25519");
  writeRepoFile(repo, ".claude/console/console.pub", keys.publicKey.export({ type: "spki", format: "pem" }).toString());
  writeRepoFile(repo, "harness-rules.md", "# rules\n");
  writeRepoFile(repo, "harness.json", `${JSON.stringify({ framework: {}, project: { name: "my-project" } }, null, 2)}\n`);
  writeRepoFile(repo, "progress.json", `${JSON.stringify({ status: "building", current_sprint: "BL-PROBE" }, null, 2)}\n`);
  writeRepoFile(repo, "features.json", `${JSON.stringify({ sprint: "BL-PROBE", features: [] }, null, 2)}\n`);
  gitIn(repo, ["add", "-A"]);
  gitIn(repo, ["commit", "-qm", "initial"]);

  return {
    root,
    repo,
    privateKey: keys.privateKey,
    head: gitIn(repo, ["rev-parse", "HEAD"])
  };
}

function makeSignedIntent(
  privateKey: KeyObject,
  expectedHeadSha: string,
  overrides: Record<string, unknown> = {}
): RelayedModeIntent {
  const payload = {
    intent_id: "intent-probe-1",
    repo_key: REPO_KEY,
    expected_head_sha: expectedHeadSha,
    desired: {
      execution: { profile: "fast", role_assignments: null },
      autonomy: { enabled: false }
    },
    issued_by: "owner@example.test",
    issued_at: "2026-12-08T09:00:00.000Z",
    intent_expires_at: "2099-12-09T10:00:00.000Z",
    ...overrides
  };
  return {
    projectId: "proj-1",
    repoKey: REPO_KEY,
    intent: {
      ...payload,
      sig: edSign(null, Buffer.from(canonicalJson(payload)), privateKey).toString("base64")
    } as RelayedModeIntent["intent"]
  };
}

function makeCliConfig(root: string): TokenizerConfig {
  return {
    serverUrl: "https://console.example.test",
    projectRoots: [root],
    sources: { claude: true, codex: true, opencode: true, aider: true, kimicode: true }
  };
}

function relayPostRequest(body: unknown) {
  return new Request("https://console.example.test/api/harness/mode-intents/relay", {
    method: "POST",
    headers: {
      authorization: "Bearer device-tok",
      "content-type": "application/json",
      ...V9_HEADERS
    },
    body: JSON.stringify(body)
  }) as never;
}

function failedIntentDbRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "mi-row-1",
    intentId: "intent-probe-1",
    payload: {
      intent_id: "intent-probe-1",
      desired: { execution: { profile: "heterogeneous" } }
    },
    failureCode: "head_mismatch",
    failureDetail: "retry grace exhausted after 5 attempts",
    failedAt: new Date("2026-12-08T10:05:00.000Z"),
    harnessProject: { id: "proj-1", name: "tokenizer", repoKey: REPO_KEY },
    user: { email: "issuer@example.test" },
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state = {};
  mocks.authenticateDeviceToken.mockResolvedValue({
    id: "tok-1",
    userId: "user-1",
    deviceId: "device-1"
  });
  mocks.tx.device.updateMany.mockResolvedValue({ count: 1 });
  mocks.tx.deviceToken.updateMany.mockResolvedValue({ count: 1 });
  mocks.tx.device.findUnique.mockResolvedValue({
    agentReleaseVersion: "1.2.1",
    agentFeatureVersion: 9
  });
  mocks.tx.harnessModeIntent.updateMany.mockResolvedValue({ count: 1 });
  mocks.tx.harnessModeIntent.findMany.mockResolvedValue([]);
  mocks.tx.harnessModeIntent.findFirst.mockResolvedValue({
    id: "mi-row-1",
    harnessProjectId: "proj-1",
    status: "relayed",
    stagedAt: null,
    stagedCommitSha: null,
    appliedAt: null,
    appliedBatch: null,
    failedAt: null,
    failureCode: null,
    failureDetail: null
  });
  mocks.prisma.$transaction.mockImplementation(
    async (cb: (tx: typeof mocks.tx) => unknown) => cb(mocks.tx)
  );
  mocks.prisma.harnessModeIntent.findFirst.mockResolvedValue(failedIntentDbRow());
  mocks.prisma.harnessModeIntent.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("F001: stageHarnessModeIntent real-git delivery-race and replay probes", () => {
  it("fast-forward stages cleanly on current HEAD when an unrelated commit lands after issuance", () => {
    const { repo, privateKey, head } = createTempHarnessRepo();
    const item = makeSignedIntent(privateKey, head);

    writeRepoFile(repo, "README.md", "unrelated work\n");
    gitIn(repo, ["add", "README.md"]);
    gitIn(repo, ["commit", "-qm", "unrelated commit"]);
    const currentHead = gitIn(repo, ["rev-parse", "HEAD"]);
    expect(currentHead).not.toBe(head);

    const res = stageHarnessModeIntent({ path: repo, repoKey: REPO_KEY }, item, NOW);
    expect(res).toMatchObject({
      status: "staged",
      intentId: "intent-probe-1",
      idempotent: false
    });
    if (res.status === "staged") {
      expect(res.stagedCommitSha).toBe(gitIn(repo, ["rev-parse", "HEAD"]));
      expect(res.stagedCommitSha).not.toBe(currentHead);
    }
    const stagedDoc = JSON.parse(readFileSync(join(repo, "harness.json"), "utf8"));
    expect(stagedDoc.project.mode_defaults.intent.intent_id).toBe("intent-probe-1");
  });

  it("rejects as retryable head_mismatch without overwriting when a commit after issuance touched harness.json", () => {
    const { repo, privateKey, head } = createTempHarnessRepo();
    const item = makeSignedIntent(privateKey, head);

    const modifiedHarness = `${JSON.stringify({ framework: {}, project: { name: "my-project", touched: true } }, null, 2)}\n`;
    writeRepoFile(repo, "harness.json", modifiedHarness);
    gitIn(repo, ["add", "harness.json"]);
    gitIn(repo, ["commit", "-qm", "touch harness.json"]);
    const headAfterTouch = gitIn(repo, ["rev-parse", "HEAD"]);

    const res = stageHarnessModeIntent({ path: repo, repoKey: REPO_KEY }, item, NOW);
    expect(res).toMatchObject({
      status: "retry",
      intentId: "intent-probe-1",
      failureCode: "head_mismatch"
    });
    expect(readFileSync(join(repo, "harness.json"), "utf8")).toBe(modifiedHarness);
    expect(gitIn(repo, ["rev-parse", "HEAD"])).toBe(headAfterTouch);
  });

  it("rejects as retryable head_mismatch on a diverged orphan commit", () => {
    const { repo, privateKey, head } = createTempHarnessRepo();
    const item = makeSignedIntent(privateKey, head);

    gitIn(repo, ["checkout", "--orphan", "diverged-branch"]);
    gitIn(repo, ["commit", "-qm", "orphan diverged"]);

    const res = stageHarnessModeIntent({ path: repo, repoKey: REPO_KEY }, item, NOW);
    expect(res).toMatchObject({
      status: "retry",
      intentId: "intent-probe-1",
      failureCode: "head_mismatch"
    });
    const doc = JSON.parse(readFileSync(join(repo, "harness.json"), "utf8"));
    expect(doc.project.mode_defaults).toBeUndefined();
  });

  it("rejects dirty harness.json as retryable harness_dirty without clobbering uncommitted edits", () => {
    const { repo, privateKey, head } = createTempHarnessRepo();
    const item = makeSignedIntent(privateKey, head);

    const dirtyContent = `${JSON.stringify({ framework: {}, project: { name: "dirty-local" } }, null, 2)}\n`;
    writeRepoFile(repo, "harness.json", dirtyContent);

    const res = stageHarnessModeIntent({ path: repo, repoKey: REPO_KEY }, item, NOW);
    expect(res).toMatchObject({
      status: "retry",
      intentId: "intent-probe-1",
      failureCode: "harness_dirty"
    });
    expect(readFileSync(join(repo, "harness.json"), "utf8")).toBe(dirtyContent);
  });

  it("checks consumed_mode_intents ledger BEFORE exactStoredIntent and returns immediate terminal intent_already_consumed", () => {
    const { repo, privateKey, head } = createTempHarnessRepo();
    const item = makeSignedIntent(privateKey, head);

    // Populate BOTH consumed_mode_intents AND exact mode_defaults to prove ledger wins over idempotency.
    const stagedAndConsumed = {
      framework: {},
      project: {
        name: "my-project",
        consumed_mode_intents: [
          {
            intent_id: item.intent.intent_id,
            applied_batch: "BL-PROBE",
            consumed_at: "2026-12-08T09:30:00.000Z"
          }
        ],
        mode_defaults: {
          intent: item.intent,
          staged_at: "2026-12-08T09:20:00.000Z"
        }
      }
    };
    writeRepoFile(repo, "harness.json", `${JSON.stringify(stagedAndConsumed, null, 2)}\n`);
    gitIn(repo, ["add", "harness.json"]);
    gitIn(repo, ["commit", "-qm", "record consumed ledger and mode_defaults"]);

    const res = stageHarnessModeIntent({ path: repo, repoKey: REPO_KEY }, item, NOW);
    expect(res).toMatchObject({
      status: "failed",
      intentId: "intent-probe-1",
      failureCode: "intent_already_consumed"
    });
  });

  it("also rejects replay when intent_id matches active progress.json.mode_intent.intent_id", () => {
    const { repo, privateKey, head } = createTempHarnessRepo();
    const item = makeSignedIntent(privateKey, head);
    writeRepoFile(
      repo,
      "progress.json",
      `${JSON.stringify({ status: "building", current_sprint: "BL-PROBE", mode_intent: { intent_id: "intent-probe-1" } }, null, 2)}\n`
    );
    gitIn(repo, ["add", "progress.json"]);
    gitIn(repo, ["commit", "-qm", "active progress mode_intent"]);

    const res = stageHarnessModeIntent({ path: repo, repoKey: REPO_KEY }, item, NOW);
    expect(res).toMatchObject({
      status: "failed",
      intentId: "intent-probe-1",
      failureCode: "intent_already_consumed"
    });
  });
});

describe("F002: bounded retry grace, durable cross-round trace, and state invariants", () => {
  it("withholds failed ACK for 4 attempts, escalates on 5th, preserves terminal trace across clean ticks, and keeps state.harness 7 keys", async () => {
    const { root, repo, privateKey, head } = createTempHarnessRepo();
    const mode = makeSignedIntent(privateKey, head);
    gitIn(repo, ["checkout", "--orphan", "diverged"]);
    gitIn(repo, ["commit", "-qm", "diverged"]);

    const postedAcks: Array<Record<string, unknown>> = [];
    let serveEmpty = false;
    mocks.fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      const u = String(url);
      if (u.includes("/api/harness/report")) {
        return { ok: true, json: async () => ({ harnessProjectId: "proj-1" }) };
      }
      if (u.includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") {
          postedAcks.push(JSON.parse(init.body ?? "{}"));
          return { ok: true, status: 200 };
        }
        return { ok: true, text: async () => JSON.stringify({ intents: serveEmpty ? [] : [mode] }) };
      }
      if (u.includes("/api/harness/steering/relay")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await applyHarnessModeIntents(makeCliConfig(root));
      expect(res.issues).toEqual([
        expect.objectContaining({ code: "head_mismatch", retryable: true })
      ]);
      expect(postedAcks).toHaveLength(0);
      expect(readHarnessModeIntentTrace()).toEqual([
        expect.objectContaining({ intentId: "intent-probe-1", attempts: attempt, terminal: false })
      ]);
    }

    const fifth = await applyHarnessModeIntents(makeCliConfig(root));
    expect(fifth.issues).toEqual([
      expect.objectContaining({ code: "head_mismatch", retryable: false })
    ]);
    expect(postedAcks).toEqual([
      expect.objectContaining({
        projectId: "proj-1",
        intentId: "intent-probe-1",
        status: "failed",
        failureCode: "head_mismatch",
        failureDetail: "retry grace exhausted after 5 attempts"
      })
    ]);

    serveEmpty = true;
    const cleanSync = await runHarnessSync(makeCliConfig(root));
    expect(cleanSync.snapshot.issues).toEqual([]);
    expect(Object.keys(mocks.state.harness as Record<string, unknown>).sort()).toEqual([
      "attemptedAt",
      "failed",
      "issues",
      "modeIntents",
      "relayed",
      "reported",
      "status"
    ]);
    expect(parseHarnessSyncSnapshot(mocks.state.harness)).toEqual(cleanSync.snapshot);
    expect(mocks.state.modeIntentDelivery).toBeDefined();
    expect(readHarnessModeIntentTrace()).toEqual([
      expect.objectContaining({
        intentId: "intent-probe-1",
        code: "head_mismatch",
        attempts: 5,
        terminal: true
      })
    ]);
  });

  it("escalates on 2nd attempt when 15-minute wall-clock grace expires", async () => {
    vi.useFakeTimers();
    const t0 = new Date("2026-12-08T10:00:00.000Z");
    vi.setSystemTime(t0);

    const { root, repo, privateKey, head } = createTempHarnessRepo();
    const mode = makeSignedIntent(privateKey, head);
    gitIn(repo, ["checkout", "--orphan", "diverged"]);
    gitIn(repo, ["commit", "-qm", "diverged"]);

    const postedAcks: Array<Record<string, unknown>> = [];
    mocks.fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      if (String(url).includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") {
          postedAcks.push(JSON.parse(init.body ?? "{}"));
          return { ok: true, status: 200 };
        }
        return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    const first = await applyHarnessModeIntents(makeCliConfig(root));
    expect(first.issues[0]).toMatchObject({ code: "head_mismatch", retryable: true });
    expect(postedAcks).toHaveLength(0);

    vi.setSystemTime(new Date(t0.getTime() + 15 * 60 * 1000));
    const second = await applyHarnessModeIntents(makeCliConfig(root));
    expect(second.issues[0]).toMatchObject({ code: "head_mismatch", retryable: false });
    expect(postedAcks).toEqual([
      expect.objectContaining({
        status: "failed",
        failureCode: "head_mismatch",
        failureDetail: "retry grace exhausted after 2 attempts"
      })
    ]);
  });

  it("retains exhausted retry count without resetting grace when terminal failed ACK fails over network", async () => {
    const { root, repo, privateKey, head } = createTempHarnessRepo();
    const mode = makeSignedIntent(privateKey, head);
    gitIn(repo, ["checkout", "--orphan", "diverged"]);
    gitIn(repo, ["commit", "-qm", "diverged"]);

    let ackShouldFail = true;
    const postedAcks: Array<Record<string, unknown>> = [];
    mocks.fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      if (String(url).includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") {
          if (ackShouldFail) throw new TypeError("network reset");
          postedAcks.push(JSON.parse(init.body ?? "{}"));
          return { ok: true, status: 200 };
        }
        return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    for (let i = 0; i < 4; i += 1) {
      await applyHarnessModeIntents(makeCliConfig(root));
    }

    const fifth = await applyHarnessModeIntents(makeCliConfig(root));
    expect(fifth.issues).toContainEqual(expect.objectContaining({ code: "network_error", retryable: true }));
    expect(postedAcks).toHaveLength(0);
    const persistedAfterFail = parseModeIntentDeliveryState(mocks.state.modeIntentDelivery);
    expect(persistedAfterFail.retries["proj-1:intent-probe-1"]).toMatchObject({ attempts: 5 });

    ackShouldFail = false;
    await applyHarnessModeIntents(makeCliConfig(root));
    expect(postedAcks).toEqual([
      expect.objectContaining({
        status: "failed",
        failureCode: "head_mismatch",
        failureDetail: "retry grace exhausted after 6 attempts"
      })
    ]);
    const persistedAfterSuccess = parseModeIntentDeliveryState(mocks.state.modeIntentDelivery);
    expect(persistedAfterSuccess.retries).toEqual({});
    expect(persistedAfterSuccess.failures[0]).toMatchObject({
      intentId: "intent-probe-1",
      attempts: 6,
      terminal: true
    });
  });
});

describe("F002: trace sanitization probes & offline --intents CLI", () => {
  it("sanitizes hostile repoKey, rejects control chars in intentId, and caps ring buffer at 50 entries", () => {
    const state: ModeIntentDeliveryState = { retries: {}, failures: [] };

    for (let i = 1; i <= 60; i += 1) {
      recordModeIntentRetry(state, {
        projectId: "proj-1",
        intentId: `intent-${i}`,
        project: "my-project",
        repoKey: i === 1 ? "/etc/passwd" : i === 2 ? "Bearer secret" : "github.com/acme/repo",
        code: "head_mismatch",
        now: new Date(NOW.getTime() + i * 1000)
      });
    }
    expect(state.failures).toHaveLength(MODE_INTENT_TRACE_LIMIT);
    expect(Object.keys(state.retries)).toHaveLength(MODE_INTENT_TRACE_LIMIT);
    expect(state.failures[0].intentId).toBe("intent-11");
    expect(state.failures.at(-1)?.intentId).toBe("intent-60");

    recordModeIntentTerminalFailure(state, {
      projectId: "proj-1",
      intentId: "bad\u0007control\nid",
      project: "/abs/secret/path",
      repoKey: "/etc/passwd",
      code: "bad code with spaces!",
      timestamp: NOW.toISOString()
    });
    const last = state.failures.at(-1)!;
    expect(last.intentId).toBe("invalid");
    expect(last.project).toBeNull();
    expect(last.repoKey).toBe("unknown");
    expect(last.code).toBe("local_error");
    expect(last.terminal).toBe(true);

    const parsed = parseModeIntentDeliveryState({
      retries: {
        bad: {
          intentId: "bad\nid",
          projectId: "proj-1",
          project: "p",
          repoKey: "Bearer secret",
          code: "head_mismatch",
          attempts: 1,
          firstSeenAt: NOW.toISOString(),
          lastAttemptAt: NOW.toISOString()
        },
        hostile: {
          intentId: "intent-safe-1",
          projectId: "proj-1",
          project: "p",
          repoKey: "Bearer secret",
          code: "head_mismatch",
          attempts: 2,
          firstSeenAt: NOW.toISOString(),
          lastAttemptAt: NOW.toISOString()
        }
      },
      failures: [
        {
          intentId: "bad\u0000id",
          projectId: "proj-1",
          project: "p",
          repoKey: "/etc/passwd",
          code: "head_mismatch",
          timestamp: NOW.toISOString(),
          attempts: 1,
          terminal: true
        },
        {
          intentId: "intent-safe-2",
          projectId: "proj-1",
          project: "p",
          repoKey: "/etc/passwd",
          code: "head_mismatch",
          timestamp: NOW.toISOString(),
          attempts: 3,
          terminal: true
        }
      ]
    });
    expect(Object.keys(parsed.retries)).toEqual(["proj-1:intent-safe-1"]);
    expect(parsed.retries["proj-1:intent-safe-1"].repoKey).toBe("unknown");
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0]).toMatchObject({
      intentId: "intent-safe-2",
      repoKey: "unknown",
      terminal: true
    });
  });

  it("runs tokenizer harness --intents [--json] completely offline without readConfig or runHarnessSync", async () => {
    mocks.state = {
      modeIntentDelivery: {
        retries: {},
        failures: [
          {
            intentId: "intent-offline-1",
            projectId: "proj-1",
            project: "tokenizer",
            repoKey: REPO_KEY,
            code: "head_mismatch",
            timestamp: "2026-12-08T10:00:00.000Z",
            attempts: 5,
            terminal: true
          }
        ]
      }
    };

    const lines: string[] = [];
    const offlineDeps = {
      readConfig: () => {
        throw new Error("readConfig must not be called for --intents");
      },
      discoverHarnessRepos: () => {
        throw new Error("discoverHarnessRepos must not be called for --intents");
      },
      formatHarnessModeLine: () => "",
      runHarnessSync: async () => {
        throw new Error("runHarnessSync must not be called for --intents");
      },
      readHarnessSyncSnapshot: () => null,
      readHarnessModeIntentTrace,
      write: (line: string) => lines.push(line)
    };

    await runHarnessCommand({ intents: true }, offlineDeps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("intent-offline-1");
    expect(lines[0]).toContain("code=head_mismatch");
    expect(lines[0]).toContain("status=terminal");

    lines.length = 0;
    await runHarnessCommand({ intents: true, json: true }, offlineDeps);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual([
      expect.objectContaining({
        intentId: "intent-offline-1",
        code: "head_mismatch",
        attempts: 5,
        terminal: true
      })
    ]);
  });
});

describe("F003 & F004: notifyFailedModeIntent and POST /api/harness/mode-intents/relay probes", () => {
  const scope = {
    userId: "user-1",
    harnessProjectId: "proj-1",
    intentId: "intent-probe-1",
    requestOrigin: "https://console.example.test"
  };

  it("skips DB and fetch silently when AUTH_RESEND_KEY is absent", async () => {
    vi.stubEnv("AUTH_RESEND_KEY", "");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(notifyFailedModeIntent(scope)).resolves.toBeUndefined();
    expect(mocks.prisma.harnessModeIntent.findFirst).not.toHaveBeenCalled();
    expect(mocks.prisma.harnessModeIntent.updateMany).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("prevents duplicate email when atomic notifiedAt claim count === 0", async () => {
    vi.stubEnv("AUTH_RESEND_KEY", "re_eval_key");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    mocks.prisma.harnessModeIntent.updateMany.mockResolvedValue({ count: 0 });

    await expect(notifyFailedModeIntent(scope)).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.prisma.harnessModeIntent.updateMany).toHaveBeenCalledTimes(1);
  });

  it("resets notifiedAt to null on Resend HTTP 500 or network reject ONLY after claim succeeded", async () => {
    vi.stubEnv("AUTH_RESEND_KEY", "re_eval_key");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));

    await expect(notifyFailedModeIntent(scope)).resolves.toBeUndefined();
    expect(mocks.prisma.harnessModeIntent.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.prisma.harnessModeIntent.updateMany.mock.calls[1][0]).toEqual({
      where: { id: "mi-row-1", status: "failed" },
      data: { notifiedAt: null }
    });

    vi.clearAllMocks();
    mocks.prisma.harnessModeIntent.findFirst.mockResolvedValue(failedIntentDbRow());
    mocks.prisma.harnessModeIntent.updateMany.mockResolvedValue({ count: 1 });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("resend network reject")));
    await expect(notifyFailedModeIntent(scope)).resolves.toBeUndefined();
    expect(mocks.prisma.harnessModeIntent.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.prisma.harnessModeIntent.updateMany.mock.calls[1][0]).toEqual({
      where: { id: "mi-row-1", status: "failed" },
      data: { notifiedAt: null }
    });

    vi.clearAllMocks();
    mocks.prisma.harnessModeIntent.findFirst.mockResolvedValue(failedIntentDbRow());
    mocks.prisma.harnessModeIntent.updateMany.mockRejectedValueOnce(new Error("db error before claim"));
    await expect(notifyFailedModeIntent(scope)).resolves.toBeUndefined();
    expect(mocks.prisma.harnessModeIntent.updateMany).toHaveBeenCalledTimes(1);
  });

  it("renders failed mode intent email without signatures, tokens, or local paths", () => {
    const { subject, text } = renderFailedModeIntentEmail({
      projectName: "tokenizer",
      repoKey: REPO_KEY,
      intentId: "intent-probe-1",
      profile: "heterogeneous",
      failureCode: "head_mismatch",
      failureDetail: "retry grace exhausted after 5 attempts",
      failedAt: NOW,
      consoleUrl: "https://console.example.test/harness/proj-1"
    });
    expect(subject).toContain("head_mismatch");
    expect(text).toContain("intent-probe-1");
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain("sig");
  });

  it("triggers notification outside tx on POST failed and still returns 200 if notification fails internally", async () => {
    vi.stubEnv("AUTH_RESEND_KEY", "re_eval_key");
    const callOrder: string[] = [];
    mocks.tx.harnessModeIntent.updateMany.mockImplementation(async () => {
      callOrder.push("tx:update");
      return { count: 1 };
    });
    mocks.prisma.harnessModeIntent.findFirst.mockImplementation(async () => {
      callOrder.push("notify:findFirst");
      throw new Error("post-tx notification db outage");
    });
    vi.stubGlobal("fetch", vi.fn());

    const res = await postRelay(
      relayPostRequest({
        projectId: "proj-1",
        intentId: "intent-probe-1",
        status: "failed",
        failedAt: NOW.toISOString(),
        failureCode: "head_mismatch",
        failureDetail: "retry grace exhausted after 5 attempts"
      })
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, status: "failed", idempotent: false });
    expect(callOrder).toEqual(["tx:update", "notify:findFirst"]);
  });

  it("does not trigger notification on POST staged, applied, or 4xx errors", async () => {
    vi.stubEnv("AUTH_RESEND_KEY", "re_eval_key");
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchSpy);

    const stagedRes = await postRelay(
      relayPostRequest({
        projectId: "proj-1",
        intentId: "intent-probe-1",
        status: "staged",
        stagedAt: NOW.toISOString(),
        stagedCommitSha: VALID_SHA
      })
    );
    expect(stagedRes.status).toBe(200);

    mocks.tx.harnessModeIntent.findFirst.mockResolvedValueOnce({
      id: "mi-row-1",
      harnessProjectId: "proj-1",
      status: "staged",
      stagedAt: NOW,
      stagedCommitSha: VALID_SHA,
      appliedAt: null,
      appliedBatch: null,
      failedAt: null,
      failureCode: null,
      failureDetail: null
    });
    const appliedRes = await postRelay(
      relayPostRequest({
        projectId: "proj-1",
        intentId: "intent-probe-1",
        status: "applied",
        appliedAt: NOW.toISOString(),
        appliedBatch: "BL-PROBE"
      })
    );
    expect(appliedRes.status).toBe(200);

    mocks.tx.harnessModeIntent.findFirst.mockResolvedValueOnce(null);
    const notFoundRes = await postRelay(
      relayPostRequest({
        projectId: "proj-1",
        intentId: "intent-missing",
        status: "failed",
        failedAt: NOW.toISOString(),
        failureCode: "head_mismatch"
      })
    );
    expect(notFoundRes.status).toBe(404);

    expect(mocks.prisma.harnessModeIntent.findFirst).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
