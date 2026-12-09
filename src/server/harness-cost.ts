import { unstable_cache } from "next/cache";
import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { estimateCost, type ModelPriceRow } from "@/shared/model-pricing";
import { getEffectivePrices } from "./model-prices";
import { MODEL_PRICES_CACHE_TAG } from "@/shared/model-price";

// BL-COST-BATCH-V1 F001 + BL-DATA-COST-HARDENING (F-31)：批次/阶段成本归因聚合层。
// 用 HarnessTransition 的阶段流转把批次折成时间区间，再对 UsageEvent 做 occurredAt
// 时间窗 join，并用 agent reportedAt 在失联 > 15 分钟时自动封口非终态开区间。

const CACHE_REVALIDATE_SECONDS = 30;
export const CLOSED_BATCH_NOW_MS = 0;
export const MAX_LINKED_HARNESS_PROJECTS = 20;
/** 展示行上限：超限仅按相同 (phase, fixRounds) 同类归并，绝不改写阶段标签 */
export const MAX_PHASE_INTERVALS = 60;
/** F-31 #2：单批次流转加载上限（消除旧 100 条截断） */
export const MAX_CURRENT_BATCH_TRANSITIONS = 500;
/** F-31 #1：非 done 批次超过 15 分钟未收到上报即按 reportedAt 封口（> 60s 轮询与 600s 退避上限） */
export const HARNESS_COST_STALE_WINDOW_MS = 15 * 60 * 1000;
/** F-31 #4：observedAfter 到 observedAt 间隙 >= 5 分钟视为离线跨边界，在 UI 显式披露 */
export const HARNESS_COST_BOUNDARY_GAP_WARN_MS = 5 * 60 * 1000;

/** 与 HarnessTransition 行对应的最小输入形状（observedAt 为切点，见 spec 适配表） */
export interface TransitionLike {
  fromStatus: string | null;
  toStatus: string;
  toBatch: string | null;
  batchBoundary: boolean;
  fixRounds: number;
  observedAfter?: Date | string | null;
  observedAt: Date | string;
}

export interface BatchCostOptions {
  reportedAt?: Date | string | null;
  staleAfterMs?: number;
  transitionsTruncated?: boolean;
}

export interface PhaseInterval {
  phase: string;
  batch: string | null;
  fixRounds: number;
  start: Date;
  /** null 仅在构建中间态出现；输出中活跃阶段以 now 或 reportedAt 封口 */
  end: Date;
  openEnded: boolean;
  staleClosed?: boolean;
}

export interface PhaseCostRow {
  phase: string;
  batch: string | null;
  fixRounds: number;
  startIso: string;
  endIso: string;
  openEnded: boolean;
  staleClosed?: boolean;
  aggregatedCount?: number;
  durationMs: number;
  computeTokens: number;
  costUsd: number;
  /** 未定价模型的 compute tokens：计入 computeTokens 但不计入 costUsd（少算路径的显式披露，评审 F-31） */
  unpricedComputeTokens: number;
}

export interface BatchCost {
  batch: string | null;
  totalCostUsd: number;
  totalComputeTokens: number;
  phases: PhaseCostRow[];
  /** fixing + reverifying 各轮合计（返工小计） */
  reworkCostUsd: number;
  reworkComputeTokens: number;
  /** 任一阶段含未定价模型用量时为 true——UI 必须随金额披露 */
  hasUnpricedUsage: boolean;
  unpricedComputeTokens: number;
  windowStartIso: string;
  windowEndIso: string;
  staleCapped?: boolean;
  staleCappedAtIso?: string | null;
  phasesAggregated?: boolean;
  transitionsTruncated?: boolean;
  maxBoundaryGapMs?: number;
  hasLargeBoundaryGap?: boolean;
}

/** 终态：批次到此为止，成本窗口封闭——done 之后的同项目用量不再计入本批 */
const TERMINAL_PHASES = new Set(["done"]);
const REWORK_PHASES = new Set(["fixing", "reverifying"]);

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function sliceCurrentBatchTransitions(transitions: readonly TransitionLike[]): TransitionLike[] {
  const ordered = [...transitions].sort((a, b) => {
    const aMs = toValidDate(a.observedAt)?.getTime() ?? 0;
    const bMs = toValidDate(b.observedAt)?.getTime() ?? 0;
    return aMs - bMs;
  });
  let boundaryIdx = -1;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    if (ordered[i].batchBoundary) {
      boundaryIdx = i;
      break;
    }
  }
  return boundaryIdx >= 0 ? ordered.slice(boundaryIdx) : ordered;
}

/**
 * 计算当前批次（最后一次 batchBoundary 起）各流转的最大 `(observedAt - observedAfter)` 边界间隙。
 */
export function computeMaxBoundaryGapMs(transitions: readonly TransitionLike[]): number {
  const current = sliceCurrentBatchTransitions(transitions);
  let maxGapMs = 0;
  for (const row of current) {
    const after = toValidDate(row.observedAfter);
    const at = toValidDate(row.observedAt);
    if (!after || !at) continue;
    const gap = Math.max(0, at.getTime() - after.getTime());
    if (gap > maxGapMs) maxGapMs = gap;
  }
  return maxGapMs;
}

/**
 * 把 transition 序列折成阶段区间。纯函数、无 DB 依赖。
 * - 每行 observedAt 是上一阶段的结束点、toStatus 阶段的开始点
 * - batchBoundary=true 行切断聚合：只保留最后一个批次的区间
 * - 终态（done）零宽封闭：done 后批次总额不再随 now 上涨
 * - 非终态若提供 `reportedAt` 且 `now - reportedAt > staleAfterMs`，封口至 `max(open.start, reportedAt)` 并标 `staleClosed: true`
 * - 不再通过改写旧阶段标签来硬压 >60 区间；全量区间精确用于 SQL 汇总
 */
export function buildPhaseIntervals(
  transitions: TransitionLike[],
  now: Date,
  options?: BatchCostOptions
): PhaseInterval[] {
  const ordered = [...transitions].sort((a, b) => {
    const aMs = toValidDate(a.observedAt)?.getTime() ?? 0;
    const bMs = toValidDate(b.observedAt)?.getTime() ?? 0;
    return aMs - bMs;
  });
  let intervals: PhaseInterval[] = [];
  let open: PhaseInterval | null = null;

  for (const t of ordered) {
    const observedAt = toValidDate(t.observedAt) ?? now;
    if (t.batchBoundary) {
      intervals = [];
      open = null;
    }
    if (open) {
      intervals.push({ ...open, end: observedAt, openEnded: false });
    }
    open = {
      phase: t.toStatus,
      batch: t.toBatch,
      fixRounds: t.fixRounds,
      start: observedAt,
      end: observedAt,
      openEnded: true
    };
  }
  if (open) {
    if (TERMINAL_PHASES.has(open.phase)) {
      intervals.push({ ...open, end: open.start, openEnded: false });
    } else {
      const reportedAt = toValidDate(options?.reportedAt);
      const staleAfterMs = options?.staleAfterMs ?? HARNESS_COST_STALE_WINDOW_MS;
      if (reportedAt !== null && now.getTime() - reportedAt.getTime() > staleAfterMs) {
        const cappedEndMs = Math.max(open.start.getTime(), reportedAt.getTime());
        intervals.push({
          ...open,
          end: new Date(cappedEndMs),
          openEnded: false,
          staleClosed: true
        });
      } else {
        const end = now.getTime() > open.start.getTime() ? now : open.start;
        intervals.push({ ...open, end, openEnded: true });
      }
    }
  }

  return intervals;
}

type PhaseUsageRow = {
  intervalIdx: number;
  model: string | null;
  _sum: {
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
  };
};

type PhaseUsageQueryRow = {
  intervalIdx: number | bigint;
  model: string | null;
  inputTokens: number | bigint;
  cachedInputTokens: number | bigint;
  cacheWriteTokens: number | bigint;
  outputTokens: number | bigint;
};

function phaseCost(
  interval: PhaseInterval,
  rows: PhaseUsageRow[],
  prices: Record<string, ModelPriceRow>
): PhaseCostRow {
  let compute = 0;
  let cost = 0;
  let unpriced = 0;
  for (const row of rows) {
    const i = row._sum.inputTokens ?? 0;
    const c = row._sum.cachedInputTokens ?? 0;
    const o = row._sum.outputTokens ?? 0;
    const w = row._sum.cacheWriteTokens ?? 0;
    // compute 口径 = max(0, input − cached) + output，与 summaries.ts billableOf 逐字一致
    const rowCompute = Math.max(0, i - c) + o;
    compute += rowCompute;
    const dollars = estimateCost(row.model, { inputTokens: i, cachedInputTokens: c, cacheWriteTokens: w, outputTokens: o }, prices);
    if (dollars != null) {
      cost += dollars;
    } else {
      // 未定价模型不静默：tokens 显式归入 unpriced，costUsd 因此可能少算——由 UI 披露
      unpriced += rowCompute;
    }
  }
  return {
    phase: interval.phase,
    batch: interval.batch,
    fixRounds: interval.fixRounds,
    startIso: interval.start.toISOString(),
    endIso: interval.end.toISOString(),
    openEnded: interval.openEnded,
    ...(interval.staleClosed ? { staleClosed: true } : {}),
    durationMs: Math.max(0, interval.end.getTime() - interval.start.getTime()),
    computeTokens: compute,
    costUsd: cost,
    unpricedComputeTokens: unpriced
  };
}

/**
 * 展示层同标签归并：仅在阶段明细超过 `maxRows`（默认 60）时按 `(phase, fixRounds)`
 * 合并同名阶段，严禁跨阶段或跨返工轮次改写归属。
 */
export function aggregateOverflowPhases(
  phases: PhaseCostRow[],
  maxRows = MAX_PHASE_INTERVALS
): { phases: PhaseCostRow[]; aggregated: boolean } {
  if (phases.length <= maxRows) {
    return { phases, aggregated: false };
  }
  const grouped = new Map<string, PhaseCostRow & { aggregatedCount: number }>();
  for (const row of phases) {
    const key = `${row.phase}\u0000${row.fixRounds}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { ...row, aggregatedCount: row.aggregatedCount ?? 1 });
      continue;
    }
    if (row.startIso < existing.startIso) existing.startIso = row.startIso;
    if (row.endIso > existing.endIso) existing.endIso = row.endIso;
    existing.openEnded = existing.openEnded || row.openEnded;
    if (row.staleClosed) existing.staleClosed = true;
    existing.durationMs += row.durationMs;
    existing.computeTokens += row.computeTokens;
    existing.costUsd += row.costUsd;
    existing.unpricedComputeTokens += row.unpricedComputeTokens;
    existing.aggregatedCount += row.aggregatedCount ?? 1;
  }
  const result = Array.from(grouped.values()).map((entry) => {
    if (entry.aggregatedCount <= 1) {
      const { aggregatedCount: _unused, ...plain } = entry;
      return plain;
    }
    return entry;
  });
  return { phases: result, aggregated: true };
}

async function loadPhaseUsage(
  userId: string,
  link: { projectId: string | null; repoKey: string | null },
  intervals: PhaseInterval[]
): Promise<Map<number, PhaseUsageRow[]>> {
  const linkPredicate = link.projectId
    ? Prisma.sql`usage."projectId" = ${link.projectId}`
    : Prisma.sql`usage."repoKey" = ${link.repoKey}`;
  const minStart = new Date(Math.min(...intervals.map((iv) => iv.start.getTime())));
  const maxEnd = new Date(Math.max(...intervals.map((iv) => iv.end.getTime())));
  const intervalValues = Prisma.join(
    intervals.map(
      (interval, index) =>
        Prisma.sql`(${index}::integer, ${interval.start}::timestamp, ${interval.end}::timestamp)`
    )
  );

  const rows = await prisma.$queryRaw<PhaseUsageQueryRow[]>(Prisma.sql`
    WITH intervals("intervalIdx", "startAt", "endAt") AS (
      VALUES ${intervalValues}
    )
    SELECT
      intervals."intervalIdx" AS "intervalIdx",
      usage."model" AS "model",
      SUM(usage."inputTokens")::bigint AS "inputTokens",
      SUM(usage."cachedInputTokens")::bigint AS "cachedInputTokens",
      SUM(usage."cacheWriteTokens")::bigint AS "cacheWriteTokens",
      SUM(usage."outputTokens")::bigint AS "outputTokens"
    FROM intervals
    JOIN "UsageEvent" AS usage
      ON usage."occurredAt" >= intervals."startAt"
     AND usage."occurredAt" < intervals."endAt"
    WHERE usage."userId" = ${userId}
      AND ${linkPredicate}
      AND usage."occurredAt" >= ${minStart}::timestamp
      AND usage."occurredAt" < ${maxEnd}::timestamp
    GROUP BY intervals."intervalIdx", usage."model"
    ORDER BY intervals."intervalIdx" ASC
  `);

  const byInterval = new Map<number, PhaseUsageRow[]>();
  for (const row of rows) {
    const intervalIdx = Number(row.intervalIdx);
    if (!Number.isInteger(intervalIdx) || intervalIdx < 0 || intervalIdx >= intervals.length) {
      throw new Error("Batch cost query returned an invalid interval index");
    }
    const bucket = byInterval.get(intervalIdx) ?? [];
    bucket.push({
      intervalIdx,
      model: row.model,
      _sum: {
        inputTokens: Number(row.inputTokens),
        cachedInputTokens: Number(row.cachedInputTokens),
        cacheWriteTokens: Number(row.cacheWriteTokens),
        outputTokens: Number(row.outputTokens)
      }
    });
    byInterval.set(intervalIdx, bucket);
  }
  return byInterval;
}

function assembleBatchCost(
  allPhases: PhaseCostRow[],
  meta?: {
    staleCappedAtIso?: string | null;
    transitionsTruncated?: boolean;
    maxBoundaryGapMs?: number;
  }
): BatchCost {
  const rework = allPhases.filter((p) => REWORK_PHASES.has(p.phase));
  const { phases, aggregated } = aggregateOverflowPhases(allPhases, MAX_PHASE_INTERVALS);
  const staleCapped = Boolean(meta?.staleCappedAtIso);
  const maxBoundaryGapMs = meta?.maxBoundaryGapMs ?? 0;
  const hasLargeBoundaryGap = maxBoundaryGapMs >= HARNESS_COST_BOUNDARY_GAP_WARN_MS;

  return {
    batch: allPhases.at(-1)?.batch ?? null,
    totalCostUsd: allPhases.reduce((sum, p) => sum + p.costUsd, 0),
    totalComputeTokens: allPhases.reduce((sum, p) => sum + p.computeTokens, 0),
    phases,
    reworkCostUsd: rework.reduce((sum, p) => sum + p.costUsd, 0),
    reworkComputeTokens: rework.reduce((sum, p) => sum + p.computeTokens, 0),
    hasUnpricedUsage: allPhases.some((p) => p.unpricedComputeTokens > 0),
    unpricedComputeTokens: allPhases.reduce((sum, p) => sum + p.unpricedComputeTokens, 0),
    windowStartIso: allPhases[0].startIso,
    windowEndIso: allPhases.at(-1)!.endIso,
    ...(staleCapped ? { staleCapped: true, staleCappedAtIso: meta?.staleCappedAtIso ?? null } : {}),
    ...(aggregated ? { phasesAggregated: true } : {}),
    ...(meta?.transitionsTruncated ? { transitionsTruncated: true } : {}),
    ...(maxBoundaryGapMs > 0 ? { maxBoundaryGapMs, hasLargeBoundaryGap } : {})
  };
}

async function getBatchCostImpl(
  userId: string,
  link: { projectId: string | null; repoKey: string | null },
  transitions: TransitionLike[],
  nowMs: number,
  options?: BatchCostOptions
): Promise<BatchCost | null> {
  const intervals = buildPhaseIntervals(transitions, new Date(nowMs), options);
  if (intervals.length === 0) return null;
  // 关联键回退链：projectId 优先；null 时按 repoKey；两者皆空不发起任何查询
  if (!link.projectId && !link.repoKey) return null;

  const staleLast = intervals.at(-1)?.staleClosed ? intervals.at(-1)! : null;
  const meta = {
    staleCappedAtIso: staleLast ? staleLast.end.toISOString() : null,
    transitionsTruncated: Boolean(options?.transitionsTruncated),
    maxBoundaryGapMs: computeMaxBoundaryGapMs(transitions)
  };

  // Short-circuit zero-width batches (e.g. done-only) without hitting the DB.
  if (!intervals.some((interval) => interval.end.getTime() > interval.start.getTime())) {
    return assembleBatchCost(
      intervals.map((interval) => phaseCost(interval, [], {})),
      meta
    );
  }

  const prices = await getEffectivePrices();
  const usageByInterval = await loadPhaseUsage(userId, link, intervals);
  const allPhases = intervals.map((interval, index) =>
    phaseCost(interval, usageByInterval.get(index) ?? [], prices)
  );
  return assembleBatchCost(allPhases, meta);
}

/**
 * 批次成本聚合（30s 缓存，与 summaries.ts 同款包装）。两页卡片（/harness/[id]
 * overview 与 /projects/[id] 联动）必须共用本导出。
 */
const getActiveBatchCost = unstable_cache(
  async (
    userId: string,
    link: { projectId: string | null; repoKey: string | null },
    transitions: TransitionLike[],
    nowMs: number,
    options?: BatchCostOptions
  ) => getBatchCostImpl(userId, link, transitions, nowMs, options),
  ["getBatchCost"],
  { revalidate: CACHE_REVALIDATE_SECONDS, tags: [MODEL_PRICES_CACHE_TAG] }
);

const getClosedBatchCost = unstable_cache(
  async (
    userId: string,
    link: { projectId: string | null; repoKey: string | null },
    transitions: TransitionLike[],
    nowMs: number,
    options?: BatchCostOptions
  ) => getBatchCostImpl(userId, link, transitions, nowMs, options),
  ["getBatchCost", "closed"],
  { revalidate: false, tags: [MODEL_PRICES_CACHE_TAG] }
);

/** Pure cache-key decision: true when intervals are non-empty and none remain openEnded. */
export function allPhaseIntervalsClosed(
  transitions: TransitionLike[],
  nowMs: number,
  options?: BatchCostOptions
): boolean {
  const intervals = buildPhaseIntervals(transitions, new Date(nowMs), options);
  return intervals.length > 0 && intervals.every((interval) => !interval.openEnded);
}

export function batchCostCacheNowMs(
  transitions: TransitionLike[],
  nowMs: number,
  options?: BatchCostOptions
): number {
  const intervals = buildPhaseIntervals(transitions, new Date(nowMs), options);
  if (intervals.length > 0 && intervals.every((interval) => !interval.openEnded)) {
    const last = intervals.at(-1)!;
    if (last.staleClosed) {
      const reportedAt = toValidDate(options?.reportedAt);
      const staleAfterMs = options?.staleAfterMs ?? HARNESS_COST_STALE_WINDOW_MS;
      const baseMs = reportedAt ? reportedAt.getTime() : last.end.getTime();
      return baseMs + staleAfterMs + 1;
    }
    return CLOSED_BATCH_NOW_MS;
  }
  return nowMs;
}

function normalizeCacheOptions(options?: BatchCostOptions): BatchCostOptions | undefined {
  if (!options) return undefined;
  const reportedAt = toValidDate(options.reportedAt);
  const hasReportedAt = reportedAt !== null;
  const hasCustomStale = options.staleAfterMs !== undefined && options.staleAfterMs !== HARNESS_COST_STALE_WINDOW_MS;
  const hasTruncated = Boolean(options.transitionsTruncated);
  if (!hasReportedAt && !hasCustomStale && !hasTruncated) {
    return undefined;
  }
  return {
    reportedAt: reportedAt ? reportedAt.toISOString() : null,
    ...(hasCustomStale ? { staleAfterMs: options.staleAfterMs } : {}),
    ...(hasTruncated ? { transitionsTruncated: true } : {})
  };
}

export function getBatchCost(
  userId: string,
  link: { projectId: string | null; repoKey: string | null },
  transitions: TransitionLike[],
  nowMs: number,
  options?: BatchCostOptions
): Promise<BatchCost | null> {
  const normalizedOptions = normalizeCacheOptions(options);
  const intervals = buildPhaseIntervals(transitions, new Date(nowMs), normalizedOptions);
  const last = intervals.at(-1);
  const isTerminalClosed = Boolean(
    intervals.length > 0 && intervals.every((iv) => !iv.openEnded) && !last?.staleClosed
  );
  const cacheNowMs = batchCostCacheNowMs(transitions, nowMs, normalizedOptions);
  const cached = isTerminalClosed ? getClosedBatchCost : getActiveBatchCost;
  if (normalizedOptions === undefined) {
    return cached(userId, link, transitions, cacheNowMs);
  }
  return cached(userId, link, transitions, cacheNowMs, normalizedOptions);
}

/**
 * 缓存窗口对齐的 now：量化到 30s 粒度，使两页在同一窗口内拿到相同 cache key。
 */
export function quantizedNowMs(): number {
  return Math.floor(Date.now() / (CACHE_REVALIDATE_SECONDS * 1000)) * CACHE_REVALIDATE_SECONDS * 1000;
}

export type CurrentBatchTransitionsEntry = {
  transitions: TransitionLike[];
  truncated: boolean;
};

type BoundaryTransitionQueryRow = {
  harnessProjectId: string;
  fromStatus: string | null;
  toStatus: string;
  toBatch: string | null;
  batchBoundary: boolean;
  fixRounds: number;
  observedAfter: Date | string | null;
  observedAt: Date | string;
};

/**
 * 单次 CTE SQL 为多个 HarnessProject 加载「最新 batchBoundary 起算」的当前批次全部流转
 * （单项目上限 MAX_CURRENT_BATCH_TRANSITIONS=500），彻底消除 100 条截断与 N+1 查询，
 * 并保证 /harness/[id] 与 /projects/[id] 两页拿到完全一致的过渡序列。
 */
export async function loadCurrentBatchTransitionsMap(
  userId: string,
  harnessProjectIds: readonly string[],
  maxTransitions = MAX_CURRENT_BATCH_TRANSITIONS
): Promise<Map<string, CurrentBatchTransitionsEntry>> {
  const result = new Map<string, CurrentBatchTransitionsEntry>();
  const uniqueIds = Array.from(new Set(harnessProjectIds.filter(Boolean)));
  if (uniqueIds.length === 0) return result;
  for (const id of uniqueIds) {
    result.set(id, { transitions: [], truncated: false });
  }

  const limitPlusOne = maxTransitions + 1;
  const rows = await prisma.$queryRaw<BoundaryTransitionQueryRow[]>(Prisma.sql`
    WITH latest_boundary AS (
      SELECT
        t."harnessProjectId",
        MAX(t."observedAt") AS "boundaryAt"
      FROM "HarnessTransition" t
      WHERE t."userId" = ${userId}
        AND t."harnessProjectId" IN (${Prisma.join(uniqueIds)})
        AND t."batchBoundary" = true
      GROUP BY t."harnessProjectId"
    ),
    ranked AS (
      SELECT
        t."harnessProjectId",
        t."fromStatus",
        t."toStatus",
        t."toBatch",
        t."batchBoundary",
        t."fixRounds",
        t."observedAfter",
        t."observedAt",
        t."id",
        ROW_NUMBER() OVER (
          PARTITION BY t."harnessProjectId"
          ORDER BY t."observedAt" DESC, t."id" DESC
        ) AS rn
      FROM "HarnessTransition" t
      LEFT JOIN latest_boundary lb ON lb."harnessProjectId" = t."harnessProjectId"
      WHERE t."userId" = ${userId}
        AND t."harnessProjectId" IN (${Prisma.join(uniqueIds)})
        AND (lb."boundaryAt" IS NULL OR t."observedAt" >= lb."boundaryAt")
    )
    SELECT
      "harnessProjectId",
      "fromStatus",
      "toStatus",
      "toBatch",
      "batchBoundary",
      "fixRounds",
      "observedAfter",
      "observedAt"
    FROM ranked
    WHERE rn <= ${limitPlusOne}
    ORDER BY "harnessProjectId" ASC, "observedAt" ASC, "id" ASC
  `);

  const grouped = new Map<string, TransitionLike[]>();
  for (const row of rows) {
    const list = grouped.get(row.harnessProjectId) ?? [];
    list.push({
      fromStatus: row.fromStatus,
      toStatus: row.toStatus,
      toBatch: row.toBatch,
      batchBoundary: row.batchBoundary,
      fixRounds: row.fixRounds,
      observedAfter: toValidDate(row.observedAfter),
      observedAt: toValidDate(row.observedAt) ?? new Date(0)
    });
    grouped.set(row.harnessProjectId, list);
  }

  for (const [projectId, list] of grouped.entries()) {
    const truncated = list.length > maxTransitions;
    result.set(projectId, {
      transitions: truncated ? list.slice(list.length - maxTransitions) : list,
      truncated
    });
  }

  return result;
}

/** 供单项目取当前批次 transitions 的便捷封装 */
export async function loadCurrentBatchTransitions(harnessProjectId: string): Promise<TransitionLike[]> {
  return prisma.harnessTransition.findMany({
    where: { harnessProjectId },
    orderBy: [{ observedAt: "asc" }, { id: "asc" }],
    select: {
      fromStatus: true,
      toStatus: true,
      toBatch: true,
      batchBoundary: true,
      fixRounds: true,
      observedAfter: true,
      observedAt: true
    }
  });
}
