/**
 * Real-Postgres probes for BL-BACKEND-REVIEW Slice S2 Round 3 (S2-R3-01).
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/s2-r3-harness-cost-scan.probe.test.ts
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  revalidateTag: vi.fn(),
}));

import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db";
import { buildPhaseIntervals, getBatchCost, type TransitionLike } from "@/server/harness-cost";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;

type ExplainNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Actual Loops"?: number;
  Plans?: ExplainNode[];
};

type ExplainPlanJson = Array<{
  Plan: ExplainNode;
  "Execution Time"?: number;
}>;

function collectNodes(node: ExplainNode): ExplainNode[] {
  return [node, ...(node.Plans ?? []).flatMap(collectNodes)];
}

function makeHourlyTransitions(count: number, startIso: string): TransitionLike[] {
  const startMs = Date.parse(startIso);
  const phases = ["planning", "building", "verifying", "fixing", "reverifying"] as const;
  return Array.from({ length: count }, (_, idx) => ({
    fromStatus: idx === 0 ? null : phases[(idx - 1) % phases.length],
    toStatus: phases[idx % phases.length],
    toBatch: "BL-PROBE-01",
    batchBoundary: idx === 0,
    fixRounds: Math.floor(idx / 3),
    observedAt: new Date(startMs + idx * 3_600_000),
  }));
}

describe.skipIf(!DB_URL)("S2-R3 harness-cost loadPhaseUsage scan probes", () => {
  it("reproduces S2-R3-01: loadPhaseUsage omits scalar occurredAt bounds, causing full-table Parallel Seq Scan on hot project seed-prj-0001", async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    const transitions = makeHourlyTransitions(10, "2026-10-01T00:00:00.000Z");
    const intervals = buildPhaseIntervals(transitions, new Date("2026-10-01T10:00:00.000Z"));
    expect(intervals).toHaveLength(10);

    const intervalValues = Prisma.join(
      intervals.map(
        (interval, index) =>
          Prisma.sql`(${index}::integer, ${interval.start}::timestamptz, ${interval.end}::timestamptz)`
      )
    );

    // Exact query shape from src/server/harness-cost.ts:203-222 (projectId branch)
    const unboudedExplain = await prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainPlanJson }>>(Prisma.sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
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
      WHERE usage."userId" = 'review-seed-heavy'
        AND usage."projectId" = 'seed-prj-0001'
      GROUP BY intervals."intervalIdx", usage."model"
      ORDER BY intervals."intervalIdx" ASC
    `);

    const root = unboudedExplain[0]["QUERY PLAN"][0];
    const nodes = collectNodes(root.Plan);
    const seqScan = nodes.find((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "UsageEvent");
    expect(seqScan).toBeDefined();
    const totalBuffers = (root.Plan["Shared Hit Blocks"] ?? 0) + (root.Plan["Shared Read Blocks"] ?? 0);
    expect(totalBuffers).toBeGreaterThan(40_000);

    // Bounded query shape (proposed fix): add outer scalar occurredAt bounds
    const minStart = intervals[0].start;
    const maxEnd = intervals[intervals.length - 1].end;
    const boundedExplain = await prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainPlanJson }>>(Prisma.sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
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
      WHERE usage."userId" = 'review-seed-heavy'
        AND usage."projectId" = 'seed-prj-0001'
        AND usage."occurredAt" >= ${minStart}::timestamptz
        AND usage."occurredAt" < ${maxEnd}::timestamptz
      GROUP BY intervals."intervalIdx", usage."model"
      ORDER BY intervals."intervalIdx" ASC
    `);

    const boundedRoot = boundedExplain[0]["QUERY PLAN"][0];
    const boundedNodes = collectNodes(boundedRoot.Plan);
    const boundedSeqScan = boundedNodes.find((n) => n["Node Type"] === "Seq Scan");
    expect(boundedSeqScan).toBeUndefined();
    const boundedBuffers =
      (boundedRoot.Plan["Shared Hit Blocks"] ?? 0) + (boundedRoot.Plan["Shared Read Blocks"] ?? 0);
    expect(boundedBuffers).toBeLessThan(2_000);
  });

  it("reproduces S2-R3-01: repoKey fallback lacks (userId, repoKey, occurredAt) index and scans all-time repoKey rows", async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    const transitions = makeHourlyTransitions(5, "2026-10-01T00:00:00.000Z");
    const intervals = buildPhaseIntervals(transitions, new Date("2026-10-01T05:00:00.000Z"));
    const intervalValues = Prisma.join(
      intervals.map(
        (interval, index) =>
          Prisma.sql`(${index}::integer, ${interval.start}::timestamptz, ${interval.end}::timestamptz)`
      )
    );

    const explain = await prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainPlanJson }>>(Prisma.sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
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
      WHERE usage."userId" = 'review-seed-heavy'
        AND usage."repoKey" = 'github.com/seeddev/d-heavy-repo-001'
      GROUP BY intervals."intervalIdx", usage."model"
      ORDER BY intervals."intervalIdx" ASC
    `);

    const root = explain[0]["QUERY PLAN"][0];
    const nodes = collectNodes(root.Plan);
    const repoIdxScan = nodes.find((n) => n["Index Name"] === "UsageEvent_repoKey_idx");
    expect(repoIdxScan).toBeDefined();
    expect(repoIdxScan?.["Actual Rows"]).toBeGreaterThan(100_000);
    const totalBuffers = (root.Plan["Shared Hit Blocks"] ?? 0) + (root.Plan["Shared Read Blocks"] ?? 0);
    expect(totalBuffers).toBeGreaterThan(40_000);
  });

  it("reproduces S2-R3-01: done-only zero-width batch still executes loadPhaseUsage full scan", async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    const doneOnly: TransitionLike[] = [
      {
        fromStatus: "verifying",
        toStatus: "done",
        toBatch: "BL-PROBE-DONE",
        batchBoundary: false,
        fixRounds: 0,
        observedAt: new Date("2026-10-01T12:00:00.000Z"),
      },
    ];
    const intervals = buildPhaseIntervals(doneOnly, new Date("2026-10-01T13:00:00.000Z"));
    expect(intervals).toHaveLength(1);
    expect(intervals[0].start.getTime()).toBe(intervals[0].end.getTime());

    const querySpy = vi.spyOn(prisma, "$queryRaw");
    const cost = await getBatchCost(
      "review-seed-heavy",
      { projectId: "seed-prj-0001", repoKey: "github.com/seeddev/d-heavy-repo-001" },
      doneOnly,
      0
    );
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(cost?.totalComputeTokens).toBe(0);
    expect(cost?.totalCostUsd).toBe(0);
    querySpy.mockRestore();
  });
});
