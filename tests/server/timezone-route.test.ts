import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  cookies: vi.fn()
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/server/db", () => ({
  prisma: {
    user: {
      findUnique: mocks.findUnique,
      updateMany: mocks.updateMany
    }
  }
}));

import { GET, PATCH } from "../../app/api/me/timezone/route";

describe("/api/me/timezone", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "user-1" } });
    mocks.findUnique.mockResolvedValue({ timezone: "Asia/Shanghai", timezoneMode: "auto" });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.cookies.mockResolvedValue({ get: () => undefined });
  });

  it("GET returns 401 when unauthenticated and returns effective preference when authenticated", async () => {
    mocks.auth.mockResolvedValueOnce(null);
    expect((await GET()).status).toBe(401);

    mocks.cookies.mockResolvedValueOnce({
      get: (name: string) => (name === "tokenizer_tz" ? { value: "America/Los_Angeles" } : undefined)
    });
    const res = await GET();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      timezone: "America/Los_Angeles",
      storedTimezone: "Asia/Shanghai",
      mode: "auto"
    });
  });

  it("PATCH rejects invalid timezone or mode with 400", async () => {
    const badTz = await PATCH(
      new Request("http://localhost/api/me/timezone", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timezone: "+08:00" })
      }) as never
    );
    expect(badTz.status).toBe(400);

    const badMode = await PATCH(
      new Request("http://localhost/api/me/timezone", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timezone: "UTC", mode: "locked" })
      }) as never
    );
    expect(badMode.status).toBe(400);
  });

  it("PATCH ignores auto-sync (omitted mode) when user has pinned manual mode", async () => {
    mocks.findUnique.mockResolvedValueOnce({ timezone: "Europe/London", timezoneMode: "manual" });
    const res = await PATCH(
      new Request("http://localhost/api/me/timezone", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timezone: "America/New_York" })
      }) as never
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      timezone: "Europe/London",
      mode: "manual",
      ignored: true
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie().join("; ")).toContain("tokenizer_tz=Europe%2FLondon");
  });

  it("PATCH persists explicit manual mode and canonicalizes legacy alias with cookies", async () => {
    const res = await PATCH(
      new Request("http://localhost/api/me/timezone", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timezone: "Asia/Calcutta", mode: "manual" })
      }) as never
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      timezone: "Asia/Kolkata",
      mode: "manual"
    });
    const setCookies = res.headers.getSetCookie().join("; ");
    expect(setCookies).toContain("tokenizer_tz=Asia%2FKolkata");
    expect(setCookies).toContain("tokenizer_tz_mode=manual");
  });

  it("PATCH re-reads uncached DB state on TOCTOU race where manual mode was pinned concurrently", async () => {
    mocks.findUnique
      .mockResolvedValueOnce({ timezone: "Asia/Shanghai", timezoneMode: "auto" })
      .mockResolvedValueOnce({ timezone: "Europe/Berlin", timezoneMode: "manual" });
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });

    const res = await PATCH(
      new Request("http://localhost/api/me/timezone", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timezone: "America/Los_Angeles" })
      }) as never
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      timezone: "Europe/Berlin",
      mode: "manual",
      ignored: true
    });
    const setCookies = res.headers.getSetCookie().join("; ");
    expect(setCookies).toContain("tokenizer_tz=Europe%2FBerlin");
    expect(setCookies).toContain("tokenizer_tz_mode=manual");
  });
});
