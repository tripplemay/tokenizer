import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    harnessBatchArchive: { findMany: vi.fn() },
    harnessTransition: { findMany: vi.fn() }
  }
}));

vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));

import {
  getHarnessAnalytics,
  MAX_ANALYTICS_ARCHIVES,
  MAX_ANALYTICS_COST_BATCHES,
  type BatchCostResolver
} from "@/server/harness-analytics";
import { CLOSED_BATCH_NOW_MS } from "@/server/harness-cost";

function archiveRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "arc-1",
    harnessProjectId: "hp-1",
    repoKey: "github.com/acme/tokenizer",
    batch: "BL-1",
    status: "done",
    fixRounds: 0,
    completedCount: 4,
    totalCount: 4,
    headSha: "0123456789abcdef0123456789abcdef01234567",
    signoff: "docs/test-reports/BL-1-signoff.md",
    dashboardUrl: null,
    features: [{ id: "F001", title: "f1", status: "completed", executor: "generator" }],
    firstPass: true,
    archivedReason: "done",
    doneAt: new Date("2026-12-08T10:00:00.000Z"),
    reportedAt: new Date("2026-12-08T10:00:00.000Z"),
    harnessProject: { name: "tokenizer", projectId: "usage-1" },
    ...overrides
  };
}

describe("getHarnessAnalytics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.harnessBatchArchive.findMany.mockResolvedValue([]);
    mocks.prisma.harnessTransition.findMany.mockResolvedValue([]);
  });

  it("returns empty report without querying transitions or costs when user has no archives", async () => {
    const costSpy = vi.fn();
    const report = await getHarnessAnalytics("user-1", { getBatchCost: costSpy });

    expect(report.summary.totalArchived).toBe(0);
    expect(report.projects).toEqual([]);
    expect(report.truncated).toBe(false);
    expect(mocks.prisma.harnessBatchArchive.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-1" }, take: MAX_ANALYTICS_ARCHIVES + 1 })
    );
    expect(mocks.prisma.harnessTransition.findMany).not.toHaveBeenCalled();
    expect(costSpy).not.toHaveBeenCalled();
  });

  it("prices only closed non-zero-width done batches with CLOSED_BATCH_NOW_MS and skips superseded/done-only", async () => {
    mocks.prisma.harnessBatchArchive.findMany.mockResolvedValue([
      archiveRow({ id: "closed-done", batch: "BL-DONE", totalCount: 5 }),
      archiveRow({
        id: "zero-width",
        batch: "BL-ZERO",
        totalCount: 2,
        doneAt: new Date("2026-12-07T10:00:00.000Z")
      }),
      archiveRow({
        id: "superseded-batch",
        batch: "BL-SUP",
        status: "verifying",
        archivedReason: "superseded",
        firstPass: false,
        doneAt: null,
        reportedAt: new Date("2026-12-06T10:00:00.000Z")
      })
    ]);

    mocks.prisma.harnessTransition.findMany.mockResolvedValue([
      {
        harnessProjectId: "hp-1",
        fromStatus: "new",
        toStatus: "building",
        fromBatch: "BL-PREV",
        toBatch: "BL-DONE",
        batchBoundary: true,
        fixRounds: 0,
        observedAfter: new Date("2026-12-08T08:59:00.000Z"),
        observedAt: new Date("2026-12-08T09:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "building",
        toStatus: "done",
        fromBatch: "BL-DONE",
        toBatch: "BL-DONE",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: new Date("2026-12-08T09:59:00.000Z"),
        observedAt: new Date("2026-12-08T10:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: null,
        toStatus: "done",
        fromBatch: null,
        toBatch: "BL-ZERO",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-07T10:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "planning",
        toStatus: "verifying",
        fromBatch: "BL-SUP",
        toBatch: "BL-SUP",
        batchBoundary: false,
        fixRounds: 1,
        observedAfter: new Date("2026-12-06T09:00:00.000Z"),
        observedAt: new Date("2026-12-06T09:30:00.000Z")
      }
    ]);

    const costSpy = vi.fn<BatchCostResolver>(async () => ({
      batch: "BL-DONE",
      totalCostUsd: 10,
      totalComputeTokens: 20_000,
      phases: [],
      reworkCostUsd: 0,
      reworkComputeTokens: 0,
      hasUnpricedUsage: false,
      unpricedComputeTokens: 0,
      windowStartIso: "2026-12-08T09:00:00.000Z",
      windowEndIso: "2026-12-08T10:00:00.000Z"
    }));

    const report = await getHarnessAnalytics("user-1", { getBatchCost: costSpy });

    expect(mocks.prisma.harnessTransition.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: "user-1" })
      })
    );
    expect(costSpy).toHaveBeenCalledTimes(1);
    expect(costSpy).toHaveBeenCalledWith(
      "user-1",
      { projectId: "usage-1", repoKey: "github.com/acme/tokenizer" },
      expect.any(Array),
      CLOSED_BATCH_NOW_MS
    );

    const batches = report.projects[0].batches;
    expect(batches.find((b) => b.id === "closed-done")).toMatchObject({
      costUsd: 10,
      costPerFeatureUsd: 2,
      durationMs: 60 * 60 * 1000
    });
    expect(batches.find((b) => b.id === "zero-width")?.costUsd).toBeNull();
    expect(batches.find((b) => b.id === "superseded-batch")?.costUsd).toBeNull();
    expect(batches.find((b) => b.id === "superseded-batch")?.durationMs).toBeNull();
  });

  it("degrades gracefully when getBatchCost is null or throws for individual batches", async () => {
    mocks.prisma.harnessBatchArchive.findMany.mockResolvedValue([
      archiveRow({ id: "b1", batch: "BL-1" }),
      archiveRow({ id: "b2", batch: "BL-2" })
    ]);
    mocks.prisma.harnessTransition.findMany.mockResolvedValue([
      {
        harnessProjectId: "hp-1",
        fromStatus: "building",
        toStatus: "verifying",
        fromBatch: "BL-1",
        toBatch: "BL-1",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T09:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "verifying",
        toStatus: "done",
        fromBatch: "BL-1",
        toBatch: "BL-1",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T10:00:00.000Z")
      }
    ]);

    const nullCostReport = await getHarnessAnalytics("user-1", { getBatchCost: null });
    expect(nullCostReport.summary.costAvailable).toBe(false);
    expect(nullCostReport.summary.avgCostPerFeatureUsd).toBeNull();

    const failingCostReport = await getHarnessAnalytics("user-1", {
      getBatchCost: vi.fn(async () => {
        throw new Error("boom");
      })
    });
    expect(failingCostReport.summary.costAvailable).toBe(false);
    expect(failingCostReport.summary.totalArchived).toBe(2);
  });

  it("marks truncated=true above 200 rows and caps cost lookups at 60", async () => {
    const many = Array.from({ length: MAX_ANALYTICS_ARCHIVES + 1 }, (_, idx) =>
      archiveRow({
        id: `arc-${idx}`,
        batch: `BL-${idx}`,
        doneAt: new Date(Date.UTC(2026, 11, 8, 10, 0, idx)),
        reportedAt: new Date(Date.UTC(2026, 11, 8, 10, 0, idx))
      })
    );
    mocks.prisma.harnessBatchArchive.findMany.mockResolvedValue(many);
    mocks.prisma.harnessTransition.findMany.mockResolvedValue(
      Array.from({ length: MAX_ANALYTICS_ARCHIVES }, (_, idx) => [
        {
          harnessProjectId: "hp-1",
          fromStatus: "building",
          toStatus: "verifying",
          fromBatch: `BL-${idx}`,
          toBatch: `BL-${idx}`,
          batchBoundary: false,
          fixRounds: 0,
          observedAfter: null,
          observedAt: new Date("2026-12-08T09:00:00.000Z")
        },
        {
          harnessProjectId: "hp-1",
          fromStatus: "verifying",
          toStatus: "done",
          fromBatch: `BL-${idx}`,
          toBatch: `BL-${idx}`,
          batchBoundary: false,
          fixRounds: 0,
          observedAfter: null,
          observedAt: new Date("2026-12-08T10:00:00.000Z")
        }
      ]).flat()
    );

    const costSpy = vi.fn<BatchCostResolver>(async () => null);
    const report = await getHarnessAnalytics("user-1", { getBatchCost: costSpy });
    expect(report.truncated).toBe(true);
    expect(report.summary.totalArchived).toBe(MAX_ANALYTICS_ARCHIVES);
    expect(costSpy).toHaveBeenCalledTimes(MAX_ANALYTICS_COST_BATCHES);
  });
});
