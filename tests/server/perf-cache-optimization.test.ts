import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LATEST_AGENT_RELEASE } from "@/shared/agent-release-version";
import {
  getDashboardVersion,
  resetFreshCacheStore,
  setFreshCacheEnabledForTests
} from "@/server/fresh-cache";

const mocks = vi.hoisted(() => ({
  authDeviceToken: vi.fn(),
  revalidateTag: vi.fn(),
  findUniqueUser: vi.fn(),
  updateManyUsers: vi.fn(),
  findManyProjects: vi.fn(),
  findFirstEvent: vi.fn(),
  groupByEvents: vi.fn(),
  findManyDevices: vi.fn(),
  findManyPrices: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn()
}));

vi.mock("next/cache", () => ({
  revalidateTag: mocks.revalidateTag
}));

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authDeviceToken,
  forbidden: (msg: string) => Response.json({ error: msg }, { status: 403 }),
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
}));

vi.mock("@/server/db", () => ({
  prisma: {
    user: {
      findUnique: mocks.findUniqueUser,
      updateMany: mocks.updateManyUsers
    },
    project: {
      findMany: mocks.findManyProjects
    },
    usageEvent: {
      findFirst: mocks.findFirstEvent,
      groupBy: mocks.groupByEvents
    },
    device: {
      findMany: mocks.findManyDevices
    },
    modelPrice: {
      findMany: mocks.findManyPrices
    },
    $queryRaw: mocks.queryRaw,
    $transaction: mocks.transaction
  }
}));

import { getStoredUserTimezone, updateUserTimezoneIfValid } from "@/server/timezone";
import {
  getDailyByDevice,
  getDeviceSummary,
  getHomepageOverviewBundle
} from "@/server/summaries";
import { getQuotaLatest } from "@/server/quota";
import { POST as heartbeatPost } from "../../app/api/devices/heartbeat/route";
import { POST as enrollPost } from "../../app/api/devices/enroll/route";

describe("Server perf, Prisma singleton & heartbeat cache decoupling (F002)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFreshCacheStore();
    setFreshCacheEnabledForTests(true);
    mocks.findManyPrices.mockResolvedValue([]);
    mocks.findManyProjects.mockResolvedValue([]);
    mocks.findFirstEvent.mockResolvedValue(null);
    mocks.groupByEvents.mockResolvedValue([]);
    mocks.findManyDevices.mockResolvedValue([]);
    mocks.queryRaw.mockResolvedValue([]);
  });

  afterEach(() => {
    resetFreshCacheStore();
  });

  it("caches getStoredUserTimezone and invalidates synchronously only when updated", async () => {
    mocks.findUniqueUser.mockResolvedValueOnce({ timezone: "Asia/Shanghai" });
    expect(await getStoredUserTimezone("user-tz")).toBe("Asia/Shanghai");
    expect(await getStoredUserTimezone("user-tz")).toBe("Asia/Shanghai");
    expect(mocks.findUniqueUser).toHaveBeenCalledTimes(1);

    // Matching timezone update (count=0) keeps warm cache intact
    mocks.updateManyUsers.mockResolvedValueOnce({ count: 0 });
    await updateUserTimezoneIfValid("user-tz", "Asia/Shanghai");
    expect(await getStoredUserTimezone("user-tz")).toBe("Asia/Shanghai");
    expect(mocks.findUniqueUser).toHaveBeenCalledTimes(1);

    // Changed timezone (count=1) invalidates cache immediately
    mocks.updateManyUsers.mockResolvedValueOnce({ count: 1 });
    mocks.findUniqueUser.mockResolvedValueOnce({ timezone: "America/Los_Angeles" });
    await updateUserTimezoneIfValid("user-tz", "America/Los_Angeles");
    expect(await getStoredUserTimezone("user-tz")).toBe("America/Los_Angeles");
    expect(mocks.findUniqueUser).toHaveBeenCalledTimes(2);
  });

  it("routine unchanged-name heartbeat avoids UsageEvent/QuotaSnapshot re-scans while keeping getDeviceSummary live", async () => {
    let seenAt = new Date("2026-12-07T08:00:00.000Z");
    let devName = "Workstation";

    mocks.findManyDevices.mockImplementation(async () => [
      {
        id: "dev-1",
        name: devName,
        platform: "darwin",
        hostname: "mac.local",
        lastSeenAt: seenAt,
        lastSyncAt: seenAt,
        agentVersion: "abc1234",
        agentReleaseVersion: LATEST_AGENT_RELEASE.version,
        agentFeatureVersion: 9,
        queueDepth: 0,
        lastError: null,
        lastErrorAt: null,
        lastSyncStatus: "success",
        lastHarnessSyncAt: null,
        harnessSyncStatus: null,
        harnessDiagnostics: null
      }
    ]);
    mocks.groupByEvents.mockResolvedValue([
      {
        deviceId: "dev-1",
        model: "claude-sonnet-4-6",
        _sum: {
          totalTokens: 1_000_000,
          inputTokens: 800_000,
          outputTokens: 200_000,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningOutputTokens: 0
        },
        _count: 5,
        _max: { occurredAt: new Date("2026-12-07T07:50:00.000Z") }
      }
    ]);
    mocks.queryRaw.mockImplementation(async (sql: unknown) => {
      const text = Array.isArray(sql)
        ? sql.join(" ")
        : Array.isArray((sql as { strings?: string[] })?.strings)
          ? (sql as { strings: string[] }).strings.join(" ")
          : "";
      if (text.includes("QuotaLatest") || text.includes("QuotaSnapshot")) {
        return [
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_primary",
            utilization: "0.2000",
            usedRaw: 20n,
            limitRaw: 100n,
            unit: "percent",
            resetsAt: new Date("2026-12-07T12:00:00.000Z"),
            capturedAt: new Date("2026-12-07T08:00:00.000Z"),
            capturedBy: "dev-1",
            deviceName: devName,
            rawJson: {}
          }
        ];
      }
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }).format(new Date());
      return [
        {
          date: today,
          deviceId: "dev-1",
          model: "claude-sonnet-4-6",
          input: 800_000n,
          cached: 0n,
          cwrite: 0n,
          output: 200_000n
        }
      ];
    });

    // Cold reads
    const s1 = await getDeviceSummary("user-1", "all");
    const d1 = await getDailyByDevice("user-1", "7d", "Asia/Shanghai");
    const q1 = await getQuotaLatest("user-1");
    expect(s1[0].name).toBe("Workstation");
    expect(d1.series[0].name).toBe("Workstation");
    expect(q1.byProvider["codex-chatgpt"].capturedBy?.name).toBe("Workstation");
    expect(mocks.groupByEvents).toHaveBeenCalledTimes(1);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2); // 1 dailyByDevice + 1 quotaLatest

    // Routine heartbeat (same name)
    seenAt = new Date("2026-12-07T08:05:00.000Z");
    mocks.authDeviceToken.mockResolvedValueOnce({ id: "tok-1", userId: "user-1", deviceId: "dev-1", prefix: "dtok" });
    mocks.transaction.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        device: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue({
            name: "Workstation",
            agentReleaseVersion: LATEST_AGENT_RELEASE.version,
            agentFeatureVersion: 9
          }),
          update: vi.fn().mockResolvedValue({})
        },
        deviceToken: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) }
      })
    );
    const vBefore = getDashboardVersion("user-1");
    const hb1 = await heartbeatPost(
      new NextRequest("http://localhost/api/devices/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          device: {
            id: "dev-1",
            name: "Workstation",
            diagnostics: { agentReleaseVersion: LATEST_AGENT_RELEASE.version, agentFeatureVersion: 9 }
          }
        })
      })
    );
    expect(hb1.status).toBe(200);
    // Preserves 6-segment dashboard version shape
    expect(getDashboardVersion("user-1").split(":")).toHaveLength(6);
    expect(getDashboardVersion("user-1")).not.toBe(vBefore);

    // Re-read after routine heartbeat: Device metadata is live, UsageEvent/QuotaSnapshot scans stay at 0 new calls!
    const s2 = await getDeviceSummary("user-1", "all");
    await getDailyByDevice("user-1", "7d", "Asia/Shanghai");
    await getQuotaLatest("user-1");
    expect(s2[0].lastSeenAt).toBe(seenAt.toISOString());
    expect(mocks.findManyDevices).toHaveBeenCalledTimes(3);
    expect(mocks.groupByEvents).toHaveBeenCalledTimes(1); // STILL 1!
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2); // STILL 2!

    // Renamed heartbeat -> invalidates deviceNames so dailyByDevice & quotaLatest pick up new name
    devName = "Workstation-Renamed";
    mocks.authDeviceToken.mockResolvedValueOnce({ id: "tok-1", userId: "user-1", deviceId: "dev-1", prefix: "dtok" });
    mocks.transaction.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        device: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue({
            name: "Workstation",
            agentReleaseVersion: LATEST_AGENT_RELEASE.version,
            agentFeatureVersion: 9
          }),
          update: vi.fn().mockResolvedValue({})
        },
        deviceToken: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) }
      })
    );
    await heartbeatPost(
      new NextRequest("http://localhost/api/devices/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          device: {
            id: "dev-1",
            name: "Workstation-Renamed",
            diagnostics: { agentReleaseVersion: LATEST_AGENT_RELEASE.version, agentFeatureVersion: 9 }
          }
        })
      })
    );
    const d3 = await getDailyByDevice("user-1", "7d", "Asia/Shanghai");
    const q3 = await getQuotaLatest("user-1");
    expect(d3.series[0].name).toBe("Workstation-Renamed");
    expect(q3.byProvider["codex-chatgpt"].capturedBy?.name).toBe("Workstation-Renamed");
    expect(mocks.queryRaw).toHaveBeenCalledTimes(4);

    // Enroll -> also invalidates deviceNames
    mocks.transaction.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        enrollmentToken: {
          findUnique: vi.fn().mockResolvedValue({
            id: "etok-1",
            userId: "user-1",
            usedAt: null,
            expiresAt: new Date(Date.now() + 60_000)
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 })
        },
        device: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockResolvedValue({ id: "dev-2", userId: "user-1", name: "Laptop-2" })
        },
        deviceToken: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          create: vi.fn().mockResolvedValue({})
        }
      })
    );
    const enrollRes = await enrollPost(
      new NextRequest("http://localhost/api/devices/enroll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enrollToken: "etok_1", device: { id: "dev-2", name: "Laptop-2" } })
      })
    );
    expect(enrollRes.status).toBe(200);
    await getDailyByDevice("user-1", "7d", "Asia/Shanghai");
    expect(mocks.queryRaw).toHaveBeenCalledTimes(5);
  });

  it("persists PrismaClient unconditionally on globalThis via Symbol.for", () => {
    const dbSrc = readFileSync(resolve(process.cwd(), "src/server/db.ts"), "utf8");
    expect(dbSrc).toContain('Symbol.for("@tokenizer/prisma")');
    expect(dbSrc).not.toMatch(/NODE_ENV\s*!==\s*"production"[\s\S]*globalForPrisma/);
  });

  it("getHomepageOverviewBundle executes 1 GROUPING SETS scan and matches summary/projects/devices/sources/models parity", async () => {
    mocks.findManyProjects.mockResolvedValueOnce([
      { id: "p-git", name: "tokenizer", workspacePath: "/work/tokenizer", repoKey: "gh/tokenizer", repoRemote: null },
      { id: "p-unk", name: "Unknown Project", workspacePath: null, repoKey: null, repoRemote: null }
    ]);
    mocks.findManyDevices.mockResolvedValueOnce([
      {
        id: "dev-1",
        name: "Mac",
        platform: "darwin",
        hostname: "mac.local",
        lastSeenAt: new Date("2026-12-07T08:00:00Z"),
        lastSyncAt: null,
        agentVersion: null,
        agentReleaseVersion: LATEST_AGENT_RELEASE.version,
        agentFeatureVersion: 9,
        queueDepth: 0,
        lastError: null,
        lastErrorAt: null,
        lastSyncStatus: "success",
        lastHarnessSyncAt: null,
        harnessSyncStatus: null,
        harnessDiagnostics: null
      }
    ]);
    const latestTs = new Date("2026-12-07T08:15:20.000Z");
    mocks.findFirstEvent.mockResolvedValueOnce({ occurredAt: latestTs });
    mocks.queryRaw.mockResolvedValueOnce([
      // mask 7: ("model")
      {
        groupingMask: 7,
        model: "claude-sonnet-4-6",
        projectId: null,
        deviceId: null,
        source: null,
        events: 3n,
        totalTokens: 1_500_000n,
        inputTokens: 1_200_000n,
        outputTokens: 100_000n,
        cachedInputTokens: 200_000n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 5_000n,
        fallbackEvents: 1n,
        maxOccurredAt: latestTs
      },
      {
        groupingMask: 7,
        model: null,
        projectId: null,
        deviceId: null,
        source: null,
        events: 1n,
        totalTokens: 10_000n,
        inputTokens: 8_000n,
        outputTokens: 2_000n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        maxOccurredAt: latestTs
      },
      // mask 3: ("projectId", "model")
      {
        groupingMask: 3,
        model: "claude-sonnet-4-6",
        projectId: "p-git",
        deviceId: null,
        source: null,
        events: 3n,
        totalTokens: 1_500_000n,
        inputTokens: 1_200_000n,
        outputTokens: 100_000n,
        cachedInputTokens: 200_000n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        maxOccurredAt: latestTs
      },
      {
        groupingMask: 3,
        model: null,
        projectId: "p-unk",
        deviceId: null,
        source: null,
        events: 1n,
        totalTokens: 10_000n,
        inputTokens: 8_000n,
        outputTokens: 2_000n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        maxOccurredAt: latestTs
      },
      // mask 5: ("deviceId", "model")
      {
        groupingMask: 5,
        model: "claude-sonnet-4-6",
        projectId: null,
        deviceId: "dev-1",
        source: null,
        events: 4n,
        totalTokens: 1_510_000n,
        inputTokens: 1_208_000n,
        outputTokens: 102_000n,
        cachedInputTokens: 200_000n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 5_000n,
        fallbackEvents: 0n,
        maxOccurredAt: latestTs
      },
      // mask 6: ("source", "model")
      {
        groupingMask: 6,
        model: "claude-sonnet-4-6",
        projectId: null,
        deviceId: null,
        source: "claude-code",
        events: 4n,
        totalTokens: 1_510_000n,
        inputTokens: 1_208_000n,
        outputTokens: 102_000n,
        cachedInputTokens: 200_000n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        maxOccurredAt: latestTs
      }
    ]);

    const bundle = await getHomepageOverviewBundle("user-1", "all");
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.findFirstEvent).toHaveBeenCalledTimes(1);
    expect(mocks.groupByEvents).not.toHaveBeenCalled();

    expect(bundle.summary).toMatchObject({
      totalTokens: 1_510_000,
      billableTokens: 1_110_000,
      eventCount: 4,
      projectCount: 2,
      deviceCount: 1,
      fallbackEvents: 1,
      unknownProjectTokens: 10_000,
      unknownProjectBillable: 10_000,
      unknownModelTokens: 10_000,
      unknownModelBillable: 10_000,
      lastEventAt: latestTs.toISOString()
    });
    expect(bundle.projectsAll).toHaveLength(2);
    expect(bundle.projectsGitOnly.map((p) => p.projectId)).toEqual(["p-git"]);
    expect(bundle.devices[0]).toMatchObject({ deviceId: "dev-1", name: "Mac", events: 4 });
    expect(bundle.sources[0]).toMatchObject({ name: "claude-code", events: 4 });
    expect(bundle.models.map((m) => m.name)).toEqual(["claude-sonnet-4-6", "unknown"]);
  });
});
