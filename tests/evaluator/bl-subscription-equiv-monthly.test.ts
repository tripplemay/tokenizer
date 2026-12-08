import * as React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { createTranslator } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getDashboardVersion,
  invalidateModelPricesCache,
  invalidateUserBudgetsCache,
  invalidateUserDeviceNamesCache,
  invalidateUserDevicesCache,
  invalidateUserQuotaCache,
  invalidateUserTimezoneCache,
  invalidateUserUsageCache,
  resetFreshCacheStore,
  setFreshCacheEnabledForTests
} from "@/server/fresh-cache";
import type { QuotaLatestProvider } from "@/server/quota";
import {
  classifyAntigravityModel,
  combineProviderEquivalentEstimate,
  computePoolEquivalentEstimate,
  detectMultiAccountAttribution,
  EQUIVALENT_MONTH_SECONDS,
  extractGrokProductUtilization,
  extractQuotaWindowSeconds,
  formatEquivalentMonthlyUsd,
  resolveCurrentPlanCutoff,
  selectPoolCandidateIntervals,
  summarizeEquivalentMonthlyTotals,
  type IntervalUsageAggregate,
  type QuotaHistoryPoint,
  type SubscriptionEquivalentSummary
} from "@/shared/subscription-equivalent";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findManyPrices: vi.fn(),
  requireSession: vi.fn(),
  getQuotaLatest: vi.fn(),
  getUserTimezone: vi.fn(),
  getLocale: vi.fn(),
  getTranslations: vi.fn()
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

vi.mock("@/server/quota", () => ({
  getQuotaLatest: mocks.getQuotaLatest
}));

vi.mock("@/server/timezone", () => ({
  getUserTimezone: mocks.getUserTimezone
}));

vi.mock("next-intl/server", () => ({
  getLocale: mocks.getLocale,
  getTranslations: mocks.getTranslations
}));

(globalThis as Record<string, unknown>).React = React;

const { computeSubscriptionEquivalentMonthly, getSubscriptionEquivalentMonthly } = await import(
  "@/server/subscription-equivalent"
);
const { GET: equivalentGet } = await import("../../app/api/quota/equivalent/route");
const { SubscriptionCard } = await import("../../app/_components/subscription-card");

const NOW_ISO = "2026-12-08T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const LOOKBACK_START_MS = NOW_MS - 30 * 86_400_000;

function mkPoint(overrides: Partial<QuotaHistoryPoint>): QuotaHistoryPoint {
  return {
    provider: "codex-chatgpt",
    accountKey: "acct-main",
    windowKey: "rate_limit_secondary",
    utilization: 0,
    resetsAt: "2026-12-10T00:00:00.000Z",
    capturedAt: "2026-12-07T00:00:00.000Z",
    capturedBy: "dev-a",
    rawJson: { limit_window_seconds: 604_800 },
    ...overrides
  };
}

function collectLeafKeysAndPlaceholders(
  obj: Record<string, unknown>,
  prefix = ""
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      const placeholders = Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g))
        .map((m) => m[1])
        .sort();
      out.set(path, placeholders);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [subKey, subVal] of collectLeafKeysAndPlaceholders(
        value as Record<string, unknown>,
        path
      )) {
        out.set(subKey, subVal);
      }
    }
  }
  return out;
}

describe("Evaluator adversarial probes: BL-SUBSCRIPTION-EQUIV-MONTHLY (F005)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFreshCacheStore();
    setFreshCacheEnabledForTests(true);
    mocks.findManyPrices.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetFreshCacheStore();
  });

  describe("1. Mathematical bounds, ratio aggregation & anomaly filtering", () => {
    it("uses ratio aggregation ΣC_k / Σm_k instead of unweighted cycle mean and normalizes Cursor 31d cycle accurately", () => {
      expect(EQUIVALENT_MONTH_SECONDS).toBe(2_592_000);

      // Cycle 1 (small delta 0.02, $10 -> naive cycle rate = $2,142/mo)
      // Cycle 2 (large delta 0.80, $160 -> naive cycle rate = $857/mo)
      // True ratio aggregation: (10 + 160) / ((0.02 + 0.80) * 604800 / 2592000)
      const candidate = selectPoolCandidateIntervals({
        provider: "codex-chatgpt",
        poolKey: "default",
        accountKey: "acct-main",
        pointsByWindow: new Map([
          [
            "rate_limit_secondary",
            [
              mkPoint({
                resetsAt: "2026-11-28T00:00:00.000Z",
                capturedAt: "2026-11-21T01:00:00.000Z",
                utilization: 0
              }),
              mkPoint({
                resetsAt: "2026-11-28T00:00:00.000Z",
                capturedAt: "2026-11-27T20:00:00.000Z",
                utilization: 0.02
              }),
              mkPoint({
                resetsAt: "2026-12-05T00:00:00.000Z",
                capturedAt: "2026-11-28T01:00:00.000Z",
                utilization: 0
              }),
              mkPoint({
                resetsAt: "2026-12-05T00:00:00.000Z",
                capturedAt: "2026-12-04T20:00:00.000Z",
                utilization: 0.8
              })
            ]
          ]
        ]),
        candidateWindowOrder: ["rate_limit_secondary"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS
      });

      const usageByIntervalId = new Map<string, IntervalUsageAggregate>([
        [
          candidate.intervals[0].intervalId,
          { costUsd: 10, unpricedTokens: 0, totalTokens: 10_000, unattributedTokens: 0 }
        ],
        [
          candidate.intervals[1].intervalId,
          { costUsd: 160, unpricedTokens: 0, totalTokens: 100_000, unattributedTokens: 0 }
        ]
      ]);

      const est = computePoolEquivalentEstimate({
        candidate,
        usageByIntervalId,
        multiAccountCaveat: false
      });
      const expectedMonthShare = (0.82 * 604_800) / EQUIVALENT_MONTH_SECONDS;
      expect(est.observedMonthShare).toBeCloseTo(expectedMonthShare, 8);
      expect(est.equivalentMonthlyUsd).toBeCloseTo(170 / expectedMonthShare, 6);

      // Cursor 31-day cycle (2,678,400s): 50% consumed with $155 cost -> monthShare = 0.5 * 31/30
      const cursorCandidate = selectPoolCandidateIntervals({
        provider: "cursor",
        poolKey: "default",
        accountKey: "cur-1",
        pointsByWindow: new Map([
          [
            "plan_included",
            [
              mkPoint({
                provider: "cursor",
                accountKey: "cur-1",
                windowKey: "plan_included",
                resetsAt: "2026-12-10T00:00:00.000Z",
                capturedAt: "2026-11-10T00:00:00.000Z",
                utilization: 0,
                rawJson: { limit_window_seconds: 2_678_400 }
              }),
              mkPoint({
                provider: "cursor",
                accountKey: "cur-1",
                windowKey: "plan_included",
                resetsAt: "2026-12-10T00:00:00.000Z",
                capturedAt: "2026-12-07T00:00:00.000Z",
                utilization: 0.5,
                rawJson: { limit_window_seconds: 2_678_400 }
              })
            ]
          ]
        ]),
        candidateWindowOrder: ["plan_included"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS
      });

      const cursorPool = computePoolEquivalentEstimate({
        candidate: cursorCandidate,
        usageByIntervalId: new Map([
          [
            cursorCandidate.intervals[0].intervalId,
            { costUsd: 155, unpricedTokens: 0, totalTokens: 50_000, unattributedTokens: 0 }
          ]
        ]),
        multiAccountCaveat: false
      });
      expect(cursorPool.observedMonthShare).toBeCloseTo(0.5 * (31 / 30), 8);
      expect(cursorPool.equivalentMonthlyUsd).toBeCloseTo(300, 6);
    });

    it("enforces delta/window-unit/confidence thresholds and drops anomalous timestamps or invalid durations", () => {
      // Non-integer window_minutes * 60 rejected
      expect(extractQuotaWindowSeconds({ window_minutes: 0.111 })).toBeNull();
      expect(extractQuotaWindowSeconds({ window_minutes: 0.5 })).toBe(30);
      expect(extractQuotaWindowSeconds({ limit_window_seconds: -60 })).toBeNull();

      // Drops future capturedAt (> nowMs), capturedAt > resetsAt + 60s, utilization < 0 or > 1
      const filtered = selectPoolCandidateIntervals({
        provider: "codex-chatgpt",
        poolKey: "default",
        accountKey: "acct-main",
        pointsByWindow: new Map([
          [
            "rate_limit_secondary",
            [
              mkPoint({ capturedAt: "2026-12-07T00:00:00.000Z", utilization: 0 }),
              // capturedAt > resetsAt + 60_000 -> dropped
              mkPoint({
                resetsAt: "2026-12-07T10:00:00.000Z",
                capturedAt: "2026-12-07T10:01:01.000Z",
                utilization: 0.4
              }),
              // capturedAt > nowMs -> dropped
              mkPoint({
                capturedAt: "2026-12-08T00:00:01.000Z",
                utilization: 0.8
              }),
              // out-of-range utilization -> dropped
              mkPoint({
                capturedAt: "2026-12-07T12:00:00.000Z",
                utilization: 1.05
              }),
              // delta 0.0099 < 0.01 -> segment dropped as noise
              mkPoint({
                capturedAt: "2026-12-07T13:00:00.000Z",
                utilization: 0.0099
              })
            ]
          ]
        ]),
        candidateWindowOrder: ["rate_limit_secondary"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS
      });
      expect(filtered.intervals).toHaveLength(0);

      // MIN_EFFECTIVE_WINDOW_UNITS = 0.05 boundary: 0.049 -> insufficient_sample, 0.05 -> ok
      const buildMonthlyEst = (delta: number, unpricedTokens: number, totalTokens: number) => {
        const cand = selectPoolCandidateIntervals({
          provider: "cursor",
          poolKey: "default",
          accountKey: "cur-1",
          pointsByWindow: new Map([
            [
              "plan_included",
              [
                mkPoint({
                  provider: "cursor",
                  windowKey: "plan_included",
                  resetsAt: "2026-12-15T00:00:00.000Z",
                  capturedAt: "2026-11-16T00:00:00.000Z",
                  utilization: 0,
                  rawJson: { limit_window_seconds: 2_592_000 }
                }),
                mkPoint({
                  provider: "cursor",
                  windowKey: "plan_included",
                  resetsAt: "2026-12-15T00:00:00.000Z",
                  capturedAt: "2026-12-07T00:00:00.000Z",
                  utilization: delta,
                  rawJson: { limit_window_seconds: 2_592_000 }
                })
              ]
            ]
          ]),
          candidateWindowOrder: ["plan_included"],
          lookbackStartMs: LOOKBACK_START_MS,
          planCutoffMs: null,
          nowMs: NOW_MS
        });
        return computePoolEquivalentEstimate({
          candidate: cand,
          usageByIntervalId: new Map([
            [
              cand.intervals[0].intervalId,
              { costUsd: 10, unpricedTokens, totalTokens, unattributedTokens: 0 }
            ]
          ]),
          multiAccountCaveat: false
        });
      };

      expect(buildMonthlyEst(0.049, 0, 1000).status).toBe("insufficient_sample");
      expect(buildMonthlyEst(0.05, 0, 1000).status).toBe("ok");
      expect(buildMonthlyEst(0.05, 0, 1000).confidence).toBe("medium");
      expect(buildMonthlyEst(0.249, 0, 1000).confidence).toBe("medium");
      expect(buildMonthlyEst(0.25, 0, 1000).confidence).toBe("high");
      expect(buildMonthlyEst(0.25, 99, 1000).confidence).toBe("high");
      expect(buildMonthlyEst(0.25, 100, 1000).confidence).toBe("low");
    });
  });

  describe("2. Reset jitter (±2m), non-monotonic split, saturation truncation & dual-anchor", () => {
    it("merges reset jitter <= 120s, splits > 120s or windowSeconds changes, and truncates at >= 99.9%", () => {
      const candidate = selectPoolCandidateIntervals({
        provider: "codex-chatgpt",
        poolKey: "default",
        accountKey: "acct-main",
        pointsByWindow: new Map([
          [
            "rate_limit_secondary",
            [
              // Cycle 0: anchor reset T0, second point +120s stays same cycle, third point +120.001s starts Cycle 1
              mkPoint({
                resetsAt: "2026-12-04T00:00:00.000Z",
                capturedAt: "2026-11-28T00:00:00.000Z",
                utilization: 0
              }),
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.000Z",
                capturedAt: "2026-11-29T00:00:00.000Z",
                utilization: 0.3
              }),
              // Small rolling drop of 0.005 (not > 0.005) does NOT split
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.000Z",
                capturedAt: "2026-11-30T00:00:00.000Z",
                utilization: 0.295
              }),
              // Larger drop > 0.005 splits into subSegment 1
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.000Z",
                capturedAt: "2026-12-01T00:00:00.000Z",
                utilization: 0.2
              }),
              // Saturation at 0.9989 does NOT saturate; 0.999 DOES saturate and truncates subsequent 1.0
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.000Z",
                capturedAt: "2026-12-02T00:00:00.000Z",
                utilization: 0.9989
              }),
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.000Z",
                capturedAt: "2026-12-03T00:00:00.000Z",
                utilization: 0.999
              }),
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.000Z",
                capturedAt: "2026-12-03T12:00:00.000Z",
                utilization: 1.0
              }),
              // +120.001s from anchor starts new cycle
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.001Z",
                capturedAt: "2026-12-03T14:00:00.000Z",
                utilization: 0
              }),
              // Window duration change with same resetsAt also splits cycle
              mkPoint({
                resetsAt: "2026-12-04T00:02:00.001Z",
                capturedAt: "2026-12-03T20:00:00.000Z",
                utilization: 0.25,
                rawJson: { limit_window_seconds: 86_400 }
              })
            ]
          ]
        ]),
        candidateWindowOrder: ["rate_limit_secondary"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS
      });

      expect(candidate.intervals).toHaveLength(2);
      expect(candidate.intervals[0].quotaDelta).toBeCloseTo(0.295, 6);
      expect(candidate.intervals[1].quotaDelta).toBeCloseTo(0.999 - 0.2, 6);
      expect(candidate.intervals[1].endAtIso).toBe("2026-12-03T00:00:00.000Z");
      expect(candidate.intervals[1].anchorMode).toBe("delta_only");
    });

    it("never applies full_cycle anchor to subSegmentIndex > 0 even when prior history exists", () => {
      const cand = selectPoolCandidateIntervals({
        provider: "codex-chatgpt",
        poolKey: "default",
        accountKey: "acct-main",
        pointsByWindow: new Map([
          [
            "rate_limit_secondary",
            [
              mkPoint({
                resetsAt: "2026-12-07T00:00:00.000Z",
                capturedAt: "2026-12-01T00:00:00.000Z",
                utilization: 0.2
              }),
              mkPoint({
                resetsAt: "2026-12-07T00:00:00.000Z",
                capturedAt: "2026-12-02T00:00:00.000Z",
                utilization: 0.5
              }),
              mkPoint({
                resetsAt: "2026-12-07T00:00:00.000Z",
                capturedAt: "2026-12-03T00:00:00.000Z",
                utilization: 0.3
              }),
              mkPoint({
                resetsAt: "2026-12-07T00:00:00.000Z",
                capturedAt: "2026-12-04T00:00:00.000Z",
                utilization: 0.6
              })
            ]
          ]
        ]),
        candidateWindowOrder: ["rate_limit_secondary"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS,
        hasPriorBeforeWindowStart: () => true
      });

      expect(cand.intervals).toHaveLength(2);
      expect(cand.intervals[0].anchorMode).toBe("full_cycle");
      expect(cand.intervals[0].startAtIso).toBe("2026-11-30T00:00:00.000Z");
      expect(cand.intervals[0].quotaDelta).toBeCloseTo(0.5);
      expect(cand.intervals[1].anchorMode).toBe("delta_only");
      expect(cand.intervals[1].startAtIso).toBe("2026-12-03T00:00:00.000Z");
      expect(cand.intervals[1].quotaDelta).toBeCloseTo(0.3);
    });
  });

  describe("3. Plan-change truncation, Antigravity dual-pool, GrokBuild & multi-account attribution", () => {
    it("truncates pre-upgrade cycles and skips full-cycle anchor across plan change boundary", () => {
      const planScope = resolveCurrentPlanCutoff(
        [
          { capturedAt: "2026-11-15T00:00:00.000Z", rawJson: { label: "plus" } },
          { capturedAt: "2026-12-01T00:00:00.000Z", rawJson: { label: "pro" } },
          { capturedAt: "2026-12-05T00:00:00.000Z", rawJson: { label: "pro" } }
        ],
        LOOKBACK_START_MS,
        NOW_MS
      );
      expect(planScope.planChangedWithinLookback).toBe(true);
      expect(planScope.currentPlanLabel).toBe("pro");

      // A cycle whose windowStartMs (2026-11-28) precedes planCutoffMs (2026-12-01) must use delta_only
      const cand = selectPoolCandidateIntervals({
        provider: "codex-chatgpt",
        poolKey: "default",
        accountKey: "acct-main",
        pointsByWindow: new Map([
          [
            "rate_limit_secondary",
            [
              mkPoint({
                resetsAt: "2026-11-26T00:00:00.000Z",
                capturedAt: "2026-11-20T00:00:00.000Z",
                utilization: 0
              }),
              mkPoint({
                resetsAt: "2026-11-26T00:00:00.000Z",
                capturedAt: "2026-11-25T00:00:00.000Z",
                utilization: 0.7
              }),
              mkPoint({
                resetsAt: "2026-12-05T00:00:00.000Z",
                capturedAt: "2026-12-02T00:00:00.000Z",
                utilization: 0.2
              }),
              mkPoint({
                resetsAt: "2026-12-05T00:00:00.000Z",
                capturedAt: "2026-12-04T00:00:00.000Z",
                utilization: 0.55
              })
            ]
          ]
        ]),
        candidateWindowOrder: ["rate_limit_secondary"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: planScope.planCutoffMs,
        nowMs: NOW_MS,
        hasPriorBeforeWindowStart: () => true
      });
      expect(cand.intervals).toHaveLength(1);
      expect(cand.intervals[0].anchorMode).toBe("delta_only");
      expect(cand.intervals[0].quotaDelta).toBeCloseTo(0.35);

      // Plan change BEFORE lookbackStartMs should not trigger planChangedWithinLookback
      const oldChange = resolveCurrentPlanCutoff(
        [
          { capturedAt: "2026-10-01T00:00:00.000Z", rawJson: { label: "plus" } },
          { capturedAt: "2026-11-01T00:00:00.000Z", rawJson: { label: "pro" } }
        ],
        LOOKBACK_START_MS,
        NOW_MS
      );
      expect(oldChange.planChangedWithinLookback).toBe(false);
      expect(oldChange.planCutoffMs).toBeNull();
    });

    it("handles Antigravity model prefixes, partialPools & non-ok priority order", () => {
      expect(classifyAntigravityModel("google/models/antigravity/GEMINI-3.1-pro")).toBe("gemini");
      expect(classifyAntigravityModel("antigravity/claude-opus-4-6")).toBe("thirdParty");
      expect(classifyAntigravityModel(null)).toBeNull();

      const combinedNonOk = combineProviderEquivalentEstimate({
        provider: "antigravity",
        accountKey: "ag-1",
        source: "antigravity",
        multiAccountCaveat: false,
        deviceScoped: false,
        planChangedWithinLookback: false,
        currentPlanLabel: null,
        pools: [
          {
            poolKey: "gemini",
            status: "missing_window_duration",
            equivalentMonthlyUsd: null,
            observedCostUsd: 0,
            observedMonthShare: 0,
            observedWindowUnits: 0,
            cycleCount: 0,
            windowKey: "gemini-5h",
            windowSeconds: null,
            unpricedTokens: 0,
            totalTokens: 0,
            unattributedTokens: 0,
            confidence: null,
            usedShortWindowFallback: false,
            grokProductBasis: null
          },
          {
            poolKey: "thirdParty",
            status: "unpriced_only",
            equivalentMonthlyUsd: null,
            observedCostUsd: 0,
            observedMonthShare: 0.1,
            observedWindowUnits: 0.4,
            cycleCount: 1,
            windowKey: "3p-weekly",
            windowSeconds: 604_800,
            unpricedTokens: 50_000,
            totalTokens: 50_000,
            unattributedTokens: 0,
            confidence: null,
            usedShortWindowFallback: false,
            grokProductBasis: null
          }
        ]
      });
      expect(combinedNonOk.status).toBe("unpriced_only");
      expect(combinedNonOk.equivalentMonthlyUsd).toBeNull();
      expect(combinedNonOk.partialPools).toBe(false);
    });

    it("falls back from GrokBuild to total_pool on missing/invalid product share and isolates non-overlapping vs shared-device multi-account", () => {
      expect(
        extractGrokProductUtilization({
          products: [{ product: "Grok_Build", usagePercent: -1 }]
        })
      ).toBeNull();

      const grokFallback = selectPoolCandidateIntervals({
        provider: "grok-build",
        poolKey: "default",
        accountKey: "grok-1",
        pointsByWindow: new Map([
          [
            "credits_pool",
            [
              mkPoint({
                provider: "grok-build",
                windowKey: "credits_pool",
                resetsAt: "2026-12-15T00:00:00.000Z",
                capturedAt: "2026-12-01T00:00:00.000Z",
                utilization: 0.1,
                rawJson: { limit_window_seconds: 2_592_000 }
              }),
              mkPoint({
                provider: "grok-build",
                windowKey: "credits_pool",
                resetsAt: "2026-12-15T00:00:00.000Z",
                capturedAt: "2026-12-06T00:00:00.000Z",
                utilization: 0.4,
                rawJson: {
                  limit_window_seconds: 2_592_000,
                  products: [{ product: "GrokBuild", usagePercent: 15 }]
                }
              })
            ]
          ]
        ]),
        candidateWindowOrder: ["credits_pool"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS,
        hasPriorBeforeWindowStart: () => false
      });
      expect(grokFallback.intervals[0].grokProductBasis).toBe("total_pool");
      expect(grokFallback.intervals[0].quotaDelta).toBeCloseTo(0.3);

      // Multi-account: non-overlapping windows do NOT trigger caveat
      const primaryIv = [
        {
          intervalId: "1",
          provider: "codex-chatgpt" as const,
          poolKey: "default" as const,
          source: "codex",
          accountKey: "acct-main",
          windowKey: "rate_limit_secondary",
          windowSeconds: 604_800,
          startAtIso: "2026-12-02T00:00:00.000Z",
          endAtIso: "2026-12-06T00:00:00.000Z",
          quotaDelta: 0.4,
          monthQuotaShare: (0.4 * 604_800) / EQUIVALENT_MONTH_SECONDS,
          deviceIds: null,
          anchorMode: "full_cycle" as const,
          grokProductBasis: null
        }
      ];
      const nonOverlapping = detectMultiAccountAttribution({
        provider: "codex-chatgpt",
        primaryAccountKey: "acct-main",
        primaryIntervals: primaryIv,
        allProviderPoints: [
          mkPoint({ accountKey: "acct-main", capturedAt: "2026-12-06T00:00:00.000Z", capturedBy: "dev-a" }),
          mkPoint({
            accountKey: "acct-old",
            resetsAt: "2026-11-28T00:00:00.000Z",
            capturedAt: "2026-11-22T00:00:00.000Z",
            utilization: 0,
            capturedBy: "dev-a"
          }),
          mkPoint({
            accountKey: "acct-old",
            resetsAt: "2026-11-28T00:00:00.000Z",
            capturedAt: "2026-11-27T00:00:00.000Z",
            utilization: 0.3,
            capturedBy: "dev-a"
          })
        ],
        lookbackStartMs: LOOKBACK_START_MS,
        nowMs: NOW_MS
      });
      expect(nonOverlapping).toEqual({ mode: "all_devices", deviceIds: null, caveat: false });

      // Overlapping with disjoint devices -> device_scoped without caveat
      const disjoint = detectMultiAccountAttribution({
        provider: "codex-chatgpt",
        primaryAccountKey: "acct-main",
        primaryIntervals: primaryIv,
        allProviderPoints: [
          mkPoint({ accountKey: "acct-main", capturedAt: "2026-12-06T00:00:00.000Z", capturedBy: "dev-a" }),
          mkPoint({
            accountKey: "acct-2",
            resetsAt: "2026-12-07T00:00:00.000Z",
            capturedAt: "2026-12-03T00:00:00.000Z",
            utilization: 0,
            capturedBy: "dev-b"
          }),
          mkPoint({
            accountKey: "acct-2",
            resetsAt: "2026-12-07T00:00:00.000Z",
            capturedAt: "2026-12-05T00:00:00.000Z",
            utilization: 0.2,
            capturedBy: "dev-b"
          })
        ],
        lookbackStartMs: LOOKBACK_START_MS,
        nowMs: NOW_MS
      });
      expect(disjoint).toEqual({ mode: "device_scoped", deviceIds: ["dev-a"], caveat: false });

      // Overlapping with missing capturedBy -> all_devices with caveat
      const missingDevice = detectMultiAccountAttribution({
        provider: "codex-chatgpt",
        primaryAccountKey: "acct-main",
        primaryIntervals: primaryIv,
        allProviderPoints: [
          mkPoint({ accountKey: "acct-main", capturedAt: "2026-12-06T00:00:00.000Z", capturedBy: "dev-a" }),
          mkPoint({
            accountKey: "acct-2",
            resetsAt: "2026-12-07T00:00:00.000Z",
            capturedAt: "2026-12-03T00:00:00.000Z",
            utilization: 0,
            capturedBy: null
          }),
          mkPoint({
            accountKey: "acct-2",
            resetsAt: "2026-12-07T00:00:00.000Z",
            capturedAt: "2026-12-05T00:00:00.000Z",
            utilization: 0.2,
            capturedBy: null
          })
        ],
        lookbackStartMs: LOOKBACK_START_MS,
        nowMs: NOW_MS
      });
      expect(missingDevice).toEqual({ mode: "all_devices", deviceIds: null, caveat: true });
    });
  });

  describe("4. Frozen contracts, SQL/Cache/Heartbeat decoupling & API auth", () => {
    it("preserves frozen contracts (no coupling in quota/quota-presentation, 6-segment dashboard version, zero unstable_cache)", () => {
      const quotaServerSrc = readFileSync("src/server/quota.ts", "utf8");
      const quotaPresentationSrc = readFileSync("src/shared/quota-presentation.ts", "utf8");
      expect(quotaServerSrc).not.toContain("subscription-equivalent");
      expect(quotaPresentationSrc).not.toContain("subscription-equivalent");

      const homePageSrc = readFileSync("app/page.tsx", "utf8");
      expect(homePageSrc).toContain("void getQuotaLatest(tenantId)");
      expect(homePageSrc).toContain("void getSubscriptionEquivalentMonthly(tenantId)");

      expect(getDashboardVersion("u1").split(":")).toHaveLength(6);

      const addedSources = [
        readFileSync("src/shared/subscription-equivalent.ts", "utf8"),
        readFileSync("src/server/subscription-equivalent.ts", "utf8"),
        readFileSync("app/api/quota/equivalent/route.ts", "utf8"),
        homePageSrc,
        readFileSync("app/_components/subscription-collapsible.tsx", "utf8"),
        readFileSync("app/_components/subscription-card.tsx", "utf8")
      ].join("\n");
      expect(addedSources).not.toContain("unstable_cache(");
    });

    it("applies DB ModelPrice overlay, enforces 120s TTL + tenant isolation, and decouples heartbeats/budgets/timezone from cache invalidation", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));

      // Custom model only priced via DB overlay
      mocks.findManyPrices.mockResolvedValue([
        {
          modelKey: "custom-codex-model",
          input: 1,
          cacheRead: 0.1,
          cacheWrite: 1,
          output: 10
        }
      ]);

      let priceMultiplier = 1;
      mocks.queryRaw.mockImplementation(async (sql: unknown, ...params: unknown[]) => {
        const text = Array.isArray(sql)
          ? sql.join(" ")
          : Array.isArray((sql as { strings?: string[] })?.strings)
            ? (sql as { strings: string[] }).strings.join(" ")
            : "";
        if (text.includes("WITH windowed AS")) {
          const requestedUserId = params[0];
          if (requestedUserId === "tenant-b") return [];
          return [
            {
              provider: "codex-chatgpt",
              accountKey: "acct-1",
              windowKey: "rate_limit_secondary",
              utilization: "0.0000",
              resetsAt: new Date("2026-12-10T00:00:00.000Z"),
              capturedAt: new Date("2026-12-03T00:00:00.000Z"),
              capturedBy: "dev-1",
              rawJson: { limit_window_seconds: 604_800 }
            },
            {
              provider: "codex-chatgpt",
              accountKey: "acct-1",
              windowKey: "rate_limit_secondary",
              utilization: "0.5000",
              resetsAt: new Date("2026-12-10T00:00:00.000Z"),
              capturedAt: new Date("2026-12-07T00:00:00.000Z"),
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
              model: "custom-codex-model",
              inputTokens: 0n,
              cachedInputTokens: 0n,
              cacheWriteTokens: 0n,
              outputTokens: BigInt(10_000_000 * priceMultiplier)
            }
          ];
        }
        return [];
      });

      const tenantA1 = await getSubscriptionEquivalentMonthly("tenant-a");
      const tenantB1 = await getSubscriptionEquivalentMonthly("tenant-b");
      expect(tenantA1.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(100);
      expect(tenantB1.byProvider).toEqual({});

      // Routine heartbeat / device rename / budgets / timezone invalidation must NOT bust cache
      priceMultiplier = 2;
      invalidateUserDevicesCache("tenant-a");
      invalidateUserDeviceNamesCache("tenant-a");
      invalidateUserBudgetsCache("tenant-a");
      invalidateUserTimezoneCache("tenant-a");
      const tenantACached = await getSubscriptionEquivalentMonthly("tenant-a");
      expect(tenantACached.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(100);

      // Advance 119.9s: still fresh
      vi.advanceTimersByTime(119_900);
      const stillFresh = await getSubscriptionEquivalentMonthly("tenant-a");
      expect(stillFresh.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(100);

      // Advance past 120s TTL: recomputes immediately (no SWR)
      vi.advanceTimersByTime(200);
      const expiredRecomputed = await getSubscriptionEquivalentMonthly("tenant-a");
      expect(expiredRecomputed.byProvider["codex-chatgpt"]?.observedCostUsd).toBeCloseTo(200);

      // Quota, Usage, and ModelPrices tags bust synchronously
      priceMultiplier = 3;
      invalidateUserUsageCache("tenant-a");
      expect(
        (await getSubscriptionEquivalentMonthly("tenant-a")).byProvider["codex-chatgpt"]?.observedCostUsd
      ).toBeCloseTo(300);

      priceMultiplier = 4;
      invalidateUserQuotaCache("tenant-a");
      expect(
        (await getSubscriptionEquivalentMonthly("tenant-a")).byProvider["codex-chatgpt"]?.observedCostUsd
      ).toBeCloseTo(400);

      priceMultiplier = 5;
      invalidateModelPricesCache();
      expect(
        (await getSubscriptionEquivalentMonthly("tenant-a")).byProvider["codex-chatgpt"]?.observedCostUsd
      ).toBeCloseTo(500);
    });

    it("rejects unauthenticated requests via requireSession() and never leaks another tenant", async () => {
      mocks.requireSession.mockRejectedValueOnce(new Error("NEXT_REDIRECT:/login"));
      await expect(
        equivalentGet(new NextRequest("http://localhost/api/quota/equivalent"))
      ).rejects.toThrow("NEXT_REDIRECT:/login");
      expect(mocks.queryRaw).not.toHaveBeenCalled();

      mocks.requireSession.mockResolvedValueOnce({ user: { id: "tenant-only" } });
      mocks.queryRaw.mockResolvedValueOnce([]);
      const res = await equivalentGet(new NextRequest("http://localhost/api/quota/equivalent"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as SubscriptionEquivalentSummary;
      expect(body.byProvider).toEqual({});
      expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  describe("5. UI XSS escaping, NaN/Infinity guards, backward compatibility & i18n symmetry", () => {
    it("keeps en and zh-CN subscription.equivalent.* keys and placeholder parameters 100% symmetric", () => {
      const en = JSON.parse(readFileSync("messages/en.json", "utf8")) as {
        subscription: { equivalent: Record<string, unknown> };
      };
      const zh = JSON.parse(readFileSync("messages/zh-CN.json", "utf8")) as {
        subscription: { equivalent: Record<string, unknown> };
      };

      const enLeafs = collectLeafKeysAndPlaceholders(en.subscription.equivalent);
      const zhLeafs = collectLeafKeysAndPlaceholders(zh.subscription.equivalent);

      expect(Array.from(enLeafs.keys()).sort()).toEqual(Array.from(zhLeafs.keys()).sort());
      for (const [key, placeholders] of enLeafs) {
        expect(zhLeafs.get(key), `Placeholder mismatch for subscription.equivalent.${key}`).toEqual(
          placeholders
        );
      }
    });

    it("escapes XSS payloads in plan labels and safely handles NaN/Infinity/non-positive USD values", async () => {
      expect(formatEquivalentMonthlyUsd(Number.NaN)).toBe("—");
      expect(formatEquivalentMonthlyUsd(Number.POSITIVE_INFINITY)).toBe("—");
      expect(formatEquivalentMonthlyUsd(0)).toBe("—");
      expect(formatEquivalentMonthlyUsd(-42)).toBe("—");

      expect(
        summarizeEquivalentMonthlyTotals({}).totalEquivalentMonthlyUsd
      ).toBeNull();

      const en = JSON.parse(readFileSync("messages/en.json", "utf8"));
      mocks.getLocale.mockResolvedValue("en");
      mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
      mocks.getTranslations.mockResolvedValue(
        createTranslator({
          locale: "en",
          messages: en,
          onError: (err) => {
            throw err;
          }
        })
      );

      const snapshot: QuotaLatestProvider = {
        accountKey: "acct-xss",
        capturedAt: NOW_ISO,
        capturedBy: null,
        windows: [
          {
            windowKey: "rate_limit_secondary",
            capturedAt: NOW_ISO,
            utilization: 0.4,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: "2026-12-10T00:00:00.000Z",
            rawJson: { limit_window_seconds: 604_800 }
          }
        ]
      };
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: {},
        accountsByProvider: { "codex-chatgpt": [snapshot] }
      });

      const html = renderToStaticMarkup(
        await SubscriptionCard({
          userId: "user-xss",
          equivalentMonthly: {
            computedAt: NOW_ISO,
            lookbackDays: 30,
            byProvider: {
              "codex-chatgpt": {
                provider: "codex-chatgpt",
                accountKey: "acct-xss",
                source: "codex",
                status: "ok",
                equivalentMonthlyUsd: 500,
                observedCostUsd: 100,
                observedMonthShare: 0.2,
                observedWindowUnits: 0.85,
                cycleCount: 1,
                windowKey: "rate_limit_secondary",
                windowSeconds: 604_800,
                unpricedTokens: 0,
                totalTokens: 100_000,
                unattributedTokens: 0,
                confidence: "medium",
                pools: [],
                partialPools: false,
                multiAccountCaveat: false,
                deviceScoped: false,
                planChangedWithinLookback: true,
                currentPlanLabel: '<script>alert("xss")</script>',
                usedShortWindowFallback: false,
                grokProductBasis: null
              }
            },
            totals: {
              totalEquivalentMonthlyUsd: Number.NaN,
              includedProviderCount: 1,
              activeProviderCount: 1,
              hasPartialEstimate: false
            }
          }
        })
      );

      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
      expect(html).not.toContain("data-summary-equivalent-total");
      expect(html.match(/<details\b/g)).toBeNull();
      expect(html.match(/shadow-3xl/g)).toHaveLength(1);
    });
  });
});
