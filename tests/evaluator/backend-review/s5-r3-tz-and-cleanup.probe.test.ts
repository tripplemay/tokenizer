/**
 * Real-Postgres & logic probes for BL-BACKEND-REVIEW Slice S5 Round 3.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/s5-r3-tz-and-cleanup.probe.test.ts
 */
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db";
import { selectClaudeLegacyCleanup } from "@/server/cleanup";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;

describe.skipIf(!DB_URL)("S5-R3 data model & retention probes", () => {
  it("reproduces S5-R3-01: $queryRaw Date bindings and ::timestamptz shift UsageEvent.occurredAt windows under non-UTC PostgreSQL TimeZone while Prisma ORM does not", async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    const from = new Date("2026-12-05T19:00:00.000Z");
    const to = new Date("2026-12-06T19:00:00.000Z");

    const observed = await prisma.$transaction(async (tx) => {
      const ormUtc = await tx.usageEvent.count({
        where: {
          userId: "review-seed-heavy",
          projectId: "seed-prj-0000",
          occurredAt: { gte: from, lt: to },
        },
      });
      const rawUtc = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*) AS count
        FROM "UsageEvent"
        WHERE "userId" = 'review-seed-heavy'
          AND "projectId" = 'seed-prj-0000'
          AND "occurredAt" >= ${from}
          AND "occurredAt" < ${to}
      `;

      await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Shanghai'`;

      const ormShanghai = await tx.usageEvent.count({
        where: {
          userId: "review-seed-heavy",
          projectId: "seed-prj-0000",
          occurredAt: { gte: from, lt: to },
        },
      });
      // Exact pattern used in src/server/summaries.ts:595,642,692,926,977,1024
      const summariesRawShanghai = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*) AS count
        FROM "UsageEvent"
        WHERE "userId" = 'review-seed-heavy'
          AND "projectId" = 'seed-prj-0000'
          AND "occurredAt" >= ${from}
          AND "occurredAt" < ${to}
      `;
      // Exact pattern used in src/server/harness-cost.ts:196,216-217
      const harnessCostRawShanghai = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
        WITH intervals("intervalIdx", "startAt", "endAt") AS (
          VALUES (0::integer, ${from}::timestamptz, ${to}::timestamptz)
        )
        SELECT COUNT(*) AS count
        FROM intervals
        JOIN "UsageEvent" AS usage
          ON usage."occurredAt" >= intervals."startAt"
         AND usage."occurredAt" < intervals."endAt"
        WHERE usage."userId" = 'review-seed-heavy'
          AND usage."projectId" = 'seed-prj-0000'
      `);
      // Fixed expression: AT TIME ZONE 'UTC' strips tz in UTC regardless of session TimeZone
      const fixedShanghai = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
        WITH intervals("intervalIdx", "startAt", "endAt") AS (
          VALUES (0::integer, (${from}::timestamptz AT TIME ZONE 'UTC'), (${to}::timestamptz AT TIME ZONE 'UTC'))
        )
        SELECT COUNT(*) AS count
        FROM intervals
        JOIN "UsageEvent" AS usage
          ON usage."occurredAt" >= intervals."startAt"
         AND usage."occurredAt" < intervals."endAt"
        WHERE usage."userId" = 'review-seed-heavy'
          AND usage."projectId" = 'seed-prj-0000'
      `);

      return {
        ormUtc,
        rawUtc: Number(rawUtc[0].count),
        ormShanghai,
        summariesRawShanghai: Number(summariesRawShanghai[0].count),
        harnessCostRawShanghai: Number(harnessCostRawShanghai[0].count),
        fixedShanghai: Number(fixedShanghai[0].count),
      };
    });

    expect(observed.ormUtc).toBe(41);
    expect(observed.rawUtc).toBe(41);
    expect(observed.ormShanghai).toBe(41);
    // Defect reproduced: raw SQL queries silently shift by +8h and return 33 instead of 41
    expect(observed.summariesRawShanghai).toBe(33);
    expect(observed.harnessCostRawShanghai).toBe(33);
    expect(observed.fixedShanghai).toBe(41);
  });

  it("reproduces S5-R3-02: selectClaudeLegacyCleanup includes untouched rowsSkippedNoSession tokens in tokensBefore, overstating tokensReclaimed", () => {
    const plan = selectClaudeLegacyCleanup(
      [
        {
          id: "evt-no-session",
          deviceId: "dev-1",
          sessionId: null,
          totalTokens: 500_000,
          sourceEventId: "claude:1",
        },
        {
          id: "evt-dup-1",
          deviceId: "dev-1",
          sessionId: "sess-1",
          totalTokens: 1_000,
          sourceEventId: "claude:2",
        },
        {
          id: "evt-dup-2",
          deviceId: "dev-1",
          sessionId: "sess-1",
          totalTokens: 2_000,
          sourceEventId: "claude:3",
        },
      ],
      new Set()
    );

    expect(plan.rowsSkippedNoSession).toBe(1);
    expect(plan.toDelete).toEqual(["evt-dup-1"]);
    // Only evt-dup-1 (1,000 tokens) is actually deleted, yet tokensBefore - tokensAfterCleanup claims 501,000!
    expect(plan.tokensBefore).toBe(503_000);
    expect(plan.tokensAfterCleanup).toBe(2_000);
    expect(plan.tokensBefore - plan.tokensAfterCleanup).toBe(501_000);
  });
});
