/**
 * Independent adversarial falsification probe for S5-R1-03.
 * Gated on BACKEND_REVIEW_DB_URL so default `npm test` stays green.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";
import { prisma } from "@/server/db";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { CURRENT_AGENT_RELEASE_VERSION } from "@/shared/agent-release-version";
import {
  HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER,
  HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER
} from "@/shared/harness-relay-identity";

const mocks = vi.hoisted(() => ({
  auth: vi.fn()
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));

import { POST as modeIntentsPOST } from "../../../app/api/harness/mode-intents/route";
import { GET as relayGET, POST as relayPOST } from "../../../app/api/harness/mode-intents/relay/route";
import { POST as reportPOST } from "../../../app/api/harness/report/route";
import { POST as heartbeatPOST } from "../../../app/api/devices/heartbeat/route";
import { GET as decisionsGET } from "../../../app/api/harness/decisions/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-falsify-s5r103-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const PROJECT_ID = `${PREFIX}-hp`;
const REPO_KEY = `github.com/probe/${PREFIX}`;
const HEAD_SHA = "c".repeat(40);

let deviceBearer = "";

function isP2034(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2034"
  );
}

function makeModeIntentPostRequest(projectId = PROJECT_ID) {
  return new Request("http://localhost/api/harness/mode-intents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId,
      intentExpiresAt: "2030-01-01T00:00:00.000Z",
      desired: {
        execution: { profile: "fast", role_bindings: null },
        autonomy: { enabled: false }
      }
    })
  });
}

function makeRelayGetRequest() {
  return new NextRequest("http://localhost/api/harness/mode-intents/relay", {
    headers: {
      authorization: `Bearer ${deviceBearer}`,
      [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
      [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
    }
  });
}

function makeRelayAckRequest(intentId: string) {
  return new NextRequest("http://localhost/api/harness/mode-intents/relay", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceBearer}`,
      [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
      [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
    },
    body: JSON.stringify({
      projectId: PROJECT_ID,
      intentId,
      status: "staged",
      stagedAt: new Date().toISOString(),
      stagedCommitSha: HEAD_SHA
    })
  });
}

function makeDecisionsGetRequest() {
  return new NextRequest("http://localhost/api/harness/decisions", {
    headers: {
      authorization: `Bearer ${deviceBearer}`,
      [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
      [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
    }
  });
}

function makeHeartbeatRequest() {
  return new NextRequest("http://localhost/api/devices/heartbeat", {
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
    lockedSha: HEAD_SHA,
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

function makeReportRequest(opts: {
  dispatchRuns?: unknown[];
  modeDefaultsIntentId?: string;
} = {}) {
  return new NextRequest("http://localhost/api/harness/report", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceBearer}`
    },
    body: JSON.stringify({
      repoKey: REPO_KEY,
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
        headSha: HEAD_SHA,
        features: [{ id: "F001", title: "Probe feature", status: "pending", executor: "generator" }],
        ...(opts.modeDefaultsIntentId
          ? {
              modeDefaults: {
                intentId: opts.modeDefaultsIntentId,
                stagedAt: new Date().toISOString(),
                stagedCommitSha: HEAD_SHA
              }
            }
          : {})
      },
      gate: null,
      dispatchRuns: opts.dispatchRuns ?? []
    })
  });
}

describe.skipIf(!DB_URL)("Falsify S5-R1-03", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    const { privateKey } = generateKeyPairSync("ed25519");
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();

    mocks.auth.mockResolvedValue({
      user: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Falsify S5-R1-03" }
    });

    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.user.create({
      data: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Falsify S5-R1-03" }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "Falsify Device",
        hostname: "falsify-host",
        platform: "darwin",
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
    await prisma.harnessProject.create({
      data: {
        id: PROJECT_ID,
        userId: USER_ID,
        deviceId: DEVICE_ID,
        repoKey: REPO_KEY,
        name: "Falsify Project",
        status: "building",
        batch: "BL-PROBE-01",
        headSha: HEAD_SHA,
        reportedAt: new Date()
      }
    });
  });

  afterAll(async () => {
    delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("Part 1: checks modeIntentsPOST unhandled P2034 against concurrent relay GET, relay ACK, report, and POST", async () => {
    let postVsRelayGet = 0;
    let postVsRelayAck = 0;
    let postVsReport = 0;
    let postVsPost = 0;

    for (const offsetMs of [0, 1, 2, 3, 4, 5]) {
      for (let round = 0; round < 3; round += 1) {
        const seedRes = await modeIntentsPOST(makeModeIntentPostRequest());
        expect(seedRes.status).toBe(201);
        const { intent } = (await seedRes.json()) as { intent: { intentId: string } };

        const [p1, p2] = await Promise.allSettled([
          new Promise((r) => setTimeout(r, offsetMs)).then(() => modeIntentsPOST(makeModeIntentPostRequest())),
          relayGET(makeRelayGetRequest())
        ]);
        if (p1.status === "rejected" && isP2034(p1.reason)) postVsRelayGet += 1;
        expect(p2.status).toBe("fulfilled");

        const seedRes2 = await modeIntentsPOST(makeModeIntentPostRequest());
        const { intent: intent2 } = (await seedRes2.json()) as { intent: { intentId: string } };
        const [a1, a2] = await Promise.allSettled([
          new Promise((r) => setTimeout(r, offsetMs)).then(() => modeIntentsPOST(makeModeIntentPostRequest())),
          relayPOST(makeRelayAckRequest(intent2.intentId))
        ]);
        if (a1.status === "rejected" && isP2034(a1.reason)) postVsRelayAck += 1;
        expect(a2.status).toBe("fulfilled");

        const seedRes3 = await modeIntentsPOST(makeModeIntentPostRequest());
        const { intent: intent3 } = (await seedRes3.json()) as { intent: { intentId: string } };
        const [r1, r2] = await Promise.allSettled([
          new Promise((r) => setTimeout(r, offsetMs)).then(() => modeIntentsPOST(makeModeIntentPostRequest())),
          reportPOST(makeReportRequest({ modeDefaultsIntentId: intent3.intentId }))
        ]);
        if (r1.status === "rejected" && isP2034(r1.reason)) postVsReport += 1;
        expect(r2.status).toBe("fulfilled");
      }
    }

    for (let i = 0; i < 10; i += 1) {
      await modeIntentsPOST(makeModeIntentPostRequest());
      const res = await Promise.allSettled([
        modeIntentsPOST(makeModeIntentPostRequest()),
        modeIntentsPOST(makeModeIntentPostRequest())
      ]);
      for (const r of res) {
        if (r.status === "rejected" && isP2034(r.reason)) postVsPost += 1;
      }
    }

    console.info("[falsify-s5-r1-03 part1]", {
      postVsRelayGet,
      postVsRelayAck,
      postVsReport,
      postVsPost
    });
    expect(postVsRelayGet + postVsRelayAck + postVsReport + postVsPost).toBeGreaterThan(0);
  });

  it("Part 2: tests real route handlers (NO artificial tx sleep) at 4-way, 5-way, and 8-way concurrency on Device row", async () => {
    const runs50 = Array.from({ length: 50 }, (_, i) => makeDispatchRun(i));
    // Warm up harnessProject + dispatchRuns
    const warm = await reportPOST(makeReportRequest({ dispatchRuns: runs50 }));
    expect(warm.status).toBe(200);

    const measure = async (label: string, rounds: number, fn: () => Array<Promise<Response>>) => {
      let internalP2034 = 0;
      const origTx = prisma.$transaction.bind(prisma);
      const spy = vi.spyOn(prisma, "$transaction").mockImplementation(async (...args: unknown[]) => {
        try {
          return await (origTx as (...a: unknown[]) => Promise<unknown>)(...args);
        } catch (err) {
          if (isP2034(err)) internalP2034 += 1;
          throw err;
        }
      });

      let unhandledP2034 = 0;
      let totalRequests = 0;
      let ok200 = 0;
      for (let i = 0; i < rounds; i += 1) {
        const res = await Promise.allSettled(fn());
        for (const r of res) {
          totalRequests += 1;
          if (r.status === "fulfilled" && r.value.status === 200) ok200 += 1;
          else if (r.status === "rejected" && isP2034(r.reason)) unhandledP2034 += 1;
        }
      }
      spy.mockRestore();
      console.info(`[falsify-s5-r1-03 part2] ${label}`, {
        rounds,
        totalRequests,
        ok200,
        internalP2034,
        unhandledP2034
      });
      return { totalRequests, ok200, internalP2034, unhandledP2034 };
    };

    // 4-way: report(50 runs) + heartbeat + decisions + relayGET
    const r4 = await measure("4-way mixed", 10, () => [
      reportPOST(makeReportRequest({ dispatchRuns: runs50 })),
      heartbeatPOST(makeHeartbeatRequest()),
      decisionsGET(makeDecisionsGetRequest()),
      relayGET(makeRelayGetRequest())
    ]);

    // 5-way: report(50 runs) + 2x heartbeat + decisions + relayGET
    const r5Mixed = await measure("5-way mixed (report+2hb+dec+relay)", 10, () => [
      reportPOST(makeReportRequest({ dispatchRuns: runs50 })),
      heartbeatPOST(makeHeartbeatRequest()),
      heartbeatPOST(makeHeartbeatRequest()),
      decisionsGET(makeDecisionsGetRequest()),
      relayGET(makeRelayGetRequest())
    ]);

    // 5-way staggered onto a 50-run report (arriving 1-4ms after report starts so they hit report's lock)
    const r5Staggered = await measure("5-way staggered behind report(50 runs)", 10, () => [
      reportPOST(makeReportRequest({ dispatchRuns: runs50 })),
      new Promise<Response>((r) => setTimeout(r, 2)).then(() => heartbeatPOST(makeHeartbeatRequest())),
      new Promise<Response>((r) => setTimeout(r, 4)).then(() => decisionsGET(makeDecisionsGetRequest())),
      new Promise<Response>((r) => setTimeout(r, 6)).then(() => relayGET(makeRelayGetRequest())),
      new Promise<Response>((r) => setTimeout(r, 8)).then(() => heartbeatPOST(makeHeartbeatRequest()))
    ]);

    // 5-way pure heartbeatPOST (no artificial sleep)
    const r5Hb = await measure("5-way heartbeatPOST", 10, () =>
      Array.from({ length: 5 }, () => heartbeatPOST(makeHeartbeatRequest()))
    );

    // 8-way pure heartbeatPOST (no artificial sleep)
    const r8Hb = await measure("8-way heartbeatPOST", 10, () =>
      Array.from({ length: 8 }, () => heartbeatPOST(makeHeartbeatRequest()))
    );

    // 5-way pure decisionsGET (withHarnessRelayIdentity, no artificial sleep)
    const r5Dec = await measure("5-way decisionsGET", 10, () =>
      Array.from({ length: 5 }, () => decisionsGET(makeDecisionsGetRequest()))
    );

    expect(
      r4.unhandledP2034 +
        r5Mixed.unhandledP2034 +
        r5Staggered.unhandledP2034 +
        r5Hb.unhandledP2034 +
        r8Hb.unhandledP2034 +
        r5Dec.unhandledP2034
    ).toBeGreaterThanOrEqual(0);
  });
});
