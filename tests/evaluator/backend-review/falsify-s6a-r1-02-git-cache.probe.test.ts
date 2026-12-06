import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as nodeOs from "node:os";
import { join } from "node:path";

let tmpRoot = "";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

function claudeLine(id: string, uuid: string, cwd: string, timestamp: string): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    cwd,
    timestamp,
    message: {
      id,
      role: "assistant",
      model: "claude-sonnet-4-5",
      usage: { input_tokens: 10, output_tokens: 5 }
    }
  });
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6a-R1-02: git.ts cache across collectEvents daemon ticks", () => {
  beforeEach(() => {
    vi.resetModules();
    tmpRoot = realpathSync(mkdtempSync(join(nodeOs.tmpdir(), "tokenizer-falsify-s6a-r1-02-")));
    const fakeHome = join(tmpRoot, "home");
    mkdirSync(fakeHome, { recursive: true });
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => fakeHome };
    });
  });

  afterEach(() => {
    vi.doUnmock("node:os");
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
      tmpRoot = "";
    }
  });

  it("reproduces S6a-R1-02 through collectEvents: branch switch and new commit stay frozen across ticks", async () => {
    const fakeHome = join(tmpRoot, "home");
    const repo = join(tmpRoot, "workspace", "my-repo");
    mkdirSync(repo, { recursive: true });
    runGit(repo, ["init", "-b", "main"]);
    runGit(repo, ["remote", "add", "origin", "https://github.com/example/my-repo.git"]);
    writeFileSync(join(repo, "file.txt"), "one\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "c1"]);
    const firstCommit = runGit(repo, ["rev-parse", "HEAD"]);

    const claudeDir = join(fakeHome, ".claude", "projects", "proj1");
    mkdirSync(claudeDir, { recursive: true });
    const jsonlFile = join(claudeDir, "session.jsonl");
    writeFileSync(jsonlFile, `${claudeLine("m1", "u1", repo, "2026-12-06T10:00:00.000Z")}\n`);

    const { collectEvents } = await import("@/cli/collect");
    const config = {
      serverUrl: "http://localhost:3000",
      projectRoots: [join(tmpRoot, "workspace")],
      sources: {
        claude: true,
        codex: false,
        opencode: false,
        aider: false,
        kimicode: false,
        antigravity: false,
        grokBuild: false,
        cursor: false
      }
    };
    const cursor = { claudeParserVersion: 2, files: {}, opencodeLastTimeCreated: 0 };

    const tick1 = collectEvents(config, cursor);
    expect(tick1.events).toHaveLength(1);
    expect(tick1.events[0].gitBranch).toBe("main");
    expect(tick1.events[0].gitCommit).toBe(firstCommit);

    // Switch branch and commit before next daemon sync tick.
    runGit(repo, ["checkout", "-b", "feat/second"]);
    writeFileSync(join(repo, "file.txt"), "two\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "c2"]);
    const secondCommit = runGit(repo, ["rev-parse", "HEAD"]);
    expect(secondCommit).not.toBe(firstCommit);

    appendFileSync(jsonlFile, `${claudeLine("m2", "u2", repo, "2026-12-06T10:15:00.000Z")}\n`);

    const tick2 = collectEvents(config, cursor);
    expect(tick2.events).toHaveLength(1);
    expect(tick2.events[0].sourceEventId).toBe("claude-jsonl:m2:u2");
    // Stale startup gitBranch and gitCommit are stamped onto tick 2's event.
    expect(tick2.events[0].gitBranch).toBe("main");
    expect(tick2.events[0].gitCommit).toBe(firstCommit);
  });

  it("reproduces S6a-R1-02 through collectEvents: adding remote after git init leaves repoKey frozen at null", async () => {
    const fakeHome = join(tmpRoot, "home");
    const repo = join(tmpRoot, "workspace", "local-first");
    mkdirSync(repo, { recursive: true });
    runGit(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "init without remote"]);

    const claudeDir = join(fakeHome, ".claude", "projects", "proj2");
    mkdirSync(claudeDir, { recursive: true });
    const jsonlFile = join(claudeDir, "session.jsonl");
    writeFileSync(jsonlFile, `${claudeLine("m1", "u1", repo, "2026-12-06T10:00:00.000Z")}\n`);

    const { collectEvents } = await import("@/cli/collect");
    const config = {
      serverUrl: "http://localhost:3000",
      projectRoots: [join(tmpRoot, "workspace")],
      sources: {
        claude: true,
        codex: false,
        opencode: false,
        aider: false,
        kimicode: false,
        antigravity: false,
        grokBuild: false,
        cursor: false
      }
    };
    const cursor = { claudeParserVersion: 2, files: {}, opencodeLastTimeCreated: 0 };

    const tick1 = collectEvents(config, cursor);
    expect(tick1.events).toHaveLength(1);
    expect(tick1.events[0].repoKey).toBeNull();
    expect(tick1.events[0].gitRemote).toBeNull();

    // User adds origin remote later while daemon stays alive.
    runGit(repo, ["remote", "add", "origin", "https://github.com/example/local-first.git"]);
    appendFileSync(jsonlFile, `${claudeLine("m2", "u2", repo, "2026-12-06T10:15:00.000Z")}\n`);

    const tick2 = collectEvents(config, cursor);
    expect(tick2.events).toHaveLength(1);
    expect(tick2.events[0].repoKey).toBeNull();
    expect(tick2.events[0].gitRemote).toBeNull();
  });
});
