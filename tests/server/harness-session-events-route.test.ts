import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { LIVE_RETENTION_DAYS, MAX_LIVE_RING_BUFFER } from "@/shared/harness-live";
import {
  HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER,
  HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER
} from "@/shared/harness-relay-identity";
import { parseSessionEventsPayload, persistHarnessSessionEvents } from "@/server/harness-session-events";

type StoredRow = {
  id: string;
  userId: string;
  harnessProjectId: string;
  seq: bigint;
  kind: string;
  batch: string | null;
  feature: string | null;
  fromValue: string | null;
  toValue: string | null;
  detail: string | null;
  occurredAt: Date;
};

const mocks = vi.hoisted(() => ({
  authenticateDeviceToken: vi.fn(),
  withHarnessRelayIdentity: vi.fn()
}));

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authenticateDeviceToken,
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
}));

vi.mock("@/server/harness-relay-identity", async () => {
  const actual = await vi.importActual<typeof import("@/server/harness-relay-identity")>(
    "@/server/harness-relay-identity"
  );
  return {
    ...actual,
    withHarnessRelayIdentity: mocks.withHarnessRelayIdentity
  };
});

import { POST } from "../../app/api/harness/session-events/route";

function makeInMemoryTx(projects: Array<{ id: string; userId: string; deviceId: string; repoKey: string; liveSessionAt: Date | null }>) {
  let rows: StoredRow[] = [];
  let seqCounter = 0;

  const tx = {
    harnessProject: {
      findFirst: vi.fn(async ({ where }: { where: { deviceId: string; userId: string; repoKey: string } }) => {
        const hit = projects.find(
          (p) => p.deviceId === where.deviceId && p.userId === where.userId && p.repoKey === where.repoKey
        );
        return hit ? { id: hit.id } : null;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { liveSessionAt: Date } }) => {
        const hit = projects.find((p) => p.id === where.id);
        if (hit) hit.liveSessionAt = data.liveSessionAt;
        return hit;
      })
    },
    harnessSessionEvent: {
      createMany: vi.fn(
        async ({
          data
        }: {
          data: Array<Omit<StoredRow, "id">>;
          skipDuplicates?: boolean;
        }) => {
          let inserted = 0;
          for (const item of data) {
            const exists = rows.some(
              (r) => r.harnessProjectId === item.harnessProjectId && r.seq === item.seq
            );
            if (exists) continue;
            seqCounter += 1;
            rows.push({ id: `ev-${seqCounter}`, ...item });
            inserted += 1;
          }
          return { count: inserted };
        }
      ),
      deleteMany: vi.fn(
        async ({
          where
        }: {
          where: {
            harnessProjectId?: string;
            userId?: string;
            occurredAt?: { lt: Date };
            id?: { in: string[] };
          };
        }) => {
          const before = rows.length;
          rows = rows.filter((r) => {
            if (where.userId && r.userId !== where.userId) return true;
            if (where.harnessProjectId && r.harnessProjectId !== where.harnessProjectId) return true;
            if (where.occurredAt?.lt) return !(r.occurredAt.getTime() < where.occurredAt.lt.getTime());
            if (where.id?.in) return !where.id.in.includes(r.id);
            return false;
          });
          return { count: before - rows.length };
        }
      ),
      findMany: vi.fn(
        async ({
          where,
          skip = 0
        }: {
          where: { harnessProjectId: string; userId: string };
          skip?: number;
        }) => {
          const matching = rows
            .filter((r) => r.harnessProjectId === where.harnessProjectId && r.userId === where.userId)
            .sort((a, b) => (a.seq > b.seq ? -1 : a.seq < b.seq ? 1 : 0));
          return matching.slice(skip).map((r) => ({ id: r.id }));
        }
      )
    }
  };

  return { tx, getRows: () => rows, projects };
}

function makeRequest(body: unknown, opts: { fv?: string; release?: string } = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: "Bearer dtok_valid"
  };
  if (opts.release !== undefined) headers[HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER] = opts.release;
  else headers[HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER] = "1.8.0";
  if (opts.fv !== undefined) headers[HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER] = opts.fv;
  else headers[HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER] = "10";

  return new NextRequest("http://localhost/api/harness/session-events", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

describe("BL-LIVE-SESSION F002: POST /api/harness/session-events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticateDeviceToken.mockResolvedValue({
      id: "tok-1",
      userId: "user-a",
      deviceId: "dev-a"
    });
  });

  it("rejects missing bearer token (401), legacy fv<10 identity (409), unknown fields (400), and >64KB payload (413)", async () => {
    mocks.authenticateDeviceToken.mockResolvedValueOnce(null);
    const unauth = await POST(makeRequest({ projects: [] }));
    expect(unauth.status).toBe(401);

    const oldFv = await POST(makeRequest({ projects: [] }, { fv: "9" }));
    expect(oldFv.status).toBe(409);
    await expect(oldFv.json()).resolves.toMatchObject({ code: "agent_upgrade_required" });

    const missingHeaders = await POST(
      new NextRequest("http://localhost/api/harness/session-events", {
        method: "POST",
        headers: { authorization: "Bearer dtok_valid", "content-type": "application/json" },
        body: JSON.stringify({ projects: [] })
      })
    );
    expect(missingHeaders.status).toBe(409);

    const unknownField = await POST(makeRequest({ projects: [], unexpected: true }));
    expect(unknownField.status).toBe(400);
    await expect(unknownField.json()).resolves.toMatchObject({ code: "unknown_field" });

    const oversized = await POST(makeRequest("x".repeat(70_000)));
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toMatchObject({ code: "payload_too_large" });
  });

  it.each([
    ["private key block", "-----BEGIN EC PRIVATE KEY-----abc"],
    ["bearer header", "Bearer super.secret.jwt"],
    ["stdout channel prefix", "stdout: secret output"],
    ["logs channel prefix", "logs=line"],
    ["github pat", `token ghp_${"a".repeat(24)}`],
    ["github fine-grained pat", "pushed with github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz123456"],
    ["unix path", "leaked /etc/passwd file"],
    ["multiline string", "line1\nline2"],
    ["nul byte string", "hello\u0000world"]
  ])("rejects %s in event.detail with 400 sensitive_summary_data", async (_label, detail) => {
    const res = await POST(
      makeRequest({
        projects: [
          {
            repoKey: "github.com/acme/demo",
            events: [
              {
                seq: 1,
                kind: "head_advance",
                occurredAt: "2026-12-09T06:00:00.000Z",
                detail
              }
            ]
          }
        ]
      })
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: "sensitive_summary_data" });
    expect(mocks.withHarnessRelayIdentity).not.toHaveBeenCalled();
  });

  it("enforces seq idempotency, 200-row ring buffer eviction, 14-day retention, ownership, and keepalive", async () => {
    const tNow = new Date("2026-12-20T00:00:00.000Z");
    const db = makeInMemoryTx([
      { id: "hp-a", userId: "user-a", deviceId: "dev-a", repoKey: "github.com/acme/demo", liveSessionAt: null },
      { id: "hp-b", userId: "user-b", deviceId: "dev-b", repoKey: "github.com/acme/secret", liveSessionAt: null }
    ]);

    // Keepalive empty events updates liveSessionAt cleanly & skips cross-tenant repoKey
    const keepalivePayload = parseSessionEventsPayload({
      projects: [
        { repoKey: "github.com/acme/demo", events: [] },
        { repoKey: "github.com/acme/secret", events: [] }
      ]
    });
    const kaRes = await persistHarnessSessionEvents(db.tx as never, { userId: "user-a", deviceId: "dev-a" }, keepalivePayload, tNow);
    expect(kaRes).toEqual({
      acceptedProjects: 1,
      skippedProjects: 1,
      insertedEvents: 0,
      prunedExpired: 0,
      prunedOverflow: 0
    });
    expect(db.projects[0].liveSessionAt).toEqual(tNow);
    expect(db.projects[1].liveSessionAt).toBeNull();

    // Seed an expired row (15 days old) and replay + push 201 fresh events to test both retention & ring buffer
    const expiredAt = new Date(tNow.getTime() - (LIVE_RETENTION_DAYS + 1) * 86_400_000).toISOString();
    await persistHarnessSessionEvents(
      db.tx as never,
      { userId: "user-a", deviceId: "dev-a" },
      parseSessionEventsPayload({
        projects: [
          {
            repoKey: "github.com/acme/demo",
            events: [{ seq: 1, kind: "batch_change", occurredAt: expiredAt }]
          }
        ]
      }),
      new Date(expiredAt)
    );
    expect(db.getRows()).toHaveLength(1);

    // Insert 201 new events across batches of <= 20
    for (let start = 10; start < 211; start += 20) {
      const batchEvents = Array.from({ length: Math.min(20, 211 - start) }, (_, idx) => ({
        seq: start + idx,
        kind: "feature_status_change",
        feature: `F${start + idx}`,
        fromValue: "pending",
        toValue: "completed",
        occurredAt: tNow.toISOString()
      }));
      await persistHarnessSessionEvents(
        db.tx as never,
        { userId: "user-a", deviceId: "dev-a" },
        parseSessionEventsPayload({
          projects: [{ repoKey: "github.com/acme/demo", events: batchEvents }]
        }),
        tNow
      );
    }

    // Replaying the final batch does not duplicate rows
    const dupRes = await persistHarnessSessionEvents(
      db.tx as never,
      { userId: "user-a", deviceId: "dev-a" },
      parseSessionEventsPayload({
        projects: [
          {
            repoKey: "github.com/acme/demo",
            events: [{ seq: 210, kind: "feature_status_change", occurredAt: tNow.toISOString() }]
          }
        ]
      }),
      tNow
    );
    expect(dupRes.insertedEvents).toBe(0);

    const remaining = db.getRows();
    expect(remaining).toHaveLength(MAX_LIVE_RING_BUFFER);
    // Lowest seq (10) and expired row (1) were evicted; seq starts at 11 through 210
    const seqs = remaining.map((r) => Number(r.seq)).sort((a, b) => a - b);
    expect(seqs[0]).toBe(11);
    expect(seqs.at(-1)).toBe(210);
  });
});
