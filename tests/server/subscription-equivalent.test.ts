import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateModelPricesCache,
  invalidateUserDeviceNamesCache,
  invalidateUserDevicesCache,
  invalidateUserQuotaCache,
  invalidateUserUsageCache,
  resetFreshCacheStore,
  setFreshCacheEnabledForTests
} from "@/server/fresh-cache";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findManyPrices: vi.fn(),
  requireSession: vi.fn()
}));

vi.mock("@/server/db", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
    modelPrice: {
      findMany: mocks.findManyPrices
    }
  }
}));

vi.mock("@/server/auth-session", () => ({
  requireSession: mocks.requireSession
}));

import {
  computeSubscriptionEquivalentMonthly,
  getSubscriptionEquivalentMonthly
} from "@/server/subscription-equivalent";
import { GET as equivalentGet } from "../../app/api/quota/equivalent/route";

const NOW_MS = Date.parse("2026-12-08T00:00:00.000Z");

describe("server subscription equivalent monthly service & API (F002)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFreshCacheStore();
    setFreshCacheEnabledForTests(true);
    mocks.findManyPrices.mockResolvedValue([]);
  });

  afterEach(() => {
    resetFreshCacheStore();
  });

  it("short-circuits with a single QuotaSnapshot LAG query when user has no snapshots", async () => {
    mocks.queryRaw.mockResolvedValueOnce([]);

    const result = await computeSubscriptionEquivalentMonthly("user-empty", NOW_MS);
    expect(result.byProvider).toEqual({});
    expect(result.totals).toEqual({
      totalEquivalentMonthlyUsd: null,
      includedProviderCount: 0,
      activeProviderCount: 0,
      hasPartialEstimate: false
    });
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.findManyPrices).not.toHaveBeenCalled();
  });

  it("computes Codex, Antigravity dual-pool, Grok Build, and Cursor estimates with SQL LAG + conditional prior + UsageEvent JOIN", async () => {
    let priorQueryCount = 0;

    mocks.queryRaw.mockImplementation(async (sql: unknown) => {
      const text = Array.isArray(sql)
        ? sql.join(" ")
        : Array.isArray((sql as { strings?: string[] })?.strings)
          ? (sql as { strings: string[] }).strings.join(" ")
          : "";

      if (text.includes("WITH windowed AS")) {
        expect(text).toContain("LAG(q.\"utilization\")");
        return [
          // Codex: 7d window, 0 -> 0.50
          {
            provider: "codex-chatgpt",
            accountKey: "acct-codex",
            windowKey: "rate_limit_secondary",
            utilization: "0.0000",
            resetsAt: new Date("2026-12-10T00:00:00.000Z"),
            capturedAt: new Date("2026-12-03T00:05:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 604_800 }
          },
          {
            provider: "codex-chatgpt",
            accountKey: "acct-codex",
            windowKey: "rate_limit_secondary",
            utilization: "0.5000",
            resetsAt: new Date("2026-12-10T00:00:00.000Z"),
            capturedAt: new Date("2026-12-07T12:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 604_800 }
          },
          // Antigravity: Gemini weekly 0 -> 0.30, 3p weekly 0 -> 0.30
          {
            provider: "antigravity",
            accountKey: "inst-ag",
            windowKey: "gemini-weekly",
            utilization: "0.0000",
            resetsAt: new Date("2026-12-12T00:00:00.000Z"),
            capturedAt: new Date("2026-12-05T00:05:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { group: "Gemini Models", limit_window_seconds: 604_800 }
          },
          {
            provider: "antigravity",
            accountKey: "inst-ag",
            windowKey: "gemini-weekly",
            utilization: "0.3000",
            resetsAt: new Date("2026-12-12T00:00:00.000Z"),
            capturedAt: new Date("2026-12-07T12:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { group: "Gemini Models", limit_window_seconds: 604_800 }
          },
          {
            provider: "antigravity",
            accountKey: "inst-ag",
            windowKey: "3p-weekly",
            utilization: "0.0000",
            resetsAt: new Date("2026-12-12T00:00:00.000Z"),
            capturedAt: new Date("2026-12-05T00:05:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { group: "Claude and GPT models", limit_window_seconds: 604_800 }
          },
          {
            provider: "antigravity",
            accountKey: "inst-ag",
            windowKey: "3p-weekly",
            utilization: "0.3000",
            resetsAt: new Date("2026-12-12T00:00:00.000Z"),
            capturedAt: new Date("2026-12-07T12:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { group: "Claude and GPT models", limit_window_seconds: 604_800 }
          },
          // Grok Build: 30d pool, GrokBuild product 0 -> 20% (total pool 10% -> 50%)
          {
            provider: "grok-build",
            accountKey: "grok-1",
            windowKey: "credits_pool",
            utilization: "0.1000",
            resetsAt: new Date("2026-12-15T00:00:00.000Z"),
            capturedAt: new Date("2026-12-01T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: {
              limit_window_seconds: 2_592_000,
              products: [{ product: "GrokBuild", usagePercent: 0 }]
            }
          },
          {
            provider: "grok-build",
            accountKey: "grok-1",
            windowKey: "credits_pool",
            utilization: "0.5000",
            resetsAt: new Date("2026-12-15T00:00:00.000Z"),
            capturedAt: new Date("2026-12-07T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: {
              limit_window_seconds: 2_592_000,
              products: [{ product: "GrokBuild", usagePercent: 20 }]
            }
          },
          // Cursor: 30d plan_included 0 -> 0.25, no usage events
          {
            provider: "cursor",
            accountKey: "cur-1",
            windowKey: "plan_included",
            utilization: "0.0000",
            resetsAt: new Date("2026-12-20T00:00:00.000Z"),
            capturedAt: new Date("2026-12-01T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 2_592_000 }
          },
          {
            provider: "cursor",
            accountKey: "cur-1",
            windowKey: "plan_included",
            utilization: "0.2500",
            resetsAt: new Date("2026-12-20T00:00:00.000Z"),
            capturedAt: new Date("2026-12-07T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 2_592_000 }
          }
        ];
      }

      if (text.includes('AS "hasPrior"')) {
        priorQueryCount += 1;
        return [{ provider: "grok-build", hasPrior: false }];
      }

      if (text.includes('INNER JOIN "UsageEvent"')) {
        // gpt-5.4: $2.50 in / $15 out per 1M -> 10M output = $150
        // gemini-3.1-pro-preview: $2 in / $12 out -> 5M output = $60
        // claude-opus-4-6: $5 in / $25 out -> 2M output = $50
        // grok-4: $3 in / $15 out -> 4M output = $60
        return [
          {
            intervalId: "codex-chatgpt:default:rate_limit_secondary:0:0",
            source: "codex",
            model: "gpt-5.4",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 10_000_000n
          },
          {
            intervalId: "antigravity:gemini:gemini-weekly:0:0",
            source: "antigravity",
            model: "gemini-3.1-pro-preview",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 5_000_000n
          },
          {
            intervalId: "antigravity:gemini:gemini-weekly:0:0",
            source: "antigravity",
            model: null,
            inputTokens: 1_000n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 500n
          },
          {
            intervalId: "antigravity:thirdParty:3p-weekly:0:0",
            source: "antigravity",
            model: "claude-opus-4-6",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 2_000_000n
          },
          {
            intervalId: "grok-build:default:credits_pool:0:0",
            source: "grok-build",
            model: "grok-4",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 4_000_000n
          }
        ];
      }

      throw new Error(`Unexpected SQL query: ${text}`);
    });

    const summary = await computeSubscriptionEquivalentMonthly("user-1", NOW_MS);
    expect(priorQueryCount).toBe(1);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(3);

    // Codex: $150 / (0.5 * 7/30) = $150 / (7/60) = $1,285.714...
    const codex = summary.byProvider["codex-chatgpt"]!;
    expect(codex.status).toBe("ok");
    expect(codex.equivalentMonthlyUsd).toBeCloseTo((150 * 60) / 7, 4);
    expect(codex.confidence).toBe("medium");

    // Antigravity: Gemini ($60 / 0.07 = $857.143) + 3p ($50 / 0.07 = $714.286) = $1571.429
    const ag = summary.byProvider.antigravity!;
    expect(ag.status).toBe("ok");
    expect(ag.partialPools).toBe(false);
    expect(ag.unattributedTokens).toBe(1500);
    expect(ag.equivalentMonthlyUsd).toBeCloseTo((110 * 30) / (0.3 * 7), 4);

    // Grok Build: $60 / 0.20 = $300
    const grok = summary.byProvider["grok-build"]!;
    expect(grok.status).toBe("ok");
    expect(grok.grokProductBasis).toBe("GrokBuild");
    expect(grok.equivalentMonthlyUsd).toBeCloseTo(300, 4);

    // Cursor: no usage events -> excluded from totals, marks hasPartialEstimate
    const cursor = summary.byProvider.cursor!;
    expect(cursor.status).toBe("no_usage_events");
    expect(cursor.equivalentMonthlyUsd).toBeNull();

    expect(summary.totals.includedProviderCount).toBe(3);
    expect(summary.totals.activeProviderCount).toBe(4);
    expect(summary.totals.hasPartialEstimate).toBe(true);
    expect(summary.totals.totalEquivalentMonthlyUsd).toBeCloseTo(
      codex.equivalentMonthlyUsd! + ag.equivalentMonthlyUsd! + grok.equivalentMonthlyUsd!,
      4
    );
  });

  it("caches via withFreshCache, invalidates synchronously on quota/usage/prices, and ignores device heartbeats", async () => {
    let codexOutputTokens = 10_000_000n;
    const now = Date.now();
    const t0 = new Date(now - 2 * 86_400_000);
    const t1 = new Date(now - 3_600_000);
    const resets = new Date(now + 5 * 86_400_000);

    mocks.queryRaw.mockImplementation(async (sql: unknown) => {
      const text = Array.isArray(sql)
        ? sql.join(" ")
        : Array.isArray((sql as { strings?: string[] })?.strings)
          ? (sql as { strings: string[] }).strings.join(" ")
          : "";
      if (text.includes("WITH windowed AS")) {
        return [
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_secondary",
            utilization: "0.0000",
            resetsAt: resets,
            capturedAt: t0,
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 604_800 }
          },
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_secondary",
            utilization: "0.5000",
            resetsAt: resets,
            capturedAt: t1,
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 604_800 }
          }
        ];
      }
      if (text.includes('INNER JOIN "UsageEvent"')) {
        return [
          {
            intervalId: "codex-chatgpt:default:rate_limit_secondary:0:0",
            source: "codex",
            model: "gpt-5.4",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: codexOutputTokens
          }
        ];
      }
      return [];
    });

    const first = await getSubscriptionEquivalentMonthly("user-cache");
    expect(first.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(150);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2);

    // Repeated read & routine device heartbeat/rename do NOT bust cache (zero extra DB calls)
    codexOutputTokens = 20_000_000n;
    invalidateUserDevicesCache("user-cache");
    invalidateUserDeviceNamesCache("user-cache");
    const cachedAfterHeartbeat = await getSubscriptionEquivalentMonthly("user-cache");
    expect(cachedAfterHeartbeat.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(150);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2);

    // Usage invalidation busts immediately on first read (zero SWR)
    invalidateUserUsageCache("user-cache");
    const afterUsage = await getSubscriptionEquivalentMonthly("user-cache");
    expect(afterUsage.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(300);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(4);

    // Quota & modelPrices invalidations also bust immediately
    codexOutputTokens = 30_000_000n;
    invalidateUserQuotaCache("user-cache");
    const afterQuota = await getSubscriptionEquivalentMonthly("user-cache");
    expect(afterQuota.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(450);

    codexOutputTokens = 40_000_000n;
    invalidateModelPricesCache();
    const afterPrice = await getSubscriptionEquivalentMonthly("user-cache");
    expect(afterPrice.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(600);
  });

  it("exposes GET /api/quota/equivalent behind requireSession()", async () => {
    mocks.requireSession.mockResolvedValueOnce({ user: { id: "user-api" } });
    mocks.queryRaw.mockResolvedValueOnce([]);

    const res = await equivalentGet(new NextRequest("http://localhost/api/quota/equivalent"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lookbackDays).toBe(30);
    expect(body.byProvider).toEqual({});
    expect(mocks.requireSession).toHaveBeenCalledTimes(1);
  });

  it("runs Query 2 for single-snapshot rate_limit_secondary to unlock 7d window over 5h fallback, and skips Query 2 when cycles start at <= 0.5%", async () => {
    // Case A: single post-reset secondary snapshot (u = 0.25) + active 5h primary (0 -> 0.50)
    let sawPriorCheck = false;
    mocks.queryRaw.mockImplementation(async (sql: unknown) => {
      const text = Array.isArray(sql)
        ? sql.join(" ")
        : Array.isArray((sql as { strings?: string[] })?.strings)
          ? (sql as { strings: string[] }).strings.join(" ")
          : "";
      if (text.includes("WITH windowed AS")) {
        expect(text).toContain('LEAD(q."resetsAt")');
        expect(text).toContain('"resetsAt" IS DISTINCT FROM next_resets');
        return [
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_secondary",
            utilization: "0.2500",
            resetsAt: new Date("2026-12-10T00:00:00.000Z"),
            capturedAt: new Date("2026-12-06T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 604_800 }
          },
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_primary",
            utilization: "0.0000",
            resetsAt: new Date("2026-12-07T15:00:00.000Z"),
            capturedAt: new Date("2026-12-07T10:05:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 18_000 }
          },
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_primary",
            utilization: "0.5000",
            resetsAt: new Date("2026-12-07T15:00:00.000Z"),
            capturedAt: new Date("2026-12-07T14:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 18_000 }
          }
        ];
      }
      if (text.includes('AS "hasPrior"')) {
        sawPriorCheck = true;
        return [{ provider: "codex-chatgpt", hasPrior: true }];
      }
      if (text.includes('INNER JOIN "UsageEvent"')) {
        return [
          {
            intervalId: "codex-chatgpt:default:rate_limit_secondary:0:0",
            source: "codex",
            model: "gpt-5.4",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 5_000_000n
          }
        ];
      }
      throw new Error(`Unexpected SQL: ${text}`);
    });

    const unlocked = await computeSubscriptionEquivalentMonthly("user-unlock", NOW_MS);
    expect(sawPriorCheck).toBe(true);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(3);
    expect(unlocked.byProvider["codex-chatgpt"]?.windowKey).toBe("rate_limit_secondary");
    expect(unlocked.byProvider["codex-chatgpt"]?.usedShortWindowFallback).toBe(false);
    expect(unlocked.byProvider["codex-chatgpt"]?.status).toBe("ok");

    // Case B: cycle starts at u = 0.004 <= 0.005 -> skips Query 2 completely (only 2 queryRaw calls)
    vi.clearAllMocks();
    mocks.queryRaw.mockImplementation(async (sql: unknown) => {
      const text = Array.isArray(sql)
        ? sql.join(" ")
        : Array.isArray((sql as { strings?: string[] })?.strings)
          ? (sql as { strings: string[] }).strings.join(" ")
          : "";
      if (text.includes("WITH windowed AS")) {
        return [
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_secondary",
            utilization: "0.0040",
            resetsAt: new Date("2026-12-10T00:00:00.000Z"),
            capturedAt: new Date("2026-12-05T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 604_800 }
          },
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_secondary",
            utilization: "0.5040",
            resetsAt: new Date("2026-12-10T00:00:00.000Z"),
            capturedAt: new Date("2026-12-07T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 604_800 }
          }
        ];
      }
      if (text.includes('AS "hasPrior"')) {
        throw new Error("Query 2 should not run when all cycles start at <= 0.005");
      }
      if (text.includes('INNER JOIN "UsageEvent"')) {
        return [
          {
            intervalId: "codex-chatgpt:default:rate_limit_secondary:0:0",
            source: "codex",
            model: "gpt-5.4",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 5_000_000n
          }
        ];
      }
      throw new Error(`Unexpected SQL: ${text}`);
    });

    const zeroStart = await computeSubscriptionEquivalentMonthly("user-zero-start", NOW_MS);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2);
    expect(zeroStart.byProvider["codex-chatgpt"]?.status).toBe("ok");
  });

  it("queries kimi-code snapshots and attributes UsageEvent source='kimicode'", async () => {
    mocks.findManyPrices.mockResolvedValue([
      {
        modelKey: "kimi-for-coding",
        input: 1,
        cacheRead: 0.1,
        cacheWrite: 1,
        output: 10
      }
    ]);

    mocks.queryRaw.mockImplementation(async (sql: unknown) => {
      const text = Array.isArray(sql)
        ? sql.join(" ")
        : Array.isArray((sql as { strings?: string[] })?.strings)
          ? (sql as { strings: string[] }).strings.join(" ")
          : "";
      if (text.includes("WITH windowed AS")) {
        expect(text).toContain("'kimi-code'");
        expect(text).toContain("'limit_month_code'");
        return [
          {
            provider: "kimi-code",
            accountKey: "kimi-user-42",
            windowKey: "limit_month_code",
            utilization: "0.0000",
            resetsAt: new Date("2026-12-31T00:00:00.000Z"),
            capturedAt: new Date("2026-12-01T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 2_592_000 }
          },
          {
            provider: "kimi-code",
            accountKey: "kimi-user-42",
            windowKey: "limit_month_code",
            utilization: "0.4000",
            resetsAt: new Date("2026-12-31T00:00:00.000Z"),
            capturedAt: new Date("2026-12-07T00:00:00.000Z"),
            capturedBy: "dev-1",
            rawJson: { limit_window_seconds: 2_592_000 }
          }
        ];
      }
      if (text.includes('INNER JOIN "UsageEvent"')) {
        return [
          {
            intervalId: "kimi-code:default:limit_month_code:0:0",
            source: "kimicode",
            model: "kimi-for-coding",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 6_000_000n
          }
        ];
      }
      throw new Error(`Unexpected SQL: ${text}`);
    });

    const summary = await computeSubscriptionEquivalentMonthly("user-kimi", NOW_MS);
    const kimi = summary.byProvider["kimi-code"]!;
    expect(kimi).toBeDefined();
    expect(kimi.status).toBe("ok");
    expect(kimi.source).toBe("kimicode");
    expect(kimi.windowKey).toBe("limit_month_code");
    expect(kimi.observedCostUsd).toBeCloseTo(60, 4);
    expect(kimi.equivalentMonthlyUsd).toBeCloseTo(150, 4);
    expect(summary.totals.totalEquivalentMonthlyUsd).toBeCloseTo(150, 4);
  });
});
