/**
 * Adversarial falsification probe for S2-R1-03 (/events cursor pagination O(N) scan).
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s2-r1-03-events-cursor.probe.test.ts
 */
import React from "react";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  EVENTS_PAGE_SIZE,
  encodeEventsCursor,
  eventsCursorWhere,
} from "@/server/events-cursor";

(globalThis as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getUserTimezone: vi.fn(),
  getTranslations: vi.fn(),
}));

vi.mock("@/server/auth-session", () => ({
  requireSession: mocks.requireSession,
}));

vi.mock("@/server/timezone", () => ({
  getUserTimezone: mocks.getUserTimezone,
}));

vi.mock("next-intl/server", () => ({
  getTranslations: mocks.getTranslations,
}));

import EventsPage from "../../../app/events/page";
import { prisma } from "@/server/db";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;

type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Filter?: string;
  "Actual Rows"?: number;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
};

function flattenPlan(root: PlanNode): PlanNode[] {
  const out: PlanNode[] = [root];
  for (const child of root.Plans ?? []) {
    out.push(...flattenPlan(child));
  }
  return out;
}

describe.skipIf(!DB_URL)("Falsify S2-R1-03: /events cursor pagination", () => {
  const loggedPrisma = new PrismaClient({
    log: [{ emit: "event", level: "query" }],
  });

  afterAll(async () => {
    await loggedPrisma.$disconnect();
    await prisma.$disconnect();
  });

  it("reproduces S2-R1-03 end-to-end via EventsPage and exact Prisma SQL EXPLAIN on heavy and light tenants", async () => {
    // 1. Verify the real Server Component app/events/page.tsx executes the unindexed cursor query
    const cursor = {
      occurredAt: new Date("2026-06-15T00:00:00.000Z"),
      id: "cmzzzzzzzzzzzzzzzzzzzzzzz",
    };
    mocks.requireSession.mockResolvedValue({ user: { id: "review-seed-heavy", role: "admin" } });
    mocks.getUserTimezone.mockResolvedValue("Asia/Bangkok");
    const tCalls: Array<[string, unknown?]> = [];
    mocks.getTranslations.mockResolvedValue((key: string, values?: unknown) => {
      tCalls.push([key, values]);
      return key;
    });

    const element = await EventsPage({
      searchParams: Promise.resolve({ cursor: encodeEventsCursor(cursor) }),
    });
    expect(element).toBeTruthy();
    expect(tCalls).toContainEqual(["events.subtitle", { count: EVENTS_PAGE_SIZE }]);
    expect(tCalls).toContainEqual(["events.pagination.older", undefined]);

    // 2. Capture the exact SQL Prisma emits for that findMany shape
    let capturedSql = "";
    loggedPrisma.$on("query", (e) => {
      if (e.query.includes('"UsageEvent"') && e.query.includes("ORDER BY")) {
        capturedSql = e.query;
      }
    });

    await loggedPrisma.usageEvent.findMany({
      where: { userId: "review-seed-heavy", ...eventsCursorWhere(cursor) },
      take: EVENTS_PAGE_SIZE + 1,
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      include: { project: true, device: true },
    });

    expect(capturedSql).toContain('"public"."UsageEvent"."occurredAt" < $2 OR ("public"."UsageEvent"."occurredAt" = $3 AND "public"."UsageEvent"."id" < $4)');

    // 3. EXPLAIN (ANALYZE, BUFFERS) on the exact Prisma SQL for review-seed-heavy (deep cursor)
    const heavyExplain = await prisma.$queryRawUnsafe<
      Array<{ "QUERY PLAN": Array<{ Plan: PlanNode; "Execution Time": number }> }>
    >(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${capturedSql}`,
      "review-seed-heavy",
      cursor.occurredAt,
      cursor.occurredAt,
      cursor.id,
      EVENTS_PAGE_SIZE + 1,
      0
    );

    const heavyRoot = heavyExplain[0]["QUERY PLAN"][0];
    const heavyNodes = flattenPlan(heavyRoot.Plan);
    const heavyIdx = heavyNodes.find((n) => n["Node Type"] === "Index Scan");
    expect(heavyIdx).toBeDefined();
    expect(heavyIdx!["Index Name"]).toBe("UsageEvent_occurredAt_idx");
    expect(heavyIdx!["Index Cond"]).toBeUndefined();
    expect(heavyIdx!["Rows Removed by Filter"]).toBeGreaterThan(400_000);
    const heavyBuffers =
      (heavyRoot.Plan["Shared Hit Blocks"] ?? 0) + (heavyRoot.Plan["Shared Read Blocks"] ?? 0);
    expect(heavyBuffers).toBeGreaterThan(50_000);

    // 4. EXPLAIN (ANALYZE, BUFFERS) on review-seed-light-1 (7,033 rows, midpoint cursor):
    // Even when Postgres selects UsageEvent_userId_occurredAt_idx, Index Cond only binds userId,
    // so all newer rows for that user are still scanned and discarded by Filter.
    const lightCursorAt = new Date("2026-09-01T00:00:00.000Z");
    const lightExplain = await prisma.$queryRawUnsafe<
      Array<{ "QUERY PLAN": Array<{ Plan: PlanNode; "Execution Time": number }> }>
    >(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${capturedSql}`,
      "review-seed-light-1",
      lightCursorAt,
      lightCursorAt,
      cursor.id,
      EVENTS_PAGE_SIZE + 1,
      0
    );

    const lightRoot = lightExplain[0]["QUERY PLAN"][0];
    const lightNodes = flattenPlan(lightRoot.Plan);
    const lightIdx = lightNodes.find((n) => n["Node Type"] === "Index Scan");
    expect(lightIdx).toBeDefined();
    expect(lightIdx!["Index Name"]).toBe("UsageEvent_userId_occurredAt_idx");
    expect(lightIdx!["Index Cond"]).not.toContain("occurredAt");
    expect(lightIdx!["Rows Removed by Filter"]).toBeGreaterThan(4_000);
  });
});
