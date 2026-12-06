import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAntigravityProvider,
  mapAntigravityUsageToSnapshots,
  normalizeAntigravityResetTime,
  parseAntigravityWindowSeconds,
  readAntigravityAccountKey,
  resolveAgyBinary,
} from "@/quota/antigravity";
import { runConfiguredProviders } from "@/quota/registry";
import type { QuotaProvider } from "@/quota/types";

const REAL_USAGE_PAYLOAD = {
  conversation_id: "",
  status: "SUCCESS",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9369896650314331,
              reset_time: "2026-12-13T01:21:37Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9218913316726685,
              reset_time: "2026-12-06T11:21:37Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "2026-12-12T07:18:31Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

describe("antigravity quota parser helpers", () => {
  it("parses exact window durations without guessing unrecognized windows", () => {
    expect(parseAntigravityWindowSeconds("weekly")).toBe(604800);
    expect(parseAntigravityWindowSeconds("5h")).toBe(18000);
    expect(parseAntigravityWindowSeconds("30m")).toBe(1800);
    expect(parseAntigravityWindowSeconds("90s")).toBe(90);
    expect(parseAntigravityWindowSeconds("daily")).toBe(86400);
    expect(parseAntigravityWindowSeconds("0h")).toBeNull();
    expect(parseAntigravityWindowSeconds("monthly")).toBeNull();
    expect(parseAntigravityWindowSeconds(null)).toBeNull();
  });

  it("drops epoch zero and invalid reset timestamps while preserving positive ISO instants", () => {
    expect(normalizeAntigravityResetTime("1970-01-01T00:00:00Z")).toBeUndefined();
    expect(normalizeAntigravityResetTime("1969-12-31T23:59:59Z")).toBeUndefined();
    expect(normalizeAntigravityResetTime("not-a-date")).toBeUndefined();
    expect(normalizeAntigravityResetTime("2026-12-13T01:21:37Z")).toBe("2026-12-13T01:21:37.000Z");
  });

  it("resolves agy binary across AGY_BIN override, PATH, and standard home install locations", () => {
    const binPath = join("/home/dev", ".local", "bin", "agy");
    expect(
      resolveAgyBinary({
        env: { PATH: "/usr/bin" },
        homeDir: "/home/dev",
        platform: "darwin",
        exists: (p) => p === binPath,
      })
    ).toBe(binPath);

    expect(
      resolveAgyBinary({
        env: { AGY_BIN: "/custom/agy", PATH: "" },
        homeDir: "/home/dev",
        platform: "linux",
        exists: (p) => p === "/custom/agy",
      })
    ).toBe("/custom/agy");

    expect(
      resolveAgyBinary({
        env: { PATH: "C:\\Tools" },
        homeDir: "C:\\Users\\dev",
        platform: "win32",
        exists: (p) => p === join("C:\\Tools", "agy.exe"),
      })
    ).toBe(join("C:\\Tools", "agy.exe"));
  });

  it("reads installation_id cleanly and falls back to default", () => {
    const cliId = join("/home/dev", ".gemini", "antigravity-cli", "installation_id");
    expect(
      readAntigravityAccountKey("/home/dev", {
        exists: (p) => p === cliId,
        readText: () => "  uuid-cli-123 \n",
      })
    ).toBe("uuid-cli-123");

    expect(
      readAntigravityAccountKey("/home/dev", {
        exists: () => false,
        readText: () => "",
      })
    ).toBe("default");
  });

  it("maps real agy usage --json buckets accurately and strips 1970 reset sentinel", () => {
    const rows = mapAntigravityUsageToSnapshots(REAL_USAGE_PAYLOAD, "uuid-1");
    expect(rows).toHaveLength(4);

    expect(rows[0]).toMatchObject({
      provider: "antigravity",
      accountKey: "uuid-1",
      windowKey: "gemini-weekly",
      utilization: 0.06301,
      unit: "percent",
      resetsAt: "2026-12-13T01:21:37.000Z",
      rawJson: {
        group: "Gemini Models",
        bucketId: "gemini-weekly",
        limit_window_seconds: 604800,
      },
    });
    expect(rows[1]).toMatchObject({
      windowKey: "gemini-5h",
      utilization: 0.078109,
      resetsAt: "2026-12-06T11:21:37.000Z",
      rawJson: { group: "Gemini Models", limit_window_seconds: 18000 },
    });
    expect(rows[3]).toMatchObject({
      windowKey: "3p-5h",
      utilization: 0,
      rawJson: { group: "Claude and GPT models", limit_window_seconds: 18000 },
    });
    expect(rows[3].resetsAt).toBeUndefined();
  });
});

describe("createAntigravityProvider isolation", () => {
  it("fetches and maps snapshots when agy binary and usage output are healthy", async () => {
    const bin = join("/mock", ".local", "bin", "agy");
    const idFile = join("/mock", ".gemini", "antigravity-cli", "installation_id");
    const provider = createAntigravityProvider({
      homeDir: "/mock",
      env: { PATH: "" },
      platform: "darwin",
      exists: (p) => p === bin || p === idFile,
      readText: () => "inst-abc",
      runUsageCommand: async () => ({ stdout: JSON.stringify(REAL_USAGE_PAYLOAD), stderr: "" }),
    });

    expect(await provider.isConfigured()).toBe(true);
    const result = await provider.fetch();
    expect(result.error).toBeUndefined();
    expect(result.accountKey).toBe("inst-abc");
    expect(result.snapshots).toHaveLength(4);
  });

  it("returns structured error on command timeout/invalid output without breaking sibling providers", async () => {
    const bin = join("/mock", ".local", "bin", "agy");
    const failing = createAntigravityProvider({
      homeDir: "/mock",
      env: { PATH: "" },
      platform: "darwin",
      exists: (p) => p === bin,
      runUsageCommand: async () => {
        const err = new Error("Command timed out") as Error & { killed?: boolean };
        err.killed = true;
        throw err;
      },
    });
    const codexOk: QuotaProvider = {
      id: "codex-chatgpt",
      isConfigured: async () => true,
      fetch: async () => ({
        accountKey: "acct-codex",
        snapshots: [{ provider: "codex-chatgpt", accountKey: "acct-codex", windowKey: "rate_limit_primary", utilization: 0.2 }],
      }),
    };

    const agg = await runConfiguredProviders([codexOk, failing]);
    expect(agg.errors.antigravity).toEqual({ code: "timeout", message: "Command timed out" });
    expect(agg.snapshots).toHaveLength(1);
    expect(agg.snapshots[0].provider).toBe("codex-chatgpt");
  });
});
