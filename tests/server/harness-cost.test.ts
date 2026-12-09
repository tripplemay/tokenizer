import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRaw: vi.fn(), harnessTransition: { findMany: vi.fn() } },
  getEffectivePrices: vi.fn(),
  cacheStores: [] as Array<Map<string, unknown>>
}));
vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));
vi.mock("../../src/server/model-prices", () => ({ getEffectivePrices: mocks.getEffectivePrices }));
vi.mock("next/cache", () => ({
  unstable_cache: (fn: (...args: unknown[]) => unknown) => {
    const store = new Map<string, unknown>();
    mocks.cacheStores.push(store);
    return (...args: unknown[]) => {
      const key = JSON.stringify(args);
      if (!store.has(key)) store.set(key, Promise.resolve(fn(...args)));
      return store.get(key);
    };
  }
}));

import {
  aggregateOverflowPhases,
  MAX_CURRENT_BATCH_TRANSITIONS,
  MAX_PHASE_INTERVALS,
  CLOSED_BATCH_NOW_MS,
  HARNESS_COST_BOUNDARY_GAP_WARN_MS,
  HARNESS_COST_STALE_WINDOW_MS,
  batchCostCacheNowMs,
  buildPhaseIntervals,
  computeMaxBoundaryGapMs,
  getBatchCost,
  loadCurrentBatchTransitionsMap,
  type TransitionLike
} from "../../src/server/harness-cost";
import { estimateCost } from "../../src/shared/model-pricing";

const NOW = new Date("2026-08-10T12:00:00.000Z");

function t(
  overrides: Partial<Omit<TransitionLike, "observedAt">> & { toStatus: string; observedAt: string }
): TransitionLike {
  return {
    fromStatus: "planning",
    toBatch: "BL-X",
    batchBoundary: false,
    fixRounds: 0,
    ...overrides,
    observedAt: new Date(overrides.observedAt)
  };
}

describe("buildPhaseIntervals（纯函数，无 prisma mock 依赖）", () => {
  it("returns empty for empty transitions", () => {
    expect(buildPhaseIntervals([], NOW)).toEqual([]);
  });

  it("closes the current phase as an open-ended interval at now", () => {
    const intervals = buildPhaseIntervals(
      [
        t({ fromStatus: null, toStatus: "building", observedAt: "2026-08-10T10:00:00.000Z" }),
        t({ toStatus: "verifying", observedAt: "2026-08-10T11:00:00.000Z" })
      ],
      NOW
    );
    expect(intervals).toHaveLength(2);
    expect(intervals[0]).toMatchObject({ phase: "building", openEnded: false });
    expect(intervals[0].end.toISOString()).toBe("2026-08-10T11:00:00.000Z");
    expect(intervals[1]).toMatchObject({ phase: "verifying", openEnded: true });
    expect(intervals[1].end.toISOString()).toBe(NOW.toISOString());
  });

  it("keeps every fixing⟷reverifying round as its own interval with fixRounds snapshots", () => {
    const seq = [
      t({ fromStatus: null, toStatus: "verifying", observedAt: "2026-08-10T08:00:00.000Z" }),
      t({ toStatus: "fixing", fixRounds: 1, observedAt: "2026-08-10T08:30:00.000Z" }),
      t({ toStatus: "reverifying", fixRounds: 1, observedAt: "2026-08-10T09:00:00.000Z" }),
      t({ toStatus: "fixing", fixRounds: 2, observedAt: "2026-08-10T09:30:00.000Z" }),
      t({ toStatus: "reverifying", fixRounds: 2, observedAt: "2026-08-10T10:00:00.000Z" }),
      t({ toStatus: "done", fixRounds: 2, observedAt: "2026-08-10T10:30:00.000Z" })
    ];
    const intervals = buildPhaseIntervals(seq, NOW);
    expect(intervals.map((i) => [i.phase, i.fixRounds])).toEqual([
      ["verifying", 0],
      ["fixing", 1],
      ["reverifying", 1],
      ["fixing", 2],
      ["reverifying", 2],
      ["done", 2]
    ]);
  });

  it("drops pre-boundary intervals when a batchBoundary row switches batches", () => {
    const intervals = buildPhaseIntervals(
      [
        t({ fromStatus: null, toStatus: "building", toBatch: "BL-OLD", observedAt: "2026-08-10T08:00:00.000Z" }),
        t({ toStatus: "done", toBatch: "BL-OLD", observedAt: "2026-08-10T09:00:00.000Z" }),
        t({ toStatus: "building", toBatch: "BL-NEW", batchBoundary: true, observedAt: "2026-08-10T10:00:00.000Z" })
      ],
      NOW
    );
    expect(intervals).toHaveLength(1);
    expect(intervals[0]).toMatchObject({ phase: "building", batch: "BL-NEW" });
    expect(intervals[0].start.toISOString()).toBe("2026-08-10T10:00:00.000Z");
  });

  it("preserves all intervals beyond 60 without mutating phase or fixRounds labels (F-31 fix)", () => {
    const seq: TransitionLike[] = [];
    for (let i = 0; i < MAX_PHASE_INTERVALS + 20; i += 1) {
      seq.push(
        t({
          fromStatus: i === 0 ? null : i % 2 === 0 ? "reverifying" : "fixing",
          toStatus: i % 2 === 0 ? "fixing" : "reverifying",
          fixRounds: Math.floor(i / 2) + 1,
          observedAt: new Date(Date.UTC(2026, 7, 10, 0, i)).toISOString()
        })
      );
    }
    const intervals = buildPhaseIntervals(seq, NOW);
    expect(intervals).toHaveLength(MAX_PHASE_INTERVALS + 20);
    expect(intervals[0]).toMatchObject({ phase: "fixing", fixRounds: 1 });
    expect(intervals[0].start.toISOString()).toBe("2026-08-10T00:00:00.000Z");
    for (let i = 1; i < intervals.length; i += 1) {
      expect(intervals[i].start.getTime()).toBe(intervals[i - 1].end.getTime());
    }
  });

  it("closes a terminal done phase at zero width so a finished batch stops accruing (F-31 fix)", () => {
    const intervals = buildPhaseIntervals(
      [
        t({ fromStatus: null, toStatus: "verifying", observedAt: "2026-08-10T10:00:00.000Z" }),
        t({ toStatus: "done", observedAt: "2026-08-10T11:00:00.000Z" })
      ],
      NOW
    );
    const done = intervals.at(-1)!;
    expect(done.phase).toBe("done");
    expect(done.openEnded).toBe(false);
    expect(done.end.toISOString()).toBe("2026-08-10T11:00:00.000Z");
    // 整批窗口终点 = done 时刻，不随 now 延伸
    expect(done.end.getTime()).toBe(done.start.getTime());
  });

  it("uses strict UTC Date math across a day boundary", () => {
    const intervals = buildPhaseIntervals(
      [
        t({ fromStatus: null, toStatus: "building", observedAt: "2026-08-09T23:59:59.500Z" }),
        t({ toStatus: "verifying", observedAt: "2026-08-10T00:00:00.500Z" })
      ],
      NOW
    );
    expect(intervals[0].start.toISOString()).toBe("2026-08-09T23:59:59.500Z");
    expect(intervals[0].end.toISOString()).toBe("2026-08-10T00:00:00.500Z");
  });

  it("sorts out-of-order transitions before constructing contiguous intervals", () => {
    const intervals = buildPhaseIntervals(
      [
        t({ toStatus: "verifying", observedAt: "2026-08-10T11:00:00.000Z" }),
        t({ fromStatus: null, toStatus: "building", observedAt: "2026-08-10T10:00:00.000Z" })
      ],
      NOW
    );
    expect(intervals.map((interval) => interval.phase)).toEqual(["building", "verifying"]);
    expect(intervals[0].end.getTime()).toBe(intervals[1].start.getTime());
  });

  it("keeps same-millisecond transitions deterministic without negative windows", () => {
    const intervals = buildPhaseIntervals(
      [
        t({ fromStatus: null, toStatus: "building", observedAt: "2026-08-10T10:00:00.000Z" }),
        t({ toStatus: "verifying", observedAt: "2026-08-10T11:00:00.000Z" }),
        t({ toStatus: "fixing", fixRounds: 1, observedAt: "2026-08-10T11:00:00.000Z" })
      ],
      NOW
    );
    expect(intervals.map((interval) => interval.phase)).toEqual(["building", "verifying", "fixing"]);
    expect(intervals[1].end.getTime() - intervals[1].start.getTime()).toBe(0);
    expect(intervals.every((interval) => interval.end.getTime() >= interval.start.getTime())).toBe(true);
  });

  it("clamps an open interval when the caller clock is behind its transition", () => {
    const future = t({ fromStatus: null, toStatus: "building", observedAt: "2026-08-10T13:00:00.000Z" });
    const [interval] = buildPhaseIntervals([future], NOW);
    expect(interval.start.toISOString()).toBe("2026-08-10T13:00:00.000Z");
    expect(interval.end.toISOString()).toBe(interval.start.toISOString());
    expect(interval.openEnded).toBe(true);
  });
});

describe("getBatchCost", () => {
  const PRICES = {
    "gpt-5.6-sol": { input: 2, cacheRead: 0.5, cacheWrite: 2.5, output: 8 }
  } as never;
  const SUMS = { inputTokens: 1_000_000, cachedInputTokens: 400_000, cacheWriteTokens: 100_000, outputTokens: 50_000 };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const store of mocks.cacheStores) store.clear();
    mocks.getEffectivePrices.mockResolvedValue(PRICES);
    mocks.prisma.$queryRaw.mockResolvedValue([
      { intervalIdx: 0n, model: "gpt-5.6-sol", ...SUMS },
      { intervalIdx: 1n, model: "gpt-5.6-sol", ...SUMS }
    ]);
  });

  const TRANSITIONS = [
    t({ fromStatus: null, toStatus: "building", observedAt: "2026-08-10T10:00:00.000Z" }),
    t({ toStatus: "fixing", fixRounds: 1, observedAt: "2026-08-10T11:00:00.000Z" })
  ];

  it("matches the shared estimateCost pricing and billable compute wording exactly", async () => {
    const result = await getBatchCost("user-1", { projectId: "p1", repoKey: null }, TRANSITIONS, NOW.getTime());
    const expectedPerPhase = estimateCost("gpt-5.6-sol", SUMS, PRICES as never)!;
    expect(result).not.toBeNull();
    expect(result!.phases).toHaveLength(2);
    expect(result!.totalCostUsd).toBeCloseTo(expectedPerPhase * 2, 8);
    // compute = max(0, input − cached) + output —— 与 summaries.ts billableOf 一致
    expect(result!.totalComputeTokens).toBe((1_000_000 - 400_000 + 50_000) * 2);
    expect(result!.reworkCostUsd).toBeCloseTo(expectedPerPhase, 8);
    expect(result!.batch).toBe("BL-X");
    // 缓存反序列化安全：返回值时间字段必须已是 ISO 串而非 Date
    expect(typeof result!.windowStartIso).toBe("string");
    expect(result!.phases[0].startIso).toBe("2026-08-10T10:00:00.000Z");
    expect(result!.phases[1].durationMs).toBe(NOW.getTime() - new Date("2026-08-10T11:00:00.000Z").getTime());
    expect(result).toEqual({
      batch: "BL-X",
      totalCostUsd: 3.7,
      totalComputeTokens: 1_300_000,
      phases: [
        {
          phase: "building",
          batch: "BL-X",
          fixRounds: 0,
          startIso: "2026-08-10T10:00:00.000Z",
          endIso: "2026-08-10T11:00:00.000Z",
          openEnded: false,
          durationMs: 3_600_000,
          computeTokens: 650_000,
          costUsd: 1.85,
          unpricedComputeTokens: 0
        },
        {
          phase: "fixing",
          batch: "BL-X",
          fixRounds: 1,
          startIso: "2026-08-10T11:00:00.000Z",
          endIso: "2026-08-10T12:00:00.000Z",
          openEnded: true,
          durationMs: 3_600_000,
          computeTokens: 650_000,
          costUsd: 1.85,
          unpricedComputeTokens: 0
        }
      ],
      reworkCostUsd: 1.85,
      reworkComputeTokens: 650_000,
      hasUnpricedUsage: false,
      unpricedComputeTokens: 0,
      windowStartIso: "2026-08-10T10:00:00.000Z",
      windowEndIso: "2026-08-10T12:00:00.000Z"
    });
  });

  it("splits unpriced-model usage into disclosed unpriced tokens instead of silently dropping it", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([
      { intervalIdx: 0n, model: "gpt-5.6-sol", ...SUMS },
      { intervalIdx: 0n, model: "some-unpriced-model", inputTokens: 100_000n, cachedInputTokens: 0n, cacheWriteTokens: 0n, outputTokens: 20_000n },
      { intervalIdx: 1n, model: "gpt-5.6-sol", ...SUMS },
      { intervalIdx: 1n, model: "some-unpriced-model", inputTokens: 100_000n, cachedInputTokens: 0n, cacheWriteTokens: 0n, outputTokens: 20_000n }
    ]);
    const result = await getBatchCost("user-1", { projectId: "p1", repoKey: null }, TRANSITIONS, NOW.getTime());
    const priced = estimateCost("gpt-5.6-sol", SUMS, PRICES as never)!;
    // costUsd 只含已定价模型；unpriced tokens 显式披露且仍计入 compute
    expect(result!.totalCostUsd).toBeCloseTo(priced * 2, 8);
    expect(result!.hasUnpricedUsage).toBe(true);
    expect(result!.unpricedComputeTokens).toBe(120_000 * 2);
    expect(result!.totalComputeTokens).toBe((1_000_000 - 400_000 + 50_000 + 120_000) * 2);
    expect(result!.phases[0].unpricedComputeTokens).toBe(120_000);
  });

  it("uses one [start, end) range-join query keyed by projectId for every interval", async () => {
    await getBatchCost("user-1", { projectId: "p1", repoKey: "github.com/a/b" }, TRANSITIONS, NOW.getTime());
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledOnce();
    const query = mocks.prisma.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
    expect(query.text).toContain('usage."occurredAt" >= intervals."startAt"');
    expect(query.text).toContain('usage."occurredAt" < intervals."endAt"');
    expect(query.text).toContain('usage."projectId" =');
    expect(query.text).not.toContain('usage."repoKey" =');
    expect(query.values).toEqual(expect.arrayContaining(["user-1", "p1"]));
  });

  it("falls back to repoKey when projectId is null", async () => {
    await getBatchCost("user-1", { projectId: null, repoKey: "github.com/a/b" }, TRANSITIONS, NOW.getTime());
    const query = mocks.prisma.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
    expect(query.text).toContain('usage."repoKey" =');
    expect(query.text).toContain('usage."occurredAt" >=');
    expect(query.text).toContain('usage."occurredAt" <');
    expect(query.values).toContain("github.com/a/b");
  });

  it("adds scalar occurredAt minStart/maxEnd bounds to loadPhaseUsage", async () => {
    await getBatchCost("user-1", { projectId: "p1", repoKey: null }, TRANSITIONS, NOW.getTime());
    const query = mocks.prisma.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
    expect(query.text).toContain('usage."occurredAt" >=');
    expect(query.text).toContain('usage."occurredAt" <');
    expect(query.text).toContain("::timestamp");
    expect(query.values).toEqual(
      expect.arrayContaining([
        new Date("2026-08-10T10:00:00.000Z"),
        NOW
      ])
    );
  });

  it("short-circuits zero-width done-only transitions without touching the database", async () => {
    const doneOnly = [t({ fromStatus: null, toStatus: "done", observedAt: "2026-08-10T10:00:00.000Z" })];
    const result = await getBatchCost("user-1", { projectId: "p1", repoKey: null }, doneOnly, NOW.getTime());
    expect(result).toEqual({
      batch: "BL-X",
      totalCostUsd: 0,
      totalComputeTokens: 0,
      phases: [
        {
          phase: "done",
          batch: "BL-X",
          fixRounds: 0,
          startIso: "2026-08-10T10:00:00.000Z",
          endIso: "2026-08-10T10:00:00.000Z",
          openEnded: false,
          durationMs: 0,
          computeTokens: 0,
          costUsd: 0,
          unpricedComputeTokens: 0
        }
      ],
      reworkCostUsd: 0,
      reworkComputeTokens: 0,
      hasUnpricedUsage: false,
      unpricedComputeTokens: 0,
      windowStartIso: "2026-08-10T10:00:00.000Z",
      windowEndIso: "2026-08-10T10:00:00.000Z"
    });
    expect(mocks.getEffectivePrices).not.toHaveBeenCalled();
    expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("returns null without touching the database when both link keys are null", async () => {
    const result = await getBatchCost("user-1", { projectId: null, repoKey: null }, TRANSITIONS, NOW.getTime());
    expect(result).toBeNull();
    expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("returns null for empty transitions without touching the database", async () => {
    const result = await getBatchCost("user-1", { projectId: "p1", repoKey: null }, [], NOW.getTime());
    expect(result).toBeNull();
    expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("normalizes closed batches to one permanent cache key across 30-second windows", async () => {
    const closed = [
      t({ fromStatus: null, toStatus: "building", observedAt: "2026-08-10T10:00:00.000Z" }),
      t({ toStatus: "done", observedAt: "2026-08-10T11:00:00.000Z" })
    ];
    expect(batchCostCacheNowMs(closed, NOW.getTime())).toBe(CLOSED_BATCH_NOW_MS);
    expect(batchCostCacheNowMs(closed, NOW.getTime() + 60_000)).toBe(CLOSED_BATCH_NOW_MS);

    await getBatchCost("closed-user", { projectId: "p1", repoKey: null }, closed, NOW.getTime());
    await getBatchCost("closed-user", { projectId: "p1", repoKey: null }, closed, NOW.getTime() + 60_000);
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledOnce();
  });

  it("keeps active batches on distinct quantized-window cache keys", async () => {
    expect(batchCostCacheNowMs(TRANSITIONS, NOW.getTime())).toBe(NOW.getTime());
    expect(batchCostCacheNowMs(TRANSITIONS, NOW.getTime() + 60_000)).toBe(NOW.getTime() + 60_000);

    await getBatchCost("active-user", { projectId: "p1", repoKey: null }, TRANSITIONS, NOW.getTime());
    await getBatchCost("active-user", { projectId: "p1", repoKey: null }, TRANSITIONS, NOW.getTime() + 60_000);
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("caps stale non-done batches at reportedAt after 15min offline and freezes cache key", async () => {
    const staleReportedAt = new Date(NOW.getTime() - HARNESS_COST_STALE_WINDOW_MS - 60_000);
    const activeReportedAt = new Date(NOW.getTime() - HARNESS_COST_STALE_WINDOW_MS + 60_000);

    const cappedIntervals = buildPhaseIntervals(TRANSITIONS, NOW, { reportedAt: staleReportedAt });
    const cappedLast = cappedIntervals.at(-1)!;
    expect(cappedLast.openEnded).toBe(false);
    expect(cappedLast.staleClosed).toBe(true);
    expect(cappedLast.end.getTime()).toBe(staleReportedAt.getTime());

    // Active within 15min remains openEnded
    const liveIntervals = buildPhaseIntervals(TRANSITIONS, NOW, { reportedAt: activeReportedAt });
    expect(liveIntervals.at(-1)!.openEnded).toBe(true);
    expect(liveIntervals.at(-1)!.staleClosed).toBeUndefined();

    // Cache key freezes deterministically once stale across subsequent 30s ticks
    const expectedFrozenKey = staleReportedAt.getTime() + HARNESS_COST_STALE_WINDOW_MS + 1;
    expect(batchCostCacheNowMs(TRANSITIONS, NOW.getTime(), { reportedAt: staleReportedAt })).toBe(expectedFrozenKey);
    expect(batchCostCacheNowMs(TRANSITIONS, NOW.getTime() + 120_000, { reportedAt: staleReportedAt })).toBe(
      expectedFrozenKey
    );

    const r1 = await getBatchCost("stale-user", { projectId: "p1", repoKey: null }, TRANSITIONS, NOW.getTime(), {
      reportedAt: staleReportedAt
    });
    const r2 = await getBatchCost("stale-user", { projectId: "p1", repoKey: null }, TRANSITIONS, NOW.getTime() + 120_000, {
      reportedAt: staleReportedAt
    });
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledOnce();
    expect(r1).toMatchObject({
      staleCapped: true,
      staleCappedAtIso: staleReportedAt.toISOString(),
      windowEndIso: staleReportedAt.toISOString()
    });
    expect(r1?.phases.at(-1)).toMatchObject({ openEnded: false, staleClosed: true });
    expect(r2).toEqual(r1);
  });

  it("prices all >60 intervals accurately without relabeling phases and aggregates display rows cleanly", async () => {
    const seq: TransitionLike[] = [];
    for (let i = 0; i < 75; i += 1) {
      const isFixing = i >= 45;
      seq.push(
        t({
          fromStatus: i === 0 ? null : isFixing ? "fixing" : "building",
          toStatus: isFixing ? "fixing" : "building",
          fixRounds: isFixing ? 1 : 0,
          observedAt: new Date(Date.UTC(2026, 7, 10, 0, i)).toISOString()
        })
      );
    }

    mocks.prisma.$queryRaw.mockResolvedValue(
      Array.from({ length: 75 }, (_, intervalIdx) => ({
        intervalIdx,
        model: "gpt-5.6-sol",
        inputTokens: 0n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        outputTokens: 1_000n
      }))
    );

    const result = await getBatchCost(
      "agg-user",
      { projectId: "p1", repoKey: null },
      seq,
      Date.UTC(2026, 7, 10, 1, 16)
    );
    expect(result).not.toBeNull();
    expect(result!.phasesAggregated).toBe(true);
    expect(result!.phases.length).toBeLessThanOrEqual(MAX_PHASE_INTERVALS);
    expect(result!.phases.map((p) => [p.phase, p.fixRounds, p.aggregatedCount])).toEqual([
      ["building", 0, 45],
      ["fixing", 1, 30]
    ]);
    expect(result!.totalComputeTokens).toBe(75_000);
    expect(result!.reworkComputeTokens).toBe(30_000);

    const small = aggregateOverflowPhases(result!.phases, 60);
    expect(small.aggregated).toBe(false);
  });

  it("computes max observedAfter gap only for the current batch and flags >= 5m gaps", async () => {
    const seq: TransitionLike[] = [
      t({
        fromStatus: null,
        toStatus: "building",
        toBatch: "BL-OLD",
        observedAfter: "2026-08-10T01:00:00.000Z",
        observedAt: "2026-08-10T05:00:00.000Z"
      }),
      t({
        fromStatus: "done",
        toStatus: "building",
        toBatch: "BL-CUR",
        batchBoundary: true,
        observedAfter: "2026-08-10T09:50:00.000Z",
        observedAt: "2026-08-10T10:00:00.000Z"
      }),
      t({
        fromStatus: "building",
        toStatus: "verifying",
        toBatch: "BL-CUR",
        observedAfter: "2026-08-10T10:59:00.000Z",
        observedAt: "2026-08-10T11:00:00.000Z"
      })
    ];
    expect(computeMaxBoundaryGapMs(seq)).toBe(10 * 60_000);
    expect(HARNESS_COST_BOUNDARY_GAP_WARN_MS).toBe(5 * 60_000);

    const res = await getBatchCost("gap-user", { projectId: "p1", repoKey: null }, seq, NOW.getTime());
    expect(res).toMatchObject({
      maxBoundaryGapMs: 10 * 60_000,
      hasLargeBoundaryGap: true
    });
  });

  it("loadCurrentBatchTransitionsMap keeps >100 current-batch transitions and marks >maxTransitions truncated", async () => {
    const rows = Array.from({ length: 121 }, (_, idx) => ({
      harnessProjectId: "hp-1",
      fromStatus: idx === 0 ? "done" : "building",
      toStatus: idx % 2 === 0 ? "building" : "verifying",
      toBatch: "BL-BIG",
      batchBoundary: idx === 0,
      fixRounds: 0,
      observedAfter: null,
      observedAt: new Date(Date.UTC(2026, 7, 10, 0, idx))
    }));
    mocks.prisma.$queryRaw.mockResolvedValueOnce(rows);

    const fullMap = await loadCurrentBatchTransitionsMap("user-1", ["hp-1", "hp-empty"]);
    expect(fullMap.get("hp-1")).toMatchObject({ truncated: false });
    expect(fullMap.get("hp-1")?.transitions).toHaveLength(121);
    expect(fullMap.get("hp-empty")).toEqual({ transitions: [], truncated: false });
    expect(MAX_CURRENT_BATCH_TRANSITIONS).toBe(500);

    mocks.prisma.$queryRaw.mockResolvedValueOnce(rows);
    const cappedMap = await loadCurrentBatchTransitionsMap("user-1", ["hp-1"], 120);
    expect(cappedMap.get("hp-1")?.truncated).toBe(true);
    expect(cappedMap.get("hp-1")?.transitions).toHaveLength(120);
    expect((cappedMap.get("hp-1")?.transitions[0].observedAt as Date).toISOString()).toBe("2026-08-10T00:01:00.000Z");
  });
});
