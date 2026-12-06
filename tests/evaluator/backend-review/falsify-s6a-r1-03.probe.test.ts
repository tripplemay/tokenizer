import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  writeFileSync(join(dir, "device.json"), JSON.stringify({ id: "dev-falsify", name: "Falsify" }));
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ deviceToken: "tok-falsify" }));
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6a-R1-03: runOnce quadratic queue.jsonl rewrites", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    tempHome = mkdtempSync(join(tmpdir(), "tokenizer-falsify-s6a-r1-03-"));
    setupTokenizerHome(tempHome);
  });

  afterEach(() => {
    vi.doUnmock("node:os");
    vi.doUnmock("@/cli/atomic-file");
    vi.doUnmock("@/parsers/codex");
    vi.doUnmock("@/cli/fetch");
    vi.doUnmock("@/quota/run");
    vi.doUnmock("@/cli/harness");
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = "";
    }
  });

  it("verifies runOnce triggers quadratic writeFileAtomic volume on queue.jsonl and measures wall-clock sync time", async () => {
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const actualAtomic = await vi.importActual<typeof import("@/cli/atomic-file")>("@/cli/atomic-file");
    const queueWrites: number[] = [];
    vi.doMock("@/cli/atomic-file", () => ({
      ...actualAtomic,
      writeFileAtomic: (path: string, content: string) => {
        if (path.endsWith("queue.jsonl")) {
          queueWrites.push(Buffer.byteLength(content, "utf8"));
        }
        return actualAtomic.writeFileAtomic(path, content);
      }
    }));

    const N = 1000;
    const events = Array.from({ length: N }, (_, i) =>
      makeEvent(`evt-${i}`, new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + i * 1000).toISOString(), 8000)
    );
    vi.doMock("@/parsers/codex", () => ({
      parseCodexUsage: () => ({ events, warnings: [] })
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
    vi.doMock("@/cli/fetch", () => ({
      agentFetch: vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/api/devices/heartbeat")) {
          return new Response(JSON.stringify({ ok: true, deviceId: "dev-falsify", lastSeenAt: new Date().toISOString() }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { events: UsageEventInput[] };
        return new Response(
          JSON.stringify({ inserted: body.events.length, duplicates: 0, received: body.events.length, deviceId: "dev-falsify" }),
          { status: 200 }
        );
      })
    }));

    const { runOnce } = await import("@/cli/agent");
    const { queuePath } = await import("@/cli/config");

    const startMs = performance.now();
    await runOnce();
    const elapsedMs = performance.now() - startMs;

    // 1 initial writeQueue(events) + 40 onBatchSynced writes + 1 clearQueue() = 42 writes
    const initialBytes = queueWrites[0];
    const totalBytesWritten = queueWrites.reduce((a, b) => a + b, 0);
    console.log(
      `[Falsify S6a-R1-03] N=${N}, initialBytes=${initialBytes}, writeCount=${queueWrites.length}, totalBytesWritten=${totalBytesWritten}, ratio=${(totalBytesWritten / initialBytes).toFixed(2)}x, elapsedMs=${elapsedMs.toFixed(1)}`
    );

    expect(queueWrites.length).toBe(42);
    expect(totalBytesWritten).toBeGreaterThan(initialBytes * 20);
    expect(readFileSync(queuePath, "utf8")).toBe("");
  });
});
