import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticateDeviceToken: vi.fn(),
  updateTimezone: vi.fn(),
  detectAndTrackUnpricedModels: vi.fn(),
  maybeTriggerPriceLookup: vi.fn(),
  prisma: {
    device: { upsert: vi.fn() },
    deviceToken: { update: vi.fn() },
    project: { findFirst: vi.fn(), create: vi.fn(), upsert: vi.fn() },
    usageEvent: { createMany: vi.fn() }
  }
}));

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authenticateDeviceToken,
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 }),
  forbidden: (message: string) => Response.json({ error: message }, { status: 403 })
}));
vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/timezone", () => ({ updateUserTimezoneIfValid: mocks.updateTimezone }));
vi.mock("@/server/pricing/detect", () => ({ detectAndTrackUnpricedModels: mocks.detectAndTrackUnpricedModels }));
vi.mock("@/server/pricing/trigger", () => ({ maybeTriggerPriceLookup: mocks.maybeTriggerPriceLookup }));

import { POST } from "../../app/api/usage/events/batch/route";

function request() {
  return new Request("http://localhost/api/usage/events/batch", {
    method: "POST",
    headers: { authorization: "Bearer token", "content-type": "application/json" },
    body: JSON.stringify({
      device: {
        id: "device-1",
        name: `Desk\u0000agent${"x".repeat(300)}`
      },
      events: [
        {
          source: `kimicode\u0001${"x".repeat(200)}`,
          sourceEventId: "event-1",
          model: "new-model",
          occurredAt: "2026-08-10T00:00:00.000Z",
          inputTokens: 2,
          outputTokens: 3
        }
      ]
    })
  }) as never;
}

describe("usage batch hot-path input cleaning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticateDeviceToken.mockResolvedValue({ id: "token-1", userId: "user-1", deviceId: "device-1" });
    mocks.prisma.device.upsert.mockResolvedValue({ id: "device-1" });
    mocks.prisma.deviceToken.update.mockResolvedValue({});
    mocks.prisma.project.findFirst.mockResolvedValue(null);
    mocks.prisma.project.create.mockResolvedValue({ id: "project-1" });
    mocks.prisma.usageEvent.createMany.mockImplementation(({ data }: { data: unknown[] }) =>
      Promise.resolve({ count: data.length })
    );
    mocks.detectAndTrackUnpricedModels.mockResolvedValue([]);
  });

  it("accepts a poison batch and stores bounded device/source values", async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    const deviceWrite = mocks.prisma.device.upsert.mock.calls[0][0];
    const eventRows = mocks.prisma.usageEvent.createMany.mock.calls[0][0].data;
    expect(deviceWrite.update.name).toBe(`Deskagent${"x".repeat(191)}`);
    expect(deviceWrite.update.name).toHaveLength(200);
    expect(eventRows[0].source).toBe(`kimicode${"x".repeat(92)}`);
    expect(eventRows[0].source).toHaveLength(100);
    expect(eventRows[0].source).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
  });

  it("returns 400 on malformed JSON or missing required device/events fields", async () => {
    const badJson = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: "{not-json"
    }) as never;
    expect((await POST(badJson)).status).toBe(400);

    const badEvents = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({ device: { id: "device-1", name: "ok" }, events: "not-an-array" })
    }) as never;
    expect((await POST(badEvents)).status).toBe(400);
  });

  it("isolates invalid rows, clamps costUsd/tokens, and strips NUL bytes from keys, device fields, repoKey, and model", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.prisma.project.upsert.mockResolvedValue({ id: "project-git" });

    const req = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({
        device: {
          id: "device-1",
          name: "My Mac",
          hostname: "host\u0000name",
          platform: "darwin\u0000arm64",
          metadata: { ["k\u00001"]: "v\u00001" }
        },
        events: [
          {
            source: "claude-code",
            sourceEventId: "evt-invalid-date",
            occurredAt: "not-a-date",
            inputTokens: 10,
            outputTokens: 5
          },
          {
            source: "claude-code",
            sourceEventId: 12345,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5
          },
          {
            source: "opencode",
            sourceEventId: "evt-valid",
            occurredAt: "2026-12-01T00:00:00.000Z",
            repoKey: "github.com/acme/re\u0000po",
            model: 999,
            inputTokens: 1_500_000_000,
            outputTokens: 1_500_000_000,
            costUsd: "NaN",
            rawJson: { ["nested\u0000key"]: "val\u0000ue" }
          },
          {
            source: "opencode",
            sourceEventId: "evt-cost-overflow",
            occurredAt: "2026-12-01T00:00:01.000Z",
            model: "new\u0000-model",
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 1e10
          }
        ]
      })
    }) as never;

    const response = await POST(req);
    warnSpy.mockRestore();

    expect(response.status).toBe(200);
    const body = (await response.json()) as { inserted: number; rejected: number; received: number };
    expect(body).toMatchObject({ inserted: 2, rejected: 2, received: 4 });

    const deviceWrite = mocks.prisma.device.upsert.mock.calls[0][0];
    expect(deviceWrite.update.hostname).toBe("hostname");
    expect(deviceWrite.update.platform).toBe("darwinarm64");
    expect(deviceWrite.update.metadata).toEqual({ k1: "v1" });

    const projectCall = mocks.prisma.project.upsert.mock.calls[0][0];
    expect(projectCall.where).toEqual({ userId_repoKey: { userId: "user-1", repoKey: "github.com/acme/repo" } });

    const rows = mocks.prisma.usageEvent.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(2);
    expect(rows[0].totalTokens).toBe(2_147_483_647);
    expect(rows[0].costUsd).toBeNull();
    expect(rows[0].model).toBeNull();
    expect(rows[0].rawJson).toEqual({ nestedkey: "value" });
    expect(rows[1].costUsd).toBeNull();

    expect(mocks.detectAndTrackUnpricedModels).toHaveBeenCalledWith([null, "new-model"]);
  });

  it("ignores legacy timezone field and rejects naive occurredAt without calling updateUserTimezoneIfValid", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({
        timezone: "America/Los_Angeles",
        device: { id: "device-1", name: "My Mac" },
        events: [
          {
            source: "claude-code",
            sourceEventId: "evt-naive",
            occurredAt: "2026-08-10T01:00:00",
            inputTokens: 1,
            outputTokens: 1
          },
          {
            source: "claude-code",
            sourceEventId: "evt-offset",
            occurredAt: "2026-08-10T09:00:00+08:00",
            inputTokens: 1,
            outputTokens: 1
          }
        ]
      })
    }) as never;
    const response = await POST(req);
    warnSpy.mockRestore();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ inserted: 1, rejected: 1, received: 2 });
    expect(mocks.updateTimezone).not.toHaveBeenCalled();
    const rows = mocks.prisma.usageEvent.createMany.mock.calls[0][0].data;
    expect(rows[0].occurredAt.toISOString()).toBe("2026-08-10T01:00:00.000Z");
  });
});
