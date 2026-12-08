import * as React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "next-intl";
import type { QuotaLatestProvider } from "@/server/quota";
import type { SubscriptionEquivalentSummary } from "@/shared/subscription-equivalent";

const mocks = vi.hoisted(() => ({
  getQuotaLatest: vi.fn(),
  getUserTimezone: vi.fn(),
  getLocale: vi.fn(),
  getTranslations: vi.fn()
}));

vi.mock("@/server/quota", () => ({ getQuotaLatest: mocks.getQuotaLatest }));
vi.mock("@/server/timezone", () => ({ getUserTimezone: mocks.getUserTimezone }));
vi.mock("next-intl/server", () => ({
  getLocale: mocks.getLocale,
  getTranslations: mocks.getTranslations
}));

(globalThis as Record<string, unknown>).React = React;
const { SubscriptionCard } = await import("../../app/_components/subscription-card");

const FRESH_AT = "2026-12-08T00:00:00.000Z";

function mkSnapshots(): Record<string, QuotaLatestProvider[]> {
  return {
    "codex-chatgpt": [
      {
        accountKey: "codex-1",
        capturedAt: FRESH_AT,
        capturedBy: null,
        windows: [
          {
            windowKey: "rate_limit_secondary",
            capturedAt: FRESH_AT,
            utilization: 0.4,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: "2026-12-10T00:00:00.000Z",
            rawJson: { limit_window_seconds: 604_800 }
          }
        ]
      }
    ],
    antigravity: [
      {
        accountKey: "ag-1",
        capturedAt: FRESH_AT,
        capturedBy: null,
        windows: [
          {
            windowKey: "gemini-weekly",
            capturedAt: FRESH_AT,
            utilization: 0.2,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: "2026-12-12T00:00:00.000Z",
            rawJson: { group: "Gemini Models", limit_window_seconds: 604_800 }
          },
          {
            windowKey: "3p-weekly",
            capturedAt: FRESH_AT,
            utilization: 0.3,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: "2026-12-12T00:00:00.000Z",
            rawJson: { group: "Claude and GPT models", limit_window_seconds: 604_800 }
          }
        ]
      }
    ],
    "grok-build": [
      {
        accountKey: "grok-1",
        capturedAt: FRESH_AT,
        capturedBy: null,
        windows: [
          {
            windowKey: "credits_pool",
            capturedAt: FRESH_AT,
            utilization: 0.3,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: "2026-12-20T00:00:00.000Z",
            rawJson: { limit_window_seconds: 2_592_000 }
          }
        ]
      }
    ],
    cursor: [
      {
        accountKey: "cur-1",
        capturedAt: FRESH_AT,
        capturedBy: null,
        windows: [
          {
            windowKey: "plan_included",
            capturedAt: FRESH_AT,
            utilization: 0.1,
            usedRaw: null,
            limitRaw: null,
            unit: "percent",
            resetsAt: "2026-12-25T00:00:00.000Z",
            rawJson: { limit_window_seconds: 2_592_000 }
          }
        ]
      }
    ]
  };
}

function setLocale(locale: "en" | "zh-CN") {
  const messages = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
  mocks.getLocale.mockResolvedValue(locale);
  mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
  mocks.getTranslations.mockResolvedValue(
    createTranslator({
      locale,
      messages,
      onError: (err) => {
        throw err;
      }
    })
  );
}

describe("SubscriptionCard equivalent monthly UI & i18n (F003)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:01:00.000Z"));
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: {},
      accountsByProvider: mkSnapshots()
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("preserves exact backward-compatible markup when equivalentMonthly is omitted", async () => {
    setLocale("en");
    const html = renderToStaticMarkup(await SubscriptionCard({ userId: "user-1" }));
    expect(html).not.toContain("data-summary-equivalent-total");
    expect(html).not.toContain("data-summary-provider-equivalent");
    expect(html).not.toContain("data-equivalent-provider");
    expect(html.match(/<details\b/g)).toBeNull();
    expect(html.match(/shadow-3xl/g)).toHaveLength(4);
  });

  it("renders summary totals, per-provider values, Antigravity dual pools, and caveats in both en and zh-CN", async () => {
    const summary: SubscriptionEquivalentSummary = {
      computedAt: FRESH_AT,
      lookbackDays: 30,
      byProvider: {
        "codex-chatgpt": {
          provider: "codex-chatgpt",
          accountKey: "codex-1",
          source: "codex",
          status: "ok",
          equivalentMonthlyUsd: 1371,
          observedCostUsd: 320,
          observedMonthShare: 0.2333,
          observedWindowUnits: 1.0,
          cycleCount: 2,
          windowKey: "rate_limit_secondary",
          windowSeconds: 604_800,
          unpricedTokens: 15_000,
          totalTokens: 500_000,
          unattributedTokens: 0,
          confidence: "medium",
          pools: [],
          partialPools: false,
          multiAccountCaveat: false,
          deviceScoped: false,
          planChangedWithinLookback: true,
          currentPlanLabel: "pro",
          usedShortWindowFallback: false,
          grokProductBasis: null
        },
        antigravity: {
          provider: "antigravity",
          accountKey: "ag-1",
          source: "antigravity",
          status: "ok",
          equivalentMonthlyUsd: 800,
          observedCostUsd: 56,
          observedMonthShare: 0.07,
          observedWindowUnits: 0.3,
          cycleCount: 1,
          windowKey: "gemini-weekly",
          windowSeconds: 604_800,
          unpricedTokens: 0,
          totalTokens: 200_000,
          unattributedTokens: 4200,
          confidence: "medium",
          pools: [
            {
              poolKey: "gemini",
              status: "ok",
              equivalentMonthlyUsd: 800,
              observedCostUsd: 56,
              observedMonthShare: 0.07,
              observedWindowUnits: 0.3,
              cycleCount: 1,
              windowKey: "gemini-weekly",
              windowSeconds: 604_800,
              unpricedTokens: 0,
              totalTokens: 200_000,
              unattributedTokens: 4200,
              confidence: "medium",
              usedShortWindowFallback: false,
              grokProductBasis: null
            },
            {
              poolKey: "thirdParty",
              status: "insufficient_sample",
              equivalentMonthlyUsd: null,
              observedCostUsd: 0,
              observedMonthShare: 0,
              observedWindowUnits: 0.01,
              cycleCount: 0,
              windowKey: "3p-weekly",
              windowSeconds: 604_800,
              unpricedTokens: 0,
              totalTokens: 0,
              unattributedTokens: 0,
              confidence: null,
              usedShortWindowFallback: false,
              grokProductBasis: null
            }
          ],
          partialPools: true,
          multiAccountCaveat: false,
          deviceScoped: false,
          planChangedWithinLookback: false,
          currentPlanLabel: null,
          usedShortWindowFallback: false,
          grokProductBasis: null
        },
        "grok-build": {
          provider: "grok-build",
          accountKey: "grok-1",
          source: "grok-build",
          status: "ok",
          equivalentMonthlyUsd: 300,
          observedCostUsd: 60,
          observedMonthShare: 0.2,
          observedWindowUnits: 0.2,
          cycleCount: 1,
          windowKey: "credits_pool",
          windowSeconds: 2_592_000,
          unpricedTokens: 0,
          totalTokens: 80_000,
          unattributedTokens: 0,
          confidence: "low",
          pools: [],
          partialPools: false,
          multiAccountCaveat: true,
          deviceScoped: false,
          planChangedWithinLookback: false,
          currentPlanLabel: null,
          usedShortWindowFallback: false,
          grokProductBasis: "GrokBuild"
        },
        cursor: {
          provider: "cursor",
          accountKey: "cur-1",
          source: "cursor",
          status: "no_usage_events",
          equivalentMonthlyUsd: null,
          observedCostUsd: 0,
          observedMonthShare: 0.1,
          observedWindowUnits: 0.1,
          cycleCount: 1,
          windowKey: "plan_included",
          windowSeconds: 2_592_000,
          unpricedTokens: 0,
          totalTokens: 0,
          unattributedTokens: 0,
          confidence: null,
          pools: [],
          partialPools: false,
          multiAccountCaveat: false,
          deviceScoped: false,
          planChangedWithinLookback: false,
          currentPlanLabel: null,
          usedShortWindowFallback: false,
          grokProductBasis: null
        }
      },
      totals: {
        totalEquivalentMonthlyUsd: 2471,
        includedProviderCount: 3,
        activeProviderCount: 4,
        hasPartialEstimate: true
      }
    };

    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale);
      const html = renderToStaticMarkup(
        await SubscriptionCard({ userId: "user-1", equivalentMonthly: summary })
      );

      expect(html).toContain('data-summary-equivalent-total="true"');
      expect(html).toContain("$2,471");
      expect(html).toContain('data-summary-provider-equivalent="codex-chatgpt"');
      expect(html).toContain("$1,371");
      expect(html).toContain('data-summary-provider-equivalent="antigravity"');
      expect(html).toContain("$800");
      expect(html).toContain('data-summary-provider-equivalent="grok-build"');
      expect(html).toContain("$300");
      expect(html).not.toContain('data-summary-provider-equivalent="cursor"');

      expect(html).toContain('data-equivalent-provider="codex-chatgpt" data-equivalent-status="ok"');
      expect(html).toContain('data-equivalent-pool="gemini"');
      expect(html).toContain('data-equivalent-pool="thirdParty"');
      expect(html).toContain('data-equivalent-provider="cursor" data-equivalent-status="no_usage_events"');
      expect(html).toContain("15K");
      expect(html).toContain("4,200");
      expect(html).toContain("pro");
      // Does not introduce extra <details> or <Card> shadow-3xl
      expect(html.match(/<details\b/g)).toBeNull();
      expect(html.match(/shadow-3xl/g)).toHaveLength(4);
    }
  });

  it("renders all fail-closed non-ok statuses cleanly without NaN or fake $0", async () => {
    const statuses = [
      "insufficient_sample",
      "no_usage_events",
      "unpriced_only",
      "missing_window_duration"
    ] as const;

    for (const status of statuses) {
      setLocale("zh-CN");
      const html = renderToStaticMarkup(
        await SubscriptionCard({
          userId: "user-1",
          equivalentMonthly: {
            computedAt: FRESH_AT,
            lookbackDays: 30,
            byProvider: {
              "codex-chatgpt": {
                provider: "codex-chatgpt",
                accountKey: "codex-1",
                source: "codex",
                status,
                equivalentMonthlyUsd: null,
                observedCostUsd: 0,
                observedMonthShare: 0.01,
                observedWindowUnits: 0.03,
                cycleCount: 1,
                windowKey: "rate_limit_secondary",
                windowSeconds: 604_800,
                unpricedTokens: status === "unpriced_only" ? 50_000 : 0,
                totalTokens: status === "unpriced_only" ? 50_000 : 0,
                unattributedTokens: 0,
                confidence: null,
                pools: [],
                partialPools: false,
                multiAccountCaveat: false,
                deviceScoped: false,
                planChangedWithinLookback: false,
                currentPlanLabel: null,
                usedShortWindowFallback: false,
                grokProductBasis: null
              }
            },
            totals: {
              totalEquivalentMonthlyUsd: null,
              includedProviderCount: 0,
              activeProviderCount: 1,
              hasPartialEstimate: false
            }
          }
        })
      );
      expect(html).toContain(`data-equivalent-status="${status}"`);
      expect(html).not.toContain("NaN");
      expect(html).not.toContain("$0");
      expect(html).not.toContain("data-summary-equivalent-total");
    }
  });

  it("renders kimi-code EquivalentMonthlyCallout and summary pill equivalent label cleanly", async () => {
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: {},
      accountsByProvider: {
        ...mkSnapshots(),
        "kimi-code": [
          {
            accountKey: "kimi-user-42",
            capturedAt: FRESH_AT,
            capturedBy: null,
            windows: [
              {
                windowKey: "limit_month_code",
                capturedAt: FRESH_AT,
                utilization: 0.4,
                usedRaw: null,
                limitRaw: null,
                unit: "percent",
                resetsAt: "2026-12-31T00:00:00.000Z",
                rawJson: { limit_window_seconds: 2_592_000 }
              }
            ]
          }
        ]
      }
    });

    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale);
      const html = renderToStaticMarkup(
        await SubscriptionCard({
          userId: "user-1",
          equivalentMonthly: {
            computedAt: FRESH_AT,
            lookbackDays: 30,
            byProvider: {
              "kimi-code": {
                provider: "kimi-code",
                accountKey: "kimi-user-42",
                source: "kimicode",
                status: "ok",
                equivalentMonthlyUsd: 150,
                observedCostUsd: 60,
                observedMonthShare: 0.4,
                observedWindowUnits: 0.4,
                cycleCount: 1,
                windowKey: "limit_month_code",
                windowSeconds: 2_592_000,
                unpricedTokens: 0,
                totalTokens: 6_000_000,
                unattributedTokens: 0,
                confidence: "high",
                pools: [],
                partialPools: false,
                multiAccountCaveat: false,
                deviceScoped: false,
                planChangedWithinLookback: false,
                currentPlanLabel: null,
                usedShortWindowFallback: false,
                grokProductBasis: null
              }
            },
            totals: {
              totalEquivalentMonthlyUsd: 150,
              includedProviderCount: 1,
              activeProviderCount: 1,
              hasPartialEstimate: false
            }
          }
        })
      );

      expect(html).toContain('data-summary-provider-equivalent="kimi-code"');
      expect(html).toContain('data-equivalent-provider="kimi-code" data-equivalent-status="ok"');
      expect(html).toContain("$150");
      expect(html).not.toContain("subscription.");
    }
  });
});
