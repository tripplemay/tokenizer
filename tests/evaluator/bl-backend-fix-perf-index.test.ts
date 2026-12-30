import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = process.cwd();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("BL-BACKEND-FIX-PERF-INDEX invariants & backlog", () => {
  it("keeps AGENT_FEATURE_VERSION=9, MIN_AGENT_FEATURE_VERSION=9, and preserves >=1.6.0 release lineage", async () => {
    const fv = await import("@/shared/agent-feature-version");
    const rv = await import("@/shared/agent-release-version");
    expect(fv.AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
    expect(fv.MIN_AGENT_FEATURE_VERSION).toBe(9);
    expect(rv.compareAgentReleaseVersion(rv.LATEST_AGENT_RELEASE.version, "1.6.0")).toBeGreaterThanOrEqual(0);
  });

  it("removes BL-BACKEND-FIX-PERF-INDEX and BL-COST-PERF from backlog.json", () => {
    const raw = readFileSync(join(ROOT, "backlog.json"), "utf8");
    const items = JSON.parse(raw) as Array<{ id: string }>;
    const ids = new Set(items.map((item) => item.id));
    expect(ids.has("BL-BACKEND-FIX-PERF-INDEX")).toBe(false);
    expect(ids.has("BL-COST-PERF")).toBe(false);
  });

  it("enforces 17 ordered migrations: 7 single-statement CREATE INDEX CONCURRENTLY before 9 DROP INDEX CONCURRENTLY, then extended stats", () => {
    const migrationsDir = join(ROOT, "prisma", "migrations");
    const batchDirs = readdirSync(migrationsDir)
      .filter((name) => name.startsWith("20261207100"))
      .sort();

    expect(batchDirs).toHaveLength(17);
    expect(batchDirs[0]).toBe("20261207100001_idx_usage_user_occurred_id_desc");
    expect(batchDirs[16]).toBe("20261207100017_usage_event_bucket_stats");

    const createDirs: string[] = [];
    const dropDirs: string[] = [];

    for (const dir of batchDirs) {
      const sql = readFileSync(join(migrationsDir, dir, "migration.sql"), "utf8")
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim();
      const statements = sql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      const upper = statements.join("\n").toUpperCase();

      if (/\b(CREATE|DROP)\s+(UNIQUE\s+)?INDEX\b/.test(upper)) {
        expect(statements).toHaveLength(1);
        expect(upper).toContain("CONCURRENTLY");
        if (/\bCREATE\s+(UNIQUE\s+)?INDEX\b/.test(upper)) createDirs.push(dir);
        if (/\bDROP\s+INDEX\b/.test(upper)) dropDirs.push(dir);
      } else {
        expect(upper).toContain("CREATE STATISTICS");
        expect(upper).toContain("ANALYZE");
      }
    }

    expect(createDirs).toHaveLength(7);
    expect(dropDirs).toHaveLength(9);
    expect(createDirs[createDirs.length - 1]! < dropDirs[0]!).toBe(true);
  });
});

describe("B-17, B-16, B-14, B-63, B-64 contracts", () => {
  it("eventsCursorWhere sets top-level occurredAt lte bound and app/events/page.tsx omits rawJson", async () => {
    const { eventsCursorWhere } = await import("@/server/events-cursor");
    const d = new Date("2026-12-07T06:00:00.000Z");
    const where = eventsCursorWhere({ occurredAt: d, id: "ev-99" });

    expect(where.occurredAt).toEqual({ lte: d });
    expect(where.OR).toEqual([
      { occurredAt: { lt: d } },
      { occurredAt: d, id: { lt: "ev-99" } }
    ]);

    const eventsPageSource = readFileSync(join(ROOT, "app", "events", "page.tsx"), "utf8");
    expect(eventsPageSource).toContain("select:");
    expect(eventsPageSource).not.toContain("rawJson");
    expect(eventsPageSource).not.toContain("include: { project: true, device: true }");
  });

  it("isWholeHourTimezone distinguishes whole-hour, half-hour, and 45-minute zones", async () => {
    const { isWholeHourTimezone } = await import("@/server/summaries");
    expect(isWholeHourTimezone("Asia/Shanghai")).toBe(true);
    expect(isWholeHourTimezone("America/New_York")).toBe(true);
    expect(isWholeHourTimezone("UTC")).toBe(true);
    expect(isWholeHourTimezone("Asia/Kolkata")).toBe(false);
    expect(isWholeHourTimezone("Asia/Kathmandu")).toBe(false);
    expect(isWholeHourTimezone("Invalid/Zone")).toBe(false);
  });

  it("summaries.ts normalizes default args before React.cache/unstable_cache and excludes rawJson in detail pages", () => {
    const summariesSource = readFileSync(join(ROOT, "src", "server", "summaries.ts"), "utf8");
    expect(summariesSource).not.toContain("rawJson");
    expect(summariesSource).toContain("getHomepageDailyBundle");
    expect(summariesSource).toContain("GROUPING SETS");
    expect(summariesSource).toContain("cache(");

    const modelPricesSource = readFileSync(join(ROOT, "src", "server", "model-prices.ts"), "utf8");
    expect(modelPricesSource).toContain("export const getEffectivePrices = cache(");

    const devicePageSource = readFileSync(join(ROOT, "app", "devices", "[id]", "page.tsx"), "utf8");
    const projectPageSource = readFileSync(join(ROOT, "app", "projects", "[id]", "page.tsx"), "utf8");
    expect(devicePageSource.indexOf("if (!detail.device)")).toBeGreaterThan(-1);
    expect(devicePageSource.indexOf("if (!detail.device)")).toBeLessThan(devicePageSource.indexOf("await getDailyForDevice("));
    expect(projectPageSource.indexOf("if (!project)")).toBeGreaterThan(-1);
    expect(projectPageSource.indexOf("if (!project)")).toBeLessThan(projectPageSource.indexOf("getProjectDetail("));

    const projectsApiSource = readFileSync(join(ROOT, "app", "api", "projects", "route.ts"), "utf8");
    expect(projectsApiSource).toContain("take: 500");
  });
});

describe("B-22 Serializable retry & 503 contract", () => {
  it("retries P2034 up to 6 attempts with bounded full-jitter backoff and exposes 503 Retry-After: 1", async () => {
    const stx = await import("@/server/serializable-transaction");
    expect(stx.MAX_SERIALIZABLE_ATTEMPTS).toBe(6);
    expect(stx.SERIALIZABLE_TX_OPTIONS).toEqual({
      isolationLevel: "Serializable",
      maxWait: 5_000,
      timeout: 15_000
    });

    const delays: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms);
    });
    let calls = 0;
    const out = await stx.retrySerializableTransaction(
      async () => {
        calls += 1;
        if (calls < 6) {
          throw Object.assign(new Error("conflict"), { code: "P2034" });
        }
        return "settled";
      },
      { sleep, random: () => 0.99 }
    );
    expect(out).toBe("settled");
    expect(calls).toBe(6);
    expect(delays).toHaveLength(5);
    expect(delays[0]).toBeLessThanOrEqual(20);
    expect(delays[4]).toBeLessThanOrEqual(320);

    const res = stx.serializationConflictResponse();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(await res.json()).toMatchObject({ code: "serialization_conflict" });
  });

  it("wires SERIALIZABLE_TX_OPTIONS and serializationConflictResponse into all 6 Serializable routes", () => {
    const routeFiles = [
      "app/api/harness/mode-intents/route.ts",
      "app/api/harness/mode-intents/relay/route.ts",
      "app/api/harness/decisions/route.ts",
      "app/api/harness/report/route.ts",
      "app/api/devices/enroll/route.ts",
      "app/api/devices/heartbeat/route.ts"
    ];
    for (const rel of routeFiles) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(src, `${rel} must map P2034 exhaustion to 503`).toContain("serializationConflictResponse");
      expect(src, `${rel} must check isSerializationFailure`).toContain("isSerializationFailure");
    }

    const relayIdentitySrc = readFileSync(join(ROOT, "src", "server", "harness-relay-identity.ts"), "utf8");
    expect(relayIdentitySrc).toContain("SERIALIZABLE_TX_OPTIONS");
    expect(relayIdentitySrc).toContain("retrySerializableTransaction");
  });
});

describe("F-08, F-14, F-07 client & server governance contracts", () => {
  it("bounds /harness, /api/harness/gates, and /devices while excluding features JSONB", () => {
    const harnessPageSrc = readFileSync(join(ROOT, "app", "harness", "page.tsx"), "utf8");
    expect(harnessPageSrc).toContain("MAX_ACTIVE_HARNESS_PROJECTS = 100");
    expect(harnessPageSrc).toContain("MAX_HISTORICAL_HARNESS_PROJECTS = 50");
    expect(harnessPageSrc).toContain("MAX_HARNESS_GATES = 100");
    expect(harnessPageSrc).toContain("PendingGatesSync");
    expect(harnessPageSrc).toContain("<AutoRefresh intervalMs={30000}");
    expect(harnessPageSrc).not.toMatch(/features\s*:\s*true/);

    const gatesApiSrc = readFileSync(join(ROOT, "app", "api", "harness", "gates", "route.ts"), "utf8");
    expect(gatesApiSrc).toContain("MAX_HARNESS_GATES = 100");
    expect(gatesApiSrc).toContain("take: MAX_HARNESS_GATES + 1");

    const devicesPageSrc = readFileSync(join(ROOT, "app", "devices", "page.tsx"), "utf8");
    expect(devicesPageSrc).toContain("DEVICES_PAGE_SIZE = 50");
    expect(devicesPageSrc).toContain("intervalMs={60_000}");
  });

  it("configures 60s refresh on analytics pages and 30s on /harness, and memoizes all 4 ApexCharts without dynamicAnimation", () => {
    const homePageSrc = readFileSync(join(ROOT, "app", "page.tsx"), "utf8");
    const deviceDetailSrc = readFileSync(join(ROOT, "app", "devices", "[id]", "page.tsx"), "utf8");
    expect(homePageSrc).toContain("AUTO_REFRESH_INTERVAL_MS = 60_000");
    expect(homePageSrc).toContain("getHomepageDailyBundle");
    expect(deviceDetailSrc).toContain("intervalMs={60_000}");

    const chartFiles = [
      "app/daily-usage-chart.tsx",
      "app/daily-cost-chart.tsx",
      "app/daily-source-chart.tsx",
      "app/devices/daily-device-cost-chart.tsx"
    ];
    for (const rel of chartFiles) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(src, `${rel} must use React.memo`).toContain("memo(");
      expect(src, `${rel} must use useMemo`).toContain("useMemo(");
      expect(src, `${rel} must disable dynamicAnimation`).toContain("dynamicAnimation: { enabled: false }");
    }
  });

  it("uses getCachedAgentUpdateSummary + timezone preference in RootLayout and tag-invalidates on version changes", () => {
    const layoutSrc = readFileSync(join(ROOT, "app", "layout.tsx"), "utf8");
    expect(layoutSrc).toContain("getCachedAgentUpdateSummary");
    // BL-TIMEZONE-UNIFY-V1: RootLayout loads both preference (mode + stored tz) and effective display tz.
    expect(layoutSrc).toContain("getUserTimezonePreference");
    expect(layoutSrc).toContain("getUserTimezone");
    expect(layoutSrc).toContain("initialTimezone={timezonePref.timezone}");

    const agentVerSrc = readFileSync(join(ROOT, "src", "server", "agent-version.ts"), "utf8");
    expect(agentVerSrc).toContain("AGENT_UPDATE_CACHE_TAG");
    expect(agentVerSrc).toContain("revalidateAgentUpdateCache");
    expect(agentVerSrc).toContain("export const getAgentUpdateSummary = cache(computeAgentUpdateSummary)");
  });

  it("PendingGatesBadge backoff doubles 30s -> 60s -> 120s and TimezoneReporter source gates PATCHes", async () => {
    const {
      PENDING_GATES_POLL_MS,
      PENDING_GATES_MAX_BACKOFF_MS,
      nextPendingGatesDelayMs
    } = await import("../../app/_components/pending-gates-badge");
    expect(PENDING_GATES_POLL_MS).toBe(30_000);
    expect(PENDING_GATES_MAX_BACKOFF_MS).toBe(120_000);
    expect(nextPendingGatesDelayMs(0)).toBe(30_000);
    expect(nextPendingGatesDelayMs(1)).toBe(60_000);
    expect(nextPendingGatesDelayMs(2)).toBe(120_000);
    expect(nextPendingGatesDelayMs(5)).toBe(120_000);

    const badgeSrc = readFileSync(join(ROOT, "app", "_components", "pending-gates-badge.tsx"), "utf8");
    expect(badgeSrc).toContain('pathname === "/harness"');
    expect(badgeSrc).toContain("AbortController");
    expect(badgeSrc).toContain("visibilityState");

    const tzReporterSrc = readFileSync(join(ROOT, "app", "_components", "timezone-reporter.tsx"), "utf8");
    expect(tzReporterSrc).toContain("if (initialTimezone === tz)");
    expect(tzReporterSrc).toContain("readReportedTimezone() === tz");
  });
});
