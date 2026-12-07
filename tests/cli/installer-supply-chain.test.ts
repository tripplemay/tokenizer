import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function extractPosixPinnedCheckoutSource(): string {
  const source = readFileSync("public/install.sh", "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("ensure_pinned_checkout() {");
  const end = source.indexOf('log "Installing Tokenizer client to $INSTALL_DIR"');
  if (start < 0 || end < start) throw new Error("ensure_pinned_checkout helper not found in public/install.sh");
  return source.slice(start, end);
}

describe("Installer supply-chain pinning parity (install.sh & install.ps1)", () => {
  it("enforces manifest pinning, SHA verification, fallback WARN, and custom ref escape hatch on both platforms", () => {
    const sh = readFileSync("public/install.sh", "utf8").replace(/\r\n/g, "\n");
    const ps1 = readFileSync("public/install.ps1", "utf8").replace(/\r\n/g, "\n");

    expect(sh).toContain("/api/agent/releases");
    expect(sh).toContain("rev-parse HEAD");
    expect(sh).toContain("WARN: Could not obtain pinned agent release commit");
    expect(sh).toContain("TOKENIZER_REF");
    expect(sh).toContain("exit 1");

    expect(ps1).toContain("/api/agent/releases");
    expect(ps1).toContain("rev-parse HEAD");
    expect(ps1).toContain("WARN: Could not obtain pinned agent release commit");
    expect(ps1).toContain("TOKENIZER_REF");
    expect(ps1).toContain("throw");
  });

  it.skipIf(process.platform === "win32")(
    "installs pinned commit, rejects tampered/missing SHA before service setup, and warns on manifest 404 fallback",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "tokenizer-pin-e2e-"));
      tempDirs.push(root);
      const upstreamRepo = join(root, "upstream");
      mkdirSync(upstreamRepo, { recursive: true });
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com"
      };
      execFileSync("git", ["init", "-b", "main"], { cwd: upstreamRepo, env: gitEnv });
      writeFileSync(join(upstreamRepo, "README.md"), "v1\n");
      execFileSync("git", ["add", "README.md"], { cwd: upstreamRepo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "commit-a"], { cwd: upstreamRepo, env: gitEnv });
      const commitA = execFileSync("git", ["rev-parse", "HEAD"], { cwd: upstreamRepo, encoding: "utf8" }).trim();
      execFileSync("git", ["tag", "-a", "agent/v1.7.0", "-m", "v1.7.0"], { cwd: upstreamRepo, env: gitEnv });

      writeFileSync(join(upstreamRepo, "README.md"), "v2-unreleased\n");
      execFileSync("git", ["add", "README.md"], { cwd: upstreamRepo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "commit-b-head"], { cwd: upstreamRepo, env: gitEnv });
      const commitB = execFileSync("git", ["rev-parse", "HEAD"], { cwd: upstreamRepo, encoding: "utf8" }).trim();

      let mode: "pinned" | "tampered" | "404" = "pinned";
      const server = createServer((req, res) => {
        if (req.url === "/api/agent/releases") {
          if (mode === "404") {
            res.statusCode = 404;
            res.end("not found");
            return;
          }
          const commit = mode === "tampered" ? "0".repeat(40) : commitA;
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ latest: { version: "1.7.0", tag: "agent/v1.7.0", commit } }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      try {
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new Error("unexpected server address");
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const helper = extractPosixPinnedCheckoutSource();

        const execFileAsync = promisify(execFile);
        const runCase = async (caseName: string, refOverride = "") => {
          const installDir = join(root, `install-${caseName}`);
          const scriptPath = join(root, `run-${caseName}.sh`);
          writeFileSync(
            scriptPath,
            `#!/usr/bin/env bash
set -euo pipefail
REPO_URL=${JSON.stringify(upstreamRepo)}
INSTALL_DIR=${JSON.stringify(installDir)}
SERVER_URL=${JSON.stringify(baseUrl)}
TOKENIZER_REF=${JSON.stringify(refOverride)}
log() { printf '%s\\n' "$*"; }
${helper}
ensure_pinned_checkout
`
          );
          const { stdout: out } = await execFileAsync("bash", [scriptPath], { encoding: "utf8", timeout: 15_000 });
          const checkedOut = execFileSync("git", ["-C", installDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
          return { out, checkedOut };
        };

        // 1) Pinned commit A (ignores newer commit B on main)
        mode = "pinned";
        const pinned = await runCase("pinned");
        expect(pinned.checkedOut).toBe(commitA);
        expect(pinned.checkedOut).not.toBe(commitB);
        expect(pinned.out).not.toContain("WARN:");

        // 2) Tampered / missing commit fails non-zero before service setup
        mode = "tampered";
        await expect(runCase("tampered")).rejects.toThrow();

        // 3) Manifest 404 falls back to origin/main with WARN
        mode = "404";
        const fallback = await runCase("fallback");
        expect(fallback.checkedOut).toBe(commitB);
        expect(fallback.out).toContain("WARN:");

        // 4) Escape hatch TOKENIZER_REF skips manifest check with WARN
        mode = "pinned";
        const escapeHatch = await runCase("escape", "origin/main");
        expect(escapeHatch.checkedOut).toBe(commitB);
        expect(escapeHatch.out).toContain("WARN: TOKENIZER_REF");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );
});
