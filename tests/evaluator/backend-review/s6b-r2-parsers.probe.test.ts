import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { parseCursorUsage } from "@/parsers/cursor";
import { parseGrokBuildUsage } from "@/parsers/grok-build";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6b-R2 parser edge-case probes", () => {
  it("reproduces S6b-R2-01: parseCursorUsage and parseGrokBuildUsage diverge between cold and incremental parses on duplicate IDs across ticks", () => {
    // 1) Cursor usage log: cursor.ts:91 returns before seenEventIds (line 123-124)
    const cursorHome = makeTempDir("s6b-r2-cursor-dup-");
    mkdirSync(join(cursorHome, ".tokenizer"), { recursive: true });
    const cursorFile = join(cursorHome, ".tokenizer", "cursor-usage.jsonl");

    writeFileSync(
      cursorFile,
      JSON.stringify({
        ts: "2026-12-06T10:00:00.000Z",
        hook_event_name: "afterAgentResponse",
        conversation_id: "conv-1",
        generation_id: "gen-1",
        model: "grok-4.7-high-fast",
        input_tokens: 100,
        output_tokens: 20,
      }) + "\n"
    );

    const cursor = emptyCursor();
    const cursorTick1 = parseCursorUsage({ homeDir: cursorHome, projectRoots: [], cursor });
    expect(cursorTick1.events).toHaveLength(1);
    expect(cursorTick1.events[0].outputTokens).toBe(20);

    // Second hook row with identical (conversation_id, generation_id) arrives on next tick
    appendFileSync(
      cursorFile,
      JSON.stringify({
        ts: "2026-12-06T10:00:05.000Z",
        hook_event_name: "stop",
        conversation_id: "conv-1",
        generation_id: "gen-1",
        model: "grok-4.7-high-fast",
        input_tokens: 100,
        output_tokens: 999,
      }) + "\n"
    );

    // Cold parse keeps the FIRST row (outputTokens=20)
    const cursorCold = parseCursorUsage({ homeDir: cursorHome, projectRoots: [] });
    expect(cursorCold.events).toHaveLength(1);
    expect(cursorCold.events[0].outputTokens).toBe(20);

    // Incremental parse skips prefix before seenEventIds and emits the SECOND row (outputTokens=999)
    const cursorTick2 = parseCursorUsage({ homeDir: cursorHome, projectRoots: [], cursor });
    expect(cursorTick2.events).toHaveLength(1);
    expect(cursorTick2.events[0].sourceEventId).toBe(cursorTick1.events[0].sourceEventId);
    expect(cursorTick2.events[0].outputTokens).toBe(999);

    // 2) Grok Build updates.jsonl: grok-build.ts:251 returns before seenEventIds (line 299-300)
    const grokHome = makeTempDir("s6b-r2-grok-dup-");
    const sessionDir = join(grokHome, ".grok", "sessions", "%2Ftmp%2Fp", "sess-g1");
    mkdirSync(sessionDir, { recursive: true });
    const updatesFile = join(sessionDir, "updates.jsonl");

    writeFileSync(
      updatesFile,
      JSON.stringify({
        timestamp: 1794346000,
        params: {
          sessionId: "sess-g1",
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "prompt-1",
            usage: { inputTokens: 100, outputTokens: 15 },
          },
          _meta: { eventId: "evt-1", agentTimestampMs: 1794346000000 },
        },
      }) + "\n"
    );

    const grokCursor = emptyCursor();
    const grokTick1 = parseGrokBuildUsage({ homeDir: grokHome, projectRoots: [], cursor: grokCursor });
    expect(grokTick1.events).toHaveLength(1);
    expect(grokTick1.events[0].outputTokens).toBe(15);

    appendFileSync(
      updatesFile,
      JSON.stringify({
        timestamp: 1794346005,
        params: {
          sessionId: "sess-g1",
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "prompt-1",
            usage: { inputTokens: 100, outputTokens: 888 },
          },
          _meta: { eventId: "evt-1", agentTimestampMs: 1794346005000 },
        },
      }) + "\n"
    );

    const grokCold = parseGrokBuildUsage({ homeDir: grokHome, projectRoots: [] });
    expect(grokCold.events).toHaveLength(1);
    expect(grokCold.events[0].outputTokens).toBe(15);

    const grokTick2 = parseGrokBuildUsage({ homeDir: grokHome, projectRoots: [], cursor: grokCursor });
    expect(grokTick2.events).toHaveLength(1);
    expect(grokTick2.events[0].sourceEventId).toBe(grokTick1.events[0].sourceEventId);
    expect(grokTick2.events[0].outputTokens).toBe(888);
  });

  it("reproduces S6b-R2-02: parseGrokBuildUsage throws uncaught RangeError on out-of-range numeric timestamp in resolveTimestamp", () => {
    const homeDir = makeTempDir("s6b-r2-grok-ts-");
    const sessionDir = join(homeDir, ".grok", "sessions", "%2Ftmp%2Fp", "sess-bad-ts");
    mkdirSync(sessionDir, { recursive: true });

    // Nanosecond timestamp (> 8.64e15 max JS Date ms) in _meta.agentTimestampMs
    writeFileSync(
      join(sessionDir, "updates.jsonl"),
      JSON.stringify({
        timestamp: 1794346000,
        params: {
          sessionId: "sess-bad-ts",
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "p-1",
            usage: { inputTokens: 100, outputTokens: 20 },
          },
          _meta: { eventId: "evt-ns", agentTimestampMs: 1794346719251000000 },
        },
      }) + "\n"
    );

    // Defect: resolveTimestamp runs outside try/catch and throws RangeError, crashing collectEvents()
    expect(() => parseGrokBuildUsage({ homeDir, projectRoots: [] })).toThrow(RangeError);
  });
});
