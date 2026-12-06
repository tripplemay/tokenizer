/**
 * Independent adversarial falsification probe for S2-R2-01.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s2-r2-01.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  revalidateTag: vi.fn(),
}));

import { prisma } from "@/server/db";
import { getDailySummary, localDateRange } from "@/server/summaries";
import { isValidIanaTimezone, updateUserTimezoneIfValid } from "@/server/timezone";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-s2-r2-01-${RUN_ID}`;
const DEV_ID = `review-falsify-s2-r2-01-dev-${RUN_ID}`;

describe.skipIf(!DB_URL)("Falsification of S2-R2-01", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    await prisma.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: null },
    });
    await prisma.device.create({
      data: { id: DEV_ID, userId: USER_ID, name: "Falsify S2-R2-01 Dev" },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("shows production docker-compose uses postgres:16-alpine while scratch DB is Debian postgres:16 lacking tzdata-legacy", async () => {
    const composeText = readFileSync(resolve(process.cwd(), "docker-compose.yml"), "utf8");
    expect(composeText).toMatch(/image:\s*postgres:16-alpine/);

    const versionRows = await prisma.$queryRaw<Array<{ version: string }>>`SELECT version()`;
    expect(versionRows[0].version).toContain("Debian");

    const pgZones = await prisma.$queryRaw<Array<{ name: string }>>`SELECT name FROM pg_timezone_names`;
    const pgZoneSet = new Set(pgZones.map((r) => r.name));
    const missingInScratchDb = Intl.supportedValuesOf("timeZone").filter((z) => !pgZoneSet.has(z));
    expect(missingInScratchDb).toContain("Asia/Calcutta");
    expect(missingInScratchDb.length).toBe(18);
  });

  it("confirms the remaining edge case: ISO offset '+08:00' passes isValidIanaTimezone and diverges 16h between JS Intl and Postgres AT TIME ZONE", async () => {
    expect(isValidIanaTimezone("+08:00")).toBe(true);
    await updateUserTimezoneIfValid(USER_ID, "+08:00");

    const eventTime = new Date("2026-12-06T20:00:00.000Z");
    await prisma.usageEvent.create({
      data: {
        userId: USER_ID,
        deviceId: DEV_ID,
        source: "claude-code",
        sourceEventId: `falsify-s2-r2-01-${RUN_ID}`,
        model: "claude-opus-4-8",
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        occurredAt: eventTime,
      },
    });

    vi.useFakeTimers({ now: eventTime });
    try {
      // localDateRange treats +08:00 as ISO UTC+8 (2026-12-07), whereas Postgres AT TIME ZONE '+08:00'
      // treats it as POSIX UTC-8 (2026-12-06), so today's bucket (2026-12-07) misses the event completely.
      const summary = await getDailySummary(USER_ID, "7d", "+08:00");
      const todayBucket = summary.find((d) => d.date === "2026-12-07");
      const yesterdayBucket = summary.find((d) => d.date === "2026-12-06");
      expect(localDateRange("+08:00", 1, eventTime)).toEqual(["2026-12-07"]);
      expect(todayBucket?.totalTokens).toBe(0);
      expect(yesterdayBucket?.totalTokens).toBe(150);
    } finally {
      vi.useRealTimers();
    }
  });
});
