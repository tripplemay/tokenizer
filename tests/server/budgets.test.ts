import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  budgetFindMany: vi.fn(),
  usageGroupBy: vi.fn(),
  projectFindMany: vi.fn(),
  getUserTimezone: vi.fn(),
  getEffectivePrices: vi.fn()
}));

vi.mock("@/server/db", () => ({
  prisma: {
    budget: { findMany: mocks.budgetFindMany },
    usageEvent: { groupBy: mocks.usageGroupBy },
    project: { findMany: mocks.projectFindMany }
  }
}));
vi.mock("@/server/timezone", () => ({ getUserTimezone: mocks.getUserTimezone }));
vi.mock("@/server/model-prices", () => ({ getEffectivePrices: mocks.getEffectivePrices }));

import { getBudgetStatuses, monthWindowUtc } from "@/server/budgets";
import { MODEL_PRICES } from "@/shared/model-pricing";

describe("monthWindowUtc", () => {
  it("computes UTC natural-month boundaries for DST and fixed-offset timezones", () => {
    // 2026-03 in America/New_York starts in EST (-05:00) and ends in EDT (-04:00).
    const ny = monthWindowUtc("America/New_York", new Date("2026-03-15T12:00:00.000Z"));
    expect(ny.yearMonth).toBe("2026-03");
    expect(ny.start.toISOString()).toBe("2026-03-01T05:00:00.000Z");
    expect(ny.end.toISOString()).toBe("2026-04-01T04:00:00.000Z");

    // Asia/Shanghai (+08:00) month rollover.
    const sh = monthWindowUtc("Asia/Shanghai", new Date("2026-12-10T01:00:00.000Z"));
    expect(sh.yearMonth).toBe("2026-12");
    expect(sh.start.toISOString()).toBe("2026-11-30T16:00:00.000Z");
    expect(sh.end.toISOString()).toBe("2026-12-31T16:00:00.000Z");
  });
});

describe("getBudgetStatuses", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUserTimezone.mockResolvedValue("UTC");
    mocks.getEffectivePrices.mockResolvedValue(MODEL_PRICES);
    mocks.projectFindMany.mockResolvedValue([{ id: "proj-1", name: "tokenizer" }]);
  });

  it("short-circuits before querying usage when user has no budgets", async () => {
    mocks.budgetFindMany.mockResolvedValue([]);
    const res = await getBudgetStatuses("user-1");
    expect(res).toEqual([]);
    expect(mocks.usageGroupBy).not.toHaveBeenCalled();
  });

  it("aggregates user, project, and normalized model scopes and tracks unpriced tokens", async () => {
    mocks.budgetFindMany.mockResolvedValue([
      { id: "b-user", userId: "user-1", scopeType: "user", scopeKey: "", monthlyCapUsd: "10.00", enabled: true },
      { id: "b-proj", userId: "user-1", scopeType: "project", scopeKey: "proj-1", monthlyCapUsd: "5.00", enabled: true },
      { id: "b-model", userId: "user-1", scopeType: "model", scopeKey: "claude-sonnet-4-6", monthlyCapUsd: "1.00", enabled: true }
    ]);
    mocks.usageGroupBy.mockResolvedValue([
      {
        model: "claude-sonnet-4-6-20250929",
        projectId: "proj-1",
        _sum: { inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100_000 }
      },
      {
        model: "unknown-experimental-model",
        projectId: "proj-1",
        _sum: { inputTokens: 2000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 500 }
      },
      {
        model: "claude-sonnet-4-6",
        projectId: "proj-2",
        _sum: { inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
      }
    ]);

    const statuses = await getBudgetStatuses("user-1");
    const byId = new Map(statuses.map((s) => [s.id, s]));

    // claude-sonnet-4-6: $3/M input, $15/M output -> row1=$4.50, row3=$3.00 -> total=$7.50 (75% warn), 2500 unpriced
    expect(byId.get("b-user")?.spentUsd).toBeCloseTo(7.5, 4);
    expect(byId.get("b-user")?.level).toBe("warn");
    expect(byId.get("b-user")?.unpricedTokens).toBe(2500);

    // proj-1: $4.50 / $5.00 = 0.90 (crit), 2500 unpriced
    expect(byId.get("b-proj")?.scopeLabel).toBe("tokenizer");
    expect(byId.get("b-proj")?.spentUsd).toBeCloseTo(4.5, 4);
    expect(byId.get("b-proj")?.level).toBe("crit");
    expect(byId.get("b-proj")?.unpricedTokens).toBe(2500);

    // model claude-sonnet-4-6 matches both dated and undated variants -> $7.50 / $1.00 = over
    expect(byId.get("b-model")?.spentUsd).toBeCloseTo(7.5, 4);
    expect(byId.get("b-model")?.level).toBe("over");
    expect(byId.get("b-model")?.unpricedTokens).toBe(0);
  });
});
