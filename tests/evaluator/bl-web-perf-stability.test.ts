import React from "react";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_FEATURE_VERSION, MIN_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { LATEST_AGENT_RELEASE, compareAgentReleaseVersion } from "@/shared/agent-release-version";
import {
  CACHE_TAGS,
  getDashboardVersion,
  getFreshCacheStore,
  invalidateUserDeviceNamesCache,
  invalidateUserTimezoneCache,
  invalidateUserUsageCache,
  resetFreshCacheStore,
  setFreshCacheEnabledForTests
} from "@/server/fresh-cache";

const ROOT = process.cwd();

describe("BL-WEB-PERF-STABILITY Independent Evaluator Probes", () => {
  describe("1. F001 — Sparkline, SafeApexChart, useChartType & AnimatedNumber", () => {
    it("Sparkline handles empty, invalid dimensions, negative/flat/2-pt/NaN/Infinity series with finite SVG", async () => {
      const sparkSrc = readFileSync(resolve(ROOT, "app/_components/sparkline.tsx"), "utf8");
      expect(sparkSrc).not.toContain("react-apexcharts");
      expect(sparkSrc).not.toContain("next/dynamic");

      const { buildSparklineGeometry, Sparkline } = await import("../../app/_components/sparkline");

      expect(buildSparklineGeometry([])).toBeNull();

      // Invalid dimensions fall back safely instead of dividing by 0 / NaN.
      const fallbackDim = buildSparklineGeometry([-50, -10, -30], 0, Number.NaN);
      expect(fallbackDim).not.toBeNull();
      expect(fallbackDim!.width).toBe(200);
      expect(fallbackDim!.height).toBe(44);
      expect(fallbackDim!.linePath).not.toContain("NaN");

      // Single zero point & 2-point array produce linear paths without NaN.
      const singleZero = buildSparklineGeometry([0], 120, 32);
      expect(singleZero!.linePath).toBe("M 0 16 L 120 16");

      const twoPts = buildSparklineGeometry([10, 90], 100, 44);
      expect(twoPts!.linePath).not.toContain("Q ");
      expect(twoPts!.linePath).not.toContain("NaN");

      // Negative flat series centers cleanly.
      const flatNeg = buildSparklineGeometry([-7, -7, -7, -7], 200, 44);
      expect(flatNeg!.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
      expect(flatNeg!.points.every((p) => p.y === flatNeg!.points[0].y)).toBe(true);

      // Non-finite + huge magnitude values remain finite.
      const extreme = buildSparklineGeometry([Number.NaN, Infinity, -Infinity, 0, 1e6], 200, 44);
      expect(extreme!.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
      expect(extreme!.areaPath).not.toMatch(/NaN|Infinity/);

      // Solid fill vs gradient fill and unique gradient IDs across sibling Sparklines.
      const solidHtml = renderToStaticMarkup(
        React.createElement(Sparkline, { data: [1, 3, 2], color: "#01B574", fill: "solid", height: 40 })
      );
      expect(solidHtml).toContain("<svg");
      expect(solidHtml).toContain('stroke="#01B574"');
      expect(solidHtml).toContain('fill="#01B574"');
      expect(solidHtml).not.toContain("linearGradient");

      const dualHtml = renderToStaticMarkup(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Sparkline, { data: [1, 2, 3], color: "#4318FF" }),
          React.createElement(Sparkline, { data: [3, 2, 1], color: "#FFB547" })
        )
      );
      const gradIds = [...dualHtml.matchAll(/id="(spark-grad-[^"]+)"/g)].map((m) => m[1]);
      expect(gradIds).toHaveLength(2);
      expect(gradIds[0]).not.toBe(gradIds[1]);
    });

    it("SafeApexChart sanitizes edge-case series, overrides unsafe resize options, and neutralizes detached timers", async () => {
      const safeSrc = readFileSync(resolve(ROOT, "src/components/charts/SafeApexChart.tsx"), "utf8");
      expect(safeSrc).toContain('rootMargin: "200px"');
      expect(safeSrc).toContain("el.isConnected");
      expect(safeSrc).toContain("redrawOnParentResize: false");
      expect(safeSrc).toContain("redrawOnWindowResize: false");

      const {
        buildSafeChartConfig,
        destroyApexInstanceSafely,
        hasPlottableSeriesData,
        isValidChartContainerSize,
        sanitizeSeriesData
      } = await import("@/components/charts/SafeApexChart");

      // Non-array series, range-bar y-arrays, and all-invalid-x filtering.
      expect(sanitizeSeriesData(null)).toEqual([]);
      expect(sanitizeSeriesData("bad")).toEqual([]);
      const rangeCleaned = sanitizeSeriesData([
        { name: "Range", data: [{ x: "2026-12-01", y: [10, Number.NaN, Infinity] }] },
        { name: "BadXOnly", data: [{ x: Number.NaN, y: 10 }, { x: Infinity, y: 20 }] }
      ]);
      expect(rangeCleaned).toEqual([
        { name: "Range", data: [{ x: "2026-12-01", y: [10, 0, 0] }] },
        { name: "BadXOnly", data: [] }
      ]);
      expect(hasPlottableSeriesData([rangeCleaned[1]])).toBe(false);
      expect(hasPlottableSeriesData(rangeCleaned)).toBe(true);

      // Size boundary checks around MIN_CONTAINER_DIM = 16.
      expect(isValidChartContainerSize({ width: 15.9, height: 16 })).toBe(false);
      expect(isValidChartContainerSize({ width: 16, height: 15.9 })).toBe(false);
      expect(isValidChartContainerSize({ width: 16, height: 16 })).toBe(true);

      // Caller cannot accidentally re-enable ApexCharts resize listeners or % dimensions.
      const cfg = buildSafeChartConfig({
        type: "line",
        size: { width: 412.9, height: 240.7 },
        chartData: [{ name: "s", data: [1, 2] }],
        chartOptions: {
          chart: {
            width: "100%",
            height: "100%",
            redrawOnParentResize: true,
            redrawOnWindowResize: true,
            toolbar: { show: false }
          }
        }
      });
      expect(cfg.chart).toMatchObject({
        type: "line",
        width: 412,
        height: 240,
        redrawOnParentResize: false,
        redrawOnWindowResize: false,
        toolbar: { show: false }
      });

      // Detached DOM teardown neutralizes pending resizeTimer, _windowResize, update, and swallows destroy throws.
      vi.useFakeTimers();
      try {
        const resizeSpy = vi.fn();
        const winResizeOrig = vi.fn();
        const updateOrig = vi.fn();
        const pending = setTimeout(resizeSpy, 150);
        const instance = {
          w: { globals: { resizeTimer: pending } },
          _windowResize: winResizeOrig,
          update: updateOrig,
          destroy: () => {
            throw new Error("DOM already detached");
          }
        };

        expect(() => destroyApexInstanceSafely(instance)).not.toThrow();
        vi.advanceTimersByTime(1000);
        expect(resizeSpy).not.toHaveBeenCalled();
        expect(instance.w.globals.resizeTimer).toBeNull();
        instance._windowResize();
        await instance.update();
        expect(winResizeOrig).not.toHaveBeenCalled();
        expect(updateOrig).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("BarChart/LineChart preserve {chartData, chartOptions} contract and charts forward ready={chartTypeReady}", () => {
      const barSrc = readFileSync(resolve(ROOT, "src/components/charts/BarChart.tsx"), "utf8");
      const lineSrc = readFileSync(resolve(ROOT, "src/components/charts/LineChart.tsx"), "utf8");
      expect(barSrc).toContain("ready = true");
      expect(barSrc).toContain("chartData");
      expect(barSrc).toContain("chartOptions");
      expect(lineSrc).toContain("ready = true");
      expect(lineSrc).toContain("chartData");
      expect(lineSrc).toContain("chartOptions");

      for (const rel of [
        "app/daily-cost-chart.tsx",
        "app/daily-source-chart.tsx",
        "app/daily-usage-chart.tsx",
        "app/devices/daily-device-cost-chart.tsx"
      ]) {
        const src = readFileSync(resolve(ROOT, rel), "utf8");
        expect(src, `${rel} must pass ready={chartTypeReady}`).toContain("ready={chartTypeReady}");
      }
    });

    it("useChartType supports 2-tuple & 3-tuple destructuring and AnimatedNumber renders authoritative SSR values", async () => {
      vi.resetModules();
      let effects: Array<() => void> = [];
      let stateVals: unknown[] = [];
      let idx = 0;

      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          useState: <T,>(init: T) => {
            const slot = idx++;
            if (!(slot in stateVals)) stateVals[slot] = init;
            return [
              stateVals[slot] as T,
              (v: T) => {
                stateVals[slot] = v;
              }
            ] as const;
          },
          useEffect: (fn: () => void) => {
            effects.push(fn);
          },
          useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn
        };
      });

      const store = new Map<string, string>([["tokenizer.chartType.probe", "line"]]);
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => store.set(k, v)
        }
      });

      try {
        const { useChartType } = await import("../../app/_components/use-chart-type");
        idx = 0;
        const firstRender = useChartType("probe", "bar");
        const [t2, update2] = firstRender;
        expect(t2).toBe("bar");
        expect(typeof update2).toBe("function");
        expect(firstRender[2]).toBe(false);

        for (const eff of effects) eff();
        idx = 0;
        const afterHydrate = useChartType("probe", "bar");
        expect(afterHydrate[0]).toBe("line");
        expect(afterHydrate[2]).toBe(true);
      } finally {
        vi.doUnmock("react");
        vi.unstubAllGlobals();
        vi.resetModules();
      }

      const { AnimatedNumber } = await import("../../app/_components/animated-number");
      expect(renderToStaticMarkup(React.createElement(AnimatedNumber, { value: 1_250_000, kind: "tokens" }))).toBe("1.3M");
      expect(renderToStaticMarkup(React.createElement(AnimatedNumber, { value: 1_200_000, kind: "tokens" }))).toBe("1.2M");
      expect(renderToStaticMarkup(React.createElement(AnimatedNumber, { value: 42.5, kind: "usd" }))).toBe("$42.50");
      expect(renderToStaticMarkup(React.createElement(AnimatedNumber, { value: 99.4, kind: "percent" }))).toBe("99.4%");
    });
  });

  describe("2. F002 — Prisma Singleton, Tag Decoupling, Heartbeat & GROUPING SETS Parity", () => {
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
      vi.doUnmock("next/cache");
      vi.doUnmock("@/server/auth");
      vi.doUnmock("@/server/db");
      vi.resetModules();
    });

    it("binds PrismaClient unconditionally on globalThis[Symbol.for('@tokenizer/prisma')] even in production", async () => {
      vi.resetModules();
      const prevNodeEnv = process.env.NODE_ENV;
      const sym = Symbol.for("@tokenizer/prisma");
      const prevGlobal = (globalThis as Record<symbol, unknown>)[sym];
      delete (globalThis as Record<symbol, unknown>)[sym];

      const prismaCtorSpy = vi.fn(function MockPrisma(this: Record<string, unknown>, opts: unknown) {
        this.__opts = opts;
      });
      vi.doMock("@prisma/client", () => ({ PrismaClient: prismaCtorSpy }));
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";

      try {
        const mod1 = await import("@/server/db");
        expect((globalThis as Record<symbol, unknown>)[sym]).toBe(mod1.prisma);
        expect(prismaCtorSpy).toHaveBeenCalledTimes(1);

        vi.resetModules();
        vi.doMock("@prisma/client", () => ({ PrismaClient: prismaCtorSpy }));
        const mod2 = await import("@/server/db");
        expect(mod2.prisma).toBe(mod1.prisma);
        expect(prismaCtorSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.doUnmock("@prisma/client");
        if (prevNodeEnv === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
        else (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
        if (prevGlobal === undefined) delete (globalThis as Record<symbol, unknown>)[sym];
        else (globalThis as Record<symbol, unknown>)[sym] = prevGlobal;
        vi.resetModules();
      }
    });

    it("decouples timezone/deviceNames tags from getDashboardVersion 6-segment format and handles optional mocked name in heartbeat", async () => {
      const v0 = getDashboardVersion("u-1");
      expect(v0.split(":")).toHaveLength(6);

      invalidateUserTimezoneCache("u-1");
      invalidateUserDeviceNamesCache("u-1");
      expect(getDashboardVersion("u-1")).toBe(v0);
      expect(getFreshCacheStore().epochs.get(CACHE_TAGS.timezone("u-1"))).toBe(1);
      expect(getFreshCacheStore().epochs.get(CACHE_TAGS.deviceNames("u-1"))).toBe(1);

      vi.resetModules();
      vi.doMock("next/cache", () => ({ revalidateTag: mocks.revalidateTag }));
      vi.doMock("@/server/auth", () => ({
        authenticateDeviceToken: mocks.authDeviceToken,
        forbidden: (msg: string) => Response.json({ error: msg }, { status: 403 }),
        unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
      }));
      vi.doMock("@/server/db", () => ({
        prisma: {
          user: { findUnique: mocks.findUniqueUser, updateMany: mocks.updateManyUsers },
          project: { findMany: mocks.findManyProjects },
          usageEvent: { findFirst: mocks.findFirstEvent, groupBy: mocks.groupByEvents },
          device: { findMany: mocks.findManyDevices },
          modelPrice: { findMany: mocks.findManyPrices },
          $queryRaw: mocks.queryRaw,
          $transaction: mocks.transaction
        }
      }));

      const { POST: heartbeatPost } = await import("../../app/api/devices/heartbeat/route");
      const { getHomepageOverviewBundle } = await import("@/server/summaries");

      // Warm homepage overview bundle
      let deviceSeen = new Date("2026-12-07T08:00:00.000Z");
      mocks.findManyDevices.mockImplementation(async () => [
        {
          id: "dev-1",
          name: "Mac",
          platform: "darwin",
          hostname: "mac.local",
          lastSeenAt: deviceSeen,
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
      const b1 = await getHomepageOverviewBundle("u-1", "all");
      expect(b1.devices[0].lastSeenAt).toBe(deviceSeen.toISOString());
      expect(mocks.queryRaw).toHaveBeenCalledTimes(1);

      // Heartbeat where mocked tx.device.findUnique omits `name` -> must NOT bump deviceNames epoch.
      deviceSeen = new Date("2026-12-07T08:10:00.000Z");
      mocks.authDeviceToken.mockResolvedValueOnce({ id: "tok-1", userId: "u-1", deviceId: "dev-1", prefix: "dtok" });
      mocks.transaction.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          device: {
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            findUnique: vi.fn().mockResolvedValue({
              agentReleaseVersion: LATEST_AGENT_RELEASE.version,
              agentFeatureVersion: 9
            }),
            update: vi.fn().mockResolvedValue({})
          },
          deviceToken: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) }
        })
      );
      const res = await heartbeatPost(
        new NextRequest("http://localhost/api/devices/heartbeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            device: { id: "dev-1", name: "Mac", diagnostics: { agentReleaseVersion: LATEST_AGENT_RELEASE.version, agentFeatureVersion: 9 } }
          })
        })
      );
      expect(res.status).toBe(200);
      expect(getFreshCacheStore().epochs.get(CACHE_TAGS.deviceNames("u-1"))).toBe(1);

      // Reading getHomepageOverviewBundle after heartbeat gets fresh lastSeenAt WITHOUT re-running $queryRaw!
      const b2 = await getHomepageOverviewBundle("u-1", "all");
      expect(b2.devices[0].lastSeenAt).toBe(deviceSeen.toISOString());
      expect(mocks.queryRaw).toHaveBeenCalledTimes(1);

      // Usage ingest invalidation forces $queryRaw re-scan on next read.
      invalidateUserUsageCache("u-1");
      await getHomepageOverviewBundle("u-1", "all");
      expect(mocks.queryRaw).toHaveBeenCalledTimes(2);
    });

    it("verifies getHomepageOverviewBundle parity against getSummary/getProjectSummary/getDeviceSummary/getBreakdown on 7d prior + null/unpriced edge cases", async () => {
      vi.resetModules();
      vi.doMock("next/cache", () => ({ revalidateTag: mocks.revalidateTag }));
      vi.doMock("@/server/db", () => ({
        prisma: {
          project: { findMany: mocks.findManyProjects },
          usageEvent: { findFirst: mocks.findFirstEvent, groupBy: mocks.groupByEvents },
          device: { findMany: mocks.findManyDevices },
          modelPrice: { findMany: mocks.findManyPrices },
          $queryRaw: mocks.queryRaw
        }
      }));

      const {
        getBreakdown,
        getDeviceSummary,
        getHomepageOverviewBundle,
        getProjectSummary,
        getSummary
      } = await import("@/server/summaries");

      const projects = [
        { id: "p-git", name: "tokenizer", workspacePath: "/work/tokenizer", repoKey: "gh/tokenizer", repoRemote: null },
        { id: "p-local", name: "scratch", workspacePath: "/tmp/scratch", repoKey: "   ", repoRemote: null },
        { id: "p-unk", name: "Unknown Project", workspacePath: null, repoKey: null, repoRemote: null }
      ];
      const devices = [
        {
          id: "dev-1",
          name: "MacBook",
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
      ];
      const ts1 = new Date("2026-12-07T08:10:00Z");
      const ts2 = new Date("2026-12-07T08:20:00Z");

      // Events dataset:
      // 1) dev-1, p-git, claude-code, claude-sonnet-4-6: in=1000, cached=200, cwrite=100, out=300, total=1300, reasoning=50, fallback=1
      // 2) dev-1, p-local, opencode, custom-unpriced-xyz: in=500, cached=0, cwrite=0, out=100, total=600
      // 3) dev-1, p-unk, null source, null model: in=300, cached=100, cwrite=0, out=50, total=350
      // 4) dev-1, projectId=null, codex, gpt-5: in=200, cached=0, cwrite=0, out=50, total=250
      const setupMocksForDirectAndBundle = () => {
        mocks.findManyPrices.mockResolvedValue([]);
        mocks.findManyProjects.mockResolvedValue(projects);
        mocks.findManyDevices.mockResolvedValue(devices);
        mocks.findFirstEvent.mockResolvedValue({ occurredAt: ts2 });
        mocks.groupByEvents.mockImplementation(async (args: { by: string[]; where?: Record<string, unknown> }) => {
          const by = args.by.join(",");
          // Prior window query
          if (args.where && "occurredAt" in args.where && typeof (args.where.occurredAt as Record<string, unknown>)?.lt !== "undefined") {
            return [
              {
                model: "claude-sonnet-4-6",
                _sum: { inputTokens: 400, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 100 }
              }
            ];
          }
          if (by === "projectId") {
            return [
              { projectId: "p-git", _sum: { totalTokens: 1300, inputTokens: 1000, outputTokens: 300, cachedInputTokens: 200, cacheWriteTokens: 100 }, _max: { occurredAt: ts1 }, _count: 1 },
              { projectId: "p-local", _sum: { totalTokens: 600, inputTokens: 500, outputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0 }, _max: { occurredAt: ts1 }, _count: 1 },
              { projectId: "p-unk", _sum: { totalTokens: 350, inputTokens: 300, outputTokens: 50, cachedInputTokens: 100, cacheWriteTokens: 0 }, _max: { occurredAt: ts2 }, _count: 1 },
              { projectId: null, _sum: { totalTokens: 250, inputTokens: 200, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 }, _max: { occurredAt: ts2 }, _count: 1 }
            ];
          }
          if (by === "projectId,model") {
            return [
              { projectId: "p-git", model: "claude-sonnet-4-6", _sum: { inputTokens: 1000, cachedInputTokens: 200, cacheWriteTokens: 100, outputTokens: 300 } },
              { projectId: "p-local", model: "custom-unpriced-xyz", _sum: { inputTokens: 500, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 } },
              { projectId: "p-unk", model: null, _sum: { inputTokens: 300, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 50 } },
              { projectId: null, model: "gpt-5.4", _sum: { inputTokens: 200, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 50 } }
            ];
          }
          if (by === "deviceId,model") {
            return [
              { deviceId: "dev-1", model: "claude-sonnet-4-6", _sum: { totalTokens: 1300, inputTokens: 1000, outputTokens: 300, cachedInputTokens: 200, cacheWriteTokens: 100, reasoningOutputTokens: 50 }, _count: 1, _max: { occurredAt: ts1 } },
              { deviceId: "dev-1", model: "custom-unpriced-xyz", _sum: { totalTokens: 600, inputTokens: 500, outputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningOutputTokens: 0 }, _count: 1, _max: { occurredAt: ts1 } },
              { deviceId: "dev-1", model: null, _sum: { totalTokens: 350, inputTokens: 300, outputTokens: 50, cachedInputTokens: 100, cacheWriteTokens: 0, reasoningOutputTokens: 0 }, _count: 1, _max: { occurredAt: ts2 } },
              { deviceId: "dev-1", model: "gpt-5.4", _sum: { totalTokens: 250, inputTokens: 200, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningOutputTokens: 0 }, _count: 1, _max: { occurredAt: ts2 } }
            ];
          }
          if (by === "model") {
            return [
              { model: "claude-sonnet-4-6", _sum: { totalTokens: 1300, inputTokens: 1000, outputTokens: 300, cachedInputTokens: 200, cacheWriteTokens: 100 }, _count: 1 },
              { model: "custom-unpriced-xyz", _sum: { totalTokens: 600, inputTokens: 500, outputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0 }, _count: 1 },
              { model: null, _sum: { totalTokens: 350, inputTokens: 300, outputTokens: 50, cachedInputTokens: 100, cacheWriteTokens: 0 }, _count: 1 },
              { model: "gpt-5.4", _sum: { totalTokens: 250, inputTokens: 200, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 }, _count: 1 }
            ];
          }
          if (by === "source,model") {
            return [
              { source: "claude-code", model: "claude-sonnet-4-6", _sum: { totalTokens: 1300, inputTokens: 1000, outputTokens: 300, cachedInputTokens: 200, cacheWriteTokens: 100 }, _count: 1 },
              { source: "opencode", model: "custom-unpriced-xyz", _sum: { totalTokens: 600, inputTokens: 500, outputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0 }, _count: 1 },
              { source: null, model: null, _sum: { totalTokens: 350, inputTokens: 300, outputTokens: 50, cachedInputTokens: 100, cacheWriteTokens: 0 }, _count: 1 },
              { source: "codex", model: "gpt-5.4", _sum: { totalTokens: 250, inputTokens: 200, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 }, _count: 1 }
            ];
          }
          return [];
        });
        mocks.queryRaw.mockImplementation(async (sql: unknown) => {
          const text = Array.isArray((sql as { strings?: string[] })?.strings)
            ? (sql as { strings: string[] }).strings.join(" ")
            : "";
          if (text.includes('GROUPING("model", "projectId", "deviceId", "source")')) {
            return [
              // mask 7: ("model")
              { groupingMask: 7, model: "claude-sonnet-4-6", projectId: null, deviceId: null, source: null, events: 1n, totalTokens: 1300n, inputTokens: 1000n, outputTokens: 300n, cachedInputTokens: 200n, cacheWriteTokens: 100n, reasoningOutputTokens: 50n, fallbackEvents: 1n, maxOccurredAt: ts1 },
              { groupingMask: 7, model: "custom-unpriced-xyz", projectId: null, deviceId: null, source: null, events: 1n, totalTokens: 600n, inputTokens: 500n, outputTokens: 100n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts1 },
              { groupingMask: 7, model: null, projectId: null, deviceId: null, source: null, events: 1n, totalTokens: 350n, inputTokens: 300n, outputTokens: 50n, cachedInputTokens: 100n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              { groupingMask: 7, model: "gpt-5.4", projectId: null, deviceId: null, source: null, events: 1n, totalTokens: 250n, inputTokens: 200n, outputTokens: 50n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              // mask 3: ("projectId", "model")
              { groupingMask: 3, model: "claude-sonnet-4-6", projectId: "p-git", deviceId: null, source: null, events: 1n, totalTokens: 1300n, inputTokens: 1000n, outputTokens: 300n, cachedInputTokens: 200n, cacheWriteTokens: 100n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts1 },
              { groupingMask: 3, model: "custom-unpriced-xyz", projectId: "p-local", deviceId: null, source: null, events: 1n, totalTokens: 600n, inputTokens: 500n, outputTokens: 100n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts1 },
              { groupingMask: 3, model: null, projectId: "p-unk", deviceId: null, source: null, events: 1n, totalTokens: 350n, inputTokens: 300n, outputTokens: 50n, cachedInputTokens: 100n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              { groupingMask: 3, model: "gpt-5.4", projectId: null, deviceId: null, source: null, events: 1n, totalTokens: 250n, inputTokens: 200n, outputTokens: 50n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              // mask 5: ("deviceId", "model") + null deviceId guard check
              { groupingMask: 5, model: "claude-sonnet-4-6", projectId: null, deviceId: "dev-1", source: null, events: 1n, totalTokens: 1300n, inputTokens: 1000n, outputTokens: 300n, cachedInputTokens: 200n, cacheWriteTokens: 100n, reasoningOutputTokens: 50n, fallbackEvents: 0n, maxOccurredAt: ts1 },
              { groupingMask: 5, model: "custom-unpriced-xyz", projectId: null, deviceId: "dev-1", source: null, events: 1n, totalTokens: 600n, inputTokens: 500n, outputTokens: 100n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts1 },
              { groupingMask: 5, model: null, projectId: null, deviceId: "dev-1", source: null, events: 1n, totalTokens: 350n, inputTokens: 300n, outputTokens: 50n, cachedInputTokens: 100n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              { groupingMask: 5, model: "gpt-5.4", projectId: null, deviceId: "dev-1", source: null, events: 1n, totalTokens: 250n, inputTokens: 200n, outputTokens: 50n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              { groupingMask: 5, model: "gpt-5.4", projectId: null, deviceId: null, source: null, events: 99n, totalTokens: 9999n, inputTokens: 9999n, outputTokens: 0n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              // mask 6: ("source", "model")
              { groupingMask: 6, model: "claude-sonnet-4-6", projectId: null, deviceId: null, source: "claude-code", events: 1n, totalTokens: 1300n, inputTokens: 1000n, outputTokens: 300n, cachedInputTokens: 200n, cacheWriteTokens: 100n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts1 },
              { groupingMask: 6, model: "custom-unpriced-xyz", projectId: null, deviceId: null, source: "opencode", events: 1n, totalTokens: 600n, inputTokens: 500n, outputTokens: 100n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts1 },
              { groupingMask: 6, model: null, projectId: null, deviceId: null, source: null, events: 1n, totalTokens: 350n, inputTokens: 300n, outputTokens: 50n, cachedInputTokens: 100n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 },
              { groupingMask: 6, model: "gpt-5.4", projectId: null, deviceId: null, source: "codex", events: 1n, totalTokens: 250n, inputTokens: 200n, outputTokens: 50n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, maxOccurredAt: ts2 }
            ];
          }
          // getSummaryImpl query (mask 3, 5, 6)
          return [
            { groupingMask: 3, model: "claude-sonnet-4-6", projectId: null, deviceId: null, events: 1n, totalTokens: 1300n, inputTokens: 1000n, outputTokens: 300n, cachedInputTokens: 200n, cacheWriteTokens: 100n, reasoningOutputTokens: 50n, fallbackEvents: 1n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n },
            { groupingMask: 3, model: "custom-unpriced-xyz", projectId: null, deviceId: null, events: 1n, totalTokens: 600n, inputTokens: 500n, outputTokens: 100n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n },
            { groupingMask: 3, model: null, projectId: null, deviceId: null, events: 1n, totalTokens: 350n, inputTokens: 300n, outputTokens: 50n, cachedInputTokens: 100n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, unknownProjectTotal: 350n, unknownProjectInput: 300n, unknownProjectOutput: 50n, unknownProjectCached: 100n },
            { groupingMask: 3, model: "gpt-5.4", projectId: null, deviceId: null, events: 1n, totalTokens: 250n, inputTokens: 200n, outputTokens: 50n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n },
            { groupingMask: 5, model: null, projectId: "p-git", deviceId: null, events: 1n, totalTokens: 1300n, inputTokens: 1000n, outputTokens: 300n, cachedInputTokens: 200n, cacheWriteTokens: 100n, reasoningOutputTokens: 50n, fallbackEvents: 0n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n },
            { groupingMask: 5, model: null, projectId: "p-local", deviceId: null, events: 1n, totalTokens: 600n, inputTokens: 500n, outputTokens: 100n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n },
            { groupingMask: 5, model: null, projectId: "p-unk", deviceId: null, events: 1n, totalTokens: 350n, inputTokens: 300n, outputTokens: 50n, cachedInputTokens: 100n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n },
            { groupingMask: 5, model: null, projectId: null, deviceId: null, events: 1n, totalTokens: 250n, inputTokens: 200n, outputTokens: 50n, cachedInputTokens: 0n, cacheWriteTokens: 0n, reasoningOutputTokens: 0n, fallbackEvents: 0n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n },
            { groupingMask: 6, model: null, projectId: null, deviceId: "dev-1", events: 4n, totalTokens: 2500n, inputTokens: 2000n, outputTokens: 500n, cachedInputTokens: 300n, cacheWriteTokens: 100n, reasoningOutputTokens: 50n, fallbackEvents: 0n, unknownProjectTotal: 0n, unknownProjectInput: 0n, unknownProjectOutput: 0n, unknownProjectCached: 0n }
          ];
        });
      };

      setupMocksForDirectAndBundle();
      const bundle = await getHomepageOverviewBundle("u-parity", "7d");
      const summary = await getSummary("u-parity", "7d");
      const projectsAll = await getProjectSummary("u-parity", "7d", "all");
      const projectsGit = await getProjectSummary("u-parity", "7d", "gitOnly");
      const devSummary = await getDeviceSummary("u-parity", "7d");
      const sources = await getBreakdown("u-parity", "source", "7d");
      const models = await getBreakdown("u-parity", "model", "7d");

      expect(bundle.summary).toEqual(summary);
      expect(bundle.summary.priorCompute).toBe(400);
      expect(bundle.summary.priorCost).toBeGreaterThan(0);
      expect(bundle.summary.unpricedTokens).toBe(950); // 600 (custom-unpriced-xyz) + 350 (null model)
      expect(bundle.summary.unknownProjectTokens).toBe(350);
      expect(bundle.summary.unknownProjectBillable).toBe(250);
      expect(bundle.summary.unknownModelTokens).toBe(350);
      expect(bundle.summary.unknownModelBillable).toBe(250);
      expect(bundle.projectsAll).toEqual(projectsAll);
      expect(bundle.projectsGitOnly).toEqual(projectsGit);
      expect(bundle.projectsGitOnly.map((p) => p.projectId)).toEqual(["p-git"]);
      expect(bundle.devices).toEqual(devSummary);
      expect(bundle.sources).toEqual(sources);
      expect(bundle.models).toEqual(models);
      expect(bundle.sources.map((s) => s.name)).toContain("unknown");
      expect(bundle.models.find((m) => m.name === "custom-unpriced-xyz")?.cost).toBe(0);
    });

    it("home and devices pages warm queries in parallel and keep prefetch={false} on drilldowns", () => {
      const homeSrc = readFileSync(resolve(ROOT, "app/page.tsx"), "utf8");
      const devicesSrc = readFileSync(resolve(ROOT, "app/devices/page.tsx"), "utf8");
      expect(homeSrc).toContain("getHomepageOverviewBundle(tenantId, range)");
      expect(homeSrc).toContain("void tzPromise.then");
      expect(homeSrc).toContain("void getQuotaLatest(tenantId)");
      expect(homeSrc).toContain("prefetch={false}");
      expect(homeSrc).toMatch(/href=\{`\/projects\/\$\{project\.projectId\}`\}\s+prefetch=\{false\}/);
      expect(homeSrc).toMatch(/href=\{`\/devices\/\$\{device\.deviceId\}`\}\s+prefetch=\{false\}/);
      expect(devicesSrc).toContain("void getDailyByDevice(tenantId, range, tz)");
      // BL-TIMEZONE-UNIFY-V1: devices summary aligns 7d/30d window to display timezone midnight.
      expect(devicesSrc).toContain("void getDeviceSummary(tenantId, range, tz)");
    });
  });

  describe("3. F003 — Navigation UX, Streaming, CSS, AutoRefresh, PendingGates & Build Output", () => {
    it("AdminShell wraps NavigationProgress in Suspense and SidebarLinks keeps prefetch={false} + pending highlight + onNavigate", () => {
      const shellSrc = readFileSync(resolve(ROOT, "app/admin-shell.tsx"), "utf8");
      const linksSrc = readFileSync(resolve(ROOT, "src/components/sidebar/components/Links.tsx"), "utf8");
      const sidebarSrc = readFileSync(resolve(ROOT, "src/components/sidebar/index.tsx"), "utf8");

      expect(shellSrc).toMatch(/<Suspense fallback=\{null\}>\s*<NavigationProgress \/>\s*<\/Suspense>/g);
      expect(linksSrc).toContain("prefetch={false}");
      expect(linksSrc).toContain("setPendingPath(href)");
      expect(linksSrc).toContain("onNavigate?.()");
      expect(sidebarSrc).toContain("onNavigate={() => setOpen(false)}");
    });

    it("NavigationProgress treats search-param changes as navigation and ignores hash-only/external links", async () => {
      const { isInternalNavigationTarget } = await import("../../app/_components/navigation-progress");
      const mkAnchor = (href: string, target = "", download = false) =>
        ({
          href,
          target,
          hasAttribute: (name: string) => name === "download" && download
        }) as unknown as HTMLAnchorElement;

      expect(isInternalNavigationTarget(mkAnchor("https://token.vpanel.cc/?range=7d"), "https://token.vpanel.cc/")).toBe(true);
      expect(isInternalNavigationTarget(mkAnchor("https://token.vpanel.cc/#section"), "https://token.vpanel.cc/")).toBe(false);
      expect(isInternalNavigationTarget(mkAnchor("https://other.host/events"), "https://token.vpanel.cc/")).toBe(false);
    });

    it("PendingGatesBadge narrows effect to [isHarnessPage] and restarts polling when leaving /harness", async () => {
      const badgeSrc = readFileSync(resolve(ROOT, "app/_components/pending-gates-badge.tsx"), "utf8");
      expect(badgeSrc).toContain("}, [isHarnessPage]);");

      vi.resetModules();
      vi.useFakeTimers();
      let cleanup: (() => void) | undefined;
      let prevDeps: unknown[] | undefined;
      let pathname = "/harness";
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ pending: 2 }) });

      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          useState: <T,>(init: T) => [init, vi.fn()] as const,
          useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
            if (deps && prevDeps && deps.length === prevDeps.length && deps.every((d, i) => Object.is(d, prevDeps![i]))) {
              return;
            }
            prevDeps = deps;
            cleanup?.();
            const res = effect();
            cleanup = typeof res === "function" ? res : undefined;
          }
        };
      });
      vi.doMock("next/navigation", () => ({ usePathname: () => pathname }));
      vi.doMock("next/link", () => ({ default: "a" }));
      vi.stubGlobal("fetch", fetchMock);
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() }
      });
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() }
      });

      try {
        const { PendingGatesBadge } = await import("../../app/_components/pending-gates-badge");
        PendingGatesBadge();
        expect(fetchMock).not.toHaveBeenCalled();

        // Leaving /harness -> / starts polling
        pathname = "/";
        PendingGatesBadge();
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Moving / -> /events -> /devices keeps [isHarnessPage=false], so 0 extra fetches
        pathname = "/events";
        PendingGatesBadge();
        pathname = "/devices";
        PendingGatesBadge();
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        cleanup?.();
        vi.useRealTimers();
        vi.doUnmock("react");
        vi.doUnmock("next/navigation");
        vi.doUnmock("next/link");
        vi.unstubAllGlobals();
        Reflect.deleteProperty(globalThis, "window");
        Reflect.deleteProperty(globalThis, "document");
        vi.resetModules();
      }
    });

    it("AutoRefresh skips offline fetches, stays quiet if online fires while hidden, and resets backoff on visible online", async () => {
      vi.resetModules();
      vi.useFakeTimers();
      let cleanup: (() => void) | undefined;
      const docListeners = new Map<string, Set<() => void>>();
      const winListeners = new Map<string, Set<(e?: unknown) => void>>();
      const refObj: { current: unknown } = { current: undefined };
      const refreshMock = vi.fn();
      const fetchMock = vi.fn();

      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          useEffect: (effect: () => void | (() => void)) => {
            cleanup?.();
            const res = effect();
            cleanup = typeof res === "function" ? res : undefined;
          },
          useRef: <T,>(init: T) => {
            if (refObj.current === undefined) refObj.current = init;
            return refObj as { current: T };
          },
          useTransition: () => [false, (cb: () => void) => cb()] as const
        };
      });
      vi.doMock("next/navigation", () => ({ useRouter: () => ({ refresh: refreshMock }) }));
      vi.stubGlobal("fetch", fetchMock);
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          visibilityState: "visible",
          addEventListener: (t: string, fn: () => void) => {
            const set = docListeners.get(t) ?? new Set();
            set.add(fn);
            docListeners.set(t, set);
          },
          removeEventListener: (t: string, fn: () => void) => docListeners.get(t)?.delete(fn)
        }
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          addEventListener: (t: string, fn: (e?: unknown) => void) => {
            const set = winListeners.get(t) ?? new Set();
            set.add(fn);
            winListeners.set(t, set);
          },
          removeEventListener: (t: string, fn: (e?: unknown) => void) => winListeners.get(t)?.delete(fn)
        }
      });
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { onLine: false }
      });

      try {
        const { AutoRefresh } = await import("../../app/_components/auto-refresh");
        AutoRefresh({
          intervalMs: 2_000,
          versionUrl: "/api/dashboard/version",
          initialVersion: "b:1:0:0:0:0",
          versionPollMs: 500
        });
        await Promise.resolve();
        vi.advanceTimersByTime(10_000);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(refreshMock).not.toHaveBeenCalled();

        // Online while tab is hidden -> must NOT fetch/refresh
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });
        for (const fn of winListeners.get("online") ?? []) fn();
        await Promise.resolve();
        expect(fetchMock).not.toHaveBeenCalled();

        // Online while tab is visible -> immediately probes and refreshes when version changed
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ version: "b:2:0:0:0:0" }) });
        for (const fn of winListeners.get("online") ?? []) fn();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(refreshMock).toHaveBeenCalledTimes(1);
      } finally {
        cleanup?.();
        vi.useRealTimers();
        vi.doUnmock("react");
        vi.doUnmock("next/navigation");
        vi.unstubAllGlobals();
        Reflect.deleteProperty(globalThis, "document");
        Reflect.deleteProperty(globalThis, "window");
        Reflect.deleteProperty(globalThis, "navigator");
        vi.resetModules();
      }
    });

    it("validates streaming headers, Nginx keepalive/gzip/unbuffered config, CSS cleanup, favicon ICO, and build artifacts", async () => {
      // Check no Google fonts @import anywhere under app/ or src/
      const collectFiles = (dir: string): string[] => {
        const out: string[] = [];
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = resolve(dir, entry.name);
          if (entry.isDirectory()) out.push(...collectFiles(full));
          else if (/\.(css|tsx?|mjs|cjs)$/.test(entry.name)) out.push(full);
        }
        return out;
      };
      for (const file of [...collectFiles(resolve(ROOT, "app")), ...collectFiles(resolve(ROOT, "src"))]) {
        const txt = readFileSync(file, "utf8");
        expect(txt, `${file} must not import Google Fonts`).not.toContain("fonts.googleapis.com");
      }

      // Check next.config.mjs header source excludes static/images/favicon
      const nextCfg = (await import("../../next.config.mjs")).default as {
        headers: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>>;
      };
      const rules = await nextCfg.headers();
      expect(rules[0].source).toContain("_next/static");
      expect(rules[0].source).toContain("favicon");
      expect(rules[0].headers).toContainEqual({ key: "X-Accel-Buffering", value: "no" });

      // Check Nginx location / and /api/ both set Connection "" and proxy_buffering off;
      const nginx = readFileSync(resolve(ROOT, "deploy/nginx/tokenizer.conf"), "utf8");
      const bufferingOffMatches = nginx.match(/proxy_buffering off;/g) ?? [];
      expect(bufferingOffMatches.length).toBeGreaterThanOrEqual(2);
      const connectionMatches = nginx.match(/proxy_set_header Connection\s+"";/g) ?? [];
      expect(connectionMatches.length).toBeGreaterThanOrEqual(3);
      expect(nginx).toContain("text/x-component");

      // Check ICO header (00 00 01 00) and image count > 0 on app/favicon.ico
      const ico = readFileSync(resolve(ROOT, "app/favicon.ico"));
      expect(ico.readUInt16LE(0)).toBe(0);
      expect(ico.readUInt16LE(2)).toBe(1);
      expect(ico.readUInt16LE(4)).toBeGreaterThanOrEqual(1);

      // Verify built CSS bundle size (<100KB, down from ~165KB), zero Google Fonts, and .next/server/app/favicon.ico route when .next exists
      const cssDir = resolve(ROOT, ".next/static/css");
      if (existsSync(cssDir)) {
        const cssFiles = readdirSync(cssDir).filter((f) => f.endsWith(".css"));
        expect(cssFiles.length).toBeGreaterThanOrEqual(1);
        let totalCssBytes = 0;
        for (const f of cssFiles) {
          const cssText = readFileSync(resolve(cssDir, f), "utf8");
          expect(cssText).not.toContain("fonts.googleapis.com");
          totalCssBytes += Buffer.byteLength(cssText, "utf8");
        }
        expect(totalCssBytes).toBeLessThan(100_000);
        const builtFaviconRoute = resolve(ROOT, ".next/server/app/favicon.ico/route.js");
        expect(existsSync(builtFaviconRoute)).toBe(true);
      }
    });
  });

  describe("4. Invariants & Release Safety", () => {
    it("preserves AGENT_FEATURE_VERSION=9, MIN_AGENT_FEATURE_VERSION=9, and >=1.6.0 release lineage", () => {
      expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
      expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
      expect(compareAgentReleaseVersion(LATEST_AGENT_RELEASE.version, "1.6.0")).toBeGreaterThanOrEqual(0);
    });
  });
});
