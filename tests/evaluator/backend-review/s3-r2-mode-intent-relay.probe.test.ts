import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

import { POST as modeIntentsPOST } from "../../../app/api/harness/mode-intents/route";
import { GET as relayGET, POST as relayPOST } from "../../../app/api/harness/mode-intents/relay/route";
import { POST as reportPOST } from "../../../app/api/harness/report/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-s3-r2-mi-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const PROJECT_ID = `${PREFIX}-hp`;
const REPO_KEY = `github.com/probe/${PREFIX}`;
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

let deviceBearer = "";

function agentHeaders(contentType = false): Record<string, string> {
  return {
    ...(contentType ? { "content-type": "application/json" } : {}),
    authorization: `Bearer ${deviceBearer}`,
    [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
    [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
  };
}

function makeIssueIntentRequest(intentExpiresAt = "2030-01-01T00:00:00.000Z") {
  return new Request("http://localhost/api/harness/mode-intents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: PROJECT_ID,
      intentExpiresAt,
      desired: {
        execution: { profile: "fast", role_bindings: null },
        autonomy: { enabled: false }
      }
    })
  });
}

function makeRelayGetRequest() {
  return new Request("http://localhost/api/harness/mode-intents/relay", {
    headers: agentHeaders(false)
  }) as never;
}

function makeRelayAckRequest(body: Record<string, unknown>) {
  return new Request("http://localhost/api/harness/mode-intents/relay", {
    method: "POST",
    headers: agentHeaders(true),
    body: JSON.stringify({ projectId: PROJECT_ID, ...body })
  }) as never;
}

function makeReportRequest(headSha: string, modeIntent?: { intentId: string; appliedAt: string; appliedBatch: string }) {
  return new Request("http://localhost/api/harness/report", {
    method: "POST",
    headers: agentHeaders(true),
    body: JSON.stringify({
      repoKey: REPO_KEY,
      name: "Probe Project",
      agent: {
        releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        featureVersion: AGENT_FEATURE_VERSION
      },
      state: {
        status: "building",
        batch: "BL-PROBE-01",
        fixRounds: 0,
        completed: 0,
        total: 1,
        headSha,
        features: [],
        ...(modeIntent ? { modeIntent } : {})
      },
      dispatchRuns: []
    })
  }) as never;
}

describe.skipIf(!DB_URL)("S3-R2 Mode-intent relay & TOCTOU probes", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    const { privateKey } = generateKeyPairSync("ed25519");
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();

    mocks.auth.mockResolvedValue({
      user: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Probe User" }
    });

    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.user.create({
      data: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Probe User" }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "Probe Device",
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
        name: "Probe Project",
        status: "building",
        batch: "BL-PROBE-01",
        headSha: HEAD_A,
        reportedAt: new Date()
      }
    });
  });

  afterAll(async () => {
    delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("reproduces S3-R2-03: GET /relay expires staged intent past intentExpiresAt, blocking subsequent pre-expiry applied report & ACK", async () => {
    const issueRes = await modeIntentsPOST(makeIssueIntentRequest());
    expect(issueRes.status).toBe(201);
    const { intent } = (await issueRes.json()) as { intent: { intentId: string } };

    expect((await relayGET(makeRelayGetRequest())).status).toBe(200);

    const stagedAt = new Date(Date.now() - 30_000).toISOString();
    const appliedBeforeExpiry = new Date(Date.now() - 20_000).toISOString();
    const stageRes = await relayPOST(
      makeRelayAckRequest({
        intentId: intent.intentId,
        status: "staged",
        stagedAt,
        stagedCommitSha: HEAD_A
      })
    );
    expect(stageRes.status).toBe(200);

    // Advance past intentExpiresAt after the machine had already applied the staged intent before expiry.
    await prisma.harnessModeIntent.update({
      where: { harnessProjectId_intentId: { harnessProjectId: PROJECT_ID, intentId: intent.intentId } },
      data: { intentExpiresAt: new Date(Date.now() - 5_000) }
    });

    // GET /relay expires active statuses including "staged".
    expect((await relayGET(makeRelayGetRequest())).status).toBe(200);
    const afterRelay = await prisma.harnessModeIntent.findUniqueOrThrow({
      where: { harnessProjectId_intentId: { harnessProjectId: PROJECT_ID, intentId: intent.intentId } }
    });
    expect(afterRelay.status).toBe("expired");

    // Subsequent report with modeIntent and applied ACK both fail to move it to "applied".
    const reportRes = await reportPOST(
      makeReportRequest(HEAD_A, {
        intentId: intent.intentId,
        appliedAt: appliedBeforeExpiry,
        appliedBatch: "BL-PROBE-02"
      })
    );
    expect(reportRes.status).toBe(200);

    const ackRes = await relayPOST(
      makeRelayAckRequest({
        intentId: intent.intentId,
        status: "applied",
        appliedAt: appliedBeforeExpiry,
        appliedBatch: "BL-PROBE-02"
      })
    );
    expect(ackRes.status).toBe(409);
    expect(await ackRes.json()).toMatchObject({ code: "invalid_transition" });

    const finalRow = await prisma.harnessModeIntent.findUniqueOrThrow({
      where: { harnessProjectId_intentId: { harnessProjectId: PROJECT_ID, intentId: intent.intentId } }
    });
    expect(finalRow.status).toBe("expired");
  });

  it("reproduces S3-R2-03b: POST /relay allows staging an expired intent and rejects applied ACK from relayed", async () => {
    const issue1 = await modeIntentsPOST(makeIssueIntentRequest());
    expect(issue1.status).toBe(201);
    const { intent: expiredIntent } = (await issue1.json()) as { intent: { intentId: string } };

    await prisma.harnessModeIntent.update({
      where: { harnessProjectId_intentId: { harnessProjectId: PROJECT_ID, intentId: expiredIntent.intentId } },
      data: { intentExpiresAt: new Date(Date.now() - 10_000) }
    });

    const stageExpiredRes = await relayPOST(
      makeRelayAckRequest({
        intentId: expiredIntent.intentId,
        status: "staged",
        stagedAt: new Date().toISOString(),
        stagedCommitSha: HEAD_A
      })
    );
    expect(stageExpiredRes.status).toBe(200);

    const issue2 = await modeIntentsPOST(makeIssueIntentRequest());
    expect(issue2.status).toBe(201);
    const { intent: relayedIntent } = (await issue2.json()) as { intent: { intentId: string } };
    expect((await relayGET(makeRelayGetRequest())).status).toBe(200);

    // Direct applied ACK from "relayed" is rejected with 409 (unlike report/route.ts:788).
    const appliedFromRelayed = await relayPOST(
      makeRelayAckRequest({
        intentId: relayedIntent.intentId,
        status: "applied",
        appliedAt: new Date().toISOString(),
        appliedBatch: "BL-PROBE-03"
      })
    );
    expect(appliedFromRelayed.status).toBe(409);
    expect(await appliedFromRelayed.json()).toMatchObject({ code: "invalid_transition" });
  });

  it("reproduces S3-R2-04: POST /api/harness/mode-intents signs against stale pre-tx headSha when concurrent report commits, and rejects whitespace name", async () => {
    await prisma.harnessProject.update({
      where: { id: PROJECT_ID },
      data: { headSha: HEAD_A, reportedAt: new Date() }
    });

    const realTx = prisma.$transaction.bind(prisma);
    let injectedReport = false;
    const txSpy = vi.spyOn(prisma, "$transaction").mockImplementation((async (...args: unknown[]) => {
      if (!injectedReport) {
        injectedReport = true;
        // Concurrent report commits HEAD_B after mode-intents already read HEAD_A and signed payload.
        const reportRes = await reportPOST(makeReportRequest(HEAD_B));
        expect(reportRes.status).toBe(200);
      }
      return (realTx as (...a: unknown[]) => unknown)(...args);
    }) as typeof prisma.$transaction);

    const issueRes = await modeIntentsPOST(makeIssueIntentRequest());
    txSpy.mockRestore();

    expect(issueRes.status).toBe(201);
    const { intent } = (await issueRes.json()) as { intent: { payload: { expected_head_sha: string } } };
    // Defect: Serializable tx did not read HarnessProject, so it committed HEAD_A after HEAD_B was already persisted.
    expect(intent.payload.expected_head_sha).toBe(HEAD_A);
    const updatedProject = await prisma.harnessProject.findUniqueOrThrow({ where: { id: PROJECT_ID } });
    expect(updatedProject.headSha).toBe(HEAD_B);

    // Secondary check: whitespace-only session.user.name with null email returns 409 invalid_identity.
    mocks.auth.mockResolvedValueOnce({
      user: { id: USER_ID, email: null, name: "   " }
    });
    const wsRes = await modeIntentsPOST(makeIssueIntentRequest());
    expect(wsRes.status).toBe(409);
    expect(await wsRes.json()).toMatchObject({ code: "invalid_identity" });
  });
});
