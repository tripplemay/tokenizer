import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { parseOpenCodeUsage } from "@/parsers/opencode";

const { fakeHome, agentFetchMock } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require("node:path") as typeof import("node:path");
  return {
    fakeHome: fs.mkdtempSync(path.join(os.tmpdir(), "falsify-s6b-r1-01-home-")),
    agentFetchMock: vi.fn(),
  };
});

vi.mock("@/cli/fetch", () => ({
  agentFetch: agentFetchMock,
}));

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return {
    ...actual,
    homedir: () => fakeHome,
  };
});

vi.mock("@/quota/run", () => ({
  runQuotaRefresh: vi.fn(async () => {}),
}));

vi.mock("@/cli/harness", () => ({
  runHarnessSync: vi.fn(async () => ({ projects: 0, issues: [] })),
  formatHarnessLogLines: vi.fn(() => []),
}));

function setupOpenCodeDb(homeDir: string): Database.Database {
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
  for (const entry of [".tokenizer", ".local"]) {
    rmSync(join(fakeHome, entry), { recursive: true, force: true });
  }
});

afterAll(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S6b-R1-01: OpenCode streaming/same-ms cursor drop", () => {
  const originalXdg = process.env.XDG_DATA_HOME;

  beforeEach(() => {
    delete process.env.XDG_DATA_HOME;
    const tokDir = join(fakeHome, ".tokenizer");
    mkdirSync(tokDir, { recursive: true });
    writeFileSync(
      join(tokDir, "config.json"),
      JSON.stringify({
        serverUrl: "http://localhost:3999",
        projectRoots: [],
        sources: {
          claude: false,
          codex: false,
          opencode: true,
          aider: false,
          kimicode: false,
          antigravity: false,
          grokBuild: false,
          cursor: false,
        },
      })
    );
    writeFileSync(
      join(tokDir, "device.json"),
      JSON.stringify({
        id: "review-s6b-r1-01-dev",
        name: "review-dev",
        hostname: "localhost",
        platform: "darwin",
      })
    );
    writeFileSync(join(tokDir, "credentials.json"), JSON.stringify({ deviceToken: "review-dummy-token" }));
  });

  afterEach(() => {
    if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalXdg;
  });

  it("confirms S6b-R1-01 via full runOnce() path: streaming assistant message is permanently lost after cursor.json persistence", async () => {
    const db = setupOpenCodeDb(fakeHome);
    const uploadedSourceEventIds: string[] = [];

    agentFetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/usage/events/batch")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { events?: Array<{ sourceEventId: string }> };
        const events = body.events ?? [];
        for (const ev of events) uploadedSourceEventIds.push(ev.sourceEventId);
        return new Response(
          JSON.stringify({ received: events.length, inserted: events.length, updated: 0, duplicates: 0 }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/api/devices/heartbeat")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });

    try {
      const { runOnce } = await import("@/cli/agent");

      // Tick 1: user message + in-flight streaming assistant message (tokens.total = 0)
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        "msg-user-1",
        "sess-1",
        1700000000500,
        1700000000500,
        JSON.stringify({ role: "user" })
      );
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        "msg-asst-stream",
        "sess-1",
        1700000001000,
        1700000001000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          tokens: { input: 0, output: 0, cache: { read: 0, write: 0 }, total: 0 },
        })
      );

      await runOnce();

      const persistedCursor1 = JSON.parse(readFileSync(join(fakeHome, ".tokenizer", "cursor.json"), "utf8")) as {
        opencodeLastTimeCreated: number;
      };
      expect(persistedCursor1.opencodeLastTimeCreated).toBe(1700000001000);
      expect(uploadedSourceEventIds).toEqual([]);

      // Turn finishes later: time_updated and tokens/cost update, time_created stays 1700000001000
      db.prepare("UPDATE message SET time_updated = ?, data = ? WHERE id = ?").run(
        1700000008000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          cost: 0.042,
          time: { created: 1700000001000, completed: 1700000008000 },
          tokens: { input: 2000, output: 600, reasoning: 0, cache: { read: 500, write: 0 }, total: 3100 },
        }),
        "msg-asst-stream"
      );

      await runOnce();

      // Permanently dropped across runOnce() ticks
      expect(uploadedSourceEventIds).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("confirms S6b-R1-01 same-ms and out-of-order completion variants", () => {
    const homeDir = makeTempDir("falsify-s6b-r1-01-variants-");
    const db = setupOpenCodeDb(homeDir);
    try {
      const cursor = emptyCursor();

      // Variant 1: user message at T=1000 advances cursor even though 0 assistant rows exist
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        "msg-u1",
        "sess-1",
        1700000001000,
        1700000001000,
        JSON.stringify({ role: "user" })
      );
      const t1 = parseOpenCodeUsage({ homeDir, projectRoots: [], cursor });
      expect(t1.events).toHaveLength(0);
      expect(cursor.opencodeLastTimeCreated).toBe(1700000001000);

      // Assistant message created within the same millisecond T=1000 is missed by strict `>`
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        "msg-a1",
        "sess-1",
        1700000001000,
        1700000001000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          tokens: { input: 100, output: 20, cache: { read: 0, write: 0 }, total: 120 },
        })
      );
      const t2 = parseOpenCodeUsage({ homeDir, projectRoots: [], cursor });
      expect(t2.events).toHaveLength(0);

      // Variant 2: out-of-order completion (streaming turn at T=2000, completed turn at T=3000)
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        "msg-stream-older",
        "sess-1",
        1700000002000,
        1700000002000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          tokens: { input: 0, output: 0, cache: { read: 0, write: 0 }, total: 0 },
        })
      );
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        "msg-done-newer",
        "sess-1",
        1700000003000,
        1700000003000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          tokens: { input: 300, output: 50, cache: { read: 0, write: 0 }, total: 350 },
        })
      );

      const t3 = parseOpenCodeUsage({ homeDir, projectRoots: [], cursor });
      expect(t3.events.map((e) => e.sourceEventId)).toEqual(["opencode:msg-done-newer"]);
      expect(cursor.opencodeLastTimeCreated).toBe(1700000003000);

      // Older streaming message completes at T=5000 (time_created remains 2000 < cursor 3000)
      db.prepare("UPDATE message SET time_updated = ?, data = ? WHERE id = ?").run(
        1700000005000,
        JSON.stringify({
          role: "assistant",
          modelID: "gpt-5",
          time: { created: 1700000002000, completed: 1700000005000 },
          tokens: { input: 900, output: 200, cache: { read: 0, write: 0 }, total: 1100 },
        }),
        "msg-stream-older"
      );
      const t4 = parseOpenCodeUsage({ homeDir, projectRoots: [], cursor });
      expect(t4.events).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
