export const BUDGET_WARN_THRESHOLD = 0.75;
export const BUDGET_CRIT_THRESHOLD = 0.9;
export const MAX_MONTHLY_BUDGET_CAP_USD = 1_000_000;

export const BUDGET_SCOPE_TYPES = ["user", "project", "model"] as const;
export type BudgetScopeType = (typeof BUDGET_SCOPE_TYPES)[number];

export type BudgetLevel = "ok" | "warn" | "crit" | "over";

export type BudgetStatus = {
  id: string;
  scopeType: BudgetScopeType;
  scopeKey: string;
  scopeLabel: string;
  monthlyCapUsd: number;
  spentUsd: number;
  ratio: number;
  level: BudgetLevel;
  enabled: boolean;
  unpricedTokens: number;
  monthStartIso: string;
  monthEndIso: string;
};

export function isBudgetScopeType(value: unknown): value is BudgetScopeType {
  return value === "user" || value === "project" || value === "model";
}

export function levelForRatio(ratio: number): BudgetLevel {
  if (!Number.isFinite(ratio) || ratio < BUDGET_WARN_THRESHOLD) return "ok";
  if (ratio >= 1) return "over";
  if (ratio >= BUDGET_CRIT_THRESHOLD) return "crit";
  return "warn";
}

export function normalizeBudgetCapUsd(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw <= 0 || raw > MAX_MONTHLY_BUDGET_CAP_USD) return null;
  return Math.round(raw * 100) / 100 > 0 ? Math.round(raw * 100) / 100 : null;
}
