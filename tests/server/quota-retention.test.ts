import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EQUIVALENT_LOOKBACK_DAYS,
  EQUIVALENT_SNAPSHOT_BUFFER_DAYS
} from "@/shared/subscription-equivalent";
import {
  dedupeLatestQuotaRows,
  persistQuotaSnapshotBatch,
  QUOTA_PRUNE_BATCH_LIMIT,
  QUOTA_PRUNE_INTERVAL_MS,
  QUOTA_SNAPSHOT_RETENTION_DAYS,
  quotaSnapshotRetentionCutoff,
  resetQuotaPruneThrottleForTests,
  type QuotaPersistenceClient,
  type QuotaPersistenceTxClient,
  type QuotaPersistRow
} from "@/server/quota-retention";

function makeRow(overrides: Partial<QuotaPersistRow> = {}): QuotaPersistRow {
  return {
    userId: "user-1",
    provider: "codex-chatgpt",
    accountKey: "acct-1",
    windowKey: "rate_limit_primary",
    utilization: new Prisma.Decimal("0.4200"),
    usedRaw: 42n,
    limitRaw: 100n,
    unit: "tokens",
    resetsAt: new Date("2026-12-10T00:00:00.000Z"),
    capturedAt: new Date("2026-12-09T04:00:00.000Z"),
    capturedBy: "dev-1",
    rawJson: { ok: true },
    ...overrides
  };
}

function sqlText(sql: Prisma.Sql): string {
  return sql.strings.join(" ? ");
}

describe("F-37 quota-retention & QuotaLatest persistence", () => {
  beforeEach(() => {
    resetQuotaPruneThrottleForTests();
  });

  it("keeps 45-day retention strictly above the 38-day subscription-equivalent lookback window", () => {
    const equivalentHorizonDays = EQUIVALENT_LOOKBACK_DAYS + EQUIVALENT_SNAPSHOT_BUFFER_DAYS;
    expect(equivalentHorizonDays).toBe(38);
    expect(QUOTA_SNAPSHOT_RETENTION_DAYS).toBe(45);
    expect(QUOTA_SNAPSHOT_RETENTION_DAYS).toBeGreaterThan(equivalentHorizonDays);

    const now = new Date("2026-12-09T12:00:00.000Z");
    const cutoff = quotaSnapshotRetentionCutoff(now);
    expect(now.getTime() - cutoff.getTime()).toBe(45 * 86_400_000);
  });

  it("dedupes duplicate conflict keys within a batch by keeping latest capturedAt / last tie", () => {
    const older = makeRow({ utilization: new Prisma.Decimal("0.1000"), capturedAt: new Date("2026-12-09T01:00:00.000Z") });
    const tieFirst = makeRow({ utilization: new Prisma.Decimal("0.2500"), capturedAt: new Date("2026-12-09T02:00:00.000Z") });
    const tieSecond = makeRow({ utilization: new Prisma.Decimal("0.3500"), capturedAt: new Date("2026-12-09T02:00:00.000Z") });
    const secondWindow = makeRow({ windowKey: "rate_limit_secondary", utilization: new Prisma.Decimal("0.6000") });

    const deduped = dedupeLatestQuotaRows([older, tieFirst, tieSecond, secondWindow]);
    expect(deduped).toHaveLength(2);
    expect(deduped[0].utilization?.toString()).toBe("0.35");
    expect(deduped[1].windowKey).toBe("rate_limit_secondary");
  });

  it("writes QuotaSnapshot + monotonic QuotaLatest upsert inside one tx, then runs throttled bounded 45d prune", async () => {
    const txCalls: Prisma.Sql[] = [];
    const rootExecuteCalls: Prisma.Sql[] = [];
    const createMany = vi.fn(async () => ({ count: 2 }));

    const tx = {
      quotaSnapshot: { createMany },
      $executeRaw: vi.fn(async (sql: Prisma.Sql) => {
        txCalls.push(sql);
        return 2;
      })
    };

    const client: QuotaPersistenceClient = {
      quotaSnapshot: { createMany },
      $executeRaw: vi.fn(async (sql: Prisma.Sql) => {
        rootExecuteCalls.push(sql);
        return 12;
      }),
      $transaction: vi.fn(async (fn) => fn(tx)) as unknown as NonNullable<QuotaPersistenceClient["$transaction"]>
    };

    const t1 = new Date("2026-12-09T04:00:00.000Z");
    const r1 = await persistQuotaSnapshotBatch(client, {
      userId: "user-1",
      rows: [
        makeRow({ capturedAt: t1 }),
        makeRow({ windowKey: "rate_limit_secondary", capturedAt: t1, rawJson: Prisma.JsonNull })
      ],
      now: t1
    });

    expect(r1).toEqual({ count: 2, prunedCount: 12 });
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(txCalls).toHaveLength(1);
    const upsertSql = sqlText(txCalls[0]);
    expect(upsertSql).toContain('INSERT INTO "QuotaLatest"');
    expect(upsertSql).toContain('ON CONFLICT ("userId", "provider", "accountKey", "windowKey") DO UPDATE SET');
    expect(upsertSql).toContain('WHERE EXCLUDED."capturedAt" >= "QuotaLatest"."capturedAt"');

    expect(rootExecuteCalls).toHaveLength(1);
    const pruneSql = sqlText(rootExecuteCalls[0]);
    expect(pruneSql).toContain('DELETE FROM "QuotaSnapshot"');
    expect(pruneSql).toContain("WHERE ctid IN");
    expect(pruneSql).toContain("LIMIT");
    expect(rootExecuteCalls[0].values).toContain("user-1");
    expect(rootExecuteCalls[0].values).toContain(QUOTA_PRUNE_BATCH_LIMIT);

    // Second batch 1 minute later should skip prune due to per-user 6h throttle
    const t2 = new Date(t1.getTime() + 60_000);
    const r2 = await persistQuotaSnapshotBatch(client, {
      userId: "user-1",
      rows: [makeRow({ capturedAt: t2 })],
      now: t2
    });
    expect(r2).toEqual({ count: 2, prunedCount: 0 });
    expect(rootExecuteCalls).toHaveLength(1);

    // After interval elapses, prune fires again
    const t3 = new Date(t1.getTime() + QUOTA_PRUNE_INTERVAL_MS + 1);
    const r3 = await persistQuotaSnapshotBatch(client, {
      userId: "user-1",
      rows: [makeRow({ capturedAt: t3 })],
      now: t3
    });
    expect(r3).toEqual({ count: 2, prunedCount: 12 });
    expect(rootExecuteCalls).toHaveLength(2);
  });

  it("keeps ingest non-fatal if 45-day pruning throws and does not advance throttle", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const createMany = vi.fn(async () => ({ count: 1 }));
    let pruneAttempt = 0;

    const tx: QuotaPersistenceTxClient = {
      quotaSnapshot: { createMany },
      $executeRaw: async () => 1
    };
    const client: QuotaPersistenceClient = {
      quotaSnapshot: { createMany },
      $executeRaw: vi.fn(async () => {
        pruneAttempt += 1;
        if (pruneAttempt === 1) throw new Error("transient lock timeout");
        return 5;
      }),
      $transaction: vi.fn(async (fn) => fn(tx)) as unknown as NonNullable<QuotaPersistenceClient["$transaction"]>
    };

    const t1 = new Date("2026-12-09T04:00:00.000Z");
    const r1 = await persistQuotaSnapshotBatch(client, {
      userId: "user-retry",
      rows: [makeRow({ userId: "user-retry", capturedAt: t1 })],
      now: t1
    });
    expect(r1).toEqual({ count: 1, prunedCount: 0 });
    expect(errSpy).toHaveBeenCalledTimes(1);

    // Because prune failed, throttle did NOT lock out the next batch
    const t2 = new Date(t1.getTime() + 5_000);
    const r2 = await persistQuotaSnapshotBatch(client, {
      userId: "user-retry",
      rows: [makeRow({ userId: "user-retry", capturedAt: t2 })],
      now: t2
    });
    expect(r2).toEqual({ count: 1, prunedCount: 5 });
    errSpy.mockRestore();
  });

  it("falls back cleanly for minimal mocks that only stub quotaSnapshot.createMany", async () => {
    const createMany = vi.fn(async () => ({ count: 1 }));
    const res = await persistQuotaSnapshotBatch(
      { quotaSnapshot: { createMany } },
      { userId: "user-1", rows: [makeRow()] }
    );
    expect(res).toEqual({ count: 1, prunedCount: 0 });
    expect(createMany).toHaveBeenCalledTimes(1);
  });
});
