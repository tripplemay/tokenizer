import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    device: { findUnique: vi.fn(), updateMany: vi.fn() },
    deviceToken: { updateMany: vi.fn() },
    harnessProject: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
    harnessGate: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
    harnessModeIntent: { updateMany: vi.fn() },
    harnessDispatchRun: { upsert: vi.fn() },
    harnessTransition: { create: vi.fn() },
    harnessBatchArchive: { upsert: vi.fn() },
    usageEvent: { findUnique: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() }
  };
  return {
    authenticateDeviceToken: vi.fn(),
    notifyPendingGate: vi.fn(),
    tx,
    prisma: {
      project: { findFirst: vi.fn() },
      $transaction: vi.fn(),
      harnessProject: { findFirst: vi.fn(), findMany: vi.fn() }
    }
  };
});

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authenticateDeviceToken,
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 }),
  forbidden: (message: string) => Response.json({ error: message }, { status: 403 })
}));
vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/harness-gate-notify", () => ({ notifyPendingGate: mocks.notifyPendingGate }));

import { POST } from "../../app/api/harness/report/route";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const PREV_RAISED_AT = new Date("2026-12-01T10:00:00.000Z");
const NEWER_RAISED_AT = "2026-12-01T10:01:30.000Z";

function reportWithGate(gateOverrides: Record<string, unknown> = {}) {
  const gate: Record<string, unknown> = {
    id: "gate-phase-advance",
    kind: "phase_advance",
    batch: "BL-PROBE-02",
    from_status: "verifying",
    to_status: "done",
    detail: "Approve batch 2",
    evidence: ["verdict.json"],
    raised_at: NEWER_RAISED_AT,
    raised_by: "autodriver",
    ...gateOverrides
  };
  if (gate.raised_at === undefined) delete gate.raised_at;
  return {
    repoKey: "github.com/acme/tokenizer",
    name: "tokenizer",
    agent: { releaseVersion: "1.7.0", featureVersion: 9 },
    state: {
      status: "verifying",
      batch: "BL-PROBE-02",
      fixRounds: 0,
      completed: 1,
      total: 1,
      headSha: HEAD,
      features: [],
      modes: null
    },
    gate,
    dispatchRuns: []
  };
}

function makeReq(body: unknown) {
  return new Request("http://localhost/api/harness/report", {
    method: "POST",
    headers: { authorization: "Bearer token", "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as never;
}

describe("B-24 re-raised gate decision/relay/notification reset", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticateDeviceToken.mockResolvedValue({ id: "token-1", userId: "user-1", deviceId: "device-1" });
    mocks.prisma.project.findFirst.mockResolvedValue({ id: "usage-project-1" });
    mocks.prisma.harnessProject.findMany.mockResolvedValue([]);
    mocks.tx.deviceToken.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.device.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.device.findUnique.mockResolvedValue({ agentReleaseVersion: "1.7.0", agentFeatureVersion: 9 });
    mocks.tx.harnessProject.findMany.mockResolvedValue([]);
    mocks.tx.harnessProject.findUnique.mockResolvedValue(null);
    mocks.tx.harnessProject.upsert.mockResolvedValue({ id: "hp-1", userId: "user-1", batch: "BL-PROBE-02" });
    mocks.tx.harnessGate.findMany.mockResolvedValue([]);
    mocks.tx.harnessGate.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.harnessGate.upsert.mockResolvedValue({});
    mocks.prisma.$transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => unknown) => callback(mocks.tx));
  });

  it("resets decisionSig, relayedAt, and notifiedAt when a relayed-but-unconsumed gate is re-raised with a newer raised_at", async () => {
    mocks.tx.harnessGate.findUnique.mockResolvedValue({
      id: "gate-row-1",
      raisedAt: PREV_RAISED_AT,
      relayedAt: new Date("2026-12-01T10:00:30.000Z"),
      consumedAt: null,
      decisionAction: "approve",
      decisionSig: "old-sig"
    });

    const res = await POST(makeReq(reportWithGate()));
    expect(res.status).toBe(200);
    expect(mocks.tx.harnessGate.updateMany).toHaveBeenCalledWith({
      where: { id: "gate-row-1", harnessProjectId: "hp-1", userId: "user-1" },
      data: expect.objectContaining({
        decisionAction: null,
        decisionBy: null,
        decisionAt: null,
        decisionNote: null,
        decisionOnce: true,
        decisionSig: null,
        relayedAt: null,
        consumedAt: null,
        notifiedAt: null,
        batch: "BL-PROBE-02"
      })
    });
    expect(mocks.tx.harnessGate.upsert).not.toHaveBeenCalled();
  });

  it("resets decision fields even if decisionAction is set before relay when raised_at advances", async () => {
    mocks.tx.harnessGate.findUnique.mockResolvedValue({
      id: "gate-row-1",
      raisedAt: PREV_RAISED_AT,
      relayedAt: null,
      consumedAt: null,
      decisionAction: "reject",
      decisionSig: "old-sig"
    });

    const res = await POST(makeReq(reportWithGate()));
    expect(res.status).toBe(200);
    expect(mocks.tx.harnessGate.updateMany).toHaveBeenCalledWith({
      where: { id: "gate-row-1", harnessProjectId: "hp-1", userId: "user-1" },
      data: expect.objectContaining({
        decisionAction: null,
        decisionSig: null,
        relayedAt: null,
        notifiedAt: null
      })
    });
    expect(mocks.tx.harnessGate.upsert).not.toHaveBeenCalled();
  });

  it("preserves existing approval when the same gate is re-reported with identical raised_at", async () => {
    mocks.tx.harnessGate.findUnique.mockResolvedValue({
      id: "gate-row-1",
      raisedAt: PREV_RAISED_AT,
      relayedAt: new Date("2026-12-01T10:00:30.000Z"),
      consumedAt: null,
      decisionAction: "approve",
      decisionSig: "old-sig"
    });

    const res = await POST(makeReq(reportWithGate({ raised_at: PREV_RAISED_AT.toISOString() })));
    expect(res.status).toBe(200);
    expect(mocks.tx.harnessGate.updateMany).not.toHaveBeenCalled();
    expect(mocks.tx.harnessGate.upsert).toHaveBeenCalledTimes(1);
  });

  it("preserves existing approval when raised_at is omitted (null) on a relayed/decided unconsumed gate", async () => {
    mocks.tx.harnessGate.findUnique.mockResolvedValue({
      id: "gate-row-1",
      raisedAt: PREV_RAISED_AT,
      relayedAt: new Date("2026-12-01T10:00:30.000Z"),
      consumedAt: null,
      decisionAction: "approve",
      decisionSig: "old-sig"
    });

    const res = await POST(makeReq(reportWithGate({ raised_at: undefined })));
    expect(res.status).toBe(200);
    expect(mocks.tx.harnessGate.updateMany).not.toHaveBeenCalled();
    expect(mocks.tx.harnessGate.upsert).toHaveBeenCalledTimes(1);
  });
});
