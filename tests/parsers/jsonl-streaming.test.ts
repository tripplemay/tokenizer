import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyCursor, recordFile } from "@/cli/cursor";
import { findLineStartOffset, forEachJsonlLineFrom, JSONL_CHUNK_BYTES } from "@/parsers/jsonl";
import { parseAiderUsage } from "@/parsers/aider";
import { parseAntigravityUsage } from "@/parsers/antigravity";
import { parseClaudeUsage } from "@/parsers/claude";
import { parseCodexUsage } from "@/parsers/codex";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(dir, 0o755);
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("B-20 chunked JSONL streaming correctness", () => {
  it("preserves UTF-8 multibyte characters straddling the 64KB chunk boundary", () => {
    const dir = makeTempDir("tk-jsonl-utf8-");
    const file = join(dir, "multibyte.jsonl");
    // Place a 4-byte emoji (🚀) + CJK text right across byte 65,536.
    const asciiPrefix = "a".repeat(JSONL_CHUNK_BYTES - 2);
    const payload = `${asciiPrefix}🚀中文结束\n{"ok":true}\n`;
    writeFileSync(file, payload, "utf8");

    const lines: string[] = [];
    const res = forEachJsonlLineFrom(file, 0, ({ text }) => {
      lines.push(text);
    });
    expect(res.byteLength).toBe(Buffer.byteLength(payload, "utf8"));
    expect(lines).toEqual([`${asciiPrefix}🚀中文结束`, '{"ok":true}']);
  });

  it("rewinds partial unterminated line offset so newly completed JSON parses cleanly", () => {
    const dir = makeTempDir("tk-jsonl-partial-");
    const file = join(dir, "partial.jsonl");
    const line1 = '{"id":1}\n';
    const partial = '{"id":2';
    writeFileSync(file, line1 + partial, "utf8");

    const firstOffset = Buffer.byteLength(line1 + partial, "utf8");
    appendFileSync(file, ',"done":true}\n', "utf8");

    const rewound = findLineStartOffset(file, firstOffset);
    expect(rewound).toBe(Buffer.byteLength(line1, "utf8"));

    const tailLines: string[] = [];
    forEachJsonlLineFrom(file, firstOffset, ({ text }) => {
      tailLines.push(text);
    });
    expect(tailLines).toEqual(['{"id":2,"done":true}']);
  });

  it("resolves first-row Claude metadata cleanly when cursor only called recordFile()", () => {
    const home = makeTempDir("tk-claude-tail-");
    const claudeDir = join(home, ".claude", "projects", "demo");
    mkdirSync(claudeDir, { recursive: true });
    const file = join(claudeDir, "session.jsonl");
    const row1 = {
      type: "assistant",
      uuid: "u-first",
      sessionId: "sess-1",
      timestamp: "2026-12-01T00:00:00.000Z",
      cwd: "/tmp/proj",
      message: { id: "msg-split", role: "assistant", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 2 } }
    };
    writeFileSync(file, `${JSON.stringify(row1)}\n`);
    const cursor = emptyCursor();
    cursor.claudeParserVersion = 2;
    recordFile(file, cursor, statSync(file).size);

    const row2 = {
      type: "assistant",
      uuid: "u-second",
      sessionId: "sess-1",
      timestamp: "2026-12-01T00:00:05.000Z",
      cwd: "/tmp/proj",
      message: { id: "msg-split", role: "assistant", model: "claude-sonnet-4-6", usage: { input_tokens: 20, output_tokens: 15 } }
    };
    appendFileSync(file, `${JSON.stringify(row2)}\n`);

    const parsed = parseClaudeUsage({ homeDir: home, projectRoots: [], cursor });
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].sourceEventId).toBe("claude-jsonl:msg-split:u-first");
    expect(parsed.events[0].occurredAt).toBe("2026-12-01T00:00:00.000Z");
    expect(parsed.events[0].outputTokens).toBe(15);
  });
});

describe("B-11 & B-12 Codex highWater persistence, Antigravity UTC, and Aider incremental IDs", () => {
  it("persists Codex cumulative highWater across ticks so resumed rollout replays do not double-count", () => {
    const home = makeTempDir("tk-codex-hw-");
    const dir = join(home, ".codex", "sessions");
    mkdirSync(dir, { recursive: true });

    const meta = { type: "session_meta", timestamp: "2026-01-01T00:00:00.000Z", payload: { id: "sess-hw", cwd: "/tmp/proj", model: "gpt-5" } };
    const turn1 = {
      type: "event_msg",
      timestamp: "2026-01-01T00:00:02.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 },
          last_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 }
        }
      }
    };
    writeFileSync(join(dir, "a.jsonl"), `${JSON.stringify(meta)}\n${JSON.stringify(turn1)}\n`);

    const cursor = emptyCursor();
    const tick1 = parseCodexUsage({ homeDir: home, projectRoots: [], cursor });
    expect(tick1.events).toHaveLength(1);
    expect(cursor.codexHighWater?.["sess-hw"]?.totalTokens).toBe(100);

    const replay = { ...turn1, timestamp: "2026-01-01T00:01:00.000Z" };
    writeFileSync(join(dir, "b.jsonl"), `${JSON.stringify(meta)}\n${JSON.stringify(replay)}\n`);

    const tick2 = parseCodexUsage({ homeDir: home, projectRoots: [], cursor });
    expect(tick2.events).toHaveLength(0);
  });

  it("normalizes non-UTC Antigravity created_at offsets to UTC ISO strings", () => {
    const home = makeTempDir("tk-agy-utc-");
    const logDir = join(home, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, "transcript.jsonl"),
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-2.5-pro",
        input_tokens: 100,
        output_tokens: 20,
        created_at: "2026-12-06T10:00:00+07:00"
      })}\n`
    );

    const res = parseAntigravityUsage({ homeDir: home, projectRoots: [] });
    expect(res.events).toHaveLength(1);
    expect(res.events[0].occurredAt).toBe("2026-12-06T03:00:00.000Z");
  });

  it("streams Aider appends incrementally and prevents sourceEventId collision on history rewrite", () => {
    const root = makeTempDir("tk-aider-inc-");
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });
    const history = join(proj, ".aider.chat.history.md");
    writeFileSync(
      history,
      ["# aider chat started at 2026-05-17 10:00:00", "# Using model: claude-sonnet-4-6", "Tokens: 100 sent, 20 received."].join("\n") + "\n"
    );

    const cursor = emptyCursor();
    const tick1 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick1.events).toHaveLength(1);
    expect(tick1.events[0].sourceEventId).toMatch(/^aider:v2:/);
    const oldId = tick1.events[0].sourceEventId;

    appendFileSync(history, "Tokens: 200 sent, 40 received.\n");
    const tick2 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick2.events).toHaveLength(1);
    expect(tick2.events[0].totalTokens).toBe(240);

    // Rewrite/truncate history: headHash changes, so rewritten session produces a distinct ID.
    writeFileSync(
      history,
      ["# aider chat started at 2026-05-18 12:00:00", "# Using model: gpt-5", "Tokens: 9,999 sent, 888 received."].join("\n") + "\n"
    );
    const tick3 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick3.events).toHaveLength(1);
    expect(tick3.events[0].sourceEventId).not.toBe(oldId);
    expect(tick3.events[0].totalTokens).toBe(9999 + 888);
  });
});
