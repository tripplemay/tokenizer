/**
 * Evaluator S3-R1 probes against real PostgreSQL:
 * - S3-R1-02: POST /api/harness/mode-intents misses retrySerializableTransaction -> P2034 crash
 * - S3-R1-04: POST /api/devices/heartbeat overwrites metadata on rejected stale daemon + crashes on bad queueDepth/NUL
 * - S3-R1-05: POST /api/harness/gates crashes on non-string id/note + lacks note/payload bounds
 * - S3-R1-07: GET /api/harness/mode-intents/relay exceeds Agent 64KB MAX_RELAY_BYTES while mutating state to relayed
 * - S3-R1-08: notifyPendingGate silently swallows Resend HTTP failures without logging
 *
 * Gated on BACKEND_REVIEW_DB_URL so default `npm test` stays green.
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
import { GET as relayGET } from "../../../app/api/harness/mode-intents/relay/route";
import { POST as heartbeatPOST } from "../../../app/api/devices/heartbeat/route";
import { POST as gatesPOST } from "../../../app/api/harness/gates/route";
import { parseModeIntentRelayResponse } from "@/cli/harness-mode-intents";
import { notifyPendingGate } from "@/server/harness-gate-notify";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-s3-r1-ctrl-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const PROJECT_ID = `${PREFIX}-hp`;
const GATE_ROW_ID = `${PREFIX}-gate-row`;

let deviceBearer = "";
let privatePem = "";
const HEAD_SHA = "a".repeat(40);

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

describe.skipIf(!DB_URL)("S3-R1 control plane races, validation, and relay probes", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    const { privateKey } = generateKeyPairSync("ed25519");
    privatePem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privatePem;

    mocks.auth.mockResolvedValue({
      user: { id: USER_ID, email: `${PREFIX}@example.test`, name: "S3 R1 Ctrl" }
    });

    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.user.create({
      data: { id: USER_ID, email: `${PREFIX}@example.test`, name: "S3 R1 Ctrl" }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "Trusted Device Name",
        hostname: "trusted-host",
        platform: "darwin",
        metadata: { trusted: true },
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
        name: "S3 R1 Ctrl Project",
        status: "building",
        batch: "BL-CTRL-01",
        headSha: HEAD_SHA,
        reportedAt: new Date()
      }
    });
    await prisma.harnessGate.create({
      data: {
        id: GATE_ROW_ID,
        userId: USER_ID,
        harnessProjectId: PROJECT_ID,
        gateId: `${PREFIX}-gate-1`,
        kind: "phase_advance",
        batch: "BL-CTRL-01",
        fromStatus: "verifying",
        toStatus: "done",
        detail: "Probe gate",
        raisedAt: new Date("2026-12-06T10:00:00.000Z"),
        raisedBy: "evaluator"
      }
    });
  });

  afterAll(async () => {
    delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("reproduces S3-R1-02: concurrent POST /api/harness/mode-intents triggers unhandled P2034 (no retrySerializableTransaction)", async () => {
    // Seed an active intent so both concurrent Serializable transactions scan & update the same row.
    const seedRes = await modeIntentsPOST(makeModeIntentPostRequest());
    expect(seedRes.status).toBe(201);

    // Fire parallel issuances against the same project; without retrySerializableTransaction,
    // Postgres 40001 / Prisma P2034 escapes as an unhandled rejection (HTTP 500).
    const results = await Promise.allSettled([
      modeIntentsPOST(makeModeIntentPostRequest()),
      modeIntentsPOST(makeModeIntentPostRequest()),
      modeIntentsPOST(makeModeIntentPostRequest()),
      modeIntentsPOST(makeModeIntentPostRequest())
    ]);

    const rejectedP2034 = results.filter(
      (r): r is PromiseRejectedResult =>
        r.status === "rejected" &&
        r.reason instanceof Prisma.PrismaClientKnownRequestError &&
        r.reason.code === "P2034"
    );
    expect(rejectedP2034.length).toBeGreaterThanOrEqual(1);
  });

  it("reproduces S3-R1-04: heartbeat overwrites Device metadata from rejected stale daemon and crashes on invalid queueDepth", async () => {
    // Part A: Stale daemon (below accepted release/feature) gets accepted:false, yet overwrites Device identity fields.
    const staleRes = await heartbeatPOST(
      new Request("http://localhost/api/devices/heartbeat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${deviceBearer}`
        },
        body: JSON.stringify({
          device: {
            id: DEVICE_ID,
            name: "Stale Overwritten Name",
            hostname: "stale-host",
            platform: "win32",
            metadata: { staleOverwrite: true },
            diagnostics: {
              agentReleaseVersion: "1.0.0",
              agentFeatureVersion: 3,
              queueDepth: 99
            }
          }
        })
      }) as never
    );
    expect(staleRes.status).toBe(200);
    const staleBody = (await staleRes.json()) as { accepted: boolean };
    expect(staleBody.accepted).toBe(false);

    const deviceRow = await prisma.device.findUniqueOrThrow({ where: { id: DEVICE_ID } });
    expect(deviceRow.name).toBe("Stale Overwritten Name");
    expect(deviceRow.hostname).toBe("stale-host");
    expect(deviceRow.platform).toBe("win32");
    expect(deviceRow.metadata).toEqual({ staleOverwrite: true });

    // Part B: Out-of-range queueDepth (1e20) or NUL byte in hostname passes validation and crashes Prisma instead of 400.
    await expect(
      heartbeatPOST(
        new Request("http://localhost/api/devices/heartbeat", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${deviceBearer}`
          },
          body: JSON.stringify({
            device: {
              id: DEVICE_ID,
              name: "Trusted Device Name",
              hostname: "bad\u0000host",
              diagnostics: {
                agentReleaseVersion: CURRENT_AGENT_RELEASE_VERSION,
                agentFeatureVersion: AGENT_FEATURE_VERSION,
                queueDepth: 1e20
              }
            }
          })
        }) as never
      )
    ).rejects.toThrow();
  });

  it("reproduces S3-R1-05: POST /api/harness/gates crashes with TypeError on non-string id/note and signs unbounded note", async () => {
    await expect(
      gatesPOST(
        new Request("http://localhost/api/harness/gates", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: 12345, action: "approve" })
        }) as never
      )
    ).rejects.toThrow(TypeError);

    // Unbounded 200KB note is accepted, signed, and stored without any payload or field limit.
    const hugeNote = "N".repeat(200_000);
    const res = await gatesPOST(
      new Request("http://localhost/api/harness/gates", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: GATE_ROW_ID, action: "approve", note: hugeNote })
      }) as never
    );
    expect(res.status).toBe(200);
    const stored = await prisma.harnessGate.findUniqueOrThrow({ where: { id: GATE_ROW_ID } });
    expect(stored.decisionNote).toHaveLength(200_000);
  });

  it("reproduces S3-R1-07: GET /api/harness/mode-intents/relay exceeds 64KB Agent ceiling while flipping 50 rows to relayed", async () => {
    // Create 50 projects with 50 issued intents whose combined serialized JSON exceeds 64KB.
    const largeWakeIntervals = Object.fromEntries(
      Array.from({ length: 30 }, (_, k) => [`phase_stage_${String(k).padStart(2, "0")}_${"x".repeat(20)}`, 60])
    );
    const projectIds: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const hpId = `${PREFIX}-hp-relay-${i}`;
      projectIds.push(hpId);
      await prisma.harnessProject.create({
        data: {
          id: hpId,
          userId: USER_ID,
          deviceId: DEVICE_ID,
          repoKey: `github.com/probe/${PREFIX}-relay-${i}`,
          name: `Relay ${i}`,
          headSha: HEAD_SHA,
          reportedAt: new Date()
        }
      });
      await prisma.harnessModeIntent.create({
        data: {
          userId: USER_ID,
          harnessProjectId: hpId,
          intentId: `${PREFIX}-intent-${i}`,
          status: "issued",
          issuedBy: "probe@example.test",
          issuedAt: new Date("2026-12-06T12:00:00.000Z"),
          intentExpiresAt: new Date("2030-01-01T00:00:00.000Z"),
          signature: "A".repeat(88),
          payload: {
            intent_id: `${PREFIX}-intent-${i}`,
            repo_key: `github.com/probe/${PREFIX}-relay-${i}`,
            expected_head_sha: HEAD_SHA,
            desired: {
              execution: { profile: "fast", role_bindings: null },
              autonomy: {
                enabled: true,
                expires_at: "2030-01-01T00:00:00.000Z",
                auto_cross: ["A"],
                budget: { max_tokens: 10000, max_cost_usd: 10, max_wakes: 5, max_fix_rounds: 2 },
                wake_interval_s: largeWakeIntervals
              }
            },
            issued_by: "probe@example.test",
            issued_at: "2026-12-06T12:00:00.000Z",
            intent_expires_at: "2030-01-01T00:00:00.000Z"
          }
        }
      });
    }

    const relayRes = await relayGET(
      new Request("http://localhost/api/harness/mode-intents/relay", {
        headers: {
          authorization: `Bearer ${deviceBearer}`,
          [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
          [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
        }
      }) as never
    );
    expect(relayRes.status).toBe(200);
    const rawBody = await relayRes.text();
    const bodyBytes = Buffer.byteLength(rawBody, "utf8");
    expect(bodyBytes).toBeGreaterThan(64 * 1024);

    // Server already mutated all 50 intents to "relayed", while Agent parser rejects the payload.
    const relayedCount = await prisma.harnessModeIntent.count({
      where: { harnessProjectId: { in: projectIds }, status: "relayed" }
    });
    expect(relayedCount).toBe(50);
    expect(() => parseModeIntentRelayResponse(rawBody)).toThrow("relay_response_too_large");
  });

  it("reproduces S3-R1-08: notifyPendingGate swallows Resend HTTP 500 error with zero logging", async () => {
    const notifyGateId = `${PREFIX}-gate-notify`;
    await prisma.harnessGate.create({
      data: {
        id: `${PREFIX}-gate-notify-row`,
        userId: USER_ID,
        harnessProjectId: PROJECT_ID,
        gateId: notifyGateId,
        kind: "phase_advance",
        batch: "BL-CTRL-01",
        detail: "Notify error probe",
        raisedAt: new Date("2026-12-06T12:00:00.000Z"),
        raisedBy: "evaluator"
      }
    });

    vi.stubEnv("AUTH_RESEND_KEY", "re_probe_key");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(
        notifyPendingGate({
          userId: USER_ID,
          harnessProjectId: PROJECT_ID,
          gateId: notifyGateId,
          requestOrigin: "https://console.example.test"
        })
      ).resolves.toBeUndefined();

      expect(errSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      const gate = await prisma.harnessGate.findUniqueOrThrow({ where: { id: `${PREFIX}-gate-notify-row` } });
      expect(gate.notifiedAt).toBeNull();
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
