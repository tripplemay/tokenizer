/**
 * Independent adversarial falsification probe for finding S2-R1-07:
 *   GET /api/summary and GET /api/summary/daily omit User.timezone and default to Asia/Shanghai.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s2-r1-07.probe.test.ts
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
import { getDailySummary, localDateRange } from "@/server/summaries";
import { getUserTimezone } from "@/server/timezone";
import { GET as getSummaryApi } from "../../../app/api/summary/route";
import { GET as getSummaryDailyApi } from "../../../app/api/summary/daily/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-s2r107-${RUN_ID}`;
const DEV_ID = `review-falsify-s2r107-dev-${RUN_ID}`;

describe.skipIf(!DB_URL)("Falsification of S2-R1-07 (/api/summary* User.timezone omission)", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    await prisma.user.create({
      data: {
        id: USER_ID,
        email: `${USER_ID}@example.test`,
        timezone: "America/Los_Angeles",
      },
    });

    await prisma.device.create({
      data: {
        id: DEV_ID,
        userId: USER_ID,
        name: "Falsify LA Device",
      },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: USER_ID },
    });
    await prisma.$disconnect();
  });

  it("confirms S2-R1-07 on seeded user review-seed-light-1 (America/Los_Angeles): API daily diverges from page.tsx getDailySummary(tz)", async () => {
    const seedUserId = "review-seed-light-1";
    const tz = await getUserTimezone(seedUserId);
    expect(tz).toBe("America/Los_Angeles");

    mocks.auth.mockResolvedValue({ user: { id: seedUserId, role: "user" } });

    const [apiSummaryRes, apiDailyRes, pageDailyAll] = await Promise.all([
      getSummaryApi(),
      getSummaryDailyApi(new NextRequest("http://localhost/api/summary/daily?range=all")),
      getDailySummary(seedUserId, "all", tz),
    ]);

    expect(apiSummaryRes.status).toBe(200);
    expect(apiDailyRes.status).toBe(200);

    const apiSummaryBody = (await apiSummaryRes.json()) as {
      daily: Array<{ date: string; totalTokens: number }>;
    };
    const apiDailyBody = (await apiDailyRes.json()) as {
      daily: Array<{ date: string; totalTokens: number }>;
    };

    // Both API routes return identical Shanghai-bucketed series
    expect(apiSummaryBody.daily).toEqual(apiDailyBody.daily);

    // Compare against what app/page.tsx renders using getUserTimezone()
    const pageByDate = new Map(pageDailyAll.map((d) => [d.date, d.totalTokens]));
    const apiByDate = new Map(apiDailyBody.daily.map((d) => [d.date, d.totalTokens]));

    const differingDates: string[] = [];
    for (const date of new Set([...pageByDate.keys(), ...apiByDate.keys()])) {
      if ((pageByDate.get(date) ?? 0) !== (apiByDate.get(date) ?? 0)) {
        differingDates.push(date);
      }
    }

    // Seeded 180-day data has events across UTC+8 / UTC-8 day boundaries -> massive divergence
    expect(differingDates.length).toBeGreaterThan(50);
  });

  it("confirms S2-R1-07 localDateRange x-axis date shift between America/Los_Angeles and Asia/Shanghai", async () => {
    // At 2026-12-06T18:00:00Z, it is 2026-12-06 10:00 in America/Los_Angeles
    // and 2026-12-07 02:00 in Asia/Shanghai.
    const fakeNow = new Date("2026-12-06T18:00:00.000Z");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(fakeNow);

      await prisma.usageEvent.create({
        data: {
          userId: USER_ID,
          deviceId: DEV_ID,
          source: "claude-code",
          sourceEventId: `falsify-tz-${RUN_ID}`,
          model: "claude-sonnet-4-6",
          inputTokens: 600,
          outputTokens: 400,
          totalTokens: 1000,
          occurredAt: fakeNow,
        },
      });

      const tz = await getUserTimezone(USER_ID);
      expect(tz).toBe("America/Los_Angeles");

      mocks.auth.mockResolvedValue({ user: { id: USER_ID, role: "user" } });

      const [apiRes, dailyRes, pageDaily] = await Promise.all([
        getSummaryApi(),
        getSummaryDailyApi(new NextRequest("http://localhost/api/summary/daily?range=7d")),
        getDailySummary(USER_ID, "7d", tz),
      ]);

      const apiBody = (await apiRes.json()) as { daily: Array<{ date: string; totalTokens: number }> };
      const dailyBody = (await dailyRes.json()) as { daily: Array<{ date: string; totalTokens: number }> };

      // UI (page.tsx) ends on 2026-12-06 and buckets the event on 2026-12-06
      expect(pageDaily.at(-1)?.date).toBe("2026-12-06");
      expect(pageDaily.filter((d) => d.totalTokens > 0)).toEqual([
        expect.objectContaining({ date: "2026-12-06", totalTokens: 1000 }),
      ]);

      // /api/summary/daily ends on 2026-12-07 and buckets the event on 2026-12-07
      expect(dailyBody.daily.at(-1)?.date).toBe("2026-12-07");
      expect(dailyBody.daily.filter((d) => d.totalTokens > 0)).toEqual([
        expect.objectContaining({ date: "2026-12-07", totalTokens: 1000 }),
      ]);

      // /api/summary also ends on 2026-12-07 and buckets the event on 2026-12-07
      expect(apiBody.daily.at(-1)?.date).toBe("2026-12-07");
      expect(apiBody.daily.filter((d) => d.totalTokens > 0)).toEqual([
        expect.objectContaining({ date: "2026-12-07", totalTokens: 1000 }),
      ]);

      expect(localDateRange("America/Los_Angeles", 7, fakeNow).at(-1)).toBe("2026-12-06");
      expect(localDateRange("Asia/Shanghai", 7, fakeNow).at(-1)).toBe("2026-12-07");
    } finally {
      vi.useRealTimers();
    }
  });
});
