/**
 * Evaluator adversarial & structural test suite for BL-DATA-COST-HARDENING (F005).
 *
 * Designed for shallow-clone CI and CRLF/LF cross-filesystem portability:
 * - Never queries deep git history.
 * - Normalizes all SQL/source reads with `.replace(/\r\n/g, "\n")`.
 */
import * as React from "react";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prerenderToNodeStream } from "react-dom/static";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_FEATURE_VERSION,
  MIN_AGENT_FEATURE_VERSION
} from "@/shared/agent-feature-version";
import {
  EQUIVALENT_LOOKBACK_DAYS,
  EQUIVALENT_SNAPSHOT_BUFFER_DAYS
} from "@/shared/subscription-equivalent";
import {
  dedupeLatestQuotaRows,
  persistQuotaSnapshotBatch,
  QUOTA_PRUNE_BATCH_LIMIT,
  QUOTA_PRUNE_INTERVAL_MS,
  QUOTA_SNAPSHOT_RETENTION_DAYS,
  resetQuotaPruneThrottleForTests,
  type QuotaPersistenceClient,
  type QuotaPersistRow
} from "@/server/quota-retention";
import type { BatchCost, TransitionLike } from "@/server/harness-cost";

const ROOT = join(__dirname, "..", "..");
const readNormalized = (relPath: string): string =>
  readFileSync(join(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");

// ---- Shared mocks for SSR / server modules ---------------------------------

const mockState = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  effectivePrices: {
    "claude-sonnet-4-6": {
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75
    }
  },
  activeLocale: "en" as "en" | "zh-CN"
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: <T extends (...args: never[]) => unknown>(fn: T) => fn };
});

vi.mock("next/cache", () => ({
  unstable_cache: (fn: unknown) => fn,
  revalidateTag: () => undefined
}));

vi.mock("@/server/db", () => ({
  prisma: {
    $queryRaw: mockState.queryRaw
  }
}));

vi.mock("@/server/model-prices", () => ({
  getEffectivePrices: vi.fn(async () => mockState.effectivePrices)
}));

vi.mock("next-intl/server", () => {
  const enMessages = JSON.parse(readNormalized("messages/en.json")) as Record<string, unknown>;
  const zhMessages = JSON.parse(readNormalized("messages/zh-CN.json")) as Record<string, unknown>;

  function resolve(root: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((node, part) => {
      if (node && typeof node === "object" && part in (node as Record<string, unknown>)) {
        return (node as Record<string, unknown>)[part];
      }
      return undefined;
    }, root);
  }

  function makeTranslator(namespace?: string) {
    const bundle = mockState.activeLocale === "zh-CN" ? zhMessages : enMessages;
    const base = namespace ? resolve(bundle, namespace) : bundle;
    if (base === undefined) throw new Error(`missing i18n namespace: ${namespace}`);
    const t = (key: string, values?: Record<string, unknown>): string => {
      const raw = resolve(base, key);
      if (typeof raw !== "string") {
        throw new Error(`missing i18n message: ${namespace ?? ""}.${key}`);
      }
      return raw.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name]));
    };
    t.has = (key: string): boolean => typeof resolve(base, key) === "string";
    return t;
  }

  return {
    getTranslations: async (namespace?: string) => makeTranslator(namespace)
  };
});

(globalThis as Record<string, unknown>).React = React;

const { getQuotaLatest } = await import("@/server/quota");
const {
  batchCostCacheNowMs,
  buildPhaseIntervals,
  computeMaxBoundaryGapMs,
  getBatchCost,
  HARNESS_COST_BOUNDARY_GAP_WARN_MS,
  HARNESS_COST_STALE_WINDOW_MS,
  loadCurrentBatchTransitionsMap,
  MAX_CURRENT_BATCH_TRANSITIONS,
  MAX_PHASE_INTERVALS
} = await import("@/server/harness-cost");
const { BatchCostSection } = await import("../../app/harness/[id]/views");

async function renderToHtml(element: React.ReactElement): Promise<string> {
  const { prelude } = await prerenderToNodeStream(element);
  const chunks: Buffer[] = [];
  for await (const chunk of prelude) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function makeQuotaRow(overrides: Partial<QuotaPersistRow> = {}): QuotaPersistRow {
  return {
    userId: "user-eval",
    provider: "codex-chatgpt",
    accountKey: "acct-1",
    windowKey: "5h",
    utilization: new Prisma.Decimal("0.4000"),
    usedRaw: 40n,
    limitRaw: 100n,
    unit: "pct",
    resetsAt: new Date("2026-12-10T00:00:00.000Z"),
    capturedAt: new Date("2026-12-09T04:00:00.000Z"),
    capturedBy: "dev-eval",
    rawJson: { ok: true },
    ...overrides
  };
}

function sqlShape(sql: Prisma.Sql): string {
  return sql.strings.join(" ? ").replace(/\s+/g, " ").trim();
}

describe("BL-DATA-COST-HARDENING Evaluator Adversarial Probes", () => {
  beforeEach(() => {
    resetQuotaPruneThrottleForTests();
    mockState.queryRaw.mockReset();
    mockState.activeLocale = "en";
  });

  // --------------------------------------------------------------------------
  // F-37: QuotaLatest + 45d Retention + Monotonic UPSERT + Throttle
  // --------------------------------------------------------------------------
  describe("F-37 quota retention & QuotaLatest contracts", () => {
    it("maintains strict 45d > 38d safety margin above subscription-equivalent lookback", () => {
      expect(EQUIVALENT_LOOKBACK_DAYS + EQUIVALENT_SNAPSHOT_BUFFER_DAYS).toBe(38);
      expect(QUOTA_SNAPSHOT_RETENTION_DAYS).toBe(45);
      expect(QUOTA_SNAPSHOT_RETENTION_DAYS).toBeGreaterThan(
        EQUIVALENT_LOOKBACK_DAYS + EQUIVALENT_SNAPSHOT_BUFFER_DAYS
      );
      expect(QUOTA_PRUNE_BATCH_LIMIT).toBe(2000);
    });

    it("dedupeLatestQuotaRows keeps latest capturedAt and breaks exact ties toward later row", () => {
      const r1 = makeQuotaRow({
        utilization: new Prisma.Decimal("0.1000"),
        capturedAt: new Date("2026-12-09T01:00:00.000Z")
      });
      const r2 = makeQuotaRow({
        utilization: new Prisma.Decimal("0.9000"),
        capturedAt: new Date("2026-12-09T03:00:00.000Z")
      });
      const r3 = makeQuotaRow({
        utilization: new Prisma.Decimal("0.2000"),
        capturedAt: new Date("2026-12-09T02:00:00.000Z")
      });
      const tieA = makeQuotaRow({
        windowKey: "weekly",
        utilization: new Prisma.Decimal("0.3000"),
        capturedAt: new Date("2026-12-09T04:00:00.000Z")
      });
      const tieB = makeQuotaRow({
        windowKey: "weekly",
        utilization: new Prisma.Decimal("0.3500"),
        capturedAt: new Date("2026-12-09T04:00:00.000Z")
      });

      const deduped = dedupeLatestQuotaRows([r1, r2, r3, tieA, tieB]);
      expect(deduped).toHaveLength(2);
      expect(deduped.find((r) => r.windowKey === "5h")?.utilization?.toString()).toBe("0.9");
      expect(deduped.find((r) => r.windowKey === "weekly")?.utilization?.toString()).toBe("0.35");
    });

    it("emits monotonic UPSERT SQL and bounded ctid LIMIT prune, isolates throttle per user, and leaves throttle open on prune failure", async () => {
      const txSql: Prisma.Sql[] = [];
      const rootSql: Prisma.Sql[] = [];
      let failPrune = false;

      const createMany = vi.fn(async ({ data }: { data: QuotaPersistRow[] }) => ({ count: data.length }));
      const client: QuotaPersistenceClient = {
        quotaSnapshot: { createMany },
        $executeRaw: vi.fn(async (sql: Prisma.Sql) => {
          rootSql.push(sql);
          if (failPrune) throw new Error("simulated lock timeout");
          return 7;
        }),
        $transaction: vi.fn(async (fn) =>
          fn({
            quotaSnapshot: { createMany },
            $executeRaw: vi.fn(async (sql: Prisma.Sql) => {
              txSql.push(sql);
              return 1;
            })
          })
        ) as unknown as NonNullable<QuotaPersistenceClient["$transaction"]>
      };

      const t0 = new Date("2026-12-09T00:00:00.000Z");

      // User A fails prune -> must not throw, and must NOT advance throttle clock
      failPrune = true;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const resErr = await persistQuotaSnapshotBatch(client, {
        userId: "user-A",
        rows: [makeQuotaRow({ userId: "user-A", capturedAt: t0 })],
        now: t0
      });
      errSpy.mockRestore();
      expect(resErr).toEqual({ count: 1, prunedCount: 0 });
      expect(sqlShape(txSql[0])).toContain(
        'WHERE EXCLUDED."capturedAt" >= "QuotaLatest"."capturedAt"'
      );

      // Next call for User A 1s later MUST retry prune because previous failure did not advance clock
      failPrune = false;
      const t1 = new Date(t0.getTime() + 1000);
      const resRetry = await persistQuotaSnapshotBatch(client, {
        userId: "user-A",
        rows: [makeQuotaRow({ userId: "user-A", capturedAt: t1 })],
        now: t1
      });
      expect(resRetry.prunedCount).toBe(7);
      const pruneQuery = rootSql.at(-1)!;
      expect(sqlShape(pruneQuery)).toContain('DELETE FROM "QuotaSnapshot" WHERE ctid IN');
      expect(pruneQuery.values).toContain(QUOTA_PRUNE_BATCH_LIMIT);

      // User A 1 min later is throttled; User B at same timestamp is NOT throttled
      const t2 = new Date(t1.getTime() + 60_000);
      const resThrottled = await persistQuotaSnapshotBatch(client, {
        userId: "user-A",
        rows: [makeQuotaRow({ userId: "user-A", capturedAt: t2 })],
        now: t2
      });
      expect(resThrottled.prunedCount).toBe(0);

      const resUserB = await persistQuotaSnapshotBatch(client, {
        userId: "user-B",
        rows: [makeQuotaRow({ userId: "user-B", capturedAt: t2 })],
        now: t2
      });
      expect(resUserB.prunedCount).toBe(7);

      // After 6h interval expires, User A prunes again
      const tAfter6h = new Date(t1.getTime() + QUOTA_PRUNE_INTERVAL_MS);
      const resAfter6h = await persistQuotaSnapshotBatch(client, {
        userId: "user-A",
        rows: [makeQuotaRow({ userId: "user-A", capturedAt: tAfter6h })],
        now: tAfter6h
      });
      expect(resAfter6h.prunedCount).toBe(7);
    });

    it("getQuotaLatest reads QuotaLatest primarily and falls back to QuotaSnapshot only when empty", async () => {
      const sampleRow = {
        provider: "codex-chatgpt",
        windowKey: "5h",
        accountKey: "acct-1",
        utilization: "0.7200",
        usedRaw: 72n,
        limitRaw: 100n,
        unit: "pct",
        resetsAt: null,
        capturedAt: new Date("2026-12-09T03:00:00.000Z"),
        capturedBy: "dev-1",
        deviceName: "Workstation",
        rawJson: null
      };

      // Primary hit: only 1 query issued
      mockState.queryRaw.mockResolvedValueOnce([sampleRow]);
      const primary = await getQuotaLatest("user-primary");
      expect(mockState.queryRaw).toHaveBeenCalledTimes(1);
      const q1 = mockState.queryRaw.mock.calls[0][0];
      const q1Sql = Array.isArray(q1) ? q1.join(" ? ") : String(q1.strings.join(" ? "));
      expect(q1Sql).toContain('FROM "QuotaLatest"');
      expect(primary.byProvider["codex-chatgpt"]?.windows[0]?.utilization).toBe(0.72);

      // Empty QuotaLatest -> falls back to QuotaSnapshot DISTINCT ON
      mockState.queryRaw.mockReset();
      mockState.queryRaw.mockResolvedValueOnce([]);
      mockState.queryRaw.mockResolvedValueOnce([sampleRow]);
      const fallback = await getQuotaLatest("user-fallback");
      expect(mockState.queryRaw).toHaveBeenCalledTimes(2);
      const q2 = mockState.queryRaw.mock.calls[1][0];
      const q2Sql = Array.isArray(q2) ? q2.join(" ? ") : String(q2.strings.join(" ? "));
      expect(q2Sql).toContain('FROM "QuotaSnapshot"');
      expect(fallback.byProvider["codex-chatgpt"]?.capturedBy).toEqual({
        id: "dev-1",
        name: "Workstation"
      });
    });
  });

  // --------------------------------------------------------------------------
  // F-31: Stale Cap, Cache Key Freeze, Zero Relabeling, Gaps & CTE Loader
  // --------------------------------------------------------------------------
  describe("F-31 harness-cost hardening", () => {
    it("caps stale non-done phases at max(open.start, reportedAt), freezes cache key, and resumes live when reportedAt advances", () => {
      expect(HARNESS_COST_STALE_WINDOW_MS).toBe(15 * 60 * 1000);
      const start = new Date("2026-12-09T01:00:00.000Z");
      const reportedAt = new Date("2026-12-09T01:10:00.000Z");
      const transitions: TransitionLike[] = [
        {
          fromStatus: null,
          toStatus: "building",
          toBatch: "B-STALE",
          batchBoundary: true,
          fixRounds: 0,
          observedAt: start
        }
      ];

      // Stale at +20m after reportedAt
      const now1 = new Date(reportedAt.getTime() + 20 * 60 * 1000);
      const now2 = new Date(reportedAt.getTime() + 90 * 60 * 1000);
      const iv1 = buildPhaseIntervals(transitions, now1, { reportedAt });
      expect(iv1[0]).toMatchObject({
        openEnded: false,
        staleClosed: true,
        end: reportedAt
      });

      // Cache key is frozen across arbitrary later ticks while reportedAt does not move
      const key1 = batchCostCacheNowMs(transitions, now1.getTime(), { reportedAt });
      const key2 = batchCostCacheNowMs(transitions, now2.getTime(), { reportedAt });
      expect(key1).toBe(reportedAt.getTime() + HARNESS_COST_STALE_WINDOW_MS + 1);
      expect(key2).toBe(key1);

      // Edge case: reportedAt earlier than open.start -> caps at open.start (no negative duration)
      const earlierReportedAt = new Date(start.getTime() - 5 * 60 * 1000);
      const ivEarly = buildPhaseIntervals(transitions, now1, { reportedAt: earlierReportedAt });
      expect(ivEarly[0].end.getTime()).toBe(start.getTime());
      expect(ivEarly[0].staleClosed).toBe(true);

      // Live resumption when reportedAt advances within 15m of now
      const freshReportedAt = new Date(now2.getTime() - 2 * 60 * 1000);
      const ivLive = buildPhaseIntervals(transitions, now2, { reportedAt: freshReportedAt });
      expect(ivLive[0]).toMatchObject({ openEnded: true, end: now2 });
      expect(ivLive[0].staleClosed).toBeUndefined();
      expect(batchCostCacheNowMs(transitions, now2.getTime(), { reportedAt: freshReportedAt })).toBe(
        now2.getTime()
      );
    });

    it("preserves exact totalCostUsd and reworkCostUsd across >60 intervals without relabeling phases", async () => {
      expect(MAX_PHASE_INTERVALS).toBe(60);
      const baseMs = Date.parse("2026-12-09T00:00:00.000Z");
      const transitions: TransitionLike[] = [];
      const phases = ["building", "verifying", "fixing", "reverifying"] as const;
      for (let i = 0; i < 75; i++) {
        transitions.push({
          fromStatus: i === 0 ? null : phases[(i - 1) % phases.length],
          toStatus: phases[i % phases.length],
          toBatch: "B-75",
          batchBoundary: i === 0,
          fixRounds: (i % 3) + 1,
          observedAt: new Date(baseMs + i * 60_000)
        });
      }
      transitions.push({
        fromStatus: "reverifying",
        toStatus: "done",
        toBatch: "B-75",
        batchBoundary: false,
        fixRounds: 3,
        observedAt: new Date(baseMs + 75 * 60_000)
      });

      // Mock UsageEvent rows: 1M input + 0 output on claude-sonnet-4-6 ($3) per building interval (idx % 4 === 0)
      // and 1M output ($15) per fixing interval (idx % 4 === 2)
      const usageRows: Array<{
        intervalIdx: bigint;
        model: string;
        inputTokens: bigint;
        cachedInputTokens: bigint;
        cacheWriteTokens: bigint;
        outputTokens: bigint;
      }> = [];
      let expectedTotal = 0;
      let expectedRework = 0;
      for (let i = 0; i < 75; i++) {
        if (i % 4 === 0) {
          usageRows.push({
            intervalIdx: BigInt(i),
            model: "claude-sonnet-4-6",
            inputTokens: 1_000_000n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 0n
          });
          expectedTotal += 3;
        } else if (i % 4 === 2) {
          usageRows.push({
            intervalIdx: BigInt(i),
            model: "claude-sonnet-4-6",
            inputTokens: 0n,
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            outputTokens: 1_000_000n
          });
          expectedTotal += 15;
          expectedRework += 15;
        }
      }
      mockState.queryRaw.mockResolvedValueOnce(usageRows);

      const cost = await getBatchCost(
        "user-eval",
        { projectId: "proj-1", repoKey: "github.com/eval/repo" },
        transitions,
        baseMs + 80 * 60_000
      );
      expect(cost).not.toBeNull();
      expect(cost!.phasesAggregated).toBe(true);
      expect(cost!.phases.length).toBeLessThanOrEqual(MAX_PHASE_INTERVALS);
      expect(cost!.phases.some((p) => (p.aggregatedCount ?? 1) > 1)).toBe(true);
      expect(cost!.totalCostUsd).toBeCloseTo(expectedTotal, 6);
      expect(cost!.reworkCostUsd).toBeCloseTo(expectedRework, 6);
      expect(cost!.phases.some((p) => p.phase === "fixing" && p.costUsd > 0)).toBe(true);
      expect(cost!.phases.some((p) => p.phase === "building" && p.costUsd > 0)).toBe(true);
    });

    it("computeMaxBoundaryGapMs ignores pre-boundary gaps and flags >=5m gaps only in current batch", () => {
      expect(HARNESS_COST_BOUNDARY_GAP_WARN_MS).toBe(5 * 60 * 1000);
      const t0 = Date.parse("2026-12-09T00:00:00.000Z");
      const transitions: TransitionLike[] = [
        {
          fromStatus: null,
          toStatus: "building",
          toBatch: "B-OLD",
          batchBoundary: true,
          fixRounds: 0,
          observedAfter: new Date(t0 - 3_600_000), // 60m gap in OLD batch -> must be excluded
          observedAt: new Date(t0)
        },
        {
          fromStatus: "done",
          toStatus: "planning",
          toBatch: "B-CUR",
          batchBoundary: true,
          fixRounds: 0,
          observedAfter: new Date(t0 + 60_000),
          observedAt: new Date(t0 + 4 * 60_000 + 59_000) // 3m59s < 5m
        }
      ];

      const gapUnder = computeMaxBoundaryGapMs(transitions);
      expect(gapUnder).toBe(3 * 60_000 + 59_000);
      expect(gapUnder).toBeLessThan(HARNESS_COST_BOUNDARY_GAP_WARN_MS);

      transitions.push({
        fromStatus: "planning",
        toStatus: "building",
        toBatch: "B-CUR",
        batchBoundary: false,
        fixRounds: 0,
        observedAfter: new Date(t0 + 5 * 60_000),
        observedAt: new Date(t0 + 10 * 60_000) // exact 5m gap
      });
      const gapExact = computeMaxBoundaryGapMs(transitions);
      expect(gapExact).toBe(5 * 60_000);
      expect(gapExact).toBeGreaterThanOrEqual(HARNESS_COST_BOUNDARY_GAP_WARN_MS);
    });

    it("loadCurrentBatchTransitionsMap issues single CTE SQL with 500 cap + lookahead truncation", async () => {
      expect(MAX_CURRENT_BATCH_TRANSITIONS).toBe(500);
      const baseMs = Date.parse("2026-12-09T00:00:00.000Z");
      // Return 5 rows for maxTransitions=4 (4 + 1 lookahead => truncated: true, keeps newest 4)
      mockState.queryRaw.mockResolvedValueOnce(
        Array.from({ length: 5 }, (_, i) => ({
          harnessProjectId: "hp-cap",
          fromStatus: i === 0 ? null : "building",
          toStatus: "fixing",
          toBatch: "B-CAP",
          batchBoundary: i === 0,
          fixRounds: i,
          observedAfter: new Date(baseMs + i * 60_000 - 5000),
          observedAt: new Date(baseMs + i * 60_000)
        }))
      );

      const map = await loadCurrentBatchTransitionsMap("user-eval", ["hp-cap", "hp-empty"], 4);
      expect(mockState.queryRaw).toHaveBeenCalledTimes(1);
      const sql = sqlShape(mockState.queryRaw.mock.calls[0][0]);
      expect(sql).toContain("WITH latest_boundary AS");
      expect(sql).toContain('t."batchBoundary" = true');
      expect(sql).toContain("ROW_NUMBER() OVER");
      expect(sql).toContain("WHERE rn <=");
      expect(mockState.queryRaw.mock.calls[0][0].values).toContain(5);

      expect(map.get("hp-empty")).toEqual({ transitions: [], truncated: false });
      const capped = map.get("hp-cap")!;
      expect(capped.truncated).toBe(true);
      expect(capped.transitions).toHaveLength(4);
      expect(capped.transitions[0].fixRounds).toBe(1);
      expect(capped.transitions[3].fixRounds).toBe(4);
    });
  });

  // --------------------------------------------------------------------------
  // F004: SSR BatchCostSection & Bilingual i18n Symmetry
  // --------------------------------------------------------------------------
  describe("F004 SSR rendering & i18n symmetry", () => {
    it("renders staleCapped, hasLargeBoundaryGap, phasesAggregated, and transitionsTruncated in BatchCostSection SSR", async () => {
      const enMessages = JSON.parse(readNormalized("messages/en.json")) as {
        harness: { status: { phase: Record<string, string> } };
      };
      const statusT = ((key: string) => {
        const clean = key.replace(/^phase\./, "");
        return enMessages.harness.status.phase[clean] ?? clean;
      }) as Parameters<typeof BatchCostSection>[0]["statusT"] & { has: (k: string) => boolean };
      statusT.has = (key: string) =>
        key.replace(/^phase\./, "") in enMessages.harness.status.phase;

      const batchCost: BatchCost = {
        batch: "BL-DATA-COST-HARDENING",
        totalCostUsd: 12.34,
        totalComputeTokens: 123_456,
        reworkCostUsd: 2.5,
        reworkComputeTokens: 25_000,
        hasUnpricedUsage: false,
        unpricedComputeTokens: 0,
        windowStartIso: "2026-12-09T01:00:00.000Z",
        windowEndIso: "2026-12-09T02:00:00.000Z",
        staleCapped: true,
        staleCappedAtIso: "2026-12-09T02:00:00.000Z",
        phasesAggregated: true,
        transitionsTruncated: true,
        maxBoundaryGapMs: 7 * 60 * 1000,
        hasLargeBoundaryGap: true,
        phases: [
          {
            phase: "fixing",
            batch: "BL-DATA-COST-HARDENING",
            fixRounds: 2,
            startIso: "2026-12-09T01:00:00.000Z",
            endIso: "2026-12-09T02:00:00.000Z",
            openEnded: false,
            staleClosed: true,
            aggregatedCount: 3,
            durationMs: 3_600_000,
            computeTokens: 123_456,
            costUsd: 12.34,
            unpricedComputeTokens: 0
          }
        ]
      };

      const html = await renderToHtml(
        createElement(BatchCostSection as unknown as React.ComponentType<Record<string, unknown>>, {
          batchCost,
          costLinked: true,
          timezone: "UTC",
          statusT
        })
      );
      const normalizedHtml = html.replace(/<!-- -->/g, "");

      expect(normalizedHtml).toContain("Capped offline");
      expect(normalizedHtml).toContain("No agent report received for &gt;15 min");
      expect(normalizedHtml).toContain("offline reporting gap of 7m");
      expect(normalizedHtml).toContain("More than 60 phase windows occurred");
      expect(normalizedHtml).toContain("Current batch exceeded 500 recorded transitions");
      expect(normalizedHtml).toContain("×3");
      expect(normalizedHtml).toContain("#2");

      mockState.activeLocale = "zh-CN";
      const zhHtml = (
        await renderToHtml(
          createElement(BatchCostSection as unknown as React.ComponentType<Record<string, unknown>>, {
            batchCost,
            costLinked: true,
            timezone: "UTC",
            statusT
          })
        )
      ).replace(/<!-- -->/g, "");
      expect(zhHtml).toContain("断联封口");
      expect(zhHtml).toContain("已超过 15 分钟未收到 Agent 上报");
      expect(zhHtml).toContain("离线空白期");
      expect(zhHtml).toContain("阶段切换超过 60 次");
      expect(zhHtml).toContain("流转记录超过 500 条");
    });

    it("enforces 100% key and placeholder symmetry between en.json and zh-CN.json under harness.detail.cost and project.harnessCost", () => {
      const en = JSON.parse(readNormalized("messages/en.json")) as Record<string, unknown>;
      const zh = JSON.parse(readNormalized("messages/zh-CN.json")) as Record<string, unknown>;

      function collectLeaves(node: unknown, prefix = ""): Record<string, string> {
        if (typeof node === "string") return { [prefix]: node };
        if (!node || typeof node !== "object") return {};
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          Object.assign(out, collectLeaves(v, prefix ? `${prefix}.${k}` : k));
        }
        return out;
      }

      function placeholders(msg: string): string[] {
        return Array.from(new Set(Array.from(msg.matchAll(/\{(\w+)\}/g), (m) => m[1]))).sort();
      }

      for (const ns of ["harness.detail.cost", "project.harnessCost"] as const) {
        const getNs = (root: Record<string, unknown>) =>
          ns.split(".").reduce<unknown>((n, k) => (n as Record<string, unknown>)[k], root);
        const enLeaves = collectLeaves(getNs(en));
        const zhLeaves = collectLeaves(getNs(zh));

        expect(Object.keys(zhLeaves).sort()).toEqual(Object.keys(enLeaves).sort());
        for (const key of Object.keys(enLeaves)) {
          expect(placeholders(zhLeaves[key])).toEqual(placeholders(enLeaves[key]));
        }
      }
    });

    it("wires both /harness/[id] and /projects/[id] to loadCurrentBatchTransitionsMap with reportedAt", () => {
      const harnessPage = readNormalized("app/harness/[id]/page.tsx");
      const projectsPage = readNormalized("app/projects/[id]/page.tsx");

      for (const src of [harnessPage, projectsPage]) {
        expect(src).toContain("loadCurrentBatchTransitionsMap");
        expect(src).toContain("quantizedNowMs");
        expect(src).toContain("reportedAt");
        expect(src).toContain("transitionsTruncated");
        expect(src).not.toContain("take: 100");
      }
    });
  });

  // --------------------------------------------------------------------------
  // Structural Invariants (CRLF-normalized)
  // --------------------------------------------------------------------------
  describe("Structural & Non-Goal Invariants", () => {
    it("20261209120000 migration SQL is purely additive and idempotently backfills QuotaLatest", () => {
      const sql = readNormalized(
        "prisma/migrations/20261209120000_add_quota_latest_and_retention_index/migration.sql"
      );

      expect(sql).toContain('CREATE TABLE "QuotaLatest"');
      expect(sql).toContain('CREATE UNIQUE INDEX "QuotaLatest_user_provider_account_window_key"');
      expect(sql).toContain('CREATE INDEX "QuotaLatest_userId_idx"');
      expect(sql).toContain('CREATE INDEX "QuotaSnapshot_userId_capturedAt_idx"');
      expect(sql).toContain('ON DELETE CASCADE ON UPDATE CASCADE');
      expect(sql).toContain('ON DELETE SET NULL ON UPDATE CASCADE');
      expect(sql).toContain('SELECT DISTINCT ON ("userId", "provider", "accountKey", "windowKey")');
      expect(sql).toContain('ORDER BY "userId", "provider", "accountKey", "windowKey", "capturedAt" DESC, "id" DESC');
      expect(sql).toContain('ON CONFLICT ("userId", "provider", "accountKey", "windowKey") DO NOTHING');

      expect(sql).not.toMatch(/\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|DELETE\s+FROM)\b/i);
    });

    it("keeps MIN_AGENT_FEATURE_VERSION=9 and retains 1.8.0+ agent-releases lineage", () => {
      expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(10);
      expect(MIN_AGENT_FEATURE_VERSION).toBe(9);

      const releases = JSON.parse(readNormalized("src/shared/agent-releases.json")) as {
        releases: Array<{ version: string; agent_feature_version: number }>;
      };
      expect(releases.releases.some((r) => r.version === "1.8.0" && r.agent_feature_version === 10)).toBe(true);
      expect(releases.releases.at(-1)?.agent_feature_version).toBe(AGENT_FEATURE_VERSION);
    });
  });
});
