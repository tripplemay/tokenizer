/**
 * Independent Evaluator adversarial probes & verification suite for BL-PERF-ANALYTICS (F001-F005).
 *
 * 100% shallow-clone-safe: never invokes git diff <sha>..HEAD; audits files statically
 * and exercises pure calibers, server aggregation, detail query builders, and SSR views directly.
 */
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  locale: "en" as "en" | "zh-CN",
  prisma: {
    harnessBatchArchive: { findMany: vi.fn() },
    harnessTransition: { findMany: vi.fn() }
  }
}));

vi.mock("@/server/db", () => ({ prisma: state.prisma }));

vi.mock("next-intl/server", () => {
  const enMessages = JSON.parse(
    readFileSync(join(process.cwd(), "messages", "en.json"), "utf8")
  ) as Record<string, unknown>;
  const zhMessages = JSON.parse(
    readFileSync(join(process.cwd(), "messages", "zh-CN.json"), "utf8")
  ) as Record<string, unknown>;

  function resolve(root: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((node, part) => {
      if (node && typeof node === "object" && part in (node as Record<string, unknown>)) {
        return (node as Record<string, unknown>)[part];
      }
      return undefined;
    }, root);
  }

  function makeTranslator(namespace?: string) {
    const bundle = state.locale === "zh-CN" ? zhMessages : enMessages;
    const base = namespace ? resolve(bundle, namespace) : bundle;
    if (base === undefined) throw new Error(`missing namespace (${state.locale}): ${namespace}`);
    const t = (key: string, values?: Record<string, unknown>): string => {
      const raw = resolve(base, key);
      if (typeof raw !== "string") {
        throw new Error(`missing key (${state.locale}): ${namespace ?? ""}.${key}`);
      }
      return raw.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name]));
    };
    t.has = (key: string): boolean => typeof resolve(base, key) === "string";
    return t;
  }

  return { getTranslations: async (namespace?: string) => makeTranslator(namespace) };
});

(globalThis as Record<string, unknown>).React = React;

const { HarnessAnalyticsContent } = await import("../../app/harness/analytics/analytics-view");
const { HistoryView } = await import("../../app/harness/[id]/views");

import {
  buildHarnessAnalyticsReport,
  computeClosedBatchDurationMs,
  isEvaluatorOnlyBatch,
  type ArchivedBatchInput,
  type BatchCostSupplement
} from "@/shared/harness-analytics";
import {
  getHarnessAnalytics,
  MAX_ANALYTICS_ARCHIVES,
  MAX_ANALYTICS_COST_BATCHES,
  MAX_ANALYTICS_TRANSITIONS,
  type BatchCostResolver
} from "@/server/harness-analytics";
import { CLOSED_BATCH_NOW_MS } from "@/server/harness-cost";
import { ownedHarnessProjectDetailQuery, type OwnedHarnessProjectDetail } from "@/server/harness-detail";
import { AGENT_FEATURE_VERSION, MIN_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { formatDateTimeSeconds } from "@/shared/format";

function makeArchive(overrides: Partial<ArchivedBatchInput> = {}): ArchivedBatchInput {
  return {
    id: "arc-default",
    harnessProjectId: "hp-1",
    projectName: "proj-alpha",
    repoKey: "github.com/acme/alpha",
    linkedProjectId: "usage-alpha",
    batch: "BL-001",
    status: "done",
    fixRounds: 0,
    completedCount: 4,
    totalCount: 4,
    headSha: "abcdef0123456789abcdef0123456789abcdef01",
    signoff: "docs/test-reports/BL-001-signoff.md",
    dashboardUrl: null,
    features: [{ id: "F001", title: "impl", status: "completed", executor: "generator" }],
    firstPass: true,
    archivedReason: "done",
    doneAt: new Date("2026-12-08T10:00:00.000Z"),
    reportedAt: new Date("2026-12-08T10:00:00.000Z"),
    ...overrides
  };
}

function makeServerArchiveRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "srv-1",
    harnessProjectId: "hp-1",
    repoKey: "github.com/acme/alpha",
    batch: "BL-1",
    status: "done",
    fixRounds: 0,
    completedCount: 3,
    totalCount: 3,
    headSha: "abcdef0123456789abcdef0123456789abcdef01",
    signoff: "docs/test-reports/BL-1-signoff.md",
    dashboardUrl: null,
    features: [{ id: "F001", title: "f1", status: "completed", executor: "generator" }],
    firstPass: true,
    archivedReason: "done",
    doneAt: new Date("2026-12-08T10:00:00.000Z"),
    reportedAt: new Date("2026-12-08T10:00:00.000Z"),
    harnessProject: { name: "alpha", projectId: "usage-alpha" },
    ...overrides
  };
}

function collectLeafEntries(obj: unknown, prefix = ""): Array<[string, string]> {
  if (typeof obj === "string") return [[prefix, obj]];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  return Object.entries(obj as Record<string, unknown>).flatMap(([key, val]) =>
    collectLeafEntries(val, prefix ? `${prefix}.${key}` : key)
  );
}

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

describe("BL-PERF-ANALYTICS Evaluator static & hygiene probes", () => {
  it("keeps src/shared/harness-analytics.ts pure (zero prisma/next/react imports)", () => {
    const sharedFiles = [
      "src/shared/harness-analytics.ts",
      "src/shared/harness-detail.ts",
      "src/shared/harness-transitions.ts"
    ];
    for (const rel of sharedFiles) {
      const source = readFileSync(join(process.cwd(), rel), "utf8");
      const importLines = source.match(/^\s*import\b[\s\S]*?from\s+["'][^"']+["'];?/gm) ?? [];
      for (const stmt of importLines) {
        expect(stmt).not.toMatch(/from\s+["'](?:@prisma\/|prisma|next(?:\/|$)|react(?:\/|$))/);
      }
      expect(source).not.toMatch(/\brequire\(\s*["'](?:@prisma\/|prisma|next(?:\/|$)|react(?:\/|$))/);
    }
  });

  it("maintains exact i18n key and placeholder parity under harness and /harness/analytics link", () => {
    const en = JSON.parse(readFileSync(join(process.cwd(), "messages", "en.json"), "utf8")) as {
      harness: Record<string, unknown>;
    };
    const zh = JSON.parse(readFileSync(join(process.cwd(), "messages", "zh-CN.json"), "utf8")) as {
      harness: Record<string, unknown>;
    };

    const enLeaves = new Map(collectLeafEntries(en.harness));
    const zhLeaves = new Map(collectLeafEntries(zh.harness));

    expect([...enLeaves.keys()].sort()).toEqual([...zhLeaves.keys()].sort());
    for (const [key, enVal] of enLeaves.entries()) {
      const zhVal = zhLeaves.get(key)!;
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(zhVal.trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(enVal), `placeholder mismatch at harness.${key}`).toEqual(
        extractPlaceholders(zhVal)
      );
    }

    expect(enLeaves.has("analyticsLink")).toBe(true);
    expect(enLeaves.has("detail.tabs.history")).toBe(true);
    expect(enLeaves.has("detail.history.title")).toBe(true);
    expect(enLeaves.has("analytics.title")).toBe(true);

    const harnessPage = readFileSync(join(process.cwd(), "app/harness/page.tsx"), "utf8");
    expect(harnessPage).toContain('href="/harness/analytics"');
    expect(harnessPage).toContain('t("analyticsLink")');

    // Trim guard: capability floor stays at 9 (compatible with capability >= 9)
    expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
    expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
  });
});

describe("BL-PERF-ANALYTICS Evaluator independent caliber probes (F001)", () => {
  it("never misclassifies empty or malformed features as evaluator-only", () => {
    expect(isEvaluatorOnlyBatch([])).toBe(false);
    expect(isEvaluatorOnlyBatch(null)).toBe(false);
    expect(isEvaluatorOnlyBatch(undefined)).toBe(false);
    expect(isEvaluatorOnlyBatch("not-an-array")).toBe(false);
    expect(isEvaluatorOnlyBatch([{ id: "F1" }])).toBe(false);
    expect(isEvaluatorOnlyBatch([{ id: "F1", executor: "evaluator" }, { id: "F2", executor: "generator" }])).toBe(
      false
    );
    expect(isEvaluatorOnlyBatch([{ id: "F1", executor: "evaluator" }, { id: "F2", executor: "evaluator" }])).toBe(
      true
    );
  });

  it("independently recalculates firstPassRate, exclusions, 4-bucket histogram, weighted cost, and unpriced tokens", () => {
    const dataset: ArchivedBatchInput[] = [
      // Project A: 3 eligible done (fixRounds 0, 1, 4), 1 empty-features done (must stay eligible!), 1 eval-only, 1 superseded
      makeArchive({
        id: "a-empty-features",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-A0",
        fixRounds: 0,
        totalCount: 0,
        completedCount: 0,
        features: []
      }),
      makeArchive({
        id: "a-fp",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-A1",
        fixRounds: 0,
        totalCount: 5,
        completedCount: 5
      }),
      makeArchive({
        id: "a-r1",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-A2",
        fixRounds: 1,
        firstPass: false,
        totalCount: 3,
        completedCount: 3
      }),
      makeArchive({
        id: "a-r4",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-A3",
        fixRounds: 4,
        firstPass: false,
        totalCount: 2,
        completedCount: 2
      }),
      makeArchive({
        id: "a-eval",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-A-EVAL",
        fixRounds: 0,
        firstPass: true,
        totalCount: 2,
        completedCount: 2,
        features: [{ id: "E1", executor: "evaluator", status: "completed", title: "audit" }]
      }),
      makeArchive({
        id: "a-sup",
        harnessProjectId: "hp-a",
        projectName: "alpha",
        batch: "BL-A-SUP",
        status: "building",
        archivedReason: "superseded",
        fixRounds: 0,
        firstPass: false,
        doneAt: null,
        totalCount: 6,
        completedCount: 2
      }),
      // Project B: 1 eligible done with fixRounds=2
      makeArchive({
        id: "b-r2",
        harnessProjectId: "hp-b",
        projectName: "beta",
        repoKey: "github.com/acme/beta",
        batch: "BL-B1",
        fixRounds: 2,
        firstPass: false,
        totalCount: 10,
        completedCount: 10,
        doneAt: new Date("2026-12-08T12:00:00.000Z")
      })
    ];

    const costByArchiveId = new Map<string, BatchCostSupplement>([
      // totalCount === 0 priced batch: enters totalCostUsd & totalPricedBatches, excluded from weighted avgCostPerFeatureUsd
      [
        "a-empty-features",
        {
          totalCostUsd: 3.0,
          totalComputeTokens: 1_000,
          reworkCostUsd: 0,
          hasUnpricedUsage: false,
          unpricedComputeTokens: 0
        }
      ],
      [
        "a-fp",
        {
          totalCostUsd: 10.0,
          totalComputeTokens: 10_000,
          reworkCostUsd: 0,
          hasUnpricedUsage: true,
          unpricedComputeTokens: 1_200
        }
      ],
      [
        "b-r2",
        {
          totalCostUsd: 20.0,
          totalComputeTokens: 25_000,
          reworkCostUsd: 8.0,
          hasUnpricedUsage: true,
          unpricedComputeTokens: 800
        }
      ]
    ]);

    const report = buildHarnessAnalyticsReport(dataset, { costByArchiveId });

    // Eligible done batches: a-empty-features (0), a-fp (0), a-r1 (1), a-r4 (4), b-r2 (2) -> 5 eligible, 2 first-pass
    expect(report.summary.totalArchived).toBe(7);
    expect(report.summary.doneCount).toBe(6);
    expect(report.summary.evaluatorOnlyCount).toBe(1);
    expect(report.summary.supersededCount).toBe(1);
    expect(report.summary.eligibleDoneCount).toBe(5);
    expect(report.summary.firstPassCount).toBe(2);
    expect(report.summary.firstPassRate).toBeCloseTo(2 / 5, 8);
    expect(report.summary.avgFixRounds).toBeCloseTo((0 + 0 + 1 + 4 + 2) / 5, 8);
    expect(report.summary.maxFixRounds).toBe(4);
    expect(report.summary.fixRoundsHistogram).toEqual([
      { bucket: "0", count: 2 },
      { bucket: "1", count: 1 },
      { bucket: "2", count: 1 },
      { bucket: "3+", count: 1 }
    ]);

    // Weighted cost per feature: (10.0 + 20.0) / (5 + 10) = 2.0 (3.0 with totalCount=0 excluded from feature-weighted avg)
    expect(report.summary.totalPricedBatches).toBe(3);
    expect(report.summary.totalCostUsd).toBeCloseTo(33.0, 8);
    expect(report.summary.avgCostPerFeatureUsd).toBeCloseTo(30.0 / 15, 8);
    expect(report.summary.hasUnpricedUsage).toBe(true);
    expect(report.summary.unpricedComputeTokens).toBe(2_000);

    // Empty features batch is NOT marked evaluatorOnly and has costPerFeatureUsd = null (0 features)
    const projA = report.projects.find((p) => p.harnessProjectId === "hp-a")!;
    const emptyRow = projA.batches.find((b) => b.id === "a-empty-features")!;
    expect(emptyRow.isEvaluatorOnly).toBe(false);
    expect(emptyRow.isFirstPass).toBe(true);
    expect(emptyRow.costUsd).toBe(3.0);
    expect(emptyRow.costPerFeatureUsd).toBeNull();
  });

  it("returns null duration for superseded or non-done transitions", () => {
    const transitions = [
      {
        fromStatus: "new",
        toStatus: "building",
        fromBatch: null,
        toBatch: "BL-1",
        batchBoundary: true,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T09:00:00.000Z")
      },
      {
        fromStatus: "building",
        toStatus: "done",
        fromBatch: "BL-1",
        toBatch: "BL-1",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T09:45:00.000Z")
      }
    ];
    expect(computeClosedBatchDurationMs("done", transitions)).toBe(45 * 60_000);
    expect(computeClosedBatchDurationMs("superseded", transitions)).toBeNull();
    expect(computeClosedBatchDurationMs("done", [])).toBeNull();
  });
});

describe("BL-PERF-ANALYTICS Evaluator server aggregation probes (getHarnessAnalytics)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.prisma.harnessBatchArchive.findMany.mockResolvedValue([]);
    state.prisma.harnessTransition.findMany.mockResolvedValue([]);
  });

  it("enforces strict tenant userId scoping and rejects unclosed, superseded, zero-width, and unlinked batches from getBatchCost", async () => {
    state.prisma.harnessBatchArchive.findMany.mockResolvedValue([
      makeServerArchiveRow({ id: "valid-closed", batch: "BL-CLOSED" }),
      makeServerArchiveRow({ id: "superseded-closed-like", batch: "BL-SUP", archivedReason: "superseded" }),
      makeServerArchiveRow({ id: "unclosed-in-progress", batch: "BL-OPEN", archivedReason: "done" }),
      makeServerArchiveRow({ id: "single-row-zero-width", batch: "BL-ZERO", archivedReason: "done" }),
      makeServerArchiveRow({
        id: "unlinked-done",
        batch: "BL-UNLINKED",
        archivedReason: "done",
        repoKey: "",
        harnessProject: { name: "unlinked", projectId: null }
      })
    ]);

    state.prisma.harnessTransition.findMany.mockResolvedValue([
      // Valid closed done batch
      {
        harnessProjectId: "hp-1",
        fromStatus: "new",
        toStatus: "building",
        fromBatch: null,
        toBatch: "BL-CLOSED",
        batchBoundary: true,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T08:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "building",
        toStatus: "done",
        fromBatch: "BL-CLOSED",
        toBatch: "BL-CLOSED",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T09:00:00.000Z")
      },
      // Superseded batch (even with closed transitions, must NEVER invoke getBatchCost)
      {
        harnessProjectId: "hp-1",
        fromStatus: "planning",
        toStatus: "done",
        fromBatch: "BL-SUP",
        toBatch: "BL-SUP",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T07:00:00.000Z")
      },
      // Unclosed batch archived unexpectedly as done (ends in building, NOT done)
      {
        harnessProjectId: "hp-1",
        fromStatus: "new",
        toStatus: "building",
        fromBatch: "BL-OPEN",
        toBatch: "BL-OPEN",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T06:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "building",
        toStatus: "verifying",
        fromBatch: "BL-OPEN",
        toBatch: "BL-OPEN",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T06:30:00.000Z")
      },
      // Single-row zero-width done batch
      {
        harnessProjectId: "hp-1",
        fromStatus: null,
        toStatus: "done",
        fromBatch: null,
        toBatch: "BL-ZERO",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T05:00:00.000Z")
      },
      // Unlinked done batch
      {
        harnessProjectId: "hp-1",
        fromStatus: "building",
        toStatus: "done",
        fromBatch: "BL-UNLINKED",
        toBatch: "BL-UNLINKED",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T04:00:00.000Z")
      }
    ]);

    const costSpy = vi.fn<BatchCostResolver>(async () => ({
      batch: "BL-CLOSED",
      totalCostUsd: 6,
      totalComputeTokens: 12_000,
      phases: [],
      reworkCostUsd: 0,
      reworkComputeTokens: 0,
      hasUnpricedUsage: false,
      unpricedComputeTokens: 0,
      windowStartIso: "2026-12-08T08:00:00.000Z",
      windowEndIso: "2026-12-08T09:00:00.000Z"
    }));

    const report = await getHarnessAnalytics("tenant-xyz", { getBatchCost: costSpy });

    expect(state.prisma.harnessBatchArchive.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "tenant-xyz" },
        take: MAX_ANALYTICS_ARCHIVES + 1
      })
    );
    expect(state.prisma.harnessTransition.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: "tenant-xyz" }),
        take: MAX_ANALYTICS_TRANSITIONS
      })
    );

    expect(costSpy).toHaveBeenCalledTimes(1);
    expect(costSpy).toHaveBeenCalledWith(
      "tenant-xyz",
      { projectId: "usage-alpha", repoKey: "github.com/acme/alpha" },
      expect.arrayContaining([expect.objectContaining({ toBatch: "BL-CLOSED" })]),
      CLOSED_BATCH_NOW_MS
    );
    expect(CLOSED_BATCH_NOW_MS).toBe(0);

    const byId = new Map(report.projects[0].batches.map((b) => [b.id, b]));
    expect(byId.get("valid-closed")?.costUsd).toBe(6);
    expect(byId.get("superseded-closed-like")?.costUsd).toBeNull();
    expect(byId.get("unclosed-in-progress")?.costUsd).toBeNull();
    expect(byId.get("single-row-zero-width")?.costUsd).toBeNull();
    expect(byId.get("unlinked-done")?.costUsd).toBeNull();
  });

  it("isolates per-batch cost lookup failures without aborting remaining batches and supports getBatchCost: null", async () => {
    state.prisma.harnessBatchArchive.findMany.mockResolvedValue([
      makeServerArchiveRow({ id: "b-fail", batch: "BL-FAIL", totalCount: 2 }),
      makeServerArchiveRow({ id: "b-ok", batch: "BL-OK", totalCount: 4 })
    ]);
    state.prisma.harnessTransition.findMany.mockResolvedValue([
      {
        harnessProjectId: "hp-1",
        fromStatus: "building",
        toStatus: "verifying",
        fromBatch: "BL-FAIL",
        toBatch: "BL-FAIL",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T08:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "verifying",
        toStatus: "done",
        fromBatch: "BL-FAIL",
        toBatch: "BL-FAIL",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T08:30:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "building",
        toStatus: "verifying",
        fromBatch: "BL-OK",
        toBatch: "BL-OK",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T09:00:00.000Z")
      },
      {
        harnessProjectId: "hp-1",
        fromStatus: "verifying",
        toStatus: "done",
        fromBatch: "BL-OK",
        toBatch: "BL-OK",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: null,
        observedAt: new Date("2026-12-08T09:40:00.000Z")
      }
    ]);

    const partialFailSpy = vi.fn<BatchCostResolver>(async (_uid, _link, transitions) => {
      if (transitions.some((t) => t.toBatch === "BL-FAIL")) {
        throw new Error("DB timeout on BL-FAIL");
      }
      return {
        batch: "BL-OK",
        totalCostUsd: 8,
        totalComputeTokens: 16_000,
        phases: [],
        reworkCostUsd: 0,
        reworkComputeTokens: 0,
        hasUnpricedUsage: false,
        unpricedComputeTokens: 0,
        windowStartIso: "2026-12-08T09:00:00.000Z",
        windowEndIso: "2026-12-08T09:40:00.000Z"
      };
    });

    const partialReport = await getHarnessAnalytics("tenant-1", { getBatchCost: partialFailSpy });
    expect(partialReport.summary.costAvailable).toBe(true);
    expect(partialReport.summary.totalPricedBatches).toBe(1);
    expect(partialReport.summary.totalCostUsd).toBe(8);
    expect(partialReport.summary.avgCostPerFeatureUsd).toBe(2);

    const nullReport = await getHarnessAnalytics("tenant-1", { getBatchCost: null });
    expect(nullReport.summary.costAvailable).toBe(false);
    expect(nullReport.summary.totalCostUsd).toBeNull();
    expect(nullReport.summary.avgCostPerFeatureUsd).toBeNull();
  });

  it("truncates at 200 when 201 rows are returned and caps cost lookups at 60", async () => {
    const rows = Array.from({ length: 201 }, (_, idx) =>
      makeServerArchiveRow({
        id: `arc-${idx}`,
        batch: `BL-${idx}`,
        doneAt: new Date(Date.UTC(2026, 11, 8, 10, 0, idx)),
        reportedAt: new Date(Date.UTC(2026, 11, 8, 10, 0, idx))
      })
    );
    state.prisma.harnessBatchArchive.findMany.mockResolvedValue(rows);
    state.prisma.harnessTransition.findMany.mockResolvedValue(
      Array.from({ length: 200 }, (_, idx) => [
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
          observedAt: new Date("2026-12-08T09:30:00.000Z")
        }
      ]).flat()
    );

    const costSpy = vi.fn<BatchCostResolver>(async () => null);
    const report = await getHarnessAnalytics("tenant-1", { getBatchCost: costSpy });
    expect(report.truncated).toBe(true);
    expect(report.limit).toBe(MAX_ANALYTICS_ARCHIVES);
    expect(report.summary.totalArchived).toBe(200);
    expect(costSpy.mock.calls.length).toBeLessThanOrEqual(MAX_ANALYTICS_COST_BATCHES);
    expect(costSpy).toHaveBeenCalledTimes(60);
  });
});

describe("BL-PERF-ANALYTICS Evaluator SSR & XSS probes (F002 & F003, en + zh-CN)", () => {
  it.each(["en", "zh-CN"] as const)(
    "renders cost/duration columns conditionally, blocks javascript:/data: XSS, and never emits NaN/Infinity (%s)",
    async (locale) => {
      state.locale = locale;

      const xssInput = [
        makeArchive({
          id: "xss-1",
          batch: "BL-XSS",
          dashboardUrl: "javascript:alert(1)",
          totalCount: 0,
          completedCount: 0,
          fixRounds: 0
        }),
        makeArchive({
          id: "xss-2",
          batch: "BL-DATA",
          dashboardUrl: "data:text/html,<script>alert(1)</script>",
          totalCount: 4,
          completedCount: 4,
          fixRounds: 1,
          firstPass: false
        }),
        makeArchive({
          id: "safe-1",
          batch: "BL-SAFE",
          dashboardUrl: "https://dash.example.test/run/1",
          totalCount: 2,
          completedCount: 2,
          fixRounds: 0
        })
      ];

      // 1) With cost & duration present
      const withBoth = buildHarnessAnalyticsReport(
        xssInput,
        {
          costByArchiveId: new Map([
            [
              "safe-1",
              {
                totalCostUsd: 4.5,
                totalComputeTokens: 9_000,
                reworkCostUsd: 0,
                hasUnpricedUsage: true,
                unpricedComputeTokens: 350
              }
            ]
          ]),
          durationByArchiveId: new Map([["safe-1", 65 * 60_000]])
        },
        { truncated: true, limit: 200 }
      );

      const htmlWithBoth = renderToStaticMarkup(
        createElement("div", null, await HarnessAnalyticsContent({ report: withBoth, timezone: "Asia/Shanghai" }))
      );
      expect(htmlWithBoth).toContain(locale === "zh-CN" ? "成本（单 feature）" : "Cost (per feature)");
      expect(htmlWithBoth).toContain(locale === "zh-CN" ? "阶段耗时" : "Duration");
      expect(htmlWithBoth).toContain("$4.50");
      expect(htmlWithBoth).toContain("1h 5m");
      expect(htmlWithBoth).toContain('href="https://dash.example.test/run/1"');
      expect(htmlWithBoth).not.toContain("javascript:alert");
      expect(htmlWithBoth).not.toContain("data:text/html");
      expect(htmlWithBoth).not.toMatch(/\bNaN\b|\bInfinity\b/);
      expect(htmlWithBoth).toContain(formatDateTimeSeconds("2026-12-08T10:00:00.000Z", "Asia/Shanghai"));

      // 2) Without cost & duration -> columns disappear completely
      const withoutBoth = buildHarnessAnalyticsReport(xssInput);
      const htmlWithoutBoth = renderToStaticMarkup(
        createElement("div", null, await HarnessAnalyticsContent({ report: withoutBoth, timezone: "UTC" }))
      );
      expect(htmlWithoutBoth).not.toContain(locale === "zh-CN" ? "成本（单 feature）" : "Cost (per feature)");
      expect(htmlWithoutBoth).not.toContain(locale === "zh-CN" ? ">阶段耗时<" : ">Duration<");
      expect(htmlWithoutBoth).not.toContain("javascript:alert");
      expect(htmlWithoutBoth).not.toMatch(/\bNaN\b|\bInfinity\b/);

      // 3) Zero-archive & zero-feature edge cases -> zero NaN / Infinity
      const emptyReport = buildHarnessAnalyticsReport([]);
      const htmlEmpty = renderToStaticMarkup(
        createElement("div", null, await HarnessAnalyticsContent({ report: emptyReport, timezone: "UTC" }))
      );
      expect(htmlEmpty).not.toMatch(/\bNaN\b|\bInfinity\b/);

      const zeroFeatureOnly = buildHarnessAnalyticsReport([
        makeArchive({
          id: "zf",
          totalCount: 0,
          completedCount: 0,
          archivedReason: "superseded",
          doneAt: null,
          firstPass: false
        })
      ]);
      const htmlZeroFeature = renderToStaticMarkup(
        createElement("div", null, await HarnessAnalyticsContent({ report: zeroFeatureOnly, timezone: "UTC" }))
      );
      expect(htmlZeroFeature).not.toMatch(/\bNaN\b|\bInfinity\b/);
      expect(htmlZeroFeature).toContain("0/0");

      // 4) HistoryView XSS defense + zero-feature + empty edge cases
      const historyProject = {
        id: "hp-1",
        name: "alpha",
        repoKey: "github.com/acme/alpha",
        project: null,
        batchArchives: [
          {
            id: "h-xss",
            batch: "BL-XSS",
            status: "done",
            fixRounds: 0,
            completedCount: 0,
            totalCount: 0,
            headSha: null,
            signoff: null,
            dashboardUrl: "javascript:alert(1)",
            features: [],
            firstPass: true,
            archivedReason: "done",
            doneAt: new Date("2026-12-08T10:00:00.000Z"),
            reportedAt: new Date("2026-12-08T10:00:00.000Z")
          },
          {
            id: "h-safe",
            batch: "BL-SAFE",
            status: "done",
            fixRounds: 1,
            completedCount: 2,
            totalCount: 2,
            headSha: null,
            signoff: "docs/signoff.md",
            dashboardUrl: "https://dash.example.test/safe",
            features: [{ id: "F1", executor: "generator", status: "completed", title: "f1" }],
            firstPass: false,
            archivedReason: "done",
            doneAt: new Date("2026-12-07T10:00:00.000Z"),
            reportedAt: new Date("2026-12-07T10:00:00.000Z")
          }
        ]
      } as unknown as OwnedHarnessProjectDetail;

      const historyHtml = renderToStaticMarkup(
        createElement("div", null, await HistoryView({ project: historyProject, timezone: "UTC" }))
      );
      expect(historyHtml).toContain('href="https://dash.example.test/safe"');
      expect(historyHtml).not.toContain("javascript:alert");
      expect(historyHtml).not.toMatch(/\bNaN\b|\bInfinity\b/);
      expect(historyHtml).toContain("0/0");
    }
  );
});

describe("BL-PERF-ANALYTICS Evaluator ownedHarnessProjectDetailQuery probes (F003)", () => {
  it("scopes batchArchives by userId, limits take to 50, and orders doneAt desc then reportedAt desc", () => {
    const query = ownedHarnessProjectDetailQuery("hp-99", "tenant-99");
    expect(query.where).toEqual({ id: "hp-99", userId: "tenant-99" });
    expect(query.select.batchArchives.where).toEqual({ userId: "tenant-99" });
    expect(query.select.batchArchives.take).toBe(50);
    expect(query.select.batchArchives.orderBy).toEqual([{ doneAt: "desc" }, { reportedAt: "desc" }]);
    expect(query.select.batchArchives.select).toMatchObject({
      id: true,
      batch: true,
      status: true,
      fixRounds: true,
      completedCount: true,
      totalCount: true,
      headSha: true,
      signoff: true,
      dashboardUrl: true,
      features: true,
      firstPass: true,
      archivedReason: true,
      doneAt: true,
      reportedAt: true
    });
  });
});
