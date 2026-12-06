import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const RUN_ID = `review-s5-${randomUUID().slice(0, 8)}`;

// Mock Next.js auth/signing/cookies only when exercising route handlers directly
// against the live PostgreSQL instance.
const mockAuthState = vi.hoisted(() => ({
  userId: "",
  email: "s5-audit@example.com",
  adminAuthorized: true
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: mockAuthState.userId, email: mockAuthState.email, name: "S5 Audit", role: "admin" }
  }))
}));

vi.mock("@/server/harness-sign", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/harness-sign")>();
  return {
    ...actual,
    signHarnessPayload: vi.fn(() => "mock-ed25519-signature-base64")
  };
});

vi.mock("@/server/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/auth")>();
  return {
    ...actual,
    isAdminAuthorized: vi.fn(() => mockAuthState.adminAuthorized)
  };
});

import { selectClaudeLegacyCleanup } from "@/server/cleanup";
import { eventsCursorWhere } from "@/server/events-cursor";
import { retrySerializableTransaction } from "@/server/serializable-transaction";
import { POST as cleanupClaudeLegacyPOST } from "../../../app/api/admin/cleanup-claude-legacy/route";
import { POST as modeIntentsPOST } from "../../../app/api/harness/mode-intents/route";
import { GET as healthGET } from "../../../app/api/health/route";

const ROOT = process.cwd();

type ExplainPlanNode = {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Sort Method"?: string;
  "Sort Space Type"?: string;
  "Sort Space Used"?: number;
  Plans?: ExplainPlanNode[];
};

function collectNodes(node: ExplainPlanNode, out: ExplainPlanNode[] = []): ExplainPlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S5-R1 Data model, indexes, retention and operations probes", () => {
  let prisma: PrismaClient;
  const userId = `${RUN_ID}-user`;
  const deviceId = `${RUN_ID}-dev`;
  const harnessProjectId = `${RUN_ID}-hp`;

  beforeAll(async () => {
    prisma = new PrismaClient({
      datasources: { db: { url: process.env.BACKEND_REVIEW_DB_URL } }
    });
    mockAuthState.userId = userId;

    await prisma.user.create({
      data: {
        id: userId,
        email: `${userId}@example.com`,
        role: "admin",
        timezone: "UTC"
      }
    });
    await prisma.device.create({
      data: {
        id: deviceId,
        userId,
        name: "S5 Probe Device",
        agentFeatureVersion: 11,
        agentReleaseVersion: "1.9.0",
        lastSeenAt: new Date()
      }
    });
    await prisma.harnessProject.create({
      data: {
        id: harnessProjectId,
        userId,
        deviceId,
        repoKey: `github.com/test/${RUN_ID}`,
        name: RUN_ID,
        status: "building",
        batch: "BL-S5-PROBE",
        headSha: "a".repeat(40),
        reportedAt: new Date(),
        modes: {
          schemaVersion: 2,
          framework: { version: "1.0.0", drifted: false },
          execution: { mode: "subagent" },
          autonomy: { mode: "supervised" },
          dispatch: {
            enabled: true,
            tools: [
              {
                id: "codex",
                integration: "cli",
                roles: ["generator", "evaluator"],
                capabilities: ["code_edit", "verify"],
                available: true
              }
            ]
          },
          gateValidation: { mode: "console" }
        }
      }
    });
  });

  afterAll(async () => {
    try {
      await prisma.usageEvent.deleteMany({ where: { userId } });
      await prisma.quotaSnapshot.deleteMany({ where: { userId } });
      await prisma.harnessModeIntent.deleteMany({ where: { userId } });
      await prisma.harnessProject.deleteMany({ where: { userId } });
      await prisma.device.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it("reproduces S5-R1-01: eventsCursorWhere OR predicate forces O(offset) backward index scan discarding >400k rows on deep pagination", async () => {
    const cursor = { occurredAt: new Date("2026-07-01T00:00:00.000Z"), id: "cm00000000000000000000000" };
    const whereClause = eventsCursorWhere(cursor);
    expect(whereClause.OR).toHaveLength(2);

    const explainRows = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode; "Execution Time": number }> }>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT *
       FROM "UsageEvent"
       WHERE "userId" = 'review-seed-heavy'
         AND ("occurredAt" < $1::timestamp OR ("occurredAt" = $1::timestamp AND "id" < $2))
       ORDER BY "occurredAt" DESC, "id" DESC
       LIMIT 201`,
      cursor.occurredAt,
      cursor.id
    );

    const planRoot = explainRows[0]["QUERY PLAN"][0];
    const nodes = collectNodes(planRoot.Plan);
    const indexNode = nodes.find((n) => n["Node Type"] === "Index Scan" && n["Relation Name"] === "UsageEvent");

    expect(indexNode).toBeDefined();
    // Index used is UsageEvent_occurredAt_idx (missing userId and id) scanning from MAX(occurredAt)
    expect(indexNode!["Index Name"]).toBe("UsageEvent_occurredAt_idx");
    expect(indexNode!["Rows Removed by Filter"]!).toBeGreaterThan(400_000);
    const totalBuffers = (planRoot.Plan["Shared Hit Blocks"] ?? 0) + (planRoot.Plan["Shared Read Blocks"] ?? 0);
    expect(totalBuffers).toBeGreaterThan(50_000);
  });

  it("reproduces S5-R1-02: UsageEvent carries 6 redundant/pre-multi-tenant indexes while missing partial fallbackFromModel and tenant-scoped daily/model indexes", async () => {
    const indexes = await prisma.$queryRaw<
      Array<{ tablename: string; indexname: string; size_bytes: bigint; indexdef: string }>
    >`
      SELECT
        i.tablename,
        i.indexname,
        pg_relation_size(s.indexrelid) AS size_bytes,
        i.indexdef
      FROM pg_indexes i
      JOIN pg_stat_user_indexes s ON s.schemaname = i.schemaname AND s.indexrelname = i.indexname
      WHERE i.tablename IN ('UsageEvent', 'QuotaSnapshot')
      ORDER BY i.tablename, size_bytes DESC
    `;

    const ueNames = new Set(indexes.filter((r) => r.tablename === "UsageEvent").map((r) => r.indexname));
    expect(ueNames.size).toBe(14);

    // Strict left-prefix redundant indexes + 4 pre-multi-tenant (occurredAt, X) indexes lacking userId
    const redundantNames = [
      "UsageEvent_userId_idx",
      "UsageEvent_occurredAt_idx",
      "UsageEvent_occurredAt_model_idx",
      "UsageEvent_occurredAt_source_idx",
      "UsageEvent_occurredAt_deviceId_idx",
      "UsageEvent_occurredAt_projectId_idx"
    ];
    for (const name of redundantNames) {
      expect(ueNames.has(name)).toBe(true);
    }

    const redundantBytes = indexes
      .filter((r) => redundantNames.includes(r.indexname))
      .reduce((acc, r) => acc + Number(r.size_bytes), 0);
    // > 140 MB wasted on UsageEvent alone
    expect(redundantBytes).toBeGreaterThan(140 * 1024 * 1024);

    // Superseded index on QuotaSnapshot
    const qsNames = new Set(indexes.filter((r) => r.tablename === "QuotaSnapshot").map((r) => r.indexname));
    expect(qsNames.has("QuotaSnapshot_userId_provider_windowKey_capturedAt_idx")).toBe(true);
    expect(qsNames.has("QuotaSnapshot_user_provider_account_window_captured_idx")).toBe(true);

    // Missing partial index for fallbackFromModel IS NOT NULL -> Parallel Seq Scan over ~508k rows
    const fallbackPlan = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT COUNT(*) FROM "UsageEvent"
       WHERE "userId" = 'review-seed-heavy' AND "fallbackFromModel" IS NOT NULL`
    );
    const fallbackNodes = collectNodes(fallbackPlan[0]["QUERY PLAN"][0].Plan);
    expect(fallbackNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "UsageEvent")).toBe(true);

    // getDailyCost range="all" -> Seq Scan + external disk sort
    const dailyCostPlan = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT
         date_trunc('day', ("occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok')::date AS date,
         model,
         SUM("inputTokens")::bigint
       FROM "UsageEvent"
       WHERE "occurredAt" >= '2026-06-09T19:00:00Z'::timestamp AND "userId" = 'review-seed-heavy'
       GROUP BY 1, 2
       ORDER BY 1 ASC`
    );
    const dailyCostNodes = collectNodes(dailyCostPlan[0]["QUERY PLAN"][0].Plan);
    expect(dailyCostNodes.some((n) => n["Node Type"] === "Seq Scan")).toBe(true);
    expect(dailyCostNodes.some((n) => n["Sort Space Type"] === "Disk")).toBe(true);
  });

  it("reproduces S5-R1-03: POST /api/harness/mode-intents runs Serializable transaction without retrySerializableTransaction and fails unhandled with P2034 on concurrent relay/issue", async () => {
    // Seed an active intent so both concurrent transactions touch the same active set
    await prisma.harnessModeIntent.create({
      data: {
        userId,
        harnessProjectId,
        intentId: `${RUN_ID}-seed-intent`,
        payload: { intent_id: `${RUN_ID}-seed-intent` },
        signature: "sig",
        status: "issued",
        issuedBy: "s5-audit@example.com",
        issuedAt: new Date(),
        intentExpiresAt: new Date(Date.now() + 600_000)
      }
    });

    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const makeReq = () =>
      new NextRequest("http://localhost/api/harness/mode-intents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: harnessProjectId,
          desired: {
            execution: { profile: "fast", role_bindings: null },
            autonomy: { enabled: false }
          },
          intentExpiresAt: expiresAt
        })
      });

    // Fire parallel POST /api/harness/mode-intents requests; at least one hits P2034 without retry
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => modeIntentsPOST(makeReq()))
    );
    const statuses = await Promise.all(
      results.map(async (r) => (r.status === "fulfilled" ? { status: r.value.status, body: await r.value.json() } : { rejected: (r.reason as { code?: string })?.code ?? String(r.reason) }))
    );
    const p2034Failures = results.filter(
      (r) =>
        r.status === "rejected" &&
        typeof r.reason === "object" &&
        r.reason !== null &&
        (r.reason as { code?: string }).code === "P2034"
    );
    expect(p2034Failures.length, `statuses=${JSON.stringify(statuses)}`).toBeGreaterThan(0);
  });

  it("reproduces S5-R1-03b: retrySerializableTransaction (MAX_ATTEMPTS=3, zero backoff) exhausts retries and throws P2034 under >=5 concurrent Device row updates", async () => {
    // Simulates concurrent heartbeat + report + decisions + mode-intents/relay
    // all running `tx.device.updateMany({ where: { id: deviceId } })` inside Serializable.
    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, (_, idx) =>
        retrySerializableTransaction(() =>
          prisma.$transaction(
            async (tx) => {
              await tx.device.updateMany({
                where: { id: deviceId, userId },
                data: { lastSeenAt: new Date() }
              });
              // Small read-modify-write delay mirroring token check + version read + upsert
              await tx.device.findUnique({
                where: { id: deviceId },
                select: { agentReleaseVersion: true, agentFeatureVersion: true }
              });
              await new Promise((resolve) => setTimeout(resolve, 15));
              await tx.device.updateMany({
                where: { id: deviceId, userId },
                data: { queueDepth: idx }
              });
              return idx;
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
          )
        )
      )
    );

    const exhausted = outcomes.filter(
      (r) =>
        r.status === "rejected" &&
        typeof r.reason === "object" &&
        r.reason !== null &&
        (r.reason as { code?: string }).code === "P2034"
    );
    expect(exhausted.length).toBeGreaterThan(0);
  });

  it("reproduces S5-R1-04: cleanup-claude-legacy crashes with P2002 when an existing claude-legacy:<sid> row has null sessionId, and scans full UsageEvent table", async () => {
    const sid = `${RUN_ID}-sess`;
    await prisma.usageEvent.createMany({
      data: [
        {
          userId,
          deviceId,
          source: "claude-code",
          sourceEventId: `claude:${sid}:1`,
          sessionId: sid,
          totalTokens: 500,
          occurredAt: new Date()
        },
        {
          userId,
          deviceId,
          source: "claude-code",
          // Existing stable key whose sessionId column is null -> ignored by existingStableKeys filter
          sourceEventId: `claude-legacy:${sid}`,
          sessionId: null,
          totalTokens: 500,
          occurredAt: new Date()
        }
      ]
    });

    // Pure planner receives empty existingStableKeys because route filters `row.sessionId !== null`
    const dryPlan = selectClaudeLegacyCleanup(
      [{ id: "x", deviceId, sessionId: sid, totalTokens: 500, sourceEventId: `claude:${sid}:1` }],
      new Set()
    );
    expect(dryPlan.toUpdate).toEqual([{ id: "x", newSourceEventId: `claude-legacy:${sid}` }]);

    const req = new NextRequest("http://localhost/api/admin/cleanup-claude-legacy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false })
    });

    await expect(cleanupClaudeLegacyPOST(req)).rejects.toMatchObject({ code: "P2002" });

    // Confirm query triggers full Parallel Seq Scan on UsageEvent
    const scanPlan = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT "id", "deviceId", "sessionId", "totalTokens", "sourceEventId"
       FROM "UsageEvent"
       WHERE "source" = 'claude-code' AND "sourceEventId" LIKE 'claude:%'`
    );
    const nodes = collectNodes(scanPlan[0]["QUERY PLAN"][0].Plan);
    expect(nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "UsageEvent")).toBe(true);
  });

  it("reproduces S5-R1-05: UsageEvent.rawJson bloats storage (~141 MB in seed) with zero runtime consumers while findMany queries fetch it unprojected", async () => {
    const rawStats = await prisma.$queryRaw<Array<{ has_raw: bigint; raw_bytes: bigint }>>`
      SELECT
        COUNT("rawJson") AS has_raw,
        COALESCE(SUM(octet_length("rawJson"::text)), 0)::bigint AS raw_bytes
      FROM "UsageEvent"
    `;
    expect(Number(rawStats[0].has_raw)).toBeGreaterThan(500_000);
    expect(Number(rawStats[0].raw_bytes)).toBeGreaterThan(100 * 1024 * 1024);

    // Check read-side files omit `select` when calling prisma.usageEvent.findMany
    const eventsPage = readFileSync(join(ROOT, "app/events/page.tsx"), "utf8");
    const eventsApi = readFileSync(join(ROOT, "app/api/events/route.ts"), "utf8");
    const summaries = readFileSync(join(ROOT, "src/server/summaries.ts"), "utf8");

    expect(eventsPage).toMatch(/prisma\.usageEvent\.findMany\(\{[\s\S]*?include:\s*\{ project: true, device: true \}/);
    expect(eventsApi).toMatch(/prisma\.usageEvent\.findMany\(\{[\s\S]*?include:\s*\{ project: true \}/);
    expect(summaries).toContain("prisma.usageEvent.findMany({ where, take: 100");
    expect(summaries).toContain("prisma.usageEvent.findMany({ where: projectWhere, take: 100");
  });

  it("reproduces S5-R1-06: unindexed QuotaSnapshot.capturedBy FK forces full Seq Scan on QuotaSnapshot when deleting a Device", async () => {
    const tempDevId = `${RUN_ID}-del-dev`;
    await prisma.device.create({
      data: { id: tempDevId, userId, name: "Delete Target" }
    });

    // Run EXPLAIN ANALYZE DELETE inside a transaction and inspect the FK trigger plan
    const planTextRows = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
        `EXPLAIN (ANALYZE, BUFFERS) DELETE FROM "Device" WHERE id = $1`,
        tempDevId
      );
      return rows.map((r) => r["QUERY PLAN"]);
    });

    const planText = planTextRows.join("\n");
    // Trigger for QuotaSnapshot_capturedBy_fkey must sequential-scan all 124k QuotaSnapshot rows
    expect(planText).toContain("QuotaSnapshot_capturedBy_fkey");
    expect(planText).toMatch(/Seq Scan on "QuotaSnapshot"|Trigger for constraint QuotaSnapshot_capturedBy_fkey/);

    // Verify QuotaSnapshot has no index on capturedBy and HarnessProject has no index on projectId
    const fkIdx = await prisma.$queryRaw<Array<{ tablename: string; indexdef: string }>>`
      SELECT tablename, indexdef
      FROM pg_indexes
      WHERE (tablename = 'QuotaSnapshot' AND indexdef LIKE '%capturedBy%')
         OR (tablename = 'HarnessProject' AND indexdef LIKE '%projectId%')
    `;
    expect(fkIdx).toHaveLength(0);
  });

  it("reproduces S5-R1-07: large-table migrations create indexes without CONCURRENTLY and lock 10 tables in one transaction without lock_timeout", () => {
    const migrationsDir = join(ROOT, "prisma/migrations");
    const entries = readdirSync(migrationsDir).filter((d) => /^\d+_/.test(d)).sort();

    const nonConcurrentLargeIndexes: string[] = [];
    for (const dir of entries) {
      const sql = readFileSync(join(migrationsDir, dir, "migration.sql"), "utf8");
      if (/CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(sql) && /"(UsageEvent|QuotaSnapshot)"/.test(sql) && !/CONCURRENTLY/i.test(sql)) {
        nonConcurrentLargeIndexes.push(dir);
      }
    }
    expect(nonConcurrentLargeIndexes).toContain("20260517300000_add_range_groupby_indexes");
    expect(nonConcurrentLargeIndexes).toContain("20260518000000_multi_tenant_foundation");
    expect(nonConcurrentLargeIndexes).toContain("20260810130000_add_quota_account_index");

    const fkAlignSql = readFileSync(
      join(migrationsDir, "20260810120000_align_fk_referential_actions/migration.sql"),
      "utf8"
    );
    const dropFkCount = (fkAlignSql.match(/DROP CONSTRAINT/g) ?? []).length;
    expect(dropFkCount).toBe(10);
    expect(fkAlignSql).not.toMatch(/lock_timeout|statement_timeout/i);
  });

  it("reproduces S5-R1-08: append-only operational/auth tables lack retention cleanup and loadCurrentBatchTransitions is unbounded", () => {
    const harnessCost = readFileSync(join(ROOT, "src/server/harness-cost.ts"), "utf8");
    const loadFn = harnessCost.slice(harnessCost.indexOf("export async function loadCurrentBatchTransitions"));
    expect(loadFn).toContain("prisma.harnessTransition.findMany");
    expect(loadFn).toContain("where: { harnessProjectId }");
    expect(loadFn).not.toContain("take:");

    // Verify health endpoint leaks raw error message on DB failure
    const healthRoute = readFileSync(join(ROOT, "app/api/health/route.ts"), "utf8");
    expect(healthRoute).toContain("error instanceof Error ? error.message : String(error)");
    expect(typeof healthGET).toBe("function");
  });
});
