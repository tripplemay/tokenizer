import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageEventInput } from "@/shared/usage";

let tempHome = "";

function makeEvent(id: string, occurredAt: string): UsageEventInput {
  return {
    source: "codex",
    sourceEventId: id,
    occurredAt,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15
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
  writeFileSync(join(dir, "device.json"), JSON.stringify({ id: "dev-falsify", name: "Falsify" }));
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ deviceToken: "tok-falsify" }));
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6a-R1-01: real overlapping runOnce() invocations", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    tempHome = mkdtempSync(join(tmpdir(), "tokenizer-falsify-s6a-r1-01-"));
    setupTokenizerHome(tempHome);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("node:os");
    vi.doUnmock("@/parsers/codex");
    vi.doUnmock("@/cli/fetch");
    vi.doUnmock("@/quota/run");
    vi.doUnmock("@/cli/harness");
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = "";
    }
  });

  it("reproduces S6a-R1-01 via two real runOnce() calls when Run 2 upload fails while Run 1 completes", async () => {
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
          if (cursor) cursor.files[codexLogPath] = { mtimeMs: 2000, size: 200 };
          return { events: [makeEvent("codex-e2", "2026-12-06T10:05:00.000Z")], warnings: [] };
        }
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
    const run1UploadInFlight = new Promise<void>((resolve) => {
      const waitRun1 = new Promise<void>((res) => {
        releaseRun1Upload = res;
      });
      vi.doMock("@/cli/fetch", () => ({
        agentFetch: vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith("/api/devices/heartbeat")) {
            return new Response(JSON.stringify({ ok: true, deviceId: "dev-falsify", lastSeenAt: new Date().toISOString() }), { status: 200 });
          }
          if (url.endsWith("/api/usage/events/batch")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { events: UsageEventInput[] };
            const ids = parsed.events.map((e) => e.sourceEventId);
            // Run 1 only has codex-e1; hold it in-flight
            if (ids.length === 1 && ids[0] === "codex-e1") {
              resolve();
              await waitRun1;
              syncedByServer.push(...ids);
              return new Response(JSON.stringify({ inserted: 1, duplicates: 0, received: 1, deviceId: "dev-falsify" }), { status: 200 });
            }
            // Empty batch (Run 3) succeeds with 0 events
            if (ids.length === 0) {
              return new Response(JSON.stringify({ inserted: 0, duplicates: 0, received: 0, deviceId: "dev-falsify" }), { status: 200 });
            }
            // Run 2 fails with 413
            return new Response("payload rejected", { status: 413 });
          }
          throw new Error(`Unexpected URL: ${url}`);
        })
      }));
    });

    vi.useFakeTimers();
    const { runOnce } = await import("@/cli/agent");
    const { readQueue } = await import("@/cli/sync");
    const { readCursor } = await import("@/cli/cursor");

    let run1Started = false;
    void run1UploadInFlight.then(() => {
      run1Started = true;
    });
    const run1Promise = runOnce();
    while (!run1Started) {
      await vi.advanceTimersByTimeAsync(0);
    }

    // Run 2 is a genuine overlapping runOnce() call (e.g. manual `tokenizer run` or overlapping cron)
    phase = 2;
    const run2Promise = runOnce().catch((e: Error) => e);
    await vi.runAllTimersAsync();
    const run2Err = await run2Promise;
    expect(run2Err).toBeInstanceOf(Error);
    expect((run2Err as Error).message).toContain("Sync failed: 413");

    // Before Run 1 finishes, codex-e2 IS in queue.jsonl and cursor IS at 200
    expect(readQueue().map((e) => e.sourceEventId)).toEqual(["codex-e1", "codex-e2"]);
    expect(readCursor().files[codexLogPath]?.size).toBe(200);

    // Run 1 finishes its in-flight batch and calls writeQueue(remaining) -> clearQueue()
    releaseRun1Upload();
    await run1Promise;

    // codex-e2 was NEVER synced, queue.jsonl is now empty, and cursor.json stays at 200
    expect(syncedByServer).toEqual(["codex-e1"]);
    expect(readQueue()).toEqual([]);
    expect(readCursor().files[codexLogPath]?.size).toBe(200);

    // Subsequent runOnce() collects 0 events
    phase = 3;
    const run3 = await runOnce();
    expect(run3.received).toBe(0);
    expect(syncedByServer).toEqual(["codex-e1"]);
  });
});
