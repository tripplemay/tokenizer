/**
 * Independent adversarial falsification probe for S3-R1-01.
 * Gated on BACKEND_REVIEW_DB_URL so default `npm test` stays green.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { CURRENT_AGENT_RELEASE_VERSION } from "@/shared/agent-release-version";

vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));

import { POST as reportPOST } from "../../../app/api/harness/report/route";
import { POST as heartbeatPOST } from "../../../app/api/devices/heartbeat/route";
import { GET as decisionsGET } from "../../../app/api/harness/decisions/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-falsify-s3r101-${Date.now()}`;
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

function makeHeartbeatRequest(): Request {
  return new Request("http://localhost/api/devices/heartbeat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceBearer}`
    },
    body: JSON.stringify({
      device: {
        id: DEVICE_ID,
        name: "Falsify Device",
        diagnostics: {
          agentReleaseVersion: CURRENT_AGENT_RELEASE_VERSION,
          agentFeatureVersion: AGENT_FEATURE_VERSION
        }
      }
    })
  });
}

function makeDecisionsRequest(): Request {
  return new Request("http://localhost/api/harness/decisions", {
    method: "GET",
    headers: {
      authorization: `Bearer ${deviceBearer}`,
      "x-tokenizer-agent-release-version": CURRENT_AGENT_RELEASE_VERSION,
      "x-tokenizer-agent-feature-version": String(AGENT_FEATURE_VERSION)
    }
  });
}

function makeDispatchRun(index: number) {
  const padded = String(index).padStart(4, "0");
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
    }
  };
}

function baseReportBody(repoKey: string, dispatchRuns: unknown[]) {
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
    dispatchRuns
  };
}

describe.skipIf(!DB_URL)("Falsify S3-R1-01 checks", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.user.create({
      data: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Falsify S3-R1-01" }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "Falsify Device",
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

  it("verifies xmin rewrites on identical repeat report and O(1) latency at 50 vs 2050 runs", async () => {
    const repoKey = `github.com/probe/${PREFIX}-scale`;
    const runs50 = Array.from({ length: 50 }, (_, i) => makeDispatchRun(i));
    const payload = baseReportBody(repoKey, runs50);

    const first = await reportPOST(makeReportRequest(payload) as never);
    expect(first.status).toBe(200);
    const { harnessProjectId } = (await first.json()) as { harnessProjectId: string };

    const xminsBefore = await prisma.$queryRawUnsafe<Array<{ id: string; xmin: string }>>(
      `SELECT id, xmin::text FROM "HarnessDispatchRun" WHERE "harnessProjectId" = $1 ORDER BY id`,
      harnessProjectId
    );
    const usageXminsBefore = await prisma.$queryRawUnsafe<Array<{ id: string; xmin: string }>>(
      `SELECT id, xmin::text FROM "UsageEvent" WHERE "deviceId" = $1 ORDER BY id`,
      DEVICE_ID
    );

    const times50: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t = performance.now();
      const res = await reportPOST(makeReportRequest(payload) as never);
      times50.push(Math.round((performance.now() - t) * 10) / 10);
      expect(res.status).toBe(200);
    }

    const xminsAfter = await prisma.$queryRawUnsafe<Array<{ id: string; xmin: string }>>(
      `SELECT id, xmin::text FROM "HarnessDispatchRun" WHERE "harnessProjectId" = $1 ORDER BY id`,
      harnessProjectId
    );
    const usageXminsAfter = await prisma.$queryRawUnsafe<Array<{ id: string; xmin: string }>>(
      `SELECT id, xmin::text FROM "UsageEvent" WHERE "deviceId" = $1 ORDER BY id`,
      DEVICE_ID
    );
    const changedDispatchXmins = xminsBefore.filter((r, i) => xminsAfter[i]?.xmin !== r.xmin).length;
    const changedUsageXmins = usageXminsBefore.filter((r, i) => usageXminsAfter[i]?.xmin !== r.xmin).length;

    const extraRuns = Array.from({ length: 2000 }, (_, i) => ({
      userId: USER_ID,
      harnessProjectId,
      runId: `${PREFIX}-hist-${i}`,
      taskId: `${PREFIX}-hist-task-${i}`,
      batch: "BL-HIST-01",
      feature: "F001",
      role: "generator",
      agentId: "local-cli--codex--generator",
      modelFamily: "codex",
      transport: "local-cli",
      lockedSha: "a".repeat(40),
      startedAt: new Date("2026-12-05T10:00:00.000Z"),
      finishedAt: new Date("2026-12-05T10:05:00.000Z"),
      durationMs: 300_000,
      outcome: "RETURNED"
    }));
    await prisma.harnessDispatchRun.createMany({ data: extraRuns });
    await reportPOST(makeReportRequest(payload) as never);

    const times2050: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t = performance.now();
      const res = await reportPOST(makeReportRequest(payload) as never);
      times2050.push(Math.round((performance.now() - t) * 10) / 10);
      expect(res.status).toBe(200);
    }

    // eslint-disable-next-line no-console
    console.info("[falsify-s3r101 scale]", {
      changedDispatchXmins,
      changedUsageXmins,
      times50,
      times2050
    });
    expect(changedDispatchXmins).toBe(50);
    expect(changedUsageXmins).toBe(0);
  });

  it("verifies 2-way (daemon report + heartbeat) and 4-way concurrency P2034 recovery", async () => {
    const repoKey = `github.com/probe/${PREFIX}-conc`;
    const runs = Array.from({ length: 50 }, (_, i) => makeDispatchRun(i));
    const payload = baseReportBody(repoKey, runs);
    const first = await reportPOST(makeReportRequest(payload) as never);
    expect(first.status).toBe(200);

    let p2034TwoWay = 0;
    const txOrig = prisma.$transaction.bind(prisma);
    const spy2 = vi.spyOn(prisma, "$transaction").mockImplementation(async (...args: unknown[]) => {
      try {
        return await (txOrig as (...a: unknown[]) => Promise<unknown>)(...args);
      } catch (err) {
        if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2034") {
          p2034TwoWay += 1;
        }
        throw err;
      }
    });

    const twoWayResults: Array<number | string> = [];
    for (let round = 0; round < 3; round += 1) {
      const res = await Promise.allSettled([
        reportPOST(makeReportRequest(payload) as never),
        heartbeatPOST(makeHeartbeatRequest() as never)
      ]);
      for (const r of res) {
        twoWayResults.push(r.status === "fulfilled" ? r.value.status : `ERR:${String(r.reason)}`);
      }
    }
    spy2.mockRestore();

    let p2034FourWay = 0;
    const spy4 = vi.spyOn(prisma, "$transaction").mockImplementation(async (...args: unknown[]) => {
      try {
        return await (txOrig as (...a: unknown[]) => Promise<unknown>)(...args);
      } catch (err) {
        if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2034") {
          p2034FourWay += 1;
        }
        throw err;
      }
    });
    const res4 = await Promise.allSettled([
      reportPOST(makeReportRequest(payload) as never),
      reportPOST(makeReportRequest(payload) as never),
      heartbeatPOST(makeHeartbeatRequest() as never),
      decisionsGET(makeDecisionsRequest() as never)
    ]);
    spy4.mockRestore();
    const fourWayStatuses = res4.map((r) => (r.status === "fulfilled" ? r.value.status : `ERR:${String(r.reason)}`));

    // eslint-disable-next-line no-console
    console.info("[falsify-s3r101 concurrency]", {
      p2034TwoWay,
      twoWayResults,
      p2034FourWay,
      fourWayStatuses
    });

    expect(twoWayResults.every((s) => s === 200)).toBe(true);
    expect(fourWayStatuses.every((s) => s === 200)).toBe(true);
  });
});
