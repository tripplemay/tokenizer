import { describe, expect, it } from "vitest";
import {
  classifyAntigravityModel,
  classifyAntigravityWindowKey,
  combineProviderEquivalentEstimate,
  computePoolEquivalentEstimate,
  detectMultiAccountAttribution,
  EQUIVALENT_MONTH_SECONDS,
  EQUIVALENT_PROVIDER_ORDER,
  EQUIVALENT_PROVIDER_SPECS,
  extractGrokProductUtilization,
  extractQuotaWindowSeconds,
  findEarliestPriorCheckWindowStartMs,
  formatEquivalentMonthlyUsd,
  getAntigravityWindowOrderForPool,
  resolveCurrentPlanCutoff,
  selectPoolCandidateIntervals,
  selectPrimaryAccountKey,
  summarizeEquivalentMonthlyTotals,
  type IntervalUsageAggregate,
  type QuotaHistoryPoint
} from "@/shared/subscription-equivalent";

const NOW_ISO = "2026-12-08T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const LOOKBACK_START_MS = NOW_MS - 30 * 86_400_000;

function point(overrides: Partial<QuotaHistoryPoint>): QuotaHistoryPoint {
  return {
    provider: "codex-chatgpt",
    accountKey: "acct-1",
    windowKey: "rate_limit_secondary",
    utilization: 0.25,
    resetsAt: "2026-12-10T00:00:00.000Z",
    capturedAt: "2026-12-07T12:00:00.000Z",
    capturedBy: "dev-1",
    rawJson: { limit_window_seconds: 604_800 },
    ...overrides
  };
}

describe("subscription-equivalent pure estimation kernel (F001)", () => {
  it("extracts valid window durations and rejects invalid or missing metadata", () => {
    expect(extractQuotaWindowSeconds({ limit_window_seconds: 604_800 })).toBe(604_800);
    expect(extractQuotaWindowSeconds({ window_minutes: 300 })).toBe(18_000);
    expect(extractQuotaWindowSeconds({ limit_window_seconds: 0 })).toBeNull();
    expect(extractQuotaWindowSeconds({ limit_window_seconds: 12.5 })).toBeNull();
    expect(extractQuotaWindowSeconds({})).toBeNull();
    expect(extractQuotaWindowSeconds(null)).toBeNull();
  });

  it("extracts GrokBuild product share case-insensitively and ignores invalid percentages", () => {
    expect(
      extractGrokProductUtilization({
        products: [
          { product: "GrokChat", usagePercent: 10 },
          { product: "GrokBuild", usagePercent: 18.5 }
        ]
      })
    ).toBeCloseTo(0.185);
    expect(
      extractGrokProductUtilization({
        products: [{ product: "grok-build", usagePercent: 22 }]
      })
    ).toBeCloseTo(0.22);
    expect(
      extractGrokProductUtilization({
        products: [{ product: "GrokBuild", usagePercent: 120 }]
      })
    ).toBeNull();
    expect(extractGrokProductUtilization({ products: [{ product: "GrokChat", usagePercent: 8 }] })).toBeNull();
  });

  it("classifies Antigravity model names and quota windows into gemini vs thirdParty pools", () => {
    expect(classifyAntigravityModel("gemini-3.1-pro-preview")).toBe("gemini");
    expect(classifyAntigravityModel("google/gemini-4-neon-xhigh")).toBe("gemini");
    expect(classifyAntigravityModel("models/GEMINI-2.5")).toBe("gemini");
    expect(classifyAntigravityModel("claude-opus-4-6")).toBe("thirdParty");
    expect(classifyAntigravityModel("gpt-5.4")).toBe("thirdParty");
    expect(classifyAntigravityModel(null)).toBeNull();
    expect(classifyAntigravityModel("   ")).toBeNull();

    expect(classifyAntigravityWindowKey({ windowKey: "gemini-weekly", rawJson: { group: "Gemini Models" } })).toBe(
      "gemini"
    );
    expect(
      classifyAntigravityWindowKey({ windowKey: "3p-5h", rawJson: { group: "Claude and GPT models" } })
    ).toBe("thirdParty");
    expect(classifyAntigravityWindowKey({ windowKey: "3p-weekly", rawJson: null })).toBe("thirdParty");
  });

  it("computes multi-cycle ratio ΣC ÷ Σm for Codex weekly window with high confidence", () => {
    // Cycle 1: 7d window, 60% used ($180); Cycle 2: 7d window, 50% used ($150)
    // Total month share = 1.10 * (604800 / 2592000) = 1.10 * 7 / 30 = 0.256666... >= 0.25 (high!)
    // Equivalent = 330 / (1.10 * 7 / 30) = 9000 / 7 = $1,285.714...
    const pointsByWindow = new Map<string, QuotaHistoryPoint[]>([
      [
        "rate_limit_secondary",
        [
          point({ resetsAt: "2026-11-28T00:00:00.000Z", capturedAt: "2026-11-21T01:00:00.000Z", utilization: 0 }),
          point({ resetsAt: "2026-11-28T00:00:00.000Z", capturedAt: "2026-11-27T12:00:00.000Z", utilization: 0.6 }),
          point({ resetsAt: "2026-12-05T00:00:00.000Z", capturedAt: "2026-11-28T01:00:00.000Z", utilization: 0 }),
          point({ resetsAt: "2026-12-05T00:00:00.000Z", capturedAt: "2026-12-04T20:00:00.000Z", utilization: 0.5 })
        ]
      ]
    ]);

    const candidate = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow,
      candidateWindowOrder: ["rate_limit_secondary", "rate_limit_primary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });

    expect(candidate.windowKey).toBe("rate_limit_secondary");
    expect(candidate.intervals).toHaveLength(2);
    expect(candidate.observedWindowUnits).toBeCloseTo(1.1);

    const usageByIntervalId = new Map<string, IntervalUsageAggregate>([
      [candidate.intervals[0].intervalId, { costUsd: 180, unpricedTokens: 0, totalTokens: 100_000, unattributedTokens: 0 }],
      [candidate.intervals[1].intervalId, { costUsd: 150, unpricedTokens: 0, totalTokens: 90_000, unattributedTokens: 0 }]
    ]);

    const pool = computePoolEquivalentEstimate({
      candidate,
      usageByIntervalId,
      multiAccountCaveat: false
    });

    expect(pool.status).toBe("ok");
    expect(pool.cycleCount).toBe(2);
    expect(pool.confidence).toBe("high");
    expect(pool.observedMonthShare).toBeCloseTo((1.1 * 604_800) / EQUIVALENT_MONTH_SECONDS);
    expect(pool.equivalentMonthlyUsd).toBeCloseTo(9000 / 7, 4);
    expect(formatEquivalentMonthlyUsd(pool.equivalentMonthlyUsd)).toBe("$1,286");
  });

  it("handles weekly-only rate_limit_primary fallback and marks 5h short-window fallback as low confidence", () => {
    const weeklyPrimary = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: new Map([
        [
          "rate_limit_primary",
          [
            point({ windowKey: "rate_limit_primary", resetsAt: "2026-12-07T00:00:00.000Z", capturedAt: "2026-12-01T00:00:00.000Z", utilization: 0 }),
            point({ windowKey: "rate_limit_primary", resetsAt: "2026-12-07T00:00:00.000Z", capturedAt: "2026-12-06T12:00:00.000Z", utilization: 0.5 })
          ]
        ]
      ]),
      candidateWindowOrder: ["rate_limit_secondary", "rate_limit_primary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });
    expect(weeklyPrimary.windowKey).toBe("rate_limit_primary");
    expect(weeklyPrimary.windowSeconds).toBe(604_800);

    const fiveHour = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: new Map([
        [
          "rate_limit_primary",
          [
            point({
              windowKey: "rate_limit_primary",
              resetsAt: "2026-12-07T15:00:00.000Z",
              capturedAt: "2026-12-07T10:05:00.000Z",
              utilization: 0,
              rawJson: { limit_window_seconds: 18_000 }
            }),
            point({
              windowKey: "rate_limit_primary",
              resetsAt: "2026-12-07T15:00:00.000Z",
              capturedAt: "2026-12-07T14:00:00.000Z",
              utilization: 0.8,
              rawJson: { limit_window_seconds: 18_000 }
            })
          ]
        ]
      ]),
      candidateWindowOrder: ["rate_limit_secondary", "rate_limit_primary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });

    const pool = computePoolEquivalentEstimate({
      candidate: fiveHour,
      usageByIntervalId: new Map([
        [fiveHour.intervals[0].intervalId, { costUsd: 5, unpricedTokens: 0, totalTokens: 50_000, unattributedTokens: 0 }]
      ]),
      multiAccountCaveat: false
    });
    expect(pool.status).toBe("ok");
    expect(pool.usedShortWindowFallback).toBe(true);
    expect(pool.confidence).toBe("low");
  });

  it("groups reset jitter within ±2m, splits non-monotonic drops, and caps at first saturation >= 99.9%", () => {
    const candidate = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: new Map([
        [
          "rate_limit_secondary",
          [
            // Slight reset jitter +90s stays same cycle
            point({ resetsAt: "2026-12-07T00:00:00.000Z", capturedAt: "2026-12-01T00:00:00.000Z", utilization: 0 }),
            point({ resetsAt: "2026-12-07T00:01:30.000Z", capturedAt: "2026-12-02T00:00:00.000Z", utilization: 0.35 }),
            // Rolling drop (0.35 -> 0.25) splits into monotonic sub-segment 2
            point({ resetsAt: "2026-12-07T00:01:30.000Z", capturedAt: "2026-12-03T00:00:00.000Z", utilization: 0.25 }),
            // Saturation at 0.999 truncates subsequent 1.0 snapshot!
            point({ resetsAt: "2026-12-07T00:01:30.000Z", capturedAt: "2026-12-04T00:00:00.000Z", utilization: 0.999 }),
            point({ resetsAt: "2026-12-07T00:01:30.000Z", capturedAt: "2026-12-05T00:00:00.000Z", utilization: 1.0 })
          ]
        ]
      ]),
      candidateWindowOrder: ["rate_limit_secondary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });

    expect(candidate.intervals).toHaveLength(2);
    expect(candidate.intervals[0].quotaDelta).toBeCloseTo(0.35);
    expect(candidate.intervals[0].endAtIso).toBe("2026-12-02T00:00:00.000Z");
    expect(candidate.intervals[1].quotaDelta).toBeCloseTo(0.999 - 0.25);
    expect(candidate.intervals[1].startAtIso).toBe("2026-12-03T00:00:00.000Z");
    expect(candidate.intervals[1].endAtIso).toBe("2026-12-04T00:00:00.000Z");
    expect(candidate.intervals[1].anchorMode).toBe("delta_only");
  });

  it("uses dual-anchor: delta-only for brand-new mid-cycle install vs full-cycle when prior history exists", () => {
    const midCyclePts = new Map([
      [
        "rate_limit_secondary",
        [
          point({ resetsAt: "2026-12-07T00:00:00.000Z", capturedAt: "2026-12-05T00:00:00.000Z", utilization: 0.6 }),
          point({ resetsAt: "2026-12-07T00:00:00.000Z", capturedAt: "2026-12-06T00:00:00.000Z", utilization: 0.72 })
        ]
      ]
    ]);

    const freshInstall = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: midCyclePts,
      candidateWindowOrder: ["rate_limit_secondary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS,
      hasPriorBeforeWindowStart: () => false
    });
    expect(freshInstall.intervals[0].anchorMode).toBe("delta_only");
    expect(freshInstall.intervals[0].startAtIso).toBe("2026-12-05T00:00:00.000Z");
    expect(freshInstall.intervals[0].quotaDelta).toBeCloseTo(0.12);

    const singleResetSnap = new Map([
      [
        "rate_limit_secondary",
        [point({ resetsAt: "2026-12-07T00:00:00.000Z", capturedAt: "2026-12-05T00:00:00.000Z", utilization: 0.12 })]
      ]
    ]);
    const established = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: singleResetSnap,
      candidateWindowOrder: ["rate_limit_secondary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS,
      hasPriorBeforeWindowStart: () => true
    });
    expect(established.intervals[0].anchorMode).toBe("full_cycle");
    expect(established.intervals[0].startAtIso).toBe("2026-11-30T00:00:00.000Z");
    expect(established.intervals[0].quotaDelta).toBeCloseTo(0.12);
  });

  it("cuts off pre-upgrade cycles when plan changes within the 30-day lookback", () => {
    const planResult = resolveCurrentPlanCutoff(
      [
        { capturedAt: "2026-11-20T00:00:00.000Z", rawJson: { label: "plus" } },
        { capturedAt: "2026-12-01T00:00:00.000Z", rawJson: { label: "pro" } },
        { capturedAt: "2026-12-06T00:00:00.000Z", rawJson: { label: "pro" } }
      ],
      LOOKBACK_START_MS,
      NOW_MS
    );
    expect(planResult).toEqual({
      planChangedWithinLookback: true,
      currentPlanLabel: "pro",
      planCutoffMs: Date.parse("2026-12-01T00:00:00.000Z")
    });

    const candidate = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: new Map([
        [
          "rate_limit_secondary",
          [
            point({ resetsAt: "2026-11-27T00:00:00.000Z", capturedAt: "2026-11-21T00:00:00.000Z", utilization: 0 }),
            point({ resetsAt: "2026-11-27T00:00:00.000Z", capturedAt: "2026-11-26T00:00:00.000Z", utilization: 0.9 }),
            point({ resetsAt: "2026-12-06T00:00:00.000Z", capturedAt: "2026-12-02T00:00:00.000Z", utilization: 0 }),
            point({ resetsAt: "2026-12-06T00:00:00.000Z", capturedAt: "2026-12-05T00:00:00.000Z", utilization: 0.4 })
          ]
        ]
      ]),
      candidateWindowOrder: ["rate_limit_secondary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: planResult.planCutoffMs,
      nowMs: NOW_MS
    });

    expect(candidate.intervals).toHaveLength(1);
    expect(candidate.intervals[0].quotaDelta).toBeCloseTo(0.4);
  });

  it("refines Grok Build using GrokBuild product share when available and falls back to total_pool otherwise", () => {
    const refined = selectPoolCandidateIntervals({
      provider: "grok-build",
      poolKey: "default",
      accountKey: "grok-1",
      pointsByWindow: new Map([
        [
          "credits_pool",
          [
            point({
              provider: "grok-build",
              accountKey: "grok-1",
              windowKey: "credits_pool",
              utilization: 0.1,
              resetsAt: "2026-12-10T00:00:00.000Z",
              capturedAt: "2026-12-01T00:00:00.000Z",
              rawJson: {
                limit_window_seconds: 2_592_000,
                products: [
                  { product: "GrokBuild", usagePercent: 0 },
                  { product: "GrokChat", usagePercent: 10 }
                ]
              }
            }),
            point({
              provider: "grok-build",
              accountKey: "grok-1",
              windowKey: "credits_pool",
              utilization: 0.5,
              resetsAt: "2026-12-10T00:00:00.000Z",
              capturedAt: "2026-12-06T00:00:00.000Z",
              rawJson: {
                limit_window_seconds: 2_592_000,
                products: [
                  { product: "GrokBuild", usagePercent: 20 },
                  { product: "GrokChat", usagePercent: 30 }
                ]
              }
            })
          ]
        ]
      ]),
      candidateWindowOrder: ["credits_pool"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });

    expect(refined.intervals).toHaveLength(1);
    expect(refined.intervals[0].grokProductBasis).toBe("GrokBuild");
    expect(refined.intervals[0].quotaDelta).toBeCloseTo(0.2);

    const poolEst = computePoolEquivalentEstimate({
      candidate: refined,
      usageByIntervalId: new Map([
        [refined.intervals[0].intervalId, { costUsd: 60, unpricedTokens: 0, totalTokens: 10_000, unattributedTokens: 0 }]
      ]),
      multiAccountCaveat: false
    });
    expect(poolEst.equivalentMonthlyUsd).toBeCloseTo(300);
    expect(poolEst.grokProductBasis).toBe("GrokBuild");

    const fallback = selectPoolCandidateIntervals({
      provider: "grok-build",
      poolKey: "default",
      accountKey: "grok-1",
      pointsByWindow: new Map([
        [
          "credits_pool",
          [
            point({
              provider: "grok-build",
              accountKey: "grok-1",
              windowKey: "credits_pool",
              utilization: 0,
              resetsAt: "2026-12-10T00:00:00.000Z",
              capturedAt: "2026-12-01T00:00:00.000Z",
              rawJson: { limit_window_seconds: 2_592_000 }
            }),
            point({
              provider: "grok-build",
              accountKey: "grok-1",
              windowKey: "credits_pool",
              utilization: 0.4,
              resetsAt: "2026-12-10T00:00:00.000Z",
              capturedAt: "2026-12-06T00:00:00.000Z",
              rawJson: { limit_window_seconds: 2_592_000 }
            })
          ]
        ]
      ]),
      candidateWindowOrder: ["credits_pool"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });
    expect(fallback.intervals[0].grokProductBasis).toBe("total_pool");
  });

  it("handles Cursor 31-day billing cycles and Antigravity dual-pool combination & partialPools", () => {
    // Cursor 31-day cycle: 2,678,400s
    const cursorCand = selectPoolCandidateIntervals({
      provider: "cursor",
      poolKey: "default",
      accountKey: "cur@example.com",
      pointsByWindow: new Map([
        [
          "plan_included",
          [
            point({
              provider: "cursor",
              accountKey: "cur@example.com",
              windowKey: "plan_included",
              utilization: 0,
              resetsAt: "2026-12-20T00:00:00.000Z",
              capturedAt: "2026-11-19T01:00:00.000Z",
              rawJson: { limit_window_seconds: 2_678_400 }
            }),
            point({
              provider: "cursor",
              accountKey: "cur@example.com",
              windowKey: "plan_included",
              utilization: 0.5,
              resetsAt: "2026-12-20T00:00:00.000Z",
              capturedAt: "2026-12-06T00:00:00.000Z",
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
      candidate: cursorCand,
      usageByIntervalId: new Map([
        [cursorCand.intervals[0].intervalId, { costUsd: 31, unpricedTokens: 0, totalTokens: 50_000, unattributedTokens: 0 }]
      ]),
      multiAccountCaveat: false
    });
    // 0.5 * (31/30) = 31/60; $31 / (31/60) = $60/mo
    expect(cursorPool.equivalentMonthlyUsd).toBeCloseTo(60);

    // Antigravity dual-pool: Gemini ok ($1200) + thirdParty insufficient_sample -> partialPools = true
    const geminiPool = {
      poolKey: "gemini" as const,
      status: "ok" as const,
      equivalentMonthlyUsd: 1200,
      observedCostUsd: 280,
      observedMonthShare: 7 / 30,
      observedWindowUnits: 1.0,
      cycleCount: 1,
      windowKey: "gemini-weekly",
      windowSeconds: 604_800,
      unpricedTokens: 0,
      totalTokens: 100_000,
      unattributedTokens: 0,
      confidence: "medium" as const,
      usedShortWindowFallback: false,
      grokProductBasis: null
    };
    const thirdPartyPool = {
      poolKey: "thirdParty" as const,
      status: "insufficient_sample" as const,
      equivalentMonthlyUsd: null,
      observedCostUsd: 0,
      observedMonthShare: 0,
      observedWindowUnits: 0.02,
      cycleCount: 0,
      windowKey: "3p-weekly",
      windowSeconds: 604_800,
      unpricedTokens: 0,
      totalTokens: 0,
      unattributedTokens: 0,
      confidence: null,
      usedShortWindowFallback: false,
      grokProductBasis: null
    };
    const combined = combineProviderEquivalentEstimate({
      provider: "antigravity",
      accountKey: "inst-1",
      source: "antigravity",
      pools: [geminiPool, thirdPartyPool],
      multiAccountCaveat: false,
      deviceScoped: false,
      planChangedWithinLookback: false,
      currentPlanLabel: null
    });
    expect(combined.status).toBe("ok");
    expect(combined.equivalentMonthlyUsd).toBe(1200);
    expect(combined.partialPools).toBe(true);
    expect(combined.confidence).toBe("medium");

    const agPts: QuotaHistoryPoint[] = [
      point({ provider: "antigravity", windowKey: "gemini-5h", rawJson: { group: "Gemini Models", limit_window_seconds: 18_000 } }),
      point({ provider: "antigravity", windowKey: "gemini-weekly", rawJson: { group: "Gemini Models", limit_window_seconds: 604_800 } })
    ];
    expect(getAntigravityWindowOrderForPool(agPts, "gemini", NOW_MS)).toEqual(["gemini-weekly", "gemini-5h"]);
  });

  it("fails closed on insufficient_sample, no_usage_events, unpriced_only, and missing_window_duration", () => {
    const emptyUsage = new Map<string, IntervalUsageAggregate>();

    // < 5% observed
    const smallSample = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: new Map([
        [
          "rate_limit_secondary",
          [
            point({ utilization: 0, capturedAt: "2026-12-05T00:00:00.000Z" }),
            point({ utilization: 0.03, capturedAt: "2026-12-06T00:00:00.000Z" })
          ]
        ]
      ]),
      candidateWindowOrder: ["rate_limit_secondary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });
    expect(
      computePoolEquivalentEstimate({ candidate: smallSample, usageByIntervalId: emptyUsage, multiAccountCaveat: false })
        .status
    ).toBe("insufficient_sample");

    // >= 5% observed but zero usage events
    const validSample = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: new Map([
        [
          "rate_limit_secondary",
          [
            point({ utilization: 0, capturedAt: "2026-12-05T00:00:00.000Z" }),
            point({ utilization: 0.3, capturedAt: "2026-12-06T00:00:00.000Z" })
          ]
        ]
      ]),
      candidateWindowOrder: ["rate_limit_secondary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });
    expect(
      computePoolEquivalentEstimate({ candidate: validSample, usageByIntervalId: emptyUsage, multiAccountCaveat: false })
        .status
    ).toBe("no_usage_events");

    // All unpriced tokens -> unpriced_only
    expect(
      computePoolEquivalentEstimate({
        candidate: validSample,
        usageByIntervalId: new Map([
          [validSample.intervals[0].intervalId, { costUsd: 0, unpricedTokens: 12_000, totalTokens: 12_000, unattributedTokens: 0 }]
        ]),
        multiAccountCaveat: false
      }).status
    ).toBe("unpriced_only");

    // Missing duration metadata -> missing_window_duration
    const missingDur = selectPoolCandidateIntervals({
      provider: "codex-chatgpt",
      poolKey: "default",
      accountKey: "acct-1",
      pointsByWindow: new Map([
        [
          "rate_limit_secondary",
          [
            point({ utilization: 0, capturedAt: "2026-12-05T00:00:00.000Z", rawJson: {} }),
            point({ utilization: 0.3, capturedAt: "2026-12-06T00:00:00.000Z", rawJson: {} })
          ]
        ]
      ]),
      candidateWindowOrder: ["rate_limit_secondary"],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });
    expect(
      computePoolEquivalentEstimate({ candidate: missingDur, usageByIntervalId: emptyUsage, multiAccountCaveat: false })
        .status
    ).toBe("missing_window_duration");
  });

  it("isolates disjoint multi-account devices and flags shared-device parallel accounts as low confidence", () => {
    const primaryIntervals = [
      {
        intervalId: "codex-chatgpt:default:rate_limit_secondary:0:0",
        provider: "codex-chatgpt" as const,
        poolKey: "default" as const,
        source: "codex",
        accountKey: "acct-1",
        windowKey: "rate_limit_secondary",
        windowSeconds: 604_800,
        startAtIso: "2026-12-01T00:00:00.000Z",
        endAtIso: "2026-12-06T00:00:00.000Z",
        quotaDelta: 0.4,
        monthQuotaShare: (0.4 * 604_800) / EQUIVALENT_MONTH_SECONDS,
        deviceIds: null,
        anchorMode: "full_cycle" as const,
        grokProductBasis: null
      }
    ];

    const disjoint = detectMultiAccountAttribution({
      provider: "codex-chatgpt",
      primaryAccountKey: "acct-1",
      primaryIntervals,
      allProviderPoints: [
        point({ accountKey: "acct-1", capturedBy: "dev-1", utilization: 0, capturedAt: "2026-12-01T00:00:00.000Z" }),
        point({ accountKey: "acct-1", capturedBy: "dev-1", utilization: 0.4, capturedAt: "2026-12-06T00:00:00.000Z" }),
        point({ accountKey: "acct-2", capturedBy: "dev-2", utilization: 0, capturedAt: "2026-12-02T00:00:00.000Z" }),
        point({ accountKey: "acct-2", capturedBy: "dev-2", utilization: 0.25, capturedAt: "2026-12-05T00:00:00.000Z" })
      ],
      lookbackStartMs: LOOKBACK_START_MS,
      nowMs: NOW_MS
    });
    expect(disjoint).toEqual({ mode: "device_scoped", deviceIds: ["dev-1"], caveat: false });

    const shared = detectMultiAccountAttribution({
      provider: "codex-chatgpt",
      primaryAccountKey: "acct-1",
      primaryIntervals,
      allProviderPoints: [
        point({ accountKey: "acct-1", capturedBy: "dev-1", utilization: 0, capturedAt: "2026-12-01T00:00:00.000Z" }),
        point({ accountKey: "acct-1", capturedBy: "dev-1", utilization: 0.4, capturedAt: "2026-12-06T00:00:00.000Z" }),
        point({ accountKey: "acct-2", capturedBy: "dev-1", utilization: 0, capturedAt: "2026-12-02T00:00:00.000Z" }),
        point({ accountKey: "acct-2", capturedBy: "dev-1", utilization: 0.25, capturedAt: "2026-12-05T00:00:00.000Z" })
      ],
      lookbackStartMs: LOOKBACK_START_MS,
      nowMs: NOW_MS
    });
    expect(shared).toEqual({ mode: "all_devices", deviceIds: null, caveat: true });
  });

  it("summarizes totals and formats USD values safely", () => {
    expect(formatEquivalentMonthlyUsd(null)).toBe("—");
    expect(formatEquivalentMonthlyUsd(NaN)).toBe("—");
    expect(formatEquivalentMonthlyUsd(0)).toBe("—");
    expect(formatEquivalentMonthlyUsd(45.5)).toBe("$45.50");
    expect(formatEquivalentMonthlyUsd(1371.4)).toBe("$1,371");

    expect(selectPrimaryAccountKey([point({ accountKey: "b", capturedAt: "2026-12-07T00:00:00.000Z" }), point({ accountKey: "a", capturedAt: "2026-12-07T00:00:00.000Z" })], NOW_MS)).toBe("a");

    const totals = summarizeEquivalentMonthlyTotals({
      "codex-chatgpt": combineProviderEquivalentEstimate({
        provider: "codex-chatgpt",
        accountKey: "a1",
        source: "codex",
        pools: [
          {
            poolKey: "default",
            status: "ok",
            equivalentMonthlyUsd: 1000,
            observedCostUsd: 200,
            observedMonthShare: 0.2,
            observedWindowUnits: 0.85,
            cycleCount: 1,
            windowKey: "rate_limit_secondary",
            windowSeconds: 604_800,
            unpricedTokens: 0,
            totalTokens: 1000,
            unattributedTokens: 0,
            confidence: "medium",
            usedShortWindowFallback: false,
            grokProductBasis: null
          }
        ],
        multiAccountCaveat: false,
        deviceScoped: false,
        planChangedWithinLookback: false,
        currentPlanLabel: null
      }),
      cursor: combineProviderEquivalentEstimate({
        provider: "cursor",
        accountKey: "c1",
        source: "cursor",
        pools: [
          {
            poolKey: "default",
            status: "no_usage_events",
            equivalentMonthlyUsd: null,
            observedCostUsd: 0,
            observedMonthShare: 0.3,
            observedWindowUnits: 0.3,
            cycleCount: 1,
            windowKey: "plan_included",
            windowSeconds: 2_592_000,
            unpricedTokens: 0,
            totalTokens: 0,
            unattributedTokens: 0,
            confidence: null,
            usedShortWindowFallback: false,
            grokProductBasis: null
          }
        ],
        multiAccountCaveat: false,
        deviceScoped: false,
        planChangedWithinLookback: false,
        currentPlanLabel: null
      })
    });
      expect(totals).toEqual({
      totalEquivalentMonthlyUsd: 1000,
      includedProviderCount: 1,
      activeProviderCount: 2,
      hasPartialEstimate: true
    });
  });

  it("findEarliestPriorCheckWindowStartMs skips zero-anchor cycles and detects single-snapshot secondary windowStart", () => {
    const zeroOnly = new Map<string, QuotaHistoryPoint[]>([
      [
        "rate_limit_secondary",
        [
          point({
            resetsAt: "2026-12-10T00:00:00.000Z",
            capturedAt: "2026-12-05T00:00:00.000Z",
            utilization: 0.004
          }),
          point({
            resetsAt: "2026-12-10T00:00:00.000Z",
            capturedAt: "2026-12-07T00:00:00.000Z",
            utilization: 0.4
          })
        ]
      ]
    ]);
    expect(
      findEarliestPriorCheckWindowStartMs({
        pointsByWindow: zeroOnly,
        candidateWindowKeys: ["rate_limit_secondary", "rate_limit_primary"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS,
        minObservedCapturedAtMs: Date.parse("2026-12-05T00:00:00.000Z")
      })
    ).toBeNull();

    const singleSecondaryWithPrimary = new Map<string, QuotaHistoryPoint[]>([
      [
        "rate_limit_secondary",
        [
          point({
            windowKey: "rate_limit_secondary",
            resetsAt: "2026-12-10T00:00:00.000Z",
            capturedAt: "2026-12-06T00:00:00.000Z",
            utilization: 0.25,
            rawJson: { limit_window_seconds: 604_800 }
          })
        ]
      ],
      [
        "rate_limit_primary",
        [
          point({
            windowKey: "rate_limit_primary",
            resetsAt: "2026-12-07T15:00:00.000Z",
            capturedAt: "2026-12-07T10:05:00.000Z",
            utilization: 0,
            rawJson: { limit_window_seconds: 18_000 }
          }),
          point({
            windowKey: "rate_limit_primary",
            resetsAt: "2026-12-07T15:00:00.000Z",
            capturedAt: "2026-12-07T14:00:00.000Z",
            utilization: 0.5,
            rawJson: { limit_window_seconds: 18_000 }
          })
        ]
      ]
    ]);

    expect(
      findEarliestPriorCheckWindowStartMs({
        pointsByWindow: singleSecondaryWithPrimary,
        candidateWindowKeys: ["rate_limit_secondary", "rate_limit_primary"],
        lookbackStartMs: LOOKBACK_START_MS,
        planCutoffMs: null,
        nowMs: NOW_MS,
        minObservedCapturedAtMs: Date.parse("2026-12-06T00:00:00.000Z")
      })
    ).toBe(Date.parse("2026-12-03T00:00:00.000Z"));
  });

  it("configures kimi-code mapped to source 'kimicode' and prefers limit_month_code down to limit_5h", () => {
    const spec = EQUIVALENT_PROVIDER_SPECS["kimi-code"];
    expect(EQUIVALENT_PROVIDER_ORDER).toContain("kimi-code");
    expect(spec).toEqual({
      provider: "kimi-code",
      source: "kimicode",
      supportsPlanScoping: false,
      preferredWindowOrder: ["limit_month_code", "limit_month_total", "limit_7d", "limit_5h"],
      grokProductKey: null
    });

    const candidate = selectPoolCandidateIntervals({
      provider: "kimi-code",
      poolKey: "default",
      accountKey: "kimi-acct-1",
      pointsByWindow: new Map([
        [
          "limit_month_code",
          [
            point({
              provider: "kimi-code",
              accountKey: "kimi-acct-1",
              windowKey: "limit_month_code",
              utilization: 0,
              resetsAt: "2026-12-31T00:00:00.000Z",
              capturedAt: "2026-12-02T00:00:00.000Z",
              rawJson: { limit_window_seconds: 2_592_000 }
            }),
            point({
              provider: "kimi-code",
              accountKey: "kimi-acct-1",
              windowKey: "limit_month_code",
              utilization: 0.5,
              resetsAt: "2026-12-31T00:00:00.000Z",
              capturedAt: "2026-12-07T00:00:00.000Z",
              rawJson: { limit_window_seconds: 2_592_000 }
            })
          ]
        ],
        [
          "limit_7d",
          [
            point({
              provider: "kimi-code",
              accountKey: "kimi-acct-1",
              windowKey: "limit_7d",
              utilization: 0,
              resetsAt: "2026-12-09T00:00:00.000Z",
              capturedAt: "2026-12-03T00:00:00.000Z",
              rawJson: { limit_window_seconds: 604_800 }
            }),
            point({
              provider: "kimi-code",
              accountKey: "kimi-acct-1",
              windowKey: "limit_7d",
              utilization: 0.8,
              resetsAt: "2026-12-09T00:00:00.000Z",
              capturedAt: "2026-12-07T00:00:00.000Z",
              rawJson: { limit_window_seconds: 604_800 }
            })
          ]
        ]
      ]),
      candidateWindowOrder: [...spec.preferredWindowOrder!],
      lookbackStartMs: LOOKBACK_START_MS,
      planCutoffMs: null,
      nowMs: NOW_MS
    });

    expect(candidate.windowKey).toBe("limit_month_code");
    expect(candidate.intervals).toHaveLength(1);
    expect(candidate.intervals[0].source).toBe("kimicode");
    expect(candidate.intervals[0].monthQuotaShare).toBeCloseTo(0.5);

    const est = computePoolEquivalentEstimate({
      candidate,
      usageByIntervalId: new Map([
        [candidate.intervals[0].intervalId, { costUsd: 75, unpricedTokens: 0, totalTokens: 1_000, unattributedTokens: 0 }]
      ]),
      multiAccountCaveat: false
    });
    expect(est.status).toBe("ok");
    expect(est.equivalentMonthlyUsd).toBeCloseTo(150);
  });
});
