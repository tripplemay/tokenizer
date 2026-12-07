import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { purgeInstallation } from "@/cli/service";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("uninstall-service --purge and status token visibility", () => {
  it("refuses destructive purge in non-interactive shells without --yes", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokenizer-purge-guard-"));
    tempDirs.push(home);
    mkdirSync(join(home, ".tokenizer"), { recursive: true });
    writeFileSync(join(home, ".tokenizer", "credentials.json"), JSON.stringify({ deviceToken: "dtok_keep" }));

    await expect(
      purgeInstallation({
        homeDir: home,
        isTTY: false,
        yes: false,
        uninstallServiceFn: () => "No tokenizer service found"
      })
    ).rejects.toThrow(/--yes/);
    expect(existsSync(join(home, ".tokenizer", "credentials.json"))).toBe(true);
  });

  it("removes ~/.tokenizer, matching CLI symlink, systemd unit, and prints server-token revocation notice", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokenizer-purge-posix-"));
    tempDirs.push(home);
    const tokenizerDir = join(home, ".tokenizer");
    const appBin = join(tokenizerDir, "app", "bin");
    const localBin = join(home, ".local", "bin");
    const systemdDir = join(home, ".config", "systemd", "user");
    mkdirSync(appBin, { recursive: true });
    mkdirSync(localBin, { recursive: true });
    mkdirSync(systemdDir, { recursive: true });
    writeFileSync(join(appBin, "tokenizer"), "#!/bin/sh\n");
    writeFileSync(join(tokenizerDir, "credentials.json"), JSON.stringify({ deviceToken: "dtok_secret" }));
    writeFileSync(join(systemdDir, "tokenizer-agent.service"), "[Service]\n");
    if (process.platform !== "win32") {
      symlinkSync(join(appBin, "tokenizer"), join(localBin, "tokenizer"));
    }

    const hookCalls: string[] = [];
    const out = await purgeInstallation({
      homeDir: home,
      platformName: "linux",
      isTTY: false,
      yes: true,
      uninstallServiceFn: () => "Removed cron fallback",
      uninstallCursorHookFn: (opts) => {
        hookCalls.push(opts?.homeDir ?? "");
        return { removed: 1 };
      }
    });

    expect(existsSync(tokenizerDir)).toBe(false);
    expect(existsSync(join(systemdDir, "tokenizer-agent.service"))).toBe(false);
    if (process.platform !== "win32") {
      expect(() => lstatSync(join(localBin, "tokenizer"))).toThrow();
    }
    expect(hookCalls).toEqual([home]);
    expect(out).toContain("--force-enroll");
    expect(out).toContain("deviceToken");
  });

  it("does not touch foreign symlinks outside ~/.tokenizer and triggers Windows PATH cleanup on win32", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokenizer-purge-foreign-"));
    tempDirs.push(home);
    const localBin = join(home, ".local", "bin");
    const foreignTarget = join(home, "custom-bin");
    mkdirSync(localBin, { recursive: true });
    mkdirSync(foreignTarget, { recursive: true });
    writeFileSync(join(foreignTarget, "tokenizer"), "#!/bin/sh\n");
    if (process.platform !== "win32") {
      symlinkSync(join(foreignTarget, "tokenizer"), join(localBin, "tokenizer"));
    }

    await purgeInstallation({
      homeDir: home,
      platformName: "darwin",
      isTTY: false,
      yes: true,
      uninstallServiceFn: () => "No tokenizer service found",
      uninstallCursorHookFn: () => ({ removed: 0 })
    });
    if (process.platform !== "win32") {
      expect(lstatSync(join(localBin, "tokenizer")).isSymbolicLink()).toBe(true);
    }

    const removePathMock = vi.fn(() => true);
    mkdirSync(join(home, ".tokenizer", "bin"), { recursive: true });
    const winOut = await purgeInstallation({
      homeDir: home,
      platformName: "win32",
      isTTY: false,
      yes: true,
      uninstallServiceFn: () => "Removed scheduled task: Tokenizer Agent",
      uninstallCursorHookFn: () => ({ removed: 0 }),
      removeWindowsPathFn: removePathMock
    });
    expect(removePathMock).toHaveBeenCalledWith(join(home, ".tokenizer", "bin"));
    expect(winOut).toContain("Windows user PATH");
  });

  it("CLI uninstall-service without --purge leaves ~/.tokenizer intact and status redacts full deviceToken", () => {
    const home = mkdtempSync(join(tmpdir(), "tokenizer-cli-purge-"));
    tempDirs.push(home);
    const tokDir = join(home, ".tokenizer");
    mkdirSync(tokDir, { recursive: true });
    const secretToken = "dtok_prefix12345_full_secret_suffix_should_not_leak";
    writeFileSync(join(tokDir, "credentials.json"), JSON.stringify({ deviceToken: secretToken }));
    writeFileSync(join(tokDir, "config.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:9", projectRoots: [], sources: {} }));

    const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    const env = { ...process.env, HOME: home, USERPROFILE: home };

    const statusRes = spawnSync(process.execPath, [tsx, "src/cli/index.ts", "status"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      timeout: 10_000
    });
    expect(statusRes.status).toBe(0);
    expect(statusRes.stdout).toContain("prefix=dtok_prefix1...");
    expect(statusRes.stdout).toContain("mtime=");
    expect(statusRes.stdout).not.toContain(secretToken);

    const guardRes = spawnSync(process.execPath, [tsx, "src/cli/index.ts", "uninstall-service", "--purge"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      timeout: 10_000
    });
    expect(guardRes.status).not.toBe(0);
    expect(existsSync(join(tokDir, "credentials.json"))).toBe(true);

    const purgeRes = spawnSync(process.execPath, [tsx, "src/cli/index.ts", "uninstall-service", "--purge", "--yes"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      timeout: 15_000
    });
    expect(purgeRes.status).toBe(0);
    expect(existsSync(tokDir)).toBe(false);
    expect(readFileSync("docs/credential-rotation.md", "utf8")).toContain("--force-enroll");
  });
});
