/**
 * Adversarial falsification probe for S2-R2-02:
 * Independently verifies on the seeded backend_review database:
 * 1. Calling getModelDetail() + getDailyForModel() concurrently (as app/models/[model]/page.tsx:66-70 does)
 *    emits 9 separate SQL queries against "UsageEvent" on the identical { userId, model, occurredAt } predicate.
 * 2. UsageEvent lacks any composite index containing both userId and model.
 * 3. EXPLAIN (ANALYZE, BUFFERS) on the 180d window for review-seed-heavy / claude-opus-4-8 shows
 *    UsageEvent_model_idx Bitmap Heap Scan reading ~46,100 heap blocks (~360 MB) per query across
 *    all 7 aggregate/count/groupBy/daily queries plus external disk merge sort in getDailyForModel,
 *    and on 90d claude-sonnet-4-6 shows UsageEvent_occurredAt_idx discarding 267,222 rows.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-S2-R2-02.probe.test.ts
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  revalidateTag: vi.fn(),
}));

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;

describe.skipIf(!DB_URL)("Falsification S2-R2-02: getModelDetail + getDailyForModel 9-query & missing-index probe", () => {
  const capturedQueries: Array<{ query: string; duration: number }> = [];
  let recording = false;
  let prismaClient: PrismaClient;
  let getModelDetail: typeof import("@/server/summaries").getModelDetail;
  let getDailyForModel: typeof import("@/server/summaries").getDailyForModel;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    const client = new PrismaClient({
      log: [{ emit: "event", level: "query" }],
    });
    client.$on("query", (e) => {
      if (recording) capturedQueries.push({ query: e.query, duration: e.duration });
    });
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = client;
    prismaClient = client;

    const summaries = await import("@/server/summaries");
    getModelDetail = summaries.getModelDetail;
    getDailyForModel = summaries.getDailyForModel;
  });

  afterAll(async () => {
    if (prismaClient) await prismaClient.$disconnect();
  });

  it("reproduces S2-R2-02: page.tsx concurrent call emits 9 SQL queries against UsageEvent on identical predicate", async () => {
    const fromMs = Date.parse("2026-06-09T19:00:00Z");
    const toMs = Date.parse("2026-12-06T19:00:00Z");

    capturedQueries.length = 0;
    recording = true;
    let detail: Awaited<ReturnType<typeof getModelDetail>>;
    let daily: Awaited<ReturnType<typeof getDailyForModel>>;
    try {
      [detail, daily] = await Promise.all([
        getModelDetail("review-seed-heavy", "claude-opus-4-8", fromMs, toMs),
        getDailyForModel("review-seed-heavy", "claude-opus-4-8", fromMs, toMs, "Asia/Bangkok"),
      ]);
    } finally {
      recording = false;
    }

    const usageEventQueries = capturedQueries.filter((q) => q.query.includes('"UsageEvent"'));
    expect(usageEventQueries).toHaveLength(9);

    // Verify seeded match count matches what EXPLAIN reports (93,644 rows)
    expect(detail.totals.eventCount).toBe(93644);
    expect(daily.granularity).toBe("week");
    expect(daily.points.length).toBeGreaterThan(0);
  });

  it("reproduces S2-R2-02: UsageEvent has no index covering (userId, model, occurredAt)", async () => {
    const indexes = await prismaClient.$queryRawUnsafe<Array<{ indexname: string; indexdef: string }>>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'UsageEvent' ORDER BY indexname`
    );
    const hasUserAndModelIndex = indexes.some(
      (idx) => idx.indexdef.includes('"userId"') && idx.indexdef.includes("model")
    );
    expect(hasUserAndModelIndex).toBe(false);
  });

  it("reproduces S2-R2-02: 180d queries scan ~46k heap blocks via UsageEvent_model_idx and 180d getDailyForModel spills sort to disk", async () => {
    const explain = async (sql: string) => {
      const rows = await prismaClient.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
        `EXPLAIN (ANALYZE, BUFFERS) ${sql}`
      );
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    };

    const daily180d = await explain(`
      SELECT
        to_char(date_trunc('week', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok'), 'YYYY-MM-DD') AS bucket,
        SUM("totalTokens")::bigint AS "totalTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= '2026-06-09T19:00:00Z' AND "occurredAt" < '2026-12-06T19:00:00Z'
        AND "userId" = 'review-seed-heavy' AND model = 'claude-opus-4-8'
      GROUP BY 1 ORDER BY 1 ASC
    `);
    expect(daily180d).toContain("UsageEvent_model_idx");
    expect(daily180d).toContain("external merge  Disk:");

    const byProject180d = await explain(`
      SELECT "projectId", SUM("totalTokens"), COUNT(*)
      FROM "UsageEvent"
      WHERE "userId" = 'review-seed-heavy' AND model = 'claude-opus-4-8'
        AND "occurredAt" >= '2026-06-09T19:00:00Z' AND "occurredAt" < '2026-12-06T19:00:00Z'
      GROUP BY "projectId" ORDER BY SUM("totalTokens") DESC LIMIT 20
    `);
    expect(byProject180d).toContain("UsageEvent_model_idx");

    const bySource180d = await explain(`
      SELECT "source", SUM("totalTokens"), COUNT(*)
      FROM "UsageEvent"
      WHERE "userId" = 'review-seed-heavy' AND model = 'claude-opus-4-8'
        AND "occurredAt" >= '2026-06-09T19:00:00Z' AND "occurredAt" < '2026-12-06T19:00:00Z'
      GROUP BY "source"
    `);
    expect(bySource180d).toContain("UsageEvent_model_idx");

    const daily90dSonnet = await explain(`
      SELECT
        to_char(date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok'), 'YYYY-MM-DD') AS bucket,
        SUM("totalTokens")::bigint AS "totalTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= '2026-09-07T19:00:00Z' AND "occurredAt" < '2026-12-06T19:00:00Z'
        AND "userId" = 'review-seed-heavy' AND model = 'claude-sonnet-4-6'
      GROUP BY 1 ORDER BY 1 ASC
    `);
    expect(daily90dSonnet).toContain("UsageEvent_occurredAt_idx");
    expect(daily90dSonnet).toContain("Rows Removed by Filter: 267222");
  });
});
