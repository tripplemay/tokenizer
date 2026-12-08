import { prisma } from "./db";
import {
  allPhaseIntervalsClosed,
  buildPhaseIntervals,
  CLOSED_BATCH_NOW_MS,
  getBatchCost as defaultGetBatchCost,
  type BatchCost,
  type TransitionLike
} from "./harness-cost";
import {
  buildHarnessAnalyticsReport,
  computeClosedBatchDurationMs,
  type ArchivedBatchInput,
  type BatchCostSupplement,
  type HarnessAnalyticsReport
} from "@/shared/harness-analytics";
import type { TransitionRow } from "@/shared/harness-transitions";

export const MAX_ANALYTICS_ARCHIVES = 200;
export const MAX_ANALYTICS_TRANSITIONS = 5_000;
export const MAX_ANALYTICS_COST_BATCHES = 60;
const COST_LOOKUP_CONCURRENCY = 10;

export type BatchCostResolver = (
  userId: string,
  link: { projectId: string | null; repoKey: string | null },
  transitions: TransitionLike[],
  nowMs: number
) => Promise<BatchCost | null>;

type TransitionBucketRow = TransitionRow & TransitionLike & { harnessProjectId: string };

function transitionBucketKey(harnessProjectId: string, batch: string): string {
  return `${harnessProjectId}\u0000${batch}`;
}

function canPriceClosedDoneBatch(
  archivedReason: string,
  link: { projectId: string | null; repoKey: string | null },
  transitions: readonly TransitionLike[]
): boolean {
  if (archivedReason !== "done") return false;
  if (!link.projectId && !link.repoKey) return false;
  if (transitions.length === 0) return false;
  if (!allPhaseIntervalsClosed(transitions as TransitionLike[], CLOSED_BATCH_NOW_MS)) return false;
  return buildPhaseIntervals(transitions as TransitionLike[], new Date(CLOSED_BATCH_NOW_MS)).some(
    (interval) => interval.end.getTime() > interval.start.getTime()
  );
}

/**
 * 聚合租户已归档 Harness 批次的质量、耗时与（可选）成本指标（BL-PERF-ANALYTICS F001）。
 * - 所有 Prisma 查询严格限定 userId 与条数上界；
 * - 仅对已闭合且非零宽的 done 批次调用 getBatchCost(CLOSED_BATCH_NOW_MS)，绝不拉长 superseded 开区间或给零宽行打假 $0。
 */
export async function getHarnessAnalytics(
  userId: string,
  deps?: { getBatchCost?: BatchCostResolver | null }
): Promise<HarnessAnalyticsReport> {
  const archivesRaw = await prisma.harnessBatchArchive.findMany({
    where: { userId },
    orderBy: [{ doneAt: "desc" }, { reportedAt: "desc" }],
    take: MAX_ANALYTICS_ARCHIVES + 1,
    select: {
      id: true,
      harnessProjectId: true,
      repoKey: true,
      batch: true,
      status: true,
      fixRounds: true,
      completedCount: true,
      totalCount: true,
      headSha: true,
      signoff: true,
      dashboardUrl: true,
      features: true,
      firstPass: true,
      archivedReason: true,
      doneAt: true,
      reportedAt: true,
      harnessProject: { select: { name: true, projectId: true } }
    }
  });

  const truncated = archivesRaw.length > MAX_ANALYTICS_ARCHIVES;
  const archives = truncated ? archivesRaw.slice(0, MAX_ANALYTICS_ARCHIVES) : archivesRaw;
  if (archives.length === 0) {
    return buildHarnessAnalyticsReport([], undefined, { truncated: false, limit: MAX_ANALYTICS_ARCHIVES });
  }

  const projectIds = [...new Set(archives.map((row) => row.harnessProjectId))];
  const batchNames = [...new Set(archives.map((row) => row.batch))];
  const transitions = await prisma.harnessTransition.findMany({
    where: {
      userId,
      harnessProjectId: { in: projectIds },
      toBatch: { in: batchNames }
    },
    orderBy: [{ observedAt: "asc" }, { id: "asc" }],
    take: MAX_ANALYTICS_TRANSITIONS,
    select: {
      harnessProjectId: true,
      fromStatus: true,
      toStatus: true,
      fromBatch: true,
      toBatch: true,
      batchBoundary: true,
      fixRounds: true,
      observedAfter: true,
      observedAt: true
    }
  });

  const transitionsByBatch = new Map<string, TransitionBucketRow[]>();
  for (const row of transitions) {
    if (!row.toBatch) continue;
    const key = transitionBucketKey(row.harnessProjectId, row.toBatch);
    const list = transitionsByBatch.get(key);
    if (list) list.push(row);
    else transitionsByBatch.set(key, [row]);
  }

  const durationByArchiveId = new Map<string, number | null>();
  const costCandidates: Array<{
    id: string;
    link: { projectId: string | null; repoKey: string | null };
    transitions: TransitionLike[];
  }> = [];

  for (const row of archives) {
    const batchTransitions = transitionsByBatch.get(transitionBucketKey(row.harnessProjectId, row.batch)) ?? [];
    durationByArchiveId.set(row.id, computeClosedBatchDurationMs(row.archivedReason, batchTransitions));
    const link = { projectId: row.harnessProject.projectId ?? null, repoKey: row.repoKey };
    if (
      costCandidates.length < MAX_ANALYTICS_COST_BATCHES &&
      canPriceClosedDoneBatch(row.archivedReason, link, batchTransitions)
    ) {
      costCandidates.push({ id: row.id, link, transitions: batchTransitions });
    }
  }

  const costResolver = deps && "getBatchCost" in deps ? deps.getBatchCost : defaultGetBatchCost;
  const costByArchiveId = new Map<string, BatchCostSupplement>();
  if (costResolver && costCandidates.length > 0) {
    for (let offset = 0; offset < costCandidates.length; offset += COST_LOOKUP_CONCURRENCY) {
      const chunk = costCandidates.slice(offset, offset + COST_LOOKUP_CONCURRENCY);
      const resolved = await Promise.all(
        chunk.map(async (candidate) => {
          try {
            const cost = await costResolver(
              userId,
              candidate.link,
              candidate.transitions,
              CLOSED_BATCH_NOW_MS
            );
            return { id: candidate.id, cost };
          } catch {
            return { id: candidate.id, cost: null };
          }
        })
      );
      for (const entry of resolved) {
        if (!entry.cost) continue;
        costByArchiveId.set(entry.id, {
          totalCostUsd: entry.cost.totalCostUsd,
          totalComputeTokens: entry.cost.totalComputeTokens,
          reworkCostUsd: entry.cost.reworkCostUsd,
          hasUnpricedUsage: entry.cost.hasUnpricedUsage,
          unpricedComputeTokens: entry.cost.unpricedComputeTokens
        });
      }
    }
  }

  const inputs: ArchivedBatchInput[] = archives.map((row) => ({
    id: row.id,
    harnessProjectId: row.harnessProjectId,
    projectName: row.harnessProject.name,
    repoKey: row.repoKey,
    linkedProjectId: row.harnessProject.projectId ?? null,
    batch: row.batch,
    status: row.status,
    fixRounds: row.fixRounds,
    completedCount: row.completedCount,
    totalCount: row.totalCount,
    headSha: row.headSha,
    signoff: row.signoff,
    dashboardUrl: row.dashboardUrl,
    features: row.features,
    firstPass: row.firstPass,
    archivedReason: row.archivedReason,
    doneAt: row.doneAt,
    reportedAt: row.reportedAt
  }));

  return buildHarnessAnalyticsReport(
    inputs,
    { costByArchiveId, durationByArchiveId },
    { truncated, limit: MAX_ANALYTICS_ARCHIVES }
  );
}
