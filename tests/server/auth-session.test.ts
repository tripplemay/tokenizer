import { beforeEach, describe, expect, it, vi } from "vitest";
import { shapeClientSession } from "@/shared/auth-session-shape";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  redirect: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`);
  }),
  cacheStore: new Map<unknown, unknown>()
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    cache: <T extends (...args: never[]) => unknown>(fn: T): T => {
      return ((...args: never[]) => {
        if (mocks.cacheStore.has(fn)) {
          return mocks.cacheStore.get(fn);
        }
        const value = fn(...args);
        mocks.cacheStore.set(fn, value);
        return value;
      }) as T;
    }
  };
});

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

const {
  getRequestSession,
  getCurrentTenantId,
  requireSession,
  requireAdmin,
  getSessionOrNull
} = await import("@/server/auth-session");

describe("shapeClientSession", () => {
  it("strips database sessionToken and internal User columns while keeping whitelisted fields", () => {
    const rawDbSession = {
      id: "sess_row_1",
      sessionToken: "secret-db-session-token-must-never-leak",
      userId: "user_1",
      expires: new Date("2027-01-05T06:19:48.734Z")
    };
    const rawDbUser = {
      id: "user_1",
      email: "admin@example.com",
      name: "Alice",
      image: "https://example.com/a.png",
      role: "admin",
      emailVerified: new Date("2026-01-01T00:00:00Z"),
      quotaTier: "pro",
      timezone: "Asia/Shanghai",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z")
    };

    const shaped = shapeClientSession(rawDbSession, rawDbUser);

    expect(shaped).toEqual({
      expires: "2027-01-05T06:19:48.734Z",
      user: {
        id: "user_1",
        email: "admin@example.com",
        name: "Alice",
        image: "https://example.com/a.png",
        role: "admin"
      }
    });
    expect(Object.keys(shaped)).toEqual(["expires", "user"]);
    expect(Object.keys(shaped.user)).toEqual(["id", "email", "name", "image", "role"]);
    expect(JSON.stringify(shaped)).not.toContain("sessionToken");
    expect(JSON.stringify(shaped)).not.toContain("secret-db-session-token-must-never-leak");
    expect(JSON.stringify(shaped)).not.toContain("quotaTier");
    expect(JSON.stringify(shaped)).not.toContain("emailVerified");
  });

  it("preserves string expires and defaults missing role and nullable fields", () => {
    const shaped = shapeClientSession(
      { expires: "2027-02-01T00:00:00.000Z" },
      { id: "user_2" }
    );

    expect(shaped).toEqual({
      expires: "2027-02-01T00:00:00.000Z",
      user: {
        id: "user_2",
        email: null,
        name: null,
        image: null,
        role: "user"
      }
    });
  });
});

describe("getRequestSession deduplication", () => {
  beforeEach(() => {
    mocks.cacheStore.clear();
    mocks.auth.mockReset();
    mocks.redirect.mockClear();
  });

  it("calls auth() only once across multiple request-scoped helpers in one render", async () => {
    const session = {
      expires: "2027-01-05T06:19:48.734Z",
      user: { id: "user_1", email: "a@b.com", name: null, image: null, role: "admin" }
    };
    mocks.auth.mockResolvedValue(session);

    const [s1, s2, tenantId, required, admin] = await Promise.all([
      getRequestSession(),
      getSessionOrNull(),
      getCurrentTenantId(),
      requireSession(),
      requireAdmin()
    ]);

    expect(mocks.auth).toHaveBeenCalledTimes(1);
    expect(s1).toBe(session);
    expect(s2).toBe(session);
    expect(tenantId).toBe("user_1");
    expect(required).toBe(session);
    expect(admin).toBe(session);
  });

  it("redirects unauthenticated callers to /login and non-admins on requireAdmin to /", async () => {
    mocks.auth.mockResolvedValue(null);
    await expect(requireSession("/models/claude?from=1")).rejects.toThrow(
      "REDIRECT:/login?callbackUrl=%2Fmodels%2Fclaude%3Ffrom%3D1"
    );

    mocks.cacheStore.clear();
    await expect(requireSession("https://evil.example")).rejects.toThrow("REDIRECT:/login");

    mocks.cacheStore.clear();
    await expect(requireAdmin("/admin/pricing")).rejects.toThrow(
      "REDIRECT:/login?callbackUrl=%2Fadmin%2Fpricing"
    );

    mocks.cacheStore.clear();
    mocks.auth.mockResolvedValue({
      expires: "2027-01-05T06:19:48.734Z",
      user: { id: "user_2", email: "u@b.com", name: null, image: null, role: "user" }
    });
    await expect(requireAdmin("/admin/pricing")).rejects.toThrow("REDIRECT:/");
    expect(mocks.auth).toHaveBeenCalledTimes(4);
  });
});
