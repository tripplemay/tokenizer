/**
 * Evaluator S3-R1 probes against real PostgreSQL:
 * - S3-R1-01: POST /api/harness/report long Serializable tx + unconditional 50-run write amplification
 * - S3-R1-03: Dispatch UsageEvent materialization missing projectId backfill + INT4 totalTokens overflow
 * - S3-R1-06: NUL byte (\u0000) crashes POST /api/harness/report at Postgres UTF-8 boundary
 *
 * Gated on BACKEND_REVIEW_DB_URL so default `npm test` stays green.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { CURRENT_AGENT_RELEASE_VERSION } from "@/shared/agent-release-version";

vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));

import { POST as reportPOST } from "../../../app/api/harness/report/route";
import { getBatchCost } from "@/server/harness-cost";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-s3-r1-rep-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;

let deviceBearer = "";

function makeReportRequest(body: unknown): Request {
  return new Request("http://localhost/api/harness/report", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceBearer}`
    },
    body: JSON.stringify(body)
  });
}

function makeDispatchRun(index: number, overrides: Record<string, unknown> = {}) {
  const padded = String(index).padStart(3, "0");
  return {
    runId: `${PREFIX}-run-${padded}`,
    taskId: `${PREFIX}-task-${padded}`,
    batch: "BL-PROBE-01",
    feature: "F001",
    role: "generator",
    agentId: "local-cli--codex--generator",
    modelFamily: "codex",
    transport: "local-cli",
    lockedSha: "a".repeat(40),
    startedAt: "2026-12-06T10:00:00.000Z",
    finishedAt: "2026-12-06T10:05:00.000Z",
    durationMs: 300_000,
    outcome: "RETURNED",
    exitCode: 0,
    verdict: "COMPLETED",
    artifactPath: "docs/test-reports/probe.md",
    artifactSha256: "b".repeat(64),
    errorSummary: null,
    usageCapture: "materialize",
    usage: {
      model: "gpt-5.3-codex",
      input_tokens: 1000,
      cached_input_tokens: 200,
      cache_write_tokens: 0,
      output_tokens: 500,
      reasoning_tokens: 100,
      turns: 2,
      extracted_from: "run-log"
    },
    ...overrides
  };
}

function baseReportBody(repoKey: string, overrides: Record<string, unknown> = {}) {
  return {
    repoKey,
    name: "probe-repo",
    agent: {
      releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
      featureVersion: AGENT_FEATURE_VERSION
    },
    state: {
      status: "building",
      batch: "BL-PROBE-01",
      fixRounds: 0,
      completed: 1,
      total: 3,
      headSha: "a".repeat(40),
      features: [{ id: "F001", title: "Probe feature", status: "pending", executor: "generator" }]
    },
    gate: null,
    dispatchRuns: [],
    ...overrides
  };
}

describe.skipIf(!DB_URL)("S3-R1 report amplification, materialization, and input probes", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.user.create({
      data: { id: USER_ID, email: `${PREFIX}@example.test`, name: "S3 R1 Probe" }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "S3 R1 Probe Device",
        agentReleaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        agentFeatureVersion: AGENT_FEATURE_VERSION
      }
    });
    deviceBearer = generateToken("dtok");
    await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_ID,
        tokenHash: hashToken(deviceBearer),
        prefix: tokenPrefix(deviceBearer)
      }
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("reproduces S3-R1-01: steady-state report with 50 dispatchRuns executes >150 queries in Serializable tx and rewrites unchanged rows", async () => {
    const repoKey = `github.com/probe/${PREFIX}-amp`;
    const runs = Array.from({ length: 50 }, (_, i) => makeDispatchRun(i));
    const payload = baseReportBody(repoKey, { dispatchRuns: runs });

    // First report seeds the project, 50 dispatch runs, and 50 materialized UsageEvents.
    const first = await reportPOST(makeReportRequest(payload) as never);
    expect(first.status).toBe(200);
    const { harnessProjectId } = (await first.json()) as { harnessProjectId: string };

    const afterFirstRuns = await prisma.harnessDispatchRun.findMany({
      where: { harnessProjectId },
      select: { id: true, updatedAt: true }
    });
    expect(afterFirstRuns).toHaveLength(50);
    const firstMaxUpdatedAt = Math.max(...afterFirstRuns.map((r) => r.updatedAt.getTime()));

    // Instrument the Prisma tx client passed into the Serializable transaction callback
    // on the second (identical, zero-change) report.
    const txSpy = vi.spyOn(prisma, "$transaction");
    let queryCount = 0;

    txSpy.mockImplementationOnce(async (fn: unknown, options: unknown) => {
      return prisma.$transaction(async (realTx) => {
        const countingTx = new Proxy(realTx, {
          get(target, prop) {
            const val = Reflect.get(target, prop);
            if (val && typeof val === "object") {
              return new Proxy(val, {
                get(modelTarget, methodProp) {
                  const m = Reflect.get(modelTarget, methodProp);
                  if (typeof m === "function") {
                    return (...args: unknown[]) => {
                      queryCount += 1;
                      return (m as (...a: unknown[]) => unknown).apply(modelTarget, args);
                    };
                  }
                  return m;
                }
              });
            }
            return val;
          }
        });
        return (fn as (tx: typeof realTx) => Promise<unknown>)(countingTx);
      }, options as Parameters<typeof prisma.$transaction>[1]);
    });

    const t0 = performance.now();
    const second = await reportPOST(makeReportRequest(payload) as never);
    const elapsedMs = performance.now() - t0;
    txSpy.mockRestore();

    expect(second.status).toBe(200);
    const afterSecondRuns = await prisma.harnessDispatchRun.findMany({
      where: { harnessProjectId },
      select: { id: true, updatedAt: true }
    });
    const rewrittenRuns = afterSecondRuns.filter((r) => r.updatedAt.getTime() > firstMaxUpdatedAt).length;

    // eslint-disable-next-line no-console
    console.info("[S3-R1-01 probe]", { queryCount, elapsedMs: Math.round(elapsedMs * 10) / 10, rewrittenRuns });

    // Defect: an identical repeat report executes >150 sequential Prisma ops inside one Serializable tx
    // and unconditionally rewrites all 50 existing HarnessDispatchRun rows.
    expect(queryCount).toBeGreaterThanOrEqual(150);
    expect(rewrittenRuns).toBe(50);
  });

  it("reproduces S3-R1-03a: materialized dispatch UsageEvent misses projectId backfill after Project creation and drops from getBatchCost", async () => {
    const repoKey = `github.com/probe/${PREFIX}-backfill`;
    const run = makeDispatchRun(901, {
      runId: `${PREFIX}-run-backfill`,
      taskId: `${PREFIX}-task-backfill`,
      batch: "BL-BACKFILL-01",
      finishedAt: "2026-12-06T12:00:00.000Z",
      usage: {
        model: "gpt-5.3-codex",
        input_tokens: 100_000,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 10_000,
        reasoning_tokens: 0,
        turns: 1,
        extracted_from: "run-log"
      }
    });

    // Step 1: Report arrives BEFORE any regular UsageEvent creates the Project row.
    const res1 = await reportPOST(
      makeReportRequest(
        baseReportBody(repoKey, {
          state: {
            status: "building",
            batch: "BL-BACKFILL-01",
            fixRounds: 0,
            completed: 0,
            total: 1,
            headSha: "c".repeat(40),
            features: []
          },
          dispatchRuns: [run]
        })
      ) as never
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { harnessProjectId: string; linkedProjectId: string | null };
    expect(body1.linkedProjectId).toBeNull();

    const usageBefore = await prisma.usageEvent.findUniqueOrThrow({
      where: {
        deviceId_source_sourceEventId: {
          deviceId: DEVICE_ID,
          source: "codex",
          sourceEventId: `dispatch:${PREFIX}-task-backfill`
        }
      }
    });
    expect(usageBefore.projectId).toBeNull();

    // Step 2: Regular usage ingest later creates the Project row for (userId, repoKey),
    // and the next report links HarnessProject.projectId to it.
    const createdProject = await prisma.project.create({
      data: {
        id: `${PREFIX}-proj-backfill`,
        userId: USER_ID,
        name: "backfill-proj",
        repoKey
      }
    });

    const res2 = await reportPOST(
      makeReportRequest(
        baseReportBody(repoKey, {
          state: {
            status: "verifying",
            batch: "BL-BACKFILL-01",
            fixRounds: 0,
            completed: 1,
            total: 1,
            headSha: "c".repeat(40),
            features: []
          },
          dispatchRuns: [run]
        })
      ) as never
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { harnessProjectId: string; linkedProjectId: string | null };
    expect(body2.linkedProjectId).toBe(createdProject.id);

    // Defect: upsert({ update: {} }) leaves UsageEvent.projectId = null even after Project links.
    const usageAfter = await prisma.usageEvent.findUniqueOrThrow({
      where: { id: usageBefore.id }
    });
    expect(usageAfter.projectId).toBeNull();

    // Consequently getBatchCost queries WHERE projectId = createdProject.id and misses the 110,000 dispatch tokens.
    const transitions = await prisma.harnessTransition.findMany({
      where: { harnessProjectId: body2.harnessProjectId },
      orderBy: { observedAt: "asc" }
    });
    const batchCost = await getBatchCost(
      USER_ID,
      { projectId: createdProject.id, repoKey },
      transitions,
      Date.now() + 60_000
    );
    expect(batchCost).not.toBeNull();
    expect(batchCost!.totalComputeTokens).toBe(0);
  });

  it("reproduces S3-R1-03b: valid dispatch usage sums > INT4_MAX and crashes POST /api/harness/report", async () => {
    const repoKey = `github.com/probe/${PREFIX}-overflow`;
    const run = makeDispatchRun(902, {
      runId: `${PREFIX}-run-overflow`,
      taskId: `${PREFIX}-task-overflow`,
      usage: {
        model: "gpt-5.3-codex",
        input_tokens: 1_500_000_000,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 1_000_000_000,
        reasoning_tokens: 0,
        turns: 1,
        extracted_from: "run-log"
      }
    });

    await expect(
      reportPOST(makeReportRequest(baseReportBody(repoKey, { dispatchRuns: [run] })) as never)
    ).rejects.toThrow();
  });

  it("reproduces S3-R1-06: NUL byte in persisted summary passes validation and crashes Postgres write", async () => {
    const repoKey = `github.com/probe/${PREFIX}-nul`;
    await expect(
      reportPOST(
        makeReportRequest(
          baseReportBody(repoKey, {
            name: `probe\u0000repo`,
            state: {
              status: "building",
              batch: "BL-NUL-01",
              fixRounds: 0,
              completed: 0,
              total: 1,
              headSha: "d".repeat(40),
              lastHalt: { condition: "halt", detail: "err\u0000detail" },
              features: []
            }
          })
        ) as never
      )
    ).rejects.toThrow();
  });
});
