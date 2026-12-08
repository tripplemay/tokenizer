import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CACHE_TAGS,
  getDashboardVersion,
  getFreshCacheStore,
  invalidateAllUsageCache,
  invalidateModelPricesCache,
  invalidateUserAgentUpdateCache,
  invalidateUserDevicesCache,
  invalidateUserQuotaCache,
  invalidateUserUsageCache,
  resetFreshCacheStore,
  setFreshCacheEnabledForTests,
  withFreshCache
} from "@/server/fresh-cache";
import {
  AGENT_FEATURE_VERSION,
  MIN_AGENT_FEATURE_VERSION
} from "@/shared/agent-feature-version";
import { LATEST_AGENT_RELEASE, compareAgentReleaseVersion } from "@/shared/agent-release-version";
import { formatDateTimeSeconds } from "@/shared/format";

const mocks = vi.hoisted(() => ({
  autoRefreshHookMode: false,
  cleanup: undefined as undefined | (() => void),
  listeners: new Map<string, Set<(event?: unknown) => void>>(),
  windowListeners: new Map<string, Set<(event?: unknown) => void>>(),
  pending: false,
  ref: { current: undefined as unknown },
  refresh: vi.fn(),
  startTransition: vi.fn((callback: () => void) => callback()),
  fetch: vi.fn(),
  useEffectMock: (effect: () => void | (() => void)) => {
    mocks.cleanup?.();
    const cleanup = effect();
    mocks.cleanup = typeof cleanup === "function" ? cleanup : undefined;
  },
  useRefMock: <T,>(initialValue: T) => {
    if (mocks.ref.current === undefined) {
      mocks.ref.current = initialValue;
    }
    return mocks.ref as { current: T };
  },
  authSession: vi.fn(),
  authDeviceToken: vi.fn(),
  authorizeAdmin: vi.fn(),
  isAdminAuthorized: vi.fn(),
  revalidateTag: vi.fn(),
  detectAndTrack: vi.fn(),
  resolveReview: vi.fn(),
  triggerLookup: vi.fn(),
  updateUserTimezoneIfValid: vi.fn(),
  notifyPendingGate: vi.fn(),
  fetchLiteLLMCatalog: vi.fn(),
  fetchOpenRouterCatalog: vi.fn(),
  lookupPriceViaLLM: vi.fn(),
  findManyProjects: vi.fn(),
  findFirstProject: vi.fn(),
  upsertProject: vi.fn(),
  findFirstEvent: vi.fn(),
  findManyEvents: vi.fn(),
  groupByEvents: vi.fn(),
  createManyEvents: vi.fn(),
  findManyDevices: vi.fn(),
  findUniqueDevice: vi.fn(),
  upsertDevice: vi.fn(),
  updateDevice: vi.fn(),
  updateManyDevices: vi.fn(),
  updateDeviceToken: vi.fn(),
  updateManyDeviceTokens: vi.fn(),
  findManyPrices: vi.fn(),
  findUniquePrice: vi.fn(),
  updatePrice: vi.fn(),
  updateManyPrices: vi.fn(),
  createManyQuota: vi.fn(),
  findUniqueEnrollmentToken: vi.fn(),
  updateManyEnrollmentTokens: vi.fn(),
  createDeviceToken: vi.fn(),
  findUniqueHarnessProject: vi.fn(),
  findManyHarnessProjects: vi.fn(),
  upsertHarnessProject: vi.fn(),
  createHarnessTransition: vi.fn(),
  upsertHarnessBatchArchive: vi.fn(),
  updateManyHarnessGates: vi.fn(),
  upsertHarnessDispatchRun: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn()
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useEffect: (...args: Parameters<typeof actual.useEffect>) =>
      mocks.autoRefreshHookMode
        ? mocks.useEffectMock(args[0])
        : actual.useEffect(...args),
    useRef: <T,>(initialValue: T) =>
      mocks.autoRefreshHookMode
        ? (mocks.useRefMock(initialValue) as ReturnType<typeof actual.useRef<T>>)
        : actual.useRef(initialValue),
    useTransition: () =>
      mocks.autoRefreshHookMode
        ? ([mocks.pending, mocks.startTransition] as const)
        : actual.useTransition()
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh })
}));

vi.mock("next/cache", () => ({
  revalidateTag: mocks.revalidateTag
}));

vi.mock("@/auth", () => ({
  auth: mocks.authSession
}));

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authDeviceToken,
  isAdminAuthorized: mocks.isAdminAuthorized,
  forbidden: (msg: string) => Response.json({ error: msg }, { status: 403 }),
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
}));

vi.mock("@/server/admin-auth", () => ({
  authorizeAdminRequest: mocks.authorizeAdmin
}));

vi.mock("@/server/timezone", async () => {
  const actual = await vi.importActual<typeof import("@/server/timezone")>("@/server/timezone");
  return {
    ...actual,
    updateUserTimezoneIfValid: mocks.updateUserTimezoneIfValid
  };
});

vi.mock("@/server/harness-gate-notify", () => ({
  notifyPendingGate: mocks.notifyPendingGate
}));

vi.mock("@/server/pricing/detect", () => ({
  detectAndTrackUnpricedModels: mocks.detectAndTrack
}));

vi.mock("@/server/pricing/review", () => ({
  REVIEW_ACTIONS: ["approve", "reject", "ignore", "relookup"],
  resolveReviewTransition: mocks.resolveReview
}));

vi.mock("@/server/pricing/trigger", () => ({
  maybeTriggerPriceLookup: mocks.triggerLookup
}));

vi.mock("@/server/pricing/catalog", () => ({
  fetchLiteLLMCatalog: mocks.fetchLiteLLMCatalog,
  fetchOpenRouterCatalog: mocks.fetchOpenRouterCatalog,
  liteLLMUrl: () => "https://example.test/litellm.json",
  openRouterUrl: () => "https://example.test/openrouter.json"
}));

vi.mock("@/server/pricing/llm-fallback", () => ({
  lookupPriceViaLLM: mocks.lookupPriceViaLLM
}));

vi.mock("@/server/db", () => ({
  prisma: {
    project: {
      findMany: mocks.findManyProjects,
      findFirst: mocks.findFirstProject,
      upsert: mocks.upsertProject,
      create: vi.fn().mockResolvedValue({ id: "proj-1", userId: "user-1", name: "Unknown Project" })
    },
    usageEvent: {
      findFirst: mocks.findFirstEvent,
      findMany: mocks.findManyEvents,
      groupBy: mocks.groupByEvents,
      createMany: mocks.createManyEvents,
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert: vi.fn().mockResolvedValue({})
    },
    device: {
      findMany: mocks.findManyDevices,
      findUnique: mocks.findUniqueDevice,
      upsert: mocks.upsertDevice,
      update: mocks.updateDevice,
      updateMany: mocks.updateManyDevices
    },
    deviceToken: {
      update: mocks.updateDeviceToken,
      updateMany: mocks.updateManyDeviceTokens,
      create: mocks.createDeviceToken
    },
    enrollmentToken: {
      findUnique: mocks.findUniqueEnrollmentToken,
      updateMany: mocks.updateManyEnrollmentTokens
    },
    modelPrice: {
      findMany: mocks.findManyPrices,
      findUnique: mocks.findUniquePrice,
      update: mocks.updatePrice,
      updateMany: mocks.updateManyPrices
    },
    quotaSnapshot: {
      createMany: mocks.createManyQuota
    },
    harnessProject: {
      findUnique: mocks.findUniqueHarnessProject,
      findMany: mocks.findManyHarnessProjects,
      upsert: mocks.upsertHarnessProject,
      update: vi.fn().mockResolvedValue({})
    },
    harnessTransition: {
      create: mocks.createHarnessTransition
    },
    harnessBatchArchive: {
      upsert: mocks.upsertHarnessBatchArchive
    },
    harnessGate: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: mocks.updateManyHarnessGates,
      upsert: vi.fn().mockResolvedValue({})
    },
    harnessModeIntent: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 })
    },
    harnessDispatchRun: {
      upsert: mocks.upsertHarnessDispatchRun
    },
    $queryRaw: mocks.queryRaw,
    $transaction: mocks.transaction
  }
}));

import { ingestUsageEvents } from "@/server/ingest";
import {
  getBreakdown,
  getDeviceSummary,
  getHomepageDailyBundle,
  getProjectSummary,
  getSummary
} from "@/server/summaries";
import { getQuotaLatest } from "@/server/quota";
import { getEffectivePrices } from "@/server/model-prices";
import { getCachedAgentUpdateSummary } from "@/server/agent-version";
import { runPriceLookups } from "@/server/pricing/lookup";
import { withHarnessRelayIdentity } from "@/server/harness-relay-identity";
import { GET as dashboardVersionGet } from "../../app/api/dashboard/version/route";
import { POST as heartbeatPost } from "../../app/api/devices/heartbeat/route";
import { POST as enrollPost } from "../../app/api/devices/enroll/route";
import { POST as quotaBatchPost } from "../../app/api/quota/snapshots/batch/route";
import { POST as harnessReportPost } from "../../app/api/harness/report/route";
import { POST as cleanupLegacyPost } from "../../app/api/admin/cleanup-claude-legacy/route";
import { POST as pricingReviewPost } from "../../app/api/admin/pricing/review/route";
import { AutoRefresh } from "../../app/_components/auto-refresh";
import { ClientRelativeTime } from "../../app/_components/client-relative-time";
import { RangeSelector } from "../../app/_components/range-selector";
import { GitFilterToggle } from "../../app/_components/git-filter-toggle";

const ROOT = resolve(__dirname, "../..");
const zhMessages = JSON.parse(readFileSync(resolve(ROOT, "messages/zh-CN.json"), "utf8"));

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

describe("BL-HOMEPAGE-REALTIME-SYNC Evaluator Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.autoRefreshHookMode = false;
    resetFreshCacheStore();
    setFreshCacheEnabledForTests(true);

    mocks.detectAndTrack.mockResolvedValue([]);
    mocks.updateUserTimezoneIfValid.mockResolvedValue(undefined);
    mocks.notifyPendingGate.mockResolvedValue(undefined);
    mocks.findManyPrices.mockResolvedValue([]);
    mocks.findManyProjects.mockResolvedValue([]);
    mocks.findFirstProject.mockResolvedValue(null);
    mocks.findManyDevices.mockResolvedValue([]);
    mocks.upsertDevice.mockResolvedValue({ id: "dev-1", userId: "user-1", name: "MacBook" });
    mocks.upsertProject.mockResolvedValue({ id: "proj-1", userId: "user-1", name: "tokenizer" });
    mocks.updateDeviceToken.mockResolvedValue({});
  });

  afterEach(() => {
    const cleanup = mocks.cleanup;
    mocks.cleanup = undefined;
    cleanup?.();
    mocks.autoRefreshHookMode = false;
    resetFreshCacheStore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
  });

  describe("1. Multi-round write-then-read zero SWR (immune to FileSystemCache 2nd-invalidation bug)", () => {
    it("ingestUsageEvents -> all homepage usage cards reflect fresh data on 1st read across 4 consecutive rounds", async () => {
      const timestamps = [
        new Date("2026-12-07T07:00:00.000Z"),
        new Date("2026-12-07T07:05:11.000Z"),
        new Date("2026-12-07T07:10:22.000Z"),
        new Date("2026-12-07T07:15:33.000Z")
      ];
      let round = 0;

      mocks.queryRaw.mockImplementation(async () => {
        // Distinguish getHomepageDailyBundle SQL ("buckets") vs getSummary SQL ("GROUPING")
        const sqlCalls = mocks.queryRaw.mock.calls;
        const lastArg = sqlCalls[sqlCalls.length - 1]?.[0] as { strings?: string[] } | undefined;
        const sqlText = Array.isArray(lastArg?.strings) ? lastArg.strings.join(" ") : "";
        if (sqlText.includes("WITH buckets")) {
          const todayShanghai = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Shanghai",
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
          }).format(new Date());
          return [
            {
              date: new Date(`${todayShanghai}T00:00:00.000Z`),
              source: "codex",
              model: "gpt-5",
              totalTokens: BigInt(1000 * (round + 1)),
              inputTokens: BigInt(700 * (round + 1)),
              outputTokens: BigInt(300 * (round + 1)),
              cachedInputTokens: 0n,
              cacheWriteTokens: 0n,
              billableTokens: BigInt(1000 * (round + 1))
            }
          ];
        }
        return [
          {
            groupingMask: 3,
            model: "gpt-5",
            projectId: null,
            deviceId: null,
            events: BigInt(10 + round),
            totalTokens: BigInt(1000 * (round + 1)),
            inputTokens: BigInt(700 * (round + 1)),
            outputTokens: BigInt(300 * (round + 1)),
            cachedInputTokens: 0n,
            cacheWriteTokens: 0n,
            reasoningOutputTokens: 0n,
            fallbackEvents: 0n,
            unknownProjectTotal: 0n,
            unknownProjectInput: 0n,
            unknownProjectOutput: 0n,
            unknownProjectCached: 0n
          }
        ];
      });
      mocks.findFirstEvent.mockImplementation(async () => ({ occurredAt: timestamps[round] }));

      mocks.groupByEvents.mockImplementation(async (args: { by: string[] }) => {
        const by = args.by;
        if (by.includes("deviceId") && by.includes("model")) {
          return [
            {
              deviceId: "dev-1",
              model: "gpt-5",
              _sum: {
                totalTokens: 1000 * (round + 1),
                inputTokens: 700 * (round + 1),
                outputTokens: 300 * (round + 1),
                cachedInputTokens: 0,
                cacheWriteTokens: 0,
                reasoningOutputTokens: 0
              },
              _count: 10 + round,
              _max: { occurredAt: timestamps[round] }
            }
          ];
        }
        if (by.includes("projectId") && by.includes("model")) {
          return [
            {
              projectId: "proj-1",
              model: "gpt-5",
              _sum: {
                inputTokens: 700 * (round + 1),
                cachedInputTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 300 * (round + 1)
              }
            }
          ];
        }
        if (by.includes("projectId")) {
          return [
            {
              projectId: "proj-1",
              _sum: {
                totalTokens: 1000 * (round + 1),
                inputTokens: 700 * (round + 1),
                outputTokens: 300 * (round + 1),
                cachedInputTokens: 0,
                cacheWriteTokens: 0
              },
              _max: { occurredAt: timestamps[round] },
              _count: 10 + round
            }
          ];
        }
        if (by.includes("source") && by.includes("model")) {
          return [
            {
              source: "codex",
              model: "gpt-5",
              _sum: {
                totalTokens: 1000 * (round + 1),
                inputTokens: 700 * (round + 1),
                outputTokens: 300 * (round + 1),
                cachedInputTokens: 0,
                cacheWriteTokens: 0
              },
              _count: 10 + round
            }
          ];
        }
        return [
          {
            model: "gpt-5",
            _sum: {
              totalTokens: 1000 * (round + 1),
              inputTokens: 700 * (round + 1),
              outputTokens: 300 * (round + 1),
              cachedInputTokens: 0,
              cacheWriteTokens: 0
            },
            _count: 10 + round
          }
        ];
      });

      mocks.findManyProjects.mockImplementation(async (args: { where?: { id?: unknown } }) => {
        if (args?.where?.id) {
          return [{ id: "proj-1", name: "tokenizer", workspacePath: "/repo", repoKey: "gh/tokenizer", repoRemote: null }];
        }
        return [];
      });
      mocks.findManyDevices.mockResolvedValue([
        {
          id: "dev-1",
          name: "MacBook",
          platform: "darwin",
          hostname: "mac.local",
          lastSeenAt: timestamps[0],
          agentVersion: null,
          agentReleaseVersion: LATEST_AGENT_RELEASE.version,
          agentFeatureVersion: 9,
          queueDepth: 0,
          lastError: null,
          lastSyncStatus: "success",
          lastHarnessSyncAt: null,
          harnessSyncStatus: null
        }
      ]);

      // Baseline round 0 read + cache warm verification
      expect((await getSummary("user-1", "all")).eventCount).toBe(10);
      expect((await getHomepageDailyBundle("user-1", "all", "Asia/Shanghai")).dailySummary.at(-1)?.totalTokens).toBe(1000);
      expect((await getProjectSummary("user-1", "all", "all"))[0].lastActiveAt).toBe(timestamps[0].toISOString());
      expect((await getDeviceSummary("user-1", "all"))[0].events).toBe(10);
      expect((await getBreakdown("user-1", "source", "all"))[0].events).toBe(10);
      expect((await getBreakdown("user-1", "model", "all"))[0].events).toBe(10);

      // 3 consecutive write-then-read cycles (all within <1s, zero SWR)
      for (const nextRound of [1, 2, 3]) {
        round = nextRound;
        mocks.createManyEvents.mockResolvedValueOnce({ count: 1 });
        await ingestUsageEvents(
          [
            {
              source: "codex",
              sourceEventId: `ev-${nextRound}`,
              occurredAt: timestamps[nextRound].toISOString(),
              inputTokens: 700,
              outputTokens: 300,
              model: "gpt-5"
            }
          ],
          { id: "dev-1", name: "MacBook" },
          "tok-1",
          "user-1"
        );

        // First read after each write MUST immediately reflect nextRound across ALL cards
        const summary = await getSummary("user-1", "all");
        const bundle = await getHomepageDailyBundle("user-1", "all", "Asia/Shanghai");
        const projects = await getProjectSummary("user-1", "all", "all");
        const devices = await getDeviceSummary("user-1", "all");
        const sources = await getBreakdown("user-1", "source", "all");
        const models = await getBreakdown("user-1", "model", "all");

        expect(summary.lastEventAt).toBe(timestamps[nextRound].toISOString());
        expect(summary.eventCount).toBe(10 + nextRound);
        expect(bundle.dailySummary.at(-1)?.totalTokens).toBe(1000 * (nextRound + 1));
        expect(projects[0].lastActiveAt).toBe(timestamps[nextRound].toISOString());
        expect(devices[0].events).toBe(10 + nextRound);
        expect(sources[0].events).toBe(10 + nextRound);
        expect(models[0].events).toBe(10 + nextRound);
      }
    });

    it("heartbeat -> getDeviceSummary & getCachedAgentUpdateSummary fresh on 1st read across 3 rounds", async () => {
      let heartbeatCount = 0;
      let releaseVer = "1.5.0";
      let featureVer = 8;

      mocks.groupByEvents.mockResolvedValue([]);
      mocks.findManyDevices.mockImplementation(async () => [
        {
          id: "dev-1",
          name: `MacBook-${heartbeatCount}`,
          platform: "darwin",
          hostname: "mac.local",
          lastSeenAt: new Date(Date.UTC(2026, 11, 7, 8, heartbeatCount, 0)),
          agentVersion: null,
          agentReleaseVersion: releaseVer,
          agentFeatureVersion: featureVer,
          queueDepth: 0,
          lastError: null,
          lastSyncStatus: "success",
          lastHarnessSyncAt: null,
          harnessSyncStatus: null
        }
      ]);

      expect((await getDeviceSummary("user-1", "all"))[0].name).toBe("MacBook-0");
      expect((await getCachedAgentUpdateSummary("user-1")).outdatedCount).toBe(1);

      for (const step of [1, 2, 3]) {
        heartbeatCount = step;
        const shouldPromote = step === 2;
        if (shouldPromote) {
          releaseVer = LATEST_AGENT_RELEASE.version;
          featureVer = 9;
        }
        mocks.authDeviceToken.mockResolvedValueOnce({
          id: "tok-1",
          userId: "user-1",
          deviceId: "dev-1",
          prefix: "dtok_abc"
        });
        mocks.transaction.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
          cb({
            device: {
              updateMany: vi.fn().mockResolvedValue({ count: 1 }),
              findUnique: vi.fn().mockResolvedValue({
                agentReleaseVersion: shouldPromote ? "1.5.0" : releaseVer,
                agentFeatureVersion: shouldPromote ? 8 : featureVer
              }),
              update: vi.fn().mockResolvedValue({})
            },
            deviceToken: {
              updateMany: vi.fn().mockResolvedValue({ count: 1 })
            }
          })
        );

        const res = await heartbeatPost(
          new NextRequest("http://localhost/api/devices/heartbeat", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              device: {
                id: "dev-1",
                name: `MacBook-${step}`,
                diagnostics: {
                  agentReleaseVersion: releaseVer,
                  agentFeatureVersion: featureVer
                }
              }
            })
          })
        );
        expect(res.status).toBe(200);

        // 1st read after heartbeat MUST be fresh
        expect((await getDeviceSummary("user-1", "all"))[0].name).toBe(`MacBook-${step}`);
        expect((await getCachedAgentUpdateSummary("user-1")).outdatedCount).toBe(shouldPromote || step > 2 ? 0 : 1);
      }
    });

    it("quota/snapshots/batch -> getQuotaLatest fresh on 1st read across 3 consecutive rounds", async () => {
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
          capturedAt: new Date("2026-12-07T08:00:00.000Z"),
          capturedBy: "dev-1",
          deviceName: "MacBook",
          rawJson: {}
        }
      ]);

      expect((await getQuotaLatest("user-1")).byProvider["codex-chatgpt"].windows[0].utilization).toBe(0.1);

      for (const nextUtil of [0.25, 0.5, 0.75]) {
        util = nextUtil.toFixed(4);
        mocks.authDeviceToken.mockResolvedValueOnce({ id: "tok-1", userId: "user-1", deviceId: "dev-1" });
        mocks.createManyQuota.mockResolvedValueOnce({ count: 1 });

        const res = await quotaBatchPost(
          new NextRequest("http://localhost/api/quota/snapshots/batch", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              snapshots: [
                {
                  provider: "codex-chatgpt",
                  accountKey: "acct-1",
                  windowKey: "rate_limit_primary",
                  utilization: nextUtil
                }
              ]
            })
          })
        );
        expect(res.status).toBe(200);
        expect((await getQuotaLatest("user-1")).byProvider["codex-chatgpt"].windows[0].utilization).toBe(nextUtil);
      }
    });

    it("pricing/review -> getEffectivePrices & getSummary cost fresh on 1st read across 3 consecutive rounds", async () => {
      let inputPrice = "1.0";
      mocks.findManyPrices.mockImplementation(async () => [
        { modelKey: "eval-custom-model", input: inputPrice, cacheRead: "0.1", cacheWrite: "1.0", output: "2.0" }
      ]);
      mocks.queryRaw.mockResolvedValue([
        {
          groupingMask: 3,
          model: "eval-custom-model",
          projectId: null,
          deviceId: null,
          events: 1n,
          totalTokens: 1_000_000n,
          inputTokens: 1_000_000n,
          outputTokens: 0n,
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
      mocks.findFirstEvent.mockResolvedValue({ occurredAt: new Date("2026-12-07T08:00:00.000Z") });

      expect((await getEffectivePrices())["eval-custom-model"].input).toBe(1.0);
      expect((await getSummary("user-1", "all")).totalCost).toBeCloseTo(1.0, 4);

      for (const nextPrice of [2.5, 5.0, 8.5]) {
        inputPrice = String(nextPrice);
        mocks.authorizeAdmin.mockResolvedValueOnce({ ok: true, userId: "admin-1" });
        mocks.findUniquePrice.mockResolvedValueOnce({ modelKey: "eval-custom-model", input: "1.0", output: "2.0", pricedAt: null });
        mocks.resolveReview.mockReturnValueOnce({ ok: true, data: { status: "approved", input: nextPrice, output: 2.0 } });
        mocks.updatePrice.mockResolvedValueOnce({ status: "approved" });

        const res = await pricingReviewPost(
          new NextRequest("http://localhost/api/admin/pricing/review", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelKey: "eval-custom-model", action: "approve" })
          })
        );
        expect(res.status).toBe(200);
        expect((await getEffectivePrices())["eval-custom-model"].input).toBe(nextPrice);
        expect((await getSummary("user-1", "all")).totalCost).toBeCloseTo(nextPrice, 4);
      }
    });

    it("enroll, harness/report, harness-relay-identity, cleanup-claude-legacy, and pricing/lookup all invalidate caches synchronously", async () => {
      // 1. enroll -> devices + agent-update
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
            upsert: vi.fn().mockResolvedValue({ id: "dev-new", userId: "user-1", name: "NewMac" })
          },
          deviceToken: {
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
            create: vi.fn().mockResolvedValue({})
          }
        })
      );
      const vBeforeEnroll = getDashboardVersion("user-1");
      const enrollRes = await enrollPost(
        new NextRequest("http://localhost/api/devices/enroll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enrollToken: "etok_secret",
            device: { id: "dev-new", name: "NewMac" }
          })
        })
      );
      expect(enrollRes.status).toBe(200);
      expect(getDashboardVersion("user-1")).not.toBe(vBeforeEnroll);

      // 2. harness/report (with materialized dispatch usage + device promotion) -> devices + usage + agent-update
      mocks.authDeviceToken.mockResolvedValueOnce({ id: "tok-1", userId: "user-1", deviceId: "dev-1" });
      mocks.transaction.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          device: {
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            findUnique: vi.fn().mockResolvedValue({ agentReleaseVersion: "1.5.0", agentFeatureVersion: 8 })
          },
          deviceToken: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
          harnessProject: {
            findMany: vi.fn().mockResolvedValue([]),
            findUnique: vi.fn().mockResolvedValue(null),
            upsert: vi.fn().mockResolvedValue({ id: "hp-1", userId: "user-1", batch: "B1" })
          },
          harnessTransition: { create: vi.fn().mockResolvedValue({}) },
          harnessGate: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          harnessDispatchRun: { upsert: vi.fn().mockResolvedValue({}) },
          usageEvent: {
            findUnique: vi.fn().mockResolvedValue(null),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
            upsert: vi.fn().mockResolvedValue({})
          }
        })
      );
      const vBeforeReport = getDashboardVersion("user-1");
      const reportRes = await harnessReportPost(
        new NextRequest("http://localhost/api/harness/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            repoKey: "github.com/org/repo",
            name: "repo",
            agent: { releaseVersion: LATEST_AGENT_RELEASE.version, featureVersion: 9 },
            state: { status: "building", batch: "B1", fixRounds: 0, completed: 0, total: 1 },
            dispatchRuns: [
              {
                runId: "run-1",
                taskId: "t1",
                batch: "B1",
                feature: "F001",
                role: "generator",
                agentId: "codex-1",
                modelFamily: "codex",
                transport: "local-cli",
                lockedSha: "a".repeat(40),
                startedAt: "2026-12-07T08:00:00Z",
                finishedAt: "2026-12-07T08:01:00Z",
                durationMs: 60_000,
                outcome: "ok",
                usageCapture: "materialize",
                usage: {
                  model: "gpt-5",
                  input_tokens: 100,
                  cached_input_tokens: 0,
                  cache_write_tokens: 0,
                  output_tokens: 50,
                  reasoning_tokens: 0,
                  turns: 1,
                  extracted_from: "run-log"
                }
              }
            ]
          })
        })
      );
      expect(reportRes.status).toBe(200);
      const vAfterReport = getDashboardVersion("user-1");
      expect(vAfterReport).not.toBe(vBeforeReport);
      // Verify all three domains (usage, devices, agentUpdate) bumped in boot:usage:devices:quota:prices:agentUpdate
      const beforeParts = vBeforeReport.split(":").map(Number);
      const afterParts = vAfterReport.split(":").map(Number);
      expect(afterParts[1]).toBe(beforeParts[1] + 1); // usage
      expect(afterParts[2]).toBe(beforeParts[2] + 1); // devices
      expect(afterParts[5]).toBe(beforeParts[5] + 1); // agentUpdate

      // 3. harness-relay-identity -> devices + agent-update when promoted
      mocks.transaction.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          device: {
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            findUnique: vi.fn().mockResolvedValue({ agentReleaseVersion: "1.5.0", agentFeatureVersion: 8 })
          },
          deviceToken: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) }
        })
      );
      const vBeforeRelay = getDashboardVersion("user-1");
      await withHarnessRelayIdentity(
        { id: "tok-1", userId: "user-1", deviceId: "dev-1" },
        { releaseVersion: LATEST_AGENT_RELEASE.version, featureVersion: 9 },
        async () => "relayed"
      );
      const vAfterRelay = getDashboardVersion("user-1");
      expect(vAfterRelay.split(":")[2]).not.toBe(vBeforeRelay.split(":")[2]);
      expect(vAfterRelay.split(":")[5]).not.toBe(vBeforeRelay.split(":")[5]);

      // 4. cleanup-claude-legacy (dryRun: false with rows updated/deleted) -> usage:*
      mocks.isAdminAuthorized.mockReturnValueOnce(true);
      mocks.findManyEvents
        .mockResolvedValueOnce([
          { id: "e1", deviceId: "d1", sessionId: "s1", totalTokens: 100, sourceEventId: "claude:1" },
          { id: "e2", deviceId: "d1", sessionId: "s1", totalTokens: 200, sourceEventId: "claude:2" }
        ])
        .mockResolvedValueOnce([]);
      mocks.transaction.mockResolvedValueOnce([{}, { count: 1 }]);
      const vBeforeCleanup = getDashboardVersion("user-2");
      const cleanupRes = await cleanupLegacyPost(
        new NextRequest("http://localhost/api/admin/cleanup-claude-legacy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dryRun: false })
        })
      );
      expect(cleanupRes.status).toBe(200);
      expect(getDashboardVersion("user-2")).not.toBe(vBeforeCleanup);

      // 5. pricing/lookup auto_applied -> model-prices
      mocks.findManyPrices.mockResolvedValueOnce([{ modelKey: "gpt-5-new" }]);
      mocks.fetchLiteLLMCatalog.mockResolvedValueOnce({
        "gpt-5-new": {
          input_cost_per_token: 0.000002,
          output_cost_per_token: 0.000008,
          cache_read_input_token_cost: 0.0000005,
          cache_creation_input_token_cost: 0.000002
        }
      });
      mocks.fetchOpenRouterCatalog.mockResolvedValueOnce(null);
      mocks.updateManyPrices.mockResolvedValueOnce({ count: 1 });
      const vBeforeLookup = getDashboardVersion("user-1");
      await runPriceLookups(["gpt-5-new"]);
      expect(getDashboardVersion("user-1")).not.toBe(vBeforeLookup);
    });
  });

  describe("2. Hard TTL expiry & Single-Flight write-race protection", () => {
    it("recomputes synchronously on 1st read after 30s hard TTL expires (zero SWR)", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-07T08:00:00.000Z"));

      let seq = 0;
      const readVal = () =>
        withFreshCache({
          key: "eval:hard-ttl",
          ttlMs: 30_000,
          tags: [CACHE_TAGS.usage("u1")],
          compute: async () => ++seq
        });

      expect(await readVal()).toBe(1);
      vi.advanceTimersByTime(29_999);
      expect(await readVal()).toBe(1);

      // 1ms past TTL: MUST block & return 2 on the VERY FIRST read (never 1)
      vi.advanceTimersByTime(1);
      expect(await readVal()).toBe(2);
      expect(seq).toBe(2);
    });

    it("prevents stale in-flight compute() from coalescing or overwriting cache after invalidation", async () => {
      let resolveOld!: (v: string) => void;
      let resolveNew!: (v: string) => void;
      const oldPromise = new Promise<string>((r) => {
        resolveOld = r;
      });
      const newPromise = new Promise<string>((r) => {
        resolveNew = r;
      });

      let invocations = 0;
      const pOld = withFreshCache({
        key: "eval:race",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1")],
        compute: async () => {
          invocations += 1;
          return oldPromise;
        }
      });

      // Concurrent read at same epoch coalesces
      const pOldCoalesced = withFreshCache({
        key: "eval:race",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1")],
        compute: async () => {
          invocations += 1;
          return "should-not-run";
        }
      });
      expect(invocations).toBe(1);

      // Write invalidates while pOld is still in flight
      invalidateUserUsageCache("u1");

      // New read MUST NOT coalesce onto pOld
      const pNew = withFreshCache({
        key: "eval:race",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1")],
        compute: async () => {
          invocations += 1;
          return newPromise;
        }
      });
      expect(invocations).toBe(2);

      // New finishes first -> writes fresh-2; old finishes after -> must NOT overwrite
      resolveNew("fresh-2");
      expect(await pNew).toBe("fresh-2");

      resolveOld("stale-1");
      expect(await pOld).toBe("stale-1");
      expect(await pOldCoalesced).toBe("stale-1");

      const finalRead = await withFreshCache({
        key: "eval:race",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1")],
        compute: async () => "unexpected-recompute"
      });
      expect(finalRead).toBe("fresh-2");
    });
  });

  describe("3. GET /api/dashboard/version", () => {
    it("enforces auth 401/200, no-store headers, 0 DB queries, tenant isolation, and all domain advances", async () => {
      mocks.authSession.mockResolvedValueOnce(null);
      const unauth = await dashboardVersionGet();
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");

      mocks.authSession.mockResolvedValue({ user: { id: "tenant-1" } });
      const res1 = await dashboardVersionGet();
      expect(res1.status).toBe(200);
      expect(res1.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
      const v1 = ((await res1.json()) as { version: string }).version;

      // Cross-tenant isolation
      invalidateUserUsageCache("tenant-2");
      invalidateUserDevicesCache("tenant-2");
      invalidateUserQuotaCache("tenant-2");
      invalidateUserAgentUpdateCache("tenant-2");
      expect(((await (await dashboardVersionGet()).json()) as { version: string }).version).toBe(v1);

      // All domain advances for tenant-1
      const mutators = [
        () => invalidateUserUsageCache("tenant-1"),
        () => invalidateUserDevicesCache("tenant-1"),
        () => invalidateUserQuotaCache("tenant-1"),
        () => invalidateModelPricesCache(),
        () => invalidateUserAgentUpdateCache("tenant-1"),
        () => invalidateAllUsageCache()
      ];
      let prev = v1;
      for (const mutate of mutators) {
        mutate();
        const next = ((await (await dashboardVersionGet()).json()) as { version: string }).version;
        expect(next).not.toBe(prev);
        prev = next;
      }

      // Strictly 0 DB queries during /api/dashboard/version calls
      expect(mocks.queryRaw).not.toHaveBeenCalled();
      expect(mocks.findManyDevices).not.toHaveBeenCalled();
      expect(mocks.findManyPrices).not.toHaveBeenCalled();
      expect(mocks.findFirstEvent).not.toHaveBeenCalled();
    });
  });

  describe("4. AutoRefresh behavior", () => {
    beforeEach(() => {
      mocks.autoRefreshHookMode = true;
      vi.useFakeTimers();
      mocks.cleanup = undefined;
      mocks.listeners.clear();
      mocks.windowListeners.clear();
      mocks.pending = false;
      mocks.ref.current = undefined;
      vi.stubGlobal("fetch", mocks.fetch);
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          visibilityState: "visible",
          addEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
            const set = mocks.listeners.get(type) ?? new Set();
            set.add(listener);
            mocks.listeners.set(type, set);
          }),
          removeEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
            mocks.listeners.get(type)?.delete(listener);
          })
        }
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          addEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
            const set = mocks.windowListeners.get(type) ?? new Set();
            set.add(listener);
            mocks.windowListeners.set(type, set);
          }),
          removeEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
            mocks.windowListeners.get(type)?.delete(listener);
          })
        }
      });
    });

    it("catches stale initialVersion on mount (Browser Back), polls 15s refreshing ONLY on change, backs off on error, decouples 3s visibilityCooldownMs, and handles pageshow", async () => {
      // 4a. Stale initialVersion on mount -> immediate refresh
      mocks.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ version: "b1:2:0:0:0:0" })
      });
      AutoRefresh({
        intervalMs: 60_000,
        versionUrl: "/api/dashboard/version",
        initialVersion: "b1:1:0:0:0:0",
        versionPollMs: 15_000
      });
      await flushMicrotasks();
      expect(mocks.refresh).toHaveBeenCalledTimes(1);

      // Reset component state cleanly for polling + backoff + cooldown + pageshow tests
      mocks.cleanup?.();
      mocks.refresh.mockClear();
      mocks.fetch.mockReset();
      mocks.ref.current = undefined;

      // 4b. Mount match -> no refresh; test backoff cleanly without 60s fallback collision
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => ({ version: "b1:5:0:0:0:0" })
      });
      AutoRefresh({
        intervalMs: 120_000,
        versionUrl: "/api/dashboard/version",
        initialVersion: "b1:5:0:0:0:0",
        versionPollMs: 15_000
      });
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
      expect(mocks.refresh).not.toHaveBeenCalled();

      // 15s poll with same version -> no refresh
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
      expect(mocks.refresh).not.toHaveBeenCalled();

      // Failed probe -> exponential backoff: next poll waits 30s (15s * 2^1), not 15s
      mocks.fetch.mockResolvedValueOnce({ ok: false, status: 503 });
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(3);

      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(3); // backed off!

      mocks.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ version: "b1:5:0:0:0:0" })
      });
      vi.advanceTimersByTime(15_000); // 30s elapsed
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(4);

      // 4c. Decoupled 3s visibilityCooldownMs on 60s page
      mocks.cleanup?.();
      mocks.cleanup = undefined;
      mocks.refresh.mockClear();
      mocks.fetch.mockReset();
      mocks.ref.current = undefined;
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => ({ version: "b1:5:0:0:0:0" })
      });
      AutoRefresh({
        intervalMs: 60_000,
        versionUrl: "/api/dashboard/version",
        initialVersion: "b1:5:0:0:0:0",
        versionPollMs: 15_000
      });
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(1);

      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      for (const l of mocks.listeners.get("visibilitychange") ?? []) l();
      vi.advanceTimersByTime(1_000); // < 3s cooldown
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      for (const l of mocks.listeners.get("visibilitychange") ?? []) l();
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(1); // did NOT probe immediately

      // Wait past 3s cooldown -> hide & return probes immediately and refreshes on version change
      vi.advanceTimersByTime(3_500);
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      for (const l of mocks.listeners.get("visibilitychange") ?? []) l();
      vi.advanceTimersByTime(500);
      mocks.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ version: "b1:6:0:0:0:0" })
      });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      for (const l of mocks.listeners.get("visibilitychange") ?? []) l();
      await flushMicrotasks();
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
      expect(mocks.refresh).toHaveBeenCalledTimes(1);

      // 4d. pageshow persisted:false ignored, persisted:true refreshes
      for (const l of mocks.windowListeners.get("pageshow") ?? []) l({ persisted: false });
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
      for (const l of mocks.windowListeners.get("pageshow") ?? []) l({ persisted: true });
      expect(mocks.refresh).toHaveBeenCalledTimes(2);

      // 4e. Simulate post-refresh RSC commit (re-render with new initialVersion), then verify hidden aborts in-flight probe & pauses polling
      AutoRefresh({
        intervalMs: 60_000,
        versionUrl: "/api/dashboard/version",
        initialVersion: "b1:6:0:0:0:0",
        versionPollMs: 15_000
      });
      let abortedSignal: AbortSignal | undefined;
      mocks.fetch.mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
        abortedSignal = init?.signal;
        return new Promise(() => {});
      });
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
      expect(abortedSignal?.aborted).toBe(false);
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      for (const l of mocks.listeners.get("visibilitychange") ?? []) l();
      expect(abortedSignal?.aborted).toBe(true);
      const callsWhileHidden = mocks.fetch.mock.calls.length;
      vi.advanceTimersByTime(120_000);
      expect(mocks.fetch.mock.calls.length).toBe(callsWhileHidden);
    });
  });

  describe("5. ClientRelativeTime, UI precision, prefetch=false & Invariants", () => {
    it("ClientRelativeTime renders SSR initialText + second-precision title and reuses shared clock", () => {
      const iso = "2026-12-07T07:45:53.000Z";
      const html = renderToStaticMarkup(
        React.createElement(NextIntlClientProvider, {
          locale: "zh-CN",
          timeZone: "Asia/Shanghai",
          messages: zhMessages,
          children: React.createElement(ClientRelativeTime, {
            iso,
            initialText: "17 分钟前",
            tz: "Asia/Shanghai",
            className: "text-gray-500"
          })
        })
      );

      expect(html).toContain("17 分钟前");
      expect(html).toContain(`title="${formatDateTimeSeconds(iso, "Asia/Shanghai")}"`);
      expect(html).toContain("15:45:53");

      const clientRelSrc = readFileSync(resolve(ROOT, "app/_components/client-relative-time.tsx"), "utf8");
      expect(clientRelSrc).toContain("subscribeSharedStatusClock");
      expect(clientRelSrc).not.toContain("setInterval");
    });

    it("RangeSelector & GitFilterToggle disable prefetch and homepage/devices wire AutoRefresh & formatDateTimeSeconds", () => {
      vi.stubGlobal("React", React);
      const rangeMarkup = renderToStaticMarkup(
        React.createElement(RangeSelector, {
          current: "all",
          searchParams: {},
          labels: { sevenDay: "7d", thirtyDay: "30d", all: "All" }
        })
      );
      expect(rangeMarkup).toContain("7d");
      const rangeSrc = readFileSync(resolve(ROOT, "app/_components/range-selector.tsx"), "utf8");
      expect(rangeSrc).toContain("prefetch={false}");

      const gitMarkup = renderToStaticMarkup(
        React.createElement(GitFilterToggle, {
          current: "all",
          searchParams: {},
          labels: { all: "All", gitOnly: "Git" }
        })
      );
      expect(gitMarkup).toContain("Git");
      const gitSrc = readFileSync(resolve(ROOT, "app/_components/git-filter-toggle.tsx"), "utf8");
      expect(gitSrc).toContain("prefetch={false}");

      const homeSrc = readFileSync(resolve(ROOT, "app/page.tsx"), "utf8");
      expect(homeSrc).toContain("formatDateTimeSeconds(summary.lastEventAt, tz)");
      expect(homeSrc).toContain('versionUrl="/api/dashboard/version"');
      expect(homeSrc).toContain("initialVersion={dashboardVersion}");
      expect(homeSrc).toContain("versionPollMs={15_000}");
      expect(homeSrc).toContain("<ClientRelativeTime");

      const devicesSrc = readFileSync(resolve(ROOT, "app/devices/page.tsx"), "utf8");
      expect(devicesSrc).toContain('versionUrl="/api/dashboard/version"');
      expect(devicesSrc).toContain("initialVersion={dashboardVersion}");
      expect(devicesSrc).toContain("versionPollMs={15_000}");
      expect(devicesSrc).toContain("<ClientRelativeTime");

      const deviceDetailSrc = readFileSync(resolve(ROOT, "app/devices/[id]/page.tsx"), "utf8");
      expect(deviceDetailSrc).toContain('versionUrl="/api/dashboard/version"');
      expect(deviceDetailSrc).toContain("initialVersion={dashboardVersion}");
      expect(deviceDetailSrc).toContain("versionPollMs={15_000}");

      const layoutSrc = readFileSync(resolve(ROOT, "app/layout.tsx"), "utf8");
      expect(layoutSrc).toContain("getCachedAgentUpdateSummary");
    });

    it("preserves globalThis store symbol, removes unstable_cache from homepage paths, and keeps release invariants", () => {
      const freshCacheSrc = readFileSync(resolve(ROOT, "src/server/fresh-cache.ts"), "utf8");
      expect(freshCacheSrc).toContain('Symbol.for("@tokenizer/fresh-cache-store")');
      const globalRecord = globalThis as Record<symbol, unknown>;
      expect(globalRecord[Symbol.for("@tokenizer/fresh-cache-store")]).toBe(getFreshCacheStore());

      for (const relPath of [
        "src/server/summaries.ts",
        "src/server/quota.ts",
        "src/server/model-prices.ts",
        "src/server/agent-version.ts",
        "app/page.tsx",
        "app/layout.tsx",
        "app/_components/subscription-card.tsx"
      ]) {
        const content = readFileSync(resolve(ROOT, relPath), "utf8");
        expect(content, `${relPath} must not call unstable_cache(`).not.toMatch(/unstable_cache\s*\(/);
      }

      expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
      expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
      expect(compareAgentReleaseVersion(LATEST_AGENT_RELEASE.version, "1.6.0")).toBeGreaterThanOrEqual(0);
    });
  });
});
