import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { authenticateDeviceToken, forbidden, unauthorized } from "@/server/auth";
import { prisma } from "@/server/db";
import { invalidateUserQuotaCache } from "@/server/fresh-cache";
import { persistQuotaSnapshotBatch } from "@/server/quota-retention";
import { parseQuotaSnapshotBatchBody } from "@/shared/quota-batch";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const token = await authenticateDeviceToken(request);
  if (!token) return unauthorized();

  const body = (await request.json().catch(() => null)) as unknown;
  const parsed = parseQuotaSnapshotBatchBody(body);
  if (parsed.error) {
    return Response.json({ error: parsed.error }, { status: 400 });
  }
  if (parsed.deviceId && parsed.deviceId !== token.deviceId) {
    return forbidden("device token does not match device");
  }
  if (parsed.snapshots.length === 0) {
    return Response.json({ received: 0, inserted: 0 });
  }

  const now = new Date();
  const rows = parsed.snapshots.map((s) => ({
    userId: token.userId,
    provider: s.provider,
    accountKey: s.accountKey,
    windowKey: s.windowKey,
    utilization: s.utilization != null ? new Prisma.Decimal(s.utilization) : null,
    usedRaw: s.usedRaw != null ? BigInt(s.usedRaw) : null,
    limitRaw: s.limitRaw != null ? BigInt(s.limitRaw) : null,
    unit: s.unit ?? null,
    resetsAt: s.resetsAt ?? null,
    capturedAt: now,
    capturedBy: token.deviceId,
    rawJson: s.rawJson === undefined ? Prisma.JsonNull : (s.rawJson as Prisma.InputJsonValue),
  }));

  const result = await persistQuotaSnapshotBatch(prisma, { userId: token.userId, rows, now });
  if (result.count > 0) invalidateUserQuotaCache(token.userId);
  return Response.json({ received: parsed.snapshots.length, inserted: result.count });
}
