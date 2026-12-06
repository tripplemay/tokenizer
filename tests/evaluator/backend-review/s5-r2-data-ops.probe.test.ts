import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db";
import { retrySerializableTransaction } from "@/server/serializable-transaction";
import { isValidIanaTimezone, updateUserTimezoneIfValid } from "@/server/timezone";
import { getDailyForDevice, getDailySummary, localDateRange } from "@/server/summaries";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { POST as heartbeatPost } from "../../../app/api/devices/heartbeat/route";

vi.mock("next/cache", () => ({
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn
}));

const DB_ENABLED = Boolean(process.env.BACKEND_REVIEW_DB_URL);

describe.skipIf(!DB_ENABLED)("S5-R2 data/ops probes", () => {
  const prefix = `review-s5-r2-${randomUUID().slice(0, 8)}`;
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
  });

  it("reproduces S5-R2-01: isValidIanaTimezone accepts offset strings (16h POSIX sign inversion in SQL) and legacy IANA aliases that crash PG without tzdata-legacy", async () => {
    const userId = `${prefix}-tz-user`;
    const deviceId = `${prefix}-tz-dev`;
    createdUserIds.push(userId);

    await prisma.user.create({
      data: { id: userId, email: `${userId}@example.test` }
    });
    await prisma.device.create({
      data: { id: deviceId, userId, name: "tz-dev" }
    });

    // Event at UTC 2026-12-06T17:00:00Z = 2026-12-07 01:00 in UTC+8 (today in +08:00).
    // Note: in Postgres POSIX '+08:00' (= UTC-8), 17:00Z becomes 2026-12-06 09:00 -> 2026-12-06!
    const nowUtc = new Date();
    const eventAt = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate(), 17, 0, 0));
    await prisma.usageEvent.create({
      data: {
        userId,
        deviceId,
        source: "claude-code",
        sourceEventId: `${prefix}-ev-1`,
        model: "claude-opus-4-8",
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        occurredAt: eventAt
      }
    });

    // 1. Offset "+08:00" passes isValidIanaTimezone and persists to User.timezone
    expect(isValidIanaTimezone("+08:00")).toBe(true);
    await updateUserTimezoneIfValid(userId, "+08:00");
    const saved = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    expect(saved?.timezone).toBe("+08:00");

    // JS Intl treats "+08:00" as UTC+8 -> localDateRange ends on (todayUtc + 1 day) at 17:00Z,
    // while Postgres AT TIME ZONE '+08:00' treats "+08:00" as UTC-8 -> 16 hours earlier!
    const jsBucketForEvent = new Intl.DateTimeFormat("en-CA", {
      timeZone: "+08:00",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(eventAt);

    const pgRows = await prisma.$queryRaw<Array<{ date: Date }>>`
      SELECT date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE '+08:00')::date AS date
      FROM "UsageEvent"
      WHERE "userId" = ${userId}
    `;
    const pgBucketForEvent = pgRows[0].date.toISOString().slice(0, 10);
    expect(jsBucketForEvent).not.toBe(pgBucketForEvent);

    // Specifically, when localDateRange("+08:00", 7, eventAt) puts eventAt on the next day,
    // getDailySummary's SQL bucket puts it on the previous day (16h offset divergence).
    const jsDatesAtEvent = localDateRange("+08:00", 7, eventAt);
    expect(jsDatesAtEvent.at(-1)).toBe(jsBucketForEvent);
    expect(pgBucketForEvent).toBe(jsDatesAtEvent.at(-2));

    // 2. Legacy IANA link names (which Node/browser Intl actively emit when TZ=Asia/Calcutta)
    // pass isValidIanaTimezone and crash daily queries with SQLSTATE 22023 on Postgres without tzdata-legacy.
    expect(isValidIanaTimezone("Asia/Calcutta")).toBe(true);
    expect(isValidIanaTimezone("Asia/Saigon")).toBe(true);
    expect(isValidIanaTimezone("Europe/Kiev")).toBe(true);
    await updateUserTimezoneIfValid(userId, "Asia/Calcutta");

    await expect(getDailySummary(userId, "7d", "Asia/Calcutta")).rejects.toThrow(/22023|not recognized/);
    await expect(getDailyForDevice(userId, deviceId, "7d", "Asia/Calcutta")).rejects.toThrow(/22023|not recognized/);
  });

  it("reproduces S5-R2-02: retrySerializableTransaction and interactive $transaction routes throw unhandled P2028 on default 5s timeout under Device row lock contention", async () => {
    const userId = `${prefix}-p2028-user`;
    const deviceId = `${prefix}-p2028-dev`;
    createdUserIds.push(userId);

    await prisma.user.create({ data: { id: userId, email: `${userId}@example.test` } });
    await prisma.device.create({ data: { id: deviceId, userId, name: "lock-dev" } });

    const rawDeviceToken = generateToken("dtok");
    await prisma.deviceToken.create({
      data: {
        userId,
        deviceId,
        tokenHash: hashToken(rawDeviceToken),
        prefix: tokenPrefix(rawDeviceToken)
      }
    });

    // Simulate a slow Device-locked Serializable transaction (e.g., report with 50 dispatchRuns / lock stall)
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.device.updateMany({ where: { id: deviceId, userId }, data: { lastSeenAt: new Date() } });
        await new Promise((resolve) => setTimeout(resolve, 5300));
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10_000 }
    );

    await new Promise((resolve) => setTimeout(resolve, 100));

    // Direct helper check: retrySerializableTransaction only catches P2034, not P2028
    const helperAttempt = retrySerializableTransaction(() =>
      prisma.$transaction(
        async (tx) => {
          await tx.device.updateMany({ where: { id: deviceId, userId }, data: { lastSeenAt: new Date() } });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
      )
    );

    // Real route handler check: POST /api/devices/heartbeat blocks on Device lock >5s and rejects with P2028
    const req = new Request("http://localhost/api/devices/heartbeat", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawDeviceToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        device: { id: deviceId, name: "lock-dev" }
      })
    });
    const routeAttempt = heartbeatPost(req as never);

    await expect(helperAttempt).rejects.toMatchObject({ code: "P2028" });
    await expect(routeAttempt).rejects.toMatchObject({ code: "P2028" });
    await holder;
  }, 15_000);

  it("reproduces S5-R2-03: docker-compose postgres omits shm_size / timeouts, app lacks healthcheck, and deploy-vps lacks rollback", async () => {
    const root = process.cwd();
    const compose = readFileSync(resolve(root, "docker-compose.yml"), "utf8");
    const deployYml = readFileSync(resolve(root, ".github/workflows/deploy-vps.yml"), "utf8");
    const dbTs = readFileSync(resolve(root, "src/server/db.ts"), "utf8");

    // docker-compose.yml postgres lacks shm_size (defaults to 64MB /dev/shm) and statement/idle-tx timeouts
    expect(compose).not.toMatch(/\bshm_size\s*:/);
    expect(compose).not.toMatch(/statement_timeout/);
    expect(compose).not.toMatch(/idle_in_transaction_session_timeout/);

    // app service lacks container healthcheck and depends_on migrate
    const appSection = compose.slice(compose.indexOf("  app:"));
    expect(appSection).not.toMatch(/\bhealthcheck\s*:/);
    expect(appSection).not.toMatch(/\bmigrate\b/);

    // deploy-vps.yml performs in-place cutover after migrate and exits 1 on healthcheck failure with no rollback
    expect(deployYml).toContain("docker compose run --rm migrate");
    expect(deployYml).toContain("docker compose up -d app");
    expect(deployYml).not.toMatch(/rollback|previous|docker tag/i);

    // src/server/db.ts lacks graceful disconnect hook
    expect(dbTs).not.toMatch(/SIGTERM|\$disconnect/);

    // Verify Postgres server defaults on live DB (posix DSM + 64MB maintenance_work_mem + 0 timeouts)
    const settings = await prisma.$queryRaw<Array<{ name: string; setting: string }>>`
      SELECT name, setting
      FROM pg_settings
      WHERE name IN (
        'dynamic_shared_memory_type',
        'maintenance_work_mem',
        'statement_timeout',
        'idle_in_transaction_session_timeout'
      )
    `;
    const byName = new Map(settings.map((r) => [r.name, r.setting]));
    expect(byName.get("dynamic_shared_memory_type")).toBe("posix");
    expect(byName.get("maintenance_work_mem")).toBe("65536");
    expect(byName.get("statement_timeout")).toBe("0");
    expect(byName.get("idle_in_transaction_session_timeout")).toBe("0");
  });
});
