import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  authSession: null as { user: { id: string; email?: string; name?: string } } | null,
  revalidateTag: vi.fn(),
  queryCounts: {
    usageRaw: 0,
    usageGroupBy: 0,
    usageFindMany: 0,
    usageFindFirst: 0,
    usageAggregate: 0,
    usageCount: 0,
    modelPriceFindMany: 0
  }
}));

vi.mock("@/auth", () => ({
  auth: async () => state.authSession
}));

vi.mock("next/cache", () => ({
  revalidateTag: state.revalidateTag,
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn
}));

vi.mock("@/server/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const realPrisma = new PrismaClient({ log: ["error"] });

  const wrapDelegate = (
    target: Record<string, unknown>,
    methodMap: Record<string, keyof typeof state.queryCounts>
  ) =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value = Reflect.get(obj, prop, receiver);
        const counterKey = typeof prop === "string" ? methodMap[prop] : undefined;
        if (counterKey && typeof value === "function") {
          return (...args: unknown[]) => {
            state.queryCounts[counterKey] += 1;
            return (value as (...a: unknown[]) => unknown).apply(obj, args);
          };
        }
        return typeof value === "function" ? value.bind(obj) : value;
      }
    });

  const wrappedPrisma = new Proxy(realPrisma, {
    get(obj, prop, receiver) {
      if (prop === "$queryRaw") {
        return (...args: unknown[]) => {
          state.queryCounts.usageRaw += 1;
          return (realPrisma.$queryRaw as (...a: unknown[]) => unknown)(...args);
        };
      }
      if (prop === "usageEvent") {
        return wrapDelegate(realPrisma.usageEvent as unknown as Record<string, unknown>, {
          groupBy: "usageGroupBy",
          findMany: "usageFindMany",
          findFirst: "usageFindFirst",
          aggregate: "usageAggregate",
          count: "usageCount"
        });
      }
      if (prop === "modelPrice") {
        return wrapDelegate(realPrisma.modelPrice as unknown as Record<string, unknown>, {
          findMany: "modelPriceFindMany"
        });
      }
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === "function" ? value.bind(obj) : value;
    }
  });

  return { prisma: wrappedPrisma };
});

import { POST as modeIntentsPost } from "../../app/api/harness/mode-intents/route";
import { prisma } from "@/server/db";
import { eventsCursorWhere } from "@/server/events-cursor";
import { getBatchCost, type TransitionLike } from "@/server/harness-cost";
import { getEffectivePrices } from "@/server/model-prices";
import {
  retrySerializableTransaction,
  SERIALIZABLE_TX_OPTIONS,
  serializationConflictResponse
} from "@/server/serializable-transaction";
import {
  getBreakdown,
  getDailyBySource,
  getDailyCost,
  getDailyForDevice,
  getDailyForModel,
  getDailySummary,
  getDeviceDetail,
  getDeviceSummary,
  getHomepageDailyBundle,
  getModelDetail,
  getProjectDetail,
  getSummary,
  isWholeHourTimezone
} from "@/server/summaries";
import { updateUserTimezoneIfValid } from "@/server/timezone";
import { estimateCost } from "@/shared/model-pricing";

const DB_URL = process.env.EVAL_PERF_INDEX_DB_URL;
const RUN_DB_PROBES = Boolean(DB_URL && DB_URL === process.env.DATABASE_URL);

type ExplainPlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Sort Space Type"?: string;
  "Sort Method"?: string;
  Plans?: ExplainPlanNode[];
};

function collectPlanNodes(node: ExplainPlanNode, acc: ExplainPlanNode[] = []): ExplainPlanNode[] {
  acc.push(node);
  for (const child of node.Plans ?? []) collectPlanNodes(child, acc);
  return acc;
}

function assertNoDiskSort(planRoot: ExplainPlanNode, label: string): void {
  const nodes = collectPlanNodes(planRoot);
  const diskSorts = nodes.filter(
    (n) => n["Node Type"] === "Sort" && (n["Sort Space Type"] === "Disk" || String(n["Sort Method"] ?? "").includes("external merge"))
  );
  expect(diskSorts, `${label} must not spill Sort to Disk under work_mem=4MB`).toEqual([]);
}

function toIsoDate(value: Date | string): string {
  return typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

function resetQueryCounts() {
  state.queryCounts.usageRaw = 0;
  state.queryCounts.usageGroupBy = 0;
  state.queryCounts.usageFindMany = 0;
  state.queryCounts.usageFindFirst = 0;
  state.queryCounts.usageAggregate = 0;
  state.queryCounts.usageCount = 0;
  state.queryCounts.modelPriceFindMany = 0;
}

function totalUsageQueries(): number {
  return (
    state.queryCounts.usageRaw +
    state.queryCounts.usageGroupBy +
    state.queryCounts.usageFindMany +
    state.queryCounts.usageFindFirst +
    state.queryCounts.usageAggregate +
    state.queryCounts.usageCount
  );
}

describe.skipIf(!RUN_DB_PROBES)("BL-BACKEND-FIX-PERF-INDEX real PostgreSQL 16 DB probes", () => {
  let prevSigningKey: string | undefined;
  const createdIntentIds: string[] = [];
  const createdNoiseGateIds: string[] = [];
  let createdNoiseProjectId: string | null = null;

  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    prevSigningKey = process.env.HARNESS_CONSOLE_SIGNING_KEY;
    process.env.HARNESS_CONSOLE_SIGNING_KEY = Buffer.from(pem, "utf8").toString("base64");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    state.authSession = null;
  });

  afterAll(async () => {
    if (prevSigningKey === undefined) delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
    else process.env.HARNESS_CONSOLE_SIGNING_KEY = prevSigningKey;

    if (createdIntentIds.length > 0) {
      await prisma.harnessModeIntent.deleteMany({ where: { id: { in: createdIntentIds } } });
    }
    if (createdNoiseGateIds.length > 0) {
      await prisma.harnessGate.deleteMany({ where: { id: { in: createdNoiseGateIds } } });
    }
    if (createdNoiseProjectId) {
      await prisma.harnessProject.deleteMany({ where: { id: createdNoiseProjectId } });
    }
    await prisma.$disconnect();
  });

  it("B-18: verifies 7 new valid indexes, 9 dropped redundant indexes absent, and 2 extended stats objects", async () => {
    const expectedNew = [
      "HarnessGate_userId_pending_idx",
      "HarnessGate_userId_unconsumed_order_idx",
      "HarnessProject_userId_reportedAt_desc_idx",
      "UsageEvent_userId_fallbackFromModel_occurredAt_idx",
      "UsageEvent_userId_model_occurredAt_idx",
      "UsageEvent_userId_occurredAt_id_desc_idx",
      "UsageEvent_userId_repoKey_occurredAt_idx"
    ];
    const indexRows = await prisma.$queryRaw<Array<{ indexname: string; indisvalid: boolean }>>`
      SELECT i.indexname, idx.indisvalid
      FROM pg_indexes i
      JOIN pg_class c ON c.relname = i.indexname
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = i.schemaname
      JOIN pg_index idx ON idx.indexrelid = c.oid
      WHERE i.schemaname = 'public'
        AND i.indexname = ANY(${expectedNew}::text[])
      ORDER BY i.indexname
    `;
    expect(indexRows).toHaveLength(7);
    for (const row of indexRows) {
      expect(row.indisvalid, `${row.indexname} must be indisvalid=true`).toBe(true);
    }

    const expectedDropped = [
      "UsageEvent_userId_idx",
      "UsageEvent_userId_occurredAt_idx",
      "UsageEvent_occurredAt_idx",
      "UsageEvent_occurredAt_model_idx",
      "UsageEvent_occurredAt_source_idx",
      "UsageEvent_occurredAt_deviceId_idx",
      "UsageEvent_occurredAt_projectId_idx",
      "UsageEvent_repoKey_idx",
      "QuotaSnapshot_userId_provider_windowKey_capturedAt_idx"
    ];
    const droppedRows = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname = ANY(${expectedDropped}::text[])
    `;
    expect(droppedRows).toEqual([]);

    const statsRows = await prisma.$queryRaw<Array<{ stxname: string }>>`
      SELECT stxname FROM pg_statistic_ext ORDER BY stxname
    `;
    expect(statsRows.map((r) => r.stxname)).toEqual([
      "UsageEvent_occurredAt_15m_stats",
      "UsageEvent_occurredAt_hour_stats"
    ]);
  });

  it("B-14: EXPLAIN (ANALYZE, BUFFERS) on all 6 aggregation queries has zero Disk sort under work_mem=4MB", async () => {
    const workMemRows = await prisma.$queryRaw<Array<{ work_mem: string }>>`SHOW work_mem`;
    expect(workMemRows[0]?.work_mem).toBe("4MB");

    const since180 = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000);
    const fromModel = new Date("2026-10-01T00:00:00.000Z");
    const toModel = new Date("2026-12-08T00:00:00.000Z");

    const queries: Array<{ label: string; sql: Promise<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>> }> = [
      {
        label: "getDailySummary(Asia/Shanghai)",
        sql: prisma.$queryRaw`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          WITH buckets AS (
            SELECT date_trunc('hour', "occurredAt") AS "bucket",
              SUM("totalTokens")::bigint AS "totalTokens",
              SUM("inputTokens")::bigint AS "inputTokens",
              SUM("outputTokens")::bigint AS "outputTokens",
              SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
              SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
            FROM "UsageEvent"
            WHERE "occurredAt" >= ${since180} AND "userId" = 'eval-u-shanghai'
            GROUP BY 1
          )
          SELECT date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai')::date AS date,
            SUM("totalTokens")::bigint, SUM("inputTokens")::bigint, SUM("outputTokens")::bigint,
            SUM("cachedInputTokens")::bigint, SUM("billableTokens")::bigint
          FROM buckets GROUP BY 1
        `
      },
      {
        label: "getDailyCost(America/New_York)",
        sql: prisma.$queryRaw`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          WITH buckets AS (
            SELECT date_trunc('hour', "occurredAt") AS "bucket", model,
              SUM("inputTokens")::bigint AS input, SUM("cachedInputTokens")::bigint AS cached,
              SUM("cacheWriteTokens")::bigint AS cwrite, SUM("outputTokens")::bigint AS output
            FROM "UsageEvent"
            WHERE "occurredAt" >= ${since180} AND "userId" = 'eval-u-ny'
            GROUP BY 1, 2
          )
          SELECT date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE 'America/New_York')::date AS date,
            model, SUM(input)::bigint, SUM(cached)::bigint, SUM(cwrite)::bigint, SUM(output)::bigint
          FROM buckets GROUP BY 1, 2
        `
      },
      {
        label: "getDailyBySource(Asia/Shanghai)",
        sql: prisma.$queryRaw`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          WITH buckets AS (
            SELECT date_trunc('hour', "occurredAt") AS "bucket", source, SUM("inputTokens")::bigint AS input
            FROM "UsageEvent"
            WHERE "occurredAt" >= ${since180} AND "userId" = 'eval-u-shanghai'
            GROUP BY 1, 2
          )
          SELECT date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai')::date AS date,
            source, SUM(input)::bigint
          FROM buckets GROUP BY 1, 2
        `
      },
      {
        label: "getHomepageDailyBundle(Asia/Kolkata 15m bin)",
        sql: prisma.$queryRaw`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          WITH buckets AS (
            SELECT date_bin('15 minutes', "occurredAt", TIMESTAMP '2000-01-01 00:00:00') AS "bucket",
              source, model,
              SUM("totalTokens")::bigint AS "totalTokens", SUM("inputTokens")::bigint AS "inputTokens",
              SUM("outputTokens")::bigint AS "outputTokens", SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
              SUM("cacheWriteTokens")::bigint AS "cacheWriteTokens",
              SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
            FROM "UsageEvent"
            WHERE "occurredAt" >= ${since180} AND "userId" = 'eval-u-kolkata'
            GROUP BY 1, 2, 3
          )
          SELECT date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS date,
            source, model,
            SUM("totalTokens")::bigint, SUM("inputTokens")::bigint, SUM("outputTokens")::bigint,
            SUM("cachedInputTokens")::bigint, SUM("cacheWriteTokens")::bigint, SUM("billableTokens")::bigint
          FROM buckets GROUP BY 1, 2, 3
        `
      },
      {
        label: "getDailyForDevice(Asia/Kathmandu 15m bin)",
        sql: prisma.$queryRaw`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          WITH buckets AS (
            SELECT date_bin('15 minutes', "occurredAt", TIMESTAMP '2000-01-01 00:00:00') AS "bucket",
              SUM("totalTokens")::bigint AS "totalTokens", SUM("inputTokens")::bigint AS "inputTokens",
              SUM("outputTokens")::bigint AS "outputTokens", SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
              SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
            FROM "UsageEvent"
            WHERE "occurredAt" >= ${since180} AND "deviceId" = 'eval-dev-np-1' AND "userId" = 'eval-u-kathmandu'
            GROUP BY 1
          )
          SELECT date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kathmandu')::date AS date,
            SUM("totalTokens")::bigint, SUM("inputTokens")::bigint, SUM("outputTokens")::bigint,
            SUM("cachedInputTokens")::bigint, SUM("billableTokens")::bigint
          FROM buckets GROUP BY 1
        `
      },
      {
        label: "getDailyForModel(America/New_York DST)",
        sql: prisma.$queryRaw`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          WITH buckets AS (
            SELECT date_trunc('hour', "occurredAt") AS "bucket",
              SUM("totalTokens")::bigint AS "totalTokens", SUM("inputTokens")::bigint AS "inputTokens",
              SUM("outputTokens")::bigint AS "outputTokens", SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
              SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
            FROM "UsageEvent"
            WHERE "occurredAt" >= ${fromModel} AND "occurredAt" < ${toModel} AND "userId" = 'eval-u-ny' AND model = 'claude-sonnet-4-6'
            GROUP BY 1
          )
          SELECT to_char(date_trunc('day', ("bucket" AT TIME ZONE 'UTC') AT TIME ZONE 'America/New_York'), 'YYYY-MM-DD') AS bucket,
            SUM("totalTokens")::bigint, SUM("inputTokens")::bigint, SUM("outputTokens")::bigint,
            SUM("cachedInputTokens")::bigint, SUM("billableTokens")::bigint
          FROM buckets GROUP BY 1
        `
      }
    ];

    for (const q of queries) {
      const res = await q.sql;
      const plan = res[0]?.["QUERY PLAN"]?.[0]?.Plan;
      expect(plan, `${q.label} must produce an EXPLAIN plan`).toBeDefined();
      assertNoDiskSort(plan!, q.label);
    }
  });

  it("B-14: numerical equivalence vs direct row-level timezone grouping across :00, DST, :30, and :45 zones", async () => {
    const fixedNow = new Date("2026-12-07T06:50:00.000Z").getTime();
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    const since180 = new Date(fixedNow - 180 * 24 * 60 * 60 * 1000);
    const prices = await getEffectivePrices();

    const cases: Array<{ userId: string; tz: string; wholeHour: boolean; deviceId: string }> = [
      { userId: "eval-u-shanghai", tz: "Asia/Shanghai", wholeHour: true, deviceId: "eval-dev-sh-01" },
      { userId: "eval-u-ny", tz: "America/New_York", wholeHour: true, deviceId: "eval-dev-ny-1" },
      { userId: "eval-u-kolkata", tz: "Asia/Kolkata", wholeHour: false, deviceId: "eval-dev-in-1" },
      { userId: "eval-u-kathmandu", tz: "Asia/Kathmandu", wholeHour: false, deviceId: "eval-dev-np-1" }
    ];

    for (const c of cases) {
      expect(isWholeHourTimezone(c.tz)).toBe(c.wholeHour);

      const [dailySum, dailyCost, dailySrc, bundle, devDaily] = await Promise.all([
        getDailySummary(c.userId, "all", c.tz),
        getDailyCost(c.userId, "all", c.tz),
        getDailyBySource(c.userId, "all", c.tz),
        getHomepageDailyBundle(c.userId, "all", c.tz),
        getDailyForDevice(c.userId, c.deviceId, "all", c.tz)
      ]);

      expect(bundle.dailySummary).toEqual(dailySum);
      expect(bundle.dailyCost).toEqual(dailyCost);
      expect(bundle.dailyBySource).toEqual(dailySrc);

      const directSumRows = await prisma.$queryRaw<Array<{
        date: Date;
        totalTokens: bigint;
        inputTokens: bigint;
        outputTokens: bigint;
        cachedInputTokens: bigint;
        billableTokens: bigint;
      }>>`
        SELECT
          date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${c.tz})::date AS date,
          SUM("totalTokens")::bigint AS "totalTokens",
          SUM("inputTokens")::bigint AS "inputTokens",
          SUM("outputTokens")::bigint AS "outputTokens",
          SUM("cachedInputTokens")::bigint AS "cachedInputTokens",
          SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
        FROM "UsageEvent"
        WHERE "occurredAt" >= ${since180} AND "userId" = ${c.userId}
        GROUP BY 1
      `;
      const directSumMap = new Map(directSumRows.map((r) => [toIsoDate(r.date), r]));
      for (const point of dailySum) {
        const expected = directSumMap.get(point.date);
        expect(point.totalTokens, `${c.tz} ${point.date} totalTokens`).toBe(Number(expected?.totalTokens ?? 0));
        expect(point.inputTokens, `${c.tz} ${point.date} inputTokens`).toBe(Number(expected?.inputTokens ?? 0));
        expect(point.outputTokens, `${c.tz} ${point.date} outputTokens`).toBe(Number(expected?.outputTokens ?? 0));
        expect(point.cachedInputTokens, `${c.tz} ${point.date} cachedInputTokens`).toBe(Number(expected?.cachedInputTokens ?? 0));
        expect(point.billableTokens, `${c.tz} ${point.date} billableTokens`).toBe(Number(expected?.billableTokens ?? 0));
      }

      const directCostRows = await prisma.$queryRaw<Array<{
        date: Date;
        model: string | null;
        input: bigint;
        cached: bigint;
        cwrite: bigint;
        output: bigint;
      }>>`
        SELECT
          date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${c.tz})::date AS date,
          model,
          SUM("inputTokens")::bigint AS input,
          SUM("cachedInputTokens")::bigint AS cached,
          SUM("cacheWriteTokens")::bigint AS cwrite,
          SUM("outputTokens")::bigint AS output
        FROM "UsageEvent"
        WHERE "occurredAt" >= ${since180} AND "userId" = ${c.userId}
        GROUP BY 1, 2
      `;
      const directCostByDate = new Map<string, number>();
      for (const r of directCostRows) {
        const d = toIsoDate(r.date);
        const cost = estimateCost(
          r.model,
          {
            inputTokens: Number(r.input),
            cachedInputTokens: Number(r.cached),
            cacheWriteTokens: Number(r.cwrite),
            outputTokens: Number(r.output)
          },
          prices
        );
        if (cost != null) directCostByDate.set(d, (directCostByDate.get(d) ?? 0) + cost);
      }
      for (const point of dailyCost) {
        expect(point.cost, `${c.tz} ${point.date} cost`).toBeCloseTo(directCostByDate.get(point.date) ?? 0, 10);
      }

      const directDevRows = await prisma.$queryRaw<Array<{ date: Date; billableTokens: bigint }>>`
        SELECT
          date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${c.tz})::date AS date,
          SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
        FROM "UsageEvent"
        WHERE "occurredAt" >= ${since180} AND "deviceId" = ${c.deviceId} AND "userId" = ${c.userId}
        GROUP BY 1
      `;
      const directDevMap = new Map(directDevRows.map((r) => [toIsoDate(r.date), Number(r.billableTokens)]));
      for (const point of devDaily) {
        expect(point.billableTokens).toBe(directDevMap.get(point.date) ?? 0);
      }
    }

    const dstFromMs = new Date("2026-10-30T00:00:00.000Z").getTime();
    const dstToMs = new Date("2026-11-03T00:00:00.000Z").getTime();
    const modelDaily = await getDailyForModel("eval-u-ny", "claude-sonnet-4-6", dstFromMs, dstToMs, "America/New_York");
    const directModelRows = await prisma.$queryRaw<Array<{ bucket: string; billableTokens: bigint }>>`
      SELECT
        to_char(date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/New_York'), 'YYYY-MM-DD') AS bucket,
        SUM(GREATEST("inputTokens" - "cachedInputTokens", 0) + "outputTokens")::bigint AS "billableTokens"
      FROM "UsageEvent"
      WHERE "occurredAt" >= ${new Date(dstFromMs)} AND "occurredAt" < ${new Date(dstToMs)}
        AND "userId" = 'eval-u-ny' AND model = 'claude-sonnet-4-6'
      GROUP BY 1
    `;
    const directModelMap = new Map(directModelRows.map((r) => [r.bucket, Number(r.billableTokens)]));
    for (const p of modelDaily.points) {
      expect(p.billableTokens).toBe(directModelMap.get(p.date) ?? 0);
    }
  });

  it("B-13, B-15, F-29, B-63: verifies single-scan query budgets, rawJson omission, 404 short-circuit, and model index scan", async () => {
    resetQueryCounts();
    const modelBreakdown = await getBreakdown("eval-u-shanghai", "model", "all");
    expect(totalUsageQueries()).toBe(1);
    expect(modelBreakdown.length).toBeGreaterThan(0);

    resetQueryCounts();
    const sourceBreakdown = await getBreakdown("eval-u-shanghai", "source", "all");
    expect(totalUsageQueries()).toBe(1);
    expect(sourceBreakdown.length).toBeGreaterThan(0);

    resetQueryCounts();
    const devices = await getDeviceSummary("eval-u-shanghai", "all");
    expect(totalUsageQueries()).toBe(1);
    expect(devices).toHaveLength(55);
    for (let i = 1; i < devices.length; i += 1) {
      expect(devices[i - 1]!.totalTokens).toBeGreaterThanOrEqual(devices[i]!.totalTokens);
    }

    resetQueryCounts();
    const summaryAll = await getSummary("eval-u-shanghai", "all");
    expect(totalUsageQueries()).toBe(2);
    expect(summaryAll.eventCount).toBe(20000);
    expect(summaryAll.deviceCount).toBe(55);

    resetQueryCounts();
    const summary30d = await getSummary("eval-u-shanghai", "30d");
    expect(totalUsageQueries()).toBe(3);
    expect(summary30d.eventCount).toBeGreaterThan(0);

    resetQueryCounts();
    const bundle = await getHomepageDailyBundle("eval-u-shanghai", "all", "Asia/Shanghai");
    expect(totalUsageQueries()).toBe(1);
    expect(bundle.dailySummary.length).toBe(180);

    // 404 device ownership short-circuit executes 0 UsageEvent scans
    resetQueryCounts();
    const missingDevice = await getDeviceDetail("eval-u-shanghai", "eval-dev-ny-1", "all");
    expect(missingDevice.device).toBeNull();
    expect(totalUsageQueries()).toBe(0);

    resetQueryCounts();
    const devDetail = await getDeviceDetail("eval-u-shanghai", "eval-dev-sh-01", "all");
    expect(totalUsageQueries()).toBe(2);
    expect(devDetail.events.length).toBeGreaterThan(0);
    expect("rawJson" in devDetail.events[0]!).toBe(false);

    resetQueryCounts();
    const projDetail = await getProjectDetail("eval-u-shanghai", "eval-prj-sh-core");
    expect(totalUsageQueries()).toBe(2);
    expect(projDetail.events.length).toBeGreaterThan(0);
    expect("rawJson" in projDetail.events[0]!).toBe(false);
    for (let i = 1; i < projDetail.byModel.length; i += 1) {
      expect(projDetail.byModel[i - 1]!._sum.totalTokens).toBeGreaterThanOrEqual(projDetail.byModel[i]!._sum.totalTokens);
    }

    resetQueryCounts();
    const fromMs = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).getTime();
    const toMs = Date.now() + 60_000;
    const modelDetail = await getModelDetail("eval-u-shanghai", "claude-sonnet-4-6", fromMs, toMs);
    expect(totalUsageQueries()).toBe(2);
    expect(modelDetail.events.length).toBeGreaterThan(0);
    expect("rawJson" in modelDetail.events[0]!).toBe(false);

    const explainModel = await prisma.$queryRaw<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id, "occurredAt" FROM "UsageEvent"
      WHERE "userId" = 'eval-u-shanghai' AND "model" = 'claude-sonnet-4-6'
        AND "occurredAt" >= ${new Date(fromMs)} AND "occurredAt" < ${new Date(toMs)}
      ORDER BY "occurredAt" DESC LIMIT 100
    `;
    const modelPlanNodes = collectPlanNodes(explainModel[0]!["QUERY PLAN"][0]!.Plan);
    expect(modelPlanNodes.some((n) => n["Index Name"] === "UsageEvent_userId_model_occurredAt_idx")).toBe(true);
  });

  it("B-17: /events cursor seek uses UsageEvent_userId_occurredAt_id_desc_idx and traverses same-ms clusters cleanly", async () => {
    const clusterTs = new Date("2026-12-07T06:00:00.000Z");
    const explainCursor = await prisma.$queryRaw<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id, "occurredAt" FROM "UsageEvent"
      WHERE "userId" = 'eval-u-shanghai'
        AND "occurredAt" <= ${clusterTs}
        AND ("occurredAt" < ${clusterTs} OR ("occurredAt" = ${clusterTs} AND id < 'ue-sh-5'))
      ORDER BY "occurredAt" DESC, id DESC
      LIMIT 51
    `;
    const nodes = collectPlanNodes(explainCursor[0]!["QUERY PLAN"][0]!.Plan);
    expect(nodes.some((n) => n["Index Name"] === "UsageEvent_userId_occurredAt_id_desc_idx")).toBe(true);
    expect(nodes.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);

    const seenIds: string[] = [];
    let cursor: { occurredAt: Date; id: string } | null = null;
    for (let page = 0; page < 4; page += 1) {
      const rows = await prisma.usageEvent.findMany({
        where: {
          userId: "eval-u-shanghai",
          ...(cursor ? eventsCursorWhere(cursor) : {})
        },
        orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        take: 10,
        select: { id: true, occurredAt: true }
      });
      expect(rows).toHaveLength(10);
      for (const r of rows) seenIds.push(r.id);
      const last = rows[rows.length - 1]!;
      cursor = { occurredAt: last.occurredAt, id: last.id };
    }
    expect(new Set(seenIds).size).toBe(40);
  });

  it("B-16: loadPhaseUsage hits UsageEvent index with ::timestamp bounds and done-only executes 0 DB queries", async () => {
    const maxEnd = new Date();
    const minStart = new Date(maxEnd.getTime() - 7 * 24 * 60 * 60 * 1000);
    const explainRepoKey = await prisma.$queryRaw<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      WITH intervals("intervalIdx", "startAt", "endAt") AS (
        VALUES (0::integer, ${minStart}::timestamp, ${maxEnd}::timestamp)
      )
      SELECT intervals."intervalIdx", usage."model", SUM(usage."inputTokens")::bigint
      FROM intervals
      LEFT JOIN "UsageEvent" AS usage
        ON usage."occurredAt" >= intervals."startAt"
       AND usage."occurredAt" < intervals."endAt"
      WHERE usage."userId" = 'eval-u-shanghai'
        AND usage."repoKey" = 'github.com/eval/core'
        AND usage."occurredAt" >= ${minStart}::timestamp
        AND usage."occurredAt" < ${maxEnd}::timestamp
      GROUP BY intervals."intervalIdx", usage."model"
    `;
    const nodes = collectPlanNodes(explainRepoKey[0]!["QUERY PLAN"][0]!.Plan);
    expect(nodes.some((n) => n["Index Name"] === "UsageEvent_userId_repoKey_occurredAt_idx")).toBe(true);

    const transitions = await prisma.harnessTransition.findMany({
      where: { userId: "eval-u-shanghai", harnessProjectId: "eval-hp-sh-active" },
      orderBy: [{ observedAt: "desc" }, { id: "desc" }]
    });
    const activeCost = await getBatchCost(
      "eval-u-shanghai",
      { projectId: null, repoKey: "github.com/eval/core" },
      transitions as TransitionLike[],
      maxEnd.getTime()
    );
    expect(activeCost).not.toBeNull();
    expect(activeCost!.totalComputeTokens).toBeGreaterThan(0);

    const doneTransitions = await prisma.harnessTransition.findMany({
      where: { userId: "eval-u-shanghai", harnessProjectId: "eval-hp-sh-hist" },
      orderBy: [{ observedAt: "desc" }, { id: "desc" }]
    });
    resetQueryCounts();
    const doneCost = await getBatchCost(
      "eval-u-shanghai",
      { projectId: "eval-prj-sh-web", repoKey: "github.com/eval/web" },
      doneTransitions as TransitionLike[],
      maxEnd.getTime()
    );
    expect(doneCost).not.toBeNull();
    expect(doneCost!.totalCostUsd).toBe(0);
    expect(doneCost!.totalComputeTokens).toBe(0);
    expect(state.queryCounts.usageRaw).toBe(0);
    expect(state.queryCounts.modelPriceFindMany).toBe(0);
  });

  it("B-22: 5-way concurrent POST /api/harness/mode-intents against real PG 16 yields 0 unhandled P2034 failures", async () => {
    const headSha = "a".repeat(40);
    await prisma.harnessProject.update({
      where: { id: "eval-hp-sh-active" },
      data: {
        headSha,
        reportedAt: new Date(),
        modes: {
          dispatch: {
            enabled: true,
            agents: [{ id: "builder-codex", roles: ["generator"], transport: "local-cli", modelFamily: "codex" }],
            toolCatalog: []
          }
        }
      }
    });

    state.authSession = { user: { id: "eval-u-shanghai", email: "sh@eval.local", name: "Shanghai User" } };
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        modeIntentsPost(
          new Request("http://localhost/api/harness/mode-intents", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              projectId: "eval-hp-sh-active",
              desired: { execution: { profile: "fast", role_assignments: null }, autonomy: { enabled: false } },
              intentExpiresAt: expiresAt
            })
          })
        )
      )
    );

    const statuses = responses.map((r) => r.status);
    for (const res of responses) {
      expect([201, 503]).toContain(res.status);
      if (res.status === 201) {
        const body = (await res.json()) as { intent: { id: string } };
        createdIntentIds.push(body.intent.id);
      } else {
        expect(res.headers.get("Retry-After")).toBe("1");
      }
    }
    expect(statuses.some((s) => s === 201)).toBe(true);
    expect(statuses.some((s) => s >= 500 && s !== 503)).toBe(false);

    let seenConflict = false;
    try {
      await Promise.all([
        retrySerializableTransaction(
          () =>
            prisma.$transaction(async (tx) => {
              await tx.harnessModeIntent.findMany({ where: { harnessProjectId: "eval-hp-sh-active", status: "issued" } });
              await new Promise((r) => setTimeout(r, 80));
              await tx.harnessModeIntent.updateMany({
                where: { harnessProjectId: "eval-hp-sh-active", status: "issued" },
                data: { status: "superseded" }
              });
            }, SERIALIZABLE_TX_OPTIONS),
          { maxAttempts: 1 }
        ),
        retrySerializableTransaction(
          () =>
            prisma.$transaction(async (tx) => {
              await tx.harnessModeIntent.findMany({ where: { harnessProjectId: "eval-hp-sh-active", status: "issued" } });
              await new Promise((r) => setTimeout(r, 80));
              await tx.harnessModeIntent.updateMany({
                where: { harnessProjectId: "eval-hp-sh-active", status: "issued" },
                data: { status: "superseded" }
              });
            }, SERIALIZABLE_TX_OPTIONS),
          { maxAttempts: 1 }
        )
      ]);
    } catch (error) {
      if ((error as { code?: string })?.code === "P2034") {
        seenConflict = true;
        const mapped = serializationConflictResponse();
        expect(mapped.status).toBe(503);
        expect(mapped.headers.get("Retry-After")).toBe("1");
      } else {
        throw error;
      }
    }
    expect(seenConflict).toBe(true);
  });

  it("F-08 & F-14: HarnessGate partial indexes are used and updateUserTimezoneIfValid preserves xmin on no-op", async () => {
    const noiseProjId = `tmp-hp-noise-${randomUUID().slice(0, 8)}`;
    await prisma.harnessProject.create({
      data: {
        id: noiseProjId,
        userId: "eval-u-noise",
        deviceId: "eval-dev-no-1",
        repoKey: `github.com/eval/noise-${noiseProjId}`,
        name: "noise",
        status: "building"
      }
    });
    createdNoiseProjectId = noiseProjId;

    const noiseIds: string[] = [];
    const noiseData = Array.from({ length: 500 }, (_, idx) => {
      const id = `hg-noise-${randomUUID().slice(0, 8)}-${idx}`;
      noiseIds.push(id);
      return {
        id,
        userId: "eval-u-noise",
        harnessProjectId: noiseProjId,
        gateId: `noise-gate-${id}`,
        kind: "phase_transition",
        batch: "BL-NOISE",
        detail: "noise",
        raisedAt: new Date(),
        raisedBy: "planner"
      };
    });
    await prisma.harnessGate.createMany({ data: noiseData });
    createdNoiseGateIds.push(...noiseIds);
    await prisma.$executeRawUnsafe('ANALYZE "HarnessGate"');

    const explainPending = await prisma.$queryRaw<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT count(*) FROM "HarnessGate"
      WHERE "userId" = 'eval-u-shanghai' AND "consumedAt" IS NULL AND "decisionAction" IS NULL
    `;
    const pendingNodes = collectPlanNodes(explainPending[0]!["QUERY PLAN"][0]!.Plan);
    expect(pendingNodes.some((n) => n["Index Name"] === "HarnessGate_userId_pending_idx")).toBe(true);

    const explainUnconsumed = await prisma.$queryRaw<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id, "gateId", "decisionAction" FROM "HarnessGate"
      WHERE "userId" = 'eval-u-shanghai' AND "consumedAt" IS NULL
      ORDER BY "decisionAt" ASC, "raisedAt" ASC
      LIMIT 101
    `;
    const unconsumedNodes = collectPlanNodes(explainUnconsumed[0]!["QUERY PLAN"][0]!.Plan);
    expect(unconsumedNodes.some((n) => n["Index Name"] === "HarnessGate_userId_unconsumed_order_idx")).toBe(true);

    const before = await prisma.$queryRaw<Array<{ xmin: string; timezone: string | null }>>`
      SELECT xmin::text AS xmin, timezone FROM "User" WHERE id = 'eval-u-shanghai'
    `;
    expect(before[0]?.timezone).toBe("Asia/Shanghai");

    await updateUserTimezoneIfValid("eval-u-shanghai", "Asia/Shanghai");
    const afterNoop = await prisma.$queryRaw<Array<{ xmin: string; timezone: string | null }>>`
      SELECT xmin::text AS xmin, timezone FROM "User" WHERE id = 'eval-u-shanghai'
    `;
    expect(afterNoop[0]?.xmin).toBe(before[0]?.xmin);

    await updateUserTimezoneIfValid("eval-u-shanghai", "Asia/Tokyo");
    const afterChange = await prisma.$queryRaw<Array<{ xmin: string; timezone: string | null }>>`
      SELECT xmin::text AS xmin, timezone FROM "User" WHERE id = 'eval-u-shanghai'
    `;
    expect(afterChange[0]?.timezone).toBe("Asia/Tokyo");
    expect(afterChange[0]?.xmin).not.toBe(before[0]?.xmin);

    await updateUserTimezoneIfValid("eval-u-shanghai", "Asia/Shanghai");
  });
});
