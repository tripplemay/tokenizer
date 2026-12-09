/**
 * Independent Evaluator verification & adversarial probes for
 * BL-DEVICE-DECOUPLE (Batch 6, F001-F004).
 *
 * 100% shallow-clone-safe: never invokes `git diff <sha>..HEAD`.
 * Covers:
 *   1. Schema, relation, index, and migration SQL invariants (F001 + historical preservation)
 *   2. Heartbeat write-site cutover, lock ordering, and zero-write guards (F002)
 *   3. Frozen output shape across getDeviceSummary / getHomepageOverviewBundle / getDeviceDetail (F003)
 *   4. SSR rendering parity for /devices, /devices/[id], and /harness with real HarnessHealthBadge (F003/F004)
 */
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = resolve(__dirname, "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

function makeTranslatorFromMessages(locale: "en" | "zh-CN", namespace?: string) {
  const bundle = JSON.parse(readRepoFile(`messages/${locale}.json`)) as Record<string, unknown>;

  function resolvePath(root: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((node, part) => {
      if (node && typeof node === "object" && part in (node as Record<string, unknown>)) {
        return (node as Record<string, unknown>)[part];
      }
      return undefined;
    }, root);
  }

  const base = namespace ? resolvePath(bundle, namespace) : bundle;
  if (base === undefined) {
    throw new Error(`Missing i18n namespace (${locale}): ${namespace}`);
  }
  const t = (key: string, values?: Record<string, unknown>): string => {
    const raw = resolvePath(base, key);
    if (typeof raw !== "string") {
      throw new Error(`Missing i18n key (${locale}): ${namespace ? `${namespace}.` : ""}${key}`);
    }
    return raw.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name] ?? ""));
  };
  t.has = (key: string): boolean => typeof resolvePath(base, key) === "string";
  return t;
}

async function resolveAsyncTree(node: React.ReactNode): Promise<React.ReactNode> {
  if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return node;
  }
  if (Array.isArray(node)) {
    return Promise.all(node.map((child) => resolveAsyncTree(child)));
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    if (el.type === React.Suspense) {
      return resolveAsyncTree(el.props.children as React.ReactNode);
    }
    if (typeof el.type === "function") {
      const fn = el.type as (props: Record<string, unknown>) => React.ReactNode | Promise<React.ReactNode>;
      const isClass = Boolean((fn as { prototype?: { isReactComponent?: boolean } }).prototype?.isReactComponent);
      if (!isClass) {
        const rendered = await fn(el.props);
        return resolveAsyncTree(rendered);
      }
    }
    if (el.props && "children" in el.props) {
      const resolvedChildren = await resolveAsyncTree(el.props.children as React.ReactNode);
      const childArgs = Array.isArray(resolvedChildren) ? resolvedChildren : [resolvedChildren];
      return React.cloneElement(el, undefined, ...childArgs);
    }
  }
  return node;
}

const mockedIds = new Set<string>();
function mockModule(id: string, factory: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  mockedIds.add(id);
  vi.doMock(id, factory);
}

afterEach(() => {
  for (const id of mockedIds) {
    vi.doUnmock(id);
  }
  mockedIds.clear();
  vi.restoreAllMocks();
  vi.resetModules();
});

// ---------------------------------------------------------------------------
// 1. Schema, Migration SQL & Scope Boundaries (F001)
// ---------------------------------------------------------------------------
describe("BL-DEVICE-DECOUPLE schema & migration invariants (F001)", () => {
  it("removes the 3 legacy columns from Device and models HarnessDeviceSync with 1:1 PK & Cascade FKs", () => {
    const schema = readRepoFile("prisma/schema.prisma");

    for (const legacyCol of ["lastHarnessSyncAt", "harnessSyncStatus", "harnessDiagnostics"]) {
      expect(schema).not.toContain(legacyCol);
    }

    const userBlock = schema.match(/model User \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(userBlock).toContain("harnessDeviceSyncs  HarnessDeviceSync[]");

    const deviceBlock = schema.match(/model Device \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(deviceBlock).toContain("harnessSync         HarnessDeviceSync?");

    const syncBlock = schema.match(/model HarnessDeviceSync \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(syncBlock).toContain("deviceId    String   @id");
    expect(syncBlock).toContain("userId      String");
    expect(syncBlock).toContain("attemptedAt DateTime");
    expect(syncBlock).toContain("status      String");
    expect(syncBlock).toContain("diagnostics Json?");
    expect(syncBlock).toContain("user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)");
    expect(syncBlock).toContain("device Device @relation(fields: [deviceId], references: [id], onDelete: Cascade)");
    expect(syncBlock).toContain("@@index([userId])");
  });

  it("validates 20261209000000_add_harness_device_sync single-transaction migration & historical migration integrity", () => {
    const decoupleSql = readRepoFile("prisma/migrations/20261209000000_add_harness_device_sync/migration.sql");

    expect(decoupleSql.match(/CREATE TABLE "HarnessDeviceSync"/g)).toHaveLength(1);
    expect(decoupleSql).toContain('CONSTRAINT "HarnessDeviceSync_pkey" PRIMARY KEY ("deviceId")');
    expect(decoupleSql).toContain('CREATE INDEX "HarnessDeviceSync_userId_idx" ON "HarnessDeviceSync"("userId");');
    expect(decoupleSql).toContain(
      'ADD CONSTRAINT "HarnessDeviceSync_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;'
    );
    expect(decoupleSql).toContain(
      'ADD CONSTRAINT "HarnessDeviceSync_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;'
    );

    const insertIdx = decoupleSql.indexOf('INSERT INTO "HarnessDeviceSync"');
    const dropIdx = decoupleSql.indexOf('ALTER TABLE "Device" DROP COLUMN');
    expect(insertIdx).toBeGreaterThan(0);
    expect(dropIdx).toBeGreaterThan(insertIdx);

    expect(decoupleSql).toContain(
      'INSERT INTO "HarnessDeviceSync" ("deviceId", "userId", "attemptedAt", "status", "diagnostics", "createdAt", "updatedAt")\n' +
        'SELECT "id", "userId", "lastHarnessSyncAt", "harnessSyncStatus", "harnessDiagnostics", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP\n' +
        'FROM "Device"\n' +
        'WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL;'
    );
    expect(decoupleSql.match(/ALTER TABLE "Device" DROP COLUMN/g)).toHaveLength(3);
    expect(decoupleSql).toContain('ALTER TABLE "Device" DROP COLUMN "lastHarnessSyncAt";');
    expect(decoupleSql).toContain('ALTER TABLE "Device" DROP COLUMN "harnessSyncStatus";');
    expect(decoupleSql).toContain('ALTER TABLE "Device" DROP COLUMN "harnessDiagnostics";');

    const historicalSql = readRepoFile("prisma/migrations/20260730000000_add_harness_sync_diagnostics/migration.sql");
    expect(historicalSql.match(/ALTER TABLE "Device" ADD COLUMN/g)).toHaveLength(3);
    expect(historicalSql).not.toMatch(/\b(?:DROP|INSERT|UPDATE|DELETE)\b/i);
  });

  it("ensures page read sites read device.harnessSync and do not reference legacy Device columns", () => {
    const deviceDetailSrc = readRepoFile("app/devices/[id]/page.tsx");
    const harnessSrc = readRepoFile("app/harness/page.tsx");
    const heartbeatSrc = readRepoFile("app/api/devices/heartbeat/route.ts");

    for (const src of [deviceDetailSrc, harnessSrc, heartbeatSrc]) {
      expect(src).not.toMatch(/\b(?:lastHarnessSyncAt|harnessSyncStatus|harnessDiagnostics)\b/);
    }
    expect(deviceDetailSrc).toContain("device.harnessSync?.attemptedAt");
    expect(deviceDetailSrc).toContain("device.harnessSync?.status");
    expect(deviceDetailSrc).toContain("device.harnessSync?.diagnostics");
    expect(harnessSrc).toContain("harnessSync:");
    expect(harnessSrc).toContain("p.device.harnessSync?.status");
    expect(harnessSrc).toContain("p.device.harnessSync?.attemptedAt");
  });
});

// ---------------------------------------------------------------------------
// 2. Heartbeat Route Write Cutover & Lock Ordering (F002)
// ---------------------------------------------------------------------------
describe("BL-DEVICE-DECOUPLE heartbeat write cutover (F002)", () => {
  async function loadHeartbeatRoute(overrides?: {
    currentDevice?: { name: string; agentReleaseVersion: string | null; agentFeatureVersion: number | null } | null;
    tokenUpdateCount?: number;
  }) {
    vi.resetModules();
    const tx = {
      device: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue(
          overrides && "currentDevice" in overrides
            ? overrides.currentDevice
            : { name: "Workstation", agentReleaseVersion: null, agentFeatureVersion: null }
        ),
        update: vi.fn().mockResolvedValue({ id: "dev-1" }),
      },
      deviceToken: {
        updateMany: vi.fn().mockResolvedValue({ count: overrides?.tokenUpdateCount ?? 1 }),
      },
      harnessDeviceSync: {
        upsert: vi.fn().mockResolvedValue({ deviceId: "dev-1" }),
      },
    };
    const transaction = vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx));
    const invalidateUserDevicesCache = vi.fn();

    mockModule("@/server/auth", () => ({
      authenticateDeviceToken: vi.fn().mockResolvedValue({
        id: "tok-1",
        userId: "user-1",
        deviceId: "dev-1",
        prefix: "dtok_eval",
      }),
      unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 }),
      forbidden: (msg: string) => Response.json({ error: msg }, { status: 403 }),
    }));
    mockModule("@/server/db", () => ({ prisma: { $transaction: transaction } }));
    mockModule("@/server/timezone", () => ({ updateUserTimezoneIfValid: vi.fn().mockResolvedValue(undefined) }));
    mockModule("@/server/agent-version", () => ({ revalidateAgentUpdateCache: vi.fn() }));
    mockModule("@/server/fresh-cache", () => ({
      invalidateUserDeviceNamesCache: vi.fn(),
      invalidateUserDevicesCache,
    }));

    const { POST } = await import("../../app/api/devices/heartbeat/route");
    return { POST, tx, transaction, invalidateUserDevicesCache };
  }

  function makeReq(diagnostics?: unknown) {
    return new Request("http://localhost/api/devices/heartbeat", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({
        device: {
          id: "dev-1",
          name: "Workstation",
          ...(diagnostics === undefined ? {} : { diagnostics }),
        },
      }),
    }) as never;
  }

  it("upserts HarnessDeviceSync with exact payload and preserves strict lock ordering", async () => {
    const { POST, tx, invalidateUserDevicesCache } = await loadHeartbeatRoute();
    const attemptedAtStr = "2026-12-09T00:25:00.000Z";
    const res = await POST(
      makeReq({
        agentReleaseVersion: "1.6.0",
        agentFeatureVersion: 9,
        harness: {
          attemptedAt: attemptedAtStr,
          status: "degraded",
          reported: 4,
          failed: 1,
          relayed: 2,
          modeIntents: 1,
          issues: [{ operation: "relay", project: "tokenizer", code: "http_502", retryable: true }],
        },
      })
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, accepted: true, deviceId: "dev-1" });

    const deviceUpdateArg = tx.device.update.mock.calls[0][0].data;
    expect(deviceUpdateArg).not.toHaveProperty("lastHarnessSyncAt");
    expect(deviceUpdateArg).not.toHaveProperty("harnessSyncStatus");
    expect(deviceUpdateArg).not.toHaveProperty("harnessDiagnostics");

    const expectedAttemptedAt = new Date(attemptedAtStr);
    const expectedDiagnostics = {
      reported: 4,
      failed: 1,
      relayed: 2,
      modeIntents: 1,
      issues: [{ operation: "relay", project: "tokenizer", code: "http_502", retryable: true }],
    };
    expect(tx.harnessDeviceSync.upsert).toHaveBeenCalledOnce();
    expect(tx.harnessDeviceSync.upsert).toHaveBeenCalledWith({
      where: { deviceId: "dev-1" },
      create: {
        deviceId: "dev-1",
        userId: "user-1",
        attemptedAt: expectedAttemptedAt,
        status: "degraded",
        diagnostics: expectedDiagnostics,
      },
      update: {
        userId: "user-1",
        attemptedAt: expectedAttemptedAt,
        status: "degraded",
        diagnostics: expectedDiagnostics,
      },
    });

    expect(tx.device.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.deviceToken.updateMany.mock.invocationCallOrder[0]
    );
    expect(tx.deviceToken.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.device.findUnique.mock.invocationCallOrder[0]
    );
    expect(tx.device.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      tx.device.update.mock.invocationCallOrder[0]
    );
    expect(tx.device.update.mock.invocationCallOrder[0]).toBeLessThan(
      tx.harnessDeviceSync.upsert.mock.invocationCallOrder[0]
    );
    expect(invalidateUserDevicesCache).toHaveBeenCalledWith("user-1");
  });

  it("performs zero harnessDeviceSync.upsert calls for legacy, stale, accepted-no-harness, revoked, and 400 requests", async () => {
    const validHarness = {
      attemptedAt: "2026-12-09T00:25:00.000Z",
      status: "idle",
      reported: 0,
      failed: 0,
      relayed: 0,
      modeIntents: 0,
      issues: [],
    };

    // 1. Legacy heartbeat (no release/feature version)
    {
      const { POST, tx } = await loadHeartbeatRoute();
      const res = await POST(makeReq({ agentVersion: "legacy-sha", harness: validHarness }));
      expect(res.status).toBe(200);
      expect((await res.json()).accepted).toBe(false);
      expect(tx.harnessDeviceSync.upsert).not.toHaveBeenCalled();
    }

    // 2. Stale reporter (older feature version)
    {
      const { POST, tx } = await loadHeartbeatRoute({
        currentDevice: { name: "Workstation", agentReleaseVersion: "1.6.0", agentFeatureVersion: 9 },
      });
      const res = await POST(
        makeReq({ agentReleaseVersion: "1.6.0", agentFeatureVersion: 8, harness: validHarness })
      );
      expect(res.status).toBe(200);
      expect((await res.json()).accepted).toBe(false);
      expect(tx.harnessDeviceSync.upsert).not.toHaveBeenCalled();
    }

    // 3. Accepted reporter without harness field (preserves existing HarnessDeviceSync row)
    {
      const { POST, tx } = await loadHeartbeatRoute();
      const res = await POST(makeReq({ agentReleaseVersion: "1.6.0", agentFeatureVersion: 9 }));
      expect(res.status).toBe(200);
      expect((await res.json()).accepted).toBe(true);
      expect(tx.harnessDeviceSync.upsert).not.toHaveBeenCalled();
    }

    // 4. Revoked token inside SERIALIZABLE tx
    {
      const { POST, tx } = await loadHeartbeatRoute({ tokenUpdateCount: 0 });
      const res = await POST(
        makeReq({ agentReleaseVersion: "1.6.0", agentFeatureVersion: 9, harness: validHarness })
      );
      expect(res.status).toBe(401);
      expect(tx.device.update).not.toHaveBeenCalled();
      expect(tx.harnessDeviceSync.upsert).not.toHaveBeenCalled();
    }

    // 5. Invalid harness payload (400 before tx)
    {
      const { POST, tx, transaction } = await loadHeartbeatRoute();
      const res = await POST(
        makeReq({
          agentReleaseVersion: "1.6.0",
          agentFeatureVersion: 9,
          harness: { ...validHarness, status: "broken" },
        })
      );
      expect(res.status).toBe(400);
      expect(transaction).not.toHaveBeenCalled();
      expect(tx.harnessDeviceSync.upsert).not.toHaveBeenCalled();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Frozen Summary & Detail Read Contracts (F003)
// ---------------------------------------------------------------------------
describe("BL-DEVICE-DECOUPLE frozen read contracts (F003)", () => {
  it("freezes exact output shape in getDeviceSummary, getHomepageOverviewBundle, and includes harnessSync in getDeviceDetail", async () => {
    vi.resetModules();

    const attemptedFull = new Date("2026-12-09T00:10:00.123Z");
    const attemptedNoDiag = new Date("2026-12-09T00:11:00.456Z");
    const fullDiag = { reported: 2, failed: 1, relayed: 1, modeIntents: 0, issues: [] };

    const deviceFindMany = vi.fn().mockResolvedValue([
      {
        id: "dev-full",
        userId: "u-1",
        name: "Full",
        hostname: "full.local",
        platform: "darwin",
        lastSeenAt: attemptedFull,
        lastSyncAt: attemptedFull,
        agentVersion: "sha1",
        agentReleaseVersion: "1.6.0",
        agentFeatureVersion: 9,
        queueDepth: 0,
        lastError: null,
        lastErrorAt: null,
        lastSyncStatus: "success",
        harnessSync: {
          deviceId: "dev-full",
          userId: "u-1",
          attemptedAt: attemptedFull,
          status: "degraded",
          diagnostics: fullDiag,
        },
      },
      {
        id: "dev-no-diag",
        userId: "u-1",
        name: "NoDiag",
        hostname: null,
        platform: "linux",
        lastSeenAt: attemptedNoDiag,
        lastSyncAt: null,
        agentVersion: null,
        agentReleaseVersion: null,
        agentFeatureVersion: null,
        queueDepth: null,
        lastError: null,
        lastErrorAt: null,
        lastSyncStatus: null,
        harnessSync: {
          deviceId: "dev-no-diag",
          userId: "u-1",
          attemptedAt: attemptedNoDiag,
          status: "idle",
          diagnostics: null,
        },
      },
      {
        id: "dev-null",
        userId: "u-1",
        name: "NullSync",
        hostname: null,
        platform: "win32",
        lastSeenAt: null,
        lastSyncAt: null,
        agentVersion: null,
        agentReleaseVersion: null,
        agentFeatureVersion: null,
        queueDepth: null,
        lastError: null,
        lastErrorAt: null,
        lastSyncStatus: null,
        harnessSync: null,
      },
    ]);

    const deviceFindFirst = vi.fn().mockResolvedValue({
      id: "dev-full",
      userId: "u-1",
      name: "Full",
      harnessSync: {
        deviceId: "dev-full",
        userId: "u-1",
        attemptedAt: attemptedFull,
        status: "degraded",
        diagnostics: fullDiag,
      },
    });

    mockModule("@/server/db", () => ({
      prisma: {
        $queryRaw: vi.fn().mockResolvedValue([]),
        project: { findMany: vi.fn().mockResolvedValue([]) },
        device: { findMany: deviceFindMany, findFirst: deviceFindFirst },
        usageEvent: {
          groupBy: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
        },
      },
    }));
    mockModule("@/server/model-prices", () => ({
      getEffectivePrices: vi.fn().mockResolvedValue({}),
    }));
    mockModule("next/cache", () => ({
      unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
    }));

    const { getDeviceSummary, getHomepageOverviewBundle, getDeviceDetail } = await import(
      "../../src/server/summaries"
    );

    const summary = await getDeviceSummary("u-1", "all");
    expect(deviceFindMany).toHaveBeenCalledWith({
      where: { userId: "u-1" },
      include: { harnessSync: true },
    });

    const expectedKeys = [
      "deviceId",
      "name",
      "hostname",
      "platform",
      "lastSeenAt",
      "lastSyncAt",
      "lastEventAt",
      "agentVersion",
      "agentReleaseVersion",
      "agentFeatureVersion",
      "queueDepth",
      "lastError",
      "lastErrorAt",
      "lastSyncStatus",
      "lastHarnessSyncAt",
      "harnessSyncStatus",
      "harnessDiagnostics",
      "totalTokens",
      "inputTokens",
      "outputTokens",
      "cachedInputTokens",
      "cacheWriteTokens",
      "reasoningOutputTokens",
      "billableTokens",
      "cacheHitRate",
      "cost",
      "events",
    ].sort();

    expect(summary).toHaveLength(3);
    for (const row of summary) {
      expect(Object.keys(row).sort()).toEqual(expectedKeys);
    }

    const fullRow = summary.find((r) => r.deviceId === "dev-full");
    expect(fullRow).toMatchObject({
      lastHarnessSyncAt: "2026-12-09T00:10:00.123Z",
      harnessSyncStatus: "degraded",
      harnessDiagnostics: fullDiag,
    });

    const noDiagRow = summary.find((r) => r.deviceId === "dev-no-diag");
    expect(noDiagRow).toMatchObject({
      lastHarnessSyncAt: "2026-12-09T00:11:00.456Z",
      harnessSyncStatus: "idle",
      harnessDiagnostics: null,
    });

    const nullRow = summary.find((r) => r.deviceId === "dev-null");
    expect(nullRow).toMatchObject({
      lastHarnessSyncAt: null,
      harnessSyncStatus: null,
      harnessDiagnostics: null,
    });

    const bundle = await getHomepageOverviewBundle("u-1", "all");
    expect(bundle.devices).toEqual(summary);

    const detail = await getDeviceDetail("u-1", "dev-full", "all");
    expect(deviceFindFirst).toHaveBeenCalledWith({
      where: { id: "dev-full", userId: "u-1" },
      include: { harnessSync: true },
    });
    expect(detail.device?.harnessSync).toEqual({
      deviceId: "dev-full",
      userId: "u-1",
      attemptedAt: attemptedFull,
      status: "degraded",
      diagnostics: fullDiag,
    });
  });
});

// ---------------------------------------------------------------------------
// 4. SSR Rendering Probes for /devices, /devices/[id], and /harness (F003/F004)
// ---------------------------------------------------------------------------
describe("BL-DEVICE-DECOUPLE SSR rendering parity across /devices, /devices/[id], and /harness", () => {
  function setupCommonPageMocks() {
    (globalThis as Record<string, unknown>).React = React;
    mockModule("next/link", () => ({
      default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
        React.createElement("a", { href, ...rest }, children),
    }));
    mockModule("@/server/auth-session", () => ({
      requireSession: async () => ({ user: { id: "u-ssr", role: "user" } }),
    }));
    mockModule("@/server/timezone", () => ({
      getUserTimezone: async () => "UTC",
    }));
    mockModule("@/server/fresh-cache", () => ({
      getDashboardVersion: () => "boot:0:0:0:0:0",
      withFreshCache: async ({ compute }: { compute: () => Promise<unknown> }) => compute(),
      CACHE_TAGS: {
        usage: (u: string) => `usage:${u}`,
        usageAll: () => "usage:*",
        devices: (u: string) => `devices:${u}`,
        devicesAll: () => "devices:*",
        deviceNames: (u: string) => `device-names:${u}`,
        deviceNamesAll: () => "device-names:*",
        modelPrices: () => "model-prices",
      },
    }));
    mockModule("@/components/card", () => ({
      default: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
    }));
    mockModule("@/components/widget/Widget", () => ({
      default: ({ title, subtitle }: { title: string; subtitle: string }) =>
        React.createElement("div", null, title, subtitle),
    }));
    mockModule("../../app/_components/auto-refresh", () => ({ AutoRefresh: () => null }));
    mockModule("../../app/_components/page-banner", () => ({
      PageBanner: ({ title, subtitle, rightSlot }: { title: React.ReactNode; subtitle?: React.ReactNode; rightSlot?: React.ReactNode }) =>
        React.createElement("header", null, title, subtitle, rightSlot),
    }));
  }

  it("renders /devices via real getDeviceSummary + HarnessHealthBadge across degraded, idle, and not-reported rows", async () => {
    vi.resetModules();
    setupCommonPageMocks();
    const recent = new Date(Date.now() - 30_000);

    mockModule("next-intl/server", () => ({
      getTranslations: async (ns?: string) => makeTranslatorFromMessages("en", ns),
    }));
    mockModule("@/server/model-prices", () => ({
      getEffectivePrices: vi.fn().mockResolvedValue({}),
    }));
    mockModule("@/server/agent-version", () => ({
      deviceAgentUpdateStatus: () => ({ kind: "latest" }),
      INSTALL_COMMANDS: { mac: "curl -sL ...", linux: "curl -sL ...", windows: "irm ..." },
    }));
    mockModule("next/cache", () => ({
      unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
    }));
    mockModule("@/server/db", () => ({
      prisma: {
        $queryRaw: vi.fn().mockResolvedValue([]),
        project: { findMany: vi.fn().mockResolvedValue([]) },
        usageEvent: {
          groupBy: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
        },
        device: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: "dev-degraded",
              userId: "u-ssr",
              name: "Mac-Degraded",
              hostname: "mac.local",
              platform: "darwin",
              lastSeenAt: recent,
              lastSyncAt: recent,
              agentVersion: "abc1234",
              agentReleaseVersion: "1.6.0",
              agentFeatureVersion: 9,
              queueDepth: 0,
              lastError: null,
              lastErrorAt: null,
              lastSyncStatus: "success",
              harnessSync: {
                deviceId: "dev-degraded",
                userId: "u-ssr",
                attemptedAt: recent,
                status: "degraded",
                diagnostics: { reported: 2, failed: 1, relayed: 0, modeIntents: 0, issues: [] },
              },
            },
            {
              id: "dev-idle",
              userId: "u-ssr",
              name: "Linux-Idle",
              hostname: "linux.local",
              platform: "linux",
              lastSeenAt: recent,
              lastSyncAt: recent,
              agentVersion: "def5678",
              agentReleaseVersion: "1.6.0",
              agentFeatureVersion: 9,
              queueDepth: 0,
              lastError: null,
              lastErrorAt: null,
              lastSyncStatus: "success",
              harnessSync: {
                deviceId: "dev-idle",
                userId: "u-ssr",
                attemptedAt: recent,
                status: "idle",
                diagnostics: null,
              },
            },
            {
              id: "dev-none",
              userId: "u-ssr",
              name: "Win-Unreported",
              hostname: "win.local",
              platform: "win32",
              lastSeenAt: null,
              lastSyncAt: null,
              agentVersion: null,
              agentReleaseVersion: null,
              agentFeatureVersion: null,
              queueDepth: null,
              lastError: null,
              lastErrorAt: null,
              lastSyncStatus: null,
              harnessSync: null,
            },
          ]),
        },
      },
    }));
    mockModule("../../app/_components/client-relative-time", () => ({
      ClientRelativeTime: ({ initialText }: { initialText: string }) => React.createElement("span", null, initialText),
    }));
    mockModule("../../app/devices/daily-device-cost-chart", () => ({ DailyDeviceCostChart: () => null }));
    mockModule("../../app/_components/add-device-section", () => ({ AddDeviceSection: () => null }));
    mockModule("../../app/_components/copy-install-command", () => ({ CopyInstallCommand: () => null }));
    mockModule("../../app/_components/outdated-badge", () => ({ AgentReleaseBadge: () => null }));

    const { default: DevicesPage } = await import("../../app/devices/page");
    const tree = await DevicesPage({ searchParams: Promise.resolve({}) });
    const resolved = await resolveAsyncTree(tree);
    const html = renderToStaticMarkup(resolved);

    expect(html).toContain('data-harness-health="degraded"');
    expect(html).toContain("Harness partial");
    expect(html).toContain('data-harness-health="idle"');
    expect(html).toContain("Harness idle");
    expect(html).toContain('data-harness-health="not-reported"');
    expect(html).toContain("Harness not reported");
  });

  it("renders /devices/[id] from device.harnessSync with HarnessHealthBadge and diagnostics grid", async () => {
    vi.resetModules();
    setupCommonPageMocks();
    const recent = new Date(Date.now() - 20_000);

    mockModule("next-intl/server", () => ({
      getTranslations: async (ns?: string) => makeTranslatorFromMessages("en", ns),
    }));
    mockModule("@/server/model-prices", () => ({
      getEffectivePrices: vi.fn().mockResolvedValue({}),
    }));
    mockModule("next/cache", () => ({
      unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
    }));
    mockModule("@/server/db", () => ({
      prisma: {
        $queryRaw: vi.fn().mockResolvedValue([]),
        project: { findMany: vi.fn().mockResolvedValue([]) },
        usageEvent: {
          groupBy: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
        },
        device: {
          findFirst: vi.fn().mockResolvedValue({
            id: "dev-detail-1",
            userId: "u-ssr",
            name: "Detail Workstation",
            hostname: "detail.local",
            platform: "darwin",
            lastSeenAt: recent,
            lastSyncAt: recent,
            reportedAt: recent,
            agentVersion: "sha999",
            agentReleaseVersion: "1.6.0",
            agentFeatureVersion: 9,
            reporterTokenPrefix: "dtok_abc",
            queueDepth: 0,
            lastError: null,
            lastErrorAt: null,
            lastSyncStatus: "success",
            harnessSync: {
              deviceId: "dev-detail-1",
              userId: "u-ssr",
              attemptedAt: recent,
              status: "degraded",
              diagnostics: {
                reported: 5,
                failed: 2,
                relayed: 1,
                modeIntents: 3,
                issues: [{ operation: "report", project: "tokenizer", code: "http_500", retryable: true }],
              },
            },
          }),
        },
      },
    }));
    mockModule("../../app/daily-usage-chart", () => ({ DailyUsageChart: () => null }));
    mockModule("../../app/_components/project-icon", () => ({ ProjectIcon: () => null }));
    mockModule("../../app/_components/source-pill", () => ({ SourcePill: () => null }));
    mockModule("../../app/_components/model-link", () => ({ ModelLink: () => null }));

    const { default: DeviceDetailPage } = await import("../../app/devices/[id]/page");
    const html = renderToStaticMarkup(
      await DeviceDetailPage({
        params: Promise.resolve({ id: "dev-detail-1" }),
        searchParams: Promise.resolve({}),
      })
    );

    expect(html).toContain('data-harness-health="degraded"');
    expect(html).toContain("partial failure");
    expect(html).toContain("Reported projects");
    expect(html).toContain("1 issues");
    expect(html).toContain("http_500");
  });

  it("renders /harness from p.device.harnessSync across success, idle, and not-reported devices", async () => {
    vi.resetModules();
    setupCommonPageMocks();
    const recent = new Date(Date.now() - 25_000);

    mockModule("next-intl/server", () => ({
      getTranslations: async (ns?: string) => makeTranslatorFromMessages("en", ns),
    }));
    mockModule("@/server/harness-sign", () => ({
      signingKeyReady: () => true,
    }));
    mockModule("@/server/db", () => ({
      prisma: {
        harnessProject: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce([
              {
                id: "hp-1",
                name: "proj-success",
                repoKey: "github.com/org/p1",
                dashboardUrl: null,
                headSha: "abc1234",
                reportedAt: recent,
                batch: "BL-1",
                status: "verifying",
                fixRounds: 0,
                autonomyStatus: null,
                modes: null,
                completedCount: 3,
                totalCount: 4,
                lastHaltCondition: null,
                lastHaltDetail: null,
                device: {
                  id: "d1",
                  name: "Dev-Success",
                  harnessSync: { attemptedAt: recent, status: "success" },
                },
              },
              {
                id: "hp-2",
                name: "proj-idle",
                repoKey: "github.com/org/p2",
                dashboardUrl: null,
                headSha: "def5678",
                reportedAt: recent,
                batch: "BL-2",
                status: "done",
                fixRounds: 0,
                autonomyStatus: null,
                modes: null,
                completedCount: 2,
                totalCount: 2,
                lastHaltCondition: null,
                lastHaltDetail: null,
                device: {
                  id: "d2",
                  name: "Dev-Idle",
                  harnessSync: { attemptedAt: recent, status: "idle" },
                },
              },
              {
                id: "hp-3",
                name: "proj-none",
                repoKey: "github.com/org/p3",
                dashboardUrl: null,
                headSha: "ghi9012",
                reportedAt: recent,
                batch: "BL-3",
                status: "building",
                fixRounds: 0,
                autonomyStatus: null,
                modes: null,
                completedCount: 1,
                totalCount: 3,
                lastHaltCondition: null,
                lastHaltDetail: null,
                device: {
                  id: "d3",
                  name: "Dev-Unreported",
                  harnessSync: null,
                },
              },
            ])
            .mockResolvedValueOnce([]),
          count: vi.fn().mockResolvedValue(0),
        },
        harnessGate: {
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
        },
      },
    }));
    mockModule("../../app/_components/pending-gates-badge", () => ({ PendingGatesSync: () => null }));
    mockModule("../../app/harness/evidence-list", () => ({ EvidenceList: () => null }));
    mockModule("../../app/harness/gate-actions", () => ({ GateActions: () => null }));
    mockModule("../../app/harness/mode-badges", () => ({ default: () => null }));

    const { default: HarnessPage } = await import("../../app/harness/page");
    const html = renderToStaticMarkup(await HarnessPage());

    expect(html).toContain('data-harness-health="success"');
    expect(html).toContain("sync healthy");
    expect(html).toContain('data-harness-health="idle"');
    expect(html).toContain("sync idle");
    expect(html).toContain('data-harness-health="not-reported"');
    expect(html).toContain("sync not reported");
  });
});
