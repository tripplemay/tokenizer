// BL-PERF-ANALYTICS F001：agent 性能分析纯口径层（无 prisma / next / react 依赖）。
//
// 冻结口径：
// 1. 纯验收批次打标（isEvaluatorOnly）：features 快照非空且全部 feature 的 executor === "evaluator"。
//    该类批次无 building/fixing 环，绝不纳入一次通过率与返工轮数分母，防虚增指标。
// 2. 一次通过率（firstPassRate）：仅统计 archivedReason === "done" 且 !isEvaluatorOnly 的交付型完成批次；
//    分子为 fixRounds === 0（与建档时 firstPass 同源，按 !isEvaluatorOnly 过滤）；superseded 不入分母，单独计数展示。
// 3. 返工轮数分布（avgFixRounds / maxFixRounds / 4 桶直方图 0 | 1 | 2 | 3+）：同上仅统计交付型完成批次。
// 4. 每 feature 成本（costPerFeatureUsd / avgCostPerFeatureUsd）：单批 = batchCostUsd / totalCount（totalCount>0）；
//    全局/项目均值按加权口径 = sum(有价批 costUsd) / sum(对应批 totalCount)；未定价模型 token 经 hasUnpricedUsage 显式披露。
// 5. 阶段耗时（durationMs）：复用 buildTransitionTimeline({ now: new Date(0), reportIsFresh: false }) 计算已封闭批次耗时；
//    superseded 与未闭合批次恒 null；无任何数据维度时由 UI 整列隐藏。

import { parseHarnessDetailFeatures } from "./harness-detail";
import { buildTransitionTimeline, type TransitionRow } from "./harness-transitions";

export type FixRoundsBucket = "0" | "1" | "2" | "3+";

export interface FixRoundsHistogramEntry {
  bucket: FixRoundsBucket;
  count: number;
}

export interface ArchivedBatchInput {
  id: string;
  harnessProjectId: string;
  projectName: string;
  repoKey: string;
  linkedProjectId: string | null;
  batch: string;
  status: string;
  fixRounds: number;
  completedCount: number;
  totalCount: number;
  headSha: string | null;
  signoff: string | null;
  dashboardUrl: string | null;
  features: unknown;
  firstPass: boolean;
  archivedReason: string;
  doneAt: Date | string | null;
  reportedAt: Date | string;
}

export interface BatchCostSupplement {
  totalCostUsd: number;
  totalComputeTokens: number;
  reworkCostUsd: number;
  hasUnpricedUsage: boolean;
  unpricedComputeTokens: number;
}

export interface HarnessAnalyticsBatchRow {
  id: string;
  harnessProjectId: string;
  projectName: string;
  repoKey: string;
  linkedProjectId: string | null;
  batch: string;
  status: string;
  fixRounds: number;
  completedCount: number;
  totalCount: number;
  headSha: string | null;
  signoff: string | null;
  dashboardUrl: string | null;
  archivedReason: string;
  isDone: boolean;
  isSuperseded: boolean;
  isEvaluatorOnly: boolean;
  isFirstPass: boolean;
  archivedAtIso: string;
  hasSignoff: boolean;
  costUsd: number | null;
  costPerFeatureUsd: number | null;
  reworkCostUsd: number | null;
  hasUnpricedUsage: boolean;
  unpricedComputeTokens: number;
  durationMs: number | null;
}

export interface HarnessAnalyticsSummary {
  totalArchived: number;
  doneCount: number;
  eligibleDoneCount: number;
  supersededCount: number;
  evaluatorOnlyCount: number;
  firstPassCount: number;
  firstPassRate: number | null;
  avgFixRounds: number | null;
  maxFixRounds: number | null;
  fixRoundsHistogram: FixRoundsHistogramEntry[];
  totalPricedBatches: number;
  avgCostPerFeatureUsd: number | null;
  totalCostUsd: number | null;
  hasUnpricedUsage: boolean;
  unpricedComputeTokens: number;
  costAvailable: boolean;
  durationAvailable: boolean;
}

export interface HarnessAnalyticsProjectGroup {
  harnessProjectId: string;
  projectName: string;
  repoKey: string;
  linkedProjectId: string | null;
  summary: HarnessAnalyticsSummary;
  batches: HarnessAnalyticsBatchRow[];
}

export interface HarnessAnalyticsReport {
  summary: HarnessAnalyticsSummary;
  projects: HarnessAnalyticsProjectGroup[];
  truncated: boolean;
  limit: number;
}

const BUCKET_ORDER: readonly FixRoundsBucket[] = ["0", "1", "2", "3+"];

function toIsoString(value: Date | string | null | undefined, fallback: Date | string): string {
  const candidate = value ?? fallback;
  const date = candidate instanceof Date ? candidate : new Date(candidate);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

export function isEvaluatorOnlyBatch(features: unknown): boolean {
  const parsed = parseHarnessDetailFeatures(features);
  return parsed.length > 0 && parsed.every((feature) => feature.executor === "evaluator");
}

export function fixRoundsBucket(fixRounds: number): FixRoundsBucket {
  if (!Number.isFinite(fixRounds) || fixRounds <= 0) return "0";
  if (fixRounds === 1) return "1";
  if (fixRounds === 2) return "2";
  return "3+";
}

export function computeClosedBatchDurationMs(
  archivedReason: string,
  transitions: readonly TransitionRow[]
): number | null {
  if (archivedReason !== "done" || transitions.length === 0) return null;
  const groups = buildTransitionTimeline(transitions, {
    now: new Date(0),
    reportIsFresh: false
  });
  return groups.at(-1)?.totalMs ?? null;
}

export function formatAnalyticsDuration(durationMs: number): string {
  const totalMinutes = Math.round(Math.max(0, durationMs) / 60_000);
  if (totalMinutes < 1) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function summarizeArchivedBatches(rows: readonly HarnessAnalyticsBatchRow[]): HarnessAnalyticsSummary {
  const bucketCounts: Record<FixRoundsBucket, number> = { "0": 0, "1": 0, "2": 0, "3+": 0 };
  let doneCount = 0;
  let eligibleDoneCount = 0;
  let supersededCount = 0;
  let evaluatorOnlyCount = 0;
  let firstPassCount = 0;
  let totalFixRounds = 0;
  let maxFixRounds: number | null = null;

  let totalPricedBatches = 0;
  let totalCostUsdSum = 0;
  let weightedCostSum = 0;
  let weightedFeatureSum = 0;
  let hasUnpricedUsage = false;
  let unpricedComputeTokens = 0;
  let costAvailable = false;
  let durationAvailable = false;

  for (const row of rows) {
    if (row.isSuperseded) {
      supersededCount += 1;
    } else if (row.isDone) {
      doneCount += 1;
      if (row.isEvaluatorOnly) {
        evaluatorOnlyCount += 1;
      } else {
        eligibleDoneCount += 1;
        if (row.isFirstPass) firstPassCount += 1;
        const normalizedRounds = Math.max(0, row.fixRounds);
        totalFixRounds += normalizedRounds;
        maxFixRounds = maxFixRounds === null ? normalizedRounds : Math.max(maxFixRounds, normalizedRounds);
        bucketCounts[fixRoundsBucket(normalizedRounds)] += 1;
      }
    }

    if (row.costUsd !== null && Number.isFinite(row.costUsd)) {
      costAvailable = true;
      totalPricedBatches += 1;
      totalCostUsdSum += row.costUsd;
      if (row.totalCount > 0) {
        weightedCostSum += row.costUsd;
        weightedFeatureSum += row.totalCount;
      }
    }
    if (row.hasUnpricedUsage) {
      hasUnpricedUsage = true;
      unpricedComputeTokens += Math.max(0, row.unpricedComputeTokens);
    }
    if (row.durationMs !== null && Number.isFinite(row.durationMs)) {
      durationAvailable = true;
    }
  }

  return {
    totalArchived: rows.length,
    doneCount,
    eligibleDoneCount,
    supersededCount,
    evaluatorOnlyCount,
    firstPassCount,
    firstPassRate: eligibleDoneCount > 0 ? firstPassCount / eligibleDoneCount : null,
    avgFixRounds: eligibleDoneCount > 0 ? totalFixRounds / eligibleDoneCount : null,
    maxFixRounds,
    fixRoundsHistogram: BUCKET_ORDER.map((bucket) => ({ bucket, count: bucketCounts[bucket] })),
    totalPricedBatches,
    avgCostPerFeatureUsd: weightedFeatureSum > 0 ? weightedCostSum / weightedFeatureSum : null,
    totalCostUsd: costAvailable ? totalCostUsdSum : null,
    hasUnpricedUsage,
    unpricedComputeTokens,
    costAvailable,
    durationAvailable
  };
}

export function buildHarnessAnalyticsReport(
  inputs: readonly ArchivedBatchInput[],
  supplements?: {
    costByArchiveId?: ReadonlyMap<string, BatchCostSupplement>;
    durationByArchiveId?: ReadonlyMap<string, number | null>;
  },
  options?: { truncated?: boolean; limit?: number }
): HarnessAnalyticsReport {
  const rows: HarnessAnalyticsBatchRow[] = inputs.map((input) => {
    const isDone = input.archivedReason === "done";
    const isSuperseded = input.archivedReason === "superseded";
    const isEvaluatorOnly = isEvaluatorOnlyBatch(input.features);
    const fixRounds = Math.max(0, Number.isFinite(input.fixRounds) ? Math.trunc(input.fixRounds) : 0);
    const completedCount = Math.max(0, Number.isFinite(input.completedCount) ? Math.trunc(input.completedCount) : 0);
    const totalCount = Math.max(0, Number.isFinite(input.totalCount) ? Math.trunc(input.totalCount) : 0);
    const cost = supplements?.costByArchiveId?.get(input.id) ?? null;
    const rawDuration = supplements?.durationByArchiveId?.get(input.id) ?? null;
    const durationMs = rawDuration !== null && Number.isFinite(rawDuration) ? Math.max(0, rawDuration) : null;
    const costUsd = cost && Number.isFinite(cost.totalCostUsd) ? cost.totalCostUsd : null;

    return {
      id: input.id,
      harnessProjectId: input.harnessProjectId,
      projectName: input.projectName,
      repoKey: input.repoKey,
      linkedProjectId: input.linkedProjectId,
      batch: input.batch,
      status: input.status,
      fixRounds,
      completedCount,
      totalCount,
      headSha: input.headSha,
      signoff: input.signoff,
      dashboardUrl: input.dashboardUrl,
      archivedReason: input.archivedReason,
      isDone,
      isSuperseded,
      isEvaluatorOnly,
      isFirstPass: isDone && !isEvaluatorOnly && fixRounds === 0,
      archivedAtIso: toIsoString(input.doneAt, input.reportedAt),
      hasSignoff: Boolean(input.signoff && input.signoff.trim().length > 0),
      costUsd,
      costPerFeatureUsd: costUsd !== null && totalCount > 0 ? costUsd / totalCount : null,
      reworkCostUsd: cost && Number.isFinite(cost.reworkCostUsd) ? cost.reworkCostUsd : null,
      hasUnpricedUsage: Boolean(cost?.hasUnpricedUsage),
      unpricedComputeTokens: cost?.unpricedComputeTokens ?? 0,
      durationMs
    };
  });

  const grouped = new Map<string, HarnessAnalyticsBatchRow[]>();
  for (const row of rows) {
    const existing = grouped.get(row.harnessProjectId);
    if (existing) existing.push(row);
    else grouped.set(row.harnessProjectId, [row]);
  }

  const projects: HarnessAnalyticsProjectGroup[] = [];
  for (const [harnessProjectId, projectRows] of grouped.entries()) {
    const sortedBatches = [...projectRows].sort((left, right) => {
      const timeDelta = Date.parse(right.archivedAtIso) - Date.parse(left.archivedAtIso);
      if (timeDelta !== 0) return timeDelta;
      return left.batch.localeCompare(right.batch);
    });
    const head = sortedBatches[0];
    projects.push({
      harnessProjectId,
      projectName: head.projectName,
      repoKey: head.repoKey,
      linkedProjectId: head.linkedProjectId,
      summary: summarizeArchivedBatches(sortedBatches),
      batches: sortedBatches
    });
  }

  projects.sort((left, right) => {
    const leftLatest = Date.parse(left.batches[0]?.archivedAtIso ?? "");
    const rightLatest = Date.parse(right.batches[0]?.archivedAtIso ?? "");
    const timeDelta = rightLatest - leftLatest;
    if (timeDelta !== 0) return timeDelta;
    return left.projectName.localeCompare(right.projectName);
  });

  return {
    summary: summarizeArchivedBatches(rows),
    projects,
    truncated: Boolean(options?.truncated),
    limit: options?.limit ?? rows.length
  };
}
