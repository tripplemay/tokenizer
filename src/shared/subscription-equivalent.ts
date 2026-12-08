import { formatUsd } from "@/shared/format";
import type { AntigravityBucketKey, QuotaProviderId } from "@/shared/quota-presentation";

export const EQUIVALENT_MONTH_SECONDS = 30 * 86_400; // 2,592,000s standard month
export const EQUIVALENT_LOOKBACK_DAYS = 30;
export const EQUIVALENT_SNAPSHOT_BUFFER_DAYS = 8;
export const CYCLE_RESET_TOLERANCE_MS = 120_000;
export const RESET_SKEW_TOLERANCE_MS = 60_000;
export const UTILIZATION_DROP_EPSILON = 0.005;
export const ZERO_ANCHOR_UTILIZATION_EPSILON = 0.005;
export const SATURATION_UTILIZATION = 0.999;
export const MIN_SEGMENT_QUOTA_DELTA = 0.01;
export const MIN_EFFECTIVE_WINDOW_UNITS = 0.05;
export const HIGH_CONFIDENCE_MONTH_SHARE = 0.25;
export const MEDIUM_CONFIDENCE_MONTH_SHARE = 0.05;
export const LONG_WINDOW_MIN_SECONDS = 86_400;
export const UNPRICED_HIGH_RATIO = 0.1;

export type EquivalentEstimateStatus =
  | "ok"
  | "insufficient_sample"
  | "no_usage_events"
  | "unpriced_only"
  | "missing_window_duration";

export type EquivalentConfidence = "high" | "medium" | "low";
export type EquivalentPoolKey = "default" | "gemini" | "thirdParty";
export type GrokProductBasis = "GrokBuild" | "total_pool";

export type QuotaHistoryPoint = {
  provider: QuotaProviderId;
  accountKey: string;
  windowKey: string;
  utilization: number | null;
  resetsAt: string | null;
  capturedAt: string;
  capturedBy: string | null;
  rawJson: unknown;
};

export type CandidateQuotaInterval = {
  intervalId: string;
  provider: QuotaProviderId;
  poolKey: EquivalentPoolKey;
  source: string;
  accountKey: string;
  windowKey: string;
  windowSeconds: number;
  startAtIso: string;
  endAtIso: string;
  quotaDelta: number;
  monthQuotaShare: number;
  deviceIds: string[] | null;
  anchorMode: "full_cycle" | "delta_only";
  grokProductBasis: GrokProductBasis | null;
};

export type PoolEquivalentEstimate = {
  poolKey: EquivalentPoolKey;
  status: EquivalentEstimateStatus;
  equivalentMonthlyUsd: number | null;
  observedCostUsd: number;
  observedMonthShare: number;
  observedWindowUnits: number;
  cycleCount: number;
  windowKey: string | null;
  windowSeconds: number | null;
  unpricedTokens: number;
  totalTokens: number;
  unattributedTokens: number;
  confidence: EquivalentConfidence | null;
  usedShortWindowFallback: boolean;
  grokProductBasis: GrokProductBasis | null;
};

export type ProviderEquivalentEstimate = {
  provider: QuotaProviderId;
  accountKey: string;
  source: string;
  status: EquivalentEstimateStatus;
  equivalentMonthlyUsd: number | null;
  observedCostUsd: number;
  observedMonthShare: number;
  observedWindowUnits: number;
  cycleCount: number;
  windowKey: string | null;
  windowSeconds: number | null;
  unpricedTokens: number;
  totalTokens: number;
  unattributedTokens: number;
  confidence: EquivalentConfidence | null;
  pools: PoolEquivalentEstimate[];
  partialPools: boolean;
  multiAccountCaveat: boolean;
  deviceScoped: boolean;
  planChangedWithinLookback: boolean;
  currentPlanLabel: string | null;
  usedShortWindowFallback: boolean;
  grokProductBasis: GrokProductBasis | null;
};

export type EquivalentMonthlyTotals = {
  totalEquivalentMonthlyUsd: number | null;
  includedProviderCount: number;
  activeProviderCount: number;
  hasPartialEstimate: boolean;
};

export type SubscriptionEquivalentSummary = {
  computedAt: string;
  lookbackDays: number;
  byProvider: Partial<Record<QuotaProviderId, ProviderEquivalentEstimate>>;
  totals: EquivalentMonthlyTotals;
};

export type EquivalentProviderSpec = {
  provider: QuotaProviderId;
  source: string;
  supportsPlanScoping: boolean;
  preferredWindowOrder: readonly string[] | null;
  grokProductKey: string | null;
};

export const EQUIVALENT_PROVIDER_SPECS: Record<QuotaProviderId, EquivalentProviderSpec> = {
  "codex-chatgpt": {
    provider: "codex-chatgpt",
    source: "codex",
    supportsPlanScoping: true,
    preferredWindowOrder: ["rate_limit_secondary", "rate_limit_primary"],
    grokProductKey: null
  },
  antigravity: {
    provider: "antigravity",
    source: "antigravity",
    supportsPlanScoping: false,
    preferredWindowOrder: null,
    grokProductKey: null
  },
  "grok-build": {
    provider: "grok-build",
    source: "grok-build",
    supportsPlanScoping: true,
    preferredWindowOrder: ["credits_pool"],
    grokProductKey: "grokbuild"
  },
  cursor: {
    provider: "cursor",
    source: "cursor",
    supportsPlanScoping: true,
    preferredWindowOrder: ["plan_included"],
    grokProductKey: null
  },
  "kimi-code": {
    provider: "kimi-code",
    source: "kimicode",
    supportsPlanScoping: false,
    preferredWindowOrder: ["limit_month_code", "limit_month_total", "limit_7d", "limit_5h"],
    grokProductKey: null
  }
};

export const EQUIVALENT_PROVIDER_ORDER: readonly QuotaProviderId[] = [
  "codex-chatgpt",
  "antigravity",
  "grok-build",
  "cursor",
  "kimi-code"
];

type ParsedPoint = QuotaHistoryPoint & {
  capturedAtMs: number;
  resetsAtMs: number;
  rawUtilization: number;
  grokProductUtil: number | null;
  windowSeconds: number;
};

export type IntervalUsageAggregate = {
  costUsd: number;
  unpricedTokens: number;
  totalTokens: number;
  unattributedTokens: number;
};

export type WindowSelectionCandidate = {
  poolKey: EquivalentPoolKey;
  windowKey: string;
  windowSeconds: number | null;
  missingDurationOnly: boolean;
  intervals: Array<CandidateQuotaInterval & { cycleKey: string }>;
  observedWindowUnits: number;
  earliestWindowStartMs: number | null;
};

const CONFIDENCE_RANK: Record<EquivalentConfidence, number> = {
  low: 0,
  medium: 1,
  high: 2
};

const NON_OK_PRIORITY: Record<Exclude<EquivalentEstimateStatus, "ok">, number> = {
  unpriced_only: 4,
  no_usage_events: 3,
  insufficient_sample: 2,
  missing_window_duration: 1
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function extractQuotaWindowSeconds(rawJson: unknown): number | null {
  if (!isPlainObject(rawJson)) return null;
  const validSeconds = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  if (validSeconds(rawJson.limit_window_seconds)) {
    return rawJson.limit_window_seconds;
  }
  if (typeof rawJson.window_minutes === "number" && Number.isFinite(rawJson.window_minutes)) {
    const secs = Math.round(rawJson.window_minutes * 60);
    if (validSeconds(secs) && rawJson.window_minutes * 60 === secs) {
      return secs;
    }
  }
  return null;
}

export function extractGrokProductUtilization(rawJson: unknown, productKey = "grokbuild"): number | null {
  if (!isPlainObject(rawJson) || !Array.isArray(rawJson.products)) return null;
  const normalizedTarget = productKey.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalizedTarget) return null;

  for (const item of rawJson.products) {
    if (!isPlainObject(item)) continue;
    const rawName = typeof item.product === "string" ? item.product : "";
    const normalizedName = rawName.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (normalizedName !== normalizedTarget) continue;
    const pct = item.usagePercent;
    if (typeof pct === "number" && Number.isFinite(pct) && pct >= 0 && pct <= 100) {
      return pct / 100;
    }
  }
  return null;
}

export function classifyAntigravityModel(model: string | null | undefined): AntigravityBucketKey | null {
  if (typeof model !== "string") return null;
  let normalized = model.trim().toLowerCase();
  if (!normalized) return null;
  normalized = normalized.replace(/^(?:google\/|models\/|antigravity\/)+/, "");
  if (!normalized) return null;
  if (normalized.startsWith("gemini")) return "gemini";
  return "thirdParty";
}

export function classifyAntigravityWindowKey(window: { windowKey: string; rawJson: unknown }): AntigravityBucketKey | null {
  if (isPlainObject(window.rawJson) && typeof window.rawJson.group === "string") {
    const group = window.rawJson.group.trim().toLowerCase();
    if (group) {
      if (group.includes("gemini")) return "gemini";
      if (group.includes("claude") || group.includes("gpt") || group.includes("3p") || group.includes("third")) {
        return "thirdParty";
      }
    }
  }
  const key = window.windowKey.trim().toLowerCase();
  if (key.startsWith("gemini")) return "gemini";
  if (key.startsWith("3p")) return "thirdParty";
  return null;
}

export function resolveCurrentPlanCutoff(
  planPoints: Array<{ capturedAt: string; rawJson: unknown }>,
  lookbackStartMs: number,
  nowMs: number
): { planChangedWithinLookback: boolean; currentPlanLabel: string | null; planCutoffMs: number | null } {
  const valid: Array<{ capturedAtMs: number; label: string }> = [];
  for (const point of planPoints) {
    const capturedAtMs = parseIsoMs(point.capturedAt);
    if (capturedAtMs == null || capturedAtMs > nowMs) continue;
    if (!isPlainObject(point.rawJson) || typeof point.rawJson.label !== "string") continue;
    const label = point.rawJson.label.trim();
    if (!label) continue;
    valid.push({ capturedAtMs, label });
  }
  if (valid.length === 0) {
    return { planChangedWithinLookback: false, currentPlanLabel: null, planCutoffMs: null };
  }
  valid.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  const currentPlanLabel = valid[valid.length - 1].label;
  let runStartIdx = valid.length - 1;
  while (runStartIdx > 0 && valid[runStartIdx - 1].label === currentPlanLabel) {
    runStartIdx -= 1;
  }
  if (runStartIdx > 0 && valid[runStartIdx].capturedAtMs >= lookbackStartMs) {
    return {
      planChangedWithinLookback: true,
      currentPlanLabel,
      planCutoffMs: valid[runStartIdx].capturedAtMs
    };
  }
  return {
    planChangedWithinLookback: false,
    currentPlanLabel,
    planCutoffMs: null
  };
}

export function selectPrimaryAccountKey(points: QuotaHistoryPoint[], nowMs: number): string | null {
  const latestByAccount = new Map<string, number>();
  for (const p of points) {
    const ms = parseIsoMs(p.capturedAt);
    const rank = ms != null && ms <= nowMs ? ms : -Infinity;
    const prev = latestByAccount.get(p.accountKey);
    if (prev === undefined || rank > prev) {
      latestByAccount.set(p.accountKey, rank);
    }
  }
  let bestKey: string | null = null;
  let bestTime = -Infinity;
  for (const [accountKey, ts] of latestByAccount) {
    if (bestKey === null || ts > bestTime || (ts === bestTime && accountKey < bestKey)) {
      bestKey = accountKey;
      bestTime = ts;
    }
  }
  return bestKey;
}

function parseAndGroupCycles(options: {
  points: QuotaHistoryPoint[];
  lookbackStartMs: number;
  planCutoffMs: number | null;
  nowMs: number;
  grokProductKey: string | null;
}): {
  sawMissingDuration: boolean;
  cycles: Array<{
    cycle: ParsedPoint[];
    windowSeconds: number;
    resetsAtMs: number;
    windowStartMs: number;
  }>;
} {
  const { points, lookbackStartMs, planCutoffMs, nowMs, grokProductKey } = options;
  let sawMissingDuration = false;
  const parsed: ParsedPoint[] = [];

  for (const p of points) {
    const capturedAtMs = parseIsoMs(p.capturedAt);
    if (capturedAtMs == null || capturedAtMs > nowMs) continue;
    if (typeof p.utilization !== "number" || !Number.isFinite(p.utilization) || p.utilization < 0 || p.utilization > 1) {
      continue;
    }
    const resetsAtMs = parseIsoMs(p.resetsAt);
    if (resetsAtMs == null) continue;
    if (capturedAtMs > resetsAtMs + RESET_SKEW_TOLERANCE_MS) continue;
    if (planCutoffMs != null && capturedAtMs < planCutoffMs) continue;

    const windowSeconds = extractQuotaWindowSeconds(p.rawJson);
    if (windowSeconds == null) {
      sawMissingDuration = true;
      continue;
    }

    parsed.push({
      ...p,
      capturedAtMs,
      resetsAtMs,
      rawUtilization: p.utilization,
      grokProductUtil: grokProductKey ? extractGrokProductUtilization(p.rawJson, grokProductKey) : null,
      windowSeconds
    });
  }

  if (parsed.length === 0) {
    return { sawMissingDuration, cycles: [] };
  }

  parsed.sort((a, b) =>
    a.capturedAtMs !== b.capturedAtMs ? a.capturedAtMs - b.capturedAtMs : a.rawUtilization - b.rawUtilization
  );

  const rawCycles: ParsedPoint[][] = [];
  for (const point of parsed) {
    const currentCycle = rawCycles[rawCycles.length - 1];
    if (!currentCycle) {
      rawCycles.push([point]);
      continue;
    }
    const anchor = currentCycle[0];
    const sameReset = Math.abs(point.resetsAtMs - anchor.resetsAtMs) <= CYCLE_RESET_TOLERANCE_MS;
    const sameDuration = point.windowSeconds === anchor.windowSeconds;
    if (sameReset && sameDuration) {
      currentCycle.push(point);
    } else {
      rawCycles.push([point]);
    }
  }

  const cycles: Array<{
    cycle: ParsedPoint[];
    windowSeconds: number;
    resetsAtMs: number;
    windowStartMs: number;
  }> = [];

  for (const rawCycle of rawCycles) {
    // Cap cycle at first saturation (>= 99.9%) so post-cap overage never leaks into subscription quota.
    const satIdx = rawCycle.findIndex((p) => p.rawUtilization >= SATURATION_UTILIZATION);
    const cycle = satIdx >= 0 ? rawCycle.slice(0, satIdx + 1) : rawCycle;
    const windowSeconds = cycle[0].windowSeconds;
    const resetsAtMs = cycle[cycle.length - 1].resetsAtMs;
    const windowStartMs = resetsAtMs - windowSeconds * 1000;
    const cycleEndMs = Math.min(cycle[cycle.length - 1].capturedAtMs, resetsAtMs);

    if (cycleEndMs < lookbackStartMs) continue;
    if (planCutoffMs != null && cycleEndMs < planCutoffMs) continue;

    cycles.push({ cycle, windowSeconds, resetsAtMs, windowStartMs });
  }

  return { sawMissingDuration, cycles };
}

export function findEarliestPriorCheckWindowStartMs(options: {
  pointsByWindow: Map<string, QuotaHistoryPoint[]>;
  candidateWindowKeys: string[];
  lookbackStartMs: number;
  planCutoffMs: number | null;
  nowMs: number;
  minObservedCapturedAtMs: number;
}): number | null {
  const {
    pointsByWindow,
    candidateWindowKeys,
    lookbackStartMs,
    planCutoffMs,
    nowMs,
    minObservedCapturedAtMs
  } = options;

  let earliestNeededMs: number | null = null;

  for (const windowKey of candidateWindowKeys) {
    const pts = pointsByWindow.get(windowKey) ?? [];
    if (pts.length === 0) continue;

    const { cycles } = parseAndGroupCycles({
      points: pts,
      lookbackStartMs,
      planCutoffMs,
      nowMs,
      grokProductKey: null
    });

    for (const { cycle, windowStartMs } of cycles) {
      const firstSnap = cycle[0];
      if (
        firstSnap.rawUtilization > ZERO_ANCHOR_UTILIZATION_EPSILON &&
        (planCutoffMs == null || windowStartMs >= planCutoffMs) &&
        windowStartMs < minObservedCapturedAtMs
      ) {
        if (earliestNeededMs === null || windowStartMs < earliestNeededMs) {
          earliestNeededMs = windowStartMs;
        }
      }
    }
  }

  return earliestNeededMs;
}

function buildSegmentsForSingleWindow(options: {
  provider: QuotaProviderId;
  poolKey: EquivalentPoolKey;
  source: string;
  accountKey: string;
  windowKey: string;
  points: QuotaHistoryPoint[];
  lookbackStartMs: number;
  planCutoffMs: number | null;
  nowMs: number;
  grokProductKey: string | null;
  hasPriorBeforeWindowStart?: (windowStartMs: number) => boolean;
}): WindowSelectionCandidate {
  const {
    provider,
    poolKey,
    source,
    accountKey,
    windowKey,
    points,
    lookbackStartMs,
    planCutoffMs,
    nowMs,
    grokProductKey,
    hasPriorBeforeWindowStart
  } = options;

  const { sawMissingDuration, cycles } = parseAndGroupCycles({
    points,
    lookbackStartMs,
    planCutoffMs,
    nowMs,
    grokProductKey
  });

  if (cycles.length === 0) {
    return {
      poolKey,
      windowKey,
      windowSeconds: null,
      missingDurationOnly: sawMissingDuration,
      intervals: [],
      observedWindowUnits: 0,
      earliestWindowStartMs: null
    };
  }

  const intervals: Array<CandidateQuotaInterval & { cycleKey: string }> = [];
  let maxWindowSeconds = 0;
  let earliestWindowStartMs: number | null = null;

  for (let cycleIdx = 0; cycleIdx < cycles.length; cycleIdx += 1) {
    const {
      cycle,
      windowSeconds: cycleWindowSeconds,
      resetsAtMs: cycleResetsAtMs,
      windowStartMs
    } = cycles[cycleIdx];

    maxWindowSeconds = Math.max(maxWindowSeconds, cycleWindowSeconds);
    if (earliestWindowStartMs === null || windowStartMs < earliestWindowStartMs) {
      earliestWindowStartMs = windowStartMs;
    }

    // Split into monotonic increasing sub-segments whenever utilization drops.
    const subSegments: ParsedPoint[][] = [];
    for (const point of cycle) {
      const seg = subSegments[subSegments.length - 1];
      if (!seg) {
        subSegments.push([point]);
        continue;
      }
      const prev = seg[seg.length - 1];
      const rawDrop = point.rawUtilization < prev.rawUtilization - UTILIZATION_DROP_EPSILON;
      const grokDrop =
        grokProductKey != null &&
        point.grokProductUtil != null &&
        prev.grokProductUtil != null &&
        point.grokProductUtil < prev.grokProductUtil - UTILIZATION_DROP_EPSILON;
      if (rawDrop || grokDrop) {
        subSegments.push([point]);
      } else {
        seg.push(point);
      }
    }

    const cycleKey = `${windowKey}:${cycleResetsAtMs}:${cycleIdx}`;

    for (let segIdx = 0; segIdx < subSegments.length; segIdx += 1) {
      const seg = subSegments[segIdx];
      const firstSnap = seg[0];
      const endSnap = seg[seg.length - 1];
      const endMs = Math.min(endSnap.capturedAtMs, cycleResetsAtMs);
      if (endMs < lookbackStartMs) continue;
      if (planCutoffMs != null && endMs < planCutoffMs) continue;

      const canUseCycleAnchor = segIdx === 0 && (planCutoffMs == null || windowStartMs >= planCutoffMs);

      const useGrokProduct =
        grokProductKey != null &&
        endSnap.grokProductUtil != null &&
        (canUseCycleAnchor
          ? firstSnap.rawUtilization <= ZERO_ANCHOR_UTILIZATION_EPSILON
            ? firstSnap.grokProductUtil != null
            : hasPriorBeforeWindowStart?.(windowStartMs)
              ? true
              : firstSnap.grokProductUtil != null
          : firstSnap.grokProductUtil != null);

      const startUtil = useGrokProduct ? firstSnap.grokProductUtil! : firstSnap.rawUtilization;
      const endUtil = useGrokProduct ? endSnap.grokProductUtil! : endSnap.rawUtilization;
      const grokProductBasis: GrokProductBasis | null =
        grokProductKey != null ? (useGrokProduct ? "GrokBuild" : "total_pool") : null;

      let startMs: number;
      let delta: number;
      let anchorMode: "full_cycle" | "delta_only";

      if (canUseCycleAnchor && firstSnap.rawUtilization <= ZERO_ANCHOR_UTILIZATION_EPSILON) {
        startMs = Math.max(firstSnap.capturedAtMs, windowStartMs);
        delta = endUtil - startUtil;
        anchorMode = "full_cycle";
      } else if (canUseCycleAnchor && hasPriorBeforeWindowStart?.(windowStartMs)) {
        startMs = windowStartMs;
        delta = endUtil;
        anchorMode = "full_cycle";
      } else {
        startMs = firstSnap.capturedAtMs;
        delta = endUtil - startUtil;
        anchorMode = "delta_only";
      }

      if (endMs <= startMs) continue;
      if (!Number.isFinite(delta) || delta < MIN_SEGMENT_QUOTA_DELTA) continue;

      const monthQuotaShare = delta * (cycleWindowSeconds / EQUIVALENT_MONTH_SECONDS);
      intervals.push({
        intervalId: `${provider}:${poolKey}:${windowKey}:${cycleIdx}:${segIdx}`,
        provider,
        poolKey,
        source,
        accountKey,
        windowKey,
        windowSeconds: cycleWindowSeconds,
        startAtIso: new Date(startMs).toISOString(),
        endAtIso: new Date(endMs).toISOString(),
        quotaDelta: delta,
        monthQuotaShare,
        deviceIds: null,
        anchorMode,
        grokProductBasis,
        cycleKey
      });
    }
  }

  const observedWindowUnits = intervals.reduce((acc, item) => acc + item.quotaDelta, 0);
  return {
    poolKey,
    windowKey,
    windowSeconds: maxWindowSeconds > 0 ? maxWindowSeconds : null,
    missingDurationOnly: sawMissingDuration && intervals.length === 0,
    intervals,
    observedWindowUnits,
    earliestWindowStartMs
  };
}

export function selectPoolCandidateIntervals(options: {
  provider: QuotaProviderId;
  poolKey: EquivalentPoolKey;
  accountKey: string;
  pointsByWindow: Map<string, QuotaHistoryPoint[]>;
  candidateWindowOrder: string[];
  lookbackStartMs: number;
  planCutoffMs: number | null;
  nowMs: number;
  hasPriorBeforeWindowStart?: (windowStartMs: number) => boolean;
}): WindowSelectionCandidate {
  const spec = EQUIVALENT_PROVIDER_SPECS[options.provider];
  const candidates: WindowSelectionCandidate[] = [];

  for (const windowKey of options.candidateWindowOrder) {
    const pts = options.pointsByWindow.get(windowKey) ?? [];
    if (pts.length === 0) continue;
    const candidate = buildSegmentsForSingleWindow({
      provider: options.provider,
      poolKey: options.poolKey,
      source: spec.source,
      accountKey: options.accountKey,
      windowKey,
      points: pts,
      lookbackStartMs: options.lookbackStartMs,
      planCutoffMs: options.planCutoffMs,
      nowMs: options.nowMs,
      grokProductKey: spec.grokProductKey,
      hasPriorBeforeWindowStart: options.hasPriorBeforeWindowStart
    });
    candidates.push(candidate);
  }

  if (candidates.length === 0) {
    return {
      poolKey: options.poolKey,
      windowKey: options.candidateWindowOrder[0] ?? "",
      windowSeconds: null,
      missingDurationOnly: false,
      intervals: [],
      observedWindowUnits: 0,
      earliestWindowStartMs: null
    };
  }

  const sufficient = candidates.find((c) => c.observedWindowUnits >= MIN_EFFECTIVE_WINDOW_UNITS);
  if (sufficient) return sufficient;

  const withPositiveUnits = candidates.find((c) => c.observedWindowUnits > 0);
  if (withPositiveUnits) return withPositiveUnits;

  const withMissingDuration = candidates.find((c) => c.missingDurationOnly);
  if (withMissingDuration) return withMissingDuration;

  return candidates[0];
}

export function getAntigravityWindowOrderForPool(
  points: QuotaHistoryPoint[],
  poolKey: AntigravityBucketKey,
  nowMs: number
): string[] {
  const maxSecondsByWindow = new Map<string, number>();
  for (const p of points) {
    if (classifyAntigravityWindowKey({ windowKey: p.windowKey, rawJson: p.rawJson }) !== poolKey) continue;
    const ms = parseIsoMs(p.capturedAt);
    if (ms == null || ms > nowMs) continue;
    const secs = extractQuotaWindowSeconds(p.rawJson) ?? 0;
    const prev = maxSecondsByWindow.get(p.windowKey) ?? 0;
    if (secs > prev) maxSecondsByWindow.set(p.windowKey, secs);
  }
  return Array.from(maxSecondsByWindow.entries())
    .sort((a, b) => (a[1] !== b[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key]) => key);
}

export function detectMultiAccountAttribution(options: {
  provider: QuotaProviderId;
  primaryAccountKey: string;
  primaryIntervals: CandidateQuotaInterval[];
  allProviderPoints: QuotaHistoryPoint[];
  lookbackStartMs: number;
  nowMs: number;
}): { mode: "all_devices" | "device_scoped"; deviceIds: string[] | null; caveat: boolean } {
  const { provider, primaryAccountKey, primaryIntervals, allProviderPoints, lookbackStartMs, nowMs } = options;
  if (primaryIntervals.length === 0) {
    return { mode: "all_devices", deviceIds: null, caveat: false };
  }

  const byAccount = new Map<string, QuotaHistoryPoint[]>();
  for (const p of allProviderPoints) {
    const list = byAccount.get(p.accountKey) ?? [];
    list.push(p);
    byAccount.set(p.accountKey, list);
  }

  if (byAccount.size <= 1) {
    return { mode: "all_devices", deviceIds: null, caveat: false };
  }

  const intervalsOverlap = (aStart: number, aEnd: number, bStart: number, bEnd: number) =>
    aStart <= bEnd && bStart <= aEnd;

  const primarySpans = primaryIntervals.map((iv) => ({
    start: Date.parse(iv.startAtIso),
    end: Date.parse(iv.endAtIso)
  }));

  const overlappingAccounts = new Set<string>([primaryAccountKey]);
  const spec = EQUIVALENT_PROVIDER_SPECS[provider];

  for (const [accountKey, pts] of byAccount) {
    if (accountKey === primaryAccountKey) continue;
    const byWindow = new Map<string, QuotaHistoryPoint[]>();
    for (const p of pts) {
      if (p.windowKey === "plan") continue;
      const list = byWindow.get(p.windowKey) ?? [];
      list.push(p);
      byWindow.set(p.windowKey, list);
    }

    let isOverlappingActive = false;
    for (const [windowKey, winPts] of byWindow) {
      const candidate = buildSegmentsForSingleWindow({
        provider,
        poolKey: "default",
        source: spec.source,
        accountKey,
        windowKey,
        points: winPts,
        lookbackStartMs,
        planCutoffMs: null,
        nowMs,
        grokProductKey: null
      });
      for (const iv of candidate.intervals) {
        const ivStart = Date.parse(iv.startAtIso);
        const ivEnd = Date.parse(iv.endAtIso);
        if (primarySpans.some((ps) => intervalsOverlap(ps.start, ps.end, ivStart, ivEnd))) {
          isOverlappingActive = true;
          break;
        }
      }
      if (isOverlappingActive) break;
    }
    if (isOverlappingActive) {
      overlappingAccounts.add(accountKey);
    }
  }

  if (overlappingAccounts.size <= 1) {
    return { mode: "all_devices", deviceIds: null, caveat: false };
  }

  const devicesByAccount = new Map<string, Set<string>>();
  for (const accountKey of overlappingAccounts) {
    const pts = byAccount.get(accountKey) ?? [];
    const devices = new Set<string>();
    for (const p of pts) {
      const ms = parseIsoMs(p.capturedAt);
      if (ms == null || ms < lookbackStartMs || ms > nowMs) continue;
      if (typeof p.capturedBy === "string" && p.capturedBy.trim()) {
        devices.add(p.capturedBy.trim());
      }
    }
    if (devices.size === 0) {
      return { mode: "all_devices", deviceIds: null, caveat: true };
    }
    devicesByAccount.set(accountKey, devices);
  }

  const primaryDevices = devicesByAccount.get(primaryAccountKey)!;
  for (const [accountKey, devices] of devicesByAccount) {
    if (accountKey === primaryAccountKey) continue;
    for (const dev of primaryDevices) {
      if (devices.has(dev)) {
        return { mode: "all_devices", deviceIds: null, caveat: true };
      }
    }
  }

  return {
    mode: "device_scoped",
    deviceIds: Array.from(primaryDevices).sort(),
    caveat: false
  };
}

export function computePoolEquivalentEstimate(options: {
  candidate: WindowSelectionCandidate;
  usageByIntervalId: Map<string, IntervalUsageAggregate>;
  multiAccountCaveat: boolean;
}): PoolEquivalentEstimate {
  const { candidate, usageByIntervalId, multiAccountCaveat } = options;

  let observedCostUsd = 0;
  let observedMonthShare = 0;
  let unpricedTokens = 0;
  let totalTokens = 0;
  let unattributedTokens = 0;
  const distinctCycles = new Set<string>();
  let usedGrokBuildBasis = false;
  let usedTotalPoolBasis = false;

  for (const iv of candidate.intervals) {
    observedMonthShare += iv.monthQuotaShare;
    distinctCycles.add(iv.cycleKey);
    if (iv.grokProductBasis === "GrokBuild") usedGrokBuildBasis = true;
    if (iv.grokProductBasis === "total_pool") usedTotalPoolBasis = true;

    const usage = usageByIntervalId.get(iv.intervalId);
    if (usage) {
      observedCostUsd += usage.costUsd;
      unpricedTokens += usage.unpricedTokens;
      totalTokens += usage.totalTokens;
      unattributedTokens += usage.unattributedTokens;
    }
  }

  const usedShortWindowFallback =
    candidate.windowSeconds != null && candidate.windowSeconds < LONG_WINDOW_MIN_SECONDS;

  const grokProductBasis: GrokProductBasis | null = usedTotalPoolBasis
    ? "total_pool"
    : usedGrokBuildBasis
      ? "GrokBuild"
      : null;

  let status: EquivalentEstimateStatus;
  let equivalentMonthlyUsd: number | null = null;
  let confidence: EquivalentConfidence | null = null;

  if (candidate.missingDurationOnly && candidate.intervals.length === 0) {
    status = "missing_window_duration";
  } else if (candidate.observedWindowUnits < MIN_EFFECTIVE_WINDOW_UNITS || observedMonthShare <= 0) {
    status = "insufficient_sample";
  } else if (totalTokens === 0 && observedCostUsd <= 0) {
    status = "no_usage_events";
  } else if (observedCostUsd <= 0 && unpricedTokens > 0) {
    status = "unpriced_only";
  } else {
    status = "ok";
    equivalentMonthlyUsd = observedCostUsd / observedMonthShare;
    const unpricedRatio = totalTokens > 0 ? unpricedTokens / totalTokens : 0;
    if (multiAccountCaveat || usedShortWindowFallback || unpricedRatio >= UNPRICED_HIGH_RATIO) {
      confidence = "low";
    } else if (observedMonthShare >= HIGH_CONFIDENCE_MONTH_SHARE) {
      confidence = "high";
    } else if (observedMonthShare >= MEDIUM_CONFIDENCE_MONTH_SHARE) {
      confidence = "medium";
    } else {
      confidence = "low";
    }
  }

  return {
    poolKey: candidate.poolKey,
    status,
    equivalentMonthlyUsd,
    observedCostUsd,
    observedMonthShare,
    observedWindowUnits: candidate.observedWindowUnits,
    cycleCount: distinctCycles.size,
    windowKey: candidate.windowKey || null,
    windowSeconds: candidate.windowSeconds,
    unpricedTokens,
    totalTokens,
    unattributedTokens,
    confidence,
    usedShortWindowFallback,
    grokProductBasis
  };
}

export function combineProviderEquivalentEstimate(options: {
  provider: QuotaProviderId;
  accountKey: string;
  source: string;
  pools: PoolEquivalentEstimate[];
  multiAccountCaveat: boolean;
  deviceScoped: boolean;
  planChangedWithinLookback: boolean;
  currentPlanLabel: string | null;
}): ProviderEquivalentEstimate {
  const {
    provider,
    accountKey,
    source,
    pools,
    multiAccountCaveat,
    deviceScoped,
    planChangedWithinLookback,
    currentPlanLabel
  } = options;

  if (pools.length === 0) {
    return {
      provider,
      accountKey,
      source,
      status: "insufficient_sample",
      equivalentMonthlyUsd: null,
      observedCostUsd: 0,
      observedMonthShare: 0,
      observedWindowUnits: 0,
      cycleCount: 0,
      windowKey: null,
      windowSeconds: null,
      unpricedTokens: 0,
      totalTokens: 0,
      unattributedTokens: 0,
      confidence: null,
      pools: [],
      partialPools: false,
      multiAccountCaveat,
      deviceScoped,
      planChangedWithinLookback,
      currentPlanLabel,
      usedShortWindowFallback: false,
      grokProductBasis: null
    };
  }

  if (pools.length === 1) {
    const p = pools[0];
    return {
      provider,
      accountKey,
      source,
      status: p.status,
      equivalentMonthlyUsd: p.equivalentMonthlyUsd,
      observedCostUsd: p.observedCostUsd,
      observedMonthShare: p.observedMonthShare,
      observedWindowUnits: p.observedWindowUnits,
      cycleCount: p.cycleCount,
      windowKey: p.windowKey,
      windowSeconds: p.windowSeconds,
      unpricedTokens: p.unpricedTokens,
      totalTokens: p.totalTokens,
      unattributedTokens: p.unattributedTokens,
      confidence: p.confidence,
      pools,
      partialPools: false,
      multiAccountCaveat,
      deviceScoped,
      planChangedWithinLookback,
      currentPlanLabel,
      usedShortWindowFallback: p.usedShortWindowFallback,
      grokProductBasis: p.grokProductBasis
    };
  }

  const okPools = pools.filter((p) => p.status === "ok" && p.equivalentMonthlyUsd != null);
  const sumCost = pools.reduce((acc, p) => acc + p.observedCostUsd, 0);
  const sumMonthShare = pools.reduce((acc, p) => acc + p.observedMonthShare, 0);
  const sumWindowUnits = pools.reduce((acc, p) => acc + p.observedWindowUnits, 0);
  const sumUnpriced = pools.reduce((acc, p) => acc + p.unpricedTokens, 0);
  const sumTotal = pools.reduce((acc, p) => acc + p.totalTokens, 0);
  const sumUnattributed = pools.reduce((acc, p) => acc + p.unattributedTokens, 0);
  const maxCycles = Math.max(...pools.map((p) => p.cycleCount));

  if (okPools.length > 0) {
    const equivalentMonthlyUsd = okPools.reduce((acc, p) => acc + (p.equivalentMonthlyUsd ?? 0), 0);
    const lowestConfidence = okPools.reduce<EquivalentConfidence>((lowest, p) => {
      if (!p.confidence) return lowest;
      return CONFIDENCE_RANK[p.confidence] < CONFIDENCE_RANK[lowest] ? p.confidence : lowest;
    }, "high");
    return {
      provider,
      accountKey,
      source,
      status: "ok",
      equivalentMonthlyUsd,
      observedCostUsd: okPools.reduce((acc, p) => acc + p.observedCostUsd, 0),
      observedMonthShare: okPools.reduce((acc, p) => acc + p.observedMonthShare, 0),
      observedWindowUnits: okPools.reduce((acc, p) => acc + p.observedWindowUnits, 0),
      cycleCount: Math.max(...okPools.map((p) => p.cycleCount)),
      windowKey: okPools[0].windowKey,
      windowSeconds: okPools[0].windowSeconds,
      unpricedTokens: sumUnpriced,
      totalTokens: sumTotal,
      unattributedTokens: sumUnattributed,
      confidence: lowestConfidence,
      pools,
      partialPools: okPools.length < pools.length,
      multiAccountCaveat,
      deviceScoped,
      planChangedWithinLookback,
      currentPlanLabel,
      usedShortWindowFallback: okPools.some((p) => p.usedShortWindowFallback),
      grokProductBasis: null
    };
  }

  let bestNonOk: Exclude<EquivalentEstimateStatus, "ok"> = "insufficient_sample";
  let bestPriority = -1;
  for (const p of pools) {
    if (p.status === "ok") continue;
    const prio = NON_OK_PRIORITY[p.status];
    if (prio > bestPriority) {
      bestPriority = prio;
      bestNonOk = p.status;
    }
  }

  return {
    provider,
    accountKey,
    source,
    status: bestNonOk,
    equivalentMonthlyUsd: null,
    observedCostUsd: sumCost,
    observedMonthShare: sumMonthShare,
    observedWindowUnits: sumWindowUnits,
    cycleCount: maxCycles,
    windowKey: pools[0].windowKey,
    windowSeconds: pools[0].windowSeconds,
    unpricedTokens: sumUnpriced,
    totalTokens: sumTotal,
    unattributedTokens: sumUnattributed,
    confidence: null,
    pools,
    partialPools: false,
    multiAccountCaveat,
    deviceScoped,
    planChangedWithinLookback,
    currentPlanLabel,
    usedShortWindowFallback: pools.some((p) => p.usedShortWindowFallback),
    grokProductBasis: null
  };
}

export function summarizeEquivalentMonthlyTotals(
  byProvider: Partial<Record<QuotaProviderId, ProviderEquivalentEstimate>>
): EquivalentMonthlyTotals {
  const entries = Object.values(byProvider).filter(
    (item): item is ProviderEquivalentEstimate => item != null
  );
  if (entries.length === 0) {
    return {
      totalEquivalentMonthlyUsd: null,
      includedProviderCount: 0,
      activeProviderCount: 0,
      hasPartialEstimate: false
    };
  }

  const okEntries = entries.filter((e) => e.status === "ok" && e.equivalentMonthlyUsd != null);
  if (okEntries.length === 0) {
    return {
      totalEquivalentMonthlyUsd: null,
      includedProviderCount: 0,
      activeProviderCount: entries.length,
      hasPartialEstimate: false
    };
  }

  const totalEquivalentMonthlyUsd = okEntries.reduce(
    (acc, e) => acc + (e.equivalentMonthlyUsd ?? 0),
    0
  );
  const hasPartialEstimate =
    okEntries.length < entries.length || okEntries.some((e) => e.partialPools);

  return {
    totalEquivalentMonthlyUsd,
    includedProviderCount: okEntries.length,
    activeProviderCount: entries.length,
    hasPartialEstimate
  };
}

export function formatEquivalentMonthlyUsd(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "—";
  }
  if (value >= 100) {
    return `$${Math.round(value).toLocaleString("en-US")}`;
  }
  return formatUsd(value);
}
