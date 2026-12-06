import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrichEventsWithGit, normalizeGitRemote } from "@/cli/git";
import { discoverHarnessRepos } from "@/cli/harness";
import { normalizeHarnessRepoKey } from "@/shared/harness-mode-intent";

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R3-01: git remote credentials leak and repoKey fragmentation", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "tokenizer-s6a-r3-git-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("reproduces S6a-R3-01: normalizeGitRemote and normalizeHarnessRepoKey retain embedded HTTPS/SSH userinfo credentials", () => {
    const tokenRemote = "https://x-access-token:ghp_SuperSecretToken123@github.com/Acme/Project.git";
    const sshRemote = "git@github.com:Acme/Project.git";
    const deploySshRemote = "ssh://deploy@github.com/Acme/Project.git";

    // Bug: userinfo@ is not stripped, so secret tokens stay in repoKey and break SSH/HTTPS equivalence.
    expect(normalizeGitRemote(tokenRemote)).toBe("x-access-token:ghp_supersecrettoken123@github.com/acme/project");
    expect(normalizeGitRemote(tokenRemote)).not.toBe(normalizeGitRemote(sshRemote));
    expect(normalizeGitRemote(deploySshRemote)).toBe("ssh://deploy@github.com/acme/project");
    expect(normalizeHarnessRepoKey(tokenRemote)).toBe("x-access-token:ghp_supersecrettoken123@github.com/acme/project");
  });

  it("reproduces S6a-R3-01: enrichEventsWithGit and discoverHarnessRepos emit raw credentials in gitRemote and repoKey", () => {
    const repoDir = join(rootDir, "secret-repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://oauth2:glpat-secret999@gitlab.example.com/team/app.git"],
      { cwd: repoDir, stdio: "ignore" }
    );
    writeFileSync(join(repoDir, "progress.json"), "{}\n");
    writeFileSync(join(repoDir, "harness-rules.md"), "# rules\n");

    const [enriched] = enrichEventsWithGit([
      {
        source: "claude-code",
        sourceEventId: "ev-1",
        workspacePath: repoDir,
        occurredAt: "2026-12-06T00:00:00.000Z"
      }
    ]);

    expect(enriched.gitRemote).toContain("glpat-secret999");
    expect(enriched.repoKey).toContain("oauth2:glpat-secret999@");

    const discovered = discoverHarnessRepos({
      serverUrl: "http://127.0.0.1:9",
      projectRoots: [rootDir],
      sources: { claude: true, codex: true, opencode: true, aider: true, kimicode: true }
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0].repoKey).toContain("oauth2:glpat-secret999@");
  });
});
