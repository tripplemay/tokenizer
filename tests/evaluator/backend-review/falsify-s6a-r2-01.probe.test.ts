import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanHarnessDispatchRuns } from "@/cli/harness-dispatch";

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6a-R2-01: tool-integrations/1 readRegistry ID derivation", () => {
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
    vi.resetModules();
    for (const dir of temps.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reproduces S6a-R2-01: tool-catalog.py emits target_ids that readRegistry() drops while mis-registering integration.tool", async () => {
    const repoRoot = resolve(process.cwd());
    const toolCatalogPy = join(repoRoot, "framework/templates/claude/dispatch/tool-catalog.py");
    const adaptersDir = join(repoRoot, ".claude/dispatch/transports/adapters");

    const projectsRoot = makeTempDir("falsify-root-");
    const repo = join(projectsRoot, "sample-repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    git(["config", "user.email", "eval@example.test"], repo);
    git(["config", "user.name", "Eval"], repo);
    git(["remote", "add", "origin", "https://github.com/org/falsify-s6a-r2-01.git"], repo);
    writeFileSync(join(repo, "README.md"), "ok\n");
    writeFileSync(
      join(repo, "progress.json"),
      JSON.stringify({
        status: "verifying",
        current_sprint: "BL-FALSIFY",
        fix_rounds: 0
      })
    );
    writeFileSync(
      join(repo, "features.json"),
      JSON.stringify({
        features: [{ id: "F001", title: "Test", status: "completed", executor: "generator" }]
      })
    );
    writeFileSync(join(repo, "harness-rules.md"), "# rules\n");
    writeFileSync(join(repo, "harness.json"), JSON.stringify({ project: { name: "falsify" } }));

    const registryObj = {
      version: "tool-integrations/1",
      integrations: [
        {
          id: "codex-heavy",
          tool: "codex",
          model_family: "codex",
          local_cli: { adapter: "codex", sandbox: { home_dir: "/tmp/codex-sb" } }
        },
        {
          id: "kimi",
          tool: "kimi",
          model_family: "kimi",
          subagent: { bridge: "kimi-acp-native-agent" },
          local_cli: { adapter: "kimi", sandbox: { home_dir: "/tmp/kimi-sb" } }
        }
      ],
      a2a_targets: [
        {
          id: "kimi-reviewer-a2a",
          integration_id: "kimi",
          endpoint: "http://127.0.0.1:41241",
          remote_runner_id: "reviewer-kimi",
          auth: { type: "none" }
        }
      ]
    };
    const registryPath = join(repo, ".agents-registry.json");
    writeFileSync(registryPath, JSON.stringify(registryObj));
    git(["add", "."], repo);
    git(["commit", "-qm", "init"], repo);
    const head = git(["rev-parse", "HEAD"], repo);

    // Ask the real tool-catalog.py to resolve targets for local-cli (codex-heavy) and a2a (kimi-reviewer-a2a)
    const bindingsPath = join(repo, "bindings.json");
    writeFileSync(
      bindingsPath,
      JSON.stringify({
        planner: { tool: "kimi", invocation: "a2a" },
        generator: { tool: "codex", invocation: "local-cli" },
        evaluator: { tool: "kimi", invocation: "a2a" }
      })
    );
    const resolvedRaw = execFileSync(
      "python3",
      [toolCatalogPy, "resolve", "--registry", registryPath, "--adapters", adaptersDir, "--bindings", bindingsPath],
      { encoding: "utf8" }
    );
    const resolved = JSON.parse(resolvedRaw) as {
      planner: { agent_id: string };
      generator: { agent_id: string };
      evaluator: { agent_id: string };
    };
    expect(resolved.generator.agent_id).toBe("local-cli--codex-heavy--generator");
    expect(resolved.evaluator.agent_id).toBe("a2a--kimi-reviewer-a2a--evaluator");

    // Also verify subagent bridge target_id generation in tool-catalog.py directly
    const pySubagentId = execFileSync(
      "python3",
      [
        "-c",
        `import sys, importlib.util; sys.path.insert(0, ${JSON.stringify(join(repoRoot, "framework/templates/claude/dispatch"))}); spec = importlib.util.spec_from_file_location('tc', ${JSON.stringify(toolCatalogPy)}); m = importlib.util.module_from_spec(spec); sys.modules['tc'] = m; spec.loader.exec_module(m); print(m.generated_target_id('subagent', 'kimi', 'evaluator'))`
      ],
      { encoding: "utf8" }
    ).trim();
    expect(pySubagentId).toBe("subagent--kimi--evaluator");

    mkdirSync(join(repo, ".harness-dispatch"), { recursive: true });
    const usage = {
      model: "gpt-5-codex",
      input_tokens: 1200,
      cached_input_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 300,
      reasoning_tokens: 0,
      turns: 2,
      extracted_from: "run-log"
    };
    const base = {
      batch: "BL-FALSIFY",
      feature: "F001",
      ref: head,
      outcome: "FAILED",
      exit_code: 1,
      duration_s: 15,
      usage_capture: "materialize",
      usage
    };

    // Valid run-metas produced by the real tool-catalog.py target IDs:
    writeFileSync(
      join(repo, ".harness-dispatch", "run-meta-t-local-id.json"),
      JSON.stringify({ ...base, task_id: "t-local-id", agent_id: resolved.generator.agent_id, role: "generator" })
    );
    writeFileSync(
      join(repo, ".harness-dispatch", "run-meta-t-subagent.json"),
      JSON.stringify({ ...base, task_id: "t-subagent", agent_id: pySubagentId, role: "evaluator" })
    );
    writeFileSync(
      join(repo, ".harness-dispatch", "run-meta-t-a2a.json"),
      JSON.stringify({ ...base, task_id: "t-a2a", agent_id: resolved.evaluator.agent_id, role: "evaluator" })
    );

    // Control: a mismatched agent_id constructed from integration.tool ("codex") instead of integration.id ("codex-heavy")
    writeFileSync(
      join(repo, ".harness-dispatch", "run-meta-t-wrong-tool-id.json"),
      JSON.stringify({ ...base, task_id: "t-wrong-tool-id", agent_id: "local-cli--codex--generator", role: "generator" })
    );

    const directRuns = scanHarnessDispatchRuns(repo, new Set(["F001"]));
    // Only the bogus "local-cli--codex--generator" survives; all three real target_ids are dropped.
    expect(directRuns.map((r) => r.taskId)).toEqual(["t-wrong-tool-id"]);

    // Verify full trigger path: reportHarnessState -> buildReport -> scanHarnessDispatchRuns
    const home = makeTempDir("falsify-home-");
    mkdirSync(join(home, ".tokenizer"), { recursive: true });
    writeFileSync(join(home, ".tokenizer", "credentials.json"), JSON.stringify({ deviceToken: "tok-falsify" }));

    const postedBodies: Array<{ dispatchRuns: Array<{ taskId: string }> }> = [];
    vi.resetModules();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "POST") {
          postedBodies.push(JSON.parse(String(init?.body)) as { dispatchRuns: Array<{ taskId: string }> });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    }));

    const { reportHarnessState } = await import("@/cli/harness");
    const res = await reportHarnessState({
      serverUrl: "https://console.example.test",
      projectRoots: [projectsRoot],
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
    });

    expect(res.reported).toBeGreaterThanOrEqual(1);
    const bodyForRepo = postedBodies.find((b) => b.dispatchRuns.some((r) => r.taskId === "t-wrong-tool-id"));
    expect(bodyForRepo).toBeDefined();
    expect(bodyForRepo?.dispatchRuns.map((r) => r.taskId)).toEqual(["t-wrong-tool-id"]);
    expect(readFileSync(registryPath, "utf8")).toContain("codex-heavy");
  });
});
