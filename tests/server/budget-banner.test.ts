import { describe, expect, it } from "vitest";
import { BUDGET_CRIT_THRESHOLD, BUDGET_WARN_THRESHOLD, type BudgetStatus } from "@/shared/budget";
import { selectBannerBudgets, shouldRenderBudgetBanner } from "../../app/_components/budget-alert-banner";
import { levelForRatio } from "@/shared/budget";

function makeStatus(ratio: number, enabled = true, scopeType: BudgetStatus["scopeType"] = "user", scopeKey = ""): BudgetStatus {
  return {
    id: `b-${scopeType}-${scopeKey || "global"}`,
    scopeType,
    scopeKey,
    scopeLabel: scopeKey,
    monthlyCapUsd: 100,
    spentUsd: ratio * 100,
    ratio,
    level: levelForRatio(ratio),
    enabled,
    unpricedTokens: 0,
    monthStartIso: "2026-12-01T00:00:00.000Z",
    monthEndIso: "2027-01-01T00:00:00.000Z"
  };
}

describe("budget alert banner helpers", () => {
  it("renders only when an enabled budget reaches 75% or above", () => {
    expect(shouldRenderBudgetBanner([])).toBe(false);
    expect(shouldRenderBudgetBanner([makeStatus(0.749)])).toBe(false);
    expect(shouldRenderBudgetBanner([makeStatus(0.95, false)])).toBe(false);
    expect(shouldRenderBudgetBanner([makeStatus(BUDGET_WARN_THRESHOLD)])).toBe(true);
    expect(shouldRenderBudgetBanner([makeStatus(BUDGET_CRIT_THRESHOLD)])).toBe(true);
    expect(shouldRenderBudgetBanner([makeStatus(1.2)])).toBe(true);
  });

  it("orders breached enabled budgets by ratio descending", () => {
    const selected = selectBannerBudgets([
      makeStatus(0.76, true, "project", "p1"),
      makeStatus(0.5, true, "user"),
      makeStatus(1.1, false, "model", "gpt-5"),
      makeStatus(0.95, true, "model", "claude-sonnet-4-5")
    ]);
    expect(selected.map((s) => `${s.scopeType}:${s.scopeKey}:${s.level}`)).toEqual([
      "model:claude-sonnet-4-5:crit",
      "project:p1:warn"
    ]);
  });
});
