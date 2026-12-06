import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EVENTS_PAGE_SIZE, eventsCursorWhere } from "@/server/events-cursor";

type ExplainPlanNode = {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: ExplainPlanNode[];
};

function collectNodes(node: ExplainPlanNode, out: ExplainPlanNode[] = []): ExplainPlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)(
  "Adversarial falsification of S5-R1-01: /events cursor pagination",
  () => {
    let prisma: PrismaClient;

    beforeAll(() => {
      prisma = new PrismaClient({
        datasources: { db: { url: process.env.BACKEND_REVIEW_DB_URL } }
      });
    });

    afterAll(async () => {
      await prisma.$disconnect();
    });

    it("confirms S5-R1-01 on exact app/events/page.tsx Prisma query shape (heavy & light users) and verifies upper-bound fix", async () => {
      const cursor = {
        occurredAt: new Date("2026-07-01T00:00:00.000Z"),
        id: "cm00000000000000000000000"
      };

      // Exercise the exact Prisma call used in app/events/page.tsx:39-45
      const heavyPage = await prisma.usageEvent.findMany({
        where: { userId: "review-seed-heavy", ...eventsCursorWhere(cursor) },
        take: EVENTS_PAGE_SIZE + 1,
        orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        include: { project: true, device: true }
      });
      expect(heavyPage).toHaveLength(EVENTS_PAGE_SIZE + 1);

      // 1. Heavy user (deep cursor): full backward index scan on UsageEvent_occurredAt_idx
      const heavyExplain = await prisma.$queryRawUnsafe<
        Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode; "Execution Time": number }> }>
      >(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT "id", "userId", "deviceId", "source", "sourceEventId", "projectId", "occurredAt"
         FROM "public"."UsageEvent"
         WHERE ("public"."UsageEvent"."userId" = $1
           AND ("public"."UsageEvent"."occurredAt" < $2::timestamp
             OR ("public"."UsageEvent"."occurredAt" = $3::timestamp AND "public"."UsageEvent"."id" < $4)))
         ORDER BY "public"."UsageEvent"."occurredAt" DESC, "public"."UsageEvent"."id" DESC
         LIMIT $5 OFFSET 0`,
        "review-seed-heavy",
        cursor.occurredAt,
        cursor.occurredAt,
        cursor.id,
        EVENTS_PAGE_SIZE + 1
      );

      const heavyPlan = heavyExplain[0]["QUERY PLAN"][0];
      const heavyNodes = collectNodes(heavyPlan.Plan);
      const heavyScan = heavyNodes.find(
        (n) => n["Node Type"] === "Index Scan" && n["Relation Name"] === "UsageEvent"
      );
      expect(heavyScan).toBeDefined();
      expect(heavyScan!["Index Name"]).toBe("UsageEvent_occurredAt_idx");
      expect(heavyScan!["Rows Removed by Filter"]!).toBeGreaterThan(400_000);
      const heavyBuffers =
        (heavyPlan.Plan["Shared Hit Blocks"] ?? 0) + (heavyPlan.Plan["Shared Read Blocks"] ?? 0);
      expect(heavyBuffers).toBeGreaterThan(50_000);

      // 2. Light user (7k rows, mid-history cursor): even UsageEvent_userId_occurredAt_idx cannot seek to cursor
      const lightCursorAt = new Date("2026-09-01T00:00:00.000Z");
      const lightExplain = await prisma.$queryRawUnsafe<
        Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode; "Execution Time": number }> }>
      >(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT "id", "userId", "deviceId", "source", "sourceEventId", "projectId", "occurredAt"
         FROM "public"."UsageEvent"
         WHERE ("public"."UsageEvent"."userId" = $1
           AND ("public"."UsageEvent"."occurredAt" < $2::timestamp
             OR ("public"."UsageEvent"."occurredAt" = $3::timestamp AND "public"."UsageEvent"."id" < $4)))
         ORDER BY "public"."UsageEvent"."occurredAt" DESC, "public"."UsageEvent"."id" DESC
         LIMIT $5 OFFSET 0`,
        "review-seed-light-1",
        lightCursorAt,
        lightCursorAt,
        "cmr1awqg20szdyo18kepctltl",
        EVENTS_PAGE_SIZE + 1
      );

      const lightPlan = lightExplain[0]["QUERY PLAN"][0];
      const lightNodes = collectNodes(lightPlan.Plan);
      const lightScan = lightNodes.find(
        (n) => n["Node Type"] === "Index Scan" && n["Relation Name"] === "UsageEvent"
      );
      expect(lightScan).toBeDefined();
      expect(lightScan!["Index Name"]).toBe("UsageEvent_userId_occurredAt_idx");
      expect(lightScan!["Rows Removed by Filter"]!).toBeGreaterThan(4_000);

      // 3. Verify adding occurredAt <= cursor.occurredAt enables an index seek
      const fixedExplain = await prisma.$queryRawUnsafe<
        Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode; "Execution Time": number }> }>
      >(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT "id", "userId", "deviceId", "source", "sourceEventId", "projectId", "occurredAt"
         FROM "public"."UsageEvent"
         WHERE ("public"."UsageEvent"."userId" = $1
           AND "public"."UsageEvent"."occurredAt" <= $2::timestamp
           AND ("public"."UsageEvent"."occurredAt" < $2::timestamp
             OR ("public"."UsageEvent"."occurredAt" = $3::timestamp AND "public"."UsageEvent"."id" < $4)))
         ORDER BY "public"."UsageEvent"."occurredAt" DESC, "public"."UsageEvent"."id" DESC
         LIMIT $5 OFFSET 0`,
        "review-seed-heavy",
        cursor.occurredAt,
        cursor.occurredAt,
        cursor.id,
        EVENTS_PAGE_SIZE + 1
      );

      const fixedPlan = fixedExplain[0]["QUERY PLAN"][0];
      const fixedNodes = collectNodes(fixedPlan.Plan);
      const fixedScan = fixedNodes.find(
        (n) => n["Node Type"] === "Index Scan" && n["Relation Name"] === "UsageEvent"
      );
      expect(fixedScan).toBeDefined();
      expect(fixedScan!["Index Cond"]).toContain("occurredAt");
      expect(fixedScan!["Rows Removed by Filter"] ?? 0).toBeLessThan(200);
      const fixedBuffers =
        (fixedPlan.Plan["Shared Hit Blocks"] ?? 0) + (fixedPlan.Plan["Shared Read Blocks"] ?? 0);
      expect(fixedBuffers).toBeLessThan(500);
    });
  }
);
