import { describe, expect, it } from "vitest";
import {
  buildHarnessAnalyticsReport,
  computeClosedBatchDurationMs,
  fixRoundsBucket,
  formatAnalyticsDuration,
  isEvaluatorOnlyBatch,
  type ArchivedBatchInput,
  type BatchCostSupplement
} from "@/shared/harness-analytics";

function archive(overrides: Partial<ArchivedBatchInput> = {}): ArchivedBatchInput {
  return {
    id: "arc-1",
    harnessProjectId: "hp-1",
    projectName: "tokenizer",
    repoKey: "github.com/acme/tokenizer",
    linkedProjectId: "p-1",
    batch: "BL-001",
    status: "done",
    fixRounds: 0,
    completedCount: 4,
    totalCount: 4,
    headSha: "0123456789abcdef0123456789abcdef01234567",
    signoff: "docs/test-reports/BL-001-signoff.md",
    dashboardUrl: null,
    features: [
      { id: "F001", title: "build", status: "completed", executor: "generator" },
      { id: "F002", title: "audit", status: "completed", executor: "evaluator" }
    ],
    firstPass: true,
    archivedReason: "done",
    doneAt: new Date("2026-12-08T10:00:00.000Z"),
    reportedAt: new Date("2026-12-08T10:00:00.000Z"),
    ...overrides
  };
}

describe("BL-PERF-ANALYTICS pure calibers", () => {
  it("excludes superseded and evaluator-only batches from first-pass and rework denominators", () => {
    const rows = [
      archive({ id: "d0", batch: "BL-1", fixRounds: 0 }),
      archive({ id: "d1", batch: "BL-2", fixRounds: 1, firstPass: false }),
      archive({ id: "d3", batch: "BL-3", fixRounds: 3, firstPass: false }),
      archive({
        id: "eval",
        batch: "BL-EVAL",
        fixRounds: 0,
        firstPass: true,
        features: [
          { id: "F001", status: "completed", executor: "evaluator" },
          { id: "F002", status: "completed", executor: "evaluator" }
        ]
      }),
      archive({
        id: "sup",
        batch: "BL-SUP",
        status: "verifying",
        archivedReason: "superseded",
        fixRounds: 2,
        firstPass: false,
        doneAt: null,
        signoff: null
      })
    ];

    const report = buildHarnessAnalyticsReport(rows);
    expect(report.summary.totalArchived).toBe(5);
    expect(report.summary.doneCount).toBe(4);
    expect(report.summary.eligibleDoneCount).toBe(3);
    expect(report.summary.supersededCount).toBe(1);
    expect(report.summary.evaluatorOnlyCount).toBe(1);
    expect(report.summary.firstPassCount).toBe(1);
    expect(report.summary.firstPassRate).toBeCloseTo(1 / 3, 6);
    expect(report.summary.avgFixRounds).toBeCloseTo(4 / 3, 6);
    expect(report.summary.maxFixRounds).toBe(3);
    expect(report.summary.fixRoundsHistogram).toEqual([
      { bucket: "0", count: 1 },
      { bucket: "1", count: 1 },
      { bucket: "2", count: 0 },
      { bucket: "3+", count: 1 }
    ]);

    const evalRow = report.projects[0].batches.find((b) => b.id === "eval")!;
    expect(evalRow.isEvaluatorOnly).toBe(true);
    expect(evalRow.isFirstPass).toBe(false);
  });

  it("does not classify empty or malformed feature lists as evaluator-only", () => {
    expect(isEvaluatorOnlyBatch([])).toBe(false);
    expect(isEvaluatorOnlyBatch(null)).toBe(false);
    expect(isEvaluatorOnlyBatch([{ id: "F001", executor: "evaluator" }])).toBe(true);
    expect(isEvaluatorOnlyBatch([{ id: "F001", executor: "evaluator" }, { id: "F002", executor: "generator" }])).toBe(
      false
    );
  });

  it("computes weighted cost per feature across priced batches and degrades cleanly when absent", () => {
    const inputs = [
      archive({ id: "a1", batch: "BL-1", totalCount: 2 }),
      archive({ id: "a2", batch: "BL-2", totalCount: 6 }),
      archive({ id: "a3", batch: "BL-3", totalCount: 0 })
    ];

    const withoutCost = buildHarnessAnalyticsReport(inputs);
    expect(withoutCost.summary.costAvailable).toBe(false);
    expect(withoutCost.summary.durationAvailable).toBe(false);
    expect(withoutCost.summary.avgCostPerFeatureUsd).toBeNull();
    expect(withoutCost.summary.totalCostUsd).toBeNull();

    const costByArchiveId = new Map<string, BatchCostSupplement>([
      [
        "a1",
        {
          totalCostUsd: 4,
          totalComputeTokens: 1_000,
          reworkCostUsd: 0,
          hasUnpricedUsage: false,
          unpricedComputeTokens: 0
        }
      ],
      [
        "a2",
        {
          totalCostUsd: 12,
          totalComputeTokens: 4_000,
          reworkCostUsd: 3,
          hasUnpricedUsage: true,
          unpricedComputeTokens: 750
        }
      ]
    ]);
    const withCost = buildHarnessAnalyticsReport(inputs, { costByArchiveId });
    expect(withCost.summary.costAvailable).toBe(true);
    expect(withCost.summary.totalPricedBatches).toBe(2);
    expect(withCost.summary.totalCostUsd).toBeCloseTo(16, 6);
    // Weighted average: (4 + 12) / (2 + 6) = 2.0
    expect(withCost.summary.avgCostPerFeatureUsd).toBeCloseTo(2, 6);
    expect(withCost.summary.hasUnpricedUsage).toBe(true);
    expect(withCost.summary.unpricedComputeTokens).toBe(750);
    expect(withCost.projects[0].batches.find((b) => b.id === "a1")?.costPerFeatureUsd).toBeCloseTo(2, 6);
    expect(withCost.projects[0].batches.find((b) => b.id === "a3")?.costUsd).toBeNull();
  });

  it("computes closed done batch durations and ignores superseded or initial-only batches", () => {
    const closedTransitions = [
      {
        fromStatus: "new",
        toStatus: "planning",
        fromBatch: "BL-PREV",
        toBatch: "BL-1",
        batchBoundary: true,
        fixRounds: 0,
        observedAfter: new Date("2026-12-08T08:59:00.000Z"),
        observedAt: new Date("2026-12-08T09:00:00.000Z")
      },
      {
        fromStatus: "planning",
        toStatus: "building",
        fromBatch: "BL-1",
        toBatch: "BL-1",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: new Date("2026-12-08T09:00:00.000Z"),
        observedAt: new Date("2026-12-08T09:15:00.000Z")
      },
      {
        fromStatus: "building",
        toStatus: "done",
        fromBatch: "BL-1",
        toBatch: "BL-1",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: new Date("2026-12-08T09:15:00.000Z"),
        observedAt: new Date("2026-12-08T10:00:00.000Z")
      }
    ];

    expect(computeClosedBatchDurationMs("done", closedTransitions)).toBe(60 * 60 * 1000);
    expect(computeClosedBatchDurationMs("superseded", closedTransitions)).toBeNull();
    expect(
      computeClosedBatchDurationMs("done", [
        {
          fromStatus: null,
          toStatus: "done",
          fromBatch: null,
          toBatch: "BL-1",
          batchBoundary: false,
          fixRounds: 0,
          observedAfter: null,
          observedAt: new Date("2026-12-08T10:00:00.000Z")
        }
      ])
    ).toBeNull();
    expect(formatAnalyticsDuration(15_000)).toBe("<1m");
    expect(formatAnalyticsDuration(30_000)).toBe("1m");
    expect(formatAnalyticsDuration(95 * 60_000)).toBe("1h 35m");
    expect(fixRoundsBucket(-1)).toBe("0");
    expect(fixRoundsBucket(2)).toBe("2");
    expect(fixRoundsBucket(9)).toBe("3+");
  });

  it("groups by project and sorts batches/projects newest UTC timestamp first", () => {
    const report = buildHarnessAnalyticsReport([
      archive({
        id: "old",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-1",
        doneAt: "2026-12-01T00:00:00.000Z",
        reportedAt: "2026-12-01T00:00:00.000Z"
      }),
      archive({
        id: "new-b",
        harnessProjectId: "hp-b",
        projectName: "beta",
        batch: "BL-2",
        doneAt: "2026-12-08T00:00:00.000Z",
        reportedAt: "2026-12-08T00:00:00.000Z"
      }),
      archive({
        id: "newer-a",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-3",
        doneAt: "2026-12-07T00:00:00.000Z",
        reportedAt: "2026-12-07T00:00:00.000Z"
      })
    ]);

    expect(report.projects.map((p) => p.projectName)).toEqual(["beta", "alpha"]);
    expect(report.projects[1].batches.map((b) => b.id)).toEqual(["newer-a", "old"]);
  });
});
