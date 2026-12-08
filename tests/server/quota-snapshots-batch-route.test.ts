import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_QUOTA_BATCH_SNAPSHOTS, MAX_QUOTA_RAW_JSON_BYTES } from "@/shared/quota-batch";

const mocks = vi.hoisted(() => ({
  authenticateDeviceToken: vi.fn(),
  createMany: vi.fn(),
  invalidateUserQuotaCache: vi.fn(),
}));

vi.mock("@/server/auth", () => ({
  authenticateDeviceToken: mocks.authenticateDeviceToken,
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 }),
  forbidden: (message: string) => Response.json({ error: message }, { status: 403 }),
}));

vi.mock("@/server/db", () => ({
  prisma: {
    quotaSnapshot: {
      createMany: mocks.createMany,
    },
  },
}));

vi.mock("@/server/fresh-cache", () => ({
  invalidateUserQuotaCache: mocks.invalidateUserQuotaCache,
}));

import { POST } from "../../app/api/quota/snapshots/batch/route";

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/quota/snapshots/batch", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tok" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/quota/snapshots/batch validation (F-38)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticateDeviceToken.mockResolvedValue({ userId: "user-1", deviceId: "dev-1" });
    mocks.createMany.mockResolvedValue({ count: 1 });
  });

  it("returns 401 without valid device token and 403 on mismatched device.id", async () => {
    mocks.authenticateDeviceToken.mockResolvedValueOnce(null);
    const r401 = await POST(makeRequest({ snapshots: [] }));
    expect(r401.status).toBe(401);

    const r403 = await POST(makeRequest({ device: { id: "other-dev" }, snapshots: [] }));
    expect(r403.status).toBe(403);
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it("accepts valid Kimi Code 4 rate windows + booster_wallet and invalidates user cache", async () => {
    const snapshots = [
      {
        provider: "kimi-code",
        accountKey: "kimi-user-42",
        windowKey: "limit_5h",
        utilization: 0.12,
        unit: "percent",
        resetsAt: "2026-12-08T18:00:00.000Z",
        rawJson: { limit_window_seconds: 18000, used_ratio: 0.12 },
      },
      {
        provider: "kimi-code",
        accountKey: "kimi-user-42",
        windowKey: "limit_month_code",
        utilization: 0.56,
        unit: "percent",
        resetsAt: "2027-01-01T00:00:00.000Z",
        rawJson: { limit_window_seconds: 2592000, used_ratio: 0.56 },
      },
      {
        provider: "kimi-code",
        accountKey: "kimi-user-42",
        windowKey: "booster_wallet",
        utilization: 0.35,
        usedRaw: 175,
        limitRaw: 500,
        unit: "cents",
        rawJson: { balanceCents: 325, totalCents: 500, currency: "USD" },
      },
    ];
    mocks.createMany.mockResolvedValueOnce({ count: 3 });

    const res = await POST(makeRequest({ device: { id: "dev-1" }, snapshots }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: 3, inserted: 3 });
    expect(mocks.createMany).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateUserQuotaCache).toHaveBeenCalledWith("user-1");

    const emptyRes = await POST(makeRequest({ snapshots: [] }));
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ received: 0, inserted: 0 });
    expect(mocks.invalidateUserQuotaCache).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["malformed JSON", "{bad json"],
    ["array root", []],
    ["missing snapshots", {}],
    [
      "batch size > MAX_QUOTA_BATCH_SNAPSHOTS",
      {
        snapshots: Array.from({ length: MAX_QUOTA_BATCH_SNAPSHOTS + 1 }, (_, i) => ({
          provider: "kimi-code",
          accountKey: "acct-1",
          windowKey: `w-${i}`,
          utilization: 0.1,
        })),
      },
    ],
    [
      "utilization > 1 (e.g. 100)",
      { snapshots: [{ provider: "codex-chatgpt", accountKey: "acct-1", windowKey: "rate_limit_primary", utilization: 100 }] },
    ],
    [
      "utilization < 0",
      { snapshots: [{ provider: "codex-chatgpt", accountKey: "acct-1", windowKey: "rate_limit_primary", utilization: -0.01 }] },
    ],
    [
      "negative usedRaw",
      { snapshots: [{ provider: "kimi-code", accountKey: "acct-1", windowKey: "booster_wallet", usedRaw: -1 }] },
    ],
    [
      "unsafe integer limitRaw",
      {
        snapshots: [
          {
            provider: "kimi-code",
            accountKey: "acct-1",
            windowKey: "booster_wallet",
            limitRaw: Number.MAX_SAFE_INTEGER + 1000,
          },
        ],
      },
    ],
    [
      "invalid resetsAt date",
      { snapshots: [{ provider: "kimi-code", accountKey: "acct-1", windowKey: "limit_5h", resetsAt: "not-a-date" }] },
    ],
    [
      "control character in provider",
      { snapshots: [{ provider: "kimi\u0007code", accountKey: "acct-1", windowKey: "limit_5h" }] },
    ],
    [
      "overlong accountKey",
      { snapshots: [{ provider: "kimi-code", accountKey: "a".repeat(129), windowKey: "limit_5h" }] },
    ],
    [
      "overlong unit",
      { snapshots: [{ provider: "kimi-code", accountKey: "acct-1", windowKey: "limit_5h", unit: "u".repeat(33) }] },
    ],
    [
      "oversized rawJson",
      {
        snapshots: [
          {
            provider: "kimi-code",
            accountKey: "acct-1",
            windowKey: "limit_5h",
            rawJson: { blob: "x".repeat(MAX_QUOTA_RAW_JSON_BYTES + 100) },
          },
        ],
      },
    ],
  ])("returns 400 and skips DB write for %s", async (_label, payload) => {
    const res = await POST(makeRequest(payload));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(typeof body.error).toBe("string");
    expect(mocks.createMany).not.toHaveBeenCalled();
    expect(mocks.invalidateUserQuotaCache).not.toHaveBeenCalled();
  });
});
