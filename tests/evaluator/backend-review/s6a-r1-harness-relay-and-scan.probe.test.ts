import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R1 harness relay and scanning probes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    tempHome = realpathSync(mkdtempSync(join(tmpdir(), "tokenizer-s6a-r1-harness-")));
    projectsRoot = join(tempHome, "projects");
    mkdirSync(projectsRoot, { recursive: true });
    setupHome(tempHome, projectsRoot);
  });

  afterEach(() => {
    vi.doUnmock("node:os");
    vi.doUnmock("node:fs");
    vi.doUnmock("node:child_process");
    vi.doUnmock("@/cli/fetch");
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = "";
      projectsRoot = "";
    }
  });

  it("reproduces S6a-R1-04: applyHarnessDecisions swallows git commit failure (e.g. .git/index.lock collision), returns applied=1, leaves progress.json dirty, and drops pending_gate from next report", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const repoDir = join(projectsRoot, "demo-proj");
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
    git(repoDir, ["remote", "add", "origin", "https://github.com/example/demo-proj.git"]);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    // Simulate an active .git/index.lock from a concurrent git process (e.g. overlapping runOnce->runHarnessSync or coding agent)
    writeFileSync(join(repoDir, ".git", "index.lock"), "");

    const decision = makeSignedDecision(privateKey, "gate-1");
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (url: string) => {
        if (url.endsWith("/api/harness/decisions")) {
          return new Response(
            JSON.stringify({
              decisions: [{ repoKey: "github.com/example/demo-proj", gate_id: "gate-1", decision }]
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

    // Defect reproduced: git add/commit failed silently, yet applied=1 and issues=[]!
    expect(res.applied).toBe(1);
    expect(res.issues).toEqual([]);

    // progress.json was mutated on disk, left uncommitted (dirty), and HEAD has no relay commit!
    const statusOut = git(repoDir, ["status", "--porcelain", "--", "progress.json"], false);
    expect(statusOut.trim()).toBe("M progress.json");
    expect(git(repoDir, ["log", "-1", "--format=%s"], false)).toBe("init");

    // On the next report, buildReport omits pending_gate (since gate.decision is set), telling server to mark consumedAt!
    const [repo] = discoverHarnessRepos(config);
    const report = buildReport(repo);
    expect(report?.gate).toBeNull();

    rmSync(join(repoDir, ".git", "index.lock"), { force: true });
  });

  it("reproduces S6a-R1-08: buildReport reads .agents-registry.json 3x and scanHarnessDispatchRuns reads all 60 run-meta files + spawns git cat-file 50x", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const catFileCalls: string[] = [];
    const readPaths: Array<string | number> = [];
    const openedPaths: string[] = [];
    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      return {
        ...actual,
        openSync: ((path: Parameters<typeof actual.openSync>[0], flags: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) => {
          openedPaths.push(String(path));
          return actual.openSync(path, flags, mode);
        }) as typeof actual.openSync,
        readFileSync: ((pathOrFd: Parameters<typeof actual.readFileSync>[0], options?: Parameters<typeof actual.readFileSync>[1]) => {
          if (typeof pathOrFd === "string") readPaths.push(pathOrFd);
          return actual.readFileSync(pathOrFd, options as never);
        }) as typeof actual.readFileSync
      };
    });
    vi.doMock("node:child_process", async () => {
      const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      return {
        ...actual,
        execFileSync: ((file: string, args?: readonly string[], opts?: unknown) => {
          if (file === "git" && args?.[0] === "cat-file") {
            catFileCalls.push(String(args[2] ?? ""));
          }
          return actual.execFileSync(file, args as string[], opts as never);
        }) as typeof actual.execFileSync
      };
    });

    const repoDir = join(projectsRoot, "scan-proj");
    mkdirSync(join(repoDir, ".claude", "dispatch", "transports", "adapters"), { recursive: true });
    mkdirSync(join(repoDir, ".harness-dispatch"), { recursive: true });
    writeFileSync(join(repoDir, "harness-rules.md"), "# rules\n");
    writeFileSync(
      join(repoDir, "progress.json"),
      JSON.stringify({
        status: "building",
        current_sprint: "B1",
        mode_intent: { intent_id: "mi-done", applied_batch: "B1", applied_at: "2026-12-06T00:00:00.000Z" }
      })
    );

    // Valid dispatch/1 registry + adapter so readDispatchToolInventory succeeds
    writeFileSync(
      join(repoDir, ".claude", "dispatch", "transports", "adapters", "codex.json"),
      JSON.stringify({
        name: "codex",
        tool: "codex",
        model_family: "openai",
        envelope_delivery: "stdin",
        argv: ["codex", "exec"],
        _verified: true
      })
    );
    writeFileSync(
      join(repoDir, ".agents-registry.json"),
      JSON.stringify({
        version: "dispatch/1",
        agents: [
          {
            id: "codex-gen",
            roles: ["generator"],
            transport: "local-cli",
            model_family: "openai",
            adapter: "codex",
            sandbox: { home_dir: "~/.sandboxes/codex" },
            constraints: { l2: false, write_src: true, push: false }
          }
        ]
      })
    );

    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["remote", "add", "origin", "https://github.com/example/scan-proj.git"]);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Stage mode_defaults in harness.json so readModeDefaultsReportSummary & readPendingModeDefaults both validate it
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" }
    });
    mkdirSync(join(repoDir, ".claude", "console"), { recursive: true });
    writeFileSync(join(repoDir, ".claude", "console", "console.pub"), publicKey);
    const intentPayload = {
      intent_id: "mi-done",
      repo_key: "github.com/example/scan-proj",
      expected_head_sha: headSha,
      desired: {
        execution: { profile: "fast", role_bindings: null },
        autonomy: { enabled: false }
      },
      issued_by: "user@example.test",
      issued_at: "2026-12-01T00:00:00.000Z",
      intent_expires_at: "2027-12-01T00:00:00.000Z"
    };
    const intentSig = edSign(null, Buffer.from(canonicalJson(intentPayload), "utf8"), privateKey).toString("base64");
    writeFileSync(
      join(repoDir, "harness.json"),
      JSON.stringify({
        project: {
          mode_defaults: {
            intent: { ...intentPayload, sig: intentSig },
            staged_at: "2026-12-01T00:01:00.000Z"
          }
        }
      })
    );

    // Create 60 run-meta-*.json files (MAX_RUN_META_FILES is 50)
    const baseSec = Math.floor(Date.now() / 1000) - 120;
    for (let i = 0; i < 60; i += 1) {
      const metaPath = join(repoDir, ".harness-dispatch", `run-meta-r${i}.json`);
      writeFileSync(
        metaPath,
        JSON.stringify({
          task_id: `t-${i}`,
          run_id: `r-${i}`,
          batch: "B1",
          agent_id: "codex-gen",
          role: "generator",
          ref: headSha,
          duration_s: 10,
          outcome: "RETURNED"
        })
      );
      const t = new Date((baseSec + i) * 1000);
      utimesSync(metaPath, t, t);
    }

    const { buildReport, discoverHarnessRepos } = await import("@/cli/harness");
    const { readConfig } = await import("@/cli/config");

    const [repo] = discoverHarnessRepos(readConfig());
    readPaths.length = 0;
    openedPaths.length = 0;
    const report = buildReport(repo);
    expect(report?.dispatchRuns).toHaveLength(50);

    // Defect reproduced:
    // 1. .agents-registry.json is read 4 times (1x readDispatch + 3x readDispatchToolInventory across buildModeSnapshot/modeDefaults)
    const registryReads = readPaths.filter((p) => String(p).endsWith(".agents-registry.json"));
    expect(registryReads.length).toBeGreaterThanOrEqual(4);
    // 2. All 60 run-meta-*.json files are opened & read even though MAX_RUN_META_FILES=50
    const runMetaOpens = openedPaths.filter((p) => p.includes("run-meta-"));
    expect(runMetaOpens).toHaveLength(60);
    // 3. 50 synchronous `git cat-file -t` spawns for the exact same commit SHA in a single buildReport!
    expect(catFileCalls).toHaveLength(50);
    // Run buildReport a second time immediately: spawns 50 more `git cat-file -t` with zero caching!
    buildReport(repo);
    expect(catFileCalls).toHaveLength(100);
  });

  it("reproduces S6a-R1-09: reportHarnessState posts redundant applied ACK every tick for consumed mode_intent and degrades on 404", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const repoDir = join(projectsRoot, "ack-proj");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "harness-rules.md"), "# rules\n");
    writeFileSync(
      join(repoDir, "progress.json"),
      JSON.stringify({
        status: "building",
        current_sprint: "B2",
        mode_intent: {
          intent_id: "mi-consumed-1",
          applied_batch: "B2",
          applied_at: "2026-12-06T00:00:00.000Z"
        }
      })
    );
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["remote", "add", "origin", "https://github.com/example/ack-proj.git"]);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    const relayPostCalls: Array<{ intentId: string; status: string }> = [];
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/api/harness/report")) {
          return new Response(JSON.stringify({ harnessProjectId: "hp-1" }), { status: 200 });
        }
        if (url.endsWith("/api/harness/mode-intents/relay") && init?.method === "POST") {
          const body = JSON.parse(String(init.body ?? "{}")) as { intentId: string; status: string };
          relayPostCalls.push({ intentId: body.intentId, status: body.status });
          return new Response(JSON.stringify({ error: "mode intent not found" }), { status: 404 });
        }
        if (url.endsWith("/api/harness/mode-intents/relay")) {
          return new Response(JSON.stringify({ intents: [] }), { status: 200 });
        }
        if (url.endsWith("/api/harness/decisions")) {
          return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    }));

    const { runHarnessSync } = await import("@/cli/harness");
    const { readConfig } = await import("@/cli/config");

    const first = await runHarnessSync(readConfig());
    const second = await runHarnessSync(readConfig());

    // Defect reproduced: posts redundant applied ACK on every tick and reports degraded with applied_ack http_404
    expect(relayPostCalls).toEqual([
      { intentId: "mi-consumed-1", status: "applied" },
      { intentId: "mi-consumed-1", status: "applied" }
    ]);
    expect(first.snapshot.status).toBe("degraded");
    expect(first.issues).toEqual([
      { operation: "applied_ack", project: "ack-proj", code: "http_404", retryable: false }
    ]);
    expect(second.snapshot.status).toBe("degraded");
  });
});
