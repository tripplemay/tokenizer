import { randomBytes } from "node:crypto";

const STORE_SYMBOL = Symbol.for("@tokenizer/fresh-cache-store");
export const MAX_FRESH_CACHE_ENTRIES = 1000;

type CacheEntry = {
  value: unknown;
  expiresAt: number;
  versionSnapshot: string;
};

export type FreshCacheStore = {
  bootId: string;
  entries: Map<string, CacheEntry>;
  inFlight: Map<string, Promise<unknown>>;
  epochs: Map<string, number>;
  testOverrideEnabled: boolean | null;
};

export const CACHE_TAGS = {
  usage: (userId: string) => `usage:${userId}`,
  usageAll: () => "usage:*",
  devices: (userId: string) => `devices:${userId}`,
  devicesAll: () => "devices:*",
  deviceNames: (userId: string) => `device-names:${userId}`,
  deviceNamesAll: () => "device-names:*",
  quota: (userId: string) => `quota:${userId}`,
  quotaAll: () => "quota:*",
  agentUpdate: (userId: string) => `agent-update:${userId}`,
  agentUpdateAll: () => "agent-update:*",
  budgets: (userId: string) => `budgets:${userId}`,
  modelPrices: () => "model-prices",
  timezone: (userId: string) => `timezone:${userId}`
} as const;

function createStore(): FreshCacheStore {
  return {
    bootId: randomBytes(6).toString("hex"),
    entries: new Map(),
    inFlight: new Map(),
    epochs: new Map(),
    testOverrideEnabled: null
  };
}

export function getFreshCacheStore(): FreshCacheStore {
  const globalRecord = globalThis as Record<symbol, FreshCacheStore | undefined>;
  let store = globalRecord[STORE_SYMBOL];
  if (!store) {
    store = createStore();
    globalRecord[STORE_SYMBOL] = store;
  }
  return store;
}

function isFreshCacheEnabled(store: FreshCacheStore): boolean {
  if (store.testOverrideEnabled !== null) return store.testOverrideEnabled;
  return process.env.VITEST !== "true";
}

function captureTagVersions(store: FreshCacheStore, tags: readonly string[]): string {
  return tags.map((tag) => String(store.epochs.get(tag) ?? 0)).join("|");
}

function setEntry(store: FreshCacheStore, key: string, entry: CacheEntry): void {
  store.entries.delete(key);
  store.entries.set(key, entry);
  while (store.entries.size > MAX_FRESH_CACHE_ENTRIES) {
    const oldestKey = store.entries.keys().next().value;
    if (oldestKey === undefined) break;
    store.entries.delete(oldestKey);
  }
}

export function invalidateFreshCacheTags(tags: readonly string[]): void {
  const store = getFreshCacheStore();
  for (const tag of tags) {
    store.epochs.set(tag, (store.epochs.get(tag) ?? 0) + 1);
  }
}

export function invalidateUserUsageCache(userId: string): void {
  invalidateFreshCacheTags([CACHE_TAGS.usage(userId)]);
}

export function invalidateAllUsageCache(): void {
  invalidateFreshCacheTags([CACHE_TAGS.usageAll()]);
}

export function invalidateUserDevicesCache(userId: string): void {
  invalidateFreshCacheTags([CACHE_TAGS.devices(userId)]);
}

export function invalidateUserDeviceNamesCache(userId: string): void {
  invalidateFreshCacheTags([CACHE_TAGS.deviceNames(userId)]);
}

export function invalidateUserTimezoneCache(userId: string): void {
  invalidateFreshCacheTags([CACHE_TAGS.timezone(userId)]);
}

export function invalidateUserQuotaCache(userId: string): void {
  invalidateFreshCacheTags([CACHE_TAGS.quota(userId)]);
}

export function invalidateUserAgentUpdateCache(userId?: string): void {
  invalidateFreshCacheTags([userId ? CACHE_TAGS.agentUpdate(userId) : CACHE_TAGS.agentUpdateAll()]);
}

export function invalidateModelPricesCache(): void {
  invalidateFreshCacheTags([CACHE_TAGS.modelPrices()]);
}

export function invalidateUserBudgetsCache(userId: string): void {
  invalidateFreshCacheTags([CACHE_TAGS.budgets(userId)]);
}

/**
 * O(1), zero-DB mutation epoch snapshot for a tenant's dashboard views.
 * Includes global wildcards and per-tenant domain epochs plus process bootId.
 */
export function getDashboardVersion(userId: string): string {
  const store = getFreshCacheStore();
  const usage =
    (store.epochs.get(CACHE_TAGS.usageAll()) ?? 0) +
    (store.epochs.get(CACHE_TAGS.usage(userId)) ?? 0);
  const devices =
    (store.epochs.get(CACHE_TAGS.devicesAll()) ?? 0) +
    (store.epochs.get(CACHE_TAGS.devices(userId)) ?? 0);
  const quota =
    (store.epochs.get(CACHE_TAGS.quotaAll()) ?? 0) +
    (store.epochs.get(CACHE_TAGS.quota(userId)) ?? 0);
  const prices = store.epochs.get(CACHE_TAGS.modelPrices()) ?? 0;
  const agentUpdate =
    (store.epochs.get(CACHE_TAGS.agentUpdateAll()) ?? 0) +
    (store.epochs.get(CACHE_TAGS.agentUpdate(userId)) ?? 0);
  return `${store.bootId}:${usage}:${devices}:${quota}:${prices}:${agentUpdate}`;
}

export function withFreshCache<T>(options: {
  key: string;
  ttlMs: number;
  tags: readonly string[];
  compute: () => Promise<T>;
}): Promise<T> {
  const store = getFreshCacheStore();
  if (!isFreshCacheEnabled(store)) {
    return options.compute();
  }

  const versionSnapshot = captureTagVersions(store, options.tags);
  const existing = store.entries.get(options.key);
  if (existing) {
    if (Date.now() < existing.expiresAt && existing.versionSnapshot === versionSnapshot) {
      // Promote LRU recency on fresh hit.
      store.entries.delete(options.key);
      store.entries.set(options.key, existing);
      return Promise.resolve(existing.value as T);
    }
    // Strictly forbid SWR: remove stale or superseded entry immediately.
    store.entries.delete(options.key);
  }

  const inFlightKey = `${options.key}\0${versionSnapshot}`;
  const existingFlight = store.inFlight.get(inFlightKey);
  if (existingFlight) {
    return existingFlight as Promise<T>;
  }

  const promise = (async () => {
    try {
      const value = await options.compute();
      // Guard against write-during-read race: only persist if epochs stayed unchanged.
      if (captureTagVersions(store, options.tags) === versionSnapshot) {
        setEntry(store, options.key, {
          value,
          expiresAt: Date.now() + options.ttlMs,
          versionSnapshot
        });
      }
      return value;
    } finally {
      store.inFlight.delete(inFlightKey);
    }
  })();

  store.inFlight.set(inFlightKey, promise);
  return promise;
}

export function setFreshCacheEnabledForTests(enabled: boolean | null): void {
  const store = getFreshCacheStore();
  store.testOverrideEnabled = enabled;
}

export function resetFreshCacheStore(): void {
  const store = getFreshCacheStore();
  store.bootId = randomBytes(6).toString("hex");
  store.entries.clear();
  store.inFlight.clear();
  store.epochs.clear();
  store.testOverrideEnabled = null;
}
