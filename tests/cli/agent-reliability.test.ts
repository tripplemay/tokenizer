import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@/server/harness-sign";
import { scanHarnessDispatchRuns } from "@/cli/harness-dispatch";
import type { UsageEventInput } from "@/shared/usage";

let tempHome = "";
let projectsRoot = "";

function makeEvent(id: string, occurredAt: string, extraPadBytes = 0): UsageEventInput {
  return {
    source: "codex",
    sourceEventId: id,
    occurredAt,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    ...(extraPadBytes > 0 ? { rawJson: { pad: "x".repeat(extraPadBytes) } } : {})
  };
}

function runGit(cwd: string, args: string[]) {
  return execFileSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  tempHome = realpathSync(mkdtempSync(join(tmpdir(), "tk-agent-rel-")));
  projectsRoot = join(tempHome, "projects");
  mkdirSync(projectsRoot, { recursive: true });
});

afterEach(() => {
  vi.doUnmock("node:os");
  vi.doUnmock("@/cli/fetch");
  if (tempHome) {
    rmSync(tempHome, { recursive: true, force: true });
    tempHome = "";
    projectsRoot = "";
  }
});

describe("B-07 & B-19 locked queue ack sidecar and compaction", () => {
  it("preserves concurrently appended events and uses O(batch) ack writes on large queues", async () => {
    const dir = join(tempHome, "q");
    mkdirSync(dir, { recursive: true });
    const qFile = join(dir, "queue.jsonl");
    const ackFile = join(dir, "queue.ack.jsonl");

    const {
      ackQueueBatchLocked,
      checkpointSyncedBatchLocked,
      compactSyncedQueueLocked,
      enqueueQueueEventsLocked,
      readUnackedQueue
    } = await import("@/cli/queue-ack");

    const e1 = makeEvent("codex-e1", "2026-12-07T00:00:00.000Z");
    const e2 = makeEvent("codex-e2", "2026-12-07T00:01:00.000Z");

    enqueueQueueEventsLocked([e1], qFile, ackFile);
    ackQueueBatchLocked([e1], qFile, ackFile);
    // Concurrent collect appends e2 before Run 1 compacts e1.
    enqueueQueueEventsLocked([e1, e2], qFile, ackFile);
    compactSyncedQueueLocked([e1], undefined, qFile, ackFile);

    const remaining = readUnackedQueue(qFile, ackFile);
    expect(remaining.map((e) => e.sourceEventId)).toEqual(["codex-e2"]);
    compactSyncedQueueLocked([e2], undefined, qFile, ackFile);

    // Large backlog: 250 events (4KB padding each) -> batches > 25 append ack sidecar instead of rewriting queue.jsonl.
    const bigEvents = Array.from({ length: 250 }, (_, i) =>
      makeEvent(`big-${i}`, new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(), 4000)
    );
    enqueueQueueEventsLocked(bigEvents, qFile, ackFile);
    const initialQueueContent = readFileSync(qFile, "utf8");
    const syncedAccum: UsageEventInput[] = [];
    // Batch 1 (250 -> 225 remaining) uses ack sidecar only, leaving queue.jsonl untouched.
    checkpointSyncedBatchLocked(bigEvents.slice(0, 25), bigEvents.slice(25), syncedAccum, qFile, ackFile);
    expect(existsSync(ackFile)).toBe(true);
    expect(readFileSync(qFile, "utf8")).toBe(initialQueueContent);
    expect(readUnackedQueue(qFile, ackFile)).toHaveLength(225);

    compactSyncedQueueLocked(bigEvents, undefined, qFile, ackFile);
    expect(readUnackedQueue(qFile, ackFile)).toEqual([]);
  });

  it("honors explicit queueDepth override in readDiagnostics without re-reading disk", async () => {
    const dir = join(tempHome, "diag");
    mkdirSync(dir, { recursive: true });
    const qFile = join(dir, "queue.jsonl");
    const sFile = join(dir, "state.json");
    writeFileSync(qFile, `${JSON.stringify(makeEvent("d1", "2026-12-07T00:00:00.000Z"))}\n`);
    writeFileSync(sFile, JSON.stringify({ lastSyncStatus: "success" }));

    const { readDiagnostics } = await import("@/cli/sync");
    expect(readDiagnostics({ queue: qFile, state: sFile }).queueDepth).toBe(1);
    expect(readDiagnostics({ queue: qFile, state: sFile, queueDepth: 42 }).queueDepth).toBe(42);
  });
});

describe("B-09 harness decision git rollback and single-flight sync", () => {
  it("rolls back progress.json and emits local_write_rejected when .git/index.lock blocks commit", async () => {
    const tokDir = join(tempHome, ".tokenizer");
    mkdirSync(tokDir, { recursive: true });
    writeFileSync(
      join(tokDir, "config.json"),
      JSON.stringify({ serverUrl: "https://example.test", projectRoots: [projectsRoot], sources: {} })
    );
    writeFileSync(join(tokDir, "device.json"), JSON.stringify({ id: "dev-1", name: "Host" }));
    writeFileSync(join(tokDir, "credentials.json"), JSON.stringify({ deviceToken: "tok-1" }));

    const repoDir = join(projectsRoot, "relay-proj");
    mkdirSync(join(repoDir, ".claude", "console"), { recursive: true });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" }
    });
    writeFileSync(join(repoDir, ".claude", "console", "console.pub"), publicKey);
    writeFileSync(join(repoDir, "harness-rules.md"), "# rules\n");
    const originalProgress = JSON.stringify(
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
    );
    writeFileSync(join(repoDir, "progress.json"), `${originalProgress}\n`);
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/example/relay-proj.git"]);
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "init"]);
    writeFileSync(join(repoDir, ".git", "index.lock"), "");

    const payload = {
      gate_id: "gate-1",
      action: "approve",
      by: "user@example.test",
      at: "2026-12-06T12:00:00.000Z",
      scope: { once: true }
    };
    const sig = edSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64");
    const decision = { ...payload, sig };

    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async () =>
        new Response(
          JSON.stringify({ decisions: [{ repoKey: "github.com/example/relay-proj", gate_id: "gate-1", decision }] }),
          { status: 200 }
        )
      )
    }));

    const { applyHarnessDecisions } = await import("@/cli/harness");
    const { readConfig } = await import("@/cli/config");

    const res = await applyHarnessDecisions(readConfig());
    rmSync(join(repoDir, ".git", "index.lock"), { force: true });

    expect(res.applied).toBe(0);
    expect(res.issues).toHaveLength(1);
    expect(res.issues[0].code).toBe("local_write_rejected");
    expect(runGit(repoDir, ["status", "--porcelain", "--", "progress.json"])).toBe("");
    expect(readFileSync(join(repoDir, "progress.json"), "utf8")).toBe(`${originalProgress}\n`);
  });
});

describe("B-10 dispatch registry rules for tool-integrations/1", () => {
  it("enforces integration.id, requires object subagent.bridge, and limits a2a_targets to planner/evaluator", () => {
    const repo = join(projectsRoot, "dispatch-reg");
    mkdirSync(join(repo, ".harness-dispatch"), { recursive: true });
    writeFileSync(join(repo, "tracked.txt"), "hello\n");
    runGit(repo, ["init", "-q"]);
    runGit(repo, ["add", "tracked.txt"]);
    runGit(repo, ["commit", "-qm", "init"]);
    const head = runGit(repo, ["rev-parse", "HEAD"]);

    writeFileSync(
      join(repo, ".agents-registry.json"),
      JSON.stringify({
        version: "tool-integrations/1",
        integrations: [
          {
            id: "codex-heavy",
            tool: "codex",
            model_family: "codex",
            local_cli: { adapter: "codex" },
            subagent: { bridge: "codex-bridge" }
          },
          {
            id: "claude-native",
            tool: "claude",
            model_family: "claude",
            subagent: true
          }
        ],
        a2a_targets: [
          { id: "remote-codex", integration_id: "codex-heavy", endpoint: "https://a2a.example.test" },
          { id: "orphan-target", integration_id: "claude-native", endpoint: "https://a2a.example.test" }
        ]
      })
    );

    const writeMeta = (taskId: string, agentId: string, role?: string) =>
      writeFileSync(
        join(repo, ".harness-dispatch", `run-meta-${taskId}.json`),
        JSON.stringify({
          task_id: taskId,
          agent_id: agentId,
          ...(role ? { role } : {}),
          batch: "BL-TEST",
          ref: head,
          outcome: "RETURNED",
          exit_code: 0,
          duration_s: 5
        })
      );

    writeMeta("ok-local", "local-cli--codex-heavy--generator");
    writeMeta("wrong-tool-id", "local-cli--codex--generator");
    writeMeta("ok-subagent", "subagent--codex-heavy--evaluator");
    writeMeta("bool-subagent", "subagent--claude-native--evaluator");
    writeMeta("ok-a2a-eval", "a2a--remote-codex--evaluator");
    writeMeta("bad-a2a-gen", "a2a--remote-codex--generator");
    writeMeta("bad-a2a-orphan", "a2a--orphan-target--evaluator");

    const runs = scanHarnessDispatchRuns(repo, new Set());
    expect(runs.map((r) => r.taskId).sort()).toEqual(["ok-a2a-eval", "ok-local", "ok-subagent"]);
  });
});
