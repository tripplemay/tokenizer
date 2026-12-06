import { NextRequest } from "next/server";
import { afterAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  authSession: { user: { id: "review-s4-admin", role: "admin", email: "admin@review.local" } } as unknown
}));

vi.mock("@/auth", () => ({
  auth: async () => state.authSession
}));

import { prisma } from "@/server/db";
import { getPricingQueue } from "@/server/pricing/queue";
import { POST as scanPost } from "../../../app/api/admin/pricing/scan/route";

type ExplainPlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Total Time"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: ExplainPlanNode[];
};

function collectNodeTypes(node: ExplainPlanNode, out: ExplainPlanNode[] = []): ExplainPlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) {
    collectNodeTypes(child, out);
  }
  return out;
}

function captureGroupByCalls(): { argsList: unknown[]; restore: () => void } {
  const argsList: unknown[] = [];
  const delegate = prisma.usageEvent as unknown as { groupBy: (args: unknown) => Promise<unknown> };
  const orig = delegate.groupBy;
  delegate.groupBy = (args: unknown) => {
    argsList.push(args);
    return orig.call(prisma.usageEvent, args);
  };
  return {
    argsList,
    restore: () => {
      delegate.groupBy = orig;
    }
  };
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S4-R1-01 adversarial falsification probe", () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("reproduces S4-R1-01: getPricingQueue executes uncached global UsageEvent groupBy with SUM() via Parallel Seq Scan on every call", async () => {
    const capture = captureGroupByCalls();

    try {
      const first = await getPricingQueue();
      const second = await getPricingQueue();

      expect(first.rows.length).toBeGreaterThan(0);
      expect(second.rows.length).toBe(first.rows.length);

      // Uncached: called twice -> two full global UsageEvent groupBy queries
      expect(capture.argsList).toHaveLength(2);
      expect(capture.argsList[0]).toEqual({
        by: ["model"],
        _sum: {
          totalTokens: true,
          inputTokens: true,
          cachedInputTokens: true,
          outputTokens: true
        }
      });

      const explainRows = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode; "Execution Time": number }> }>>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT SUM("public"."UsageEvent"."totalTokens"),
                SUM("public"."UsageEvent"."inputTokens"),
                SUM("public"."UsageEvent"."cachedInputTokens"),
                SUM("public"."UsageEvent"."outputTokens"),
                "public"."UsageEvent"."model"
         FROM "public"."UsageEvent"
         WHERE 1=1
         GROUP BY "public"."UsageEvent"."model"
         OFFSET 0`
      );
      const root = explainRows[0]["QUERY PLAN"][0];
      const nodes = collectNodeTypes(root.Plan);
      const scanNode = nodes.find((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "UsageEvent");
      expect(scanNode).toBeDefined();
      const blocks = (scanNode?.["Shared Hit Blocks"] ?? 0) + (scanNode?.["Shared Read Blocks"] ?? 0);
      expect(blocks).toBeGreaterThan(50000);
      expect(root["Execution Time"]).toBeGreaterThan(0);
    } finally {
      capture.restore();
    }
  });

  it("reproduces S4-R1-01: POST /api/admin/pricing/scan passes unused _sum: { totalTokens: true } forcing Seq Scan instead of Index Only Scan", async () => {
    const capture = captureGroupByCalls();

    try {
      const req = new NextRequest("http://localhost/api/admin/pricing/scan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: true })
      });
      const res = await scanPost(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.dryRun).toBe(true);
      expect(body.summary.distinctModels).toBeGreaterThan(0);

      // scan/route.ts passes _sum: { totalTokens: true } even though row._sum is never read
      expect(capture.argsList).toHaveLength(1);
      expect(capture.argsList[0]).toEqual({
        by: ["model"],
        _sum: { totalTokens: true }
      });

      const scanExplain = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT SUM("public"."UsageEvent"."totalTokens"), "public"."UsageEvent"."model"
         FROM "public"."UsageEvent"
         WHERE 1=1
         GROUP BY "public"."UsageEvent"."model"
         OFFSET 0`
      );
      const scanNodes = collectNodeTypes(scanExplain[0]["QUERY PLAN"][0].Plan);
      expect(scanNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "UsageEvent")).toBe(true);

      // Without _sum, PostgreSQL uses Index Only Scan on UsageEvent_model_idx
      const distinctExplain = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT "public"."UsageEvent"."model"
         FROM "public"."UsageEvent"
         WHERE 1=1
         GROUP BY "public"."UsageEvent"."model"
         OFFSET 0`
      );
      const distinctNodes = collectNodeTypes(distinctExplain[0]["QUERY PLAN"][0].Plan);
      expect(
        distinctNodes.some((n) => n["Node Type"] === "Index Only Scan" && n["Index Name"] === "UsageEvent_model_idx")
      ).toBe(true);
    } finally {
      capture.restore();
    }
  });
});
