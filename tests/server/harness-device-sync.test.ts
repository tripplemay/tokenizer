import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    $queryRaw: vi.fn(),
    project: { findMany: vi.fn() },
    device: { findMany: vi.fn(), findFirst: vi.fn() },
    usageEvent: {
      groupBy: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
  },
  getEffectivePrices: vi.fn(),
}));

vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/model-prices", () => ({ getEffectivePrices: mocks.getEffectivePrices }));
vi.mock("next/cache", () => ({
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
}));

import {
  getDeviceDetail,
  getDeviceSummary,
  getHomepageOverviewBundle,
} from "../../src/server/summaries";

describe("HarnessDeviceSync read-site cutover and frozen summary shape (BL-DEVICE-DECOUPLE F003)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getEffectivePrices.mockResolvedValue({});
    mocks.prisma.project.findMany.mockResolvedValue([]);
    mocks.prisma.device.findMany.mockResolvedValue([]);
    mocks.prisma.device.findFirst.mockResolvedValue(null);
    mocks.prisma.usageEvent.findFirst.mockResolvedValue(null);
    mocks.prisma.usageEvent.findMany.mockResolvedValue([]);
    mocks.prisma.usageEvent.groupBy.mockResolvedValue([]);
    mocks.prisma.$queryRaw.mockResolvedValue([]);
  });

  it("reads device.harnessSync and preserves legacy output keys in getDeviceSummary & getHomepageOverviewBundle", async () => {
    const attemptedAt = new Date("2026-12-09T00:15:00.000Z");
    const diagnostics = {
      reported: 3,
      failed: 1,
      relayed: 2,
      modeIntents: 1,
      issues: [{ operation: "report", project: "tokenizer", code: "http_500", retryable: true }],
    };

    mocks.prisma.device.findMany.mockResolvedValue([
      {
        id: "dev-synced",
        userId: "user-1",
        name: "Synced Workstation",
        hostname: "ws.local",
        platform: "darwin",
        lastSeenAt: new Date("2026-12-09T00:15:00.000Z"),
        lastSyncAt: null,
        agentVersion: "abc123",
        agentReleaseVersion: "1.6.0",
        agentFeatureVersion: 9,
        queueDepth: 0,
        lastError: null,
        lastErrorAt: null,
        lastSyncStatus: "success",
        harnessSync: {
          deviceId: "dev-synced",
          userId: "user-1",
          attemptedAt,
          status: "degraded",
          diagnostics,
        },
      },
      {
        id: "dev-unsynced",
        userId: "user-1",
        name: "Fresh Laptop",
        hostname: "laptop.local",
        platform: "linux",
        lastSeenAt: new Date("2026-12-09T00:10:00.000Z"),
        lastSyncAt: null,
        agentVersion: null,
        agentReleaseVersion: null,
        agentFeatureVersion: null,
        queueDepth: null,
        lastError: null,
        lastErrorAt: null,
        lastSyncStatus: null,
        harnessSync: null,
      },
    ]);

    const summaryRows = await getDeviceSummary("user-1", "all");
    expect(mocks.prisma.device.findMany).toHaveBeenCalledWith({
      where: { userId: "user-1" },
      include: { harnessSync: true },
    });

    const synced = summaryRows.find((d) => d.deviceId === "dev-synced");
    expect(synced).toMatchObject({
      deviceId: "dev-synced",
      lastHarnessSyncAt: "2026-12-09T00:15:00.000Z",
      harnessSyncStatus: "degraded",
      harnessDiagnostics: diagnostics,
    });

    const unsynced = summaryRows.find((d) => d.deviceId === "dev-unsynced");
    expect(unsynced).toMatchObject({
      deviceId: "dev-unsynced",
      lastHarnessSyncAt: null,
      harnessSyncStatus: null,
      harnessDiagnostics: null,
    });

    const bundle = await getHomepageOverviewBundle("user-1", "all");
    expect(bundle.devices).toEqual(summaryRows);
  });

  it("includes harnessSync in getDeviceDetail", async () => {
    const attemptedAt = new Date("2026-12-09T00:20:00.000Z");
    mocks.prisma.device.findFirst.mockResolvedValueOnce({
      id: "dev-1",
      userId: "user-1",
      name: "Workstation",
      harnessSync: {
        deviceId: "dev-1",
        userId: "user-1",
        attemptedAt,
        status: "success",
        diagnostics: { reported: 1, failed: 0, relayed: 0, modeIntents: 0, issues: [] },
      },
    });

    const detail = await getDeviceDetail("user-1", "dev-1", "all");
    expect(mocks.prisma.device.findFirst).toHaveBeenCalledWith({
      where: { id: "dev-1", userId: "user-1" },
      include: { harnessSync: true },
    });
    expect(detail.device?.harnessSync).toMatchObject({
      attemptedAt,
      status: "success",
    });
  });
});
