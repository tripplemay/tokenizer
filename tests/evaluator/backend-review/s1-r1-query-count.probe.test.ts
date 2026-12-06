/**
 * Real-Postgres SQL query-count & write-amplification probe for S1-R1-05.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/s1-r1-query-count.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-s1-r1-q-${RUN_ID}`;
const DEVICE_ID = `review-s1-r1-devq-${RUN_ID}`;

describe.skipIf(!DB_URL)("S1-R1 query count probe against real Postgres", () => {
  const capturedQueries: string[] = [];
  let recording = false;
  let rawToken = "";
  let prismaClient: PrismaClient;
  let postUsageBatch: (req: never) => Promise<Response>;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    const client = new PrismaClient({
      log: [{ emit: "event", level: "query" }]
    });
    client.$on("query", (e) => {
      if (recording) capturedQueries.push(e.query);
    });
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = client;
    prismaClient = client;

    const { generateToken, hashToken, tokenPrefix } = await import("@/server/tokens");
    const route = await import("../../../app/api/usage/events/batch/route");
    postUsageBatch = route.POST;
    rawToken = generateToken("dtok");

    await prismaClient.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" }
    });
    await prismaClient.device.create({
      data: { id: DEVICE_ID, userId: USER_ID, name: "Query Probe Device" }
    });
    await prismaClient.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_ID,
        tokenHash: hashToken(rawToken),
        prefix: tokenPrefix(rawToken)
      }
    });
  });

  afterAll(async () => {
    if (prismaClient) {
      await prismaClient.user.deleteMany({ where: { id: USER_ID } });
      await prismaClient.$disconnect();
    }
  });

  it("reproduces S1-R1-05: measures SQL statements emitted for a 25-event 10-project duplicate batch", async () => {
    const events = Array.from({ length: 25 }, (_, i) => ({
      source: "claude-code" as const,
      sourceEventId: `q-${RUN_ID}-${i}`,
      repoKey: `github.com/perf/proj-${RUN_ID}-${i % 10}`,
      workspacePath: `/tmp/q-${RUN_ID}-${i % 10}`,
      model: "claude-sonnet-4-6",
      occurredAt: "2026-12-01T05:00:00.000Z",
      inputTokens: 10,
      outputTokens: 5
    }));

    const makeReq = () =>
      new Request("http://localhost/api/usage/events/batch", {
        method: "POST",
        headers: { authorization: `Bearer ${rawToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device: { id: DEVICE_ID, name: "Query Probe Device", diagnostics: { agentFeatureVersion: 9 } },
          timezone: "UTC",
          events
        })
      }) as never;

    // Warm up projects & rows
    expect((await postUsageBatch(makeReq())).status).toBe(200);

    // Measure pure duplicate re-sync (unchanged timezone, unchanged device, unchanged projects, unchanged events)
    capturedQueries.length = 0;
    recording = true;
    const resp2 = await postUsageBatch(makeReq());
    recording = false;
    expect(resp2.status).toBe(200);

    const userUpdates = capturedQueries.filter((q) => q.includes('UPDATE "public"."User"'));
    const deviceWrites = capturedQueries.filter((q) => q.includes('INSERT INTO "public"."Device"') || q.includes('UPDATE "public"."Device"'));
    const tokenUpdates = capturedQueries.filter((q) => q.includes('UPDATE "public"."DeviceToken"'));
    const projectWrites = capturedQueries.filter((q) => q.includes('"Project"'));
    const authDeviceSelect = capturedQueries.filter((q) => q.includes('FROM "public"."Device"') && q.includes("SELECT"));

    console.log("S1-R1-05 captured SQL count for duplicate 25-event/10-project batch:", capturedQueries.length);
    console.log("  User UPDATEs:", userUpdates.length);
    console.log("  Device INSERT/UPDATEs:", deviceWrites.length);
    console.log("  DeviceToken UPDATEs:", tokenUpdates.length);
    console.log("  Project queries:", projectWrites.length);
    console.log("  Auth Device SELECTs:", authDeviceSelect.length);

    expect(userUpdates.length).toBeGreaterThanOrEqual(1);
    expect(deviceWrites.length).toBeGreaterThanOrEqual(1);
    expect(tokenUpdates.length).toBeGreaterThanOrEqual(1);
    expect(projectWrites.length).toBeGreaterThanOrEqual(10);
    expect(authDeviceSelect.length).toBeGreaterThanOrEqual(1);
  });
});
