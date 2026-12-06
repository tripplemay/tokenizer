/**
 * Falsification probe for S3-R1-02:
 * Tests whether realistic concurrent combinations with overlapping transaction windows
 * (2x POST, POST + relay GET, POST + relay POST ACK, POST + report ACK) on the same project
 * trigger unhandled P2034 in POST /api/harness/mode-intents.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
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

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-falsify-s3-r1-02-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const PROJECT_ID = `${PREFIX}-hp`;
const HEAD_SHA = "b".repeat(40);

let deviceBearer = "";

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
  return new Request("http://localhost/api/harness/mode-intents/relay", {
    headers: {
      authorization: `Bearer ${deviceBearer}`,
      [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
      [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
    }
  }) as never;
}

function makeRelayAckRequest(intentId: string) {
  return new Request("http://localhost/api/harness/mode-intents/relay", {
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
  }) as never;
}

function isP2034(reason: unknown): boolean {
  return reason instanceof Prisma.PrismaClientKnownRequestError && reason.code === "P2034";
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(!DB_URL)("Falsify S3-R1-02: mode-intents POST vs concurrent control-plane operations", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    const { privateKey } = generateKeyPairSync("ed25519");
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();

    mocks.auth.mockResolvedValue({
      user: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Falsify S3-R1-02" }
    });

    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.user.create({
      data: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Falsify S3-R1-02" }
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
        repoKey: `github.com/probe/${PREFIX}`,
        name: "Falsify Project",
        status: "building",
        batch: "BL-FALSIFY-01",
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

  it("checks 2-way concurrent POST /api/harness/mode-intents triggers P2034", async () => {
    const seedRes = await modeIntentsPOST(makeModeIntentPostRequest());
    expect(seedRes.status).toBe(201);

    let p2034Count = 0;
    for (let i = 0; i < 10; i += 1) {
      const results = await Promise.allSettled([
        modeIntentsPOST(makeModeIntentPostRequest()),
        modeIntentsPOST(makeModeIntentPostRequest())
      ]);
      for (const r of results) {
        if (r.status === "rejected" && isP2034(r.reason)) p2034Count += 1;
      }
    }
    console.log("2-way POST P2034 count:", p2034Count);
    expect(p2034Count).toBeGreaterThanOrEqual(1);
  });

  it("checks POST /api/harness/mode-intents overlapping with GET /api/harness/mode-intents/relay", async () => {
    let postP2034Count = 0;
    let relayP2034Count = 0;
    for (const offsetMs of [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20]) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const seedRes = await modeIntentsPOST(makeModeIntentPostRequest());
        expect(seedRes.status).toBe(201);

        const relayPromise = relayGET(makeRelayGetRequest());
        const postPromise = delay(offsetMs).then(() => modeIntentsPOST(makeModeIntentPostRequest()));
        const [postRes, relayRes] = await Promise.allSettled([postPromise, relayPromise]);
        if (postRes.status === "rejected" && isP2034(postRes.reason)) postP2034Count += 1;
        if (relayRes.status === "rejected" && isP2034(relayRes.reason)) relayP2034Count += 1;
      }
    }
    console.log("POST + relayGET -> postP2034Count:", postP2034Count, "relayP2034Count:", relayP2034Count);
    expect(relayP2034Count).toBe(0);
    expect(postP2034Count).toBeGreaterThanOrEqual(1);
  });

  it("checks POST /api/harness/mode-intents overlapping with POST /api/harness/mode-intents/relay ACK", async () => {
    let postP2034Count = 0;
    let ackP2034Count = 0;
    for (const offsetMs of [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20]) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const seedRes = await modeIntentsPOST(makeModeIntentPostRequest());
        expect(seedRes.status).toBe(201);
        const { intent } = (await seedRes.json()) as { intent: { intentId: string } };

        const ackPromise = relayPOST(makeRelayAckRequest(intent.intentId));
        const postPromise = delay(offsetMs).then(() => modeIntentsPOST(makeModeIntentPostRequest()));
        const [postRes, ackRes] = await Promise.allSettled([postPromise, ackPromise]);
        if (postRes.status === "rejected" && isP2034(postRes.reason)) postP2034Count += 1;
        if (ackRes.status === "rejected" && isP2034(ackRes.reason)) ackP2034Count += 1;
      }
    }
    console.log("POST + relayPOST ACK -> postP2034Count:", postP2034Count, "ackP2034Count:", ackP2034Count);
    expect(ackP2034Count).toBe(0);
    expect(postP2034Count).toBeGreaterThanOrEqual(1);
  });
});
