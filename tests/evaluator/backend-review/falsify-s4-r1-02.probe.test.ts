import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  scheduledAfter: [] as Array<() => Promise<void> | void>,
  authSession: { user: { id: "review-falsify-admin", role: "admin", email: "admin@review.local" } } as unknown,
  revalidateTag: vi.fn()
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (fn: () => Promise<void> | void) => {
      state.scheduledAfter.push(fn);
    }
  };
});

vi.mock("next/cache", () => ({
  revalidateTag: state.revalidateTag,
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn
}));

vi.mock("@/auth", () => ({
  auth: async () => state.authSession
}));

import { prisma } from "@/server/db";
import { runPriceLookups } from "@/server/pricing/lookup";
import { REPROCESSABLE_STATUSES } from "@/shared/model-price";
import { POST as scanPost } from "../../../app/api/admin/pricing/scan/route";

const RUN_TAG = `review-falsify-s4-r1-02-${randomUUID().slice(0, 8)}`;

const createdUsers: string[] = [];
const createdDevices: string[] = [];
const createdModels: string[] = [];

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsify S4-R1-02: pricing/scan retry behavior", () => {
  beforeEach(() => {
    state.scheduledAfter = [];
    state.revalidateTag.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    if (createdModels.length > 0) {
      await prisma.modelPrice.deleteMany({ where: { modelKey: { in: createdModels } } });
    }
    if (createdDevices.length > 0) {
      await prisma.usageEvent.deleteMany({ where: { deviceId: { in: createdDevices } } });
      await prisma.deviceToken.deleteMany({ where: { deviceId: { in: createdDevices } } });
      await prisma.device.deleteMany({ where: { id: { in: createdDevices } } });
    }
    if (createdUsers.length > 0) {
      await prisma.project.deleteMany({ where: { userId: { in: createdUsers } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUsers } } });
    }
    await prisma.$disconnect();
  });

  it("reproduces S4-R1-02 even when UsageEvent rows exist for failed/detected models, while runPriceLookups itself accepts REPROCESSABLE_STATUSES", async () => {
    vi.stubEnv("PRICING_AUTO_ENABLED", "1");

    const userId = `${RUN_TAG}-user`;
    const deviceId = `${RUN_TAG}-dev`;
    const tokId = `${RUN_TAG}-tok`;
    const failedKey = `${RUN_TAG}-failed-with-usage`;
    const detectedKey = `${RUN_TAG}-detected-with-usage`;
    createdUsers.push(userId);
    createdDevices.push(deviceId);
    createdModels.push(failedKey, detectedKey);

    await prisma.user.create({ data: { id: userId, email: `${userId}@example.com` } });
    await prisma.device.create({ data: { id: deviceId, userId, name: "FalsifyBox" } });
    await prisma.deviceToken.create({
      data: { id: tokId, userId, deviceId, tokenHash: `hash-${tokId}`, prefix: "dtok_fal" }
    });

    await prisma.usageEvent.createMany({
      data: [
        {
          userId,
          deviceId,
          source: "claude-code",
          sourceEventId: `${RUN_TAG}-evt-1`,
          model: failedKey,
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          occurredAt: new Date("2026-12-01T00:00:00.000Z")
        },
        {
          userId,
          deviceId,
          source: "claude-code",
          sourceEventId: `${RUN_TAG}-evt-2`,
          model: detectedKey,
          inputTokens: 200,
          outputTokens: 80,
          totalTokens: 280,
          occurredAt: new Date("2026-12-01T00:01:00.000Z")
        }
      ]
    });

    await prisma.modelPrice.createMany({
      data: [
        { modelKey: failedKey, status: "failed", notes: "transient failure" },
        { modelKey: detectedKey, status: "detected" }
      ]
    });

    // 1. Call POST /api/admin/pricing/scan (dryRun: false)
    const req = new NextRequest("http://localhost/api/admin/pricing/scan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false })
    });
    const res = await scanPost(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    // Even with active UsageEvent rows and PRICING_AUTO_ENABLED=1, scan ignores both keys.
    expect(json.summary.newKeys).not.toContain(failedKey);
    expect(json.summary.newKeys).not.toContain(detectedKey);
    expect(json.summary.toDetect).toBe(0);
    expect(state.scheduledAfter).toHaveLength(0);

    // 2. Verify runPriceLookups() DOES support retrying both REPROCESSABLE_STATUSES if passed!
    expect(REPROCESSABLE_STATUSES).toEqual(["detected", "failed"]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes("githubusercontent")) {
          return new Response(
            JSON.stringify({
              [failedKey]: {
                input_cost_per_token: 0.000001,
                output_cost_per_token: 0.000002,
                cache_read_input_token_cost: 0.0000001,
                cache_creation_input_token_cost: 0.00000125
              },
              [detectedKey]: {
                input_cost_per_token: 0.000003,
                output_cost_per_token: 0.000015,
                cache_read_input_token_cost: 0.0000003,
                cache_creation_input_token_cost: 0.00000375
              }
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      })
    );

    await runPriceLookups([failedKey, detectedKey]);

    const rows = await prisma.modelPrice.findMany({
      where: { modelKey: { in: [failedKey, detectedKey] } },
      orderBy: { modelKey: "asc" }
    });
    expect(rows.map((r) => [r.modelKey, r.status])).toEqual([
      [detectedKey, "auto_applied"],
      [failedKey, "auto_applied"]
    ]);
  });

  it("confirms dryRun scan on seeded DB also reports toDetect=0 despite 7 detected and 4 failed ModelPrice rows", async () => {
    const seedReprocessable = await prisma.modelPrice.count({
      where: { status: { in: REPROCESSABLE_STATUSES } }
    });
    expect(seedReprocessable).toBeGreaterThanOrEqual(11);

    const req = new NextRequest("http://localhost/api/admin/pricing/scan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true })
    });
    const res = await scanPost(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.dryRun).toBe(true);
    expect(json.summary.toDetect).toBe(0);
    expect(json.summary.newKeys).toEqual([]);
  });
});
