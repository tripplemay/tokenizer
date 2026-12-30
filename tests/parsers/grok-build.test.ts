import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { pathCacheKey } from "@/shared/path";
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

  it("supports GROK_HOME override for both formats and diagnoseGrokBuild never exposes raw tokens", () => {
    const root = makeTempDir();
    const customGrokHome = join(root, "custom-grok");
    const sessionDir = join(customGrokHome, "sessions", "%2Ftmp%2Fp", "s1");
    const hostSessionDir = join(customGrokHome, "agent-host", "sessions", "s-host");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(hostSessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "updates.jsonl"),
      `${JSON.stringify({ timestamp: 1794346000, sessionUpdate: "turn_completed", usage: { inputTokens: 10, outputTokens: 5 } })}\n`
    );
    writeFileSync(
      join(hostSessionDir, "usage.json"),
      JSON.stringify({
        sessionId: "s-host",
        updatedAt: "2026-12-30T13:10:00.000Z",
        turns: [
          {
            turnId: "t-host-1",
            endedAt: "2026-12-30T13:10:00.000Z",
            inputTokens: 20,
            outputTokens: 5,
            costUsdTicks: -100,
            primaryModelId: "grok-4.7",
          },
        ],
      })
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
    expect(res.warnings).toEqual([]);
    expect(res.events).toHaveLength(2);
    const hostEvent = res.events.find((e) => e.sessionId === "s-host");
    expect(hostEvent?.costUsd).toBeUndefined();
    expect(hostEvent?.rawJson).not.toHaveProperty("costUsdTicks");

    const diag = diagnoseGrokBuild(root, env).join("\n");
    expect(diag).toContain("sessions updates.jsonl files: 1");
    expect(diag).toContain("agent-host sessions usage.json files: 1");
    expect(diag).toContain("auth.json status: oauth configured");
    expect(diag).not.toContain(secretJwt);
    expect(diag).not.toContain("user@example.com");

    expect(diagnoseGrokBuild(join(root, "missing-home"))).toEqual([]);
  });

  it("diagnoses cursor::session oidc auth.json accurately without leaking tokens or user ids", () => {
    const root = makeTempDir();
    const grokDir = join(root, ".grok");
    mkdirSync(grokDir, { recursive: true });
    const secretJwt = "eyJhbGciOiJSUzI1NiJ9.cursor_oidc_secret_never_print";
    writeFileSync(
      join(grokDir, "auth.json"),
      JSON.stringify({
        "cursor::session": {
          auth_mode: "oidc",
          oidc_issuer: "https://cursor.com",
          key: secretJwt,
          refresh_token: "refresh-secret-never-print",
          user_id: "user_secret_id_never_print",
        },
      })
    );

    const diag = diagnoseGrokBuild(root).join("\n");
    expect(diag).toContain("auth.json status: cursor oidc session (quota tracked via cursor provider)");
    expect(diag).not.toContain("api_key only");
    expect(diag).not.toContain(secretJwt);
    expect(diag).not.toContain("refresh-secret-never-print");
    expect(diag).not.toContain("user_secret_id_never_print");
  });

  it("parses agent-host 2.x usage.json with shared turnNumber parent+subagent turns and migrated meta.json", () => {
    const root = makeTempDir();
    const nomosDir = join(root, "ext", "nomos");
    const pelecanusDir = join(root, "ext", "pelecanus");
    mkdirSync(join(nomosDir, ".git"), { recursive: true });
    mkdirSync(join(pelecanusDir, ".git"), { recursive: true });

    const hostSessions = join(root, ".grok", "agent-host", "sessions");
    const parentDir = join(hostSessions, "sess-host-native");
    const subOnlyDir = join(hostSessions, "sess-sub-no-usage");
    const migratedDir = join(hostSessions, "sess-migrated");
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(subOnlyDir, { recursive: true });
    mkdirSync(migratedDir, { recursive: true });

    writeFileSync(
      join(parentDir, "meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: "sess-host-native",
        origin: "host-native",
        title: "SECRET_SESSION_TITLE",
        workspacePaths: ["   ", nomosDir],
      })
    );
    writeFileSync(
      join(parentDir, "usage.json"),
      JSON.stringify({
        sessionId: "sess-host-native",
        updatedAt: "2026-12-30T13:42:44.387663+00:00",
        session: {
          primaryModelId: "grok-4.7-xhigh",
        },
        turns: [
          {
            turnNumber: 4,
            endedAt: "2026-12-30T13:15:55.737027+00:00",
            turnId: "usage:sub-1:6188:0:1798636555733",
            inputTokens: 1981983,
            outputTokens: 20883,
            cachedReadTokens: 1798144,
            cacheCreationTokens: 0,
            reasoningTokens: 4462,
            totalTokens: 2002866,
            modelCalls: 19,
            turnCount: 1,
            primaryModelId: "grok-4.7-xhigh",
            modelUsage: {
              "grok-4.7-xhigh": {
                inputTokens: 1981983,
                outputTokens: 20883,
                cachedReadTokens: 1798144,
                cacheCreationTokens: 0,
                reasoningTokens: 4462,
                totalTokens: 2002866,
                modelCalls: 19,
              },
            },
          },
          {
            turnNumber: 4,
            endedAt: "2026-12-30T13:16:05.402595+00:00",
            turnId: "1f8b5589-311e-49bc-bb4c-9ac433b16eb8",
            inputTokens: 208508,
            outputTokens: 413,
            cachedReadTokens: 202880,
            cacheCreationTokens: 0,
            reasoningTokens: 341,
            totalTokens: 208921,
            modelCalls: 1,
            turnCount: 1,
            primaryModelId: "grok-4.7",
            costIsPartial: false,
            usageIsIncomplete: true,
            modelUsage: {
              "grok-4.7": {
                inputTokens: 208508,
                outputTokens: 413,
                cachedReadTokens: 202880,
                cacheCreationTokens: 0,
                reasoningTokens: 341,
                totalTokens: 208921,
                modelCalls: 1,
                costUsdTicks: 500000,
              },
            },
          },
          {
            turnNumber: 5,
            endedAt: "not-a-valid-timestamp",
            turnId: "turn-fallback-model",
            inputTokens: 100,
            outputTokens: 20,
            cachedReadTokens: 40,
            totalTokens: 120,
            modelUsage: {},
          },
          {
            turnNumber: 6,
            endedAt: "2026-12-30T13:20:00.000Z",
            turnId: "turn-zero",
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
          },
        ],
      })
    );

    // Subagent session dir without usage.json is harmlessly ignored
    writeFileSync(join(subOnlyDir, "meta.json"), JSON.stringify({ sessionId: "sess-sub-no-usage" }));

    writeFileSync(
      join(migratedDir, "meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: "sess-migrated",
        origin: "migrated-from-renderer-cas",
        workspacePaths: [pelecanusDir],
      })
    );
    writeFileSync(
      join(migratedDir, "usage.json"),
      JSON.stringify({
        sessionId: "sess-migrated",
        updatedAt: "2026-12-07T07:54:43.859793+00:00",
        turns: [
          {
            turnNumber: 1,
            endedAt: "2026-12-07T07:54:43.859793+00:00",
            turnId: "64c917d8-7ad1-45e8-a456-7db55e37af11",
            inputTokens: 38228,
            outputTokens: 96,
            cachedReadTokens: 2560,
            cacheCreationTokens: 0,
            reasoningTokens: 86,
            totalTokens: 38324,
            modelCalls: 1,
            turnCount: 1,
            primaryModelId: "grok-4.7",
          },
        ],
      })
    );

    const res = parseGrokBuildUsage({
      homeDir: root,
      projectRoots: [join(root, "other-project-root")],
    });

    expect(res.warnings).toEqual([]);
    expect(res.events).toHaveLength(4);
    expect(res.events.map((e) => e.sourceEventId)).toEqual([
      "grok-build:sess-host-native:usage:sub-1:6188:0:1798636555733:grok-4.7-xhigh",
      "grok-build:sess-host-native:1f8b5589-311e-49bc-bb4c-9ac433b16eb8:grok-4.7",
      "grok-build:sess-host-native:turn-fallback-model:grok-4.7-xhigh",
      "grok-build:sess-migrated:64c917d8-7ad1-45e8-a456-7db55e37af11:grok-4.7",
    ]);

    expect(res.events[0]).toMatchObject({
      source: "grok-build",
      projectName: "nomos",
      workspacePath: nomosDir,
      gitBranch: null,
      model: "grok-4.7-xhigh",
      inputTokens: 1981983,
      outputTokens: 20883,
      cachedInputTokens: 1798144,
      cacheWriteTokens: 0,
      reasoningOutputTokens: 4462,
      totalTokens: 2002866,
      occurredAt: "2026-12-30T13:15:55.737Z",
    });
    expect(res.events[0].costUsd).toBeUndefined();
    expect(JSON.stringify(res.events[0].rawJson)).not.toContain("SECRET_SESSION_TITLE");

    expect(res.events[1]).toMatchObject({
      costUsd: 0.00005,
      rawJson: {
        sourceFormat: "agent-host-usage",
        turnNumber: 4,
        modelCalls: 1,
        numTurns: 1,
        costUsdTicks: 500000,
        costIsPartial: false,
        usageIsIncomplete: true,
      },
    });
    expect(res.events[2].occurredAt).toBe("2026-12-30T13:42:44.387Z");
    expect(res.events[3]).toMatchObject({
      projectName: "pelecanus",
      workspacePath: pelecanusDir,
      totalTokens: 38324,
      occurredAt: "2026-12-07T07:54:43.859Z",
    });

    const diag = diagnoseGrokBuild(root).join("\n");
    expect(diag).toContain("sessions updates.jsonl files: 0");
    expect(diag).toContain("agent-host sessions usage.json files: 2");
  });

  it("uses mtime+size snapshot cursor for agent-host usage.json, retries corrupt JSON, ignores symlinks, and coexists with updates.jsonl", () => {
    const root = makeTempDir();
    const legacyDir = join(root, ".grok", "sessions", "%2Ftmp%2Flegacy", "s-legacy");
    const hostSessions = join(root, ".grok", "agent-host", "sessions");
    const liveDir = join(hostSessions, "s-live");
    const badDir = join(hostSessions, "s-bad");
    const symlinkTargetDir = join(root, "outside-session");
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(liveDir, { recursive: true });
    mkdirSync(badDir, { recursive: true });
    mkdirSync(symlinkTargetDir, { recursive: true });

    writeFileSync(
      join(legacyDir, "updates.jsonl"),
      `${JSON.stringify({ timestamp: 1794346000, sessionUpdate: "turn_completed", sessionId: "s-legacy", usage: { inputTokens: 10, outputTokens: 5 } })}\n`
    );
    writeFileSync(
      join(symlinkTargetDir, "usage.json"),
      JSON.stringify({
        sessionId: "outside",
        turns: [{ turnId: "t-out", inputTokens: 999, outputTokens: 1, totalTokens: 1000 }],
      })
    );
    symlinkSync(symlinkTargetDir, join(hostSessions, "s-symlink"));

    const liveFile = join(liveDir, "usage.json");
    const turn1 = {
      turnNumber: 1,
      endedAt: "2026-12-30T13:10:00.000Z",
      turnId: "t-1",
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      primaryModelId: "grok-4.7",
    };
    const turn2 = {
      turnNumber: 2,
      endedAt: "2026-12-30T13:11:00.000Z",
      turnId: "t-2",
      inputTokens: 200,
      outputTokens: 20,
      totalTokens: 220,
      primaryModelId: "grok-4.7",
    };
    writeFileSync(liveFile, JSON.stringify({ sessionId: "s-live", turns: [turn1] }));

    // Corrupt JSON must warn and NOT advance cursor
    const badFile = join(badDir, "usage.json");
    writeFileSync(badFile, "{torn json");

    const cursor = emptyCursor();
    const pass1 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass1.events.map((e) => e.sourceEventId)).toEqual([
      "grok-build:s-legacy:line-1:unknown",
      "grok-build:s-live:t-1:grok-4.7",
    ]);
    expect(pass1.warnings).toHaveLength(1);
    expect(cursor.files[pathCacheKey(liveFile)]?.lineCount).toBeUndefined();
    expect(cursor.files[pathCacheKey(badFile)]).toBeUndefined();

    // Unchanged snapshot skipped; corrupt file still warns (not cached)
    const pass2 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass2.events).toHaveLength(0);
    expect(pass2.warnings).toHaveLength(1);

    // Same-size overwrite with new mtime triggers re-parse (unlike append-only cursor)
    const sameSizeTurn = { ...turn1, outputTokens: 15, totalTokens: 115 };
    const rewritten = JSON.stringify({ sessionId: "s-live", turns: [sameSizeTurn] });
    writeFileSync(liveFile, rewritten);
    const future = new Date(Date.now() + 5_000);
    utimesSync(liveFile, future, future);

    // Fix bad file to valid JSON with missing turns array first -> still rejected without caching
    writeFileSync(badFile, JSON.stringify({ sessionId: "s-bad" }));
    const pass3 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass3.events).toHaveLength(1);
    expect(pass3.events[0].outputTokens).toBe(15);
    expect(pass3.warnings).toHaveLength(1);
    expect(cursor.files[pathCacheKey(badFile)]).toBeUndefined();

    // Now grow live file with turn2 and repair bad file -> both emitted
    writeFileSync(liveFile, JSON.stringify({ sessionId: "s-live", turns: [sameSizeTurn, turn2] }));
    writeFileSync(
      badFile,
      JSON.stringify({
        sessionId: "s-bad",
        turns: [{ turnId: "t-bad-fixed", endedAt: "2026-12-30T13:12:00.000Z", inputTokens: 50, outputTokens: 5, primaryModelId: "grok-4.7" }],
      })
    );
    const pass4 = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(pass4.warnings).toEqual([]);
    expect(pass4.events.map((e) => e.sourceEventId)).toEqual([
      "grok-build:s-bad:t-bad-fixed:grok-4.7",
      "grok-build:s-live:t-1:grok-4.7",
      "grok-build:s-live:t-2:grok-4.7",
    ]);

    const diag = diagnoseGrokBuild(root).join("\n");
    expect(diag).toContain("sessions updates.jsonl files: 1");
    expect(diag).toContain("agent-host sessions usage.json files: 2");
    expect(diag).not.toContain("s-symlink");
  });
});
