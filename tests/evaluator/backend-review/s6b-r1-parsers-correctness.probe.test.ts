import Database from "better-sqlite3";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { parseAiderUsage } from "@/parsers/aider";
import { parseAntigravityUsage } from "@/parsers/antigravity";
import { parseCodexUsage } from "@/parsers/codex";
import { parseOpenCodeUsage } from "@/parsers/opencode";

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

function createOpenCodeDb(homeDir: string): Database.Database {
  const dir = join(homeDir, ".local", "share", "opencode");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "opencode.db"));
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      directory TEXT,
      path TEXT,
      project_id TEXT,
      agent TEXT,
      model TEXT
    );
    CREATE TABLE project (
      id TEXT PRIMARY KEY,
      name TEXT,
      worktree TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
  `);
  db.prepare("INSERT INTO session (id, directory, model) VALUES (?, ?, ?)").run("sess-1", "/tmp/proj", null);
  return db;
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6b-R1 parser correctness probes", () => {
  it("reproduces S6b-R1-01: parseOpenCodeUsage permanently drops streaming assistant message once cursor advances past time_created", () => {
    const homeDir = makeTempDir("s6b-r1-opencode-");
    const db = createOpenCodeDb(homeDir);
    try {
      // Tick 1: assistant message row exists at t=1000 while still streaming (tokens.total === 0)
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        "msg-stream-1",
        "sess-1",
        1700000001000,
        1700000001000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          tokens: { input: 0, output: 0, cache: { read: 0, write: 0 }, total: 0 },
        })
      );

      const cursor = emptyCursor();
      const tick1 = parseOpenCodeUsage({ homeDir, projectRoots: [], cursor });
      expect(tick1.events).toHaveLength(0);
      // Bug: cursor advanced past the unfinished assistant row's time_created
      expect(cursor.opencodeLastTimeCreated).toBe(1700000001000);

      // Turn finishes later: time_updated advances, time_created stays 1700000001000
      db.prepare("UPDATE message SET time_updated = ?, data = ? WHERE id = ?").run(
        1700000005000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          time: { created: 1700000001000, completed: 1700000005000 },
          tokens: { input: 1200, output: 450, reasoning: 0, cache: { read: 300, write: 0 }, total: 1950 },
        }),
        "msg-stream-1"
      );

      const tick2 = parseOpenCodeUsage({ homeDir, projectRoots: [], cursor });
      // Defect reproduced: completed message is permanently missed on all subsequent ticks
      expect(tick2.events).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("reproduces S6b-R1-03: parseCodexUsage loses cross-file highWater state when earlier rollout file is skipped by cursor", () => {
    const homeDir = makeTempDir("s6b-r1-codex-");
    const sessionsDir = join(homeDir, ".codex", "sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const sessionMeta = {
      type: "session_meta",
      timestamp: "2026-01-01T00:00:00.000Z",
      payload: { id: "sess-resume-1", cwd: "/tmp/proj", model: "gpt-5" },
    };
    const turnContext = {
      type: "turn_context",
      timestamp: "2026-01-01T00:00:01.000Z",
      payload: { session_id: "sess-resume-1", cwd: "/tmp/proj", model: "gpt-5" },
    };
    const turn1 = {
      type: "event_msg",
      timestamp: "2026-01-01T00:00:02.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 },
          last_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 },
        },
      },
    };
    const turn2 = {
      type: "event_msg",
      timestamp: "2026-01-01T00:00:03.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 },
          last_token_usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 10, total_tokens: 50 },
        },
      },
    };

    writeFileSync(
      join(sessionsDir, "a-rollout.jsonl"),
      [sessionMeta, turnContext, turn1, turn2].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    const cursor = emptyCursor();
    const firstTick = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    expect(firstTick.events.map((e) => e.totalTokens)).toEqual([100, 50]);

    // Resumed rollout replays cumulative total_token_usage=150 alongside stale last_token_usage=150
    const replayedTurn = {
      type: "event_msg",
      timestamp: "2026-01-01T00:01:00.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 },
          last_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 },
        },
      },
    };
    writeFileSync(
      join(sessionsDir, "b-rollout.jsonl"),
      [sessionMeta, turnContext, replayedTurn].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    // Cold parse (no cursor) sees a-rollout first and correctly filters the replay to 0 events
    const coldResult = parseCodexUsage({ homeDir, projectRoots: [] });
    expect(coldResult.events.map((e) => e.totalTokens)).toEqual([100, 50]);

    // Incremental parse skips a-rollout.jsonl -> highWater is empty -> emits 150 with turn2's sourceEventId!
    const incrementalTick = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    expect(incrementalTick.events).toHaveLength(1);
    expect(incrementalTick.events[0].sourceEventId).toBe(firstTick.events[1].sourceEventId);
    expect(incrementalTick.events[0].totalTokens).toBe(150);
  });

  it("reproduces S6b-R1-04: parseAiderUsage re-emits full history on append and collides sourceEventId on truncation", () => {
    const root = makeTempDir("s6b-r1-aider-");
    const projectDir = join(root, "demo");
    mkdirSync(projectDir, { recursive: true });
    const historyFile = join(projectDir, ".aider.chat.history.md");

    writeFileSync(
      historyFile,
      [
        "# aider chat started at 2026-05-17 10:00:00",
        "# Using model: claude-sonnet-4-6",
        "Tokens: 100 sent, 20 received.",
      ].join("\n") + "\n"
    );

    const cursor = emptyCursor();
    const tick1 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick1.events).toHaveLength(1);
    const oldId = tick1.events[0].sourceEventId;

    // Appending 1 line causes all previous lines to be re-emitted
    appendFileSync(historyFile, "Tokens: 200 sent, 40 received.\n");
    const tick2 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick2.events).toHaveLength(2);
    expect(tick2.events[0].sourceEventId).toBe(oldId);

    // Truncating / restarting history reuses line numbers and collides sourceEventId with old event
    writeFileSync(
      historyFile,
      [
        "# aider chat started at 2026-05-18 12:00:00",
        "# Using model: gpt-5",
        "Tokens: 9,999 sent, 888 received.",
      ].join("\n") + "\n"
    );
    const tick3 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick3.events).toHaveLength(1);
    expect(tick3.events[0].sourceEventId).toBe(oldId);
    expect(tick3.events[0].model).toBe("gpt-5");
    expect(tick3.events[0].totalTokens).toBe(9999 + 888);
  });

  it("reproduces S6b-R1-05: parseOpenCodeUsage throws uncaught when opencode.db is corrupt/unreadable", () => {
    const homeDir = makeTempDir("s6b-r1-opencode-corrupt-");
    const dir = join(homeDir, ".local", "share", "opencode");
    mkdirSync(dir, { recursive: true });
    // Create an invalid/corrupt file or directory at opencode.db so new Database(..., { fileMustExist: true }) fails
    mkdirSync(join(dir, "opencode.db"));

    expect(() => parseOpenCodeUsage({ homeDir, projectRoots: [] })).toThrow();
  });

  it("reproduces S6b-R1-08: parseAntigravityUsage emits non-UTC created_at verbatim and diverges on duplicate step_index across ticks", () => {
    const homeDir = makeTempDir("s6b-r1-agy-");
    const logDir = join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const transcript = join(logDir, "transcript.jsonl");

    writeFileSync(
      transcript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-2.5-pro",
        input_tokens: 100,
        output_tokens: 20,
        created_at: "2026-12-06T10:00:00+07:00",
      }) + "\n"
    );

    const cursor = emptyCursor();
    const tick1 = parseAntigravityUsage({ homeDir, projectRoots: [], cursor });
    expect(tick1.events).toHaveLength(1);
    // Defect 1: raw non-UTC offset string passed through without UTC .toISOString() normalization
    expect(tick1.events[0].occurredAt).toBe("2026-12-06T10:00:00+07:00");

    // Append duplicate step_index=1 row with different token counts
    appendFileSync(
      transcript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        model: "gemini-2.5-pro",
        input_tokens: 500,
        output_tokens: 90,
        created_at: "2026-12-06T10:00:05+07:00",
      }) + "\n"
    );

    // Cold parse keeps the FIRST row (inputTokens=100) via seenEventIds
    const cold = parseAntigravityUsage({ homeDir, projectRoots: [] });
    expect(cold.events).toHaveLength(1);
    expect(cold.events[0].inputTokens).toBe(100);

    // Incremental parse ignores prefix in seenEventIds and emits the SECOND row (inputTokens=500)
    const tick2 = parseAntigravityUsage({ homeDir, projectRoots: [], cursor });
    expect(tick2.events).toHaveLength(1);
    expect(tick2.events[0].inputTokens).toBe(500);
    expect(tick2.events[0].sourceEventId).toBe(tick1.events[0].sourceEventId);
  });
});
