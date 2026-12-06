import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyCursor, recordFile } from "@/cli/cursor";
import { parseClaudeUsage } from "@/parsers/claude";
import { parseCursorUsage } from "@/parsers/cursor";
import { readJsonlFile } from "@/parsers/jsonl";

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

function buildLargeJsonlFile(filePath: string, targetBytes: number, lineBuilder: (idx: number) => string) {
  const sampleLine = lineBuilder(0);
  const linesPerChunk = 100;
  let written = 0;
  let idx = 0;
  writeFileSync(filePath, "");
  while (written < targetBytes) {
    const chunk: string[] = [];
    for (let i = 0; i < linesPerChunk; i += 1) {
      const line = i === 0 && idx === 0 ? sampleLine : lineBuilder(idx);
      chunk.push(line);
      idx += 1;
    }
    const payload = chunk.join("\n") + "\n";
    appendFileSync(filePath, payload);
    written += Buffer.byteLength(payload, "utf8");
  }
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6b-R1 JSONL whole-file memory & O(history) append probe", () => {
  it("reproduces S6b-R1-02: readJsonlFile + parseCursorUsage/parseClaudeUsage materialize a ~200MB file in RAM when only 1 line is appended", () => {
    const homeDir = makeTempDir("s6b-r1-jsonl-mem-");
    const claudeDir = join(homeDir, ".claude", "projects", "demo");
    mkdirSync(claudeDir, { recursive: true });
    const claudeFile = join(claudeDir, "large-session.jsonl");

    const pad = "x".repeat(4000);
    // ~200 MB synthetic Claude JSONL file (~49k lines)
    buildLargeJsonlFile(claudeFile, 200 * 1024 * 1024, (i) =>
      JSON.stringify({
        type: "assistant",
        uuid: `u-${i}`,
        sessionId: "sess-big",
        timestamp: "2026-12-01T00:00:00.000Z",
        cwd: "/tmp/proj",
        message: {
          id: `msg-${i}`,
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: pad }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      })
    );

    const fileBytes = statSync(claudeFile).size;
    expect(fileBytes).toBeGreaterThanOrEqual(200 * 1024 * 1024);

    // Pre-populate cursor at the 200MB boundary (simulating steady-state daemon)
    const cursor = emptyCursor();
    cursor.claudeParserVersion = 2;
    recordFile(claudeFile, cursor, fileBytes);

    // Append a single ~250-byte turn
    const appendedLine = JSON.stringify({
      type: "assistant",
      uuid: "u-final",
      sessionId: "sess-big",
      timestamp: "2026-12-01T00:01:00.000Z",
      cwd: "/tmp/proj",
      message: {
        id: "msg-final",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "done" }],
        usage: { input_tokens: 25, output_tokens: 15 },
      },
    });
    appendFileSync(claudeFile, appendedLine + "\n");

    const memBefore = process.memoryUsage();
    const t0 = performance.now();
    const result = parseClaudeUsage({ homeDir, projectRoots: [], cursor });
    const elapsedMs = performance.now() - t0;
    const memAfter = process.memoryUsage();

    expect(result.events).toHaveLength(1);
    expect(result.events[0].sourceEventId).toBe("claude-jsonl:msg-final:u-final");

    // Quantify memory & latency impact (logged for report evidence)
    const heapDeltaMb = (memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024);
    const rssDeltaMb = (memAfter.rss - memBefore.rss) / (1024 * 1024);
    console.info(
      `[S6b-R1-02] claude 1-line append on ${(fileBytes / (1024 * 1024)).toFixed(1)}MB file: ` +
        `elapsed=${elapsedMs.toFixed(1)}ms, heapDelta=${heapDeltaMb.toFixed(1)}MB, ` +
        `rssDelta=${rssDeltaMb.toFixed(1)}MB, rss=${(memAfter.rss / (1024 * 1024)).toFixed(1)}MB`
    );

    // Also measure readJsonlFile + parseCursorUsage (which does not use prefix lines at all)
    const tokDir = join(homeDir, ".tokenizer");
    mkdirSync(tokDir, { recursive: true });
    const cursorFile = join(tokDir, "cursor-usage.jsonl");
    const cursorPad = "y".repeat(2000);
    buildLargeJsonlFile(cursorFile, 120 * 1024 * 1024, (i) =>
      JSON.stringify({
        ts: "2026-12-01T00:00:00.000Z",
        conversation_id: "conv-1",
        generation_id: `gen-${i}`,
        model: "claude-4-sonnet",
        workspace_roots: [cursorPad],
        input_tokens: 100,
        output_tokens: 20,
      })
    );
    const cursorBytes = statSync(cursorFile).size;
    recordFile(cursorFile, cursor, cursorBytes);
    appendFileSync(
      cursorFile,
      JSON.stringify({
        ts: "2026-12-01T00:01:00.000Z",
        conversation_id: "conv-1",
        generation_id: "gen-final",
        model: "claude-4-sonnet",
        input_tokens: 100,
        output_tokens: 20,
      }) + "\n"
    );

    const t1 = performance.now();
    const cursorRes = parseCursorUsage({ homeDir, projectRoots: [], cursor });
    const cursorElapsedMs = performance.now() - t1;
    const jsonl = readJsonlFile(cursorFile);

    expect(cursorRes.events).toHaveLength(1);
    expect(cursorRes.events[0].sourceEventId).toBe("cursor:conv-1:gen-final");
    // Defect: readJsonlFile decoded all ~59k lines into memory even though parseCursorUsage skipped every line <= emitAfter
    expect(jsonl.lines.length).toBeGreaterThan(50_000);
    expect(elapsedMs).toBeGreaterThan(100);
    console.info(
      `[S6b-R1-02] cursor 1-line append on ${(cursorBytes / (1024 * 1024)).toFixed(1)}MB file: ` +
        `elapsed=${cursorElapsedMs.toFixed(1)}ms, totalLinesMaterialized=${jsonl.lines.length}`
    );
  }, 60_000);
});
