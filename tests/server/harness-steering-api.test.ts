import { generateKeyPairSync, createPublicKey, verify as edVerify } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJson } from "@/server/harness-sign";
import {
  parseIssueSteeringBody,
  parseRelaySteeringAckBody,
  validateSignedSteeringEnvelope
} from "@/shared/harness-steering";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

type DirectiveRecord = {
  id: string;
  userId: string;
  harnessProjectId: string;
  directiveId: string;
  kind: string;
  targetBatch: string | null;
  reason: string;
  status: string;
  issuedBy: string;
  payload: Record<string, unknown>;
  signature: string;
  issuedAt: Date;
  expiresAt: Date;
  deliveredAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const state = vi.hoisted(() => {
  const s = {
    userId: "user-1" as string | null,
    deviceToken: { id: "tok-1", userId: "user-1", deviceId: "dev-1" } as { id: string; userId: string; deviceId: string } | null,
    deviceFeatureVersion: 11 as number | null,
    directives: [] as DirectiveRecord[],
    seq: 0,
  };
  const dbOps = {
    harnessProject: {
      findFirst: async (args: { where: { id: string; userId: string } }) => {
        if (args.where.id !== "proj-1" || args.where.userId !== "user-1") return null;
        return {
          id: "proj-1",
          repoKey: "github.com/example/sample",
          device: { userId: "user-1", agentFeatureVersion: s.deviceFeatureVersion },
        };
      },
      findMany: async (args: { where: { deviceId: string; userId: string } }) => {
        if (args.where.deviceId !== "dev-1" || args.where.userId !== "user-1") return [];
        return [{ id: "proj-1", repoKey: "github.com/example/sample" }];
      },
    },
    harnessSteeringDirective: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        const targetId = args.where.directiveId as string;
        const targetUser = args.where.userId as string;
        return s.directives.find((d) => d.directiveId === targetId && d.userId === targetUser) ?? null;
      },
      findMany: async (args: { where: Record<string, unknown> }) => {
        const targetUser = args.where.userId as string;
        const statusFilter = (args.where.status as { in?: string[] } | undefined)?.in;
        return [...s.directives]
          .filter((d) => {
            if (d.userId !== targetUser) return false;
            if (statusFilter && !statusFilter.includes(d.status)) return false;
            const expiresFilter = args.where.expiresAt as { gt?: Date } | undefined;
            if (expiresFilter?.gt && d.expiresAt.getTime() <= expiresFilter.gt.getTime()) return false;
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      },
      create: async (args: { data: Omit<DirectiveRecord, "id" | "deliveredAt" | "revokedAt" | "createdAt" | "updatedAt"> }) => {
        s.seq += 1;
        const now = new Date(Date.now() + s.seq);
        const created: DirectiveRecord = {
          ...args.data,
          id: `row-${s.seq}`,
          deliveredAt: null,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        s.directives.push(created);
        return created;
      },
      updateMany: async (args: { where: Record<string, unknown>; data: Partial<DirectiveRecord> }) => {
        let count = 0;
        const statusIn = args.where.status as { in?: string[] } | string | undefined;
        const expiresLte = (args.where.expiresAt as { lte?: Date } | undefined)?.lte;
        for (const row of s.directives) {
          if (args.where.id && row.id !== args.where.id) continue;
          if (args.where.harnessProjectId && row.harnessProjectId !== args.where.harnessProjectId) continue;
          if (args.where.userId && row.userId !== args.where.userId) continue;
          if (typeof statusIn === "string" && row.status !== statusIn) continue;
          if (typeof statusIn === "object" && statusIn?.in && !statusIn.in.includes(row.status)) continue;
          if (expiresLte && row.expiresAt.getTime() > expiresLte.getTime()) continue;
          Object.assign(row, args.data);
          count += 1;
        }
        return { count };
      },
    },
  };
  return Object.assign(s, { dbOps });
});

vi.mock("@/auth", () => ({
  auth: async () => (state.userId ? { user: { id: state.userId, email: "op@example.com", name: "Operator" } } : null),
}));

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: async () => state.deviceToken,
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 }),
}));

vi.mock("@/server/serializable-transaction", () => ({
  SERIALIZABLE_TX_OPTIONS: {},
  retrySerializableTransaction: async <T>(fn: () => Promise<T>) => fn(),
  isSerializationFailure: () => false,
  serializationConflictResponse: () => Response.json({ error: "conflict" }, { status: 409 }),
}));

vi.mock("@/server/db", () => ({
  prisma: {
    ...state.dbOps,
    $transaction: async <T>(fn: (tx: typeof state.dbOps) => Promise<T>) => fn(state.dbOps),
  },
}));

vi.mock("@/server/harness-relay-identity", () => ({
  parseHarnessRelayAgentIdentity: (request: Request) => {
    const fv = request.headers.get("x-tokenizer-agent-feature-version");
    const rv = request.headers.get("x-tokenizer-agent-release-version");
    if (!fv || !rv) return null;
    return { releaseVersion: rv, featureVersion: Number(fv) };
  },
  withHarnessRelayIdentity: async <T>(
    _token: unknown,
    _identity: unknown,
    fn: (ctx: { tx: typeof state.dbOps; now: Date }) => Promise<T>
  ) => fn({ tx: state.dbOps, now: new Date() }),
}));

import { DELETE, GET, POST } from "../../app/api/harness/steering/route";
import { GET as RELAY_GET, POST as RELAY_POST } from "../../app/api/harness/steering/relay/route";

describe("shared steering validation helpers", () => {
  it("validates issue and relay ack bodies cleanly", () => {
    expect(parseIssueSteeringBody({ projectId: "p1", kind: "pause", reason: "Hold on" }).ok).toBe(true);
    expect(parseIssueSteeringBody({ projectId: "p1", kind: "invalid", reason: "x" }).ok).toBe(false);
    expect(parseIssueSteeringBody({ projectId: "p1", kind: "note", reason: "x", ttlMinutes: 2 }).ok).toBe(false);
    expect(parseRelaySteeringAckBody({ directiveId: "d1", outcome: "delivered" }).ok).toBe(true);
    expect(parseRelaySteeringAckBody({ directiveId: "d1", outcome: "unknown" }).ok).toBe(false);
  });
});

describe("harness steering user & relay APIs", () => {
  beforeEach(() => {
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privatePem;
    state.userId = "user-1";
    state.deviceToken = { id: "tok-1", userId: "user-1", deviceId: "dev-1" };
    state.deviceFeatureVersion = 11;
    state.directives = [];
    state.seq = 0;
  });

  it("gates POST when device fv < 11 and returns 409", async () => {
    state.deviceFeatureVersion = 10;
    const res = await POST(
      new Request("https://example.test/api/harness/steering", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1", kind: "pause", reason: "Wait for review" }),
      })
    );
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("agent_upgrade_required");
  });

  it("issues signed directive, supersedes previous, relays to device, acknowledges, and revokes", async () => {
    const firstRes = await POST(
      new Request("https://example.test/api/harness/steering", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1", kind: "note", reason: "First note", ttlMinutes: 30 }),
      })
    );
    expect(firstRes.status).toBe(201);
    const firstJson = await firstRes.json();
    const firstId = firstJson.directive.directiveId;
    expect(firstJson.directive.signature).toBeUndefined();

    const secondRes = await POST(
      new Request("https://example.test/api/harness/steering", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1", kind: "pause", targetBatch: "BL-STEERING-V1", reason: "暂停确认" }),
      })
    );
    expect(secondRes.status).toBe(201);
    const secondJson = await secondRes.json();
    const activeId = secondJson.directive.directiveId;

    const listRes = await GET(new Request("https://example.test/api/harness/steering?projectId=proj-1"));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.steeringSupported).toBe(true);
    expect(listJson.directives.find((d: { directiveId: string }) => d.directiveId === firstId)?.status).toBe("revoked");
    expect(listJson.directives.find((d: { directiveId: string }) => d.directiveId === activeId)?.status).toBe("pending");

    const relayGetRes = await RELAY_GET(
      new NextRequest("https://example.test/api/harness/steering/relay", {
        headers: {
          "x-tokenizer-agent-feature-version": "11",
          "x-tokenizer-agent-release-version": "1.9.0",
        },
      })
    );
    expect(relayGetRes.status).toBe(200);
    const relayGetJson = await relayGetRes.json();
    expect(relayGetJson.projects).toHaveLength(1);
    const envelope = relayGetJson.projects[0].activeDirective.envelope;
    expect(validateSignedSteeringEnvelope(envelope).ok).toBe(true);
    const { sig, ...signedPayload } = envelope;
    expect(
      edVerify(null, Buffer.from(canonicalJson(signedPayload), "utf8"), createPublicKey(publicPem), Buffer.from(sig, "base64"))
    ).toBe(true);

    const ackRes = await RELAY_POST(
      new NextRequest("https://example.test/api/harness/steering/relay", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tokenizer-agent-feature-version": "11",
          "x-tokenizer-agent-release-version": "1.9.0",
        },
        body: JSON.stringify({ directiveId: activeId, outcome: "delivered" }),
      })
    );
    expect(ackRes.status).toBe(200);
    expect((await ackRes.json()).status).toBe("delivered");

    const delRes = await DELETE(
      new Request(`https://example.test/api/harness/steering?directiveId=${activeId}`, { method: "DELETE" })
    );
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).status).toBe("revoked");

    const afterRevokeRelay = await RELAY_GET(
      new NextRequest("https://example.test/api/harness/steering/relay", {
        headers: {
          "x-tokenizer-agent-feature-version": "11",
          "x-tokenizer-agent-release-version": "1.9.0",
        },
      })
    );
    expect((await afterRevokeRelay.json()).projects[0].activeDirective).toBeNull();
  });

  it("rejects unauthenticated requests", async () => {
    state.userId = null;
    state.deviceToken = null;
    expect((await POST(new Request("https://example.test/api/harness/steering", { method: "POST" }))).status).toBe(401);
    expect((await RELAY_GET(new NextRequest("https://example.test/api/harness/steering/relay"))).status).toBe(401);
  });
});
