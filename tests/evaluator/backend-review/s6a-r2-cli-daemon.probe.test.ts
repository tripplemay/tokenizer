import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inferProjectName, findWorkspaceFromPath } from "@/cli/project";
import { scanHarnessDispatchRuns } from "@/cli/harness-dispatch";
import { canonicalJson } from "@/server/harness-sign";

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R2 Agent CLI daemon probes", () => {
  const temps: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    temps.push(dir);
    return dir;
  }

  function git(args: string[], cwd: string): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.doUnmock("@/cli/fetch");
    vi.doUnmock("node:os");
    vi.unstubAllEnvs();
    vi.resetModules();
    for (const dir of temps.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reproduces S6a-R2-01: readRegistry drops tool-integrations/1 runs with id !== tool, subagent bridges, and a2a_targets", () => {
    const repo = makeTempDir("s6a-r2-01-");
    execFileSync("git", ["init", "-q", repo]);
    git(["config", "user.email", "agent@example.test"], repo);
    git(["config", "user.name", "Agent"], repo);
    writeFileSync(join(repo, "tracked.txt"), "ok\n");
    git(["add", "tracked.txt"], repo);
    git(["commit", "-qm", "initial"], repo);
    const head = git(["rev-parse", "HEAD"], repo);

    writeFileSync(
      join(repo, ".agents-registry.json"),
      JSON.stringify({
        version: "tool-integrations/1",
        integrations: [
          {
            id: "codex-heavy",
            tool: "codex",
            model_family: "codex",
            local_cli: { adapter: "codex", sandbox: { home_dir: "/tmp/codex-sb" } },
            subagent: { bridge: "codex-acp" }
          },
          {
            id: "kimi",
            tool: "kimi",
            model_family: "kimi",
            local_cli: { adapter: "kimi", sandbox: { home_dir: "/tmp/kimi-sb" } }
          }
        ],
        a2a_targets: [
          {
            id: "remote-kimi",
            integration_id: "kimi",
            endpoint: "https://a2a.example.test",
            remote_runner_id: "runner-kimi"
          }
        ]
      })
    );

    mkdirSync(join(repo, ".harness-dispatch"), { recursive: true });
    const baseMeta = {
      batch: "BL-TEST",
      feature: "F001",
      ref: head,
      outcome: "FAILED",
      exit_code: 1,
      duration_s: 10,
      usage_capture: "materialize",
      usage: {
        model: "gpt-5-codex",
        input_tokens: 1000,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 200,
        reasoning_tokens: 0,
        turns: 1,
        extracted_from: "run-log"
      }
    };

    // Exact target_id / agent_id format emitted by tool-catalog.py:
    //   local-cli--<integration.id>--<role>
    //   subagent--<integration.id>--<role>
    //   a2a--<a2a_target.id>--<role>
    writeFileSync(
      join(repo, ".harness-dispatch", "run-meta-t1.json"),
      JSON.stringify({ ...baseMeta, task_id: "t1", agent_id: "local-cli--codex-heavy--generator", role: "generator" })
    );
    writeFileSync(
      join(repo, ".harness-dispatch", "run-meta-t2.json"),
      JSON.stringify({ ...baseMeta, task_id: "t2", agent_id: "subagent--codex-heavy--evaluator", role: "evaluator" })
    );
    writeFileSync(
      join(repo, ".harness-dispatch", "run-meta-t3.json"),
      JSON.stringify({ ...baseMeta, task_id: "t3", agent_id: "a2a--remote-kimi--evaluator", role: "evaluator" })
    );

    const runs = scanHarnessDispatchRuns(repo, new Set(["F001"]));
    expect(runs).toEqual([]);
  });

  it("reproduces S6a-R2-02: readQueue crashes on whitespace/corrupt line and runOnce skips state.json error recording", async () => {
    const home = makeTempDir("s6a-r2-02-home-");
    const tokenizerDir = join(home, ".tokenizer");
    mkdirSync(tokenizerDir, { recursive: true });
    writeFileSync(
      join(tokenizerDir, "config.json"),
      JSON.stringify({
        serverUrl: "http://127.0.0.1:9",
        projectRoots: [],
        sources: {
          claude: false,
          codex: false,
          opencode: false,
          aider: false,
          kimicode: false,
          antigravity: false,
          grokBuild: false,
          cursor: false
        }
      })
    );
    writeFileSync(
      join(tokenizerDir, "device.json"),
      JSON.stringify({ id: "dev_probe", name: "probe", hostname: "probe", platform: "darwin", metadata: {} })
    );
    writeFileSync(join(tokenizerDir, "credentials.json"), JSON.stringify({ deviceToken: "tok-probe" }));
    writeFileSync(
      join(tokenizerDir, "state.json"),
      JSON.stringify({ lastSyncStatus: "success", lastError: null })
    );
    // A single whitespace-only line passes `.filter(Boolean)` and crashes JSON.parse.
    writeFileSync(
      join(tokenizerDir, "queue.jsonl"),
      `${JSON.stringify({ source: "claude-code", sourceEventId: "ev-1", occurredAt: "2026-12-06T00:00:00.000Z" })}\n   \n`
    );

    vi.resetModules();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
      fetchStrategyState: () => ({ proxyAvailable: false, proxyUrl: null, preferred: "direct" })
    }));

    const { readQueue } = await import("@/cli/sync");
    const { readState } = await import("@/cli/config");
    const { runOnce } = await import("@/cli/agent");

    expect(() => readQueue()).toThrow(SyntaxError);
    await expect(runOnce()).rejects.toThrow(SyntaxError);

    // Because readQueue() is outside runOnce()'s try/catch, state.json still reports success
    // and no error log was created.
    const state = readState();
    expect(state.lastSyncStatus).toBe("success");
    expect(state.lastError).toBeNull();
    expect(existsSync(join(tokenizerDir, "logs", "agent.log"))).toBe(false);
  });

  it("reproduces S6a-R2-03: module-level ProxyAgent construction throws ERR_INVALID_URL when HTTPS_PROXY lacks scheme", async () => {
    const home = makeTempDir("s6a-r2-03-home-");
    vi.resetModules();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });
    vi.stubEnv("HTTPS_PROXY", "127.0.0.1:7890");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("http_proxy", "");

    await expect(import("@/cli/fetch")).rejects.toThrow(/Invalid URL/);

    vi.resetModules();
    vi.stubEnv("HTTPS_PROXY", "   ");
    await expect(import("@/cli/fetch")).rejects.toThrow(/Invalid URL/);
  });

  it("reproduces S6a-R2-04: applyHarnessModeIntents silently overwrites duplicate repoKey checkouts instead of rejecting ambiguous target", async () => {
    const home = makeTempDir("s6a-r2-04-home-");
    const projectsRoot = makeTempDir("s6a-r2-04-projects-");
    const tokenizerDir = join(home, ".tokenizer");
    mkdirSync(tokenizerDir, { recursive: true });
    writeFileSync(join(tokenizerDir, "credentials.json"), JSON.stringify({ deviceToken: "tok-probe" }));

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const makeClone = (dirName: string, extraCommit: boolean): string => {
      const repo = join(projectsRoot, dirName);
      mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q", repo]);
      git(["config", "user.email", "agent@example.test"], repo);
      git(["config", "user.name", "Agent"], repo);
      git(["remote", "add", "origin", "https://github.com/org/dup-repo.git"], repo);
      mkdirSync(join(repo, ".claude", "console"), { recursive: true });
      writeFileSync(join(repo, ".claude", "console", "console.pub"), pubPem);
      writeFileSync(join(repo, "harness-rules.md"), "# rules\n");
      writeFileSync(join(repo, "progress.json"), JSON.stringify({ status: "new" }));
      writeFileSync(join(repo, "harness.json"), JSON.stringify({ project: { name: "dup-repo" } }));
      git(["add", "."], repo);
      git(["commit", "-qm", "init"], repo);
      if (extraCommit) {
        writeFileSync(join(repo, "extra.txt"), "drift\n");
        git(["add", "extra.txt"], repo);
        git(["commit", "-qm", "extra"], repo);
      }
      return git(["rev-parse", "HEAD"], repo);
    };

    const alphaHead = makeClone("alpha-clone", false);
    makeClone("beta-clone", true);

    const payload = {
      intent_id: "intent-dup-1",
      repo_key: "github.com/org/dup-repo",
      expected_head_sha: alphaHead,
      desired: {
        execution: { profile: "fast", role_assignments: null },
        autonomy: { enabled: false }
      },
      issued_by: "admin",
      issued_at: "2026-12-06T00:00:00.000Z",
      intent_expires_at: "2026-12-30T00:00:00.000Z"
    };
    const sig = edSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64");
    const signedIntent = { ...payload, sig };

    const acks: Array<{ status: string; failureCode?: string }> = [];
    vi.resetModules();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          return new Response(
            JSON.stringify({
              intents: [
                {
                  projectId: "prj-dup",
                  repoKey: "github.com/org/dup-repo",
                  intent: signedIntent
                }
              ]
            }),
            { status: 200 }
          );
        }
        acks.push(JSON.parse(String(init?.body)) as { status: string; failureCode?: string });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    }));

    const { applyHarnessModeIntents } = await import("@/cli/harness");
    const res = await applyHarnessModeIntents({
      serverUrl: "https://console.example.test",
      projectRoots: [projectsRoot],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false }
    });

    // alpha-clone matched alphaHead, but beta-clone overwrote it in byRepoKey,
    // causing head_mismatch instead of repo_identity_ambiguous (and never staging alpha-clone).
    expect(res.stagedIntents).toBe(0);
    expect(acks).toHaveLength(1);
    expect(acks[0].failureCode).toBe("head_mismatch");
    expect(readFileSync(join(projectsRoot, "alpha-clone", "harness.json"), "utf8")).not.toContain("intent-dup-1");
  });

  it("reproduces S6a-R2-05: inferProjectName keeps Windows path on POSIX and findWorkspaceFromPath misses trailing-slash projectRoot", () => {
    expect(inferProjectName("C:\\Users\\alice\\my-app\\")).toBe("C:\\Users\\alice\\my-app\\");

    const root = makeTempDir("s6a-r2-05-root-");
    const nestedFile = join(root, "my-app", "src", "index.ts");
    mkdirSync(join(root, "my-app", "src"), { recursive: true });
    writeFileSync(nestedFile, "export {};\n");

    // Trailing slash in projectRoots causes raw string `dirname(current) === root` to miss.
    expect(findWorkspaceFromPath(nestedFile, [`${root}/`])).toBe(nestedFile);
  });
});
