/**
 * Independent evaluator probes for BL-HOMEPAGE-FRESHNESS F007.
 * Written directly from F007 acceptance criteria in features.json:
 * - shapeClientSession & NextAuth callbacks.session whitelist stripping
 * - getRequestSession request-scoped deduplication and exported auth helpers
 * - AuthProvider / authProviderKey identity switching, session prop & refetchOnWindowFocus=false
 * - RootLayout / LoginPage SSR session wiring
 * - Navbar loading vs unauthenticated vs authenticated states + prefetch=false policy
 * - SidebarLinks prefetch=false across empty and non-empty route layouts
 * - docker-compose.yml app DATABASE_URL pool params vs migrate service
 */
import * as React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import { shapeClientSession } from "@/shared/auth-session-shape";
import { DEFAULT_TENANT_ID } from "@/server/auth";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  nextAuthConfig: null as null | {
    session?: { strategy?: string };
    callbacks?: {
      session?: (params: { session: Record<string, unknown>; user: Record<string, unknown> }) => unknown;
    };
  },
  redirect: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`);
  }),
  cacheStore: new Map<unknown, unknown>(),
  useSession: vi.fn(),
  signOut: vi.fn(),
  sessionProviderCalls: [] as Array<Record<string, unknown>>,
  linkProps: [] as Array<Record<string, unknown>>,
  navLinkProps: [] as Array<Record<string, unknown>>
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

vi.mock("next-auth", () => ({
  default: (config: NonNullable<typeof mocks.nextAuthConfig>) => {
    mocks.nextAuthConfig = config;
    return {
      handlers: {},
      signIn: vi.fn(),
      signOut: vi.fn(),
      auth: mocks.auth
    };
  }
}));

vi.mock("@auth/prisma-adapter", () => ({
  PrismaAdapter: vi.fn(() => ({}))
}));

vi.mock("next-auth/providers/resend", () => ({
  default: vi.fn(() => ({ id: "resend" }))
}));

vi.mock("@/server/db", () => ({ prisma: {} }));
vi.mock("@/server/auth-secret", () => ({ resolveAuthSecret: () => "eval-secret" }));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
  usePathname: () => "/devices",
  useRouter: () => ({ refresh: vi.fn() })
}));

vi.mock("next-auth/react", () => ({
  useSession: mocks.useSession,
  signOut: mocks.signOut,
  SessionProvider: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
    mocks.sessionProviderCalls.push(props);
    return React.createElement("div", { "data-testid": "session-provider-stub" }, props.children);
  }
}));

vi.mock("next/link", () => ({
  default: (props: Record<string, unknown> & { children?: React.ReactNode; href?: string }) => {
    mocks.linkProps.push(props);
    const { href, prefetch: _prefetch, ...rest } = props;
    return React.createElement("a", { ...rest, href: String(href ?? "") }, props.children);
  }
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "zh-CN"
}));

vi.mock("@/components/locale-switcher", () => ({
  LocaleSwitcher: () => React.createElement("span", null, "ZH")
}));

vi.mock("../../app/_components/pending-gates-badge", () => ({
  PendingGatesBadge: () => null
}));

vi.mock("components/link/NavLink", () => ({
  default: (props: Record<string, unknown> & { children?: React.ReactNode; href?: string }) => {
    mocks.navLinkProps.push(props);
    return React.createElement("a", { href: String(props.href ?? "") }, props.children);
  }
}));

vi.mock("components/icons/DashIcon", () => ({
  default: () => React.createElement("span", null, "icon")
}));

(globalThis as Record<string, unknown>).React = React;

await import("@/auth");
const {
  getRequestSession,
  getSessionOrNull,
  getCurrentTenantId,
  requireSession,
  requireAdmin
} = await import("@/server/auth-session");
const { AuthProvider, authProviderKey } = await import("../../app/session-provider");
const { default: Navbar } = await import("../../src/components/navbar");
const { SidebarLinks } = await import("../../src/components/sidebar/components/Links");

describe("F007 evaluator probe: shapeClientSession & NextAuth callback whitelist", () => {
  it("strips sessionToken and arbitrary internal/extra user fields via strict whitelist", () => {
    const rawSession = {
      id: "db_sess_99",
      sessionToken: "tok_live_secret_987654321",
      userId: "usr_42",
      accessToken: "oauth_secret",
      refreshToken: "refresh_secret",
      expires: new Date("2027-06-15T12:00:00.000Z")
    };
    const rawUser = {
      id: "usr_42",
      email: "eval@example.com",
      name: "Evaluator",
      image: "https://example.com/avatar.png",
      role: "admin",
      passwordHash: "$2b$12$secret",
      sessionToken: "nested_token_secret",
      apiKey: "tk_secret_123",
      quotaTier: "enterprise",
      timezone: "Asia/Shanghai",
      emailVerified: new Date("2026-01-01T00:00:00.000Z"),
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      isSuperAdmin: true,
      extraInternalFlag: "must-be-dropped"
    };

    const shaped = shapeClientSession(rawSession, rawUser);

    expect(Object.keys(shaped)).toEqual(["expires", "user"]);
    expect(Object.keys(shaped.user)).toEqual(["id", "email", "name", "image", "role"]);
    expect(shaped).toEqual({
      expires: "2027-06-15T12:00:00.000Z",
      user: {
        id: "usr_42",
        email: "eval@example.com",
        name: "Evaluator",
        image: "https://example.com/avatar.png",
        role: "admin"
      }
    });

    const serialized = JSON.stringify(shaped);
    for (const forbidden of [
      "sessionToken",
      "tok_live_secret_987654321",
      "nested_token_secret",
      "passwordHash",
      "accessToken",
      "refreshToken",
      "apiKey",
      "quotaTier",
      "timezone",
      "emailVerified",
      "isSuperAdmin",
      "extraInternalFlag",
      "db_sess_99",
      "userId"
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("defaults nullable fields to null and missing role to 'user', and preserves string expires", () => {
    const shaped = shapeClientSession(
      { expires: "2027-08-01T00:00:00.000Z" },
      { id: "usr_min", email: undefined, name: null, image: undefined, role: null }
    );

    expect(shaped).toEqual({
      expires: "2027-08-01T00:00:00.000Z",
      user: {
        id: "usr_min",
        email: null,
        name: null,
        image: null,
        role: "user"
      }
    });
  });

  it("wires src/auth.ts callbacks.session to shapeClientSession with database strategy", () => {
    expect(mocks.nextAuthConfig?.session?.strategy).toBe("database");
    const sessionCb = mocks.nextAuthConfig?.callbacks?.session;
    expect(typeof sessionCb).toBe("function");

    const result = sessionCb?.({
      session: {
        sessionToken: "secret-db-token",
        expires: new Date("2027-03-01T00:00:00.000Z")
      },
      user: {
        id: "usr_cb",
        email: "cb@example.com",
        role: "user",
        internalSecret: "do-not-expose"
      }
    }) as Record<string, unknown>;

    expect(result).toEqual({
      expires: "2027-03-01T00:00:00.000Z",
      user: {
        id: "usr_cb",
        email: "cb@example.com",
        name: null,
        image: null,
        role: "user"
      }
    });
    expect(JSON.stringify(result)).not.toContain("sessionToken");
    expect(JSON.stringify(result)).not.toContain("internalSecret");
  });
});

describe("F007 evaluator probe: getRequestSession deduplication & helpers", () => {
  beforeEach(() => {
    mocks.cacheStore.clear();
    mocks.auth.mockReset();
    mocks.redirect.mockClear();
  });

  it("deduplicates concurrent and sequential calls within one render and re-queries on next render", async () => {
    const adminSession = {
      expires: "2027-05-01T00:00:00.000Z",
      user: { id: "usr_admin", email: "admin@example.com", name: null, image: null, role: "admin" }
    };
    mocks.auth.mockResolvedValueOnce(adminSession);

    const [a, b, tenant, reqSess, reqAdmin] = await Promise.all([
      getRequestSession(),
      getSessionOrNull(),
      getCurrentTenantId(),
      requireSession(),
      requireAdmin()
    ]);
    const sequential = await getRequestSession();

    expect(mocks.auth).toHaveBeenCalledTimes(1);
    expect(a).toBe(adminSession);
    expect(b).toBe(adminSession);
    expect(sequential).toBe(adminSession);
    expect(tenant).toBe("usr_admin");
    expect(reqSess).toBe(adminSession);
    expect(reqAdmin).toBe(adminSession);

    // Simulate a fresh server render boundary
    mocks.cacheStore.clear();
    const nextSession = {
      expires: "2027-05-02T00:00:00.000Z",
      user: { id: "usr_2", email: "u2@example.com", name: null, image: null, role: "user" }
    };
    mocks.auth.mockResolvedValueOnce(nextSession);

    expect(await getRequestSession()).toBe(nextSession);
    expect(mocks.auth).toHaveBeenCalledTimes(2);
  });

  it("handles missing user/id consistently across helpers", async () => {
    mocks.auth.mockResolvedValue({ expires: "2027-05-01T00:00:00.000Z", user: {} });

    expect(await getSessionOrNull()).toEqual({ expires: "2027-05-01T00:00:00.000Z", user: {} });
    expect(await getCurrentTenantId()).toBe(DEFAULT_TENANT_ID);
    await expect(requireSession()).rejects.toThrow("REDIRECT:/login");
    await expect(requireAdmin()).rejects.toThrow("REDIRECT:/login");
    expect(mocks.auth).toHaveBeenCalledTimes(1);
  });
});

describe("F007 evaluator probe: AuthProvider identity keying & SSR wiring", () => {
  beforeEach(() => {
    mocks.sessionProviderCalls.length = 0;
  });

  it("computes identity keys for anon/malformed/distinct users and configures SessionProvider", () => {
    const userA: Session = {
      expires: "2027-01-01T00:00:00.000Z",
      user: { id: "user_a", email: "a@example.com", name: null, image: null, role: "user" }
    };
    const userB: Session = {
      expires: "2027-01-01T00:00:00.000Z",
      user: { id: "user_b", email: "b@example.com", name: null, image: null, role: "admin" }
    };
    const noIdSession = { expires: "2027-01-01T00:00:00.000Z", user: {} } as unknown as Session;

    expect(authProviderKey(null)).toBe("anon");
    expect(authProviderKey(undefined)).toBe("anon");
    expect(authProviderKey(noIdSession)).toBe("anon");
    expect(authProviderKey(userA)).toBe("user_a");
    expect(authProviderKey(userB)).toBe("user_b");

    const anonEl = AuthProvider({ session: null, children: React.createElement("span", null, "anon") });
    const aEl = AuthProvider({ session: userA, children: React.createElement("span", null, "a") });
    const bEl = AuthProvider({ session: userB, children: React.createElement("span", null, "b") });

    renderToStaticMarkup(anonEl);
    renderToStaticMarkup(aEl);
    renderToStaticMarkup(bEl);

    expect((anonEl as React.ReactElement).key).toBe("anon");
    expect((aEl as React.ReactElement).key).toBe("user_a");
    expect((bEl as React.ReactElement).key).toBe("user_b");

    expect(mocks.sessionProviderCalls).toHaveLength(3);
    expect(mocks.sessionProviderCalls[0].session).toBeNull();
    expect(mocks.sessionProviderCalls[0].refetchOnWindowFocus).toBe(false);
    expect(mocks.sessionProviderCalls[1].session).toBe(userA);
    expect(mocks.sessionProviderCalls[1].refetchOnWindowFocus).toBe(false);
    expect(mocks.sessionProviderCalls[2].session).toBe(userB);
    expect(mocks.sessionProviderCalls[2].refetchOnWindowFocus).toBe(false);
  });

  it("RootLayout and LoginPage use getRequestSession and RootLayout forwards session to AuthProvider", () => {
    const layoutSrc = readFileSync("app/layout.tsx", "utf8");
    const loginSrc = readFileSync("app/login/page.tsx", "utf8");

    expect(layoutSrc).toContain("getRequestSession()");
    expect(layoutSrc).toContain("<AuthProvider session={session}>");
    expect(layoutSrc).not.toMatch(/\bawait auth\(/);

    expect(loginSrc).toContain("getRequestSession()");
    expect(loginSrc).not.toMatch(/\bawait auth\(/);
  });
});

describe("F007 evaluator probe: Navbar auth states & dynamic link prefetch=false", () => {
  beforeEach(() => {
    mocks.useSession.mockReset();
    mocks.linkProps.length = 0;
    mocks.navLinkProps.length = 0;
  });

  it("renders loading skeleton without login link even when data is null during loading", () => {
    mocks.useSession.mockReturnValue({ status: "loading", data: null });

    const html = renderToStaticMarkup(
      React.createElement(Navbar, { onOpenSidenav: () => {}, brandText: "nav.overview" })
    );

    expect(html).toContain('data-testid="navbar-auth-loading"');
    expect(html).not.toContain('href="/login"');
    expect(html).not.toContain(">登录<");
    expect(html).not.toContain('aria-label="User menu"');
    const devicesLink = mocks.linkProps.find((p) => p.href === "/devices");
    expect(devicesLink?.prefetch).toBe(false);
  });

  it("renders login link with prefetch=false when unauthenticated", () => {
    mocks.useSession.mockReturnValue({ status: "unauthenticated", data: null });

    const html = renderToStaticMarkup(
      React.createElement(Navbar, { onOpenSidenav: () => {}, brandText: "nav.overview" })
    );

    expect(html).toContain('href="/login"');
    expect(html).toContain(">登录<");
    expect(html).not.toContain('data-testid="navbar-auth-loading"');
    const loginLink = mocks.linkProps.find((p) => p.href === "/login");
    expect(loginLink?.prefetch).toBe(false);
  });

  it("renders fallback '?' initial when authenticated user email is null and sets prefetch=false on /admin/pricing in source", () => {
    mocks.useSession.mockReturnValue({
      status: "authenticated",
      data: {
        expires: "2027-01-01T00:00:00.000Z",
        user: { id: "usr_no_email", email: null, name: null, image: null, role: "admin" }
      }
    });

    const html = renderToStaticMarkup(
      React.createElement(Navbar, { onOpenSidenav: () => {}, brandText: "nav.overview" })
    );

    expect(html).toContain('aria-label="User menu"');
    expect(html).toContain(">?<");
    expect(html).not.toContain('href="/login"');

    const navbarSrc = readFileSync("src/components/navbar/index.tsx", "utf8");
    expect(navbarSrc).toMatch(/href="\/admin\/pricing"[\s\S]*?prefetch=\{false\}/);
  });

  it("sets prefetch=false on SidebarLinks regardless of layout prefix", () => {
    const routes = [
      { name: "nav.overview", layout: "", path: "/" },
      { name: "nav.events", layout: "", path: "/events" },
      { name: "nav.devices", layout: "/console", path: "devices" }
    ];

    renderToStaticMarkup(React.createElement(SidebarLinks, { routes: routes as never }));

    expect(mocks.navLinkProps).toHaveLength(3);
    expect(mocks.navLinkProps.map((p) => p.href)).toEqual(["/", "/events", "/console/devices"]);
    for (const props of mocks.navLinkProps) {
      expect(props.prefetch).toBe(false);
    }
  });
});

describe("F007 evaluator probe: docker-compose.yml DB connection pool config", () => {
  it("configures connection_limit and pool_timeout on app DATABASE_URL while leaving migrate unthrottled", () => {
    const compose = readFileSync("docker-compose.yml", "utf8").replace(/\r\n/g, "\n");

    const migrateBlock = compose.match(/^\s*migrate:\n([\s\S]*?)(?=^\s*app:)/m)?.[1] ?? "";
    const appBlock = compose.match(/^\s*app:\n([\s\S]*?)(?=^\S)/m)?.[1] ?? "";

    const migrateUrlRaw = migrateBlock.match(/DATABASE_URL:\s*(\S+)/)?.[1];
    const appUrlRaw = appBlock.match(/DATABASE_URL:\s*(\S+)/)?.[1];

    expect(migrateUrlRaw).toBeTruthy();
    expect(appUrlRaw).toBeTruthy();

    const migrateUrl = new URL(migrateUrlRaw!);
    const appUrl = new URL(appUrlRaw!);

    expect(appUrl.searchParams.get("connection_limit")).toBe("20");
    expect(appUrl.searchParams.get("pool_timeout")).toBe("20");
    expect(migrateUrl.searchParams.has("connection_limit")).toBe(false);
    expect(migrateUrl.searchParams.has("pool_timeout")).toBe(false);
  });
});
