import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@/server/harness-sign";

let tempHome = "";
let projectsRoot = "";

function git(cwd: string, args: string[], withIdentity = true): string {
  const fullArgs = withIdentity
    ? ["-c", "user.name=Probe", "-c", "user.email=probe@example.test", ...args]
    : args;
  return execFileSync("git", fullArgs, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

function setupHome(home: string, root: string) {
  const dir = join(home, ".tokenizer");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      serverUrl: "https://example.test",
      projectRoots: [root],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false }
    })
  );
  writeFileSync(join(dir, "device.json"), JSON.stringify({ id: "dev-probe", name: "Probe" }));
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ deviceToken: "tok-probe" }));
}

function makeSignedDecision(privateKeyPem: string, gateId: string) {
  const payload = {
    gate_id: gateId,
    action: "approve" as const,
    by: "probe@example.test",
    at: "2026-12-06T12:00:00.000Z",
    scope: { once: true }
  };
  const sig = edSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKeyPem).toString("base64");
  return { ...payload, sig };
}

function createGateRepo(name: string) {
  const repoDir = join(projectsRoot, name);
  mkdirSync(join(repoDir, ".claude", "console"), { recursive: true });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  writeFileSync(join(repoDir, ".claude", "console", "console.pub"), publicKey);
  writeFileSync(join(repoDir, "harness-rules.md"), "# rules\n");
  writeFileSync(
    join(repoDir, "progress.json"),
    JSON.stringify(
      {
        status: "verifying",
        current_sprint: "B1",
        pending_gate: {
          id: "gate-1",
          kind: "phase_advance",
          batch: "B1",
          from_status: "verifying",
          to_status: "done",
          detail: "approve?",
          evidence: [],
          raised_at: "2026-12-06T11:00:00.000Z",
          raised_by: "autodriver"
        }
      },
      null,
      2
    )
  );
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["remote", "add", "origin", `https://github.com/example/${name}.git`]);
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return { repoDir, privateKey };
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6a-R1-04", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.useRealTimers();
    tempHome = realpathSync(mkdtempSync(join(tmpdir(), "tokenizer-falsify-s6a-r1-04-")));
    projectsRoot = join(tempHome, "projects");
    mkdirSync(projectsRoot, { recursive: true });
    setupHome(tempHome, projectsRoot);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("node:os");
    vi.doUnmock("node:fs");
    vi.doUnmock("@/cli/fetch");
    vi.doUnmock("@/cli/harness");
    vi.doUnmock("@/cli/sync");
    vi.doUnmock("@/cli/config");
    vi.doUnmock("@/cli/cursor");
    vi.doUnmock("@/cli/collect");
    vi.doUnmock("@/quota/run");
    vi.doUnmock("@/cli/agent-lock");
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = "";
      projectsRoot = "";
    }
  });

  it("confirms part 3 without synthetic index.lock: failing git commit (e.g. pre-commit hook) leaves progress.json staged & uncommitted while returning applied=1", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const { repoDir, privateKey } = createGateRepo("hook-fail-proj");
    // Simulate a failing pre-commit hook (no synthetic .git/index.lock needed).
    const hookPath = join(repoDir, ".git", "hooks", "pre-commit");
    writeFileSync(hookPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const decision = makeSignedDecision(privateKey, "gate-1");
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (url: string) => {
        if (url.endsWith("/api/harness/decisions")) {
          return new Response(
            JSON.stringify({
              decisions: [{ repoKey: "github.com/example/hook-fail-proj", gate_id: "gate-1", decision }]
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    }));

    const { applyHarnessDecisions, buildReport, discoverHarnessRepos } = await import("@/cli/harness");
    const { readConfig } = await import("@/cli/config");
    const config = readConfig();

    const res = await applyHarnessDecisions(config);

    // git add succeeded, git commit failed due to pre-commit hook, yet applied=1 and issues=[]
    expect(res.applied).toBe(1);
    expect(res.issues).toEqual([]);
    const statusOut = execFileSync("git", ["status", "--porcelain", "--", "progress.json"], {
      cwd: repoDir,
      encoding: "utf8"
    });
    expect(statusOut.trimEnd()).toBe("M  progress.json");
    expect(git(repoDir, ["log", "-1", "--format=%s"], false)).toBe("init");

    const [repo] = discoverHarnessRepos(config);
    expect(buildReport(repo)?.gate).toBeNull();
  });

  it("checks in-process concurrency: single-threaded JS serializes lines 537-600 after await response.json(), whereas cross-process git contention reproduces the lockless collision", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const { repoDir, privateKey } = createGateRepo("concurrent-proj");
    const decision = makeSignedDecision(privateKey, "gate-1");

    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (url: string) => {
        if (url.endsWith("/api/harness/decisions")) {
          return new Response(
            JSON.stringify({
              decisions: [{ repoKey: "github.com/example/concurrent-proj", gate_id: "gate-1", decision }]
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    }));

    const { applyHarnessDecisions } = await import("@/cli/harness");
    const { readConfig } = await import("@/cli/config");
    const config = readConfig();

    // In-process: lines 537-600 are synchronous after `await response.json()`, so one wins and the other hits `already_decided` (spurious failure issue).
    const [r1, r2] = await Promise.all([applyHarnessDecisions(config), applyHarnessDecisions(config)]);
    expect(r1.applied + r2.applied).toBe(1);
    const allIssues = [...r1.issues, ...r2.issues];
    expect(allIssues).toEqual([
      { operation: "relay", project: "concurrent-proj", code: "already_decided", retryable: false }
    ]);
    const commitSubjects = execFileSync("git", ["log", "--format=%s"], {
      cwd: repoDir,
      encoding: "utf8"
    })
      .trim()
      .split("\n");
    expect(commitSubjects).toEqual(["chore(gate): relay gate-1 from console", "init"]);
    const written = JSON.parse(readFileSync(join(repoDir, "progress.json"), "utf8"));
    expect(written.pending_gate.decision.gate_id).toBe("gate-1");
  });

  it("confirms part 2: runAgent() runs runHarnessSync concurrently via tick() and runOnce() because runOnce() bypasses harnessInFlight", async () => {
    let currentInFlight = 0;
    let maxInFlight = 0;
    let callCount = 0;
    const pendingResolvers: Array<() => void> = [];

    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      return { ...actual, mkdirSync: vi.fn(), appendFileSync: vi.fn() };
    });
    vi.doMock("@/cli/agent-lock", () => ({
      acquireAgentLock: () => ({ path: join(tempHome, "agent.lock"), pid: process.pid, release: vi.fn() })
    }));
    vi.doMock("@/cli/config", () => ({
      readConfig: () => ({ serverUrl: "https://example.test", projectRoots: [], sources: {} }),
      readState: () => ({ lastEventActivityAt: null, lastQuotaRefreshAt: new Date().toISOString() }),
      updateState: vi.fn()
    }));
    vi.doMock("@/cli/cursor", () => ({
      readCursor: () => ({ files: {}, opencodeLastTimeCreated: 0 }),
      writeCursor: vi.fn()
    }));
    vi.doMock("@/cli/collect", () => ({
      collectEvents: () => ({ events: [], warnings: [] }),
      dedupeBySourceEventId: (e: unknown[]) => e,
      writeQueue: vi.fn()
    }));
    vi.doMock("@/cli/sync", () => ({
      heartbeat: vi.fn(async () => ({ deviceId: "dev", lastSeenAt: new Date().toISOString() })),
      readQueue: () => [],
      syncEvents: vi.fn(async () => ({ received: 0, inserted: 0, duplicates: 0 })),
      clearQueue: vi.fn()
    }));
    vi.doMock("@/quota/run", () => ({ runQuotaRefresh: vi.fn(async () => undefined) }));
    vi.doMock("@/cli/harness", () => ({
      runHarnessSync: vi.fn(async () => {
        callCount += 1;
        currentInFlight += 1;
        if (currentInFlight > maxInFlight) maxInFlight = currentInFlight;
        // First call (initial sync at startup) finishes immediately; later calls block to expose overlap
        if (callCount > 1) {
          await new Promise<void>((resolve) => pendingResolvers.push(resolve));
        }
        currentInFlight -= 1;
        return {
          reported: 0,
          failed: 0,
          skippedReports: [],
          skippedAppliedAcks: [],
          applied: 0,
          skipped: [],
          stagedIntents: 0,
          skippedModeIntents: [],
          issues: [],
          snapshot: {
            attemptedAt: new Date().toISOString(),
            status: "idle",
            reported: 0,
            failed: 0,
            relayed: 0,
            modeIntents: 0,
            issues: []
          },
          issueDetailsChanged: false,
          recovered: false
        };
      })
    }));

    vi.useFakeTimers();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const { runAgent } = await import("@/cli/agent");

    const agentPromise = runAgent({ heartbeatSeconds: 60, syncMinutes: 1 });
    // Flush startup beat() + sync()
    await vi.advanceTimersByTimeAsync(10);
    expect(callCount).toBe(1);

    // Advance 60s so tick() triggers BOTH sync() -> runOnce() -> runHarnessSync AND tick() -> runHarnessSync
    await vi.advanceTimersByTimeAsync(60_000);

    expect(callCount).toBe(3);
    expect(maxInFlight).toBe(2);

    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()?.();
    }
    await vi.advanceTimersByTimeAsync(0);
    process.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(60_000);
    await agentPromise;
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
