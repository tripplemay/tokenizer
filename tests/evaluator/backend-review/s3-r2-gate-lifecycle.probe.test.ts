import { createPublicKey, generateKeyPairSync, verify as edVerify } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db";
import { canonicalJson } from "@/server/harness-sign";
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

import { POST as reportPOST } from "../../../app/api/harness/report/route";
import { POST as gatesPOST } from "../../../app/api/harness/gates/route";
import { GET as decisionsGET } from "../../../app/api/harness/decisions/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-s3-r2-gate-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const REPO_KEY_1 = `github.com/probe/${PREFIX}-1`;
const REPO_KEY_2 = `github.com/probe/${PREFIX}-2`;

let deviceBearer = "";
let publicKeyPem = "";

function agentHeaders(contentType = false): Record<string, string> {
  return {
    ...(contentType ? { "content-type": "application/json" } : {}),
    authorization: `Bearer ${deviceBearer}`,
    [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
    [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
  };
}

function makeReportRequest(
  repoKey: string,
  gate: { id: string; kind?: string; detail: string; raised_at: string } | null
) {
  return new Request("http://localhost/api/harness/report", {
    method: "POST",
    headers: agentHeaders(true),
    body: JSON.stringify({
      repoKey,
      name: "Probe Project",
      agent: {
        releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        featureVersion: AGENT_FEATURE_VERSION
      },
      state: {
        status: "verifying",
        batch: "BL-PROBE-01",
        fixRounds: 0,
        completed: 1,
        total: 1,
        headSha: "a".repeat(40),
        features: []
      },
      gate: gate ? { kind: "phase_advance", ...gate } : null,
      dispatchRuns: []
    })
  }) as never;
}

function makeDecisionsRequest() {
  return new Request("http://localhost/api/harness/decisions", {
    headers: agentHeaders(false)
  }) as never;
}

function makeGateApproveRequest(id: string) {
  return new Request("http://localhost/api/harness/gates", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, action: "approve", note: "ok" })
  }) as never;
}

function verifyDecisionSig(decision: Record<string, unknown>): boolean {
  const { sig, ...payload } = decision as { sig?: string };
  if (typeof sig !== "string" || !sig) return false;
  return edVerify(
    null,
    Buffer.from(canonicalJson(payload), "utf8"),
    createPublicKey(publicKeyPem),
    Buffer.from(sig, "base64")
  );
}

describe.skipIf(!DB_URL)("S3-R2 Harness gate lifecycle probes", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();
    publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();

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
  });

  afterAll(async () => {
    delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("reproduces S3-R2-01: re-raising a relayed gate with the same gateId before a gate:null report replays old decisionSig onto the new gate", async () => {
    const t1 = "2026-12-01T10:00:00.000Z";
    const t2 = "2026-12-01T10:00:30.000Z";
    const gateId = "gate-phase-advance";

    const r1 = await reportPOST(
      makeReportRequest(REPO_KEY_1, { id: gateId, detail: "Approve batch 1", raised_at: t1 })
    );
    expect(r1.status).toBe(200);
    const { harnessProjectId } = (await r1.json()) as { harnessProjectId: string };

    const gateRow1 = await prisma.harnessGate.findUniqueOrThrow({
      where: { harnessProjectId_gateId: { harnessProjectId, gateId } }
    });
    const approveRes = await gatesPOST(makeGateApproveRequest(gateRow1.id));
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as Record<string, unknown>;
    expect(approveBody).not.toHaveProperty("sig");
    const approvedRow = await prisma.harnessGate.findUniqueOrThrow({ where: { id: gateRow1.id } });
    expect(approvedRow.decisionSig).toBeTruthy();
    const oldSig = approvedRow.decisionSig!;

    const d1 = await decisionsGET(makeDecisionsRequest());
    expect(d1.status).toBe(200);
    const d1Body = (await d1.json()) as {
      decisions: Array<{ gate_id: string; decision: Record<string, unknown> }>;
    };
    expect(d1Body.decisions).toHaveLength(1);
    expect(d1Body.decisions[0].decision.sig).toBe(oldSig);

    // Machine consumed old gate and re-raised the same gateId within one poll interval (no gate:null report in between).
    const r2 = await reportPOST(
      makeReportRequest(REPO_KEY_1, { id: gateId, detail: "Approve batch 2 (new gate)", raised_at: t2 })
    );
    expect(r2.status).toBe(200);

    const gateRow2 = await prisma.harnessGate.findUniqueOrThrow({
      where: { harnessProjectId_gateId: { harnessProjectId, gateId } }
    });
    expect(gateRow2.detail).toBe("Approve batch 2 (new gate)");
    // Defect: old decisionSig & decisionAction are NOT cleared even though a newer gate was raised after relay.
    expect(gateRow2.decisionAction).toBe("approve");
    expect(gateRow2.decisionSig).toBe(oldSig);
    expect(gateRow2.consumedAt).toBeNull();

    const d2 = await decisionsGET(makeDecisionsRequest());
    expect(d2.status).toBe(200);
    const d2Body = (await d2.json()) as {
      decisions: Array<{ repoKey: string; gate_id: string; decision: Record<string, unknown> }>;
    };
    const replayed = d2Body.decisions.find((d) => d.repoKey === REPO_KEY_1 && d.gate_id === gateId);
    expect(replayed).toBeDefined();
    expect(replayed!.decision.sig).toBe(oldSig);
    expect(verifyDecisionSig(replayed!.decision)).toBe(true);
  });

  it("reproduces S3-R2-02: replacing a relayed gate G1 with G2 before a gate:null report leaves G1 unconsumed in decisions relay", async () => {
    const t1 = "2026-12-01T11:00:00.000Z";
    const t2 = "2026-12-01T11:00:30.000Z";

    const r1 = await reportPOST(
      makeReportRequest(REPO_KEY_2, { id: "gate-1", detail: "First gate", raised_at: t1 })
    );
    expect(r1.status).toBe(200);
    const { harnessProjectId } = (await r1.json()) as { harnessProjectId: string };

    const gate1 = await prisma.harnessGate.findUniqueOrThrow({
      where: { harnessProjectId_gateId: { harnessProjectId, gateId: "gate-1" } }
    });
    expect((await gatesPOST(makeGateApproveRequest(gate1.id))).status).toBe(200);

    const d1 = await decisionsGET(makeDecisionsRequest());
    expect(d1.status).toBe(200);

    // Machine clears gate-1 and raises gate-2 before an intermediate gate:null report.
    const r2 = await reportPOST(
      makeReportRequest(REPO_KEY_2, { id: "gate-2", detail: "Second gate", raised_at: t2 })
    );
    expect(r2.status).toBe(200);

    const gate1After = await prisma.harnessGate.findUniqueOrThrow({
      where: { harnessProjectId_gateId: { harnessProjectId, gateId: "gate-1" } }
    });
    expect(gate1After.relayedAt).not.toBeNull();
    // Defect: gate-1 was never marked consumedAt when gate-2 replaced it.
    expect(gate1After.consumedAt).toBeNull();

    const d2 = await decisionsGET(makeDecisionsRequest());
    expect(d2.status).toBe(200);
    const d2Body = (await d2.json()) as {
      decisions: Array<{ repoKey: string; gate_id: string }>;
    };
    expect(d2Body.decisions.some((d) => d.repoKey === REPO_KEY_2 && d.gate_id === "gate-1")).toBe(true);
  });
});
