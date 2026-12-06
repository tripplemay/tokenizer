import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageEventInput } from "@/shared/usage";

let dir = "";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

function makeEvent(id: string, workspacePath: string): UsageEventInput {
  return {
    source: "codex",
    sourceEventId: id,
    workspacePath,
    occurredAt: "2026-12-06T10:00:00.000Z",
    inputTokens: 1,
    outputTokens: 1
  };
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R1 git.ts unbounded cache probes", () => {
  beforeEach(() => {
    vi.resetModules();
    dir = realpathSync(mkdtempSync(join(tmpdir(), "tokenizer-s6a-r1-git-")));
  });

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  it("reproduces S6a-R1-02: git.ts caches gitBranch and gitCommit indefinitely across branch switches and new commits", async () => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    runGit(repo, ["init", "-b", "main"]);
    runGit(repo, ["remote", "add", "origin", "https://github.com/example/probe.git"]);
    writeFileSync(join(repo, "a.txt"), "v1\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "initial"]);
    const firstCommit = runGit(repo, ["rev-parse", "HEAD"]);

    const { enrichEventsWithGit } = await import("@/cli/git");

    const [firstEnriched] = enrichEventsWithGit([makeEvent("e1", repo)]);
    expect(firstEnriched.gitBranch).toBe("main");
    expect(firstEnriched.gitCommit).toBe(firstCommit);

    // User switches branch and creates a new commit while the daemon stays running.
    runGit(repo, ["checkout", "-b", "feat/new-work"]);
    writeFileSync(join(repo, "a.txt"), "v2\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "second"]);
    const secondCommit = runGit(repo, ["rev-parse", "HEAD"]);
    expect(secondCommit).not.toBe(firstCommit);

    const [secondEnriched] = enrichEventsWithGit([makeEvent("e2", repo)]);
    // Defect reproduced: gitBranch and gitCommit remain frozen at startup values forever!
    expect(secondEnriched.gitBranch).toBe("main");
    expect(secondEnriched.gitCommit).toBe(firstCommit);
  });

  it("reproduces S6a-R1-02: git.ts caches negative null lookup indefinitely before git init", async () => {
    const workspace = join(dir, "plain-dir");
    mkdirSync(workspace);

    const { enrichEventsWithGit } = await import("@/cli/git");

    const [beforeInit] = enrichEventsWithGit([makeEvent("e1", workspace)]);
    expect(beforeInit.repoKey ?? null).toBeNull();
    expect(beforeInit.gitCommit ?? null).toBeNull();

    // User initializes git and adds remote later while daemon is still alive.
    runGit(workspace, ["init", "-b", "main"]);
    runGit(workspace, ["remote", "add", "origin", "https://github.com/example/late-init.git"]);
    writeFileSync(join(workspace, "README.md"), "hi\n");
    runGit(workspace, ["add", "."]);
    runGit(workspace, ["commit", "-m", "init"]);

    const [afterInit] = enrichEventsWithGit([makeEvent("e2", workspace)]);
    // Defect reproduced: cached null prevents repoKey and gitCommit from ever being enriched.
    expect(afterInit.repoKey ?? null).toBeNull();
    expect(afterInit.gitCommit ?? null).toBeNull();
  });
});
