import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateModelPricesCache,
  invalidateUserDevicesCache,
  invalidateUserQuotaCache,
  invalidateUserUsageCache,
  resetFreshCacheStore
} from "@/server/fresh-cache";

const mocks = vi.hoisted(() => ({
  auth: vi.fn()
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));

import { GET } from "../../app/api/dashboard/version/route";

describe("GET /api/dashboard/version (F003)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFreshCacheStore();
  });

  it("returns 401 with no-store Cache-Control when unauthenticated", async () => {
    mocks.auth.mockResolvedValueOnce(null);
    const res = await GET();
    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });

  it("returns tenant-scoped epoch version (0 DB queries) that advances on every domain invalidation", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user-a" } });
    const res1 = await GET();
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    const { version: v1 } = (await res1.json()) as { version: string };

    invalidateUserUsageCache("user-b");
    const resSame = await GET();
    expect(((await resSame.json()) as { version: string }).version).toBe(v1);

    invalidateUserUsageCache("user-a");
    const v2 = ((await (await GET()).json()) as { version: string }).version;
    expect(v2).not.toBe(v1);

    invalidateUserDevicesCache("user-a");
    const v3 = ((await (await GET()).json()) as { version: string }).version;
    expect(v3).not.toBe(v2);

    invalidateUserQuotaCache("user-a");
    const v4 = ((await (await GET()).json()) as { version: string }).version;
    expect(v4).not.toBe(v3);

    invalidateModelPricesCache();
    const v5 = ((await (await GET()).json()) as { version: string }).version;
    expect(v5).not.toBe(v4);
  });
});
