import { describe, expect, it } from "vitest";
import {
  BUDGET_CRIT_THRESHOLD,
  BUDGET_SCOPE_TYPES,
  BUDGET_WARN_THRESHOLD,
  isBudgetScopeType,
  levelForRatio,
  normalizeBudgetCapUsd
} from "@/shared/budget";
import { decomposeCost, estimateCost, getModelPrice } from "@/shared/model-pricing";

describe("budget thresholds and helpers", () => {
  it("pins thresholds at 75% and 90% and scopes at user/project/model", () => {
    expect(BUDGET_WARN_THRESHOLD).toBe(0.75);
    expect(BUDGET_CRIT_THRESHOLD).toBe(0.9);
    expect(BUDGET_SCOPE_TYPES).toEqual(["user", "project", "model"]);
  });

  it("classifies ratios across ok / warn / crit / over boundaries", () => {
    expect(levelForRatio(-0.5)).toBe("ok");
    expect(levelForRatio(Number.NaN)).toBe("ok");
    expect(levelForRatio(0.7499)).toBe("ok");
    expect(levelForRatio(0.75)).toBe("warn");
    expect(levelForRatio(0.8999)).toBe("warn");
    expect(levelForRatio(0.9)).toBe("crit");
    expect(levelForRatio(0.9999)).toBe("crit");
    expect(levelForRatio(1)).toBe("over");
    expect(levelForRatio(1.4)).toBe("over");
  });

  it("validates scopeType and positive finite USD caps", () => {
    expect(isBudgetScopeType("user")).toBe(true);
    expect(isBudgetScopeType("project")).toBe(true);
    expect(isBudgetScopeType("model")).toBe(true);
    expect(isBudgetScopeType("device")).toBe(false);

    expect(normalizeBudgetCapUsd(0)).toBeNull();
    expect(normalizeBudgetCapUsd(-10)).toBeNull();
    expect(normalizeBudgetCapUsd(Number.NaN)).toBeNull();
    expect(normalizeBudgetCapUsd(1_000_001)).toBeNull();
    expect(normalizeBudgetCapUsd("25")).toBeNull();
    expect(normalizeBudgetCapUsd(49.995)).toBe(50);
  });

  it("guards Object.prototype property names in model pricing lookups", () => {
    const tokens = { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 500 };
    expect(estimateCost("constructor", tokens)).toBeNull();
    expect(estimateCost("toString", tokens)).toBeNull();
    expect(getModelPrice("__proto__")).toBeNull();
    expect(decomposeCost("valueOf", tokens)).toBeNull();
  });
});
