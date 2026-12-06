import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyCursor, recordFile } from "@/cli/cursor";
import { parseAntigravityUsage } from "@/parsers/antigravity";
import { parseClaudeUsage } from "@/parsers/claude";
import { parseCodexUsage } from "@/parsers/codex";
import { parseCursorUsage } from "@/parsers/cursor";
import { parseGrokBuildUsage } from "@/parsers/grok-build";
import { parseKimiCodeUsage } from "@/parsers/kimicode";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildLinesFile(filePath: string, count: number, lineBuilder: (idx: number) => string) {
  writeFileSync(filePath, "");
  const chunk: string[] = [];
  for (let i = 0; i < count; i += 1) {
    chunk.push(lineBuilder(i));
    if (chunk.length >= 500) {
      appendFileSync(filePath, chunk.join("\n") + "\n");
      chunk.length = 0;
    }
  }
  if (chunk.length > 0) {
    appendFileSync(filePath, chunk.join("\n") + "\n");
  }
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6b-R1-02: JSONL parsers O(history) read & parse on 1-line append", () => {
  it("reproduces S6b-R1-02 across all 6 JSONL parsers: claude/codex/antigravity JSON.parse all historical lines and cursor/grok-build/kimicode decode all historical bytes on 1-line append", () => {
    const homeDir = makeTempDir("falsify-s6b-r1-02-all-");
    const historyLines = 2000;

    // 1. Claude
    const claudeDir = join(homeDir, ".claude", "projects", "demo");
    mkdirSync(claudeDir, { recursive: true });
    const claudeFile = join(claudeDir, "sess.jsonl");
    buildLinesFile(claudeFile, historyLines, (i) =>
      JSON.stringify({
        type: "assistant",
        uuid: `u-${i}`,
        sessionId: "sess-1",
        timestamp: "2026-12-01T00:00:00.000Z",
        cwd: "/tmp/proj",
        message: { id: `m-${i}`, role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 10, output_tokens: 5 } },
      })
    );
    const claudeCursor = emptyCursor();
    claudeCursor.claudeParserVersion = 2;
    recordFile(claudeFile, claudeCursor, statSync(claudeFile).size);
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: "assistant",
        uuid: "u-new",
        sessionId: "sess-1",
        timestamp: "2026-12-01T00:01:00.000Z",
        cwd: "/tmp/proj",
        message: { id: "m-new", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "new" }], usage: { input_tokens: 11, output_tokens: 6 } },
      }) + "\n"
    );

    const parseSpy = vi.spyOn(JSON, "parse");
    const claudeRes = parseClaudeUsage({ homeDir, projectRoots: [], cursor: claudeCursor });
    expect(claudeRes.events).toHaveLength(1);
    const claudeParseCalls = parseSpy.mock.calls.length;
    expect(claudeParseCalls).toBe(historyLines + 1);

    // 2. Codex
    const codexDir = join(homeDir, ".codex", "sessions", "2026", "12", "01");
    mkdirSync(codexDir, { recursive: true });
    const codexFile = join(codexDir, "rollout.jsonl");
    buildLinesFile(codexFile, historyLines, (i) =>
      i === 0
        ? JSON.stringify({ type: "session_meta", payload: { id: "codex-sess", cwd: "/tmp/proj", model: "gpt-5" } })
        : JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-01T00:00:00.000Z",
            payload: { type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
          })
    );
    const codexCursor = emptyCursor();
    recordFile(codexFile, codexCursor, statSync(codexFile).size);
    appendFileSync(
      codexFile,
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-01T00:01:00.000Z",
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 } } },
      }) + "\n"
    );
    parseSpy.mockClear();
    const codexRes = parseCodexUsage({ homeDir, projectRoots: [], cursor: codexCursor });
    expect(codexRes.events).toHaveLength(1);
    const codexParseCalls = parseSpy.mock.calls.length;
    expect(codexParseCalls).toBe(historyLines + 1);

    // 3. Antigravity
    const agDir = join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs");
    mkdirSync(agDir, { recursive: true });
    const agFile = join(agDir, "transcript.jsonl");
    buildLinesFile(agFile, historyLines, (i) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: i,
        model: "gemini-2.5-pro",
        input_tokens: 10,
        output_tokens: 5,
        created_at: "2026-12-01T00:00:00.000Z",
      })
    );
    const agCursor = emptyCursor();
    recordFile(agFile, agCursor, statSync(agFile).size);
    appendFileSync(
      agFile,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: historyLines,
        model: "gemini-2.5-pro",
        input_tokens: 22,
        output_tokens: 8,
        created_at: "2026-12-01T00:01:00.000Z",
      }) + "\n"
    );
    parseSpy.mockClear();
    const agRes = parseAntigravityUsage({ homeDir, projectRoots: [], cursor: agCursor });
    expect(agRes.events).toHaveLength(1);
    const agParseCalls = parseSpy.mock.calls.length;
    expect(agParseCalls).toBe(historyLines + 1);

    // 4. Cursor, Grok Build, Kimi Code: skip JSON.parse on prefix, yet decode entire file into string lines
    const tokDir = join(homeDir, ".tokenizer");
    mkdirSync(tokDir, { recursive: true });
    const cursorFile = join(tokDir, "cursor-usage.jsonl");
    buildLinesFile(cursorFile, historyLines, (i) =>
      JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", conversation_id: "c1", generation_id: `g-${i}`, input_tokens: 10, output_tokens: 5 })
    );
    const cursorState = emptyCursor();
    recordFile(cursorFile, cursorState, statSync(cursorFile).size);
    appendFileSync(
      cursorFile,
      JSON.stringify({ ts: "2026-12-01T00:01:00.000Z", conversation_id: "c1", generation_id: "g-new", input_tokens: 10, output_tokens: 5 }) + "\n"
    );

    const grokDir = join(homeDir, ".grok", "sessions", "proj", "sess-1");
    mkdirSync(grokDir, { recursive: true });
    const grokFile = join(grokDir, "updates.jsonl");
    buildLinesFile(grokFile, historyLines, (i) =>
      JSON.stringify({ sessionUpdate: "turn_completed", timestamp: "2026-12-01T00:00:00.000Z", prompt_id: `p-${i}`, usage: { inputTokens: 10, outputTokens: 5 } })
    );
    const grokCursor = emptyCursor();
    recordFile(grokFile, grokCursor, statSync(grokFile).size);
    appendFileSync(
      grokFile,
      JSON.stringify({ sessionUpdate: "turn_completed", timestamp: "2026-12-01T00:01:00.000Z", prompt_id: "p-new", usage: { inputTokens: 10, outputTokens: 5 } }) + "\n"
    );

    const kimiDir = join(homeDir, ".kimi-code", "sessions", "sess-1", "agents", "main");
    mkdirSync(kimiDir, { recursive: true });
    const kimiFile = join(kimiDir, "wire.jsonl");
    buildLinesFile(kimiFile, historyLines, (i) =>
      JSON.stringify({ type: "usage.record", usageScope: "turn", time: 1764547200000 + i, model: "kimi-k2", usage: { inputOther: 10, output: 5 } })
    );
    const kimiCursor = emptyCursor();
    recordFile(kimiFile, kimiCursor, statSync(kimiFile).size);
    appendFileSync(
      kimiFile,
      JSON.stringify({ type: "usage.record", usageScope: "turn", time: 1764547300000, model: "kimi-k2", usage: { inputOther: 10, output: 5 } }) + "\n"
    );

    const subToStrSpy = vi.spyOn(Buffer.prototype, "toString");
    parseSpy.mockClear();

    const curRes = parseCursorUsage({ homeDir, projectRoots: [], cursor: cursorState });
    const curStrings = subToStrSpy.mock.calls.length;
    const curParseCalls = parseSpy.mock.calls.length;
    expect(curRes.events).toHaveLength(1);
    expect(curParseCalls).toBe(1);
    expect(curStrings).toBeGreaterThanOrEqual(historyLines + 1);

    subToStrSpy.mockClear();
    parseSpy.mockClear();
    const grokRes = parseGrokBuildUsage({ homeDir, projectRoots: [], cursor: grokCursor });
    const grokStrings = subToStrSpy.mock.calls.length;
    const grokParseCalls = parseSpy.mock.calls.length;
    expect(grokRes.events).toHaveLength(1);
    expect(grokParseCalls).toBe(1);
    expect(grokStrings).toBeGreaterThanOrEqual(historyLines + 1);

    subToStrSpy.mockClear();
    parseSpy.mockClear();
    const kimiRes = parseKimiCodeUsage({ homeDir, projectRoots: [], cursor: kimiCursor });
    const kimiStrings = subToStrSpy.mock.calls.length;
    const kimiParseCalls = parseSpy.mock.calls.length;
    expect(kimiRes.events).toHaveLength(1);
    expect(kimiParseCalls).toBe(1);
    expect(kimiStrings).toBeGreaterThanOrEqual(historyLines + 1);

    console.info(
      `[falsify-S6b-R1-02] historyLines=${historyLines}: ` +
        `claude JSON.parse=${claudeParseCalls}, codex JSON.parse=${codexParseCalls}, antigravity JSON.parse=${agParseCalls}; ` +
        `cursor strings=${curStrings}/parse=${curParseCalls}, grok strings=${grokStrings}/parse=${grokParseCalls}, kimi strings=${kimiStrings}/parse=${kimiParseCalls}`
    );
  }, 30_000);
});
