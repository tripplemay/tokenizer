import { cache } from "react";
import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { computeSummaryMetrics } from "./summary-metrics";
import { decomposeCost, estimateCost, getModelPrice, sumCostAcrossModels, type ModelPriceRow } from "@/shared/model-pricing";
import { getEffectivePrices } from "./model-prices";
import { CACHE_TAGS, withFreshCache } from "./fresh-cache";
import { DEFAULT_TIMEZONE, normalizeIanaTimezone, resolveTimezone } from "@/shared/timezone";
import { bucketKeys, granularityForSpan, sqlBucket, wallClockToUtc } from "./time-buckets";

// Short-TTL in-memory cache with hard expiration (zero SWR) and immediate
// write-through invalidation on ingest/heartbeat/pricing mutations. Longer 120s
// TTL reduces cold DB scans while keeping every write mutation instantly fresh.
const CACHE_REVALIDATE_SECONDS = 120;
const CACHE_TTL_MS = CACHE_REVALIDATE_SECONDS * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export type RangeOption = "7d" | "30d" | "all";
export type ProjectFilter = "all" | "gitOnly";

// Range filter helpers. "all" returns null so a caller can spread it into
// a where clause without leaking an unbounded `occurredAt`. For 7d/30d, align
// the lower bound to local midnight of the first calendar day in `timezone`
// so Hero KPIs, rankings, and daily charts cover the exact same window.
function rangeStart(range: RangeOption, timezone: string = DEFAULT_TIMEZONE, now: Date = new Date()): Date | null {
  if (range === "all") return null;
  const days = daysForRange(range);
  const dates = localDateRange(timezone, days, now);
  return localRangeStartUtc(dates, timezone, days, now);
}

function rangeWhere(range: RangeOption, tenantId: string, timezone: string = DEFAULT_TIMEZONE): Record<string, unknown> {
  const since = rangeStart(range, timezone);
  return since ? { userId: tenantId, occurredAt: { gte: since } } : { userId: tenantId };
}

// Equal-length prior window in local calendar days for WoW comparison.
// Returns null for "all" since there is no natural "prior" baseline.
function priorWindow(range: RangeOption, now: Date, timezone: string = DEFAULT_TIMEZONE): { gte: Date; lt: Date } | null {
  if (range === "all") return null;
  const days = daysForRange(range);
  const currentDates = localDateRange(timezone, days, now);
  const priorDates = localDateRange(timezone, days * 2, now);
  const lt = localRangeStartUtc(currentDates, timezone, days, now);
  const gte = localRangeStartUtc(priorDates, timezone, days * 2, now);
  return { gte, lt };
}

// New convention: inputTokens (DB) is the total input the model saw
// (raw + cache_write + cache_read). billableTokens is the "fresh" portion:
//   billable = (inputTokens - cachedInputTokens) + outputTokens
// Using Math.max guards against any stale rows where inputTokens < cached.
function billableOf(inputTokens: number, cachedInputTokens: number, outputTokens: number): number {
  const fresh = Math.max(0, inputTokens - cachedInputTokens);
  return fresh + outputTokens;
}

function sumNumeric(value: number | bigint | null | undefined): number {
  if (value == null) return 0;
  return typeof value === "bigint" ? Number(value) : value;
}

async function computeAndCostFor(where: Record<string, unknown>, prices: Record<string, ModelPriceRow>): Promise<{ compute: number; cost: number }> {
  const rows = await prisma.usageEvent.groupBy({
    by: ["model"],
    where,
    _sum: { inputTokens: true, cachedInputTokens: true, cacheWriteTokens: true, outputTokens: true }
  });
  let compute = 0;
  let cost = 0;
  for (const row of rows) {
    const i = row._sum.inputTokens ?? 0;
    const c = row._sum.cachedInputTokens ?? 0;
    const o = row._sum.outputTokens ?? 0;
    const w = row._sum.cacheWriteTokens ?? 0;
    compute += billableOf(i, c, o);
    const dollars = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
    if (dollars != null) cost += dollars;
  }
  return { compute, cost };
}

type SummaryGroupingRow = {
  groupingMask: number | bigint;
  model: string | null;
  projectId: string | null;
  deviceId: string | null;
  events: number | bigint | null;
  totalTokens: number | bigint | null;
  inputTokens: number | bigint | null;
  outputTokens: number | bigint | null;
  cachedInputTokens: number | bigint | null;
  cacheWriteTokens: number | bigint | null;
  reasoningOutputTokens: number | bigint | null;
  fallbackEvents: number | bigint | null;
  unknownProjectTotal: number | bigint | null;
  unknownProjectInput: number | bigint | null;
  unknownProjectOutput: number | bigint | null;
  unknownProjectCached: number | bigint | null;
};

async function getSummaryImpl(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  const prices = await getEffectivePrices();
  const now = new Date();
  const tz = resolveTimezone(timezone);
  const since = rangeStart(range, tz, now);
  const prior = priorWindow(range, now, tz);

  const unknownProjects = await prisma.project.findMany({
    where: { userId: tenantId, name: "Unknown Project" },
    select: { id: true }
  });
  const unknownProjectIds = unknownProjects.map((p) => p.id);
  const sinceFilter = since ? Prisma.sql`AND "occurredAt" >= ${since}` : Prisma.empty;
  const unknownProjectTotalExpr = unknownProjectIds.length
    ? Prisma.sql`SUM("totalTokens") FILTER (WHERE "projectId" = ANY(${unknownProjectIds}::text[]))::bigint`
    : Prisma.sql`0::bigint`;
  const unknownProjectInputExpr = unknownProjectIds.length
    ? Prisma.sql`SUM("inputTokens") FILTER (WHERE "projectId" = ANY(${unknownProjectIds}::text[]))::bigint`
    : Prisma.sql`0::bigint`;
  const unknownProjectOutputExpr = unknownProjectIds.length
    ? Prisma.sql`SUM("outputTokens") FILTER (WHERE "projectId" = ANY(${unknownProjectIds}::text[]))::bigint`
    : Prisma.sql`0::bigint`;
  const unknownProjectCachedExpr = unknownProjectIds.length
    ? Prisma.sql`SUM("cachedInputTokens") FILTER (WHERE "projectId" = ANY(${unknownProjectIds}::text[]))::bigint`
    : Prisma.sql`0::bigint`;

  const [groupingRows, lastEvent, priorMetrics] = await Promise.all([
    prisma.$queryRaw<SummaryGroupingRow[]>(Prisma.sql`
      SELECT
        GROUPING("model", "projectId", "deviceId")::int AS "groupingMask",
        "model",
        "projectId",
        "deviceId",
        COUNT(*)::bigint AS "events",
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM("cacheWriteTokens")::bigint AS "cacheWriteTokens",
        SUM("reasoningOutputTokens")::bigint AS "reasoningOutputTokens",
        COUNT(*) FILTER (WHERE "fallbackFromModel" IS NOT NULL)::bigint AS "fallbackEvents",
        ${unknownProjectTotalExpr} AS "unknownProjectTotal",
        ${unknownProjectInputExpr} AS "unknownProjectInput",
        ${unknownProjectOutputExpr} AS "unknownProjectOutput",
        ${unknownProjectCachedExpr} AS "unknownProjectCached"
      FROM "UsageEvent"
      WHERE "userId" = ${tenantId}
        ${sinceFilter}
      GROUP BY GROUPING SETS (("model"), ("projectId"), ("deviceId"))
    `),
    prisma.usageEvent.findFirst({ where: { userId: tenantId }, orderBy: { occurredAt: "desc" }, select: { occurredAt: true } }),
    prior ? computeAndCostFor({ userId: tenantId, occurredAt: { gte: prior.gte, lt: prior.lt } }, prices) : Promise.resolve(null)
  ]);

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningOutputTokens = 0;
  let eventCount = 0;
  let fallbackEvents = 0;
  let projectCount = 0;
  let deviceCount = 0;
  let unknownProjectTotal = 0;
  let unknownProjectInput = 0;
  let unknownProjectOutput = 0;
  let unknownProjectCached = 0;
  let unknownModelTokens = 0;
  let unknownModelInput = 0;
  let unknownModelOutput = 0;
  let unknownModelCached = 0;
  const costByModelRows: Array<{
    model: string | null;
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
  }> = [];

  for (const row of groupingRows) {
    const mask = Number(row.groupingMask);
    if (mask === 3) {
      // ("model") grouping set
      const rowInput = bigintToNumber(row.inputTokens);
      const rowOutput = bigintToNumber(row.outputTokens);
      const rowCached = bigintToNumber(row.cachedInputTokens);
      const rowCacheWrite = bigintToNumber(row.cacheWriteTokens);
      const rowTotal = bigintToNumber(row.totalTokens);
      totalTokens += rowTotal;
      inputTokens += rowInput;
      outputTokens += rowOutput;
      cachedInputTokens += rowCached;
      cacheWriteTokens += rowCacheWrite;
      reasoningOutputTokens += bigintToNumber(row.reasoningOutputTokens);
      eventCount += bigintToNumber(row.events);
      fallbackEvents += bigintToNumber(row.fallbackEvents);
      unknownProjectTotal += bigintToNumber(row.unknownProjectTotal);
      unknownProjectInput += bigintToNumber(row.unknownProjectInput);
      unknownProjectOutput += bigintToNumber(row.unknownProjectOutput);
      unknownProjectCached += bigintToNumber(row.unknownProjectCached);
      if (row.model === null) {
        unknownModelTokens += rowTotal;
        unknownModelInput += rowInput;
        unknownModelOutput += rowOutput;
        unknownModelCached += rowCached;
      }
      costByModelRows.push({
        model: row.model,
        inputTokens: rowInput,
        cachedInputTokens: rowCached,
        cacheWriteTokens: rowCacheWrite,
        outputTokens: rowOutput
      });
    } else if (mask === 5) {
      // ("projectId") grouping set
      projectCount += 1;
    } else if (mask === 6) {
      // ("deviceId") grouping set
      deviceCount += 1;
    }
  }

  const metrics = computeSummaryMetrics({ inputTokens, outputTokens, cachedInputTokens });
  const { cost: totalCost, unpricedTokens } = sumCostAcrossModels(costByModelRows, prices);

  return {
    range,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    reasoningOutputTokens,
    billableTokens: metrics.billableTokens,
    cacheHitRate: metrics.cacheHitRate,
    totalCost,
    unpricedTokens,
    priorCompute: priorMetrics?.compute ?? null,
    priorCost: priorMetrics?.cost ?? null,
    eventCount,
    projectCount,
    deviceCount,
    lastEventAt: lastEvent?.occurredAt?.toISOString() ?? null,
    unknownProjectTokens: unknownProjectTotal,
    unknownProjectBillable: billableOf(unknownProjectInput, unknownProjectCached, unknownProjectOutput),
    unknownModelTokens,
    unknownModelBillable: billableOf(unknownModelInput, unknownModelCached, unknownModelOutput),
    fallbackEvents
  };
}

type DeviceUsageAgg = {
  deviceId: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningOutputTokens: number;
  cost: number;
  events: number;
  maxOccurredAt: string | null;
};

type CachedDeviceRecord = Prisma.DeviceGetPayload<{ include: { harnessSync: true } }>;

function maxIsoTimestamp(a: string | null, b: Date | string | null | undefined): string | null {
  if (!b) return a;
  const bIso = b instanceof Date ? b.toISOString() : String(b);
  if (!a || bIso > a) return bIso;
  return a;
}

function mergeDevicesWithUsage(devices: CachedDeviceRecord[], usageRows: DeviceUsageAgg[]) {
  const byDevice = new Map(usageRows.map((row) => [row.deviceId, row]));
  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const ids = new Set([...devices.map((device) => device.id), ...byDevice.keys()]);
  return Array.from(ids)
    .map((deviceId) => {
      const agg = byDevice.get(deviceId);
      const device = deviceById.get(deviceId);
      const inputTokens = agg?.inputTokens ?? 0;
      const outputTokens = agg?.outputTokens ?? 0;
      const cachedInputTokens = agg?.cachedInputTokens ?? 0;
      return {
        deviceId,
        name: device?.name ?? deviceId,
        hostname: device?.hostname ?? null,
        platform: device?.platform ?? null,
        lastSeenAt: device?.lastSeenAt?.toISOString() ?? null,
        lastSyncAt: device?.lastSyncAt?.toISOString() ?? null,
        lastEventAt: agg?.maxOccurredAt ?? null,
        agentVersion: device?.agentVersion ?? null,
        agentReleaseVersion: device?.agentReleaseVersion ?? null,
        agentFeatureVersion: device?.agentFeatureVersion ?? null,
        queueDepth: device?.queueDepth ?? null,
        lastError: device?.lastError ?? null,
        lastErrorAt: device?.lastErrorAt?.toISOString() ?? null,
        lastSyncStatus: device?.lastSyncStatus ?? null,
        lastHarnessSyncAt: device?.harnessSync?.attemptedAt?.toISOString() ?? null,
        harnessSyncStatus: device?.harnessSync?.status ?? null,
        harnessDiagnostics: device?.harnessSync?.diagnostics ?? null,
        totalTokens: agg?.totalTokens ?? 0,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        cacheWriteTokens: agg?.cacheWriteTokens ?? 0,
        reasoningOutputTokens: agg?.reasoningOutputTokens ?? 0,
        billableTokens: billableOf(inputTokens, cachedInputTokens, outputTokens),
        cacheHitRate: inputTokens > 0 ? Math.min(1, cachedInputTokens / inputTokens) : 0,
        cost: agg?.cost ?? 0,
        events: agg?.events ?? 0
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? "") || a.name.localeCompare(b.name));
}

async function getDeviceUsageAggImpl(
  tenantId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
): Promise<DeviceUsageAgg[]> {
  const prices = await getEffectivePrices();
  const where = rangeWhere(range, tenantId, resolveTimezone(timezone));
  const costRows = await prisma.usageEvent.groupBy({
    by: ["deviceId", "model"],
    where,
    _sum: {
      totalTokens: true,
      inputTokens: true,
      outputTokens: true,
      cachedInputTokens: true,
      cacheWriteTokens: true,
      reasoningOutputTokens: true
    },
    _count: true,
    _max: { occurredAt: true }
  });

  const byDevice = new Map<string, DeviceUsageAgg>();
  for (const row of costRows) {
    const i = row._sum.inputTokens ?? 0;
    const c = row._sum.cachedInputTokens ?? 0;
    const w = row._sum.cacheWriteTokens ?? 0;
    const o = row._sum.outputTokens ?? 0;
    const prev = byDevice.get(row.deviceId) ?? {
      deviceId: row.deviceId,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningOutputTokens: 0,
      cost: 0,
      events: 0,
      maxOccurredAt: null
    };
    prev.totalTokens += row._sum.totalTokens ?? 0;
    prev.inputTokens += i;
    prev.outputTokens += o;
    prev.cachedInputTokens += c;
    prev.cacheWriteTokens += w;
    prev.reasoningOutputTokens += row._sum.reasoningOutputTokens ?? 0;
    prev.events += row._count;
    const rowCost = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
    if (rowCost != null) prev.cost += rowCost;
    prev.maxOccurredAt = maxIsoTimestamp(prev.maxOccurredAt, row._max.occurredAt);
    byDevice.set(row.deviceId, prev);
  }
  return Array.from(byDevice.values());
}

type DeviceDetailGroupingRow = {
  groupingMask: number | bigint;
  projectId: string | null;
  source: string | null;
  model: string | null;
  events: number | bigint | null;
  totalTokens: number | bigint | null;
  inputTokens: number | bigint | null;
  outputTokens: number | bigint | null;
  cachedInputTokens: number | bigint | null;
  cacheWriteTokens: number | bigint | null;
  reasoningOutputTokens: number | bigint | null;
};

// Detail rollup for a single device. Mirrors getProjectDetail() in shape so
// /devices/[id] can reuse the same table layouts.
export async function getDeviceDetail(
  tenantId: string,
  deviceId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const device = await prisma.device.findFirst({
    where: { id: deviceId, userId: tenantId },
    include: { harnessSync: true }
  });
  if (!device) {
    return {
      device: null,
      totals: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningOutputTokens: 0,
        billableTokens: 0,
        cacheHitRate: 0,
        cost: 0,
        eventCount: 0
      },
      events: [],
      byProject: [],
      byModel: [],
      bySource: []
    };
  }

  const prices = await getEffectivePrices();
  const tz = resolveTimezone(timezone);
  const since = rangeStart(range, tz);
  const where = { deviceId, ...(since ? { userId: tenantId, occurredAt: { gte: since } } : { userId: tenantId }) };
  const sinceFilter = since ? Prisma.sql`AND "occurredAt" >= ${since}` : Prisma.empty;

  const [events, groupingRows] = await Promise.all([
    prisma.usageEvent.findMany({
      where,
      take: 100,
      orderBy: { occurredAt: "desc" },
      select: {
        id: true,
        occurredAt: true,
        workspacePath: true,
        source: true,
        model: true,
        totalTokens: true,
        inputTokens: true,
        outputTokens: true,
        cachedInputTokens: true,
        cacheWriteTokens: true,
        reasoningOutputTokens: true
      }
    }),
    prisma.$queryRaw<DeviceDetailGroupingRow[]>(Prisma.sql`
      SELECT
        GROUPING("projectId", "source", "model")::int AS "groupingMask",
        "projectId",
        "source",
        "model",
        COUNT(*)::bigint AS "events",
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM("cacheWriteTokens")::bigint AS "cacheWriteTokens",
        SUM("reasoningOutputTokens")::bigint AS "reasoningOutputTokens"
      FROM "UsageEvent"
      WHERE "userId" = ${tenantId}
        AND "deviceId" = ${deviceId}
        ${sinceFilter}
      GROUP BY GROUPING SETS (("model"), ("projectId", "model"), ("source", "model"))
    `)
  ]);

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningOutputTokens = 0;
  let deviceCost = 0;
  let eventCount = 0;

  const byModelRows: Array<{
    model: string | null;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    billableTokens: number;
    cost: number;
    events: number;
  }> = [];

  const projectMap = new Map<string, {
    projectId: string | null;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cost: number;
    events: number;
  }>();

  const sourceMap = new Map<string, {
    source: string;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cost: number;
    events: number;
  }>();

  for (const row of groupingRows) {
    const mask = Number(row.groupingMask);
    const t = bigintToNumber(row.totalTokens);
    const i = bigintToNumber(row.inputTokens);
    const o = bigintToNumber(row.outputTokens);
    const c = bigintToNumber(row.cachedInputTokens);
    const w = bigintToNumber(row.cacheWriteTokens);
    const ev = bigintToNumber(row.events);
    const rowCost = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices) ?? 0;

    if (mask === 6) {
      // ("model")
      totalTokens += t;
      inputTokens += i;
      outputTokens += o;
      cachedInputTokens += c;
      cacheWriteTokens += w;
      reasoningOutputTokens += bigintToNumber(row.reasoningOutputTokens);
      deviceCost += rowCost;
      eventCount += ev;
      byModelRows.push({
        model: row.model,
        totalTokens: t,
        inputTokens: i,
        outputTokens: o,
        cachedInputTokens: c,
        billableTokens: billableOf(i, c, o),
        cost: rowCost,
        events: ev
      });
    } else if (mask === 2) {
      // ("projectId", "model")
      const key = row.projectId ?? "__null__";
      const prev = projectMap.get(key) ?? {
        projectId: row.projectId,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cost: 0,
        events: 0
      };
      prev.totalTokens += t;
      prev.inputTokens += i;
      prev.outputTokens += o;
      prev.cachedInputTokens += c;
      prev.cost += rowCost;
      prev.events += ev;
      projectMap.set(key, prev);
    } else if (mask === 4 && row.source !== null) {
      // ("source", "model")
      const prev = sourceMap.get(row.source) ?? {
        source: row.source,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cost: 0,
        events: 0
      };
      prev.totalTokens += t;
      prev.inputTokens += i;
      prev.outputTokens += o;
      prev.cachedInputTokens += c;
      prev.cost += rowCost;
      prev.events += ev;
      sourceMap.set(row.source, prev);
    }
  }

  byModelRows.sort((a, b) => b.totalTokens - a.totalTokens);
  const topProjects = Array.from(projectMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 20);
  const bySource = Array.from(sourceMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((row) => ({
      source: row.source,
      totalTokens: row.totalTokens,
      billableTokens: billableOf(row.inputTokens, row.cachedInputTokens, row.outputTokens),
      cost: row.cost,
      events: row.events
    }));

  // Resolve project names; null projectId rows fall through as "Unknown"
  const projectIds = topProjects.map((r) => r.projectId).filter((id): id is string => Boolean(id));
  const projects = projectIds.length ? await prisma.project.findMany({ where: { id: { in: projectIds }, userId: tenantId } }) : [];
  const projectById = new Map(projects.map((p) => [p.id, p]));

  return {
    device,
    totals: {
      totalTokens,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      reasoningOutputTokens,
      billableTokens: billableOf(inputTokens, cachedInputTokens, outputTokens),
      cacheHitRate: inputTokens > 0 ? Math.min(1, cachedInputTokens / inputTokens) : 0,
      cost: deviceCost,
      eventCount
    },
    events,
    byProject: topProjects.map((row) => {
      const project = row.projectId ? projectById.get(row.projectId) : undefined;
      return {
        projectId: row.projectId,
        name: project?.name ?? "Unknown Project",
        repoKey: project?.repoKey ?? null,
        workspacePath: project?.workspacePath ?? null,
        totalTokens: row.totalTokens,
        billableTokens: billableOf(row.inputTokens, row.cachedInputTokens, row.outputTokens),
        cost: row.cost,
        events: row.events
      };
    }),
    byModel: byModelRows,
    bySource
  };
}

type ModelDetailGroupingRow = {
  groupingMask: number | bigint;
  projectId: string | null;
  deviceId: string | null;
  source: string | null;
  fallbackToModel: string | null;
  fallbackFromModel: string | null;
  events: number | bigint | null;
  totalTokens: number | bigint | null;
  inputTokens: number | bigint | null;
  outputTokens: number | bigint | null;
  cachedInputTokens: number | bigint | null;
  cacheWriteTokens: number | bigint | null;
  reasoningOutputTokens: number | bigint | null;
};

// Detail rollup for a single model string. Exact match — date-suffixed variants
// (e.g. claude-haiku-4-5-20251001) drill in as their own page. Mirrors
// getDeviceDetail but adds a by-device breakdown and is scoped to an arbitrary
// [from, to) window. Not cached (returns Prisma Date objects on `events`).
export async function getModelDetail(tenantId: string, model: string, fromMs: number, toMs: number) {
  const prices = await getEffectivePrices();
  const from = new Date(fromMs);
  const to = new Date(toMs);
  const where = { userId: tenantId, model, occurredAt: { gte: from, lt: to } };
  const [events, groupingRows] = await Promise.all([
    prisma.usageEvent.findMany({
      where,
      take: 100,
      orderBy: { occurredAt: "desc" },
      select: {
        id: true,
        occurredAt: true,
        source: true,
        inputTokens: true,
        outputTokens: true,
        totalTokens: true,
        cachedInputTokens: true,
        cacheWriteTokens: true
      }
    }),
    prisma.$queryRaw<ModelDetailGroupingRow[]>(Prisma.sql`
      SELECT
        GROUPING("projectId", "deviceId", "source", "fallbackToModel", "fallbackFromModel")::int AS "groupingMask",
        "projectId",
        "deviceId",
        "source",
        "fallbackToModel",
        "fallbackFromModel",
        COUNT(*)::bigint AS "events",
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM("cacheWriteTokens")::bigint AS "cacheWriteTokens",
        SUM("reasoningOutputTokens")::bigint AS "reasoningOutputTokens"
      FROM "UsageEvent"
      WHERE "userId" = ${tenantId}
        AND "model" = ${model}
        AND "occurredAt" >= ${from}
        AND "occurredAt" < ${to}
      GROUP BY GROUPING SETS ((), ("projectId"), ("deviceId"), ("source"), ("fallbackToModel"), ("fallbackFromModel"))
    `)
  ]);

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningOutputTokens = 0;
  let eventCount = 0;

  const byProjectRows: Array<{
    projectId: string | null;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    events: number;
  }> = [];
  const byDeviceRows: Array<{
    deviceId: string;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    events: number;
  }> = [];
  const bySourceRows: Array<{
    source: string;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    events: number;
  }> = [];
  const fallbackOutRows: Array<{
    model: string;
    events: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
  }> = [];
  const fallbackInRows: Array<{
    model: string;
    events: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
  }> = [];

  for (const row of groupingRows) {
    const mask = Number(row.groupingMask);
    const t = bigintToNumber(row.totalTokens);
    const i = bigintToNumber(row.inputTokens);
    const o = bigintToNumber(row.outputTokens);
    const c = bigintToNumber(row.cachedInputTokens);
    const w = bigintToNumber(row.cacheWriteTokens);
    const ev = bigintToNumber(row.events);

    if (mask === 31) {
      totalTokens = t;
      inputTokens = i;
      outputTokens = o;
      cachedInputTokens = c;
      cacheWriteTokens = w;
      reasoningOutputTokens = bigintToNumber(row.reasoningOutputTokens);
      eventCount = ev;
    } else if (mask === 15) {
      byProjectRows.push({ projectId: row.projectId, totalTokens: t, inputTokens: i, outputTokens: o, cachedInputTokens: c, cacheWriteTokens: w, events: ev });
    } else if (mask === 23 && row.deviceId !== null) {
      byDeviceRows.push({ deviceId: row.deviceId, totalTokens: t, inputTokens: i, outputTokens: o, cachedInputTokens: c, cacheWriteTokens: w, events: ev });
    } else if (mask === 27 && row.source !== null) {
      bySourceRows.push({ source: row.source, totalTokens: t, inputTokens: i, outputTokens: o, cachedInputTokens: c, cacheWriteTokens: w, events: ev });
    } else if (mask === 29 && row.fallbackToModel !== null) {
      fallbackOutRows.push({ model: row.fallbackToModel, events: ev, totalTokens: t, inputTokens: i, outputTokens: o, cachedInputTokens: c, cacheWriteTokens: w });
    } else if (mask === 30 && row.fallbackFromModel !== null) {
      fallbackInRows.push({ model: row.fallbackFromModel, events: ev, totalTokens: t, inputTokens: i, outputTokens: o, cachedInputTokens: c, cacheWriteTokens: w });
    }
  }

  byProjectRows.sort((a, b) => b.totalTokens - a.totalTokens);
  const topProjects = byProjectRows.slice(0, 20);
  byDeviceRows.sort((a, b) => b.totalTokens - a.totalTokens);
  const topDevices = byDeviceRows.slice(0, 20);
  bySourceRows.sort((a, b) => b.totalTokens - a.totalTokens);

  // A single model means one unit price for the whole page, so cost for any
  // token bundle is a direct estimateCost() call (0 when the model is unpriced).
  const costOf = (s: { inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number; outputTokens: number }) =>
    estimateCost(model, s, prices) ?? 0;

  const projectIds = topProjects.map((r) => r.projectId).filter((id): id is string => Boolean(id));
  const deviceIds = topDevices.map((r) => r.deviceId);
  const [projects, devices] = await Promise.all([
    projectIds.length
      ? prisma.project.findMany({ where: { id: { in: projectIds }, userId: tenantId } })
      : Promise.resolve([] as Awaited<ReturnType<typeof prisma.project.findMany>>),
    deviceIds.length
      ? prisma.device.findMany({ where: { id: { in: deviceIds }, userId: tenantId } })
      : Promise.resolve([] as Awaited<ReturnType<typeof prisma.device.findMany>>)
  ]);
  const projectById = new Map(projects.map((p) => [p.id, p] as const));
  const deviceById = new Map(devices.map((d) => [d.id, d] as const));

  const tokenAggregate = { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens };

  return {
    model,
    price: getModelPrice(model, prices),
    costBreakdown: decomposeCost(model, tokenAggregate, prices),
    totals: {
      totalTokens,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      reasoningOutputTokens,
      billableTokens: billableOf(inputTokens, cachedInputTokens, outputTokens),
      cacheHitRate: inputTokens > 0 ? Math.min(1, cachedInputTokens / inputTokens) : 0,
      cost: estimateCost(model, tokenAggregate, prices) ?? 0,
      eventCount
    },
    events,
    byProject: topProjects.map((row) => {
      const project = row.projectId ? projectById.get(row.projectId) : undefined;
      return {
        projectId: row.projectId,
        name: project?.name ?? "Unknown Project",
        repoKey: project?.repoKey ?? null,
        workspacePath: project?.workspacePath ?? null,
        totalTokens: row.totalTokens,
        billableTokens: billableOf(row.inputTokens, row.cachedInputTokens, row.outputTokens),
        cost: costOf(row),
        events: row.events
      };
    }),
    byDevice: topDevices.map((row) => {
      const device = deviceById.get(row.deviceId);
      return {
        deviceId: row.deviceId,
        name: device?.name ?? row.deviceId,
        platform: device?.platform ?? null,
        totalTokens: row.totalTokens,
        billableTokens: billableOf(row.inputTokens, row.cachedInputTokens, row.outputTokens),
        cost: costOf(row),
        events: row.events
      };
    }),
    bySource: bySourceRows.map((row) => ({
      source: row.source,
      totalTokens: row.totalTokens,
      billableTokens: billableOf(row.inputTokens, row.cachedInputTokens, row.outputTokens),
      cost: costOf(row),
      events: row.events
    })),
    fallback: {
      out: fallbackOutRows
        .map((row) => ({
          model: row.model,
          events: row.events,
          totalTokens: row.totalTokens,
          outputTokens: row.outputTokens,
          billableTokens: billableOf(row.inputTokens, row.cachedInputTokens, row.outputTokens),
          cost: costOf(row)
        }))
        .sort((a, b) => b.events - a.events),
      in: fallbackInRows
        .map((row) => ({
          model: row.model,
          events: row.events,
          totalTokens: row.totalTokens,
          outputTokens: row.outputTokens,
          billableTokens: billableOf(row.inputTokens, row.cachedInputTokens, row.outputTokens),
          cost: costOf(row)
        }))
        .sort((a, b) => b.events - a.events)
    }
  };
}

type DailyForModelRow = {
  bucket: string;
  totalTokens: bigint | number | null;
  inputTokens: bigint | number | null;
  outputTokens: bigint | number | null;
  cachedInputTokens: bigint | number | null;
  billableTokens: bigint | number | null;
};

// Token trend for a single model over an arbitrary [from, to) window. Bucket
// granularity (hour/day/week) is derived from the span; gaps are zero-filled
// against bucketKeys() so the chart x-axis spans the whole window.
export async function getDailyForModel(
  tenantId: string,
  model: string,
  fromMs: number,
  toMs: number,
  timezone: string = DEFAULT_TIMEZONE,
) {
  const tz = resolveTimezone(timezone);
  const granularity = granularityForSpan(fromMs, toMs);
  const { unit, format } = sqlBucket(granularity);
  const from = new Date(fromMs);
  const to = new Date(toMs);
  const bucketExpr = utcBucketExpr(tz);
  const rows = await prisma.$queryRaw<DailyForModelRow[]>(Prisma.sql`
    WITH buckets AS (
      SELECT
        ${bucketExpr} AS "bucket",
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= ${from} AND "occurredAt" < ${to} AND "userId" = ${tenantId} AND model = ${model}
      GROUP BY 1
    )
    SELECT
      to_char(date_trunc(${unit}, ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}), ${format}) AS bucket,
      SUM("totalTokens")::bigint AS "totalTokens",
      SUM("inputTokens")::bigint AS "inputTokens",
      SUM("outputTokens")::bigint AS "outputTokens",
      SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
      SUM("billableTokens")::bigint AS "billableTokens"
    FROM buckets
    GROUP BY 1
  `);
  const byBucket = new Map(rows.map((row) => [row.bucket, row]));
  return {
    granularity,
    points: bucketKeys(fromMs, toMs, granularity, tz).map((date) => {
      const row = byBucket.get(date);
      return {
        date,
        totalTokens: row ? bigintToNumber(row.totalTokens) : 0,
        inputTokens: row ? bigintToNumber(row.inputTokens) : 0,
        outputTokens: row ? bigintToNumber(row.outputTokens) : 0,
        cachedInputTokens: row ? bigintToNumber(row.cachedInputTokens) : 0,
        billableTokens: row ? bigintToNumber(row.billableTokens) : 0
      };
    })
  };
}

type DailyForDeviceRow = {
  date: Date | string;
  totalTokens: bigint | number | null;
  inputTokens: bigint | number | null;
  outputTokens: bigint | number | null;
  cachedInputTokens: bigint | number | null;
  billableTokens: bigint | number | null;
};

export async function getDailyForDevice(
  tenantId: string,
  deviceId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const tz = resolveTimezone(timezone);
  const days = daysForRange(range);
  const dates = localDateRange(tz, days);
  const since = localRangeStartUtc(dates, tz, days);
  const bucketExpr = utcBucketExpr(tz);
  const rows = await prisma.$queryRaw<DailyForDeviceRow[]>(Prisma.sql`
    WITH buckets AS (
      SELECT
        ${bucketExpr} AS "bucket",
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= ${since} AND "deviceId" = ${deviceId} AND "userId" = ${tenantId}
      GROUP BY 1
    )
    SELECT
      date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::date AS date,
      SUM("totalTokens")::bigint AS "totalTokens",
      SUM("inputTokens")::bigint AS "inputTokens",
      SUM("outputTokens")::bigint AS "outputTokens",
      SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
      SUM("billableTokens")::bigint AS "billableTokens"
    FROM buckets
    GROUP BY 1
  `);
  const byDate = new Map<string, DailyForDeviceRow>();
  for (const row of rows) byDate.set(bucketDateToIso(row.date), row);
  // Zero-fill missing days so the chart x-axis always reaches today_local,
  // even on days with no events.
  return dates.map((date) => {
    const row = byDate.get(date);
    return {
      date,
      totalTokens: row ? bigintToNumber(row.totalTokens) : 0,
      inputTokens: row ? bigintToNumber(row.inputTokens) : 0,
      outputTokens: row ? bigintToNumber(row.outputTokens) : 0,
      cachedInputTokens: row ? bigintToNumber(row.cachedInputTokens) : 0,
      billableTokens: row ? bigintToNumber(row.billableTokens) : 0
    };
  });
}

// Cross-device cost chart. Returns dates + per-device series so the stacked
// area chart on /devices can show how each device contributes to daily spend.
type DailyByDeviceRow = {
  date: Date | string;
  deviceId: string;
  model: string | null;
  input: bigint | number | null;
  cached: bigint | number | null;
  cwrite: bigint | number | null;
  output: bigint | number | null;
};

async function getDailyByDeviceImpl(
  tenantId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const tz = resolveTimezone(timezone);
  const days = daysForRange(range);
  const sortedDates = localDateRange(tz, days);
  const since = localRangeStartUtc(sortedDates, tz, days);
  const bucketExpr = utcBucketExpr(tz);
  const rows = await prisma.$queryRaw<DailyByDeviceRow[]>(Prisma.sql`
    WITH buckets AS (
      SELECT
        ${bucketExpr} AS "bucket",
        "deviceId",
        model,
        SUM("inputTokens")::bigint AS input,
        SUM("cachedInputTokens")::bigint AS cached,
        SUM("cacheWriteTokens")::bigint AS cwrite,
        SUM("outputTokens")::bigint AS output
      FROM "UsageEvent"
      WHERE "occurredAt" >= ${since} AND "userId" = ${tenantId}
      GROUP BY 1, 2, 3
    )
    SELECT
      date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::date AS date,
      "deviceId",
      model,
      SUM(input)::bigint AS input,
      SUM(cached)::bigint AS cached,
      SUM(cwrite)::bigint AS cwrite,
      SUM(output)::bigint AS output
    FROM buckets
    GROUP BY 1, 2, 3
  `);

  const prices = await getEffectivePrices();
  const deviceIds = new Set<string>();
  const byKey = new Map<string, number>();
  for (const row of rows) {
    const date = bucketDateToIso(row.date);
    const cost = estimateCost(row.model, {
      inputTokens: bigintToNumber(row.input),
      cachedInputTokens: bigintToNumber(row.cached),
      cacheWriteTokens: bigintToNumber(row.cwrite),
      outputTokens: bigintToNumber(row.output)
    }, prices);
    if (cost == null) continue;
    deviceIds.add(row.deviceId);
    const key = `${date}|${row.deviceId}`;
    byKey.set(key, (byKey.get(key) ?? 0) + cost);
  }
  const deviceList = Array.from(deviceIds);
  const devices = deviceList.length ? await prisma.device.findMany({ where: { id: { in: deviceList }, userId: tenantId } }) : [];
  const nameById = new Map(devices.map((d) => [d.id, d.name]));
  // Zero-fill missing days so the chart x-axis always reaches today_local,
  // even on days with no events.
  return {
    dates: sortedDates,
    series: deviceList.map((id) => ({
      name: nameById.get(id) ?? id,
      data: sortedDates.map((date) => byKey.get(`${date}|${id}`) ?? 0)
    }))
  };
}

async function getProjectSummaryImpl(
  tenantId: string,
  range: RangeOption = "all",
  filter: ProjectFilter = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const prices = await getEffectivePrices();
  const baseWhere = rangeWhere(range, tenantId, resolveTimezone(timezone));
  let gitProjectIds: string[] | null = null;
  if (filter === "gitOnly") {
    // Filter to Git-backed projects BEFORE Top-20 ranking so valid Git projects
    // outside the unfiltered Top 40 are never silently truncated away.
    const gitProjects = await prisma.project.findMany({
      where: { userId: tenantId, repoKey: { not: null } },
      select: { id: true, repoKey: true },
    });
    gitProjectIds = gitProjects
      .filter((p) => p.repoKey && p.repoKey.trim() !== "")
      .map((p) => p.id);
    if (gitProjectIds.length === 0) return [];
  }
  const where = gitProjectIds ? { ...baseWhere, projectId: { in: gitProjectIds } } : baseWhere;
  const [rows, costRows] = await Promise.all([
    prisma.usageEvent.groupBy({
      by: ["projectId"],
      where,
      _sum: { totalTokens: true, inputTokens: true, outputTokens: true, cachedInputTokens: true, cacheWriteTokens: true },
      _max: { occurredAt: true },
      _count: true,
      orderBy: { _sum: { totalTokens: "desc" } },
      take: 20
    }),
    prisma.usageEvent.groupBy({
      by: ["projectId", "model"],
      where,
      _sum: { inputTokens: true, cachedInputTokens: true, cacheWriteTokens: true, outputTokens: true }
    })
  ]);
  const costByProject = new Map<string, number>();
  for (const row of costRows) {
    const key = row.projectId ?? "__null__";
    const c = estimateCost(row.model, {
      inputTokens: row._sum.inputTokens ?? 0,
      cachedInputTokens: row._sum.cachedInputTokens ?? 0,
      cacheWriteTokens: row._sum.cacheWriteTokens ?? 0,
      outputTokens: row._sum.outputTokens ?? 0
    }, prices);
    if (c == null) continue;
    costByProject.set(key, (costByProject.get(key) ?? 0) + c);
  }
  const projects = await prisma.project.findMany({ where: { id: { in: rows.map((row) => row.projectId).filter(Boolean) as string[] }, userId: tenantId } });
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const out = rows.map((row) => {
    const inputTokens = row._sum.inputTokens ?? 0;
    const outputTokens = row._sum.outputTokens ?? 0;
    const cachedInputTokens = row._sum.cachedInputTokens ?? 0;
    const billableTokens = billableOf(inputTokens, cachedInputTokens, outputTokens);
    const project = row.projectId ? projectById.get(row.projectId) : undefined;
    return {
      projectId: row.projectId,
      name: project?.name ?? "Unknown Project",
      workspacePath: project?.workspacePath ?? null,
      repoKey: project?.repoKey ?? null,
      repoRemote: project?.repoRemote ?? null,
      totalTokens: row._sum.totalTokens ?? 0,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      cacheWriteTokens: row._sum.cacheWriteTokens ?? 0,
      billableTokens,
      cost: costByProject.get(row.projectId ?? "__null__") ?? 0,
      events: row._count,
      avgTokensPerEvent: row._count > 0 ? Math.round((row._sum.totalTokens ?? 0) / row._count) : 0,
      avgBillablePerEvent: row._count > 0 ? Math.round(billableTokens / row._count) : 0,
      lastActiveAt: row._max.occurredAt?.toISOString() ?? null
    };
  });
  const filtered = filter === "gitOnly" ? out.filter((row) => row.repoKey && row.repoKey.trim() !== "") : out;
  return filtered.slice(0, 20);
}

// Per-project (and its sub-tables) need their own model breakdown too — used
// by /projects/[id] to fill Sources / Models tables with cost columns.
export async function getProjectDetail(tenantId: string, projectId: string) {
  const prices = await getEffectivePrices();
  const projectWhere = { userId: tenantId, projectId };
  const [events, sourceModelRows] = await Promise.all([
    prisma.usageEvent.findMany({
      where: projectWhere,
      take: 100,
      orderBy: { occurredAt: "desc" },
      select: {
        id: true,
        occurredAt: true,
        source: true,
        model: true,
        totalTokens: true,
        inputTokens: true,
        outputTokens: true,
        cachedInputTokens: true,
        cacheWriteTokens: true,
        reasoningOutputTokens: true
      }
    }),
    prisma.usageEvent.groupBy({
      by: ["source", "model"],
      where: projectWhere,
      _sum: { totalTokens: true, inputTokens: true, outputTokens: true, cachedInputTokens: true, cacheWriteTokens: true },
      _count: true
    })
  ]);

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;

  const sourceMap = new Map<string, {
    source: string;
    _sum: { totalTokens: number; inputTokens: number; outputTokens: number; cachedInputTokens: number };
    _count: number;
    cost: number;
  }>();
  const modelMap = new Map<string, {
    model: string | null;
    _sum: { totalTokens: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens: number };
    _count: number;
  }>();

  for (const row of sourceModelRows) {
    const t = row._sum.totalTokens ?? 0;
    const i = row._sum.inputTokens ?? 0;
    const o = row._sum.outputTokens ?? 0;
    const c = row._sum.cachedInputTokens ?? 0;
    const w = row._sum.cacheWriteTokens ?? 0;
    totalTokens += t;
    inputTokens += i;
    outputTokens += o;
    cachedInputTokens += c;
    cacheWriteTokens += w;

    const srcPrev = sourceMap.get(row.source) ?? {
      source: row.source,
      _sum: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      _count: 0,
      cost: 0
    };
    srcPrev._sum.totalTokens += t;
    srcPrev._sum.inputTokens += i;
    srcPrev._sum.outputTokens += o;
    srcPrev._sum.cachedInputTokens += c;
    srcPrev._count += row._count;
    const srcCost = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
    if (srcCost != null) srcPrev.cost += srcCost;
    sourceMap.set(row.source, srcPrev);

    const modelKey = row.model ?? "__null__";
    const modPrev = modelMap.get(modelKey) ?? {
      model: row.model,
      _sum: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
      _count: 0
    };
    modPrev._sum.totalTokens += t;
    modPrev._sum.inputTokens += i;
    modPrev._sum.outputTokens += o;
    modPrev._sum.cachedInputTokens += c;
    modPrev._sum.cacheWriteTokens += w;
    modPrev._count += row._count;
    modelMap.set(modelKey, modPrev);
  }

  let projectCost = 0;
  const byModel = Array.from(modelMap.values())
    .map((entry) => {
      const cost = estimateCost(
        entry.model,
        {
          inputTokens: entry._sum.inputTokens,
          cachedInputTokens: entry._sum.cachedInputTokens,
          cacheWriteTokens: entry._sum.cacheWriteTokens,
          outputTokens: entry._sum.outputTokens
        },
        prices
      ) ?? 0;
      projectCost += cost;
      return {
        model: entry.model,
        _sum: {
          totalTokens: entry._sum.totalTokens,
          inputTokens: entry._sum.inputTokens,
          outputTokens: entry._sum.outputTokens,
          cachedInputTokens: entry._sum.cachedInputTokens
        },
        _count: entry._count,
        cost
      };
    })
    .sort((a, b) => (b._sum.totalTokens ?? 0) - (a._sum.totalTokens ?? 0));

  const bySource = Array.from(sourceMap.values())
    .sort((a, b) => (b._sum.totalTokens ?? 0) - (a._sum.totalTokens ?? 0));

  const hasRows = sourceModelRows.length > 0;
  return {
    totals: {
      _sum: {
        totalTokens: hasRows ? totalTokens : null,
        inputTokens: hasRows ? inputTokens : null,
        outputTokens: hasRows ? outputTokens : null,
        cachedInputTokens: hasRows ? cachedInputTokens : null,
        cacheWriteTokens: hasRows ? cacheWriteTokens : null
      }
    },
    events,
    bySource,
    byModel,
    projectCost
  };
}


type DailySummaryRow = {
  date: Date | string;
  totalTokens: bigint | number | null;
  inputTokens: bigint | number | null;
  outputTokens: bigint | number | null;
  cachedInputTokens: bigint | number | null;
  billableTokens: bigint | number | null;
};

function bucketDateToIso(value: Date | string): string {
  if (typeof value === "string") return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

function bigintToNumber(value: bigint | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === "bigint" ? Number(value) : value;
}

function daysForRange(range: RangeOption): number {
  if (range === "7d") return 7;
  if (range === "30d") return 30;
  return 180;
}

/**
 * Checks whether `timezone` stays on whole-hour UTC offsets in both winter and
 * summer. Whole-hour zones can pre-aggregate by UTC hour (`date_trunc('hour')`),
 * while half/45-minute zones (`Asia/Kolkata`, `Asia/Kathmandu`, etc.) use
 * 15-minute UTC bins (`date_bin`) so local midnight boundaries remain exact.
 */
export function isWholeHourTimezone(timezone: string): boolean {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit"
    });
    for (const sample of [Date.UTC(2026, 0, 15, 12, 0, 0), Date.UTC(2026, 6, 15, 12, 0, 0)]) {
      const parts = fmt.formatToParts(new Date(sample));
      const minute = Number(parts.find((p) => p.type === "minute")?.value);
      if (minute !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function utcBucketExpr(timezone: string): Prisma.Sql {
  return isWholeHourTimezone(timezone)
    ? Prisma.sql`date_trunc('hour', "occurredAt")`
    : Prisma.sql`date_bin('15 minutes', "occurredAt", TIMESTAMP '2000-01-01 00:00:00')`;
}

// yyyy-mm-dd for the calendar day at `now` in `timezone`. Charts must end on
// the user's local "today" even when no event has been recorded yet today, so
// the daily aggregators reach for this to bound the rendered range.
export function localDateRange(timezone: string, days: number, now: Date = new Date()): string[] {
  if (days <= 0) return [];
  // en-CA's narrow formatter outputs zero-padded yyyy-mm-dd, matching the
  // shape produced by bucketDateToIso on the SQL side.
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(now);
  // Parse as a UTC instant and step by whole UTC days. We never look at the
  // hour, so DST transitions in `timezone` cannot perturb the date arithmetic.
  const end = new Date(`${today}T00:00:00Z`);
  const out = new Array<string>(days);
  for (let i = 0; i < days; i++) {
    const d = new Date(end);
    d.setUTCDate(d.getUTCDate() - (days - 1 - i));
    out[i] = d.toISOString().slice(0, 10);
  }
  return out;
}

/**
 * Resolve the UTC lower bound matching midnight on the first calendar day of
 * `dates` in `timezone`, preventing SQL queries from dropping earlier-in-the-day
 * events when `now - days * DAY_MS` falls mid-day.
 */
export function localRangeStartUtc(
  dates: string[],
  timezone: string,
  fallbackDays: number,
  now: Date = new Date(),
): Date {
  const firstDay = dates[0];
  const canonicalTz = normalizeIanaTimezone(timezone);
  if (firstDay && canonicalTz) {
    try {
      const start = wallClockToUtc(`${firstDay}T00:00`, canonicalTz);
      if (Number.isFinite(start.getTime())) return start;
    } catch {
      // Fall back to rolling lookback if Intl rejects the timezone string.
    }
  }
  return new Date(now.getTime() - fallbackDays * DAY_MS);
}

async function getDailySummaryImpl(
  tenantId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const tz = resolveTimezone(timezone);
  const days = daysForRange(range);
  const dates = localDateRange(tz, days);
  const since = localRangeStartUtc(dates, tz, days);
  const bucketExpr = utcBucketExpr(tz);

  const rows = await prisma.$queryRaw<DailySummaryRow[]>(Prisma.sql`
    WITH buckets AS (
      SELECT
        ${bucketExpr} AS "bucket",
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= ${since} AND "userId" = ${tenantId}
      GROUP BY 1
    )
    SELECT
      date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::date AS date,
      SUM("totalTokens")::bigint AS "totalTokens",
      SUM("inputTokens")::bigint AS "inputTokens",
      SUM("outputTokens")::bigint AS "outputTokens",
      SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
      SUM("billableTokens")::bigint AS "billableTokens"
    FROM buckets
    GROUP BY 1
  `);

  const byDate = new Map<string, DailySummaryRow>();
  for (const row of rows) byDate.set(bucketDateToIso(row.date), row);
  // Zero-fill missing days so the chart x-axis always reaches today_local,
  // even on days with no events.
  return dates.map((date) => {
    const row = byDate.get(date);
    return {
      date,
      totalTokens: row ? bigintToNumber(row.totalTokens) : 0,
      inputTokens: row ? bigintToNumber(row.inputTokens) : 0,
      outputTokens: row ? bigintToNumber(row.outputTokens) : 0,
      cachedInputTokens: row ? bigintToNumber(row.cachedInputTokens) : 0,
      billableTokens: row ? bigintToNumber(row.billableTokens) : 0
    };
  });
}

type DailyCostByModelRow = {
  date: Date | string;
  model: string | null;
  input: bigint | number | null;
  cached: bigint | number | null;
  cwrite: bigint | number | null;
  output: bigint | number | null;
};

// Cost per day. We have to GROUP BY (day, model) and then apply per-model
// pricing in JS since costs vary by model. Daily roll-up is a small result
// set so the JS step is cheap.
async function getDailyCostImpl(
  tenantId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const tz = resolveTimezone(timezone);
  const days = daysForRange(range);
  const dates = localDateRange(tz, days);
  const since = localRangeStartUtc(dates, tz, days);
  const bucketExpr = utcBucketExpr(tz);

  const rows = await prisma.$queryRaw<DailyCostByModelRow[]>(Prisma.sql`
    WITH buckets AS (
      SELECT
        ${bucketExpr} AS "bucket",
        model,
        SUM("inputTokens")::bigint AS input,
        SUM("cachedInputTokens")::bigint AS cached,
        SUM("cacheWriteTokens")::bigint AS cwrite,
        SUM("outputTokens")::bigint AS output
      FROM "UsageEvent"
      WHERE "occurredAt" >= ${since} AND "userId" = ${tenantId}
      GROUP BY 1, 2
    )
    SELECT
      date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::date AS date,
      model,
      SUM(input)::bigint AS input,
      SUM(cached)::bigint AS cached,
      SUM(cwrite)::bigint AS cwrite,
      SUM(output)::bigint AS output
    FROM buckets
    GROUP BY 1, 2
  `);

  const prices = await getEffectivePrices();
  const costByDate = new Map<string, number>();
  for (const row of rows) {
    const date = bucketDateToIso(row.date);
    const cost = estimateCost(row.model, {
      inputTokens: bigintToNumber(row.input),
      cachedInputTokens: bigintToNumber(row.cached),
      cacheWriteTokens: bigintToNumber(row.cwrite),
      outputTokens: bigintToNumber(row.output)
    }, prices);
    if (cost == null) continue;
    costByDate.set(date, (costByDate.get(date) ?? 0) + cost);
  }
  return dates.map((date) => ({
    date,
    cost: costByDate.get(date) ?? 0
  }));
}

type DailyBySourceRow = {
  date: Date | string;
  source: string;
  input: bigint | number | null;
};

// Per-source input tokens per day — used by the stacked area chart. We use
// inputTokens (total input, including cache) rather than billable so the
// stacked area conveys "how much each source consumed" intuitively.
async function getDailyBySourceImpl(
  tenantId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const tz = resolveTimezone(timezone);
  const days = daysForRange(range);
  const sortedDates = localDateRange(tz, days);
  const since = localRangeStartUtc(sortedDates, tz, days);
  const bucketExpr = utcBucketExpr(tz);

  const rows = await prisma.$queryRaw<DailyBySourceRow[]>(Prisma.sql`
    WITH buckets AS (
      SELECT
        ${bucketExpr} AS "bucket",
        source,
        SUM("inputTokens")::bigint AS input
      FROM "UsageEvent"
      WHERE "occurredAt" >= ${since} AND "userId" = ${tenantId}
      GROUP BY 1, 2
    )
    SELECT
      date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::date AS date,
      source,
      SUM(input)::bigint AS input
    FROM buckets
    GROUP BY 1, 2
  `);

  const sources = new Set<string>();
  const byDateSource = new Map<string, number>();
  for (const row of rows) {
    const date = bucketDateToIso(row.date);
    sources.add(row.source);
    byDateSource.set(`${date}|${row.source}`, bigintToNumber(row.input));
  }
  const sortedSources = Array.from(sources).sort();
  return {
    dates: sortedDates,
    sources: sortedSources,
    series: sortedSources.map((source) => ({
      name: source,
      data: sortedDates.map((date) => byDateSource.get(`${date}|${source}`) ?? 0)
    }))
  };
}

type HomepageDailyBundleRow = {
  date: Date | string;
  source: string;
  model: string | null;
  totalTokens: bigint | number | null;
  inputTokens: bigint | number | null;
  outputTokens: bigint | number | null;
  cachedInputTokens: bigint | number | null;
  cacheWriteTokens: bigint | number | null;
  billableTokens: bigint | number | null;
};

/**
 * Single-pass daily rollup powering all homepage charts (dailySummary,
 * dailyCost, dailyBySource) so cold loads scan UsageEvent once instead of 6x.
 */
async function getHomepageDailyBundleImpl(
  tenantId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const tz = resolveTimezone(timezone);
  const days = daysForRange(range);
  const sortedDates = localDateRange(tz, days);
  const since = localRangeStartUtc(sortedDates, tz, days);
  const bucketExpr = utcBucketExpr(tz);

  const [rows, prices] = await Promise.all([
    prisma.$queryRaw<HomepageDailyBundleRow[]>(Prisma.sql`
      WITH buckets AS (
        SELECT
          ${bucketExpr} AS "bucket",
          source,
          model,
          SUM("totalTokens")::bigint AS "totalTokens",
          SUM("inputTokens")::bigint AS "inputTokens",
          SUM("outputTokens")::bigint AS "outputTokens",
          SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
          SUM("cacheWriteTokens")::bigint AS "cacheWriteTokens",
          SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
        FROM "UsageEvent"
        WHERE "occurredAt" >= ${since} AND "userId" = ${tenantId}
        GROUP BY 1, 2, 3
      )
      SELECT
        date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::date AS date,
        source,
        model,
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM("cacheWriteTokens")::bigint AS "cacheWriteTokens",
        SUM("billableTokens")::bigint AS "billableTokens"
      FROM buckets
      GROUP BY 1, 2, 3
    `),
    getEffectivePrices()
  ]);

  const summaryByDate = new Map<string, {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    billableTokens: number;
  }>();
  const modelTokensByDate = new Map<string, {
    date: string;
    model: string | null;
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
  }>();
  const sources = new Set<string>();
  const sourceInputByDate = new Map<string, number>();

  for (const row of rows) {
    const date = bucketDateToIso(row.date);
    const t = bigintToNumber(row.totalTokens);
    const i = bigintToNumber(row.inputTokens);
    const o = bigintToNumber(row.outputTokens);
    const c = bigintToNumber(row.cachedInputTokens);
    const w = bigintToNumber(row.cacheWriteTokens);
    const b = bigintToNumber(row.billableTokens);

    const sumPrev = summaryByDate.get(date) ?? {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      billableTokens: 0
    };
    sumPrev.totalTokens += t;
    sumPrev.inputTokens += i;
    sumPrev.outputTokens += o;
    sumPrev.cachedInputTokens += c;
    sumPrev.billableTokens += b;
    summaryByDate.set(date, sumPrev);

    const modelKey = `${date}\u0000${row.model ?? "__null__"}`;
    const modelPrev = modelTokensByDate.get(modelKey) ?? {
      date,
      model: row.model,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0
    };
    modelPrev.inputTokens += i;
    modelPrev.cachedInputTokens += c;
    modelPrev.cacheWriteTokens += w;
    modelPrev.outputTokens += o;
    modelTokensByDate.set(modelKey, modelPrev);

    sources.add(row.source);
    const srcKey = `${date}|${row.source}`;
    sourceInputByDate.set(srcKey, (sourceInputByDate.get(srcKey) ?? 0) + i);
  }

  const costByDate = new Map<string, number>();
  for (const entry of modelTokensByDate.values()) {
    const cost = estimateCost(entry.model, {
      inputTokens: entry.inputTokens,
      cachedInputTokens: entry.cachedInputTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      outputTokens: entry.outputTokens
    }, prices);
    if (cost == null) continue;
    costByDate.set(entry.date, (costByDate.get(entry.date) ?? 0) + cost);
  }

  const sortedSources = Array.from(sources).sort();

  return {
    dailySummary: sortedDates.map((date) => {
      const row = summaryByDate.get(date);
      return {
        date,
        totalTokens: row?.totalTokens ?? 0,
        inputTokens: row?.inputTokens ?? 0,
        outputTokens: row?.outputTokens ?? 0,
        cachedInputTokens: row?.cachedInputTokens ?? 0,
        billableTokens: row?.billableTokens ?? 0
      };
    }),
    dailyCost: sortedDates.map((date) => ({
      date,
      cost: costByDate.get(date) ?? 0
    })),
    dailyBySource: {
      dates: sortedDates,
      sources: sortedSources,
      series: sortedSources.map((source) => ({
        name: source,
        data: sortedDates.map((date) => sourceInputByDate.get(`${date}|${source}`) ?? 0)
      }))
    }
  };
}

async function getBreakdownImpl(
  tenantId: string,
  field: "source" | "model",
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const where = rangeWhere(range, tenantId, resolveTimezone(timezone));
  const prices = await getEffectivePrices();

  if (field === "model") {
    const rows = await prisma.usageEvent.groupBy({
      by: ["model"],
      where,
      _sum: { totalTokens: true, inputTokens: true, outputTokens: true, cachedInputTokens: true, cacheWriteTokens: true },
      _count: true,
      orderBy: { _sum: { totalTokens: "desc" } },
      take: 20
    });
    return rows.map((row) => {
      const inputTokens = row._sum.inputTokens ?? 0;
      const outputTokens = row._sum.outputTokens ?? 0;
      const cachedInputTokens = row._sum.cachedInputTokens ?? 0;
      const cacheWriteTokens = row._sum.cacheWriteTokens ?? 0;
      const billableTokens = billableOf(inputTokens, cachedInputTokens, outputTokens);
      const cost = estimateCost(row.model, { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens }, prices) ?? 0;
      return {
        name: String(row.model ?? "unknown"),
        totalTokens: row._sum.totalTokens ?? 0,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        billableTokens,
        cost,
        events: row._count,
        avgTokensPerEvent: row._count > 0 ? Math.round((row._sum.totalTokens ?? 0) / row._count) : 0,
        avgBillablePerEvent: row._count > 0 ? Math.round(billableTokens / row._count) : 0
      };
    });
  }

  const rows = await prisma.usageEvent.groupBy({
    by: ["source", "model"],
    where,
    _sum: { totalTokens: true, inputTokens: true, outputTokens: true, cachedInputTokens: true, cacheWriteTokens: true },
    _count: true
  });
  const bySource = new Map<string, {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    cost: number;
    events: number;
  }>();
  for (const row of rows) {
    const key = String(row.source ?? "unknown");
    const i = sumNumeric(row._sum.inputTokens);
    const o = sumNumeric(row._sum.outputTokens);
    const c = sumNumeric(row._sum.cachedInputTokens);
    const w = sumNumeric(row._sum.cacheWriteTokens);
    const t = sumNumeric(row._sum.totalTokens);
    const prev = bySource.get(key) ?? {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      cost: 0,
      events: 0
    };
    prev.totalTokens += t;
    prev.inputTokens += i;
    prev.outputTokens += o;
    prev.cachedInputTokens += c;
    prev.cacheWriteTokens += w;
    prev.events += row._count;
    const dollars = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
    if (dollars != null) prev.cost += dollars;
    bySource.set(key, prev);
  }
  return Array.from(bySource.entries())
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens)
    .slice(0, 20)
    .map(([name, agg]) => {
      const billableTokens = billableOf(agg.inputTokens, agg.cachedInputTokens, agg.outputTokens);
      return {
        name,
        totalTokens: agg.totalTokens,
        inputTokens: agg.inputTokens,
        outputTokens: agg.outputTokens,
        cachedInputTokens: agg.cachedInputTokens,
        cacheWriteTokens: agg.cacheWriteTokens,
        billableTokens,
        cost: agg.cost,
        events: agg.events,
        avgTokensPerEvent: agg.events > 0 ? Math.round(agg.totalTokens / agg.events) : 0,
        avgBillablePerEvent: agg.events > 0 ? Math.round(billableTokens / agg.events) : 0
      };
    });
}

// ---- Cached public API ---------------------------------------------------
// Wrappers attach Next's unstable_cache with a 30s revalidate. Arguments are
// part of the cache key automatically, so (range, filter, field) tuples each
// get their own slot. Detail functions (getProjectDetail, getDeviceDetail)
// are intentionally NOT cached — they return Prisma Date objects that the
// JSON cache layer would coerce to strings and break their consumers.

// Opt-in cache-miss logging. Set CACHE_DEBUG=1 in the server env to see every
// unstable_cache miss with its underlying query time — useful for spotting
// when a regression starts bypassing the cache. Off by default.
const CACHE_DEBUG = process.env.CACHE_DEBUG === "1";
function instrument<T extends (...args: never[]) => Promise<unknown>>(name: string, fn: T): T {
  if (!CACHE_DEBUG) return fn;
  return (async (...args: never[]) => {
    const start = Date.now();
    const result = await fn(...args);
    console.log(`[cache-miss] ${name}(${JSON.stringify(args)}) ${Date.now() - start}ms`);
    return result;
  }) as T;
}

type HomepageOverviewGroupingRow = {
  groupingMask: number | bigint;
  model: string | null;
  projectId: string | null;
  deviceId: string | null;
  source: string | null;
  events: number | bigint | null;
  totalTokens: number | bigint | null;
  inputTokens: number | bigint | null;
  outputTokens: number | bigint | null;
  cachedInputTokens: number | bigint | null;
  cacheWriteTokens: number | bigint | null;
  reasoningOutputTokens: number | bigint | null;
  fallbackEvents: number | bigint | null;
  maxOccurredAt: Date | string | null;
};

/**
 * Single-pass homepage overview rollup (summary + projects + device usage +
 * source breakdown + model breakdown) so cold loads scan UsageEvent once
 * instead of 6+ independent queries, while Device list freshness stays
 * decoupled under devices:<userId>.
 */
async function getHomepageUsageRollupImpl(
  tenantId: string,
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  const prices = await getEffectivePrices();
  const now = new Date();
  const tz = resolveTimezone(timezone);
  const since = rangeStart(range, tz, now);
  const prior = priorWindow(range, now, tz);
  const sinceFilter = since ? Prisma.sql`AND "occurredAt" >= ${since}` : Prisma.empty;

  const [projects, groupingRows, lastEvent, priorMetrics] = await Promise.all([
    prisma.project.findMany({
      where: { userId: tenantId },
      select: { id: true, name: true, workspacePath: true, repoKey: true, repoRemote: true }
    }),
    prisma.$queryRaw<HomepageOverviewGroupingRow[]>(Prisma.sql`
      SELECT
        GROUPING("model", "projectId", "deviceId", "source")::int AS "groupingMask",
        "model",
        "projectId",
        "deviceId",
        "source",
        COUNT(*)::bigint AS "events",
        SUM("totalTokens")::bigint AS "totalTokens",
        SUM("inputTokens")::bigint AS "inputTokens",
        SUM("outputTokens")::bigint AS "outputTokens",
        SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
        SUM("cacheWriteTokens")::bigint AS "cacheWriteTokens",
        SUM("reasoningOutputTokens")::bigint AS "reasoningOutputTokens",
        COUNT(*) FILTER (WHERE "fallbackFromModel" IS NOT NULL)::bigint AS "fallbackEvents",
        MAX("occurredAt") AS "maxOccurredAt"
      FROM "UsageEvent"
      WHERE "userId" = ${tenantId}
        ${sinceFilter}
      GROUP BY GROUPING SETS (("model"), ("projectId", "model"), ("deviceId", "model"), ("source", "model"))
    `),
    prisma.usageEvent.findFirst({ where: { userId: tenantId }, orderBy: { occurredAt: "desc" }, select: { occurredAt: true } }),
    prior ? computeAndCostFor({ userId: tenantId, occurredAt: { gte: prior.gte, lt: prior.lt } }, prices) : Promise.resolve(null)
  ]);

  const projectById = new Map(projects.map((p) => [p.id, p]));
  const unknownProjectIds = new Set(projects.filter((p) => p.name === "Unknown Project").map((p) => p.id));

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningOutputTokens = 0;
  let eventCount = 0;
  let fallbackEvents = 0;
  let unknownProjectTotal = 0;
  let unknownProjectInput = 0;
  let unknownProjectOutput = 0;
  let unknownProjectCached = 0;
  let unknownModelTokens = 0;
  let unknownModelInput = 0;
  let unknownModelOutput = 0;
  let unknownModelCached = 0;

  const costByModelRows: Array<{
    model: string | null;
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
  }> = [];

  const modelsAll: Array<{
    name: string;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    billableTokens: number;
    cost: number;
    events: number;
    avgTokensPerEvent: number;
    avgBillablePerEvent: number;
  }> = [];

  const byProject = new Map<string, {
    projectId: string | null;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    cost: number;
    events: number;
    lastActiveAt: string | null;
  }>();

  const byDevice = new Map<string, DeviceUsageAgg>();

  const bySource = new Map<string, {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    cost: number;
    events: number;
  }>();

  for (const row of groupingRows) {
    const mask = Number(row.groupingMask);
    const t = bigintToNumber(row.totalTokens);
    const i = bigintToNumber(row.inputTokens);
    const o = bigintToNumber(row.outputTokens);
    const c = bigintToNumber(row.cachedInputTokens);
    const w = bigintToNumber(row.cacheWriteTokens);
    const ev = bigintToNumber(row.events);

    if (mask === 7) {
      // ("model")
      totalTokens += t;
      inputTokens += i;
      outputTokens += o;
      cachedInputTokens += c;
      cacheWriteTokens += w;
      reasoningOutputTokens += bigintToNumber(row.reasoningOutputTokens);
      eventCount += ev;
      fallbackEvents += bigintToNumber(row.fallbackEvents);
      if (row.model === null) {
        unknownModelTokens += t;
        unknownModelInput += i;
        unknownModelOutput += o;
        unknownModelCached += c;
      }
      costByModelRows.push({
        model: row.model,
        inputTokens: i,
        cachedInputTokens: c,
        cacheWriteTokens: w,
        outputTokens: o
      });
      const billableTokens = billableOf(i, c, o);
      const modelCost = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices) ?? 0;
      modelsAll.push({
        name: String(row.model ?? "unknown"),
        totalTokens: t,
        inputTokens: i,
        outputTokens: o,
        cachedInputTokens: c,
        cacheWriteTokens: w,
        billableTokens,
        cost: modelCost,
        events: ev,
        avgTokensPerEvent: ev > 0 ? Math.round(t / ev) : 0,
        avgBillablePerEvent: ev > 0 ? Math.round(billableTokens / ev) : 0
      });
    } else if (mask === 3) {
      // ("projectId", "model")
      if (row.projectId !== null && unknownProjectIds.has(row.projectId)) {
        unknownProjectTotal += t;
        unknownProjectInput += i;
        unknownProjectOutput += o;
        unknownProjectCached += c;
      }
      const key = row.projectId ?? "__null__";
      const prev = byProject.get(key) ?? {
        projectId: row.projectId,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
        events: 0,
        lastActiveAt: null
      };
      prev.totalTokens += t;
      prev.inputTokens += i;
      prev.outputTokens += o;
      prev.cachedInputTokens += c;
      prev.cacheWriteTokens += w;
      prev.events += ev;
      const rowCost = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
      if (rowCost != null) prev.cost += rowCost;
      prev.lastActiveAt = maxIsoTimestamp(prev.lastActiveAt, row.maxOccurredAt);
      byProject.set(key, prev);
    } else if (mask === 5 && row.deviceId !== null) {
      // ("deviceId", "model")
      const prev = byDevice.get(row.deviceId) ?? {
        deviceId: row.deviceId,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningOutputTokens: 0,
        cost: 0,
        events: 0,
        maxOccurredAt: null
      };
      prev.totalTokens += t;
      prev.inputTokens += i;
      prev.outputTokens += o;
      prev.cachedInputTokens += c;
      prev.cacheWriteTokens += w;
      prev.reasoningOutputTokens += bigintToNumber(row.reasoningOutputTokens);
      prev.events += ev;
      const rowCost = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
      if (rowCost != null) prev.cost += rowCost;
      prev.maxOccurredAt = maxIsoTimestamp(prev.maxOccurredAt, row.maxOccurredAt);
      byDevice.set(row.deviceId, prev);
    } else if (mask === 6) {
      // ("source", "model")
      const key = String(row.source ?? "unknown");
      const prev = bySource.get(key) ?? {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
        events: 0
      };
      prev.totalTokens += t;
      prev.inputTokens += i;
      prev.outputTokens += o;
      prev.cachedInputTokens += c;
      prev.cacheWriteTokens += w;
      prev.events += ev;
      const dollars = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
      if (dollars != null) prev.cost += dollars;
      bySource.set(key, prev);
    }
  }

  const metrics = computeSummaryMetrics({ inputTokens, outputTokens, cachedInputTokens });
  const { cost: totalCost, unpricedTokens } = sumCostAcrossModels(costByModelRows, prices);

  const summary = {
    range,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    reasoningOutputTokens,
    billableTokens: metrics.billableTokens,
    cacheHitRate: metrics.cacheHitRate,
    totalCost,
    unpricedTokens,
    priorCompute: priorMetrics?.compute ?? null,
    priorCost: priorMetrics?.cost ?? null,
    eventCount,
    projectCount: byProject.size,
    deviceCount: byDevice.size,
    lastEventAt: lastEvent?.occurredAt?.toISOString() ?? null,
    unknownProjectTokens: unknownProjectTotal,
    unknownProjectBillable: billableOf(unknownProjectInput, unknownProjectCached, unknownProjectOutput),
    unknownModelTokens,
    unknownModelBillable: billableOf(unknownModelInput, unknownModelCached, unknownModelOutput),
    fallbackEvents
  };

  const sortedProjects = Array.from(byProject.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((agg) => {
      const billableTokens = billableOf(agg.inputTokens, agg.cachedInputTokens, agg.outputTokens);
      const project = agg.projectId ? projectById.get(agg.projectId) : undefined;
      return {
        projectId: agg.projectId,
        name: project?.name ?? "Unknown Project",
        workspacePath: project?.workspacePath ?? null,
        repoKey: project?.repoKey ?? null,
        repoRemote: project?.repoRemote ?? null,
        totalTokens: agg.totalTokens,
        inputTokens: agg.inputTokens,
        outputTokens: agg.outputTokens,
        cachedInputTokens: agg.cachedInputTokens,
        cacheWriteTokens: agg.cacheWriteTokens,
        billableTokens,
        cost: agg.cost,
        events: agg.events,
        avgTokensPerEvent: agg.events > 0 ? Math.round(agg.totalTokens / agg.events) : 0,
        avgBillablePerEvent: agg.events > 0 ? Math.round(billableTokens / agg.events) : 0,
        lastActiveAt: agg.lastActiveAt
      };
    });

  const projectsAll = sortedProjects.slice(0, 20);
  const projectsGitOnly = sortedProjects
    .filter((row) => row.repoKey && row.repoKey.trim() !== "")
    .slice(0, 20);

  const sources = Array.from(bySource.entries())
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens)
    .slice(0, 20)
    .map(([name, agg]) => {
      const billableTokens = billableOf(agg.inputTokens, agg.cachedInputTokens, agg.outputTokens);
      return {
        name,
        totalTokens: agg.totalTokens,
        inputTokens: agg.inputTokens,
        outputTokens: agg.outputTokens,
        cachedInputTokens: agg.cachedInputTokens,
        cacheWriteTokens: agg.cacheWriteTokens,
        billableTokens,
        cost: agg.cost,
        events: agg.events,
        avgTokensPerEvent: agg.events > 0 ? Math.round(agg.totalTokens / agg.events) : 0,
        avgBillablePerEvent: agg.events > 0 ? Math.round(billableTokens / agg.events) : 0
      };
    });

  const models = modelsAll
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 20);

  return {
    summary,
    projectsAll,
    projectsGitOnly,
    deviceUsage: Array.from(byDevice.values()),
    sources,
    models
  };
}

const getSummaryTracked = instrument("getSummary", getSummaryImpl);
const getDeviceUsageAggTracked = instrument("getDeviceUsageAgg", getDeviceUsageAggImpl);
const getUserDevicesListTracked = instrument("getUserDevicesList", (tenantId: string) =>
  prisma.device.findMany({
    where: { userId: tenantId },
    include: { harnessSync: true }
  })
);
const getProjectSummaryTracked = instrument("getProjectSummary", getProjectSummaryImpl);
const getDailySummaryTracked = instrument("getDailySummary", getDailySummaryImpl);
const getDailyCostTracked = instrument("getDailyCost", getDailyCostImpl);
const getDailyBySourceTracked = instrument("getDailyBySource", getDailyBySourceImpl);
const getDailyByDeviceTracked = instrument("getDailyByDevice", getDailyByDeviceImpl);
const getBreakdownTracked = instrument("getBreakdown", getBreakdownImpl);
const getHomepageDailyBundleTracked = instrument("getHomepageDailyBundle", getHomepageDailyBundleImpl);
const getHomepageUsageRollupTracked = instrument("getHomepageUsageRollup", getHomepageUsageRollupImpl);

const getSummaryCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getSummary:${JSON.stringify(range === "all" ? [tenantId, range] : [tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: range === "all"
      ? [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices()]
      : [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices(), CACHE_TAGS.timezone(tenantId)],
    compute: () => getSummaryTracked(tenantId, range, timezone)
  });

const getDeviceUsageAggCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getDeviceUsageAgg:${JSON.stringify(range === "all" ? [tenantId, range] : [tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: range === "all"
      ? [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices()]
      : [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices(), CACHE_TAGS.timezone(tenantId)],
    compute: () => getDeviceUsageAggTracked(tenantId, range, timezone)
  });

const getUserDevicesListCached = (tenantId: string) =>
  withFreshCache({
    key: `devices:list:${tenantId}`,
    ttlMs: CACHE_TTL_MS,
    tags: [CACHE_TAGS.devices(tenantId), CACHE_TAGS.devicesAll()],
    compute: () => getUserDevicesListTracked(tenantId)
  });

const getDeviceSummaryCached = async (tenantId: string, range: RangeOption, timezone: string) => {
  const [usageRows, devices] = await Promise.all([
    getDeviceUsageAggCached(tenantId, range, timezone),
    getUserDevicesListCached(tenantId)
  ]);
  return mergeDevicesWithUsage(devices, usageRows);
};

const getProjectSummaryCached = (tenantId: string, range: RangeOption, filter: ProjectFilter, timezone: string) =>
  withFreshCache({
    key: `summary:getProjectSummary:${JSON.stringify(range === "all" ? [tenantId, range, filter] : [tenantId, range, filter, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: range === "all"
      ? [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices()]
      : [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices(), CACHE_TAGS.timezone(tenantId)],
    compute: () => getProjectSummaryTracked(tenantId, range, filter, timezone)
  });

const getDailySummaryCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getDailySummary:${JSON.stringify([tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll()],
    compute: () => getDailySummaryTracked(tenantId, range, timezone)
  });

const getDailyCostCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getDailyCost:${JSON.stringify([tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices()],
    compute: () => getDailyCostTracked(tenantId, range, timezone)
  });

const getDailyBySourceCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getDailyBySource:${JSON.stringify([tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll()],
    compute: () => getDailyBySourceTracked(tenantId, range, timezone)
  });

const getDailyByDeviceCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getDailyByDevice:${JSON.stringify([tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: [
      CACHE_TAGS.usage(tenantId),
      CACHE_TAGS.usageAll(),
      CACHE_TAGS.deviceNames(tenantId),
      CACHE_TAGS.deviceNamesAll(),
      CACHE_TAGS.modelPrices()
    ],
    compute: () => getDailyByDeviceTracked(tenantId, range, timezone)
  });

const getBreakdownCached = (tenantId: string, field: "source" | "model", range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getBreakdown:${JSON.stringify(range === "all" ? [tenantId, field, range] : [tenantId, field, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: range === "all"
      ? [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices()]
      : [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices(), CACHE_TAGS.timezone(tenantId)],
    compute: () => getBreakdownTracked(tenantId, field, range, timezone)
  });

const getHomepageDailyBundleCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getHomepageDailyBundle:${JSON.stringify([tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices()],
    compute: () => getHomepageDailyBundleTracked(tenantId, range, timezone)
  });

const getHomepageUsageRollupCached = (tenantId: string, range: RangeOption, timezone: string) =>
  withFreshCache({
    key: `summary:getHomepageUsageRollup:${JSON.stringify(range === "all" ? [tenantId, range] : [tenantId, range, timezone])}`,
    ttlMs: CACHE_TTL_MS,
    tags: range === "all"
      ? [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices()]
      : [CACHE_TAGS.usage(tenantId), CACHE_TAGS.usageAll(), CACHE_TAGS.modelPrices(), CACHE_TAGS.timezone(tenantId)],
    compute: () => getHomepageUsageRollupTracked(tenantId, range, timezone)
  });

const getHomepageOverviewBundleCached = async (tenantId: string, range: RangeOption, timezone: string) => {
  const [rollup, devices] = await Promise.all([
    getHomepageUsageRollupCached(tenantId, range, timezone),
    getUserDevicesListCached(tenantId)
  ]);
  return {
    summary: rollup.summary,
    projectsAll: rollup.projectsAll,
    projectsGitOnly: rollup.projectsGitOnly,
    devices: mergeDevicesWithUsage(devices, rollup.deviceUsage),
    sources: rollup.sources,
    models: rollup.models
  };
};

// Normalize default arguments BEFORE React.cache() and unstable_cache so
// concurrent Suspense siblings and API callers with omitted defaults share one
// in-flight request Promise and one unstable_cache key (B-64).
const getSummaryDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getSummaryCached(tenantId, range, timezone)
);
export function getSummary(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getSummaryDeduped(tenantId, range, resolveTimezone(timezone));
}

const getDeviceSummaryDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getDeviceSummaryCached(tenantId, range, timezone)
);
export function getDeviceSummary(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getDeviceSummaryDeduped(tenantId, range, resolveTimezone(timezone));
}

const getProjectSummaryDeduped = cache((tenantId: string, range: RangeOption, filter: ProjectFilter, timezone: string) =>
  getProjectSummaryCached(tenantId, range, filter, timezone)
);
export function getProjectSummary(
  tenantId: string,
  range: RangeOption = "all",
  filter: ProjectFilter = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  return getProjectSummaryDeduped(tenantId, range, filter, resolveTimezone(timezone));
}

const getDailySummaryDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getDailySummaryCached(tenantId, range, timezone)
);
export function getDailySummary(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getDailySummaryDeduped(tenantId, range, resolveTimezone(timezone));
}

const getDailyCostDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getDailyCostCached(tenantId, range, timezone)
);
export function getDailyCost(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getDailyCostDeduped(tenantId, range, resolveTimezone(timezone));
}

const getDailyBySourceDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getDailyBySourceCached(tenantId, range, timezone)
);
export function getDailyBySource(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getDailyBySourceDeduped(tenantId, range, resolveTimezone(timezone));
}

const getDailyByDeviceDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getDailyByDeviceCached(tenantId, range, timezone)
);
export function getDailyByDevice(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getDailyByDeviceDeduped(tenantId, range, resolveTimezone(timezone));
}

const getBreakdownDeduped = cache((tenantId: string, field: "source" | "model", range: RangeOption, timezone: string) =>
  getBreakdownCached(tenantId, field, range, timezone)
);
export function getBreakdown(
  tenantId: string,
  field: "source" | "model",
  range: RangeOption = "all",
  timezone: string = DEFAULT_TIMEZONE,
) {
  return getBreakdownDeduped(tenantId, field, range, resolveTimezone(timezone));
}

const getHomepageDailyBundleDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getHomepageDailyBundleCached(tenantId, range, timezone)
);
export function getHomepageDailyBundle(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getHomepageDailyBundleDeduped(tenantId, range, resolveTimezone(timezone));
}

export async function hasAnyUsageEvent(tenantId: string): Promise<boolean> {
  const row = await prisma.usageEvent.findFirst({
    where: { userId: tenantId },
    select: { id: true }
  });
  return row != null;
}

const getHomepageOverviewBundleDeduped = cache((tenantId: string, range: RangeOption, timezone: string) =>
  getHomepageOverviewBundleCached(tenantId, range, timezone)
);
export function getHomepageOverviewBundle(tenantId: string, range: RangeOption = "all", timezone: string = DEFAULT_TIMEZONE) {
  return getHomepageOverviewBundleDeduped(tenantId, range, resolveTimezone(timezone));
}
