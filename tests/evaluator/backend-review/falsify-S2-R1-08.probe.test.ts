/**
 * Adversarial falsification probe for S2-R1-08:
 * "buildPhaseIntervals reverses same-millisecond transitions loaded in desc order"
 *
 * Tests:
 * 1. End-to-end DB read path: ownedHarnessProjectDetailQuery + projects/[id] query -> getBatchCost
 *    with same-millisecond HarnessTransition rows in real Postgres.
 * 2. Write-path reachability: concurrent POST /api/harness/report within the same server ms
 *    (now captured before retrySerializableTransaction at app/api/harness/report/route.ts:491)
 *    and sequential POST latency baseline.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  revalidateTag: vi.fn(),
}));

import { prisma } from "@/server/db";
import { getBatchCost } from "@/server/harness-cost";
import { ownedHarnessProjectDetailQuery } from "@/server/harness-detail";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { CURRENT_AGENT_RELEASE_VERSION } from "@/shared/agent-release-version";
import { POST as reportPOST } from "../../../app/api/harness/report/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const PREFIX = `review-falsify-s2r108-${RUN_ID}`;
const USER_ID = `${PREFIX}-user`;
const DEV_ID = `${PREFIX}-dev`;
const PRJ_ID = `${PREFIX}-prj`;
const HP_ID = `${PREFIX}-hp`;
const REPO_KEY = `github.com/test/${PREFIX}`;

let deviceBearer = "";

function makeReportRequest(body: unknown): Request {
  return new Request("http://localhost/api/harness/report", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceBearer}`,
    },
    body: JSON.stringify(body),
  });
}

describe.skipIf(!DB_URL)("Falsification S2-R1-08 against real Postgres", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    await prisma.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" },
    });
    await prisma.device.create({
      data: {
        id: DEV_ID,
        userId: USER_ID,
        name: "Falsify Dev",
        agentReleaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        agentFeatureVersion: AGENT_FEATURE_VERSION,
      },
    });
    deviceBearer = generateToken("dtok");
    await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEV_ID,
        prefix: tokenPrefix(deviceBearer),
        tokenHash: hashToken(deviceBearer),
      },
    });
    await prisma.project.create({
      data: {
        id: PRJ_ID,
        userId: USER_ID,
        name: "falsify-proj",
        repoKey: REPO_KEY,
      },
    });
    await prisma.harnessProject.create({
      data: {
        id: HP_ID,
        userId: USER_ID,
        deviceId: DEV_ID,
        projectId: PRJ_ID,
        repoKey: REPO_KEY,
        name: "falsify-hp",
        status: "planning",
        batch: "BL-NEW",
      },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("reproduces S2-R1-08 end-to-end via ownedHarnessProjectDetailQuery and projects/[id] query -> getBatchCost", async () => {
    const sameMs = new Date("2026-12-01T10:00:00.000Z");
    const afterMs = new Date("2026-12-01T10:30:00.000Z");
    const nowMs = new Date("2026-12-01T11:00:00.000Z").getTime();

    // Create in chronological order: older BL-OLD/done first, newer BL-NEW/planning second (same observedAt)
    const older = await prisma.harnessTransition.create({
      data: {
        userId: USER_ID,
        harnessProjectId: HP_ID,
        fromStatus: "verifying",
        toStatus: "done",
        fromBatch: "BL-OLD",
        toBatch: "BL-OLD",
        batchBoundary: false,
        fixRounds: 0,
        observedAt: sameMs,
      },
    });
    const newer = await prisma.harnessTransition.create({
      data: {
        userId: USER_ID,
        harnessProjectId: HP_ID,
        fromStatus: "done",
        toStatus: "planning",
        fromBatch: "BL-OLD",
        toBatch: "BL-NEW",
        batchBoundary: true,
        fixRounds: 0,
        observedAt: sameMs,
      },
    });
    // CUID created second is lexicographically greater
    expect(newer.id > older.id).toBe(true);

    // Usage event occurred during BL-NEW/planning (after sameMs, before nowMs)
    await prisma.usageEvent.create({
      data: {
        userId: USER_ID,
        deviceId: DEV_ID,
        projectId: PRJ_ID,
        source: "claude-code",
        sourceEventId: `s2r108-e1-${RUN_ID}`,
        model: "claude-sonnet-4-6",
        inputTokens: 100_000,
        outputTokens: 10_000,
        totalTokens: 110_000,
        occurredAt: afterMs,
      },
    });

    // 1. Exact query from app/harness/[id]/page.tsx -> ownedHarnessProjectDetailQuery
    const detail = await prisma.harnessProject.findFirst(ownedHarnessProjectDetailQuery(HP_ID, USER_ID));
    expect(detail).not.toBeNull();
    const harnessCost = await getBatchCost(
      USER_ID,
      { projectId: detail!.project?.id ?? null, repoKey: detail!.repoKey },
      detail!.transitions.map((row) => ({
        fromStatus: row.fromStatus,
        toStatus: row.toStatus,
        toBatch: row.toBatch,
        batchBoundary: row.batchBoundary,
        fixRounds: row.fixRounds,
        observedAt: row.observedAt,
      })),
      nowMs
    );

    // 2. Exact query from app/projects/[id]/page.tsx
    const hpList = await prisma.harnessProject.findMany({
      where: { projectId: PRJ_ID, userId: USER_ID },
      select: {
        id: true,
        repoKey: true,
        transitions: {
          where: { userId: USER_ID },
          orderBy: [{ observedAt: "desc" as const }, { id: "desc" as const }],
          take: 100,
          select: {
            fromStatus: true,
            toStatus: true,
            toBatch: true,
            batchBoundary: true,
            fixRounds: true,
            observedAt: true,
          },
        },
      },
    });
    const projectPageCost = await getBatchCost(
      USER_ID,
      { projectId: PRJ_ID, repoKey: hpList[0].repoKey },
      hpList[0].transitions,
      nowMs
    );

    // Both pages agree on the wrong attribution: BL-OLD/done with 0 compute tokens!
    expect(harnessCost).toEqual(projectPageCost);
    expect(harnessCost?.batch).toBe("BL-OLD");
    expect(harnessCost?.totalComputeTokens).toBe(0);
    expect(harnessCost?.phases).toHaveLength(2);
    expect(harnessCost?.phases.at(-1)).toMatchObject({
      batch: "BL-OLD",
      phase: "done",
      openEnded: false,
      computeTokens: 0,
    });
  });

  it("checks write-path reachability: POST /api/harness/report same-ms collision requires concurrent calls hitting the same 1ms Date()", async () => {
    const repoKey2 = `${REPO_KEY}-write`;
    const basePayload = (status: string, batch: string) => ({
      repoKey: repoKey2,
      name: "write-probe",
      agent: {
        releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        featureVersion: AGENT_FEATURE_VERSION,
      },
      state: {
        status,
        batch,
        fixRounds: 0,
        completed: 0,
        total: 1,
        headSha: "a".repeat(40),
        features: [{ id: "F001", title: "Probe feature", status: "pending", executor: "generator" }],
      },
      gate: null,
      dispatchRuns: [],
    });

    // Sequential POSTs: measure latency to verify sequential calls cannot collide in 1ms
    const tStart = performance.now();
    const res1 = await reportPOST(makeReportRequest(basePayload("verifying", "BL-W1")) as never);
    expect(res1.status).toBe(200);
    const seq1Ms = performance.now() - tStart;

    const tStart2 = performance.now();
    const res2 = await reportPOST(makeReportRequest(basePayload("done", "BL-W1")) as never);
    expect(res2.status).toBe(200);
    const seq2Ms = performance.now() - tStart2;

    // Sequential requests over localhost Postgres already take > 2ms each
    expect(seq1Ms).toBeGreaterThan(1);
    expect(seq2Ms).toBeGreaterThan(1);

    // Concurrent calls that execute `const now = new Date()` within the same 1ms
    // (mocked Date to simulate two concurrent requests landing in the exact same millisecond):
    const RealDate = Date;
    const pinnedMs = RealDate.UTC(2026, 11, 2, 12, 0, 0, 500);
    const dateSpy = vi.spyOn(globalThis, "Date").mockImplementation(((...args: unknown[]) => {
      if (args.length === 0) return new RealDate(pinnedMs);
      return new (RealDate as unknown as new (...a: unknown[]) => Date)(...args);
    }) as never);
    try {
      const [rA, rB] = await Promise.all([
        reportPOST(makeReportRequest(basePayload("planning", "BL-W2")) as never),
        reportPOST(makeReportRequest(basePayload("building", "BL-W2")) as never),
      ]);
      expect(rA.status).toBe(200);
      expect(rB.status).toBe(200);
    } finally {
      dateSpy.mockRestore();
    }

    const hp2 = await prisma.harnessProject.findFirst({
      where: { deviceId: DEV_ID, repoKey: repoKey2 },
      select: { id: true },
    });
    const rows = await prisma.harnessTransition.findMany({
      where: { harnessProjectId: hp2!.id },
      orderBy: [{ observedAt: "asc" }, { id: "asc" }],
      select: { id: true, toStatus: true, toBatch: true, observedAt: true },
    });
    const pinnedRows = rows.filter((r) => r.observedAt.getTime() === pinnedMs);
    expect(pinnedRows).toHaveLength(2);
    // And when fetched via desc, desc (as in production pages), buildPhaseIntervals reverses them!
    const descRows = await prisma.harnessTransition.findMany({
      where: { harnessProjectId: hp2!.id },
      orderBy: [{ observedAt: "desc" }, { id: "desc" }],
      select: {
        fromStatus: true,
        toStatus: true,
        toBatch: true,
        batchBoundary: true,
        fixRounds: true,
        observedAt: true,
      },
    });
    const cost = await getBatchCost(
      USER_ID,
      { projectId: null, repoKey: repoKey2 },
      descRows,
      pinnedMs + 60_000
    );
    // The last chronological phase in pinnedRows vs what getBatchCost picks as the final open phase:
    const chronologicalLast = pinnedRows.at(-1)!.toStatus;
    expect(cost?.phases.at(-1)?.phase).not.toBe(chronologicalLast);
  });
});
