import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockState = vi.hoisted(() => ({
  homeDir: "",
  harnessUrls: [] as string[],
  quotaCalls: 0,
  heartbeatActive: 0,
  maxHeartbeatConcurrent: 0,
  resolveHeartbeats: [] as Array<() => void>
}));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => mockState.homeDir
  };
});

vi.mock("@/cli/fetch", () => ({
  agentFetch: vi.fn(async (url: string) => {
    if (url.includes("/api/devices/heartbeat")) {
      mockState.heartbeatActive += 1;
      mockState.maxHeartbeatConcurrent = Math.max(mockState.maxHeartbeatConcurrent, mockState.heartbeatActive);
      await new Promise<void>((resolve) => mockState.resolveHeartbeats.push(resolve));
      mockState.heartbeatActive -= 1;
      return new Response(JSON.stringify({ ok: true, deviceId: "dev_1", lastSeenAt: "2026-12-06T00:00:00.000Z" }), { status: 200 });
    }
    if (url.includes("/api/usage/events/batch")) {
      return new Response(JSON.stringify({ inserted: 0, updated: 0, duplicates: 0, received: 0 }), { status: 200 });
    }
    if (url.includes("/api/harness/")) {
      mockState.harnessUrls.push(url);
      return new Response(JSON.stringify({ intents: [], decisions: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  })
}));

vi.mock("@/quota/run", () => ({
  runQuotaRefresh: vi.fn(async (cfg: { serverUrl: string }) => {
    mockState.quotaCalls += 1;
    // Record the serverUrl passed by runAgent into tick()
    mockState.harnessUrls.push(`quota:${cfg.serverUrl}`);
  })
}));

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R3-04: runAgent uses stale startup config for harness/quota and lacks beat single-flight", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockState.homeDir = mkdtempSync(join(tmpdir(), "tokenizer-s6a-r3-agent-"));
    mockState.harnessUrls = [];
    mockState.quotaCalls = 0;
    mockState.heartbeatActive = 0;
    mockState.maxHeartbeatConcurrent = 0;
    mockState.resolveHeartbeats = [];
    mkdirSync(join(mockState.homeDir, ".tokenizer"), { recursive: true });
    writeFileSync(join(mockState.homeDir, ".tokenizer", "config.json"), JSON.stringify({
      serverUrl: "http://old-server.local",
      projectRoots: [],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false, antigravity: false, grokBuild: false, cursor: false }
    }));
    writeFileSync(join(mockState.homeDir, ".tokenizer", "device.json"), JSON.stringify({ id: "dev_1", name: "dev" }));
    writeFileSync(join(mockState.homeDir, ".tokenizer", "credentials.json"), JSON.stringify({ deviceToken: "tok_1" }));
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(mockState.homeDir, { recursive: true, force: true });
  });

  it("reproduces S6a-R3-04: tick() keeps passing startup serverUrl to harness & quota after config.json changes, and overlaps slow heartbeats", async () => {
    const { configure } = await import("@/cli/config");
    const { runAgent } = await import("@/cli/agent");

    const agentPromise = runAgent({ heartbeatSeconds: 5, syncMinutes: 60 });

    // Let initial beat() start and finish
    await vi.advanceTimersByTimeAsync(0);
    while (mockState.resolveHeartbeats.length > 0) mockState.resolveHeartbeats.shift()!();
    // Let initial sync() (which calls heartbeat + batch + quota + harness) complete
    await vi.advanceTimersByTimeAsync(0);
    while (mockState.resolveHeartbeats.length > 0) mockState.resolveHeartbeats.shift()!();
    await vi.advanceTimersByTimeAsync(0);

    // User runs `tokenizer configure --server-url http://new-server.local` while agent is running
    configure({ serverUrl: "http://new-server.local" });
    mockState.harnessUrls = [];

    // Advance 5s: tick fires beat() (slow, stays pending), harness (due immediately), and quota (due immediately)
    await vi.advanceTimersByTimeAsync(5_000);
    // Advance another 5s while first tick's beat() is still pending -> second beat() fires concurrently!
    await vi.advanceTimersByTimeAsync(5_000);

    expect(mockState.maxHeartbeatConcurrent).toBeGreaterThanOrEqual(2);
    expect(mockState.harnessUrls.some((u) => u.startsWith("http://old-server.local/api/harness/"))).toBe(true);
    expect(mockState.harnessUrls.some((u) => u === "quota:http://old-server.local")).toBe(true);

    // Clean up pending heartbeats and trigger SIGTERM-like exit via process.exit spy
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    while (mockState.resolveHeartbeats.length > 0) mockState.resolveHeartbeats.shift()!();
    process.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(60_000);
    await agentPromise;
    exitSpy.mockRestore();
  });
});
