import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6a-R2-03: CLI startup crash on invalid/scheme-less proxy", () => {
  const temps: string[] = [];

  function makeTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "falsify-s6a-r2-03-"));
    temps.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of temps.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function runCli(args: string[], home: string, proxyEnv: Record<string, string>) {
    const cliEntry = resolve(process.cwd(), "src/cli/index.ts");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      HTTPS_PROXY: "",
      HTTP_PROXY: "",
      ALL_PROXY: "",
      https_proxy: "",
      http_proxy: "",
      all_proxy: "",
      ...proxyEnv
    };
    return spawnSync(process.execPath, ["--import", "tsx", cliEntry, ...args], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      input: "{}"
    });
  }

  it("reproduces S6a-R2-03 end-to-end: offline CLI subcommands (--help, status, cursor-hook) crash with ERR_INVALID_URL when HTTPS_PROXY lacks scheme", () => {
    const home = makeTempHome();
    for (const args of [["--help"], ["status"], ["cursor-hook"]]) {
      const res = runCli(args, home, { HTTPS_PROXY: "127.0.0.1:7890" });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("ERR_INVALID_URL");
      expect(res.stderr).toContain("src/cli/fetch.ts:28");
    }
  });

  it("reproduces S6a-R2-03 end-to-end: whitespace HTTPS_PROXY crashes CLI startup", () => {
    const home = makeTempHome();
    const res = runCli(["status"], home, { HTTPS_PROXY: "   " });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("ERR_INVALID_URL");
  });

  it("reproduces S6a-R2-03 end-to-end: scheme-less proxy in ~/.tokenizer/proxy.json crashes CLI startup even with clean env", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".tokenizer"), { recursive: true });
    writeFileSync(join(home, ".tokenizer", "proxy.json"), JSON.stringify({ HTTPS_PROXY: "127.0.0.1:7890" }));
    const res = runCli(["status"], home, {});
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("ERR_INVALID_URL");
    expect(res.stderr).toContain("src/cli/fetch.ts:28");
  });
});
