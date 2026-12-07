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
      aggregate: vi.fn(),
      count: vi.fn()
    }
  },
  getEffectivePrices: vi.fn()
}));

vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/model-prices", () => ({ getEffectivePrices: mocks.getEffectivePrices }));
vi.mock("next/cache", () => ({
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn
}));

import {
  getBreakdown,
  getDailyBySource,
  getDailyCost,
  getDailyForModel,
  getDailySummary,
  getDeviceDetail,
  getDeviceSummary,
  getHomepageDailyBundle,
  getModelDetail,
  getProjectDetail,
  getSummary,
  isWholeHourTimezone
} from "../../src/server/summaries";

const PRICES = {
  "claude-sonnet-4-6": { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "gpt-5.6-sol": { input: 2, cacheRead: 0.5, cacheWrite: 2.5, output: 8 }
};

function countUsageEventQueries(): number {
  return (
    mocks.prisma.$queryRaw.mock.calls.length +
    mocks.prisma.usageEvent.groupBy.mock.calls.length +
    mocks.prisma.usageEvent.findFirst.mock.calls.length +
    mocks.prisma.usageEvent.findMany.mock.calls.length +
    mocks.prisma.usageEvent.aggregate.mock.calls.length +
    mocks.prisma.usageEvent.count.mock.calls.length
  );
}

describe("summaries.ts F003 single-pass query budgets and parity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getEffectivePrices.mockResolvedValue(PRICES);
    mocks.prisma.project.findMany.mockResolvedValue([]);
    mocks.prisma.device.findMany.mockResolvedValue([]);
    mocks.prisma.device.findFirst.mockResolvedValue({ id: "dev-1", userId: "u1", name: "MacBook" });
    mocks.prisma.usageEvent.findFirst.mockResolvedValue(null);
    mocks.prisma.usageEvent.findMany.mockResolvedValue([]);
    mocks.prisma.usageEvent.groupBy.mockResolvedValue([]);
    mocks.prisma.$queryRaw.mockResolvedValue([]);
  });

  it("executes 1 UsageEvent query for getBreakdown('model') without duplicate GROUP BY model, model", async () => {
    mocks.prisma.usageEvent.groupBy.mockResolvedValueOnce([
      {
        model: "claude-sonnet-4-6",
        _sum: { totalTokens: 1_500_000, inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 400_000, cacheWriteTokens: 0 },
        _count: 10
      },
      {
        model: null,
        _sum: { totalTokens: 500, inputTokens: 400, outputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0 },
        _count: 2
      }
    ]);

    const res = await getBreakdown("u1", "model", "all");
    expect(countUsageEventQueries()).toBe(1);
    expect(mocks.prisma.usageEvent.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ["model"], take: 20 })
    );
    expect(res).toHaveLength(2);
    expect(res[0]).toMatchObject({
      name: "claude-sonnet-4-6",
      billableTokens: 700_000,
      events: 10
    });
    expect(res[0].cost).toBeCloseTo(1.8 + 0.12 + 1.5, 6);
    expect(res[1]).toMatchObject({ name: "unknown", cost: 0, events: 2 });
  });

  it("executes 1 UsageEvent query for getBreakdown('source') and rolls up across models", async () => {
    mocks.prisma.usageEvent.groupBy.mockResolvedValueOnce([
      {
        source: "codex",
        model: "gpt-5.6-sol",
        _sum: { totalTokens: 1_000_000, inputTokens: 800_000, outputTokens: 200_000, cachedInputTokens: 0, cacheWriteTokens: 0 },
        _count: 4
      },
      {
        source: "codex",
        model: "unpriced-m",
        _sum: { totalTokens: 50_000, inputTokens: 40_000, outputTokens: 10_000, cachedInputTokens: 0, cacheWriteTokens: 0 },
        _count: 1
      },
      {
        source: "claude-code",
        model: "claude-sonnet-4-6",
        _sum: { totalTokens: 2_000_000, inputTokens: 1_500_000, outputTokens: 100_000, cachedInputTokens: 500_000, cacheWriteTokens: 0 },
        _count: 8
      }
    ]);

    const res = await getBreakdown("u1", "source", "30d");
    expect(countUsageEventQueries()).toBe(1);
    expect(res.map((r) => r.name)).toEqual(["claude-code", "codex"]);
    expect(res[1].events).toBe(5);
    expect(res[1].totalTokens).toBe(1_050_000);
    expect(res[1].cost).toBeCloseTo(1.6 + 1.6, 6);
  });

  it("executes 1 UsageEvent query in getDeviceSummary and preserves totalTokens DESC order (B-63)", async () => {
    mocks.prisma.device.findMany.mockResolvedValueOnce([
      { id: "dev-small", name: "Small", lastSeenAt: new Date("2026-12-01T00:00:00Z"), lastSyncAt: null, hostname: null, platform: "darwin", agentVersion: null, agentReleaseVersion: null, agentFeatureVersion: null, queueDepth: null, lastError: null, lastErrorAt: null, lastSyncStatus: null, lastHarnessSyncAt: null, harnessSyncStatus: null, harnessDiagnostics: null },
      { id: "dev-big", name: "Big", lastSeenAt: new Date("2026-12-01T00:00:00Z"), lastSyncAt: null, hostname: null, platform: "linux", agentVersion: null, agentReleaseVersion: null, agentFeatureVersion: null, queueDepth: null, lastError: null, lastErrorAt: null, lastSyncStatus: null, lastHarnessSyncAt: null, harnessSyncStatus: null, harnessDiagnostics: null }
    ]);
    mocks.prisma.usageEvent.groupBy.mockResolvedValueOnce([
      {
        deviceId: "dev-small",
        model: "gpt-5.6-sol",
        _sum: { totalTokens: 150, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningOutputTokens: 0 },
        _count: 1,
        _max: { occurredAt: new Date("2026-12-01T00:00:00Z") }
      },
      {
        deviceId: "dev-big",
        model: "gpt-5.6-sol",
        _sum: { totalTokens: 15_000, inputTokens: 10_000, outputTokens: 5_000, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningOutputTokens: 0 },
        _count: 3,
        _max: { occurredAt: new Date("2026-12-02T00:00:00Z") }
      }
    ]);

    const res = await getDeviceSummary("u1", "all");
    expect(countUsageEventQueries()).toBe(1);
    expect(res.map((d) => d.deviceId)).toEqual(["dev-big", "dev-small"]);
  });

  it("executes <= 2 UsageEvent queries for getSummary('all') and <= 3 for getSummary('7d') via GROUPING SETS", async () => {
    mocks.prisma.project.findMany.mockResolvedValueOnce([{ id: "unk-prj" }]);
    mocks.prisma.$queryRaw.mockResolvedValueOnce([
      {
        groupingMask: 3,
        model: "gpt-5.6-sol",
        projectId: null,
        deviceId: null,
        events: 4n,
        totalTokens: 1_000_000n,
        inputTokens: 800_000n,
        outputTokens: 200_000n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 10_000n,
        fallbackEvents: 1n,
        unknownProjectTotal: 250_000n,
        unknownProjectInput: 200_000n,
        unknownProjectOutput: 50_000n,
        unknownProjectCached: 0n
      },
      {
        groupingMask: 3,
        model: null,
        projectId: null,
        deviceId: null,
        events: 1n,
        totalTokens: 1_000n,
        inputTokens: 800n,
        outputTokens: 200n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        unknownProjectTotal: 0n,
        unknownProjectInput: 0n,
        unknownProjectOutput: 0n,
        unknownProjectCached: 0n
      },
      { groupingMask: 5, model: null, projectId: "p1", deviceId: null, events: 4n },
      { groupingMask: 5, model: null, projectId: null, deviceId: null, events: 1n },
      { groupingMask: 6, model: null, projectId: null, deviceId: "d1", events: 5n }
    ]);
    mocks.prisma.usageEvent.findFirst.mockResolvedValueOnce({ occurredAt: new Date("2026-12-06T00:00:00Z") });

    const allRes = await getSummary("u1", "all");
    expect(countUsageEventQueries()).toBe(2);
    expect(allRes).toMatchObject({
      totalTokens: 1_001_000,
      eventCount: 5,
      projectCount: 2,
      deviceCount: 1,
      fallbackEvents: 1,
      unknownProjectTokens: 250_000,
      unknownProjectBillable: 250_000,
      unknownModelTokens: 1_000,
      unknownModelBillable: 1_000,
      unpricedTokens: 1_000,
      priorCompute: null,
      priorCost: null
    });

    vi.clearAllMocks();
    mocks.getEffectivePrices.mockResolvedValue(PRICES);
    mocks.prisma.project.findMany.mockResolvedValueOnce([]);
    mocks.prisma.$queryRaw.mockResolvedValueOnce([]);
    mocks.prisma.usageEvent.findFirst.mockResolvedValueOnce(null);
    mocks.prisma.usageEvent.groupBy.mockResolvedValueOnce([]);

    const sevenRes = await getSummary("u1", "7d");
    expect(countUsageEventQueries()).toBe(3);
    expect(sevenRes.priorCompute).toBe(0);
  });

  it("runs 0 UsageEvent queries when getDeviceDetail device is missing and 2 when found", async () => {
    mocks.prisma.device.findFirst.mockResolvedValueOnce(null);
    const missing = await getDeviceDetail("u1", "missing-dev", "all");
    expect(missing.device).toBeNull();
    expect(countUsageEventQueries()).toBe(0);

    vi.clearAllMocks();
    mocks.getEffectivePrices.mockResolvedValue(PRICES);
    mocks.prisma.device.findFirst.mockResolvedValueOnce({ id: "dev-1", userId: "u1", name: "Mac" });
    mocks.prisma.usageEvent.findMany.mockResolvedValueOnce([]);
    mocks.prisma.$queryRaw.mockResolvedValueOnce([
      {
        groupingMask: 6,
        projectId: null,
        source: null,
        model: "gpt-5.6-sol",
        events: 2n,
        totalTokens: 1_000n,
        inputTokens: 800n,
        outputTokens: 200n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n
      }
    ]);

    const found = await getDeviceDetail("u1", "dev-1", "all");
    expect(countUsageEventQueries()).toBe(2);
    expect(found.totals.eventCount).toBe(2);
    const findManyArg = mocks.prisma.usageEvent.findMany.mock.calls[0][0];
    expect(findManyArg.select).toBeDefined();
    expect(findManyArg.select.rawJson).toBeUndefined();
  });

  it("runs 2 UsageEvent queries for getProjectDetail with sorted byModel and no rawJson", async () => {
    mocks.prisma.usageEvent.findMany.mockResolvedValueOnce([]);
    mocks.prisma.usageEvent.groupBy.mockResolvedValueOnce([
      {
        source: "codex",
        model: "small-m",
        _sum: { totalTokens: 100, inputTokens: 80, outputTokens: 20, cachedInputTokens: 0, cacheWriteTokens: 0 },
        _count: 1
      },
      {
        source: "claude-code",
        model: "gpt-5.6-sol",
        _sum: { totalTokens: 1_000_000, inputTokens: 800_000, outputTokens: 200_000, cachedInputTokens: 0, cacheWriteTokens: 0 },
        _count: 4
      }
    ]);

    const detail = await getProjectDetail("u1", "prj-1");
    expect(countUsageEventQueries()).toBe(2);
    expect(detail.byModel.map((m) => m.model)).toEqual(["gpt-5.6-sol", "small-m"]);
    expect(detail.projectCost).toBeCloseTo(3.2, 6);
    expect(mocks.prisma.usageEvent.findMany.mock.calls[0][0].select.rawJson).toBeUndefined();
  });

  it("runs 2 UsageEvent queries for getModelDetail via GROUPING SETS and omits rawJson", async () => {
    mocks.prisma.usageEvent.findMany.mockResolvedValueOnce([]);
    mocks.prisma.$queryRaw.mockResolvedValueOnce([
      {
        groupingMask: 31,
        projectId: null,
        deviceId: null,
        source: null,
        fallbackToModel: null,
        fallbackFromModel: null,
        events: 3n,
        totalTokens: 3_000n,
        inputTokens: 2_000n,
        outputTokens: 1_000n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n
      },
      {
        groupingMask: 29,
        projectId: null,
        deviceId: null,
        source: null,
        fallbackToModel: "claude-opus-4-8",
        fallbackFromModel: null,
        events: 1n,
        totalTokens: 500n,
        inputTokens: 400n,
        outputTokens: 100n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n
      }
    ]);

    const detail = await getModelDetail("u1", "gpt-5.6-sol", 1_700_000_000_000, 1_700_600_000_000);
    expect(countUsageEventQueries()).toBe(2);
    expect(detail.totals.eventCount).toBe(3);
    expect(detail.fallback.out).toHaveLength(1);
    expect(detail.fallback.out[0].model).toBe("claude-opus-4-8");
    expect(mocks.prisma.usageEvent.findMany.mock.calls[0][0].select.rawJson).toBeUndefined();
  });

  it("classifies whole-hour vs fractional-hour timezones accurately for UTC pre-bucketing", () => {
    expect(isWholeHourTimezone("UTC")).toBe(true);
    expect(isWholeHourTimezone("Asia/Shanghai")).toBe(true);
    expect(isWholeHourTimezone("Asia/Bangkok")).toBe(true);
    expect(isWholeHourTimezone("America/Los_Angeles")).toBe(true);
    expect(isWholeHourTimezone("Europe/London")).toBe(true);
    expect(isWholeHourTimezone("Asia/Kolkata")).toBe(false);
    expect(isWholeHourTimezone("Asia/Kathmandu")).toBe(false);
    expect(isWholeHourTimezone("Australia/Adelaide")).toBe(false);
    expect(isWholeHourTimezone("Pacific/Chatham")).toBe(false);
    expect(isWholeHourTimezone("Invalid/Timezone")).toBe(false);
  });

  it("uses two-stage UTC pre-bucketing without ORDER BY across daily queries and 15m bins for :30/:45 zones", async () => {
    await getDailySummary("u1", "7d", "Asia/Shanghai");
    await getDailyCost("u1", "7d", "Asia/Kolkata");
    await getDailyBySource("u1", "7d", "Asia/Kathmandu");
    await getDailyForModel("u1", "gpt-5.6-sol", 1_700_000_000_000, 1_700_600_000_000, "America/Los_Angeles");

    const texts = mocks.prisma.$queryRaw.mock.calls.map((call) => (call[0] as { text: string }).text);
    expect(texts).toHaveLength(4);
    expect(texts[0]).toContain("date_trunc('hour'");
    expect(texts[1]).toContain("date_bin('15 minutes'");
    expect(texts[2]).toContain("date_bin('15 minutes'");
    expect(texts[3]).toContain("date_trunc('hour'");
    for (const sqlText of texts) {
      expect(sqlText.toUpperCase()).not.toContain("ORDER BY");
    }
  });

  it("merges homepage dailySummary, dailyCost, and dailyBySource into one single-pass query", async () => {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(new Date());

    mocks.prisma.$queryRaw.mockResolvedValueOnce([
      {
        date: today,
        source: "codex",
        model: "gpt-5.6-sol",
        totalTokens: 1_000_000n,
        inputTokens: 800_000n,
        outputTokens: 200_000n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        billableTokens: 1_000_000n
      },
      {
        date: today,
        source: "claude-code",
        model: "gpt-5.6-sol",
        totalTokens: 500_000n,
        inputTokens: 400_000n,
        outputTokens: 100_000n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        billableTokens: 500_000n
      }
    ]);

    const bundle = await getHomepageDailyBundle("u1", "7d", "Asia/Shanghai");
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(bundle.dailySummary).toHaveLength(7);
    expect(bundle.dailySummary.at(-1)).toMatchObject({
      date: today,
      totalTokens: 1_500_000,
      inputTokens: 1_200_000,
      outputTokens: 300_000,
      billableTokens: 1_500_000
    });
    expect(bundle.dailyCost.at(-1)?.cost).toBeCloseTo(2.4 + 2.4, 6);
    expect(bundle.dailyBySource.sources).toEqual(["claude-code", "codex"]);
    expect(bundle.dailyBySource.series[0].data.at(-1)).toBe(400_000);
    expect(bundle.dailyBySource.series[1].data.at(-1)).toBe(800_000);
  });
});
