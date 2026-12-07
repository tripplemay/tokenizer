import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { LATEST_AGENT_RELEASE } from "@/shared/agent-release-version";
import {
  getDashboardVersion,
  invalidateModelPricesCache,
  invalidateUserDevicesCache,
  invalidateUserQuotaCache,
  invalidateUserUsageCache,
  resetFreshCacheStore,
  setFreshCacheEnabledForTests
} from "@/server/fresh-cache";

const mocks = vi.hoisted(() => ({
  authDeviceToken: vi.fn(),
  authorizeAdmin: vi.fn(),
  revalidateTag: vi.fn(),
  detectAndTrack: vi.fn(),
  resolveReview: vi.fn(),
  triggerLookup: vi.fn(),
  findManyProjects: vi.fn(),
  findFirstEvent: vi.fn(),
  queryRaw: vi.fn(),
  groupBy: vi.fn(),
  findManyDevices: vi.fn(),
  findManyPrices: vi.fn(),
  upsertDevice: vi.fn(),
  upsertProject: vi.fn(),
  updateDeviceToken: vi.fn(),
  createManyEvents: vi.fn(),
  createManyQuota: vi.fn(),
  findUniquePrice: vi.fn(),
  updatePrice: vi.fn(),
  transaction: vi.fn()
}));

vi.mock("next/cache", () => ({ revalidateTag: mocks.revalidateTag }));
vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authDeviceToken,
  forbidden: (msg: string) => Response.json({ error: msg }, { status: 403 }),
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
}));
vi.mock("@/server/admin-auth", () => ({ authorizeAdminRequest: mocks.authorizeAdmin }));
vi.mock("@/server/pricing/detect", () => ({ detectAndTrackUnpricedModels: mocks.detectAndTrack }));
vi.mock("@/server/pricing/review", () => ({
  REVIEW_ACTIONS: ["approve", "reject", "ignore", "relookup"],
  resolveReviewTransition: mocks.resolveReview
}));
vi.mock("@/server/pricing/trigger", () => ({ maybeTriggerPriceLookup: mocks.triggerLookup }));
vi.mock("@/server/db", () => ({
  prisma: {
    project: { findMany: mocks.findManyProjects, upsert: mocks.upsertProject },
    usageEvent: {
      findFirst: mocks.findFirstEvent,
      groupBy: mocks.groupBy,
      createMany: mocks.createManyEvents,
      findMany: vi.fn()
    },
    device: { findMany: mocks.findManyDevices, upsert: mocks.upsertDevice },
    deviceToken: { update: mocks.updateDeviceToken },
    modelPrice: {
      findMany: mocks.findManyPrices,
      findUnique: mocks.findUniquePrice,
      update: mocks.updatePrice
    },
    quotaSnapshot: { createMany: mocks.createManyQuota },
    $queryRaw: mocks.queryRaw,
    $transaction: mocks.transaction
  }
}));

import { ingestUsageEvents } from "@/server/ingest";
import { getSummary } from "@/server/summaries";
import { getQuotaLatest } from "@/server/quota";
import { getEffectivePrices } from "@/server/model-prices";
import { getCachedAgentUpdateSummary } from "@/server/agent-version";
import { POST as quotaBatchPost } from "../../app/api/quota/snapshots/batch/route";
import { POST as reviewPost } from "../../app/api/admin/pricing/review/route";

describe("migrated server caches + write-through invalidation wiring (F002)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFreshCacheStore();
    setFreshCacheEnabledForTests(true);
    mocks.detectAndTrack.mockResolvedValue([]);
    mocks.findManyPrices.mockResolvedValue([]);
    mocks.findManyProjects.mockResolvedValue([]);
    mocks.findManyDevices.mockResolvedValue([]);
    mocks.upsertDevice.mockResolvedValue({ id: "dev-1", userId: "user-1", name: "Mac" });
    mocks.upsertProject.mockResolvedValue({ id: "proj-1", userId: "user-1", name: "repo" });
    mocks.updateDeviceToken.mockResolvedValue({});
  });

  afterEach(() => {
    resetFreshCacheStore();
  });

  it("getSummary serves fresh on 1st read across 3 consecutive ingestUsageEvents writes (zero SWR)", async () => {
    const timestamps = [
      new Date("2026-12-07T07:00:00.000Z"),
      new Date("2026-12-07T07:10:00.000Z"),
      new Date("2026-12-07T07:20:00.000Z"),
      new Date("2026-12-07T07:30:00.000Z")
    ];
    let step = 0;

    mocks.queryRaw.mockImplementation(async () => [
      {
        groupingMask: 3,
        model: "gpt-5",
        projectId: null,
        deviceId: null,
        events: BigInt(100 + step),
        totalTokens: BigInt(1000 * (step + 1)),
        inputTokens: BigInt(600 * (step + 1)),
        outputTokens: BigInt(400 * (step + 1)),
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        unknownProjectTotal: 0n,
        unknownProjectInput: 0n,
        unknownProjectOutput: 0n,
        unknownProjectCached: 0n
      }
    ]);
    mocks.findFirstEvent.mockImplementation(async () => ({ occurredAt: timestamps[step] }));

    const r0 = await getSummary("user-1", "all");
    expect(r0.lastEventAt).toBe(timestamps[0].toISOString());
    expect(r0.eventCount).toBe(100);
    // Repeated read hits fresh-cache without re-querying DB.
    expect((await getSummary("user-1", "all")).eventCount).toBe(100);
    expect(mocks.findFirstEvent).toHaveBeenCalledTimes(1);

    for (const nextStep of [1, 2, 3]) {
      step = nextStep;
      mocks.createManyEvents.mockResolvedValueOnce({ count: 1 });
      await ingestUsageEvents(
        [
          {
            source: "codex",
            sourceEventId: `ev-${nextStep}`,
            occurredAt: timestamps[nextStep].toISOString(),
            inputTokens: 10,
            outputTokens: 5,
            model: "gpt-5"
          }
        ],
        { id: "dev-1", name: "Mac" },
        "tok-1",
        "user-1"
      );

      // Immediately after ingest, FIRST read sees fresh timestamp (no 2x-4x refresh needed!).
      const fresh = await getSummary("user-1", "all");
      expect(fresh.lastEventAt).toBe(timestamps[nextStep].toISOString());
      expect(fresh.eventCount).toBe(100 + nextStep);
    }
  });

  it("getQuotaLatest invalidates synchronously on POST /api/quota/snapshots/batch", async () => {
    let util = "0.1000";
    mocks.queryRaw.mockImplementation(async () => [
      {
        provider: "codex-chatgpt",
        accountKey: "acct-1",
        windowKey: "rate_limit_primary",
        utilization: util,
        usedRaw: 10n,
        limitRaw: 100n,
        unit: "tokens",
        resetsAt: new Date("2026-12-08T00:00:00.000Z"),
        capturedAt: new Date("2026-12-07T07:40:00.000Z"),
        capturedBy: "dev-1",
        deviceName: "Mac",
        rawJson: {}
      }
    ]);

    const initial = await getQuotaLatest("user-1");
    expect(initial.byProvider["codex-chatgpt"].windows[0].utilization).toBe(0.1);

    // Cached hit
    util = "0.5500";
    expect((await getQuotaLatest("user-1")).byProvider["codex-chatgpt"].windows[0].utilization).toBe(0.1);

    // Batch write invalidates quota immediately
    mocks.authDeviceToken.mockResolvedValueOnce({ id: "tok-1", userId: "user-1", deviceId: "dev-1" });
    mocks.createManyQuota.mockResolvedValueOnce({ count: 1 });
    const res = await quotaBatchPost(
      new NextRequest("http://localhost/api/quota/snapshots/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          snapshots: [{ provider: "codex-chatgpt", accountKey: "acct-1", windowKey: "rate_limit_primary", utilization: 0.55 }]
        })
      })
    );
    expect(res.status).toBe(200);
    expect((await getQuotaLatest("user-1")).byProvider["codex-chatgpt"].windows[0].utilization).toBe(0.55);
  });

  it("getEffectivePrices invalidates cleanly across repeated POST /api/admin/pricing/review calls", async () => {
    let overlayInput = "2.5";
    mocks.findManyPrices.mockImplementation(async () => [
      { modelKey: "custom-model", input: overlayInput, cacheRead: "0.25", cacheWrite: "2.5", output: "10" }
    ]);

    expect((await getEffectivePrices())["custom-model"]?.input).toBe(2.5);

    for (const nextPrice of ["3.0", "4.0"]) {
      overlayInput = nextPrice;
      mocks.authorizeAdmin.mockResolvedValueOnce({ ok: true, userId: "admin-1" });
      mocks.findUniquePrice.mockResolvedValueOnce({ modelKey: "custom-model", input: "2.5", output: "10", pricedAt: null });
      mocks.resolveReview.mockReturnValueOnce({ ok: true, data: { status: "approved", input: Number(nextPrice), output: 10 } });
      mocks.updatePrice.mockResolvedValueOnce({ status: "approved" });

      const res = await reviewPost(
        new NextRequest("http://localhost/api/admin/pricing/review", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelKey: "custom-model", action: "approve" })
        })
      );
      expect(res.status).toBe(200);
      expect((await getEffectivePrices())["custom-model"]?.input).toBe(Number(nextPrice));
    }
    expect(mocks.revalidateTag).toHaveBeenCalledTimes(2);
  });

  it("getCachedAgentUpdateSummary invalidates via device or agent-update epoch", async () => {
    let outdated = 0;
    mocks.findManyDevices.mockImplementation(async () =>
      outdated === 0
        ? [{ agentFeatureVersion: 9, agentReleaseVersion: LATEST_AGENT_RELEASE.version }]
        : [{ agentFeatureVersion: 8, agentReleaseVersion: "1.5.0" }]
    );

    expect((await getCachedAgentUpdateSummary("user-1")).outdatedCount).toBe(0);
    outdated = 1;
    invalidateUserDevicesCache("user-1");
    expect((await getCachedAgentUpdateSummary("user-1")).outdatedCount).toBe(1);

    const v0 = getDashboardVersion("user-1");
    invalidateUserUsageCache("user-1");
    invalidateUserQuotaCache("user-1");
    invalidateModelPricesCache();
    expect(getDashboardVersion("user-1")).not.toBe(v0);
  });
});
