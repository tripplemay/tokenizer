import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageEventInput } from "@/shared/usage";

let tempHome = "";

function makeEvent(id: string, occurredAt: string, extraRawBytes = 0): UsageEventInput {
  return {
    source: "codex",
    sourceEventId: id,
    occurredAt,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    ...(extraRawBytes > 0 ? { rawJson: { pad: "x".repeat(extraRawBytes) } } : {})
  };
}

function setupTokenizerHome(home: string) {
  const dir = join(home, ".tokenizer");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      serverUrl: "https://example.test",
      projectRoots: [],
      sources: {
        claude: false,
        codex: true,
        opencode: false,
        aider: false,
        kimicode: false,
        antigravity: false,
        grokBuild: false,
        cursor: false
      }
    })
  );
  writeFileSync(join(dir, "device.json"), JSON.stringify({ id: "dev-probe", name: "Probe" }));
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ deviceToken: "tok-probe" }));
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R1 sync, queue, fetch, and diagnostics probes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    tempHome = mkdtempSync(join(tmpdir(), "tokenizer-s6a-r1-sync-"));
    setupTokenizerHome(tempHome);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("node:os");
    vi.doUnmock("undici");
    vi.doUnmock("@/parsers/codex");
    vi.doUnmock("@/cli/fetch");
    vi.doUnmock("@/quota/run");
    vi.doUnmock("@/cli/harness");
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = "";
    }
  });

  it("reproduces S6a-R1-01: overlapping runOnce clobbers queue.jsonl after cursor.json already advanced, permanently losing events", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    let phase = 1;
    const codexLogPath = join(tempHome, ".codex", "sessions", "session.jsonl");
    vi.doMock("@/parsers/codex", () => ({
      parseCodexUsage: ({ cursor }: { cursor?: { files: Record<string, { mtimeMs: number; size: number }> } }) => {
        if (phase === 1) {
          if (cursor) cursor.files[codexLogPath] = { mtimeMs: 1000, size: 100 };
          return { events: [makeEvent("codex-e1", "2026-12-06T10:00:00.000Z")], warnings: [] };
        }
        if (phase === 2) {
          expect(cursor?.files[codexLogPath]?.size).toBe(100);
          if (cursor) cursor.files[codexLogPath] = { mtimeMs: 2000, size: 200 };
          return { events: [makeEvent("codex-e2", "2026-12-06T10:05:00.000Z")], warnings: [] };
        }
        expect(cursor?.files[codexLogPath]?.size).toBe(200);
        return { events: [], warnings: [] };
      }
    }));

    vi.doMock("@/quota/run", () => ({ runQuotaRefresh: vi.fn(async () => {}) }));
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
        snapshot: { attemptedAt: new Date().toISOString(), status: "idle", reported: 0, failed: 0, relayed: 0, modeIntents: 0, issues: [] },
        issueDetailsChanged: false,
        recovered: false
      }))
    }));

    const syncedByServer: string[] = [];
    let releaseRun1Upload!: () => void;
    const run1UploadStarted = new Promise<void>((resolve) => {
      const waitUpload = new Promise<void>((res) => {
        releaseRun1Upload = res;
      });
      let batchCalls = 0;
      vi.doMock("@/cli/fetch", () => ({
        agentFetch: vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith("/api/devices/heartbeat")) {
            return new Response(JSON.stringify({ ok: true, deviceId: "dev-probe", lastSeenAt: new Date().toISOString() }), { status: 200 });
          }
          if (url.endsWith("/api/usage/events/batch")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { events: UsageEventInput[] };
            batchCalls += 1;
            if (batchCalls === 1) {
              resolve();
              await waitUpload;
            }
            for (const ev of parsed.events) syncedByServer.push(ev.sourceEventId);
            return new Response(
              JSON.stringify({ inserted: parsed.events.length, duplicates: 0, received: parsed.events.length, deviceId: "dev-probe" }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected URL: ${url}`);
        })
      }));
    });

    const { runOnce } = await import("@/cli/agent");
    const { readQueue } = await import("@/cli/sync");
    const { readCursor, writeCursor } = await import("@/cli/cursor");
    const { collectEvents, dedupeBySourceEventId, writeQueue } = await import("@/cli/collect");
    const { readConfig } = await import("@/cli/config");

    const run1Promise = runOnce();
    await run1UploadStarted;

    // Run 2 (`tokenizer collect` or an overlapping `tokenizer run`) reads cursor=100, collects codex-e2, writes queue.jsonl, advances cursor=200.
    phase = 2;
    const c2 = readCursor();
    const collected2 = collectEvents(readConfig(), c2);
    const merged2 = dedupeBySourceEventId([...readQueue(), ...collected2.events]);
    writeQueue(merged2);
    writeCursor(c2);

    expect(readQueue().map((e) => e.sourceEventId)).toContain("codex-e2");
    expect(readCursor().files[codexLogPath]?.size).toBe(200);

    // Run 1 finishes syncing codex-e1 and calls writeQueue(remaining) -> clearQueue(), wiping codex-e2!
    releaseRun1Upload();
    await run1Promise;

    // Defect reproduced: codex-e2 was never uploaded and was wiped from queue.jsonl while cursor.json remains at size 200.
    expect(syncedByServer).toEqual(["codex-e1"]);
    expect(readQueue()).toEqual([]);
    expect(readCursor().files[codexLogPath]?.size).toBe(200);

    // Run 3 collects 0 events because cursor.json is already past codex-e2.
    phase = 3;
    const run3Result = await runOnce();
    expect(run3Result.received).toBe(0);
    expect(syncedByServer).toEqual(["codex-e1"]);
  });

  it("reproduces S6a-R1-03: syncEvents onBatchSynced rewrites full remaining queue.jsonl per 25-event batch with quadratic O(N^2/B) write volume", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { events: UsageEventInput[] };
        return new Response(
          JSON.stringify({ inserted: body.events.length, duplicates: 0, received: body.events.length, deviceId: "dev-probe" }),
          { status: 200 }
        );
      })
    }));

    const { queuePath } = await import("@/cli/config");
    const { writeQueue } = await import("@/cli/collect");
    const { syncEvents } = await import("@/cli/sync");

    const events = Array.from({ length: 250 }, (_, i) =>
      makeEvent(`evt-${i}`, new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(), 4000)
    );
    writeQueue(events);
    const initialQueueBytes = readFileSync(queuePath, "utf8").length;

    let totalBytesRewritten = 0;
    let rewriteCalls = 0;
    await syncEvents(
      { serverUrl: "https://example.test", projectRoots: [], sources: { claude: false, codex: true, opencode: false, aider: false, kimicode: false } },
      events,
      {
        onBatchSynced: ({ remaining }) => {
          writeQueue(remaining);
          rewriteCalls += 1;
          const bytes = existsSync(queuePath) ? readFileSync(queuePath, "utf8").length : 0;
          totalBytesRewritten += bytes;
        }
      }
    );

    expect(rewriteCalls).toBe(10);
    expect(totalBytesRewritten).toBeGreaterThan(initialQueueBytes * 4);
  });

  it("reproduces S6a-R1-05: agentFetch shares a single AbortSignal.timeout across proxy and direct fallback so timeout aborts fallback immediately", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });
    writeFileSync(join(tempHome, ".tokenizer", "proxy.json"), JSON.stringify({ HTTPS_PROXY: "http://127.0.0.1:7890" }));

    const observedAbortedStates: boolean[] = [];
    vi.doMock("undici", () => {
      class MockAgent {}
      class MockProxyAgent {}
      return {
        Agent: MockAgent,
        ProxyAgent: MockProxyAgent,
        fetch: vi.fn(async (_url: string, init: { signal?: AbortSignal }) => {
          observedAbortedStates.push(Boolean(init.signal?.aborted));
          if (observedAbortedStates.length === 1) {
            await new Promise<void>((_, reject) => {
              if (init.signal?.aborted) {
                reject(init.signal.reason ?? new Error("aborted"));
                return;
              }
              init.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason ?? new Error("TimeoutError"));
              });
            });
          }
          if (init.signal?.aborted) {
            throw init.signal.reason ?? new Error("The operation was aborted due to timeout");
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        })
      };
    });

    const { agentFetch, fetchStrategyState } = await import("@/cli/fetch");
    expect(fetchStrategyState().preferred).toBe("proxy");

    await expect(
      agentFetch("https://example.test/api/devices/heartbeat", {
        method: "POST",
        signal: AbortSignal.timeout(25)
      })
    ).rejects.toThrow();

    expect(observedAbortedStates).toEqual([false, true]);
    expect(fetchStrategyState().preferred).toBe("proxy");
  });

  it("reproduces S6a-R1-06: syncEvents retries non-retryable 4xx responses and aborts before syncing valid subsequent batches", async () => {
    vi.useFakeTimers();
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { events: UsageEventInput[] };
      if (body.events.some((e) => e.sourceEventId === "poison-newest")) {
        return new Response("payload too large", { status: 413 });
      }
      return new Response(JSON.stringify({ inserted: body.events.length, duplicates: 0, received: body.events.length }), { status: 200 });
    });
    vi.doMock("@/cli/fetch", () => ({ agentFetch: fetchMock }));

    const { syncEvents } = await import("@/cli/sync");
    const events = [
      makeEvent("poison-newest", "2026-12-06T12:00:00.000Z"),
      ...Array.from({ length: 25 }, (_, i) => makeEvent(`valid-older-${i}`, `2026-12-06T10:00:${String(i).padStart(2, "0")}.000Z`))
    ];

    const pending = syncEvents(
      { serverUrl: "https://example.test", projectRoots: [], sources: { claude: false, codex: true, opencode: false, aider: false, kimicode: false } },
      events
    );
    const outcome = pending.catch((err: Error) => err);
    await vi.runAllTimersAsync();
    const err = await outcome;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("413");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("reproduces S6a-R1-07: runHeartbeat clears state.json lastError on success even when lastSyncStatus is failed", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });
    vi.doMock("@/parsers/codex", () => ({
      parseCodexUsage: () => ({ events: [makeEvent("e1", "2026-12-06T10:00:00.000Z")], warnings: [] })
    }));
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (url: string) => {
        if (url.endsWith("/api/devices/heartbeat")) {
          return new Response(JSON.stringify({ ok: true, deviceId: "dev-probe", lastSeenAt: new Date().toISOString() }), { status: 200 });
        }
        return new Response("internal error", { status: 500 });
      })
    }));

    vi.useFakeTimers();
    const { runOnce, runHeartbeat } = await import("@/cli/agent");
    const { readDiagnostics } = await import("@/cli/sync");

    const p = runOnce().catch((e: Error) => e);
    await vi.runAllTimersAsync();
    const err = await p;
    expect(err).toBeInstanceOf(Error);

    expect(readDiagnostics().lastSyncStatus).toBe("failed");
    expect(readDiagnostics().lastError).toContain("Sync failed: 500");

    await runHeartbeat();
    const diagAfterBeat = readDiagnostics();
    expect(diagAfterBeat.lastSyncStatus).toBe("failed");
    expect(diagAfterBeat.lastError).toBeNull();
  });
});
