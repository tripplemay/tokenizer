import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFreshCacheStore, setFreshCacheEnabledForTests } from "@/server/fresh-cache";

const mocks = vi.hoisted(() => ({
  findManyBudgets: vi.fn(),
  groupByUsage: vi.fn(),
  findManyProjects: vi.fn(),
  getEffectivePrices: vi.fn(),
  cookies: vi.fn(),
  findUniqueUser: vi.fn()
}));

vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/server/model-prices", () => ({ getEffectivePrices: mocks.getEffectivePrices }));
vi.mock("@/server/db", () => ({
  prisma: {
    budget: { findMany: mocks.findManyBudgets },
    usageEvent: { groupBy: mocks.groupByUsage },
    project: { findMany: mocks.findManyProjects },
    user: { findUnique: mocks.findUniqueUser }
  }
}));

import { getBudgetStatuses } from "@/server/budgets";

describe("getBudgetStatuses timezone cache key isolation (D3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFreshCacheStore();
    setFreshCacheEnabledForTests(true);
    mocks.findUniqueUser.mockResolvedValue({ timezone: "Asia/Shanghai", timezoneMode: "auto" });
    mocks.findManyBudgets.mockResolvedValue([
      { id: "b-1", scopeType: "user", scopeKey: "", monthlyCapUsd: 100, enabled: true }
    ]);
    mocks.groupByUsage.mockResolvedValue([]);
    mocks.findManyProjects.mockResolvedValue([]);
    mocks.getEffectivePrices.mockResolvedValue({});
  });

  afterEach(() => {
    resetFreshCacheStore();
  });

  it("isolates cached monthly windows across simultaneous desktops with different tokenizer_tz cookies", async () => {
    mocks.cookies.mockResolvedValueOnce({
      get: (name: string) => (name === "tokenizer_tz" ? { value: "Asia/Shanghai" } : undefined)
    });
    const shanghai = await getBudgetStatuses("u-1");

    mocks.cookies.mockResolvedValueOnce({
      get: (name: string) => (name === "tokenizer_tz" ? { value: "America/Los_Angeles" } : undefined)
    });
    const la = await getBudgetStatuses("u-1");

    expect(shanghai).toHaveLength(1);
    expect(la).toHaveLength(1);
    expect(la[0].monthStartIso).not.toBe(shanghai[0].monthStartIso);
    expect(mocks.findManyBudgets).toHaveBeenCalledTimes(2);
  });
});
