/**
 * Independent adversarial falsification probe for audit finding S2-R1-05.
 *
 * Tests:
 * 1. EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) across all 5 daily chart queries
 *    on review-seed-heavy (481,494 rows) and seed-dev-heavy-mbp (293,804 rows),
 *    including the 30d window.
 * 2. Real end-to-end execution of getDailySummary, getDailyCost, getDailyBySource,
 *    getDailyByDevice, and getDailyForDevice via Prisma against Postgres.
 * 3. Real Next.js 15 unstable_cache cold-miss concurrency behavior (simulating
 *    two sibling Suspense components rendering concurrently without React.cache).
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s2-r1-05.probe.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  (globalThis as Record<string, unknown>).AsyncLocalStorage ??= AsyncLocalStorage;
});

import { unstable_cache } from "next/cache";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external.js";
import { prisma } from "@/server/db";
import {
  getDailyByDevice,
  getDailyBySource,
  getDailyCost,
  getDailyForDevice,
  getDailySummary,
} from "@/server/summaries";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;

type PlanNode = {
  "Node Type": string;
  Strategy?: string;
  "Relation Name"?: string;
  "Plan Rows": number;
  "Actual Rows": number;
  "Sort Method"?: string;
  "Sort Space Type"?: string;
  "Sort Space Used"?: number;
  "Actual Total Time": number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
};

type ExplainResult = Array<{
  Plan: PlanNode;
  "Execution Time": number;
}>;

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) {
    collectNodes(child, out);
  }
  return out;
}

function createInMemoryIncrementalCache() {
  const store = new Map<string, unknown>();
  return {
    isOnDemandRevalidate: false,
    async generateCacheKey(key: string) {
      return key;
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, data: unknown, ctx: unknown) {
      store.set(key, { value: data, isStale: false, ctx });
    },
    clear() {
      store.clear();
    },
  };
}

describe.skipIf(!DB_URL)("Falsification S2-R1-05: daily chart aggregation queries", () => {
  const memoryCache = createInMemoryIncrementalCache();
  let prevIncrementalCache: unknown;

  beforeAll(() => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    prevIncrementalCache = (globalThis as Record<string, unknown>).__incrementalCache;
    (globalThis as Record<string, unknown>).__incrementalCache = memoryCache;
  });

  afterAll(async () => {
    (globalThis as Record<string, unknown>).__incrementalCache = prevIncrementalCache;
    await prisma.$disconnect();
  });

  it("reproduces S2-R1-05: all 5 daily chart queries misestimate groups, reject HashAggregate, Seq Scan, and spill external merge sorts to disk", async () => {
    const queries: Array<{ name: string; sql: Promise<Array<{ "QUERY PLAN": ExplainResult }>> }> = [
      {
        name: "getDailySummaryImpl",
        sql: prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainResult }>>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT
            date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
            SUM("totalTokens")::bigint AS "totalTokens",
            SUM("inputTokens")::bigint AS "inputTokens",
            SUM("outputTokens")::bigint AS "outputTokens",
            SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
            SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
          FROM "UsageEvent"
          WHERE "occurredAt" >= '2026-06-09T19:00:00'::timestamp AND "userId" = 'review-seed-heavy'
          GROUP BY 1
          ORDER BY 1 ASC
        `,
      },
      {
        name: "getDailyCostImpl",
        sql: prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainResult }>>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT
            date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
            model,
            SUM("inputTokens")::bigint AS input,
            SUM("cachedInputTokens")::bigint AS cached,
            SUM("cacheWriteTokens")::bigint AS cwrite,
            SUM("outputTokens")::bigint AS output
          FROM "UsageEvent"
          WHERE "occurredAt" >= '2026-06-09T19:00:00'::timestamp AND "userId" = 'review-seed-heavy'
          GROUP BY 1, 2
          ORDER BY 1 ASC
        `,
      },
      {
        name: "getDailyBySourceImpl",
        sql: prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainResult }>>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT
            date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
            source,
            SUM("inputTokens")::bigint AS input
          FROM "UsageEvent"
          WHERE "occurredAt" >= '2026-06-09T19:00:00'::timestamp AND "userId" = 'review-seed-heavy'
          GROUP BY 1, 2
          ORDER BY 1 ASC
        `,
      },
      {
        name: "getDailyByDeviceImpl",
        sql: prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainResult }>>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT
            date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
            "deviceId",
            model,
            SUM("inputTokens")::bigint AS input,
            SUM("cachedInputTokens")::bigint AS cached,
            SUM("cacheWriteTokens")::bigint AS cwrite,
            SUM("outputTokens")::bigint AS output
          FROM "UsageEvent"
          WHERE "occurredAt" >= '2026-06-09T19:00:00'::timestamp AND "userId" = 'review-seed-heavy'
          GROUP BY 1, 2, 3
          ORDER BY 1 ASC
        `,
      },
      {
        name: "getDailyForDevice",
        sql: prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainResult }>>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT
            date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
            SUM("totalTokens")::bigint AS "totalTokens",
            SUM("inputTokens")::bigint AS "inputTokens",
            SUM("outputTokens")::bigint AS "outputTokens",
            SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
            SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
          FROM "UsageEvent"
          WHERE "occurredAt" >= '2026-06-09T19:00:00'::timestamp AND "deviceId" = 'seed-dev-heavy-mbp' AND "userId" = 'review-seed-heavy'
          GROUP BY 1
          ORDER BY 1 ASC
        `,
      },
    ];

    const summaryStats: Array<{
      name: string;
      execMs: number;
      planGroups: number;
      actualGroups: number;
      sortMethod: string | undefined;
      sortDiskKb: number | undefined;
      scanType: string | undefined;
    }> = [];

    for (const q of queries) {
      const rows = await q.sql;
      const plan = rows[0]["QUERY PLAN"][0];
      const nodes = collectNodes(plan.Plan);
      const sortNode = nodes.find((n) => n["Node Type"] === "Sort");
      const scanNode = nodes.find((n) => n["Relation Name"] === "UsageEvent");
      const aggNode = plan.Plan;

      expect(aggNode["Node Type"]).toBe("Aggregate");
      expect(aggNode.Strategy).toBe("Sorted");
      expect(aggNode["Plan Rows"]).toBeGreaterThan(250_000);
      expect(aggNode["Actual Rows"]).toBeLessThan(20_000);
      expect(scanNode?.["Node Type"]).toBe("Seq Scan");
      expect(sortNode?.["Sort Method"]).toBe("external merge");
      expect(sortNode?.["Sort Space Type"]).toBe("Disk");
      expect(sortNode?.["Sort Space Used"]).toBeGreaterThan(5_000);

      summaryStats.push({
        name: q.name,
        execMs: plan["Execution Time"],
        planGroups: aggNode["Plan Rows"],
        actualGroups: aggNode["Actual Rows"],
        sortMethod: sortNode?.["Sort Method"],
        sortDiskKb: sortNode?.["Sort Space Used"],
        scanType: scanNode?.["Node Type"],
      });
    }

    console.log("EXPLAIN summary:", JSON.stringify(summaryStats));
  });

  it("reproduces S2-R1-05: 30d window also triggers external merge Disk sort despite Index Scan", async () => {
    const rows = await prisma.$queryRaw<Array<{ "QUERY PLAN": ExplainResult }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT
        date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
        SUM("totalTokens")::bigint AS "totalTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= '2026-11-06T19:00:00'::timestamp AND "userId" = 'review-seed-heavy'
      GROUP BY 1
      ORDER BY 1 ASC
    `;
    const plan = rows[0]["QUERY PLAN"][0];
    const nodes = collectNodes(plan.Plan);
    const sortNode = nodes.find((n) => n["Node Type"] === "Sort");
    expect(plan.Plan["Plan Rows"]).toBeGreaterThan(90_000);
    expect(plan.Plan["Actual Rows"]).toBe(31);
    expect(sortNode?.["Sort Method"]).toBe("external merge");
    expect(sortNode?.["Sort Space Type"]).toBe("Disk");
  });

  it("reproduces S2-R1-05: real Next.js unstable_cache runs duplicate concurrent cold misses without React.cache", async () => {
    memoryCache.clear();
    let invocations = 0;
    const cachedFn = unstable_cache(
      async (tenantId: string, range: string, tz: string) => {
        invocations += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { tenantId, range, tz, invocation: invocations };
      },
      ["test-daily-summary"],
      { revalidate: 30 },
    );

    const fakeWorkStore = {
      route: "/",
      page: "/",
      incrementalCache: memoryCache,
      nextFetchId: 1,
      fetchCache: undefined,
      isOnDemandRevalidate: false,
      isDraftMode: false,
      isRevalidate: false,
      pendingRevalidates: {},
    };

    // Simulate HeroSection + DailyUsageSection rendering concurrently on cold cache
    await workAsyncStorage.run(fakeWorkStore as never, async () => {
      await Promise.all([
        cachedFn("review-seed-heavy", "all", "Asia/Bangkok"),
        cachedFn("review-seed-heavy", "all", "Asia/Bangkok"),
      ]);
    });

    // Without React.cache, unstable_cache executes the DB callback twice in the same render
    expect(invocations).toBe(2);
  });

  it("reproduces S2-R1-05: calling getDailySummary, getDailyCost, getDailyBySource cold on review-seed-heavy scans 180d 3+ times", async () => {
    memoryCache.clear();
    const rawSpy = prisma.$queryRaw.bind(prisma);
    let queryCount = 0;
    (prisma as unknown as { $queryRaw: typeof prisma.$queryRaw }).$queryRaw = ((
      ...args: Parameters<typeof prisma.$queryRaw>
    ) => {
      queryCount += 1;
      return rawSpy(...args);
    }) as typeof prisma.$queryRaw;

    try {
      const start = performance.now();
      const [summary, cost, bySource, byDevice, forDevice] = await Promise.all([
        getDailySummary("review-seed-heavy", "all", "Asia/Bangkok"),
        getDailyCost("review-seed-heavy", "all", "Asia/Bangkok"),
        getDailyBySource("review-seed-heavy", "all", "Asia/Bangkok"),
        getDailyByDevice("review-seed-heavy", "all", "Asia/Bangkok"),
        getDailyForDevice("review-seed-heavy", "seed-dev-heavy-mbp", "all", "Asia/Bangkok"),
      ]);
      const elapsedMs = performance.now() - start;

      expect(queryCount).toBe(5);
      expect(summary.length).toBe(180);
      expect(cost.length).toBe(180);
      expect(bySource.dates.length).toBe(180);
      expect(byDevice.dates.length).toBe(180);
      expect(forDevice.length).toBe(180);
      console.log(`Cold parallel execution of all 5 daily aggregators: ${elapsedMs.toFixed(1)}ms`);
    } finally {
      (prisma as unknown as { $queryRaw: typeof prisma.$queryRaw }).$queryRaw = rawSpy;
    }
  });
});
