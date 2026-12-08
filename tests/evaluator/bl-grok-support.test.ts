import Database from "better-sqlite3";
import * as React from "react";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator, NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import {
  defaultCursorHookCommand,
  installCursorHook,
  recordCursorHookPayload,
  uninstallCursorHook,
} from "@/cli/cursor-hook";
import { parseCursorUsage } from "@/parsers/cursor";
import { parseGrokBuildUsage } from "@/parsers/grok-build";
import { createCursorProvider, mapCursorUsageToSnapshots, readCursorAuth } from "@/quota/cursor";
import { createGrokBuildProvider, mapGrokBillingToSnapshots, readGrokAuthFile } from "@/quota/grok-build";
import { runConfiguredProviders } from "@/quota/registry";
import type { QuotaProvider } from "@/quota/types";
import { toOpenRouterId, vendorFamily } from "@/server/pricing/mapping";
import type { QuotaLatestProvider } from "@/server/quota";
import { AGENT_FEATURE_VERSION, MIN_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import agentReleasesManifest from "@/shared/agent-releases.json";
import { LATEST_AGENT_RELEASE, compareAgentReleaseVersion } from "@/shared/agent-release-version";
import { estimateCost, MODEL_PRICES, normalizeModelKey } from "@/shared/model-pricing";
import type { UsageSource } from "@/shared/usage";

const mocks = vi.hoisted(() => ({
  homeDir: "",
  getQuotaLatest: vi.fn(),
  getUserTimezone: vi.fn(),
  getLocale: vi.fn(),
  getTranslations: vi.fn(),
  chartColors: [] as string[],
}));

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return {
    ...actual,
    homedir: () => mocks.homeDir || actual.homedir(),
  };
});

vi.mock("@/server/quota", () => ({ getQuotaLatest: mocks.getQuotaLatest }));
vi.mock("@/server/timezone", () => ({ getUserTimezone: mocks.getUserTimezone }));
vi.mock("next-intl/server", () => ({
  getLocale: mocks.getLocale,
  getTranslations: mocks.getTranslations,
}));

vi.mock("@/components/charts/BarChart", () => ({
  default: (props: { chartOptions?: { colors?: string[] } }) => {
    mocks.chartColors = props.chartOptions?.colors ?? [];
    return React.createElement("div", { "data-testid": "bar-chart", "data-colors": mocks.chartColors.join(",") });
  },
}));

vi.mock("@/components/charts/LineChart", () => ({
  default: (props: { chartOptions?: { colors?: string[] } }) => {
    mocks.chartColors = props.chartOptions?.colors ?? [];
    return React.createElement("div", { "data-testid": "line-chart", "data-colors": mocks.chartColors.join(",") });
  },
}));

vi.mock("next/dynamic", () => ({
  default: () => (props: { options?: { colors?: string[] } }) =>
    React.createElement("div", { "data-spark-colors": (props.options?.colors ?? []).join(",") }),
}));

(globalThis as Record<string, unknown>).React = React;
const { SubscriptionCard } = await import("../../app/_components/subscription-card");
const { SourcePill } = await import("../../app/_components/source-pill");
const { SourceCardGrid } = await import("../../app/_components/source-card-grid");
const { DailySourceChart } = await import("../../app/daily-source-chart");

const tempDirs: string[] = [];

function makeTempDir(prefix = "bl-grok-eval-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractPlaceholders(value: string): string[] {
  return [...(value.match(/\{[^}]+\}/g) ?? [])].sort();
}

function collectLeafEntries(node: Record<string, unknown>, prefix = ""): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const key of Object.keys(node).sort()) {
    const val = node[key];
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof val === "string") {
      entries.push([path, val]);
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      entries.push(...collectLeafEntries(val as Record<string, unknown>, path));
    }
  }
  return entries;
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  mocks.homeDir = "";
  mocks.chartColors = [];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("BL-GROK-SUPPORT Independent Evaluator Edge-Case Probes", () => {
  describe("Invariants & F007 release ledger", () => {
    it("keeps AGENT_FEATURE_VERSION and MIN_AGENT_FEATURE_VERSION pinned at 9 and preserves v1.6.0+ symmetric ledger", () => {
      expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
      expect(MIN_AGENT_FEATURE_VERSION).toBe(9);

      const v160 = agentReleasesManifest.releases.find((r) => r.version === "1.6.0");
      expect(v160).toMatchObject({
        version: "1.6.0",
        released_on: "2026-12-07",
        agent_feature_version: 9,
      });
      expect(v160?.highlights.en.length).toBeGreaterThanOrEqual(3);
      expect(v160?.highlights["zh-CN"].length).toBe(v160?.highlights.en.length);

      const latest = agentReleasesManifest.releases.at(-1);
      expect(latest?.version).toBe(LATEST_AGENT_RELEASE.version);
      expect(compareAgentReleaseVersion(latest?.version ?? "", "1.6.0")).toBeGreaterThanOrEqual(0);
      expect(latest?.agent_feature_version).toBeGreaterThanOrEqual(9);
      expect(latest?.highlights.en.length).toBeGreaterThanOrEqual(3);
      expect(latest?.highlights["zh-CN"].length).toBe(latest?.highlights.en.length);
    });

    it("never silently mutates ~/.cursor/hooks.json in public/install.sh and never invokes OS Keychain in quota providers", () => {
      const installSh = readFileSync("public/install.sh", "utf8");
      expect(installSh).not.toContain("hooks.json");
      expect(installSh).not.toContain("install-cursor-hook");

      const cursorQuotaSrc = readFileSync("src/quota/cursor.ts", "utf8");
      const grokQuotaSrc = readFileSync("src/quota/grok-build.ts", "utf8");
      expect(cursorQuotaSrc).not.toMatch(/child_process|execFile|execSync|spawn|find-generic-password/);
      expect(grokQuotaSrc).not.toMatch(/child_process|execFile|execSync|spawn|find-generic-password/);
    });
  });

  describe("F001: Grok Build parser edge cases", () => {
    it("avoids double-counting cached/cacheCreation/reasoning tokens, computes costUsdTicks/1e10, and omits invalid ticks", () => {
      const home = makeTempDir();
      const projectDir = join(home, "project", "grok-edge");
      mkdirSync(join(projectDir, ".git"), { recursive: true });
      const sessDir = join(home, ".grok", "sessions", encodeURIComponent(projectDir), "s-edge");
      mkdirSync(sessDir, { recursive: true });

      const rows = [
        {
          timestamp: 1794346719,
          params: {
            sessionId: "s-edge",
            update: {
              sessionUpdate: "turn_completed",
              prompt_id: "p1",
              stop_reason: "end_turn",
              text: "SECRET_PROMPT_TEXT",
              prompt: "SECRET_USER_INPUT",
              usage: {
                inputTokens: 1000,
                cachedReadTokens: 700,
                cacheCreationTokens: 200,
                outputTokens: 300,
                reasoningTokens: 250,
                costUsdTicks: 123456789,
                modelUsage: {
                  "grok-4.7-build": {
                    inputTokens: 1000,
                    cachedReadTokens: 700,
                    cacheCreationTokens: 200,
                    outputTokens: 300,
                    reasoningTokens: 250,
                    costUsdTicks: 123456789,
                  },
                },
              },
            },
          },
        },
        {
          // Edge: raw input smaller than cached + cacheCreation -> defensive Math.max floor, negative ticks omitted
          timestamp: 1794346800,
          sessionUpdate: "turn_completed",
          sessionId: "s-edge",
          usage: {
            inputTokens: 100,
            cachedReadTokens: 120,
            cacheCreationTokens: 30,
            outputTokens: 50,
            costUsdTicks: -10,
          },
        },
      ];
      writeFileSync(join(sessDir, "summary.json"), JSON.stringify({ current_model_id: "grok-4.5" }));
      writeFileSync(join(sessDir, "updates.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

      const res = parseGrokBuildUsage({ homeDir: home, projectRoots: [join(home, "project")] });
      expect(res.warnings).toEqual([]);
      expect(res.events).toHaveLength(2);

      expect(res.events[0]).toMatchObject({
        source: "grok-build",
        inputTokens: 1000,
        cachedInputTokens: 700,
        cacheWriteTokens: 200,
        outputTokens: 300,
        reasoningOutputTokens: 250,
        totalTokens: 1300,
        costUsd: 0.0123456789,
      });
      const raw0 = JSON.stringify(res.events[0].rawJson);
      expect(raw0).not.toContain("SECRET_PROMPT_TEXT");
      expect(raw0).not.toContain("SECRET_USER_INPUT");

      expect(res.events[1]).toMatchObject({
        model: "grok-4.5",
        inputTokens: 150,
        cachedInputTokens: 120,
        cacheWriteTokens: 30,
        outputTokens: 50,
        totalTokens: 200,
      });
      expect(res.events[1].costUsd).toBeUndefined();
    });

    it("discovers nested subagents inheriting parent summary.json, excludes logs/unified.jsonl, and recovers multi-byte UTF-8 incomplete trailing lines", () => {
      const home = makeTempDir();
      const projectDir = join(home, "project", "中文目录");
      mkdirSync(join(projectDir, ".git"), { recursive: true });
      const parentDir = join(home, ".grok", "sessions", "opaque-slug", "sess-parent");
      const subDir = join(parentDir, "subagents", "sub-a", "nested");
      const logsDir = join(home, ".grok", "logs");
      mkdirSync(subDir, { recursive: true });
      mkdirSync(logsDir, { recursive: true });

      writeFileSync(
        join(logsDir, "unified.jsonl"),
        `${JSON.stringify({ sessionUpdate: "turn_completed", usage: { inputTokens: 888, outputTokens: 222 } })}\n`
      );
      writeFileSync(
        join(parentDir, "summary.json"),
        JSON.stringify({ info: { cwd: projectDir, id: "sess-parent" }, current_model_id: "grok-build-0.1", head_branch: "main" })
      );

      const line1 = JSON.stringify({
        timestamp: 1794347000,
        params: {
          sessionId: "sess-sub",
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "中文-游标-1",
            usage: { inputTokens: 50, outputTokens: 10 },
          },
        },
      });
      const line2 = JSON.stringify({
        timestamp: 1794347010,
        params: {
          sessionId: "sess-sub",
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "中文-游标-2",
            usage: { inputTokens: 80, outputTokens: 20 },
          },
        },
      });
      const updatesFile = join(subDir, "updates.jsonl");
      const splitIndex = Math.floor(line2.length * 0.6);
      writeFileSync(updatesFile, `${line1}\n${line2.slice(0, splitIndex)}`);

      const cursor = emptyCursor();
      const pass1 = parseGrokBuildUsage({ homeDir: home, projectRoots: [join(home, "project")], cursor });
      expect(pass1.events).toHaveLength(1);
      expect(pass1.events[0]).toMatchObject({
        workspacePath: projectDir,
        projectName: "中文目录",
        gitBranch: "main",
        model: "grok-build-0.1",
      });
      expect(pass1.warnings).toHaveLength(1);

      // Complete the trailing UTF-8 JSON line -> cursor must recover line2 without duplicating line1
      writeFileSync(updatesFile, `${line1}\n${line2}\n`);
      const pass2 = parseGrokBuildUsage({ homeDir: home, projectRoots: [join(home, "project")], cursor });
      expect(pass2.warnings).toEqual([]);
      expect(pass2.events).toHaveLength(1);
      expect(pass2.events[0].sourceEventId).toBe("grok-build:sess-sub:中文-游标-2:grok-build-0.1");
    });
  });

  describe("F002: Cursor hook & parser edge cases", () => {
    it("strips text/prompt/message/transcript_path/unknown keys and supports TOKENIZER_CURSOR_USAGE_PATH", () => {
      const home = makeTempDir();
      const customPath = join(home, "custom", "cursor.jsonl");
      const res = recordCursorHookPayload(
        JSON.stringify({
          hookEventName: "afterAgentResponse",
          conversationId: "c-1",
          generationId: "g-1",
          model: "cursor-grok-4.7-high",
          workspace_roots: ["/tmp/proj"],
          inputTokens: 500,
          outputTokens: 40,
          cacheReadTokens: 300,
          cacheWriteTokens: 100,
          text: "ASSISTANT_SECRET",
          prompt: "USER_SECRET",
          message: "MESSAGE_SECRET",
          transcript_path: "/secret/transcript.jsonl",
          arbitrary_nested: { secret: true },
        }),
        { env: { TOKENIZER_CURSOR_USAGE_PATH: customPath }, now: new Date("2026-12-07T01:00:00.000Z") }
      );
      expect(res.recorded).toBe(true);
      expect(res.usagePath).toBe(customPath);
      const written = readFileSync(customPath, "utf8");
      expect(written).not.toMatch(/SECRET|transcript_path|arbitrary_nested/);
      expect(Object.keys(JSON.parse(written.trim())).sort()).toEqual([
        "cache_read_tokens",
        "cache_write_tokens",
        "conversation_id",
        "generation_id",
        "hook_event_name",
        "input_tokens",
        "model",
        "output_tokens",
        "ts",
        "workspace_roots",
      ]);
    });

    it("deduplicates conversation_id+generation_id across incremental parses and matches multi-workspace_roots", () => {
      const home = makeTempDir();
      const projectsRoot = join(home, "project");
      const repoA = join(projectsRoot, "repo-a");
      const repoB = join(projectsRoot, "repo-b");
      mkdirSync(join(repoA, ".git"), { recursive: true });
      mkdirSync(join(repoB, ".git"), { recursive: true });
      const usagePath = join(home, ".tokenizer", "cursor-usage.jsonl");
      mkdirSync(join(home, ".tokenizer"), { recursive: true });

      const first = {
        ts: "2026-12-07T01:00:00.000Z",
        conversation_id: "conv-1",
        generation_id: "gen-1",
        model: "grok-4.7",
        workspace_roots: ["/unmatched/path", join(repoB, "packages", "web")],
        input_tokens: 200,
        output_tokens: 50,
        cache_read_tokens: 100,
        cache_write_tokens: 20,
      };
      const dupSameGen = { ...first, output_tokens: 999 };
      writeFileSync(usagePath, [first, dupSameGen].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const cursor = emptyCursor();
      const pass1 = parseCursorUsage({ homeDir: home, projectRoots: [projectsRoot], cursor });
      expect(pass1.events).toHaveLength(1);
      expect(pass1.events[0].sourceEventId).toBe("cursor:conv-1:gen-1");
      expect(pass1.events[0].workspacePath).toBe(repoB);
      expect(pass1.events[0].projectName).toBe("repo-b");

      // Incremental append: deduplicates gen-2 within the appended batch and falls back to roots[0] when unmatched
      const gen2 = {
        ...first,
        generation_id: "gen-2",
        workspace_roots: ["/only-outside-path"],
      };
      const gen2Dup = { ...gen2, output_tokens: 777 };
      const genOnly = {
        ts: "2026-12-07T01:05:00.000Z",
        generation_id: "gen-only",
        input_tokens: 10,
        output_tokens: 5,
      };
      writeFileSync(
        usagePath,
        [first, dupSameGen, gen2, gen2Dup, genOnly].map((r) => JSON.stringify(r)).join("\n") + "\n"
      );
      const pass2 = parseCursorUsage({ homeDir: home, projectRoots: [projectsRoot], cursor });
      expect(pass2.events.map((e) => e.sourceEventId)).toEqual(["cursor:conv-1:gen-2", "cursor:gen:gen-only"]);
      expect(pass2.events[0].workspacePath).toBe("/only-outside-path");
    });

    it("safely merges/uninstalls ~/.cursor/hooks.json, deletes empty stop array, and rejects non-object or malformed JSON", () => {
      const home = makeTempDir();
      mkdirSync(join(home, ".cursor"), { recursive: true });
      const hooksPath = join(home, ".cursor", "hooks.json");

      writeFileSync(hooksPath, "[]");
      expect(() => installCursorHook({ homeDir: home })).toThrow(/must contain a JSON object/);
      expect(readFileSync(hooksPath, "utf8")).toBe("[]");

      writeFileSync(
        hooksPath,
        JSON.stringify({
          version: 1,
          hooks: { beforeSubmitPrompt: [{ command: "echo ok" }] },
        })
      );
      const installed = installCursorHook({ homeDir: home, command: "tokenizer cursor-hook" });
      expect(installed.changed).toBe(true);
      const uninstalled = uninstallCursorHook({ homeDir: home });
      expect(uninstalled.removed).toBe(1);
      const after = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks: Record<string, unknown> };
      expect(after.hooks.beforeSubmitPrompt).toEqual([{ command: "echo ok" }]);
      expect("stop" in after.hooks).toBe(false);

      // Verify local ~/.local/bin/tokenizer detection when present
      const binDir = join(home, ".local", "bin");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "tokenizer"), "#!/bin/sh\n");
      expect(defaultCursorHookCommand(home)).toBe(`${join(binDir, "tokenizer")} cursor-hook`);
    });
  });

  describe("F003: Legacy config backfill, UsageSource & dashboard visuals", () => {
    it("backfills missing grokBuild/cursor flags while preserving explicit false overrides", async () => {
      const home = makeTempDir();
      mocks.homeDir = home;
      mkdirSync(join(home, ".tokenizer"), { recursive: true });
      writeFileSync(
        join(home, ".tokenizer", "config.json"),
        JSON.stringify({
          serverUrl: "https://token.vpanel.cc",
          projectRoots: [join(home, "project")],
          sources: { claude: true, codex: true, opencode: true, aider: true, kimicode: true, antigravity: false, cursor: false },
        })
      );

      vi.resetModules();
      const { readConfig } = await import("@/cli/config");
      const cfg = readConfig();
      expect(cfg.sources.grokBuild).toBe(true);
      expect(cfg.sources.cursor).toBe(false);
      expect(cfg.sources.antigravity).toBe(false);
    });

    it("wires grok-build (#F97316/orange) and cursor (#6366F1/indigo) in UsageSource, SourcePill, SourceCardGrid, and DailySourceChart", () => {
      const sources: UsageSource[] = ["grok-build", "cursor"];
      expect(sources).toEqual(["grok-build", "cursor"]);

      const grokPill = renderToStaticMarkup(React.createElement(SourcePill, { source: "grok-build" }));
      const cursorPill = renderToStaticMarkup(React.createElement(SourcePill, { source: "cursor" }));
      expect(grokPill).toContain("bg-orange-100");
      expect(cursorPill).toContain("bg-indigo-100");

      const gridHtml = renderToStaticMarkup(
        React.createElement(SourceCardGrid, {
          rows: [
            { name: "grok-build", billableTokens: 1000, totalTokens: 1200, cost: 0.5, events: 2 },
            { name: "cursor", billableTokens: 2000, totalTokens: 2200, cost: 1.0, events: 4 },
          ],
          billableTotal: 3000,
          series: [
            { name: "grok-build", data: [100, 900] },
            { name: "cursor", data: [500, 1500] },
          ],
          labels: { compute: "Compute", cost: "Cost", events: "events" },
        })
      );
      expect(gridHtml).toContain("#F97316");
      expect(gridHtml).toContain("#6366F1");

      const enMessages = JSON.parse(readFileSync("messages/en.json", "utf8")) as AbstractIntlMessages;
      const chartHtml = renderToStaticMarkup(
        React.createElement(NextIntlClientProvider, {
          locale: "en",
          timeZone: "UTC",
          messages: enMessages,
          children: React.createElement(DailySourceChart, {
            dates: ["2026-12-06", "2026-12-07"],
            series: [
              { name: "grok-build", data: [100, 200] },
              { name: "cursor", data: [300, 400] },
            ],
          }),
        })
      );
      expect(chartHtml).toContain("#6366F1,#F97316");
    });
  });

  describe("F004: xAI pricing, normalization, protections & OpenRouter mapping", () => {
    it("strips x-ai/xai/cursor- only for grok*, strips brackets/effort/-build variants, and protects distinct IDs", () => {
      expect(normalizeModelKey("x-ai/grok-4.7-build[context=1m]")).toBe("grok-4.7");
      expect(normalizeModelKey("xai/grok-4.6-xhigh-fast")).toBe("grok-4.6");
      expect(normalizeModelKey("cursor-grok-4.5-max")).toBe("grok-4.5");
      expect(normalizeModelKey("grok-4-build")).toBe("grok-4");

      // Prefix must NOT strip non-grok models
      expect(normalizeModelKey("x-ai/other-model")).toBe("x-ai/other-model");
      expect(normalizeModelKey("cursor-claude-sonnet-4-6")).toBe("cursor-claude-sonnet-4-6");

      // Protected base IDs
      expect(normalizeModelKey("grok-4-fast")).toBe("grok-4-fast");
      expect(
        estimateCost("grok-4-fast", { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 500 })
      ).toBeNull();
      expect(normalizeModelKey("grok-build-0.1")).toBe("grok-build-0.1");
      expect(normalizeModelKey("grok-code-fast-1")).toBe("grok-code-fast-1");
      expect(normalizeModelKey("kimi-code/k3")).toBe("kimi-code/k3");
      expect(normalizeModelKey("kimi-code/kimi-for-coding-highspeed")).toBe("kimi-code/kimi-for-coding-highspeed");

      // All 6 xAI seeds present and priced
      for (const id of ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4", "grok-build-0.1", "grok-code-fast-1"]) {
        expect(MODEL_PRICES[id]).toBeDefined();
        expect(vendorFamily(id)).toBe("xai");
        expect(toOpenRouterId(id)).toBe(`x-ai/${id}`);
      }
    });
  });

  describe("F005: Quota providers, registry isolation & SubscriptionCard multi-provider UI", () => {
    it("handles OAuth vs api_key-only in Grok Build, readonly state.vscdb fallback in Cursor, token redaction, and odd billing window omission", async () => {
      const home = makeTempDir();
      mkdirSync(join(home, ".grok"), { recursive: true });
      const apiOnlyKey = "xai-api-secret-key-should-be-ignored";
      writeFileSync(
        join(home, ".grok", "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::fallback-id": { key: apiOnlyKey, auth_mode: "api_key" },
          "https://auth.x.ai::no-mode-but-xai": { key: "xai-another-api-key" },
        })
      );
      expect(readGrokAuthFile(home)).toBeNull();

      // Corrupt state.vscdb -> graceful null without throw
      const dbDir = join(home, "Library", "Application Support", "Cursor", "User", "globalStorage");
      mkdirSync(dbDir, { recursive: true });
      const dbPath = join(dbDir, "state.vscdb");
      writeFileSync(dbPath, "not-a-sqlite-db");
      expect(readCursorAuth({ homeDir: home, platform: "darwin" })).toBeNull();

      // Valid readonly state.vscdb with missing ItemTable -> null
      rmSync(dbPath, { force: true });
      const emptyDb = new Database(dbPath);
      emptyDb.exec("CREATE TABLE other (k TEXT)");
      emptyDb.close();
      expect(readCursorAuth({ homeDir: home, platform: "darwin" })).toBeNull();

      // Odd 23:59:59 window omitted in both providers
      const grokSnaps = mapGrokBillingToSnapshots(
        {
          config: {
            creditUsagePercent: 10,
            billingPeriodStart: "2026-12-01T00:00:00Z",
            billingPeriodEnd: "2026-12-07T23:59:59Z",
          },
        },
        "acct"
      );
      expect(grokSnaps[0].rawJson).not.toHaveProperty("limit_window_seconds");

      const cursorSnaps = mapCursorUsageToSnapshots(
        {
          billingCycleStart: "2026-12-01T00:00:00Z",
          billingCycleEnd: "2026-12-07T23:59:59Z",
          planUsage: { totalPercentUsed: 12 },
        },
        "acct"
      );
      expect(cursorSnaps[0].rawJson).toBeUndefined();

      // Bearer token redaction in thrown errors and accountKey/rawJson
      const secretBearer = "bearer-secret-token-never-expose";
      writeFileSync(
        join(home, ".grok", "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::u1": { key: secretBearer, auth_mode: "oauth", email: "user@x.ai" },
        })
      );
      const grokErrProvider = createGrokBuildProvider({
        homeDir: home,
        fetchImpl: (async () => {
          throw new Error(`network failure with ${secretBearer}`);
        }) as unknown as typeof fetch,
      });
      const grokErrRes = await grokErrProvider.fetch();
      expect(grokErrRes.error?.message).toContain("[REDACTED]");
      expect(JSON.stringify(grokErrRes)).not.toContain(secretBearer);

      mkdirSync(join(home, ".cursor"), { recursive: true });
      writeFileSync(
        join(home, ".cursor", "auth.json"),
        JSON.stringify({ accessToken: secretBearer, email: "user@cursor.sh" })
      );
      const cursorErrProvider = createCursorProvider({
        homeDir: home,
        fetchImpl: (async () => {
          throw new Error(`timeout ${secretBearer}`);
        }) as unknown as typeof fetch,
      });
      const cursorErrRes = await cursorErrProvider.fetch();
      expect(cursorErrRes.error?.message).toContain("[REDACTED]");
      expect(JSON.stringify(cursorErrRes)).not.toContain(secretBearer);
    });

    it("isolates failing providers in runConfiguredProviders so healthy providers still return snapshots", async () => {
      const failingProvider: QuotaProvider = {
        id: "cursor",
        isConfigured: async () => true,
        fetch: async () => {
          throw new Error("boom");
        },
      };
      const healthyProvider: QuotaProvider = {
        id: "grok-build",
        isConfigured: async () => true,
        fetch: async () => ({
          accountKey: "grok@x.ai",
          snapshots: [
            {
              provider: "grok-build",
              accountKey: "grok@x.ai",
              windowKey: "credits_pool",
              utilization: 0.3,
              unit: "percent",
            },
          ],
        }),
      };

      const res = await runConfiguredProviders([failingProvider, healthyProvider]);
      expect(res.errors.cursor).toEqual({ code: "fetch_threw", message: "boom" });
      expect(res.snapshots).toHaveLength(1);
      expect(res.snapshots[0]).toMatchObject({ provider: "grok-build", accountKey: "grok@x.ai" });
    });

    it("renders single-provider cards without lg:grid-cols-2, 4-provider grid with lg:grid-cols-2, enforces 15m TTL freshness, and aligns i18n keys/placeholders", async () => {
      const en = JSON.parse(readFileSync("messages/en.json", "utf8")) as Record<string, unknown>;
      const zh = JSON.parse(readFileSync("messages/zh-CN.json", "utf8")) as Record<string, unknown>;
      const enSub = collectLeafEntries(en.subscription as Record<string, unknown>);
      const zhSub = collectLeafEntries(zh.subscription as Record<string, unknown>);
      expect(enSub.map(([k]) => k)).toEqual(zhSub.map(([k]) => k));
      for (let i = 0; i < enSub.length; i += 1) {
        expect(extractPlaceholders(zhSub[i][1]), enSub[i][0]).toEqual(extractPlaceholders(enSub[i][1]));
      }

      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-07T00:10:00.000Z"));
      mocks.getLocale.mockResolvedValue("zh-CN");
      mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
      mocks.getTranslations.mockResolvedValue(
        createTranslator({ locale: "zh-CN", messages: zh as never, onError: (e) => { throw e; } })
      );

      const makeProvider = (accountKey: string, capturedAt: string, windowKey: string): QuotaLatestProvider => ({
        accountKey,
        capturedAt,
        capturedBy: null,
        windows: [
          {
            windowKey,
            capturedAt,
            utilization: 0.2,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: "2026-12-08T00:00:00.000Z",
            rawJson: { limit_window_seconds: 604800 },
          },
        ],
      });

      // Single cursor card -> no lg:grid-cols-2
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: { cursor: makeProvider("c@x.ai", "2026-12-07T00:05:00.000Z", "plan_included") },
        accountsByProvider: { cursor: [makeProvider("c@x.ai", "2026-12-07T00:05:00.000Z", "plan_included")] },
      });
      const singleCursorHtml = renderToStaticMarkup(await SubscriptionCard({ userId: "u1" }));
      expect(singleCursorHtml).toContain('data-provider="cursor"');
      expect(singleCursorHtml).not.toContain("lg:grid-cols-2");
      expect(singleCursorHtml).toContain("80%");

      // All 4 providers -> lg:grid-cols-2, with stale cursor (>15m) showing 待刷新
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: {
          "codex-chatgpt": makeProvider("codex@x.ai", "2026-12-07T00:05:00.000Z", "rate_limit_primary"),
          antigravity: makeProvider("agy@x.ai", "2026-12-07T00:05:00.000Z", "gemini-5h"),
          "grok-build": makeProvider("grok@x.ai", "2026-12-07T00:05:00.000Z", "credits_pool"),
          cursor: makeProvider("c@x.ai", "2026-12-06T23:50:00.000Z", "plan_included"),
        },
        accountsByProvider: {
          "codex-chatgpt": [makeProvider("codex@x.ai", "2026-12-07T00:05:00.000Z", "rate_limit_primary")],
          antigravity: [makeProvider("agy@x.ai", "2026-12-07T00:05:00.000Z", "gemini-5h")],
          "grok-build": [makeProvider("grok@x.ai", "2026-12-07T00:05:00.000Z", "credits_pool")],
          cursor: [makeProvider("c@x.ai", "2026-12-06T23:50:00.000Z", "plan_included")],
        },
      });
      const fourHtml = renderToStaticMarkup(await SubscriptionCard({ userId: "u1" }));
      expect(fourHtml).toContain("lg:grid-cols-2");
      expect(fourHtml).toContain('data-provider="codex-chatgpt"');
      expect(fourHtml).toContain('data-provider="antigravity"');
      expect(fourHtml).toContain('data-provider="grok-build"');
      expect(fourHtml).toContain('data-provider="cursor"');
      expect(fourHtml).toContain("待刷新");
    });
  });

  describe("F006: public/install.sh stop_existing_agents empty-PID safety", () => {
    it("exits 0 under set -euo pipefail when no matching agent process exists (both initial and retry paths)", () => {
      const source = readFileSync("public/install.sh", "utf8");
      const start = source.indexOf("agent_command_matches() {");
      const end = source.indexOf("# Decide whether enrollment is needed");
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const helpers = source.slice(start, end);

      const home = makeTempDir("tokenizer-install-eval-");
      const script = join(home, "probe.sh");
      writeFileSync(
        script,
        `#!/usr/bin/env bash
set -euo pipefail
HOME='${home.replace(/'/g, "'\\''")}'
INSTALL_DIR="$HOME/.tokenizer/app"
BIN_DIR="$HOME/.local/bin"
log() { :; }
${helpers}
stop_existing_agents
echo "status=$?"
`
      );
      expect(existsSync(script)).toBe(true);
      const out = execFileSync("bash", [script], { encoding: "utf8", timeout: 10_000 });
      expect(out.trim()).toBe("status=0");
    });
  });
});
