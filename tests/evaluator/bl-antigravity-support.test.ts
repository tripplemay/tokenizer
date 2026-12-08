import Database from "better-sqlite3";
import * as React from "react";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { parseAntigravityUsage, resolveAntigravityWorkspacePath } from "@/parsers/antigravity";
import {
  createAntigravityProvider,
  mapAntigravityUsageToSnapshots,
  normalizeAntigravityResetTime,
  parseAntigravityWindowSeconds,
  readAntigravityAccountKey,
} from "@/quota/antigravity";
import { runConfiguredProviders } from "@/quota/registry";
import type { QuotaProvider } from "@/quota/types";
import type { QuotaLatestProvider } from "@/server/quota";
import { AGENT_FEATURE_VERSION, MIN_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { MODEL_PRICES, normalizeModelKey } from "@/shared/model-pricing";

const mocks = vi.hoisted(() => ({
  getQuotaLatest: vi.fn(),
  getUserTimezone: vi.fn(),
  getLocale: vi.fn(),
  getTranslations: vi.fn(),
}));

vi.mock("@/server/quota", () => ({ getQuotaLatest: mocks.getQuotaLatest }));
vi.mock("@/server/timezone", () => ({ getUserTimezone: mocks.getUserTimezone }));
vi.mock("next-intl/server", () => ({
  getLocale: mocks.getLocale,
  getTranslations: mocks.getTranslations,
}));

(globalThis as Record<string, unknown>).React = React;
const { SubscriptionCard } = await import("../../app/_components/subscription-card");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bl-ag-eval-"));
  tempDirs.push(dir);
  return dir;
}

function writeTranscript(
  homeDir: string,
  surfaceDir: "antigravity-cli" | "antigravity" | "antigravity-ide",
  conversationId: string,
  lines: unknown[]
): string {
  const logsDir = join(homeDir, ".gemini", surfaceDir, "brain", conversationId, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  const file = join(logsDir, "transcript.jsonl");
  const content = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
  writeFileSync(file, content, "utf8");
  return file;
}

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{[^}]+\}/g) ?? [];
  return [...matches].sort();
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("BL-ANTIGRAVITY-SUPPORT Evaluator Boundary Probes", () => {
  describe("F001: Multi-surface dedupe, SQLite fallback, UTF-8 cursor & redaction", () => {
    it("deduplicates identical (conversationId, step_index, type) across surfaces while keeping same step_index with distinct type", () => {
      const home = makeTempDir();
      const convId = "conv-cross-surface";

      const plannerRow = {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 4,
        model: "gemini-4-neon-high",
        input_tokens: 100,
        cache_read_tokens: 400,
        cache_write_tokens: 50,
        output_tokens: 25,
        created_at: "2026-12-06T01:00:00.000Z",
      };
      const checkpointRow = {
        type: "CHECKPOINT",
        status: "DONE",
        step_index: 4,
        input_tokens: 10,
        cache_read_tokens: 20,
        output_tokens: 5,
        created_at: "2026-12-06T01:00:05.000Z",
      };

      writeTranscript(home, "antigravity-cli", convId, [plannerRow, checkpointRow]);
      // Duplicate plannerRow in app surface & ide-only step 5
      writeTranscript(home, "antigravity", convId, [plannerRow]);
      writeTranscript(home, "antigravity-ide", convId, [
        {
          type: "PLANNER_RESPONSE",
          step_index: 5,
          model: "claude-opus-5-5-medium",
          input_tokens: 15,
          output_tokens: 5,
          created_at: "2026-12-06T01:00:10.000Z",
        },
      ]);

      const result = parseAntigravityUsage({ homeDir: home, projectRoots: [] });
      expect(result.warnings).toEqual([]);
      expect(result.events).toHaveLength(3);

      const ids = result.events.map((e) => e.sourceEventId);
      expect(ids).toEqual([
        `antigravity:${convId}:4:PLANNER_RESPONSE`,
        `antigravity:${convId}:4:CHECKPOINT`,
        `antigravity:${convId}:5:PLANNER_RESPONSE`,
      ]);
      expect(result.events[0].rawJson).toMatchObject({ surface: "cli" });
      expect(result.events[1].rawJson).toMatchObject({ surface: "cli", inheritedModel: true });
      expect(result.events[1].model).toBe("gemini-4-neon-high");
      expect(result.events[2].rawJson).toMatchObject({ surface: "ide" });
      for (const ev of result.events) {
        expect(ev.source).toBe("antigravity");
      }
    });

    it("falls back gracefully on missing, 0-byte empty, missing-table, and corrupt conversation_summaries.db", () => {
      const home = makeTempDir();
      // 1. Missing db in antigravity-cli
      writeTranscript(home, "antigravity-cli", "c-missing", [
        { type: "PLANNER_RESPONSE", step_index: 1, model: "m1", input_tokens: 10, output_tokens: 5 },
      ]);

      // 2. Empty 0-byte db in antigravity
      const appDir = join(home, ".gemini", "antigravity");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "conversation_summaries.db"), "");
      writeTranscript(home, "antigravity", "c-empty", [
        { type: "PLANNER_RESPONSE", step_index: 1, model: "m2", input_tokens: 10, output_tokens: 5 },
      ]);

      // 3. Valid sqlite db without conversation_summaries table in antigravity-ide
      const ideDir = join(home, ".gemini", "antigravity-ide");
      mkdirSync(ideDir, { recursive: true });
      const noTableDb = new Database(join(ideDir, "conversation_summaries.db"));
      noTableDb.exec("CREATE TABLE other_table (id TEXT)");
      noTableDb.close();
      writeTranscript(home, "antigravity-ide", "c-notable", [
        { type: "PLANNER_RESPONSE", step_index: 1, model: "m3", input_tokens: 10, output_tokens: 5 },
      ]);

      const first = parseAntigravityUsage({ homeDir: home, projectRoots: [] });
      expect(first.warnings).toEqual([]);
      expect(first.events).toHaveLength(3);
      expect(first.events.every((e) => e.workspacePath === null)).toBe(true);

      // 4. Corrupt db in antigravity-cli -> warning logged, events still parsed with workspacePath=null
      writeFileSync(join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"), "not-sqlite-garbage");
      const second = parseAntigravityUsage({ homeDir: home, projectRoots: [] });
      expect(second.warnings.length).toBe(1);
      expect(second.warnings[0]).toContain("conversation_summaries.db");
      expect(second.events).toHaveLength(3);
    });

    it("resolves file:// URIs preferring .git repo or projectRoots descendant", () => {
      const root = makeTempDir();
      const projectRoot = join(root, "projects");
      const repoDir = join(projectRoot, "my-app");
      const nestedDir = join(repoDir, "src", "nested");
      mkdirSync(join(repoDir, ".git"), { recursive: true });
      mkdirSync(nestedDir, { recursive: true });
      const outsideDir = join(root, "scratch");
      mkdirSync(outsideDir, { recursive: true });

      const resolved = resolveAntigravityWorkspacePath(
        [pathToFileURL(outsideDir).href, pathToFileURL(nestedDir).href],
        [projectRoot]
      );
      expect(resolved).toBe(repoDir);
    });

    it("inherits CHECKPOINT model across multi-byte UTF-8 incremental append boundaries and keeps unpreceded CHECKPOINT null", () => {
      const home = makeTempDir();
      const convId = "conv-utf8-append";
      const file = writeTranscript(home, "antigravity-cli", convId, [
        {
          type: "CHECKPOINT",
          step_index: 0,
          input_tokens: 5,
          output_tokens: 2,
          created_at: "2026-12-06T02:00:00.000Z",
        },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          model: "gemini-4-neon-xhigh",
          content: "多字节中文测试 🚀✨ — boundary alignment",
          thinking: "内部思考内容不应进入 rawJson 🧠",
          input_tokens: 100,
          cache_read_tokens: 50,
          output_tokens: 30,
          created_at: "2026-12-06T02:00:01.000Z",
        },
      ]);

      const cursor = emptyCursor();
      const run1 = parseAntigravityUsage({ homeDir: home, projectRoots: [], cursor });
      expect(run1.events).toHaveLength(2);
      // Step 0 has no prior PLANNER_RESPONSE -> model null, no inheritedModel
      expect(run1.events[0].model).toBeNull();
      expect((run1.events[0].rawJson as Record<string, unknown>).inheritedModel).toBeUndefined();
      // Step 1 sets model
      expect(run1.events[1].model).toBe("gemini-4-neon-xhigh");
      expect(run1.events[1].inputTokens).toBe(150);
      expect(run1.events[1].cachedInputTokens).toBe(50);
      expect(run1.events[1].totalTokens).toBe(180);

      // Append a CHECKPOINT after UTF-8 prefix
      appendFileSync(
        file,
        JSON.stringify({
          type: "CHECKPOINT",
          step_index: 2,
          input_tokens: 20,
          cache_read_tokens: 80,
          cache_creation_input_tokens: 10,
          output_tokens: 5,
          content: "压缩上下文 📦",
          created_at: "2026-12-06T02:00:05.000Z",
        }) + "\n",
        "utf8"
      );

      const run2 = parseAntigravityUsage({ homeDir: home, projectRoots: [], cursor });
      expect(run2.events).toHaveLength(1);
      expect(run2.events[0].sourceEventId).toBe(`antigravity:${convId}:2:CHECKPOINT`);
      expect(run2.events[0].model).toBe("gemini-4-neon-xhigh");
      expect(run2.events[0].inputTokens).toBe(110);
      expect(run2.events[0].cachedInputTokens).toBe(80);
      expect(run2.events[0].cacheWriteTokens).toBe(10);
      expect(run2.events[0].totalTokens).toBe(115);
      expect(run2.events[0].rawJson).toMatchObject({
        surface: "cli",
        type: "CHECKPOINT",
        model: "gemini-4-neon-xhigh",
        inheritedModel: true,
      });
    });

    it("skips zero-token or unsupported row types and strips content/thinking/tool_calls/error from rawJson", () => {
      const home = makeTempDir();
      writeTranscript(home, "antigravity", "conv-redact", [
        { type: "USER_INPUT", step_index: 0, input_tokens: 500, output_tokens: 0, content: "secret prompt" },
        { type: "PLANNER_RESPONSE", step_index: 1, model: "gemini-4-neon", input_tokens: 0, output_tokens: 0 },
        {
          type: "PLANNER_RESPONSE",
          step_index: 2,
          status: "ERROR",
          source: "antigravity-app",
          model: "gemini-4-neon",
          input_tokens: 30,
          cache_read_tokens: 70,
          output_tokens: 15,
          content: "MUST_NOT_APPEAR",
          thinking: "SECRET_THOUGHT",
          tool_calls: [{ name: "bash", args: "cat ~/.ssh/id_rsa" }],
          error: { stack: "sensitive stack" },
          created_at: "2026-12-06T03:00:00.000Z",
        },
      ]);

      const res = parseAntigravityUsage({ homeDir: home, projectRoots: [] });
      expect(res.events).toHaveLength(1);
      const raw = res.events[0].rawJson as Record<string, unknown>;
      expect(raw).not.toHaveProperty("content");
      expect(raw).not.toHaveProperty("thinking");
      expect(raw).not.toHaveProperty("tool_calls");
      expect(raw).not.toHaveProperty("error");
      expect(Object.keys(raw).sort()).toEqual([
        "cache_read_tokens",
        "created_at",
        "input_tokens",
        "model",
        "output_tokens",
        "source",
        "status",
        "step_index",
        "surface",
        "type",
      ]);
    });
  });

  describe("F002 & F005: normalizeModelKey edge cases & untouched pricing/version contracts", () => {
    it("handles mixed case, date+effort suffixes, non-effort names, and nullish values", () => {
      expect(normalizeModelKey(null)).toBeNull();
      expect(normalizeModelKey(undefined)).toBeNull();
      expect(normalizeModelKey("")).toBeNull();
      expect(normalizeModelKey("  Gemini-4-Neon-20261201-XHigh  ")).toBe("gemini-4-neon-20261201");
      expect(normalizeModelKey("  Gemini-4-Neon-XHigh-20261201  ")).toBe("gemini-4-neon");
      expect(normalizeModelKey("claude-opus-5-5-medium")).toBe("claude-opus-5-5");
      expect(normalizeModelKey("claude-sonnet-5-5-low")).toBe("claude-sonnet-5-5");
      expect(normalizeModelKey("claude-opus-5-5-high")).toBe("claude-opus-5-5");
      expect(normalizeModelKey("kimi-code/kimi-for-coding-highspeed")).toBe("kimi-code/kimi-for-coding-highspeed");
      expect(normalizeModelKey("custom-low-cost-model")).toBe("custom-low-cost-model");
    });

    it("keeps AGENT_FEATURE_VERSION = 9 and adds no fabricated prices to MODEL_PRICES", () => {
      expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
      expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
      expect(MODEL_PRICES["gemini-4-neon"]).toBeUndefined();
      expect(MODEL_PRICES["gemini-4-carbon"]).toBeUndefined();
    });
  });

  describe("F003: agy usage --json mapping, sentinel reset_time, window clamping & provider isolation", () => {
    it("maps sentinel 1970-01-01T00:00:00Z to resetsAt: undefined, clamps/rounds remaining_fraction, and omits unknown windows", () => {
      expect(normalizeAntigravityResetTime("1970-01-01T00:00:00Z")).toBeUndefined();
      expect(normalizeAntigravityResetTime("1969-12-31T23:59:59Z")).toBeUndefined();
      expect(normalizeAntigravityResetTime("not-a-date")).toBeUndefined();
      expect(normalizeAntigravityResetTime("2026-12-06T12:00:00Z")).toBe("2026-12-06T12:00:00.000Z");

      expect(parseAntigravityWindowSeconds("weekly")).toBe(604800);
      expect(parseAntigravityWindowSeconds("daily")).toBe(86400);
      expect(parseAntigravityWindowSeconds("hourly")).toBe(3600);
      expect(parseAntigravityWindowSeconds("5h")).toBe(18000);
      expect(parseAntigravityWindowSeconds("30m")).toBe(1800);
      expect(parseAntigravityWindowSeconds("monthly")).toBeNull();
      expect(parseAntigravityWindowSeconds("0h")).toBeNull();

      const snapshots = mapAntigravityUsageToSnapshots(
        {
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-5h",
                      window: "5h",
                      remaining_fraction: 0.7,
                      reset_time: "2026-12-06T17:00:00Z",
                    },
                    {
                      id: "gemini-weekly",
                      window: "weekly",
                      remaining_fraction: 0,
                      reset_time: "2026-12-13T00:00:00Z",
                    },
                  ],
                },
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-5h",
                      window: "5h",
                      remaining_fraction: 1,
                      reset_time: "1970-01-01T00:00:00Z",
                    },
                    {
                      id: "3p-weird",
                      window: "biweekly",
                      remaining_fraction: 1.4,
                      reset_time: "1970-01-01T00:00:00Z",
                    },
                    {
                      id: "3p-neg",
                      window: "2d",
                      remaining_fraction: -0.2,
                      reset_time: "2026-12-08T00:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        },
        "inst-123"
      );

      expect(snapshots).toHaveLength(5);
      expect(snapshots[0]).toMatchObject({
        provider: "antigravity",
        accountKey: "inst-123",
        windowKey: "gemini-5h",
        utilization: 0.3,
        unit: "percent",
        resetsAt: "2026-12-06T17:00:00.000Z",
      });
      expect((snapshots[0].rawJson as Record<string, unknown>).limit_window_seconds).toBe(18000);

      expect(snapshots[1].utilization).toBe(1);
      expect((snapshots[1].rawJson as Record<string, unknown>).limit_window_seconds).toBe(604800);

      // Sentinel reset_time must omit resetsAt
      expect(snapshots[2].utilization).toBe(0);
      expect(snapshots[2].resetsAt).toBeUndefined();
      expect("resetsAt" in snapshots[2]).toBe(false);

      // Unknown window & out-of-range fraction omitted cleanly
      expect(snapshots[3].utilization).toBeUndefined();
      expect((snapshots[3].rawJson as Record<string, unknown>).limit_window_seconds).toBeUndefined();

      expect(snapshots[4].utilization).toBeUndefined();
      expect((snapshots[4].rawJson as Record<string, unknown>).limit_window_seconds).toBe(172800);
    });

    it("falls back accountKey to default when installation_id is missing and isolates provider failures", async () => {
      const home = makeTempDir();
      expect(readAntigravityAccountKey(home)).toBe("default");

      const failingAntigravity = createAntigravityProvider({
        homeDir: home,
        env: { AGY_BIN: "/mock/agy" },
        exists: (p) => p === "/mock/agy",
        runUsageCommand: async () => {
          throw new Error("agy crashed");
        },
      });

      const okCodex: QuotaProvider = {
        id: "codex-chatgpt",
        isConfigured: async () => true,
        fetch: async () => ({
          accountKey: "acct-codex",
          snapshots: [
            {
              provider: "codex-chatgpt",
              accountKey: "acct-codex",
              windowKey: "rate_limit_primary",
              utilization: 0.2,
              unit: "percent",
            },
          ],
        }),
      };

      const res = await runConfiguredProviders([okCodex, failingAntigravity]);
      expect(res.snapshots).toHaveLength(1);
      expect(res.snapshots[0].provider).toBe("codex-chatgpt");
      expect(res.errors["antigravity"]).toMatchObject({
        code: "command_failed",
        message: "agy crashed",
      });
      expect(res.errors["codex-chatgpt"]).toBeUndefined();
    });
  });

  describe("F004: SubscriptionCard single vs dual provider layout, freshness & i18n parity", () => {
    function setupIntl(locale: "en" | "zh-CN" = "en") {
      const messages = JSON.parse(
        readFileSync(join(process.cwd(), "messages", `${locale}.json`), "utf8")
      ) as Record<string, unknown>;
      mocks.getLocale.mockResolvedValue(locale);
      mocks.getUserTimezone.mockResolvedValue("UTC");
      mocks.getTranslations.mockResolvedValue(createTranslator({ locale, messages }));
    }

    function makeCodexAccount(capturedAt: string): QuotaLatestProvider {
      return {
        accountKey: "codex@example.com",
        capturedAt,
        capturedBy: { id: "dev-1", name: "MacBook" },
        windows: [
          {
            windowKey: "rate_limit_primary",
            capturedAt,
            utilization: 0.25,
            usedRaw: 25,
            limitRaw: 100,
            unit: "percent",
            resetsAt: null,
            rawJson: { limit_window_seconds: 18000 },
          },
        ],
      };
    }

    function makeAntigravityAccount(capturedAt: string): QuotaLatestProvider {
      return {
        accountKey: "inst-uuid-1",
        capturedAt,
        capturedBy: { id: "dev-1", name: "MacBook" },
        windows: [
          {
            windowKey: "3p-weekly",
            capturedAt,
            utilization: 0.4,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: null,
            rawJson: { group: "Claude and GPT models", limit_window_seconds: 604800 },
          },
          {
            windowKey: "gemini-5h",
            capturedAt,
            utilization: 0.1,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: null,
            rawJson: { group: "Gemini Models", limit_window_seconds: 18000 },
          },
        ],
      };
    }

    it("renders single card without lg:grid-cols-2 when only Codex or only Antigravity exists, and uses lg:grid-cols-2 when both coexist", async () => {
      setupIntl("en");
      const freshIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();

      // Codex-only
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: { "codex-chatgpt": makeCodexAccount(freshIso) },
        accountsByProvider: { "codex-chatgpt": [makeCodexAccount(freshIso)] },
      });
      const codexHtml = renderToStaticMarkup(await SubscriptionCard({ userId: "u1" }));
      expect(codexHtml).toContain('data-provider="codex-chatgpt"');
      expect(codexHtml).not.toContain('data-provider="antigravity"');
      expect(codexHtml).not.toContain("lg:grid-cols-2");

      // Antigravity-only
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: { antigravity: makeAntigravityAccount(freshIso) },
        accountsByProvider: { antigravity: [makeAntigravityAccount(freshIso)] },
      });
      const agHtml = renderToStaticMarkup(await SubscriptionCard({ userId: "u1" }));
      expect(agHtml).toContain('data-provider="antigravity"');
      expect(agHtml).not.toContain('data-provider="codex-chatgpt"');
      expect(agHtml).not.toContain("lg:grid-cols-2");
      // Gemini Models should precede Claude and GPT models
      expect(agHtml.indexOf("Gemini Models")).toBeLessThan(agHtml.indexOf("Claude and GPT models"));
      expect(agHtml).toContain("90%");

      // Dual-provider
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: {
          "codex-chatgpt": makeCodexAccount(freshIso),
          antigravity: makeAntigravityAccount(freshIso),
        },
        accountsByProvider: {
          "codex-chatgpt": [makeCodexAccount(freshIso)],
          antigravity: [makeAntigravityAccount(freshIso)],
        },
      });
      const bothHtml = renderToStaticMarkup(await SubscriptionCard({ userId: "u1" }));
      expect(bothHtml).toContain("lg:grid-cols-2");
      expect(bothHtml).toContain('data-provider="codex-chatgpt"');
      expect(bothHtml).toContain('data-provider="antigravity"');
    });

    it("hides stale Antigravity quota bars beyond 15-minute freshness window", async () => {
      setupIntl("en");
      const staleIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: { antigravity: makeAntigravityAccount(staleIso) },
        accountsByProvider: { antigravity: [makeAntigravityAccount(staleIso)] },
      });
      const html = renderToStaticMarkup(await SubscriptionCard({ userId: "u1" }));
      expect(html).toContain("Awaiting refresh");
      expect(html).not.toContain("width:90%");
    });

    it("keeps en.json and zh-CN.json subscription keys and placeholders strictly symmetric", () => {
      const en = JSON.parse(readFileSync(join(process.cwd(), "messages/en.json"), "utf8")) as {
        subscription: Record<string, unknown>;
      };
      const zh = JSON.parse(readFileSync(join(process.cwd(), "messages/zh-CN.json"), "utf8")) as {
        subscription: Record<string, unknown>;
      };

      const enEntries = collectLeafEntries(en.subscription);
      const zhEntries = collectLeafEntries(zh.subscription);
      expect(enEntries.map(([k]) => k)).toEqual(zhEntries.map(([k]) => k));
      for (let i = 0; i < enEntries.length; i += 1) {
        expect(extractPlaceholders(enEntries[i][1]), `placeholder mismatch for ${enEntries[i][0]}`).toEqual(
          extractPlaceholders(zhEntries[i][1])
        );
      }
    });
  });
});
