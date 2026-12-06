import { afterAll, describe, expect, it, vi } from "vitest";
import { performance } from "node:perf_hooks";
import { PrismaClient } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
}));

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  revalidateTag: vi.fn(),
}));

vi.mock("@/auth", () => ({
  auth: mocks.auth,
}));

import { prisma } from "@/server/db";
import {
  getBreakdown,
  getDailyBySource,
  getDailyCost,
  getDailySummary,
  getDeviceDetail,
  getDeviceSummary,
  getProjectDetail,
  getProjectSummary,
  getSummary,
} from "@/server/summaries";
import { GET as getSummaryApi } from "../../../app/api/summary/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;

describe.skipIf(!DB_URL)("Falsify S2-R1-04: redundant scans, SQL, plans, and timings", () => {
  const queryClient = new PrismaClient({
    log: [{ emit: "event", level: "query" }],
  });
  const capturedSql: Array<{ query: string; duration: number }> = [];
  (queryClient as unknown as { $on: (e: string, cb: (ev: { query: string; duration: number }) => void) => void }).$on(
    "query",
    (ev) => {
      capturedSql.push({ query: ev.query, duration: ev.duration });
    }
  );

  afterAll(async () => {
    await queryClient.$disconnect();
    await prisma.$disconnect();
  });

  it("checks exact Prisma SQL, query counts, and timings across heavy and light users", async () => {
    capturedSql.length = 0;
    await queryClient.usageEvent.groupBy({
      by: ["model", "model"] as unknown as ["model"],
      where: { userId: "review-seed-light-1" },
      _sum: { inputTokens: true, cachedInputTokens: true, cacheWriteTokens: true, outputTokens: true },
    });
    expect(capturedSql).toHaveLength(1);
    const duplicateGroupBySql = capturedSql[0].query;
    expect(duplicateGroupBySql).toContain('GROUP BY "public"."UsageEvent"."model", "public"."UsageEvent"."model"');

    const usageMethods = ["aggregate", "count", "findFirst", "findMany", "groupBy"] as const;
    const calls: Array<{ method: string; args: unknown }> = [];
    const originals = new Map<string, unknown>();
    for (const m of usageMethods) {
      const orig = (prisma.usageEvent as unknown as Record<string, (...a: unknown[]) => unknown>)[m];
      originals.set(m, orig);
      (prisma.usageEvent as unknown as Record<string, (...a: unknown[]) => unknown>)[m] = (...args: unknown[]) => {
        calls.push({ method: m, args: args[0] });
        return orig.apply(prisma.usageEvent, args);
      };
    }

    const origQueryRaw = prisma.$queryRaw;
    let rawCalls = 0;
    (prisma as unknown as { $queryRaw: (...a: unknown[]) => unknown }).$queryRaw = (...args: unknown[]) => {
      rawCalls++;
      return (origQueryRaw as unknown as (...a: unknown[]) => unknown).apply(prisma, args);
    };

    const report: Record<string, unknown> = { duplicateGroupBySql };

    try {
      for (const range of ["all", "30d", "7d"] as const) {
        calls.length = 0;
        rawCalls = 0;
        const t0 = performance.now();
        await getSummary("review-seed-heavy", range);
        const summaryMs = Math.round((performance.now() - t0) * 10) / 10;
        const summaryCalls = calls.length;

        calls.length = 0;
        rawCalls = 0;
        const t1 = performance.now();
        const tz = "Asia/Bangkok";
        await Promise.all([
          getSummary("review-seed-heavy", range),
          getDailySummary("review-seed-heavy", range, tz),
          getDailyCost("review-seed-heavy", range, tz),
          getDailyBySource("review-seed-heavy", range, tz),
          getProjectSummary("review-seed-heavy", range, "all"),
          getDeviceSummary("review-seed-heavy", range),
          getBreakdown("review-seed-heavy", "source", range),
          getBreakdown("review-seed-heavy", "model", range),
        ]);
        const homeMs = Math.round((performance.now() - t1) * 10) / 10;
        report[`heavy_${range}`] = {
          summaryCalls,
          summaryMs,
          homeUsageCalls: calls.length,
          homeRawCalls: rawCalls,
          homeTotalQueries: calls.length + rawCalls,
          homeMs,
        };
      }

      calls.length = 0;
      rawCalls = 0;
      const tL = performance.now();
      await Promise.all([
        getSummary("review-seed-light-1", "all"),
        getDailySummary("review-seed-light-1", "all", "America/Los_Angeles"),
        getDailyCost("review-seed-light-1", "all", "America/Los_Angeles"),
        getDailyBySource("review-seed-light-1", "all", "America/Los_Angeles"),
        getProjectSummary("review-seed-light-1", "all", "all"),
        getDeviceSummary("review-seed-light-1", "all"),
        getBreakdown("review-seed-light-1", "source", "all"),
        getBreakdown("review-seed-light-1", "model", "all"),
      ]);
      const lightMs = Math.round((performance.now() - tL) * 10) / 10;
      report.light1_all = {
        homeUsageCalls: calls.length,
        homeRawCalls: rawCalls,
        homeTotalQueries: calls.length + rawCalls,
        homeMs: lightMs,
      };

      calls.length = 0;
      rawCalls = 0;
      mocks.auth.mockResolvedValue({ user: { id: "review-seed-heavy", role: "user" } });
      const tA = performance.now();
      const res = await getSummaryApi();
      const apiMs = Math.round((performance.now() - tA) * 10) / 10;
      expect(res.status).toBe(200);
      report.apiSummary_heavy = {
        usageCalls: calls.length,
        rawCalls,
        totalQueries: calls.length + rawCalls,
        apiMs,
      };

      calls.length = 0;
      const tD = performance.now();
      await getDeviceDetail("review-seed-heavy", "seed-dev-heavy-mbp", "all");
      const devMs = Math.round((performance.now() - tD) * 10) / 10;
      report.deviceDetail_heavy = { usageCalls: calls.length, devMs };

      calls.length = 0;
      const tP = performance.now();
      await getProjectDetail("review-seed-heavy", "seed-prj-0000");
      const prjMs = Math.round((performance.now() - tP) * 10) / 10;
      report.projectDetail_heavy = { usageCalls: calls.length, prjMs };

      console.log("FALSIFY_REPORT=" + JSON.stringify(report));
    } finally {
      for (const [m, orig] of originals.entries()) {
        (prisma.usageEvent as unknown as Record<string, unknown>)[m] = orig;
      }
      (prisma as unknown as { $queryRaw: unknown }).$queryRaw = origQueryRaw;
    }
  });
});
