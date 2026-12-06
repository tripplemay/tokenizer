import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordCursorHookPayload } from "@/cli/cursor-hook";
import { parseAiderUsage } from "@/parsers/aider";
import { diagnoseCursor, parseCursorUsage } from "@/parsers/cursor";
import { diagnoseGrokBuild, parseGrokBuildUsage } from "@/parsers/grok-build";

const tempDirs: string[] = [];
const savedEnv = { ...process.env };

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  for (const [key, val] of Object.entries(savedEnv)) {
    process.env[key] = val;
  }
  vi.unstubAllGlobals();
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6b-R3 parser and quota edge-case probes", () => {
  it("reproduces S6b-R3-01: Grok Build and Cursor parsers, diagnostics, hook logger, and singleton quota providers ignore process.env overrides", async () => {
    const fakeHome = makeTempDir("s6b-r3-env-home-");
    const customGrokHome = makeTempDir("s6b-r3-custom-grok-");
    const customCursorUsageDir = makeTempDir("s6b-r3-custom-cursor-usage-");
    const customCursorAuthDir = makeTempDir("s6b-r3-custom-cursor-auth-");
    const customXdgDir = makeTempDir("s6b-r3-custom-xdg-");

    // Seed custom GROK_HOME with both session updates.jsonl and OAuth auth.json
    const grokSessionDir = join(customGrokHome, "sessions", "%2Ftmp%2Fp", "sess-env-1");
    mkdirSync(grokSessionDir, { recursive: true });
    writeFileSync(
      join(grokSessionDir, "updates.jsonl"),
      JSON.stringify({
        timestamp: 1794346000,
        params: {
          sessionId: "sess-env-1",
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "p-1",
            usage: { inputTokens: 120, outputTokens: 30 },
          },
        },
      }) + "\n"
    );
    writeFileSync(
      join(customGrokHome, "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::u1": { key: "tok-grok-env", auth_mode: "oauth", email: "u@x.ai" },
      })
    );

    // Seed custom TOKENIZER_CURSOR_USAGE_PATH and CURSOR_AUTH_FILE / XDG_CONFIG_HOME
    const customUsagePath = join(customCursorUsageDir, "custom-cursor-usage.jsonl");
    writeFileSync(
      customUsagePath,
      JSON.stringify({
        ts: "2026-12-06T12:00:00.000Z",
        conversation_id: "conv-env-1",
        generation_id: "gen-env-1",
        input_tokens: 200,
        output_tokens: 40,
      }) + "\n"
    );
    const customAuthPath = join(customCursorAuthDir, "auth.json");
    writeFileSync(customAuthPath, JSON.stringify({ accessToken: "tok-cursor-env", email: "u@cursor.sh" }));
    mkdirSync(join(customXdgDir, "cursor"), { recursive: true });
    writeFileSync(
      join(customXdgDir, "cursor", "auth.json"),
      JSON.stringify({ accessToken: "tok-cursor-xdg", email: "u@cursor.sh" })
    );

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.GROK_HOME = customGrokHome;
    process.env.TOKENIZER_CURSOR_USAGE_PATH = customUsagePath;
    process.env.CURSOR_AUTH_FILE = customAuthPath;
    process.env.XDG_CONFIG_HOME = customXdgDir;

    // 1) Parsers & diagnostics called the way src/cli/collect.ts and src/cli/index.ts call them (without explicit env arg)
    expect(parseGrokBuildUsage({ homeDir: fakeHome, projectRoots: [] }).events).toHaveLength(0);
    expect(diagnoseGrokBuild(fakeHome)).toEqual([]);
    expect(parseCursorUsage({ homeDir: fakeHome, projectRoots: [] }).events).toHaveLength(0);
    expect(diagnoseCursor(fakeHome)).toEqual([]);

    // 2) Hook writer called the way src/cli/index.ts calls it (without options.env) writes to ~/.tokenizer instead of TOKENIZER_CURSOR_USAGE_PATH
    const hookRes = recordCursorHookPayload(
      JSON.stringify({ conversation_id: "c", generation_id: "g", input_tokens: 10, output_tokens: 5 }),
      { homeDir: fakeHome }
    );
    expect(hookRes.usagePath).toBe(join(fakeHome, ".tokenizer", "cursor-usage.jsonl"));
    expect(hookRes.usagePath).not.toBe(customUsagePath);

    // 3) Singleton quota providers import and run with deps.env === undefined, ignoring process.env
    vi.resetModules();
    const { grokBuildProvider } = await import("@/quota/grok-build");
    const { cursorProvider } = await import("@/quota/cursor");
    expect(await grokBuildProvider.isConfigured()).toBe(false);
    expect(await cursorProvider.isConfigured()).toBe(false);
  });

  it("reproduces S6b-R3-02: codexChatgptProvider treats empty access_token as configured and fails fetch, and accepts empty/overlong account_id", async () => {
    const fakeHome = makeTempDir("s6b-r3-codex-auth-");
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });

    // Case 1: empty string access_token passes isConfigured() (!= null) then fails fetch() with no_auth
    writeFileSync(
      join(fakeHome, ".codex", "auth.json"),
      JSON.stringify({ tokens: { access_token: "", account_id: "acct-1" } })
    );
    vi.resetModules();
    const modEmpty = await import("@/quota/codex-chatgpt");
    expect(await modEmpty.codexChatgptProvider.isConfigured()).toBe(true);
    const emptyFetch = await modEmpty.codexChatgptProvider.fetch();
    expect(emptyFetch.error?.code).toBe("no_auth");

    // Case 2: empty string account_id in response suppresses auth.tokens.accountId fallback, producing accountKey=""
    writeFileSync(
      join(fakeHome, ".codex", "auth.json"),
      JSON.stringify({ tokens: { access_token: "valid-tok", account_id: "acct-fallback" } })
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ account_id: "", plan_type: "pro" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      )
    );
    vi.resetModules();
    const modEmptyAcct = await import("@/quota/codex-chatgpt");
    const emptyAcctRes = await modEmptyAcct.codexChatgptProvider.fetch();
    expect(emptyAcctRes.accountKey).toBe("");
    expect(emptyAcctRes.snapshots[0].accountKey).toBe("");

    // Case 3: overlong account_id is passed verbatim without trim or 128-char cap
    const hugeAccountId = "a".repeat(300);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ account_id: hugeAccountId, plan_type: "pro" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      )
    );
    vi.resetModules();
    const modHuge = await import("@/quota/codex-chatgpt");
    const hugeRes = await modHuge.codexChatgptProvider.fetch();
    expect(hugeRes.accountKey).toBe(hugeAccountId);
    expect(hugeRes.accountKey!.length).toBe(300);
  });

  it("reproduces S6b-R3-03: parseAiderUsage passes file path instead of dirname(file) to findWorkspaceFromPath, misattributing root history files", () => {
    const projectRoot = makeTempDir("s6b-r3-aider-root-");
    writeFileSync(
      join(projectRoot, ".aider.chat.history.md"),
      "# aider chat started at 2026-05-17 10:00:00\n# Using model: gpt-5\nTokens: 100 sent, 20 received.\n"
    );

    const result = parseAiderUsage({ homeDir: projectRoot, projectRoots: [projectRoot] });
    expect(result.events).toHaveLength(1);
    // Defect: workspacePath is the markdown file itself and projectName becomes ".aider.chat.history.md"
    expect(result.events[0].workspacePath).toBe(join(projectRoot, ".aider.chat.history.md"));
    expect(result.events[0].projectName).toBe(".aider.chat.history.md");
  });
});
