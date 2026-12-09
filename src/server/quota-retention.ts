import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

/**
 * Keep 45 days of historical QuotaSnapshot rows so the 30+8=38 day
 * subscription-equivalent lag-compression query always retains full buffer.
 */
export const QUOTA_SNAPSHOT_RETENTION_DAYS = 45;
export const QUOTA_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const QUOTA_PRUNE_BATCH_LIMIT = 2_000;
const QUOTA_PRUNE_MAP_CAP = 5_000;

export type QuotaPersistRow = {
  userId: string;
  provider: string;
  accountKey: string;
  windowKey: string;
  utilization: Prisma.Decimal | null;
  usedRaw: bigint | null;
  limitRaw: bigint | null;
  unit: string | null;
  resetsAt: Date | null;
  capturedAt: Date;
  capturedBy: string | null;
  rawJson: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
};

type QuotaSnapshotCreateClient = {
  createMany: (args: { data: QuotaPersistRow[] }) => Promise<{ count: number }>;
};

export type QuotaPersistenceClient = {
  quotaSnapshot: QuotaSnapshotCreateClient;
  $executeRaw?: (query: Prisma.Sql) => Promise<number>;
  $transaction?: <T>(fn: (tx: QuotaPersistenceTxClient) => Promise<T>) => Promise<T>;
};

export type QuotaPersistenceTxClient = {
  quotaSnapshot: QuotaSnapshotCreateClient;
  $executeRaw: (query: Prisma.Sql) => Promise<number>;
};

const lastPruneAtByUser = new Map<string, number>();

export function quotaSnapshotRetentionCutoff(now: Date): Date {
  return new Date(now.getTime() - QUOTA_SNAPSHOT_RETENTION_DAYS * 86_400_000);
}

export function shouldPruneQuotaSnapshots(userId: string, nowMs: number): boolean {
  const last = lastPruneAtByUser.get(userId);
  return last === undefined || nowMs - last >= QUOTA_PRUNE_INTERVAL_MS;
}

export function markQuotaSnapshotsPruned(userId: string, nowMs: number): void {
  if (lastPruneAtByUser.has(userId)) {
    lastPruneAtByUser.delete(userId);
  } else if (lastPruneAtByUser.size >= QUOTA_PRUNE_MAP_CAP) {
    const oldestKey = lastPruneAtByUser.keys().next().value;
    if (oldestKey !== undefined) lastPruneAtByUser.delete(oldestKey);
  }
  lastPruneAtByUser.set(userId, nowMs);
}

export function resetQuotaPruneThrottleForTests(): void {
  lastPruneAtByUser.clear();
}

/**
 * Collapse duplicate `(provider, accountKey, windowKey)` entries within one batch
 * before executing `ON CONFLICT (...) DO UPDATE`, keeping the row with the latest
 * `capturedAt` (and the later item on exact timestamp ties).
 */
export function dedupeLatestQuotaRows(rows: readonly QuotaPersistRow[]): QuotaPersistRow[] {
  const byKey = new Map<string, QuotaPersistRow>();
  for (const row of rows) {
    const key = `${row.provider}\u0000${row.accountKey}\u0000${row.windowKey}`;
    const prev = byKey.get(key);
    if (!prev || row.capturedAt.getTime() >= prev.capturedAt.getTime()) {
      byKey.set(key, row);
    }
  }
  return Array.from(byKey.values());
}

function serializeRawJsonParam(
  rawJson: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput
): Prisma.Sql {
  if (rawJson === undefined || rawJson === Prisma.JsonNull || rawJson === Prisma.DbNull || rawJson === null) {
    return Prisma.sql`NULL::jsonb`;
  }
  return Prisma.sql`CAST(${JSON.stringify(rawJson)} AS jsonb)`;
}

function buildQuotaLatestUpsertSql(rows: readonly QuotaPersistRow[], updatedAt: Date): Prisma.Sql {
  const valuesSql = Prisma.join(
    rows.map((row) =>
      Prisma.sql`(
        ${randomUUID()},
        ${row.userId},
        ${row.provider},
        ${row.accountKey},
        ${row.windowKey},
        ${row.utilization}::decimal(6,4),
        ${row.usedRaw}::bigint,
        ${row.limitRaw}::bigint,
        ${row.unit},
        ${row.resetsAt}::timestamp(3),
        ${row.capturedAt}::timestamp(3),
        ${row.capturedBy},
        ${serializeRawJsonParam(row.rawJson)},
        ${updatedAt}::timestamp(3)
      )`
    )
  );

  return Prisma.sql`
    INSERT INTO "QuotaLatest" (
      "id",
      "userId",
      "provider",
      "accountKey",
      "windowKey",
      "utilization",
      "usedRaw",
      "limitRaw",
      "unit",
      "resetsAt",
      "capturedAt",
      "capturedBy",
      "rawJson",
      "updatedAt"
    )
    VALUES ${valuesSql}
    ON CONFLICT ("userId", "provider", "accountKey", "windowKey") DO UPDATE SET
      "utilization" = EXCLUDED."utilization",
      "usedRaw" = EXCLUDED."usedRaw",
      "limitRaw" = EXCLUDED."limitRaw",
      "unit" = EXCLUDED."unit",
      "resetsAt" = EXCLUDED."resetsAt",
      "capturedAt" = EXCLUDED."capturedAt",
      "capturedBy" = EXCLUDED."capturedBy",
      "rawJson" = EXCLUDED."rawJson",
      "updatedAt" = EXCLUDED."updatedAt"
    WHERE EXCLUDED."capturedAt" >= "QuotaLatest"."capturedAt"
  `;
}

export async function pruneExpiredQuotaSnapshots(
  client: Pick<QuotaPersistenceTxClient, "$executeRaw">,
  userId: string,
  now: Date
): Promise<number> {
  const cutoff = quotaSnapshotRetentionCutoff(now);
  return client.$executeRaw(Prisma.sql`
    DELETE FROM "QuotaSnapshot"
    WHERE ctid IN (
      SELECT ctid
      FROM "QuotaSnapshot"
      WHERE "userId" = ${userId}
        AND "capturedAt" < ${cutoff}
      LIMIT ${QUOTA_PRUNE_BATCH_LIMIT}
    )
  `);
}

export async function persistQuotaSnapshotBatch(
  client: QuotaPersistenceClient,
  params: {
    userId: string;
    rows: QuotaPersistRow[];
    now?: Date;
  }
): Promise<{ count: number; prunedCount: number }> {
  const { userId, rows } = params;
  const now = params.now ?? new Date();
  if (rows.length === 0) {
    return { count: 0, prunedCount: 0 };
  }

  // Fallback for minimal unit-test mocks that only stub `prisma.quotaSnapshot.createMany`.
  if (typeof client.$transaction !== "function" || typeof client.$executeRaw !== "function") {
    const result = await client.quotaSnapshot.createMany({ data: rows });
    return { count: result.count, prunedCount: 0 };
  }

  const latestRows = dedupeLatestQuotaRows(rows);
  const result = await client.$transaction(async (tx) => {
    const inserted = await tx.quotaSnapshot.createMany({ data: rows });
    if (latestRows.length > 0) {
      await tx.$executeRaw(buildQuotaLatestUpsertSql(latestRows, now));
    }
    return inserted;
  });

  let prunedCount = 0;
  const nowMs = now.getTime();
  if (shouldPruneQuotaSnapshots(userId, nowMs)) {
    try {
      prunedCount = await pruneExpiredQuotaSnapshots(client as QuotaPersistenceTxClient, userId, now);
      markQuotaSnapshotsPruned(userId, nowMs);
    } catch (err) {
      // Non-fatal: history retention lag must not drop current quota telemetry.
      console.error("[quota-retention] prune failed:", err instanceof Error ? err.message : String(err));
    }
  }

  return { count: result.count, prunedCount };
}
