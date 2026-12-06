import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6a-R2-02: readQueue and runOnce failure handling", () => {
  const temps: string[] = [];

  function makeHome(prefix: string): { home: string; tokenizerDir: string } {
    const home = mkdtempSync(join(tmpdir(), prefix));
    temps.push(home);
    const tokenizerDir = join(home, ".tokenizer");
    mkdirSync(tokenizerDir, { recursive: true });
    writeFileSync(
      join(tokenizerDir, "config.json"),
      JSON.stringify({
        serverUrl: "http://127.0.0.1:9",
        projectRoots: [],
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
      })
    );
    writeFileSync(
      join(tokenizerDir, "device.json"),
      JSON.stringify({ id: "dev_falsify", name: "falsify", hostname: "falsify", platform: "darwin", metadata: {} })
    );
    writeFileSync(join(tokenizerDir, "credentials.json"), JSON.stringify({ deviceToken: "tok-falsify" }));
    writeFileSync(
      join(tokenizerDir, "state.json"),
      JSON.stringify({ lastSyncStatus: "success", lastError: null })
    );
    return { home, tokenizerDir };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("node:os");
    vi.doUnmock("@/cli/fetch");
    vi.doUnmock("@/cli/collect");
    vi.doUnmock("@/cli/harness");
    vi.doUnmock("@/quota/run");
    vi.resetModules();
    for (const dir of temps.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reproduces S6a-R2-02: readQueue throws on whitespace or truncated line, while writeQueue itself always emits valid JSONL", async () => {
    const { home, tokenizerDir } = makeHome("falsify-s6a-r2-02-q-");

    vi.resetModules();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });

    const { readQueue } = await import("@/cli/sync");
    const { writeQueue } = await import("@/cli/collect");

    // Normal writeQueue writes valid JSONL atomically without whitespace-only lines
    writeQueue([
      { source: "codex", sourceEventId: "ev-valid-1", occurredAt: "2026-12-06T00:00:00.000Z", inputTokens: 1, outputTokens: 2 }
    ]);
    expect(readQueue()).toHaveLength(1);

    // Edge-case 1: trailing whitespace-only line passes `.filter(Boolean)` and crashes JSON.parse
    writeFileSync(
      join(tokenizerDir, "queue.jsonl"),
      `${JSON.stringify({ source: "codex", sourceEventId: "ev-valid-1", occurredAt: "2026-12-06T00:00:00.000Z" })}\n   \n`
    );
    expect(() => readQueue()).toThrow(SyntaxError);

    // Edge-case 2: truncated JSON line also blocks reading valid queued events
    writeFileSync(
      join(tokenizerDir, "queue.jsonl"),
      `${JSON.stringify({ source: "codex", sourceEventId: "ev-valid-1", occurredAt: "2026-12-06T00:00:00.000Z" })}\n{"source":"codex"\n`
    );
    expect(() => readQueue()).toThrow(SyntaxError);
  });

  it("reproduces S6a-R2-02 in runAgent(): daemon sync() swallows pre-try SyntaxError, heartbeat reports lastSyncStatus=success, and daemon quota refresh continues", async () => {
    const { home, tokenizerDir } = makeHome("falsify-s6a-r2-02-daemon-");
    writeFileSync(
      join(tokenizerDir, "queue.jsonl"),
      `${JSON.stringify({ source: "codex", sourceEventId: "ev-1", occurredAt: "2026-12-06T00:00:00.000Z" })}\n   \n`
    );

    const postedUrls: string[] = [];
    const heartbeatPayloads: Array<Record<string, unknown>> = [];
    const quotaCalls: number[] = [];

    vi.resetModules();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (url: string, init?: RequestInit) => {
        postedUrls.push(url);
        if (url.endsWith("/api/devices/heartbeat") && init?.body) {
          heartbeatPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return new Response(JSON.stringify({ ok: true, deviceId: "dev_falsify", lastSeenAt: new Date().toISOString() }), { status: 200 });
      }),
      fetchStrategyState: () => ({ proxyAvailable: false, proxyUrl: null, preferred: "direct" })
    }));
    vi.doMock("@/cli/harness", () => ({
      runHarnessSync: vi.fn(async () => ({
        reported: 0,
        failed: 0,
        skippedReports: [],
        skippedAppliedAcks: [],
        applied: 0,
        skipped: [],
        stagedIntents: 0,
        skippedModeIntents: [],
        issues: [],
        snapshot: {
          attemptedAt: new Date().toISOString(),
          status: "idle",
          reported: 0,
          failed: 0,
          relayed: 0,
          modeIntents: 0,
          issues: []
        },
        issueDetailsChanged: false,
        recovered: false
      }))
    }));
    vi.doMock("@/quota/run", () => ({
      runQuotaRefresh: vi.fn(async () => {
        quotaCalls.push(Date.now());
      })
    }));

    vi.useFakeTimers();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const { runAgent } = await import("@/cli/agent");
    const { readState } = await import("@/cli/config");

    const agentPromise = runAgent({ heartbeatSeconds: 60, syncMinutes: 1 });
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(60_000);

    process.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(60_000);
    await agentPromise;

    expect(exitSpy).toHaveBeenCalledWith(0);
    // Sync batch endpoint was never reached because readQueue() threw before syncEvents()
    expect(postedUrls.some((u) => u.endsWith("/api/usage/events/batch"))).toBe(false);
    // Heartbeat kept reporting success diagnostics from state.json
    expect(heartbeatPayloads.length).toBeGreaterThanOrEqual(2);
    const latestDiag = (heartbeatPayloads.at(-1)?.device as Record<string, unknown>)?.diagnostics as Record<string, unknown>;
    expect(latestDiag.lastSyncStatus).toBe("success");
    expect(latestDiag.lastError).toBeNull();
    expect(latestDiag.queueDepth).toBe(2);

    // state.json and agent.log record no sync failure
    const state = readState();
    expect(state.lastSyncStatus).toBe("success");
    expect(state.lastError).toBeNull();
    const logPath = join(tokenizerDir, "logs", "agent.log");
    expect(existsSync(logPath)).toBe(true);
    const logText = readFileSync(logPath, "utf8");
    expect(logText).not.toContain("sync failed");
    // Daemon-mode quota refresh still runs in tick() independently of sync()
    expect(quotaCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("reproduces S6a-R2-02: pre-try collectEvents() or writeQueue() error in runOnce() also skips state.json and agent.log", async () => {
    const { home, tokenizerDir } = makeHome("falsify-s6a-r2-02-collect-");

    vi.resetModules();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => home };
    });
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
      fetchStrategyState: () => ({ proxyAvailable: false, proxyUrl: null, preferred: "direct" })
    }));
    vi.doMock("@/cli/collect", async () => {
      const actual = await vi.importActual<typeof import("@/cli/collect")>("@/cli/collect");
      return {
        ...actual,
        collectEvents: () => {
          throw new Error("SqliteError: database is locked");
        }
      };
    });

    const { runOnce } = await import("@/cli/agent");
    const { readState } = await import("@/cli/config");

    await expect(runOnce()).rejects.toThrow("SqliteError: database is locked");
    const state = readState();
    expect(state.lastSyncStatus).toBe("success");
    expect(state.lastError).toBeNull();
    expect(existsSync(join(tokenizerDir, "logs", "agent.log"))).toBe(false);
  });
});
