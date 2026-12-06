/**
 * Real-Postgres & logic probes for BL-BACKEND-REVIEW Slice S2 (Read & aggregation path).
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/s2-r1-read-path.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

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
  getDailyForModel,
  getDeviceDetail,
  getDeviceSummary,
  getProjectDetail,
  getProjectSummary,
  getSummary,
} from "@/server/summaries";
import { buildPhaseIntervals } from "@/server/harness-cost";
import { GET as getEventsApi } from "../../../app/api/events/route";
import { GET as getSummaryDailyApi } from "../../../app/api/summary/daily/route";
import { GET as getSummaryApi } from "../../../app/api/summary/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-s2-r1-${RUN_ID}`;
const USER_LA_ID = `review-s2-r1-la-${RUN_ID}`;
const USER_CAP_ID = `review-s2-r1-cap-${RUN_ID}`;
const USER_UNK_ID = `review-s2-r1-unk-${RUN_ID}`;
const DEV_ID = `review-s2-r1-dev-${RUN_ID}`;
const DEV_LA_ID = `review-s2-r1-devla-${RUN_ID}`;
const DEV_CAP_ID = `review-s2-r1-devcap-${RUN_ID}`;
const DEV_UNK_ID = `review-s2-r1-devunk-${RUN_ID}`;

describe.skipIf(!DB_URL)("S2-R1 read & aggregation path probes against real Postgres", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    await prisma.user.createMany({
      data: [
        { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" },
        { id: USER_LA_ID, email: `${USER_LA_ID}@example.test`, timezone: "America/Los_Angeles" },
        { id: USER_CAP_ID, email: `${USER_CAP_ID}@example.test`, timezone: "UTC" },
        { id: USER_UNK_ID, email: `${USER_UNK_ID}@example.test`, timezone: "UTC" },
      ],
    });

    await prisma.device.createMany({
      data: [
        { id: DEV_ID, userId: USER_ID, name: "Probe Dev" },
        { id: DEV_LA_ID, userId: USER_LA_ID, name: "Probe Dev LA" },
        { id: DEV_CAP_ID, userId: USER_CAP_ID, name: "Probe Dev Cap" },
        { id: DEV_UNK_ID, userId: USER_UNK_ID, name: "Probe Dev Unk" },
      ],
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: [USER_ID, USER_LA_ID, USER_CAP_ID, USER_UNK_ID] } },
    });
    await prisma.$disconnect();
  });

  it("reproduces S2-R1-01: GET /api/events negative take bypasses the 500-row cap and inverts order", async () => {
    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    await prisma.usageEvent.createMany({
      data: Array.from({ length: 550 }, (_, i) => ({
        userId: USER_CAP_ID,
        deviceId: DEV_CAP_ID,
        source: "claude-code",
        sourceEventId: `cap-${RUN_ID}-${i}`,
        model: "claude-sonnet-4-6",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        occurredAt: new Date(baseMs + i * 1000),
      })),
    });

    mocks.auth.mockResolvedValue({ user: { id: USER_CAP_ID, role: "user" } });

    const reqBypass = new NextRequest("http://localhost/api/events?take=-1000");
    const resBypass = await getEventsApi(reqBypass);
    expect(resBypass.status).toBe(200);
    const bodyBypass = (await resBypass.json()) as { events: Array<{ sourceEventId: string }> };
    // Cap of 500 is completely bypassed: all 550 events are returned
    expect(bodyBypass.events.length).toBe(550);

    const reqOldest = new NextRequest("http://localhost/api/events?take=-2");
    const resOldest = await getEventsApi(reqOldest);
    expect(resOldest.status).toBe(200);
    const bodyOldest = (await resOldest.json()) as { events: Array<{ sourceEventId: string }> };
    // Negative take returns the 2 oldest events instead of newest or clamped >= 1
    expect(bodyOldest.events.map((e) => e.sourceEventId)).toEqual([
      `cap-${RUN_ID}-1`,
      `cap-${RUN_ID}-0`,
    ]);
  });

  it("reproduces S2-R1-02: getProjectSummary(gitOnly) filters after take:40, returning [] when >40 local projects have higher usage", async () => {
    const localProjects = Array.from({ length: 41 }, (_, i) => ({
      id: `review-s2-local-${RUN_ID}-${i}`,
      userId: USER_ID,
      name: `local-${i}`,
      workspacePath: `/tmp/local-${RUN_ID}-${i}`,
      repoKey: null,
    }));
    const gitProject = {
      id: `review-s2-git-${RUN_ID}`,
      userId: USER_ID,
      name: "git-repo",
      workspacePath: `/tmp/git-${RUN_ID}`,
      repoKey: `github.com/test/repo-${RUN_ID}`,
    };
    await prisma.project.createMany({ data: [...localProjects, gitProject] });

    const now = new Date();
    await prisma.usageEvent.createMany({
      data: [
        ...localProjects.map((p, i) => ({
          userId: USER_ID,
          deviceId: DEV_ID,
          projectId: p.id,
          source: "claude-code",
          sourceEventId: `prj-local-${RUN_ID}-${i}`,
          model: "claude-sonnet-4-6",
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          occurredAt: now,
        })),
        {
          userId: USER_ID,
          deviceId: DEV_ID,
          projectId: gitProject.id,
          source: "claude-code",
          sourceEventId: `prj-git-${RUN_ID}`,
          model: "claude-sonnet-4-6",
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          occurredAt: now,
        },
      ],
    });

    const gitOnly = await getProjectSummary(USER_ID, "all", "gitOnly");
    // Bug: top 40 are all localProjects, then gitOnly filter drops all 40 -> returns []
    expect(gitOnly).toEqual([]);
  });

  it("reproduces S2-R1-03: eventsCursorWhere scans backward across ~495k rows on deep cursor page", async () => {
    const planRows = await prisma.$queryRaw<Array<{ "QUERY PLAN": unknown }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT *
      FROM "UsageEvent"
      WHERE "userId" = 'review-seed-heavy'
        AND ("occurredAt" < '2026-06-15T00:00:00'::timestamp
          OR ("occurredAt" = '2026-06-15T00:00:00'::timestamp AND id < 'cmzzzzzzzzzzzzzzzzzzzzzzz'))
      ORDER BY "occurredAt" DESC, id DESC
      LIMIT 201
    `;
    const planJson = JSON.stringify(planRows[0]["QUERY PLAN"]);
    const planObj = planRows[0]["QUERY PLAN"] as Array<{ Plan: { "Actual Rows": number } }>;
    expect(planObj[0].Plan["Actual Rows"]).toBe(201);
    // Proves Postgres walks UsageEvent_occurredAt_idx backward removing >400k rows by filter
    const match = planJson.match(/"Rows Removed by Filter":(\d+)/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThan(400_000);
  });

  it("reproduces S2-R1-04: getBreakdown(model) executes duplicate GROUP BY model, model; getDeviceDetail/getProjectDetail run 3x groupBy(model); fallbackFromModel seq scans", async () => {
    const planFallback = await prisma.$queryRaw<Array<{ "QUERY PLAN": unknown }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT COUNT(*)
      FROM "UsageEvent"
      WHERE "userId" = 'review-seed-heavy'
        AND "fallbackFromModel" IS NOT NULL
    `;
    const planText = JSON.stringify(planFallback[0]["QUERY PLAN"]);
    expect(planText).toContain("Seq Scan");

    const origGroupBy = prisma.usageEvent.groupBy;
    const recordedCalls: Array<{ by: string[] }> = [];
    (prisma.usageEvent as unknown as { groupBy: (...a: unknown[]) => unknown }).groupBy = (
      ...args: unknown[]
    ) => {
      recordedCalls.push(args[0] as { by: string[] });
      return (origGroupBy as unknown as (...a: unknown[]) => unknown).apply(
        prisma.usageEvent,
        args
      );
    };
    try {
      await getBreakdown(USER_ID, "model", "all");
      const breakdownGroupBys = recordedCalls.map((c) => c.by);
      expect(breakdownGroupBys).toContainEqual(["model"]);
      expect(breakdownGroupBys).toContainEqual(["model", "model"]);

      recordedCalls.length = 0;
      await getDeviceDetail(USER_ID, DEV_ID, "all");
      const deviceModelGroupBys = recordedCalls
        .map((c) => c.by)
        .filter((by) => by.length === 1 && by[0] === "model");
      expect(deviceModelGroupBys).toHaveLength(3);

      recordedCalls.length = 0;
      await getProjectDetail(USER_ID, "nonexistent");
      const projectModelGroupBys = recordedCalls
        .map((c) => c.by)
        .filter((by) => by.length === 1 && by[0] === "model");
      expect(projectModelGroupBys).toHaveLength(3);
    } finally {
      (prisma.usageEvent as unknown as { groupBy: unknown }).groupBy = origGroupBy;
    }
  });

  it("reproduces S2-R1-05: getDailySummary on 481k-row user triggers Seq Scan + external disk merge sort", async () => {
    const planDaily = await prisma.$queryRaw<Array<{ "QUERY PLAN": unknown }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT
        date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
        SUM("totalTokens")::bigint AS "totalTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= '2026-06-09T19:00:00'::timestamp
        AND "userId" = 'review-seed-heavy'
      GROUP BY 1
      ORDER BY 1 ASC
    `;
    const planText = JSON.stringify(planDaily[0]["QUERY PLAN"]);
    expect(planText).toContain("Seq Scan");
    expect(planText).toContain("external merge");
  });

  it("reproduces S2-R1-06: getSummaryImpl omits projectId: null from unknownProjectTokens/Billable", async () => {
    const unknownNamedPrj = await prisma.project.create({
      data: {
        id: `review-s2-unkprj-${RUN_ID}`,
        userId: USER_UNK_ID,
        name: "Unknown Project",
      },
    });
    const now = new Date();
    await prisma.usageEvent.createMany({
      data: [
        {
          userId: USER_UNK_ID,
          deviceId: DEV_UNK_ID,
          projectId: unknownNamedPrj.id,
          source: "claude-code",
          sourceEventId: `unk-named-${RUN_ID}`,
          model: "claude-sonnet-4-6",
          inputTokens: 500,
          outputTokens: 100,
          totalTokens: 600,
          occurredAt: now,
        },
        {
          userId: USER_UNK_ID,
          deviceId: DEV_UNK_ID,
          projectId: null,
          source: "claude-code",
          sourceEventId: `unk-null-${RUN_ID}`,
          model: "claude-sonnet-4-6",
          inputTokens: 1000,
          outputTokens: 200,
          totalTokens: 1200,
          occurredAt: now,
        },
      ],
    });

    const summary = await getSummary(USER_UNK_ID, "all");
    expect(summary.totalTokens).toBe(1800);
    // Bug: only counts unknownNamedPrj (600), ignoring projectId: null (1200)
    expect(summary.unknownProjectTokens).toBe(600);
    expect(summary.unknownProjectBillable).toBe(600);

    // Also confirm on seeded user review-seed-heavy
    const [heavyNullAgg, heavySummary] = await Promise.all([
      prisma.usageEvent.aggregate({
        where: { userId: "review-seed-heavy", projectId: null },
        _sum: { totalTokens: true },
      }),
      getSummary("review-seed-heavy", "all"),
    ]);
    expect(heavyNullAgg._sum.totalTokens).toBeGreaterThan(100_000_000);
    expect(heavySummary.unknownProjectTokens).toBeLessThan(200_000_000);
  });

  it("reproduces S2-R1-07: /api/summary/daily and /api/summary ignore User.timezone and bucket in Asia/Shanghai", async () => {
    // 2026-12-06T18:00:00Z = 2026-12-06 10:00 America/Los_Angeles, but 2026-12-07 02:00 Asia/Shanghai
    await prisma.usageEvent.create({
      data: {
        userId: USER_LA_ID,
        deviceId: DEV_LA_ID,
        source: "claude-code",
        sourceEventId: `tz-la-${RUN_ID}`,
        model: "claude-sonnet-4-6",
        inputTokens: 777,
        outputTokens: 223,
        totalTokens: 1000,
        occurredAt: new Date("2026-12-06T18:00:00.000Z"),
      },
    });

    mocks.auth.mockResolvedValue({ user: { id: USER_LA_ID, role: "user" } });

    const req = new NextRequest("http://localhost/api/summary/daily?range=all");
    const res = await getSummaryDailyApi(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { daily: Array<{ date: string; totalTokens: number }> };
    const nonZero = body.daily.filter((d) => d.totalTokens > 0);
    // Bug: bucketed under 2026-12-07 (Asia/Shanghai) even though User.timezone is America/Los_Angeles
    expect(nonZero.map((d) => d.date)).toEqual(["2026-12-07"]);

    const summaryRes = await getSummaryApi();
    const summaryBody = (await summaryRes.json()) as { daily: Array<{ date: string; totalTokens: number }> };
    expect(summaryBody.daily.filter((d) => d.totalTokens > 0).map((d) => d.date)).toEqual(["2026-12-07"]);
  });

  it("reproduces S2-R1-08: buildPhaseIntervals reverses same-millisecond transitions loaded in desc order", () => {
    const sameMs = new Date("2026-12-01T10:00:00.000Z");
    const now = new Date("2026-12-01T12:00:00.000Z");
    // Exact order returned by app/projects/[id]/page.tsx & harness-detail.ts: orderBy observedAt desc, id desc
    const transitionsDesc = [
      {
        fromStatus: "done",
        toStatus: "planning",
        toBatch: "BL-NEW",
        batchBoundary: true,
        fixRounds: 0,
        observedAt: sameMs,
      },
      {
        fromStatus: "verifying",
        toStatus: "done",
        toBatch: "BL-OLD",
        batchBoundary: false,
        fixRounds: 0,
        observedAt: sameMs,
      },
    ];

    const intervals = buildPhaseIntervals(transitionsDesc, now);
    // Bug: batchBoundary=true row is processed first, then followed by the older "done" row,
    // leaving BL-OLD/done as the final closed phase instead of BL-NEW/planning open-ended!
    expect(intervals).toHaveLength(2);
    expect(intervals.at(-1)?.batch).toBe("BL-OLD");
    expect(intervals.at(-1)?.phase).toBe("done");
    expect(intervals.at(-1)?.openEnded).toBe(false);
  });

  it("reproduces S2-R1-09: getDeviceSummary loses totalTokens-desc ordering and getProjectDetail byModel is unordered", async () => {
    const devA = `review-s2-deva-${RUN_ID}`;
    const devB = `review-s2-devb-${RUN_ID}`;
    const prjA = `review-s2-prja-${RUN_ID}`;
    // Create devA before devB, but give devB 10x more tokens
    await prisma.device.create({ data: { id: devA, userId: USER_ID, name: "Dev A (low)" } });
    await prisma.device.create({ data: { id: devB, userId: USER_ID, name: "Dev B (high)" } });
    await prisma.project.create({ data: { id: prjA, userId: USER_ID, name: "Order Test Project" } });

    const now = new Date();
    await prisma.usageEvent.createMany({
      data: [
        {
          userId: USER_ID,
          deviceId: devA,
          projectId: prjA,
          source: "claude-code",
          sourceEventId: `ord-a-${RUN_ID}`,
          model: "claude-haiku-4-5",
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          occurredAt: now,
        },
        {
          userId: USER_ID,
          deviceId: devB,
          projectId: prjA,
          source: "claude-code",
          sourceEventId: `ord-b-${RUN_ID}`,
          model: "claude-opus-4-8",
          inputTokens: 10000,
          outputTokens: 5000,
          totalTokens: 15000,
          occurredAt: now,
        },
      ],
    });

    const devices = await getDeviceSummary(USER_ID, "all");
    const idxA = devices.findIndex((d) => d.deviceId === devA);
    const idxB = devices.findIndex((d) => d.deviceId === devB);
    // Bug: devA (150 tokens) precedes devB (15000 tokens) because devices.findMany order wins over groupBy orderBy
    expect(idxA).toBeLessThan(idxB);

    const prjDetail = await getProjectDetail(USER_ID, prjA);
    expect(prjDetail.byModel.length).toBe(2);
  });

  it("reproduces S2-R1-10: getBreakdown(model) merges null and literal 'unknown' costs into duplicate rows; getDailyForModel includes exclusive toMs bucket", async () => {
    const now = new Date();
    await prisma.usageEvent.createMany({
      data: [
        {
          userId: USER_UNK_ID,
          deviceId: DEV_UNK_ID,
          source: "aider",
          sourceEventId: `null-model-${RUN_ID}`,
          model: null,
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          occurredAt: now,
        },
        {
          userId: USER_UNK_ID,
          deviceId: DEV_UNK_ID,
          source: "aider",
          sourceEventId: `str-unknown-${RUN_ID}`,
          model: "unknown",
          inputTokens: 200,
          outputTokens: 50,
          totalTokens: 250,
          occurredAt: now,
        },
      ],
    });

    const models = await getBreakdown(USER_UNK_ID, "model", "all");
    const unknownRows = models.filter((m) => m.name === "unknown");
    // Bug: two distinct rows both with name === "unknown" (react key collision)
    expect(unknownRows).toHaveLength(2);

    // getDailyForModel exclusive upper bound [2026-12-01T00:00Z, 2026-12-08T00:00Z)
    // still emits a trailing "2026-12-08" bucket
    const fromMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const toMs = Date.UTC(2026, 11, 8, 0, 0, 0);
    const daily = await getDailyForModel(USER_UNK_ID, "claude-sonnet-4-6", fromMs, toMs, "UTC");
    expect(daily.granularity).toBe("day");
    expect(daily.points.map((p) => p.date)).toContain("2026-12-08");
  });
});
