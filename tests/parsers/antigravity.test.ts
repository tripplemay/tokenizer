import Database from "better-sqlite3";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { diagnoseAntigravity, parseAntigravityUsage } from "@/parsers/antigravity";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-ag-"));
  tempDirs.push(dir);
  return dir;
}

function writeTranscript(
  homeDir: string,
  surfaceDir: "antigravity-cli" | "antigravity" | "antigravity-ide",
  conversationId: string,
  lines: Array<string | Record<string, unknown>>
): string {
  const logDir = join(homeDir, ".gemini", surfaceDir, "brain", conversationId, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const file = join(logDir, "transcript.jsonl");
  const content = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
  writeFileSync(file, content, "utf8");
  return file;
}

function writeSummaryDb(
  homeDir: string,
  surfaceDir: "antigravity-cli" | "antigravity" | "antigravity-ide",
  entries: Array<{ conversationId: string; workspaceUris: string[] }>,
  options?: { createTable?: boolean }
) {
  const root = join(homeDir, ".gemini", surfaceDir);
  mkdirSync(root, { recursive: true });
  const db = new Database(join(root, "conversation_summaries.db"));
  try {
    if (options?.createTable !== false) {
      db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
      const insert = db.prepare("INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)");
      for (const entry of entries) {
        insert.run(entry.conversationId, JSON.stringify(entry.workspaceUris));
      }
    } else {
      db.exec("CREATE TABLE IF NOT EXISTS other_table (id INTEGER PRIMARY KEY)");
    }
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("parseAntigravityUsage", () => {
  it("discovers cli/app/ide transcripts, converts raw input+cache_read tokens, and strips private text from rawJson", () => {
    const homeDir = makeTempHome();
    const projectRoot = join(homeDir, "project");
    const repoDir = join(projectRoot, "alpha-app");
    mkdirSync(join(repoDir, ".git"), { recursive: true });

    writeSummaryDb(homeDir, "antigravity-cli", [
      { conversationId: "conv-cli", workspaceUris: [pathToFileURL(repoDir).href] },
    ]);
    writeSummaryDb(homeDir, "antigravity", [
      { conversationId: "conv-app", workspaceUris: [pathToFileURL(join(projectRoot, "beta-app")).href] },
    ]);
    writeSummaryDb(homeDir, "antigravity-ide", [], { createTable: false });

    writeTranscript(homeDir, "antigravity-cli", "conv-cli", [
      { step_index: 0, type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT", content: "secret prompt", created_at: "2026-12-06T01:00:00Z" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        source: "MODEL",
        model: "gemini-4-neon-xhigh",
        input_tokens: 20607,
        cache_read_tokens: 29099,
        output_tokens: 261,
        content: "assistant secret body",
        thinking: "hidden cot",
        tool_calls: [{ name: "read_file" }],
        created_at: "2026-12-06T01:00:10Z",
      },
      { step_index: 1, type: "ERROR_MESSAGE", status: "DONE", source: "SYSTEM", content: "transient warn", created_at: "2026-12-06T01:00:11Z" },
      { step_index: 2, type: "GENERIC", status: "DONE", source: "MODEL", input_tokens: 0, output_tokens: 0, created_at: "2026-12-06T01:00:12Z" },
    ]);

    writeTranscript(homeDir, "antigravity", "conv-app", [
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        source: "MODEL",
        model: "gemini-4-hydrogen-high",
        input_tokens: 2060,
        cache_read_tokens: 10495,
        output_tokens: 491,
        created_at: "2026-12-06T02:00:00Z",
      },
    ]);

    writeTranscript(homeDir, "antigravity-ide", "conv-ide", [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        source: "MODEL",
        model: "claude-opus-5-5-medium",
        input_tokens: 1000,
        cache_read_tokens: 500,
        cache_write_tokens: 100,
        output_tokens: 50,
        created_at: "2026-12-06T03:00:00Z",
      },
    ]);

    const result = parseAntigravityUsage({ homeDir, projectRoots: [projectRoot] });
    expect(result.warnings).toEqual([]);
    expect(result.events).toHaveLength(3);

    const cliEvent = result.events.find((e) => e.sessionId === "conv-cli")!;
    expect(cliEvent).toMatchObject({
      source: "antigravity",
      sourceEventId: "antigravity:conv-cli:1:PLANNER_RESPONSE",
      projectName: "alpha-app",
      workspacePath: repoDir,
      model: "gemini-4-neon-xhigh",
      inputTokens: 20607 + 29099,
      cachedInputTokens: 29099,
      cacheWriteTokens: 0,
      outputTokens: 261,
      totalTokens: 20607 + 29099 + 261,
      occurredAt: "2026-12-06T01:00:10Z",
    });
    expect(cliEvent.rawJson).toEqual({
      surface: "cli",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      source: "MODEL",
      step_index: 1,
      model: "gemini-4-neon-xhigh",
      input_tokens: 20607,
      cache_read_tokens: 29099,
      output_tokens: 261,
      created_at: "2026-12-06T01:00:10Z",
    });
    expect(JSON.stringify(cliEvent.rawJson)).not.toContain("secret");
    expect(JSON.stringify(cliEvent.rawJson)).not.toContain("thinking");
    expect(JSON.stringify(cliEvent.rawJson)).not.toContain("tool_calls");

    const appEvent = result.events.find((e) => e.sessionId === "conv-app")!;
    expect(appEvent.projectName).toBe("beta-app");
    expect((appEvent.rawJson as Record<string, unknown>).surface).toBe("app");

    const ideEvent = result.events.find((e) => e.sessionId === "conv-ide")!;
    expect(ideEvent.projectName).toBeNull();
    expect(ideEvent.workspacePath).toBeNull();
    expect(ideEvent.inputTokens).toBe(1600);
    expect(ideEvent.cacheWriteTokens).toBe(100);
    expect((ideEvent.rawJson as Record<string, unknown>).surface).toBe("ide");
  });

  it("inherits lastModel for CHECKPOINT rows across incremental UTF-8 cursor boundaries and preserves null when none precedes", () => {
    const homeDir = makeTempHome();
    const cursor = emptyCursor();

    const ckptNoModelFile = writeTranscript(homeDir, "antigravity-cli", "conv-ckpt-null", [
      { step_index: 0, type: "CHECKPOINT", status: "DONE", source: "SYSTEM", model: null, input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100, created_at: "2026-12-06T01:00:00Z" },
    ]);
    expect(ckptNoModelFile).toBeTruthy();

    const file = writeTranscript(homeDir, "antigravity-cli", "conv-ckpt", [
      { step_index: 1, type: "USER_INPUT", content: "中文前缀消息🚀", created_at: "2026-12-06T01:00:00Z" },
      { step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", input_tokens: 100, cache_read_tokens: 50, output_tokens: 20, created_at: "2026-12-06T01:00:05Z" },
    ]);

    const first = parseAntigravityUsage({ homeDir, projectRoots: [], cursor });
    expect(first.events.map((e) => [e.sourceEventId, e.model])).toEqual([
      ["antigravity:conv-ckpt:2:PLANNER_RESPONSE", "gemini-4-neon-xhigh"],
      ["antigravity:conv-ckpt-null:0:CHECKPOINT", null],
    ]);

    // Same size with mtime touch is skipped.
    const bumped = new Date(Date.now() + 60_000);
    utimesSync(file, bumped, bumped);
    const touched = parseAntigravityUsage({ homeDir, projectRoots: [], cursor });
    expect(touched.events).toHaveLength(0);

    // Append CHECKPOINT (model: null) and another response; inherits lastModel from prefix!
    appendFileSync(
      file,
      `${JSON.stringify({ step_index: 3, type: "CHECKPOINT", status: "DONE", source: "SYSTEM", model: null, input_tokens: 400000, cache_read_tokens: 50000, output_tokens: 6000, created_at: "2026-12-06T01:05:00Z" })}\n`,
      "utf8"
    );

    const second = parseAntigravityUsage({ homeDir, projectRoots: [], cursor });
    expect(second.events).toHaveLength(1);
    expect(second.events[0]).toMatchObject({
      sourceEventId: "antigravity:conv-ckpt:3:CHECKPOINT",
      model: "gemini-4-neon-xhigh",
      inputTokens: 450000,
      cachedInputTokens: 50000,
      outputTokens: 6000,
      totalTokens: 456000,
    });
    expect((second.events[0].rawJson as Record<string, unknown>).inheritedModel).toBe(true);
  });

  it("handles shrink replay, unterminated trailing lines, cross-surface dedup, and multi-URI workspace preference", () => {
    const homeDir = makeTempHome();
    const projectRoot = join(homeDir, "project");
    const repoDir = join(projectRoot, "target repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    writeSummaryDb(homeDir, "antigravity-cli", [
      { conversationId: "conv-dup", workspaceUris: ["file:///tmp/other", pathToFileURL(repoDir).href] },
    ]);

    const cursor = emptyCursor();
    const cliFile = join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-dup", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-dup", ".system_generated", "logs"), { recursive: true });
    const row1 = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 10, cache_read_tokens: 5, output_tokens: 2, created_at: "2026-12-06T01:00:00Z" });
    writeFileSync(cliFile, `${row1}\n{"step_index":2`, "utf8");
    // Mirror the same conversationId on app surface; pass1 must deduplicate by sourceEventId.
    const appFile = writeTranscript(homeDir, "antigravity", "conv-dup", [JSON.parse(row1)]);

    const pass1 = parseAntigravityUsage({ homeDir, projectRoots: [projectRoot], cursor });
    expect(pass1.events).toHaveLength(1);
    expect(pass1.events[0].workspacePath).toBe(repoDir);
    expect(pass1.events[0].projectName).toBe("target repo");
    expect(pass1.warnings).toHaveLength(1); // malformed trailing partial JSON line warns once

    appendFileSync(cliFile, `,"type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":20,"cache_read_tokens":0,"output_tokens":3,"created_at":"2026-12-06T01:01:00Z"}\n`, "utf8");

    const pass2 = parseAntigravityUsage({ homeDir, projectRoots: [projectRoot], cursor });
    expect(pass2.events.map((e) => e.sourceEventId)).toEqual(["antigravity:conv-dup:2:PLANNER_RESPONSE"]);

    // Shrink file -> replays from byte 0.
    writeFileSync(cliFile, `${row1}\n`, "utf8");
    rmSync(appFile);
    const pass3 = parseAntigravityUsage({ homeDir, projectRoots: [projectRoot], cursor });
    expect(pass3.events.map((e) => e.sourceEventId)).toEqual(["antigravity:conv-dup:1:PLANNER_RESPONSE"]);
  });

  it("degrades cleanly when summary DB is corrupt and reports diagnostics via diagnoseAntigravity", () => {
    const homeDir = makeTempHome();
    const cliRoot = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliRoot, { recursive: true });
    writeFileSync(join(cliRoot, "conversation_summaries.db"), "not-a-sqlite-file", "utf8");
    writeTranscript(homeDir, "antigravity-cli", "conv-1", [
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-carbon-high", input_tokens: 50, cache_read_tokens: 10, output_tokens: 5, created_at: "2026-12-06T01:00:00Z" },
    ]);

    const parsed = parseAntigravityUsage({ homeDir, projectRoots: [] });
    expect(parsed.warnings.length).toBe(1);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].workspacePath).toBeNull();

    const diag = diagnoseAntigravity(homeDir, []);
    expect(diag.some((line) => line.includes("antigravity-cli (cli, summaryDb=yes, transcripts=1)"))).toBe(true);
    expect(diag.some((line) => line.includes("usage rows: 1"))).toBe(true);
  });
});
