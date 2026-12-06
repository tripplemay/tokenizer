import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tokenizerCronLines } from "@/cli/service-cron";

const mockState = vi.hoisted(() => ({
  homeDir: "",
  crontabText: "# user cron\n0 * * * * echo keep-me\n",
  crontabWrites: [] as string[]
}));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => mockState.homeDir,
    platform: () => "linux"
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args?: readonly string[]) => {
      if (file === "systemctl") throw new Error("no systemd");
      if (file === "crontab") {
        if (args?.[0] === "-l") return mockState.crontabText;
        if (args?.[0]) {
          const content = readFileSync(args[0], "utf8");
          mockState.crontabWrites.push(content);
          mockState.crontabText = content;
          return "";
        }
      }
      return "";
    }
  };
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R3-03: serviceStatus/uninstallService crontab.tmp staleness and unvalidated CLI intervals", () => {
  beforeEach(() => {
    mockState.homeDir = mkdtempSync(join(tmpdir(), "tokenizer-s6a-r3-svc-"));
    mockState.crontabText = "# user cron\n0 * * * * echo keep-me\n";
    mockState.crontabWrites = [];
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(mockState.homeDir, { recursive: true, force: true });
  });

  it("reproduces S6a-R3-03: uninstallService leaves non-empty crontab.tmp so serviceStatus still reports cron fallback configured", async () => {
    const { installService, serviceStatus, uninstallService } = await import("@/cli/service");

    installService({ heartbeatSeconds: 60, syncMinutes: 15 });
    expect(serviceStatus()).toContain("cron fallback configured");

    const uninstallOut = uninstallService();
    expect(uninstallOut).toContain("Removed cron fallback");

    // Bug: crontab.tmp still exists containing "\n", so serviceStatus() reports it as still configured!
    const tmpPath = join(mockState.homeDir, ".tokenizer", "crontab.tmp");
    expect(existsSync(tmpPath)).toBe(true);
    expect(readFileSync(tmpPath, "utf8")).toBe("# user cron\n0 * * * * echo keep-me\n");
    expect(serviceStatus()).toContain("cron fallback configured");

    // Calling uninstallService again on a clean crontab still rewrites crontab and claims removal.
    const writesBefore = mockState.crontabWrites.length;
    const secondOut = uninstallService();
    expect(mockState.crontabWrites.length).toBe(writesBefore + 1);
    expect(secondOut).toContain("Removed cron fallback");
  });

  it("reproduces S6a-R3-03: unvalidated syncMinutes produces invalid cron lines and NaN intervals disable tick scheduling", () => {
    const nanLines = tokenizerCronLines({ binPath: "/usr/local/bin/tokenizer", logPath: "/tmp/a.log", syncMinutes: Number("abc") });
    expect(nanLines[0]).toContain("*/NaN * * * *");

    const largeLines = tokenizerCronLines({ binPath: "/usr/local/bin/tokenizer", logPath: "/tmp/a.log", syncMinutes: 120 });
    expect(largeLines[0]).toContain("*/120 * * * *");

    // Also verify CLI `agent --heartbeat-seconds abc` does not reject NaN synchronously before starting.
    const home = join(mockState.homeDir, "cli-home");
    mkdirSync(join(home, ".tokenizer"), { recursive: true });
    writeFileSync(join(home, ".tokenizer", "config.json"), JSON.stringify({
      serverUrl: "http://127.0.0.1:9",
      projectRoots: [],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false, antigravity: false, grokBuild: false, cursor: false }
    }));
    writeFileSync(join(home, ".tokenizer", "device.json"), JSON.stringify({ id: "dev_1", name: "n" }));
    writeFileSync(join(home, ".tokenizer", "credentials.json"), JSON.stringify({ deviceToken: "tok" }));

    const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    // Short timeout: if CLI rejected NaN immediately it would exit 1 in <1s; instead it enters runAgent with NaN.
    const res = spawnSync(process.execPath, [tsx, "src/cli/index.ts", "agent", "--heartbeat-seconds", "abc", "--sync-minutes", "xyz"], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      timeout: 1_500,
      killSignal: "SIGTERM"
    });
    expect(res.error?.message ?? "").toMatch(/ETIMEDOUT/i);
  });
});
