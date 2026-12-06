import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import {
  installCursorHook,
  recordCursorHookPayload,
  uninstallCursorHook,
} from "@/cli/cursor-hook";
import { diagnoseCursor, parseCursorUsage } from "@/parsers/cursor";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-cursor-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("recordCursorHookPayload", () => {
  it("strips prompt/response text and arbitrary keys while preserving exact token metrics", () => {
    const root = makeTempDir();
    const usagePath = join(root, ".tokenizer", "cursor-usage.jsonl");

    const payload = {
      hook_event_name: "stop",
      conversation_id: "conv-1",
      generation_id: "gen-1",
      model: "grok-4.7-high-fast",
      workspace_roots: ["/Users/alice/project/app"],
      status: "completed",
      loop_count: 3,
      input_tokens: 1180993,
      output_tokens: 8146,
      cache_read_tokens: 1007022,
      cache_write_tokens: 173957,
      text: "SECRET ASSISTANT RESPONSE TEXT MUST BE STRIPPED",
      prompt: "SECRET USER PROMPT MUST BE STRIPPED",
      transcript_path: "/tmp/secret-transcript.jsonl",
      extra_secret: "do-not-save",
    };

    const res = recordCursorHookPayload(JSON.stringify(payload), {
      usagePath,
      now: new Date("2026-12-06T12:00:00.000Z"),
    });
    expect(res.recorded).toBe(true);

    const rawWritten = readFileSync(usagePath, "utf8");
    expect(rawWritten).not.toContain("SECRET");
    expect(rawWritten).not.toContain("transcript_path");
    expect(rawWritten).not.toContain("do-not-save");
    expect(JSON.parse(rawWritten.trim())).toEqual({
      ts: "2026-12-06T12:00:00.000Z",
      hook_event_name: "stop",
      conversation_id: "conv-1",
      generation_id: "gen-1",
      model: "grok-4.7-high-fast",
      workspace_roots: ["/Users/alice/project/app"],
      status: "completed",
      loop_count: 3,
      input_tokens: 1180993,
      output_tokens: 8146,
      cache_read_tokens: 1007022,
      cache_write_tokens: 173957,
    });
  });

  it("silently ignores empty, invalid JSON, and zero-token payloads without creating the file", () => {
    const root = makeTempDir();
    const usagePath = join(root, ".tokenizer", "cursor-usage.jsonl");

    expect(recordCursorHookPayload("", { usagePath }).recorded).toBe(false);
    expect(recordCursorHookPayload("{bad json", { usagePath }).recorded).toBe(false);
    expect(recordCursorHookPayload(JSON.stringify({ input_tokens: 0, output_tokens: 0 }), { usagePath }).recorded).toBe(false);
    expect(existsSync(usagePath)).toBe(false);
  });
});

describe("installCursorHook / uninstallCursorHook", () => {
  it("merges cleanly into ~/.cursor/hooks.json, stays idempotent, preserves user hooks, and uninstalls cleanly", () => {
    const root = makeTempDir();
    const cursorDir = join(root, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    const hooksPath = join(cursorDir, "hooks.json");

    writeFileSync(
      hooksPath,
      JSON.stringify({
        version: 1,
        customFlag: true,
        hooks: {
          beforeShellExecution: [{ command: "echo guard" }],
          stop: [{ command: "osascript -e 'beep'" }],
        },
      })
    );

    const first = installCursorHook({ homeDir: root, command: "tokenizer cursor-hook" });
    expect(first.changed).toBe(true);
    const second = installCursorHook({ homeDir: root, command: "tokenizer cursor-hook" });
    expect(second.changed).toBe(false);

    const installed = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(installed).toEqual({
      version: 1,
      customFlag: true,
      hooks: {
        beforeShellExecution: [{ command: "echo guard" }],
        stop: [{ command: "osascript -e 'beep'" }, { command: "tokenizer cursor-hook" }],
      },
    });

    const removed = uninstallCursorHook({ homeDir: root });
    expect(removed.removed).toBe(1);
    const afterRemove = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(afterRemove.hooks.stop).toEqual([{ command: "osascript -e 'beep'" }]);
    expect(afterRemove.hooks.beforeShellExecution).toEqual([{ command: "echo guard" }]);
  });

  it("refuses to overwrite corrupted hooks.json", () => {
    const root = makeTempDir();
    mkdirSync(join(root, ".cursor"), { recursive: true });
    writeFileSync(join(root, ".cursor", "hooks.json"), "{broken");

    expect(() => installCursorHook({ homeDir: root })).toThrow(/Invalid JSON/);
    expect(readFileSync(join(root, ".cursor", "hooks.json"), "utf8")).toBe("{broken");
  });
});

describe("parseCursorUsage", () => {
  it("parses incremental UTF-8 JSONL, deduplicates conversation+generation, and matches workspace under projectRoots", () => {
    const root = makeTempDir();
    const projectDir = join(root, "project", "cursor-repo");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    const usagePath = join(root, ".tokenizer", "cursor-usage.jsonl");
    mkdirSync(join(root, ".tokenizer"), { recursive: true });

    const r1 = {
      ts: "2026-12-06T15:00:00.000Z",
      hook_event_name: "stop",
      conversation_id: "conv-中文",
      generation_id: "gen-1",
      model: "cursor-grok-4.6-high-fast",
      workspace_roots: ["/other/unmatched", join(projectDir, "subdir")],
      status: "completed",
      loop_count: 2,
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 700,
      cache_write_tokens: 100,
    };
    const r1Dup = { ...r1, output_tokens: 999 };
    writeFileSync(usagePath, [r1, r1Dup].map((r) => JSON.stringify(r)).join("\n") + "\n");

    const cursor = emptyCursor();
    const pass1 = parseCursorUsage({ homeDir: root, projectRoots: [join(root, "project")], cursor });
    expect(pass1.warnings).toEqual([]);
    expect(pass1.events).toHaveLength(1);
    expect(pass1.events[0]).toMatchObject({
      source: "cursor",
      sourceEventId: "cursor:conv-中文:gen-1",
      projectName: "cursor-repo",
      sessionId: "conv-中文",
      workspacePath: projectDir,
      model: "cursor-grok-4.6-high-fast",
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 700,
      cacheWriteTokens: 100,
      totalTokens: 1200,
      rawJson: { hookEvent: "stop", status: "completed", loopCount: 2 },
    });

    // mtime-only touch skipped
    const future = new Date(Date.now() + 60_000);
    utimesSync(usagePath, future, future);
    const pass2 = parseCursorUsage({ homeDir: root, projectRoots: [join(root, "project")], cursor });
    expect(pass2.events).toHaveLength(0);

    // Append new event
    const r2 = {
      ts: "2026-12-06T15:05:00.000Z",
      hook_event_name: "stop",
      conversation_id: "conv-中文",
      generation_id: "gen-2",
      model: "grok-4.7-high",
      workspace_roots: [projectDir],
      input_tokens: 500,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    };
    writeFileSync(usagePath, readFileSync(usagePath, "utf8") + JSON.stringify(r2) + "\n");
    const pass3 = parseCursorUsage({ homeDir: root, projectRoots: [join(root, "project")], cursor });
    expect(pass3.events).toHaveLength(1);
    expect(pass3.events[0].sourceEventId).toBe("cursor:conv-中文:gen-2");

    // Shrink replay
    writeFileSync(usagePath, `${JSON.stringify(r2)}\n`);
    const pass4 = parseCursorUsage({ homeDir: root, projectRoots: [join(root, "project")], cursor });
    expect(pass4.events).toHaveLength(1);
    expect(pass4.events[0].sourceEventId).toBe("cursor:conv-中文:gen-2");
  });

  it("reports diagnoseCursor status cleanly and never leaks auth file contents", () => {
    const root = makeTempDir();
    expect(diagnoseCursor(root)).toEqual([]);

    mkdirSync(join(root, ".cursor"), { recursive: true });
    writeFileSync(
      join(root, ".cursor", "auth.json"),
      JSON.stringify({ accessToken: "secret_cursor_jwt_token" })
    );

    const beforeHook = diagnoseCursor(root).join("\n");
    expect(beforeHook).toContain("Run: tokenizer install-cursor-hook");
    expect(beforeHook).toContain("quota file auth: detected");
    expect(beforeHook).not.toContain("secret_cursor_jwt_token");

    installCursorHook({ homeDir: root, command: "tokenizer cursor-hook" });
    const afterHook = diagnoseCursor(root).join("\n");
    expect(afterHook).toContain("stop hook: installed");
  });
});
