import { cache } from "react";
import { normalizeModelKey, sumCostAcrossModels } from "@/shared/model-pricing";
import { BudgetLevel, BudgetScopeType, BudgetStatus, isBudgetScopeType, levelForRatio } from "@/shared/budget";
import { prisma } from "./db";
import { CACHE_TAGS, withFreshCache } from "./fresh-cache";
import { getEffectivePrices } from "./model-prices";
import { wallClockToUtc } from "./time-buckets";
import { getUserTimezone } from "./timezone";

const BUDGET_STATUS_CACHE_TTL_MS = 30_000;

export function monthWindowUtc(
  tz: string,
  now: Date = new Date()
): { start: Date; end: Date; yearMonth: string } {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit"
  });
  const parts: Record<string, number> = {};
  for (const part of dtf.formatToParts(now)) {
    if (part.type === "year" || part.type === "month") {
      parts[part.type] = Number(part.value);
    }
  }
  const year = parts.year;
  const month = parts.month;
  const monthStr = String(month).padStart(2, "0");
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonthStr = String(month === 12 ? 1 : month + 1).padStart(2, "0");

  const start = wallClockToUtc(`${year}-${monthStr}-01T00:00`, tz);
  const end = wallClockToUtc(`${nextYear}-${nextMonthStr}-01T00:00`, tz);
  return { start, end, yearMonth: `${year}-${monthStr}` };
}

type GroupedUsageRow = {
  model: string | null;
  projectId: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
};

async function computeBudgetStatuses(userId: string, includeDisabled: boolean, tz: string): Promise<BudgetStatus[]> {
  const rows = await prisma.budget.findMany({
    where: includeDisabled ? { userId } : { userId, enabled: true },
    orderBy: [{ scopeType: "asc" }, { createdAt: "asc" }]
  });
  if (rows.length === 0) return [];

  const prices = await getEffectivePrices();
  const { start, end } = monthWindowUtc(tz);
  const projectIds = [...new Set(rows.filter((r) => r.scopeType === "project" && r.scopeKey).map((r) => r.scopeKey))];

  const [grouped, projects] = await Promise.all([
    prisma.usageEvent.groupBy({
      by: ["model", "projectId"],
      where: { userId, occurredAt: { gte: start, lt: end } },
      _sum: {
        inputTokens: true,
        cachedInputTokens: true,
        cacheWriteTokens: true,
        outputTokens: true
      }
    }),
    projectIds.length > 0
      ? prisma.project.findMany({
          where: { userId, id: { in: projectIds } },
          select: { id: true, name: true }
        })
      : Promise.resolve([] as Array<{ id: string; name: string }>)
  ]);

  const projectNames = new Map<string, string>(projects.map((p) => [p.id, p.name] as const));
  const normalizedRows: GroupedUsageRow[] = grouped.map((item) => ({
    model: item.model,
    projectId: item.projectId,
    inputTokens: item._sum.inputTokens ?? 0,
    cachedInputTokens: item._sum.cachedInputTokens ?? 0,
    cacheWriteTokens: item._sum.cacheWriteTokens ?? 0,
    outputTokens: item._sum.outputTokens ?? 0
  }));

  const monthStartIso = start.toISOString();
  const monthEndIso = end.toISOString();

  return rows.map((row) => {
    const scopeType: BudgetScopeType = isBudgetScopeType(row.scopeType) ? row.scopeType : "user";
    const matchingRows =
      scopeType === "user"
        ? normalizedRows
        : scopeType === "project"
          ? normalizedRows.filter((u) => u.projectId === row.scopeKey)
          : normalizedRows.filter((u) => normalizeModelKey(u.model) === row.scopeKey);

    const { cost: spentUsd, unpricedTokens } = sumCostAcrossModels(matchingRows, prices);
    const monthlyCapUsd = Number(row.monthlyCapUsd);
    const ratio = monthlyCapUsd > 0 ? spentUsd / monthlyCapUsd : 0;
    const level: BudgetLevel = levelForRatio(ratio);
    const scopeLabel =
      scopeType === "user"
        ? ""
        : scopeType === "project"
          ? projectNames.get(row.scopeKey) ?? row.scopeKey
          : row.scopeKey;

    return {
      id: row.id,
      scopeType,
      scopeKey: row.scopeKey,
      scopeLabel,
      monthlyCapUsd,
      spentUsd,
      ratio,
      level,
      enabled: row.enabled,
      unpricedTokens,
      monthStartIso,
      monthEndIso
    };
  });
}

export const getBudgetStatuses = cache(
  async (userId: string, options?: { includeDisabled?: boolean }): Promise<BudgetStatus[]> => {
    const includeDisabled = Boolean(options?.includeDisabled);
    // Include effective display timezone in the cache key so simultaneous desktops
    // in auto mode (different tokenizer_tz cookies) never share a monthly window.
    const tz = await getUserTimezone(userId);
    return withFreshCache({
      key: `budgets:statuses:${userId}:${includeDisabled ? "all" : "enabled"}:${tz}`,
      ttlMs: BUDGET_STATUS_CACHE_TTL_MS,
      tags: [
        CACHE_TAGS.budgets(userId),
        CACHE_TAGS.usage(userId),
        CACHE_TAGS.usageAll(),
        CACHE_TAGS.modelPrices(),
        CACHE_TAGS.timezone(userId)
      ],
      compute: () => computeBudgetStatuses(userId, includeDisabled, tz)
    });
  }
);
