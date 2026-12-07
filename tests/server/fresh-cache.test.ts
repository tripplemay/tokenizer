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
  MAX_FRESH_CACHE_ENTRIES,
  resetFreshCacheStore,
  setFreshCacheEnabledForTests,
  withFreshCache
} from "@/server/fresh-cache";

describe("fresh-cache zero-SWR write-invalidated store (F001)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetFreshCacheStore();
    setFreshCacheEnabledForTests(true);
  });

  afterEach(() => {
    resetFreshCacheStore();
    vi.useRealTimers();
  });

  it("enforces hard TTL synchronously with zero stale-while-revalidate", async () => {
    let seq = 0;
    const load = () =>
      withFreshCache({
        key: "summary:u1:all",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1"), CACHE_TAGS.usageAll()],
        compute: async () => ++seq
      });

    expect(await load()).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(await load()).toBe(1);

    // 1ms past TTL must immediately block & recompute fresh value (never return 1).
    vi.advanceTimersByTime(1);
    expect(await load()).toBe(2);
    expect(await load()).toBe(2);
  });

  it("honors 1st, 2nd, and 3rd consecutive invalidations of the same tag (no Next.js FileSystemCache regression)", async () => {
    let count = 100;
    const readSummary = () =>
      withFreshCache({
        key: "summary:u1:7d",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1"), CACHE_TAGS.usageAll()],
        compute: async () => count
      });

    expect(await readSummary()).toBe(100);

    // Invalidation #1
    count = 101;
    invalidateUserUsageCache("u1");
    expect(await readSummary()).toBe(101);

    // Invalidation #2
    count = 102;
    invalidateUserUsageCache("u1");
    expect(await readSummary()).toBe(102);

    // Invalidation #3
    count = 103;
    invalidateUserUsageCache("u1");
    expect(await readSummary()).toBe(103);
  });

  it("isolates invalidation by tenant while supporting global wildcard invalidation", async () => {
    let u1Val = 1;
    let u2Val = 10;

    const loadU1 = () =>
      withFreshCache({
        key: "summary:u1",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1"), CACHE_TAGS.usageAll()],
        compute: async () => u1Val
      });
    const loadU2 = () =>
      withFreshCache({
        key: "summary:u2",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u2"), CACHE_TAGS.usageAll()],
        compute: async () => u2Val
      });

    expect(await loadU1()).toBe(1);
    expect(await loadU2()).toBe(10);

    u1Val = 2;
    u2Val = 20;
    invalidateUserUsageCache("u1");

    expect(await loadU1()).toBe(2);
    expect(await loadU2()).toBe(10); // u2 still cached!

    invalidateAllUsageCache();
    expect(await loadU2()).toBe(20); // wildcard hits u2
  });

  it("coalesces concurrent misses at same epoch and prevents stale in-flight write-race pollution", async () => {
    let resolveFirst!: (val: string) => void;
    let resolveSecond!: (val: string) => void;
    const calls: string[] = [];

    const firstPromise = new Promise<string>((r) => {
      resolveFirst = r;
    });
    const secondPromise = new Promise<string>((r) => {
      resolveSecond = r;
    });

    const p1a = withFreshCache({
      key: "summary:race",
      ttlMs: 30_000,
      tags: [CACHE_TAGS.usage("u1")],
      compute: async () => {
        calls.push("run1");
        return firstPromise;
      }
    });
    const p1b = withFreshCache({
      key: "summary:race",
      ttlMs: 30_000,
      tags: [CACHE_TAGS.usage("u1")],
      compute: async () => {
        calls.push("should-coalesce");
        return "unused";
      }
    });

    expect(calls).toEqual(["run1"]);

    // While run1 is in flight, a write invalidates usage("u1")!
    invalidateUserUsageCache("u1");

    // A new reader must NOT coalesce onto stale run1.
    const p2 = withFreshCache({
      key: "summary:race",
      ttlMs: 30_000,
      tags: [CACHE_TAGS.usage("u1")],
      compute: async () => {
        calls.push("run2");
        return secondPromise;
      }
    });
    expect(calls).toEqual(["run1", "run2"]);

    // Run2 finishes first and caches "fresh-v2"; run1 finishes later and must NOT overwrite cache.
    resolveSecond("fresh-v2");
    expect(await p2).toBe("fresh-v2");

    resolveFirst("stale-v1");
    expect(await p1a).toBe("stale-v1");
    expect(await p1b).toBe("stale-v1");

    // Subsequent read must receive "fresh-v2", NOT "stale-v1"!
    const cachedAfter = await withFreshCache({
      key: "summary:race",
      ttlMs: 30_000,
      tags: [CACHE_TAGS.usage("u1")],
      compute: async () => "unexpected-recompute"
    });
    expect(cachedAfter).toBe("fresh-v2");
  });

  it("does not cache rejected computations and caps entry map size with LRU eviction", async () => {
    let attempts = 0;
    await expect(
      withFreshCache({
        key: "summary:err",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1")],
        compute: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient DB error");
          return "ok";
        }
      })
    ).rejects.toThrow("transient DB error");

    expect(
      await withFreshCache({
        key: "summary:err",
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1")],
        compute: async () => "ok"
      })
    ).toBe("ok");

    for (let i = 0; i < MAX_FRESH_CACHE_ENTRIES + 25; i += 1) {
      await withFreshCache({
        key: `lru:${i}`,
        ttlMs: 30_000,
        tags: [CACHE_TAGS.usage("u1")],
        compute: async () => i
      });
    }
    expect(getFreshCacheStore().entries.size).toBe(MAX_FRESH_CACHE_ENTRIES);
  });

  it("tracks bootId and all domain epochs in getDashboardVersion with tenant isolation", () => {
    const vU1Initial = getDashboardVersion("u1");
    const vU2Initial = getDashboardVersion("u2");
    expect(vU1Initial).toBe(vU2Initial);

    invalidateUserUsageCache("u1");
    expect(getDashboardVersion("u1")).not.toBe(vU1Initial);
    expect(getDashboardVersion("u2")).toBe(vU2Initial);

    const beforeDevices = getDashboardVersion("u1");
    invalidateUserDevicesCache("u1");
    expect(getDashboardVersion("u1")).not.toBe(beforeDevices);

    const beforeQuota = getDashboardVersion("u1");
    invalidateUserQuotaCache("u1");
    expect(getDashboardVersion("u1")).not.toBe(beforeQuota);

    const beforePrices = getDashboardVersion("u1");
    const u2BeforePrices = getDashboardVersion("u2");
    invalidateModelPricesCache();
    expect(getDashboardVersion("u1")).not.toBe(beforePrices);
    expect(getDashboardVersion("u2")).not.toBe(u2BeforePrices);

    const beforeAgentUpdate = getDashboardVersion("u1");
    invalidateUserAgentUpdateCache("u1");
    expect(getDashboardVersion("u1")).not.toBe(beforeAgentUpdate);
  });

  it("bypasses cache in VITEST unless explicitly enabled and shares store via globalThis Symbol", async () => {
    setFreshCacheEnabledForTests(null);
    let calls = 0;
    await withFreshCache({
      key: "bypass:k",
      ttlMs: 30_000,
      tags: [CACHE_TAGS.usage("u1")],
      compute: async () => ++calls
    });
    await withFreshCache({
      key: "bypass:k",
      ttlMs: 30_000,
      tags: [CACHE_TAGS.usage("u1")],
      compute: async () => ++calls
    });
    expect(calls).toBe(2);

    const globalRef = globalThis as Record<symbol, unknown>;
    expect(globalRef[Symbol.for("@tokenizer/fresh-cache-store")]).toBe(getFreshCacheStore());
  });
});
