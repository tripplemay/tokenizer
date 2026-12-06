import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { diagnoseGrokBuild, parseGrokBuildUsage, resolveGrokHome } from "@/parsers/grok-build";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-grok-build-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseGrokBuildUsage", () => {
  it("parses verbatim ACP turn_completed events without double-adding cached tokens and converts costUsdTicks", () => {
    const root = makeTempDir();
    const projectDir = join(root, "project", "demo-app");
    mkdirSync(join(projectDir, ".git"), { recursive: true });

    const encodedCwd = encodeURIComponent(projectDir);
    const sessionDir = join(root, ".grok", "sessions", encodedCwd, "sess-123");
    mkdirSync(sessionDir, { recursive: true });

    writeFileSync(
      join(sessionDir, "summary.json"),
      JSON.stringify({
        id: "sess-123",
        current_model_id: "grok-4.7-build",
        head_branch: "feat/grok",
        info: { id: "sess-123", cwd: projectDir },
      })
    );

    const row = {
      timestamp: 1794346719,
      method: "_x.ai/session/update",
      params: {
        sessionId: "sess-123",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "prompt-1",
          stop_reason: "end_turn",
          usage: {
            inputTokens: 1607877,
            outputTokens: 32216,
            totalTokens: 1640093,
            cachedReadTokens: 1497856,
            cacheCreationTokens: 0,
            reasoningTokens: 29502,
            modelCalls: 20,
            apiDurationMs: 533245,
            costUsdTicks: 3951704400,
            modelUsage: {
              "grok-4.7-build": {
                inputTokens: 1607877,
                outputTokens: 32216,
                totalTokens: 1640093,
                cachedReadTokens: 1497856,
                cacheCreationTokens: 0,
                reasoningTokens: 29502,
                modelCalls: 20,
                apiDurationMs: 533245,
                costUsdTicks: 3951704400,
              },
            },
            numTurns: 20,
          },
          elapsed_ms: 605293,
        },
        _meta: {
          eventId: "evt-1",
          agentTimestampMs: 1794346719251,
        },
      },
    };
    writeFileSync(join(sessionDir, "updates.jsonl"), `${JSON.stringify(row)}\n`);

    const result = parseGrokBuildUsage({
      homeDir: root,
      projectRoots: [join(root, "project")],
    });

    expect(result.warnings).toEqual([]);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      source: "grok-build",
      sourceEventId: "grok-build:sess-123:evt-1:grok-4.7-build",
      projectName: "demo-app",
      sessionId: "sess-123",
      workspacePath: projectDir,
      gitBranch: "feat/grok",
      model: "grok-4.7-build",
      inputTokens: 1607877,
      outputTokens: 32216,
      cachedInputTokens: 1497856,
      cacheWriteTokens: 0,
      reasoningOutputTokens: 29502,
      totalTokens: 1640093,
      costUsd: 0.39517044,
      occurredAt: new Date(1794346719251).toISOString(),
    });
    expect(result.events[0].rawJson).toEqual({
      promptId: "prompt-1",
      stopReason: "end_turn",
      modelCalls: 20,
      apiDurationMs: 533245,
      elapsedMs: 605293,
      numTurns: 20,
      costUsdTicks: 3951704400,
    });
  });

  it("splits multi-model modelUsage, handles flat turn_completed + fallback summary model, discovers subagents, and ignores logs/unified.jsonl", () => {
    const root = makeTempDir();
    const projectDir = join(root, "project", "multi");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    const encodedCwd = encodeURIComponent(projectDir);

    const sessionDir = join(root, ".grok", "sessions", encodedCwd, "sess-multi");
    const subagentDir = join(sessionDir, "subagents", "sub-1");
    const logsDir = join(root, ".grok", "logs");
    mkdirSync(subagentDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });

    // Ignore rolling debug logs even if filled with token usage events
    writeFileSync(
      join(logsDir, "unified.jsonl"),
      `${JSON.stringify({ msg: "shell.turn.inference_done", sessionUpdate: "turn_completed", usage: { inputTokens: 999, outputTokens: 1 } })}\n`
    );

    // No summary.json -> fallback workspace via decodeURIComponent(encodedCwd)
    const multiRow = {
      timestamp: 1794347000,
      method: "_x.ai/session/update",
      params: {
        sessionId: "sess-multi",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "p-multi",
          usage: {
            inputTokens: 300,
            outputTokens: 100,
            modelUsage: {
              "grok-4.7-build": { inputTokens: 200, cachedReadTokens: 50, cacheCreationTokens: 0, outputTokens: 60, costUsdTicks: 100000 },
              "grok-code-fast-1": { inputTokens: 100, cachedReadTokens: 0, cacheCreationTokens: 0, outputTokens: 40, costUsdTicks: 20000 },
            },
          },
        },
      },
    };
    const nonUsageRow = {
      timestamp: 1794347001,
      method: "_x.ai/session/update",
      params: { sessionId: "sess-multi", update: { sessionUpdate: "agent_message_chunk", content: "secret prompt text" } },
    };
    const zeroRow = {
      timestamp: 1794347002,
      sessionUpdate: "turn_completed",
      usage: { inputTokens: 0, outputTokens: 0 },
    };
    writeFileSync(
      join(sessionDir, "updates.jsonl"),
      [multiRow, nonUsageRow, zeroRow].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    writeFileSync(join(subagentDir, "summary.json"), JSON.stringify({ current_model_id: "grok-build-0.1" }));
    const flatRow = {
      timestamp: "2026-12-06T18:00:00.000Z",
      sessionUpdate: "turn_completed",
      sessionId: "sess-sub-1",
      usage: { inputTokens: 150, outputTokens: 25, cachedReadTokens: 100 },
    };
    writeFileSync(join(subagentDir, "updates.jsonl"), `${JSON.stringify(flatRow)}\n`);

    const result = parseGrokBuildUsage({
      homeDir: root,
      projectRoots: [join(root, "project")],
    });

    expect(result.warnings).toEqual([]);
    expect(result.events).toHaveLength(3);
    expect(result.events.map((e) => e.sourceEventId)).toEqual([
      "grok-build:sess-multi:p-multi:grok-4.7-build",
      "grok-build:sess-multi:p-multi:grok-code-fast-1",
      "grok-build:sess-sub-1:line-1:grok-build-0.1",
    ]);
    expect(result.events[0].workspacePath).toBe(projectDir);
    expect(result.events[2].model).toBe("grok-build-0.1");
    expect(result.events[2].workspacePath).toBe(projectDir);
  });

  it("supports UTF-8 byte cursor incremental append, mtime-only skip, shrink replay, and incomplete trailing lines", () => {
    const root = makeTempDir();
    const sessionDir = join(root, ".grok", "sessions", "unknown-dir", "sess-utf8");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "summary.json"),
      JSON.stringify({ cwd: "/nonexistent/中文项目", current_model_id: "grok-4.7" })
    );

    const file = join(sessionDir, "updates.jsonl");
    const row1 = {
      timestamp: 1794346000,
      params: {
        sessionId: "sess-utf8",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "中文-1",
          usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40 },
        },
      },
    };
    writeFileSync(file, `${JSON.stringify(row1)}\n`);

    const cursor = emptyCursor();
    const pass1 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass1.events).toHaveLength(1);

    // Touch mtime without size change -> skipped
    const future = new Date(Date.now() + 60_000);
    utimesSync(file, future, future);
    const pass2 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass2.events).toHaveLength(0);

    // Partial trailing line -> warns without dropping future recovery
    const prevContent = readFileSync(file, "utf8");
    const row2 = {
      timestamp: 1794346100,
      params: {
        sessionId: "sess-utf8",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "中文-2",
          usage: { inputTokens: 200, outputTokens: 30, cachedReadTokens: 50 },
        },
      },
    };
    const row2Json = JSON.stringify(row2);
    const splitAt = Math.floor(row2Json.length / 2);
    writeFileSync(file, prevContent + row2Json.slice(0, splitAt));
    const pass3 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass3.events).toHaveLength(0);
    expect(pass3.warnings).toHaveLength(1);

    // Finish writing row2 -> recovered cleanly
    writeFileSync(file, prevContent + row2Json + "\n");
    const pass4 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass4.events).toHaveLength(1);
    expect(pass4.events[0].sourceEventId).toBe("grok-build:sess-utf8:中文-2:grok-4.7");

    // Shrink replay
    writeFileSync(file, `${JSON.stringify(row1)}\n`);
    const pass5 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass5.events).toHaveLength(1);
    expect(pass5.events[0].sourceEventId).toBe("grok-build:sess-utf8:中文-1:grok-4.7");
  });

  it("supports GROK_HOME override and diagnoseGrokBuild never exposes raw tokens", () => {
    const root = makeTempDir();
    const customGrokHome = join(root, "custom-grok");
    const sessionDir = join(customGrokHome, "sessions", "%2Ftmp%2Fp", "s1");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "updates.jsonl"),
      `${JSON.stringify({ timestamp: 1794346000, sessionUpdate: "turn_completed", usage: { inputTokens: 10, outputTokens: 5 } })}\n`
    );
    const secretJwt = "eyJhbGciOiJSUzI1NiJ9.super_secret_token_never_print";
    writeFileSync(
      join(customGrokHome, "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::u1": { key: secretJwt, auth_mode: "oauth", email: "user@example.com" },
      })
    );

    const env = { GROK_HOME: customGrokHome };
    expect(resolveGrokHome(root, env)).toBe(customGrokHome);

    const res = parseGrokBuildUsage({ homeDir: root, projectRoots: [root] }, env);
    expect(res.events).toHaveLength(1);

    const diag = diagnoseGrokBuild(root, env).join("\n");
    expect(diag).toContain("sessions updates.jsonl files: 1");
    expect(diag).toContain("auth.json status: oauth configured");
    expect(diag).not.toContain(secretJwt);
    expect(diag).not.toContain("user@example.com");

    expect(diagnoseGrokBuild(join(root, "missing-home"))).toEqual([]);
  });
});
