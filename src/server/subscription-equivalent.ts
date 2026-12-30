import { cache } from "react";
import { sumCostAcrossModels } from "@/shared/model-pricing";
import type { QuotaProviderId } from "@/shared/quota-presentation";
import {
  classifyAntigravityModel,
  classifyAntigravityWindowKey,
  combineProviderEquivalentEstimate,
  computePoolEquivalentEstimate,
  detectMultiAccountAttribution,
  EQUIVALENT_LOOKBACK_DAYS,
  EQUIVALENT_PROVIDER_ORDER,
  EQUIVALENT_PROVIDER_SPECS,
  EQUIVALENT_SNAPSHOT_BUFFER_DAYS,
  findEarliestPriorCheckWindowStartMs,
  getAntigravityWindowOrderForPool,
  resolveCurrentPlanCutoff,
  selectPoolCandidateIntervals,
  selectPrimaryAccountKey,
  summarizeEquivalentMonthlyTotals,
  type CandidateQuotaInterval,
  type IntervalUsageAggregate,
  type PoolEquivalentEstimate,
  type ProviderEquivalentEstimate,
  type QuotaHistoryPoint,
  type SubscriptionEquivalentSummary,
  type WindowSelectionCandidate
} from "@/shared/subscription-equivalent";
import { prisma } from "./db";
import { CACHE_TAGS, withFreshCache } from "./fresh-cache";
import { getEffectivePrices } from "./model-prices";

const CACHE_TTL_MS = 120_000;

type CompressedSnapshotRow = {
  provider: string;
  accountKey: string;
  windowKey: string;
  utilization: string | number | null;
  resetsAt: Date | string | null;
  capturedAt: Date | string;
  capturedBy: string | null;
  rawJson: unknown;
};

type PriorCheckParam = {
  provider: QuotaProviderId;
  source: string;
  cutoffAt: string;
};

type PriorCheckRow = {
  provider: string;
  hasPrior: boolean;
};

type IntervalQueryParam = {
  intervalId: string;
  source: string;
  startAt: string;
  endAt: string;
  deviceIds: string[] | null;
};

type UsageGroupRow = {
  intervalId: string;
  source: string;
  model: string | null;
  inputTokens: bigint | number;
  cachedInputTokens: bigint | number;
  cacheWriteTokens: bigint | number;
  outputTokens: bigint | number;
};

function isQuotaProviderId(value: string): value is QuotaProviderId {
  return (
    value === "codex-chatgpt" ||
    value === "antigravity" ||
    value === "grok-build" ||
    value === "cursor" ||
    value === "kimi-code"
  );
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function toFiniteNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function emptySummary(nowMs: number): SubscriptionEquivalentSummary {
  return {
    computedAt: new Date(nowMs).toISOString(),
    lookbackDays: EQUIVALENT_LOOKBACK_DAYS,
    byProvider: {},
    totals: {
      totalEquivalentMonthlyUsd: null,
      includedProviderCount: 0,
      activeProviderCount: 0,
      hasPartialEstimate: false
    }
  };
}

type ProviderBuildState = {
  provider: QuotaProviderId;
  accountKey: string;
  source: string;
  allProviderPoints: QuotaHistoryPoint[];
  primaryPointsByWindow: Map<string, QuotaHistoryPoint[]>;
  planChangedWithinLookback: boolean;
  currentPlanLabel: string | null;
  planCutoffMs: number | null;
  minObservedCapturedAtMs: number;
  candidates: WindowSelectionCandidate[];
  multiAccountCaveat: boolean;
  deviceScoped: boolean;
  deviceIds: string[] | null;
};

function buildProviderCandidates(
  state: ProviderBuildState,
  lookbackStartMs: number,
  nowMs: number,
  hasPriorBeforeWindowStart?: (windowStartMs: number) => boolean
): WindowSelectionCandidate[] {
  const spec = EQUIVALENT_PROVIDER_SPECS[state.provider];
  if (state.provider === "antigravity") {
    const primaryPoints: QuotaHistoryPoint[] = [];
    const geminiWindows = new Map<string, QuotaHistoryPoint[]>();
    const thirdPartyWindows = new Map<string, QuotaHistoryPoint[]>();

    for (const [windowKey, pts] of state.primaryPointsByWindow) {
      for (const p of pts) {
        primaryPoints.push(p);
      }
      const bucket = classifyAntigravityWindowKey({
        windowKey,
        rawJson: pts[pts.length - 1]?.rawJson ?? null
      });
      if (bucket === "gemini") geminiWindows.set(windowKey, pts);
      else if (bucket === "thirdParty") thirdPartyWindows.set(windowKey, pts);
    }

    const candidates: WindowSelectionCandidate[] = [];
    if (geminiWindows.size > 0) {
      const order = getAntigravityWindowOrderForPool(primaryPoints, "gemini", nowMs);
      candidates.push(
        selectPoolCandidateIntervals({
          provider: "antigravity",
          poolKey: "gemini",
          accountKey: state.accountKey,
          pointsByWindow: geminiWindows,
          candidateWindowOrder: order,
          lookbackStartMs,
          planCutoffMs: state.planCutoffMs,
          nowMs,
          hasPriorBeforeWindowStart
        })
      );
    }
    if (thirdPartyWindows.size > 0) {
      const order = getAntigravityWindowOrderForPool(primaryPoints, "thirdParty", nowMs);
      candidates.push(
        selectPoolCandidateIntervals({
          provider: "antigravity",
          poolKey: "thirdParty",
          accountKey: state.accountKey,
          pointsByWindow: thirdPartyWindows,
          candidateWindowOrder: order,
          lookbackStartMs,
          planCutoffMs: state.planCutoffMs,
          nowMs,
          hasPriorBeforeWindowStart
        })
      );
    }
    return candidates;
  }

  return [
    selectPoolCandidateIntervals({
      provider: state.provider,
      poolKey: "default",
      accountKey: state.accountKey,
      pointsByWindow: state.primaryPointsByWindow,
      candidateWindowOrder: [...(spec.preferredWindowOrder ?? [])],
      lookbackStartMs,
      planCutoffMs: state.planCutoffMs,
      nowMs,
      hasPriorBeforeWindowStart
    })
  ];
}

export async function computeSubscriptionEquivalentMonthly(
  userId: string,
  nowMs: number = Date.now()
): Promise<SubscriptionEquivalentSummary> {
  const nowDate = new Date(nowMs);
  const lookbackStartMs = nowMs - EQUIVALENT_LOOKBACK_DAYS * 86_400_000;
  const fetchSince = new Date(
    nowMs - (EQUIVALENT_LOOKBACK_DAYS + EQUIVALENT_SNAPSHOT_BUFFER_DAYS) * 86_400_000
  );

  // Query 1: LAG change-point compression over QuotaSnapshot inside the 38-day horizon.
  const rawRows = await prisma.$queryRaw<CompressedSnapshotRow[]>`
    WITH windowed AS (
      SELECT
        q."provider",
        q."accountKey",
        q."windowKey",
        q."utilization",
        q."resetsAt",
        q."capturedAt",
        q."capturedBy",
        q."rawJson",
        LAG(q."utilization") OVER w AS prev_util,
        LAG(q."resetsAt") OVER w AS prev_resets,
        LEAD(q."resetsAt") OVER w AS next_resets,
        LAG(q."rawJson"->>'label') OVER w AS prev_label,
        LAG((q."rawJson"->'products')::text) OVER w AS prev_products,
        ROW_NUMBER() OVER (PARTITION BY q."provider", q."accountKey", q."windowKey" ORDER BY q."capturedAt" ASC) AS rn_asc,
        ROW_NUMBER() OVER (PARTITION BY q."provider", q."accountKey", q."windowKey" ORDER BY q."capturedAt" DESC) AS rn_desc
      FROM "QuotaSnapshot" q
      WHERE q."userId" = ${userId}
        AND q."capturedAt" >= ${fetchSince}
        AND q."capturedAt" <= ${nowDate}
        AND (
          q."provider" = 'antigravity'
          OR (
            q."provider" IN ('codex-chatgpt', 'grok-build', 'cursor')
            AND q."windowKey" IN ('plan', 'rate_limit_primary', 'rate_limit_secondary', 'credits_pool', 'plan_included')
          )
          OR (
            q."provider" = 'kimi-code'
            AND q."windowKey" IN ('limit_month_code', 'limit_month_total', 'limit_7d', 'limit_5h')
          )
        )
      WINDOW w AS (PARTITION BY q."provider", q."accountKey", q."windowKey" ORDER BY q."capturedAt" ASC)
    )
    SELECT
      "provider",
      "accountKey",
      "windowKey",
      "utilization",
      "resetsAt",
      "capturedAt",
      "capturedBy",
      "rawJson"
    FROM windowed
    WHERE rn_asc = 1
       OR rn_desc = 1
       OR "utilization" IS DISTINCT FROM prev_util
       OR "resetsAt" IS DISTINCT FROM prev_resets
       OR "resetsAt" IS DISTINCT FROM next_resets
       OR ("windowKey" = 'plan' AND ("rawJson"->>'label') IS DISTINCT FROM prev_label)
       OR ("provider" = 'grok-build' AND "windowKey" = 'credits_pool' AND ("rawJson"->'products')::text IS DISTINCT FROM prev_products)
    ORDER BY "provider", "accountKey", "windowKey", "capturedAt" ASC
  `;

  if (rawRows.length === 0) {
    return emptySummary(nowMs);
  }

  const pointsByProvider = new Map<QuotaProviderId, QuotaHistoryPoint[]>();
  for (const row of rawRows) {
    if (!isQuotaProviderId(row.provider)) continue;
    const capturedAtIso = toIsoString(row.capturedAt);
    if (!capturedAtIso) continue;
    const list = pointsByProvider.get(row.provider) ?? [];
    list.push({
      provider: row.provider,
      accountKey: row.accountKey,
      windowKey: row.windowKey,
      utilization: toFiniteNumber(row.utilization),
      resetsAt: toIsoString(row.resetsAt),
      capturedAt: capturedAtIso,
      capturedBy: row.capturedBy ?? null,
      rawJson: row.rawJson
    });
    pointsByProvider.set(row.provider, list);
  }

  if (pointsByProvider.size === 0) {
    return emptySummary(nowMs);
  }

  const providerStates: ProviderBuildState[] = [];
  const priorChecks: PriorCheckParam[] = [];

  for (const provider of EQUIVALENT_PROVIDER_ORDER) {
    const allProviderPoints = pointsByProvider.get(provider);
    if (!allProviderPoints || allProviderPoints.length === 0) continue;

    const primaryAccountKey = selectPrimaryAccountKey(allProviderPoints, nowMs);
    if (!primaryAccountKey) continue;

    const spec = EQUIVALENT_PROVIDER_SPECS[provider];
    const primaryPointsByWindow = new Map<string, QuotaHistoryPoint[]>();
    const planPoints: QuotaHistoryPoint[] = [];
    let minObservedCapturedAtMs = Infinity;

    for (const p of allProviderPoints) {
      if (p.accountKey !== primaryAccountKey) continue;
      const ms = Date.parse(p.capturedAt);
      if (Number.isFinite(ms) && ms < minObservedCapturedAtMs) {
        minObservedCapturedAtMs = ms;
      }
      if (p.windowKey === "plan") {
        planPoints.push(p);
        continue;
      }
      const list = primaryPointsByWindow.get(p.windowKey) ?? [];
      list.push(p);
      primaryPointsByWindow.set(p.windowKey, list);
    }

    const planScope = spec.supportsPlanScoping
      ? resolveCurrentPlanCutoff(planPoints, lookbackStartMs, nowMs)
      : { planChangedWithinLookback: false, currentPlanLabel: null, planCutoffMs: null };

    const state: ProviderBuildState = {
      provider,
      accountKey: primaryAccountKey,
      source: spec.source,
      allProviderPoints,
      primaryPointsByWindow,
      planChangedWithinLookback: planScope.planChangedWithinLookback,
      currentPlanLabel: planScope.currentPlanLabel,
      planCutoffMs: planScope.planCutoffMs,
      minObservedCapturedAtMs,
      candidates: [],
      multiAccountCaveat: false,
      deviceScoped: false,
      deviceIds: null
    };

    const candidateWindowKeys =
      provider === "antigravity"
        ? [
            ...getAntigravityWindowOrderForPool(
              allProviderPoints.filter((p) => p.accountKey === primaryAccountKey),
              "gemini",
              nowMs
            ),
            ...getAntigravityWindowOrderForPool(
              allProviderPoints.filter((p) => p.accountKey === primaryAccountKey),
              "thirdParty",
              nowMs
            )
          ]
        : [...(spec.preferredWindowOrder ?? [])];

    const earliestNeededStartMs = findEarliestPriorCheckWindowStartMs({
      pointsByWindow: primaryPointsByWindow,
      candidateWindowKeys,
      lookbackStartMs,
      planCutoffMs: state.planCutoffMs,
      nowMs,
      minObservedCapturedAtMs
    });
    if (earliestNeededStartMs != null) {
      priorChecks.push({
        provider,
        source: spec.source,
        cutoffAt: new Date(earliestNeededStartMs).toISOString()
      });
    }
    providerStates.push(state);
  }

  // Query 2 (conditional): check if QuotaSnapshot or UsageEvent existed before the earliest candidate cycle.
  const hasPriorByProvider = new Map<QuotaProviderId, boolean>();
  if (priorChecks.length > 0) {
    const priorRows = await prisma.$queryRaw<PriorCheckRow[]>`
      SELECT p."provider", (
        EXISTS (
          SELECT 1 FROM "QuotaSnapshot" q
          WHERE q."userId" = ${userId}
            AND q."provider" = p."provider"
            AND q."capturedAt" <= (p."cutoffAt"::timestamptz AT TIME ZONE 'UTC')
          LIMIT 1
        )
        OR EXISTS (
          SELECT 1 FROM "UsageEvent" e
          WHERE e."userId" = ${userId}
            AND e."source" = p."source"
            AND e."occurredAt" <= (p."cutoffAt"::timestamptz AT TIME ZONE 'UTC')
          LIMIT 1
        )
      ) AS "hasPrior"
      FROM jsonb_to_recordset(${JSON.stringify(priorChecks)}::jsonb)
        AS p("provider" text, "source" text, "cutoffAt" text)
    `;
    for (const row of priorRows) {
      if (isQuotaProviderId(row.provider)) {
        hasPriorByProvider.set(row.provider, Boolean(row.hasPrior));
      }
    }
  }

  const allIntervals: CandidateQuotaInterval[] = [];
  for (const state of providerStates) {
    const dbHasPrior = hasPriorByProvider.get(state.provider) ?? false;
    state.candidates = buildProviderCandidates(
      state,
      lookbackStartMs,
      nowMs,
      (windowStartMs) => state.minObservedCapturedAtMs <= windowStartMs || dbHasPrior
    );

    const primaryIntervals = state.candidates.flatMap((c) => c.intervals);
    const attribution = detectMultiAccountAttribution({
      provider: state.provider,
      primaryAccountKey: state.accountKey,
      primaryIntervals,
      allProviderPoints: state.allProviderPoints,
      lookbackStartMs,
      nowMs
    });
    state.multiAccountCaveat = attribution.caveat;
    state.deviceScoped = attribution.mode === "device_scoped";
    state.deviceIds = attribution.deviceIds;

    for (const iv of primaryIntervals) {
      iv.deviceIds = attribution.deviceIds;
      allIntervals.push(iv);
    }
  }

  // Query 3 (conditional): single UsageEvent pass across all candidate intervals + pricing lookup.
  const usageRowsByIntervalId = new Map<string, UsageGroupRow[]>();
  let prices: Awaited<ReturnType<typeof getEffectivePrices>> = {};

  if (allIntervals.length > 0) {
    let minStartMs = Infinity;
    let maxEndMs = -Infinity;
    const sourceSet = new Set<string>();
    const intervalParams: IntervalQueryParam[] = allIntervals.map((iv) => {
      const s = Date.parse(iv.startAtIso);
      const e = Date.parse(iv.endAtIso);
      if (s < minStartMs) minStartMs = s;
      if (e > maxEndMs) maxEndMs = e;
      sourceSet.add(iv.source);
      return {
        intervalId: iv.intervalId,
        source: iv.source,
        startAt: iv.startAtIso,
        endAt: iv.endAtIso,
        deviceIds: iv.deviceIds
      };
    });

    const minStart = new Date(minStartMs);
    const maxEnd = new Date(maxEndMs);
    const sources = Array.from(sourceSet);

    const [usageRows, resolvedPrices] = await Promise.all([
      prisma.$queryRaw<UsageGroupRow[]>`
        SELECT
          i."intervalId" AS "intervalId",
          e."source" AS "source",
          e."model" AS "model",
          COALESCE(SUM(e."inputTokens"), 0)::bigint AS "inputTokens",
          COALESCE(SUM(e."cachedInputTokens"), 0)::bigint AS "cachedInputTokens",
          COALESCE(SUM(e."cacheWriteTokens"), 0)::bigint AS "cacheWriteTokens",
          COALESCE(SUM(e."outputTokens"), 0)::bigint AS "outputTokens"
        FROM jsonb_to_recordset(${JSON.stringify(intervalParams)}::jsonb)
          AS i("intervalId" text, "source" text, "startAt" text, "endAt" text, "deviceIds" jsonb)
        INNER JOIN "UsageEvent" e
          ON e."userId" = ${userId}
         AND e."occurredAt" >= ${minStart}
         AND e."occurredAt" <= ${maxEnd}
         AND e."source" = ANY(${sources}::text[])
         AND e."source" = i."source"
         AND e."occurredAt" >= (i."startAt"::timestamptz AT TIME ZONE 'UTC')
         AND e."occurredAt" <= (i."endAt"::timestamptz AT TIME ZONE 'UTC')
         AND (
           i."deviceIds" IS NULL
           OR e."deviceId" IN (SELECT jsonb_array_elements_text(i."deviceIds"))
         )
        GROUP BY i."intervalId", e."source", e."model"
      `,
      getEffectivePrices()
    ]);

    prices = resolvedPrices;
    for (const row of usageRows) {
      const list = usageRowsByIntervalId.get(row.intervalId) ?? [];
      list.push(row);
      usageRowsByIntervalId.set(row.intervalId, list);
    }
  }

  const usageAggregateByIntervalId = new Map<string, IntervalUsageAggregate>();
  for (const iv of allIntervals) {
    const rows = usageRowsByIntervalId.get(iv.intervalId) ?? [];
    const matchingRows: Array<{
      model: string | null;
      inputTokens: number;
      cachedInputTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
    }> = [];
    let totalTokens = 0;
    let unattributedTokens = 0;

    for (const row of rows) {
      const inputTokens = Number(row.inputTokens);
      const cachedInputTokens = Number(row.cachedInputTokens);
      const cacheWriteTokens = Number(row.cacheWriteTokens);
      const outputTokens = Number(row.outputTokens);
      const rowTotal = inputTokens + outputTokens;

      if (iv.provider === "antigravity" && (iv.poolKey === "gemini" || iv.poolKey === "thirdParty")) {
        const modelPool = classifyAntigravityModel(row.model);
        if (modelPool === null) {
          unattributedTokens += rowTotal;
          continue;
        }
        if (modelPool !== iv.poolKey) {
          continue;
        }
      }

      totalTokens += rowTotal;
      matchingRows.push({
        model: row.model,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens
      });
    }

    const { cost: costUsd, unpricedTokens } = sumCostAcrossModels(matchingRows, prices);
    usageAggregateByIntervalId.set(iv.intervalId, {
      costUsd,
      unpricedTokens,
      totalTokens,
      unattributedTokens
    });
  }

  const byProvider: Partial<Record<QuotaProviderId, ProviderEquivalentEstimate>> = {};
  for (const state of providerStates) {
    const pools: PoolEquivalentEstimate[] = state.candidates.map((candidate) =>
      computePoolEquivalentEstimate({
        candidate,
        usageByIntervalId: usageAggregateByIntervalId,
        multiAccountCaveat: state.multiAccountCaveat
      })
    );
    byProvider[state.provider] = combineProviderEquivalentEstimate({
      provider: state.provider,
      accountKey: state.accountKey,
      source: state.source,
      pools,
      multiAccountCaveat: state.multiAccountCaveat,
      deviceScoped: state.deviceScoped,
      planChangedWithinLookback: state.planChangedWithinLookback,
      currentPlanLabel: state.currentPlanLabel
    });
  }

  return {
    computedAt: new Date(nowMs).toISOString(),
    lookbackDays: EQUIVALENT_LOOKBACK_DAYS,
    byProvider,
    totals: summarizeEquivalentMonthlyTotals(byProvider)
  };
}

export const getSubscriptionEquivalentMonthly = cache(
  (userId: string): Promise<SubscriptionEquivalentSummary> =>
    withFreshCache({
      key: `quota:equiv-monthly:${userId}`,
      ttlMs: CACHE_TTL_MS,
      tags: [
        CACHE_TAGS.quota(userId),
        CACHE_TAGS.quotaAll(),
        CACHE_TAGS.usage(userId),
        CACHE_TAGS.usageAll(),
        CACHE_TAGS.modelPrices()
      ],
      compute: () => computeSubscriptionEquivalentMonthly(userId)
    })
);
