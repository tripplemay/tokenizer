/**
 * Real-Postgres & logic probes for BL-BACKEND-REVIEW Slice S2 Round 2.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/s2-r2-read-edge-cases.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  revalidateTag: vi.fn(),
}));

import { prisma } from "@/server/db";
import {
  getDailyByDevice,
  getDailyBySource,
  getDailyCost,
  getDailyForDevice,
  getDailyForModel,
  getDailySummary,
  getSummary,
  localDateRange,
} from "@/server/summaries";
import { isValidIanaTimezone, updateUserTimezoneIfValid } from "@/server/timezone";
import { wallClockToUtc } from "@/server/time-buckets";
import { decomposeCost, estimateCost, getModelPrice, sumCostAcrossModels } from "@/shared/model-pricing";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_TZ_ID = `review-s2-r2-tz-${RUN_ID}`;
const USER_OFF_ID = `review-s2-r2-off-${RUN_ID}`;
const USER_PROTO_ID = `review-s2-r2-proto-${RUN_ID}`;
const USER_DST_ID = `review-s2-r2-dst-${RUN_ID}`;
const DEV_TZ_ID = `review-s2-r2-devtz-${RUN_ID}`;
const DEV_OFF_ID = `review-s2-r2-devoff-${RUN_ID}`;
const DEV_PROTO_ID = `review-s2-r2-devproto-${RUN_ID}`;
const DEV_DST_ID = `review-s2-r2-devdst-${RUN_ID}`;

describe.skipIf(!DB_URL)("S2-R2 read & aggregation path probes", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    await prisma.user.createMany({
      data: [
        { id: USER_TZ_ID, email: `${USER_TZ_ID}@example.test`, timezone: null },
        { id: USER_OFF_ID, email: `${USER_OFF_ID}@example.test`, timezone: null },
        { id: USER_PROTO_ID, email: `${USER_PROTO_ID}@example.test`, timezone: "UTC" },
        { id: USER_DST_ID, email: `${USER_DST_ID}@example.test`, timezone: "America/Los_Angeles" },
      ],
    });

    await prisma.device.createMany({
      data: [
        { id: DEV_TZ_ID, userId: USER_TZ_ID, name: "TZ Probe Dev" },
        { id: DEV_OFF_ID, userId: USER_OFF_ID, name: "Offset Probe Dev" },
        { id: DEV_PROTO_ID, userId: USER_PROTO_ID, name: "Proto Probe Dev" },
        { id: DEV_DST_ID, userId: USER_DST_ID, name: "DST Probe Dev" },
      ],
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: [USER_TZ_ID, USER_OFF_ID, USER_PROTO_ID, USER_DST_ID] } },
    });
    await prisma.$disconnect();
  });

  it("reproduces S2-R2-01: isValidIanaTimezone accepts ICU legacy zones rejected by Postgres AT TIME ZONE and +HH:MM offsets with inverted Postgres sign", async () => {
    // Browser/Node Intl canonicalizes Asia/Kolkata -> Asia/Calcutta, which passes validation
    const browserTz = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata" }).resolvedOptions().timeZone;
    expect(browserTz).toBe("Asia/Calcutta");
    expect(isValidIanaTimezone(browserTz)).toBe(true);

    await updateUserTimezoneIfValid(USER_TZ_ID, browserTz);
    const saved = await prisma.user.findUnique({ where: { id: USER_TZ_ID }, select: { timezone: true } });
    expect(saved?.timezone).toBe("Asia/Calcutta");

    // Once the user has >= 1 UsageEvent, every daily SQL aggregator evaluates AT TIME ZONE 'Asia/Calcutta' and crashes (22023)
    const now = new Date();
    await prisma.usageEvent.create({
      data: {
        userId: USER_TZ_ID,
        deviceId: DEV_TZ_ID,
        source: "claude-code",
        sourceEventId: `s2-r2-tz-${RUN_ID}`,
        model: "claude-opus-4-8",
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        occurredAt: now,
      },
    });

    await expect(getDailySummary(USER_TZ_ID, "7d", saved!.timezone!)).rejects.toThrow(/time zone "Asia\/Calcutta" not recognized/);
    await expect(getDailyCost(USER_TZ_ID, "7d", saved!.timezone!)).rejects.toThrow(/time zone "Asia\/Calcutta" not recognized/);
    await expect(getDailyBySource(USER_TZ_ID, "7d", saved!.timezone!)).rejects.toThrow(/time zone "Asia\/Calcutta" not recognized/);
    await expect(getDailyByDevice(USER_TZ_ID, "7d", saved!.timezone!)).rejects.toThrow(/time zone "Asia\/Calcutta" not recognized/);
    await expect(getDailyForDevice(USER_TZ_ID, DEV_TZ_ID, "7d", saved!.timezone!)).rejects.toThrow(/time zone "Asia\/Calcutta" not recognized/);
    await expect(getDailyForModel(USER_TZ_ID, "claude-opus-4-8", now.getTime() - 86_400_000, now.getTime() + 1000, saved!.timezone!)).rejects.toThrow(
      /time zone "Asia\/Calcutta" not recognized/
    );

    // Offset strings like "+08:00" also pass isValidIanaTimezone, but Postgres interprets "+08:00" as POSIX UTC-8 (16h off)
    expect(isValidIanaTimezone("+08:00")).toBe(true);
    await updateUserTimezoneIfValid(USER_OFF_ID, "+08:00");

    // Insert an event at 2026-12-06T20:00:00Z (= 2026-12-07 04:00 in +08:00, but 2026-12-06 12:00 in Postgres POSIX +08:00)
    const eventTime = new Date("2026-12-06T20:00:00.000Z");
    await prisma.usageEvent.create({
      data: {
        userId: USER_OFF_ID,
        deviceId: DEV_OFF_ID,
        source: "claude-code",
        sourceEventId: `s2-r2-off-${RUN_ID}`,
        model: "claude-opus-4-8",
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        occurredAt: eventTime,
      },
    });

    // Confirm localDateRange treats +08:00 as 2026-12-07 while Postgres AT TIME ZONE '+08:00' buckets it as 2026-12-06
    expect(localDateRange("+08:00", 1, eventTime)).toEqual(["2026-12-07"]);
    const sqlRows = await prisma.$queryRaw<Array<{ date: Date }>>`
      SELECT date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE '+08:00')::date AS date
      FROM "UsageEvent"
      WHERE "userId" = ${USER_OFF_ID}
    `;
    expect(sqlRows[0].date.toISOString().slice(0, 10)).toBe("2026-12-06");
  });

  it("reproduces S2-R2-03: prototype property lookup on prices[key] turns totalCost into NaN for model='constructor' or '__proto__'", async () => {
    expect(estimateCost("constructor", { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 })).toBeNaN();
    expect(estimateCost("__proto__", { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 })).toBeNaN();
    expect(getModelPrice("constructor")).not.toBeNull();
    expect(decomposeCost("constructor", { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 })?.total).toBeNaN();

    // Even when combined with valid priced models, sumCostAcrossModels returns NaN
    const mixed = sumCostAcrossModels([
      { model: "claude-opus-4-8", inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      { model: "constructor", inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
    ]);
    expect(mixed.cost).toBeNaN();

    // End-to-end DB check: one 'constructor' event poisons the entire tenant's getSummary().totalCost
    const now = new Date();
    await prisma.usageEvent.createMany({
      data: [
        {
          userId: USER_PROTO_ID,
          deviceId: DEV_PROTO_ID,
          source: "codex",
          sourceEventId: `s2-r2-proto-1-${RUN_ID}`,
          model: "gpt-5.4",
          inputTokens: 1_000_000,
          outputTokens: 0,
          totalTokens: 1_000_000,
          occurredAt: now,
        },
        {
          userId: USER_PROTO_ID,
          deviceId: DEV_PROTO_ID,
          source: "codex",
          sourceEventId: `s2-r2-proto-2-${RUN_ID}`,
          model: "constructor",
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          occurredAt: now,
        },
      ],
    });

    const summary = await getSummary(USER_PROTO_ID, "all");
    expect(summary.totalCost).toBeNaN();
  });

  it("reproduces S2-R2-04: daily aggregations drop up to 1h of first day after DST Fall Back when viewed in local 23:00-23:59", async () => {
    // Event at 2026-10-30 00:15:00 PDT (-07:00) = 2026-10-30T07:15:00.000Z
    await prisma.usageEvent.create({
      data: {
        userId: USER_DST_ID,
        deviceId: DEV_DST_ID,
        source: "claude-code",
        sourceEventId: `s2-r2-dst-${RUN_ID}`,
        model: "claude-opus-4-8",
        inputTokens: 2000,
        outputTokens: 500,
        totalTokens: 2500,
        occurredAt: new Date("2026-10-30T07:15:00.000Z"),
      },
    });

    // Simulate now = 2026-11-05 23:30:00 PST (-08:00) = 2026-11-06T07:30:00.000Z
    // DST Fall Back occurred on 2026-11-01 in America/Los_Angeles.
    vi.useFakeTimers({ now: new Date("2026-11-06T07:30:00.000Z") });
    try {
      const expectedDates = localDateRange("America/Los_Angeles", 7);
      expect(expectedDates[0]).toBe("2026-10-30");

      const daily = await getDailySummary(USER_DST_ID, "7d", "America/Los_Angeles");
      const dailyCost = await getDailyCost(USER_DST_ID, "7d", "America/Los_Angeles");
      const dailyDevice = await getDailyForDevice(USER_DST_ID, DEV_DST_ID, "7d", "America/Los_Angeles");

      // Because since = now - 7*24h = 2026-10-30T07:30:00Z (00:30 PDT), the 00:15 PDT event is silently dropped!
      expect(daily[0]).toEqual({
        date: "2026-10-30",
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        billableTokens: 0,
      });
      expect(dailyCost[0]).toEqual({ date: "2026-10-30", cost: 0 });
      expect(dailyDevice[0].totalTokens).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reproduces S2-R2-05: double decodeURIComponent throws URIError on '%' in model id and wallClockToUtc throws RangeError on boundary dates", () => {
    // ModelLink encodes "foo%bar" -> "/models/foo%25bar"; Next.js decodes route param once to "foo%bar";
    // ModelDetailPage calls decodeURIComponent(rawModel) a second time, throwing URIError.
    const nextDecodedParam = decodeURIComponent(encodeURIComponent("foo%bar"));
    expect(nextDecodedParam).toBe("foo%bar");
    expect(() => decodeURIComponent(nextDecodedParam)).toThrow(URIError);

    // wallClockToUtc documents returning Invalid Date (NaN) on unparseable/out-of-range inputs,
    // yet crashes with RangeError when `first` crosses +/-8.64e15 ms before second tzOffsetMs call.
    expect(() => wallClockToUtc("+275760-09-13T00:00", "America/Los_Angeles")).toThrow(RangeError);
  });

  it("reproduces S2-R2-02: getDailyForModel 180d on seeded heavy user uses UsageEvent_model_idx bitmap heap scan + disk sort", async () => {
    const planRows = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT
         to_char(date_trunc('week', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok'), 'YYYY-MM-DD') AS bucket,
         SUM("totalTokens")::bigint AS "totalTokens"
       FROM "UsageEvent"
       WHERE "occurredAt" >= '2026-06-09T19:00:00Z' AND "occurredAt" < '2026-12-06T19:00:00Z'
         AND "userId" = 'review-seed-heavy' AND model = 'claude-opus-4-8'
       GROUP BY 1 ORDER BY 1 ASC`
    );
    const planText = planRows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(planText).toContain("UsageEvent_model_idx");
    expect(planText).toContain("external merge");
  });
});
