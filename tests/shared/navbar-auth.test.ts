import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

const mocks = vi.hoisted(() => ({
  useSession: vi.fn(),
  signOut: vi.fn(),
  sessionProviderCalls: [] as Array<Record<string, unknown>>,
  linkProps: [] as Array<Record<string, unknown>>,
  navLinkProps: [] as Array<Record<string, unknown>>
}));

vi.mock("next-auth/react", () => ({
  useSession: mocks.useSession,
  signOut: mocks.signOut,
  SessionProvider: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
    mocks.sessionProviderCalls.push(props);
    return React.createElement("div", { "data-session-provider": "1" }, props.children);
  }
}));

vi.mock("next/link", () => ({
  default: (props: Record<string, unknown> & { children?: React.ReactNode; href?: string }) => {
    mocks.linkProps.push(props);
    const { href, prefetch: _prefetch, ...rest } = props;
    return React.createElement("a", { ...rest, href: String(href ?? "") }, props.children);
  }
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ refresh: vi.fn() })
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "zh-CN"
}));

vi.mock("@/components/locale-switcher", () => ({
  LocaleSwitcher: () => React.createElement("span", null, "ZH")
}));

vi.mock("../../../app/_components/pending-gates-badge", () => ({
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

const { AuthProvider, authProviderKey } = await import("../../app/session-provider");
const { default: Navbar } = await import("../../src/components/navbar");
const { SidebarLinks } = await import("../../src/components/sidebar/components/Links");

describe("AuthProvider", () => {
  beforeEach(() => {
    mocks.sessionProviderCalls.length = 0;
  });

  it("forwards server session, disables window-focus refetch, and keys by user identity", () => {
    const anonSession = null;
    const userSession: Session = {
      expires: "2027-01-05T06:19:48.734Z",
      user: { id: "user_1", email: "user@example.com", name: null, image: null, role: "admin" }
    };

    expect(authProviderKey(anonSession)).toBe("anon");
    expect(authProviderKey(userSession)).toBe("user_1");
    expect(authProviderKey(anonSession)).not.toBe(authProviderKey(userSession));

    const el = AuthProvider({ session: userSession, children: React.createElement("span", null, "child") });
    renderToStaticMarkup(el);

    expect(mocks.sessionProviderCalls).toHaveLength(1);
    expect(mocks.sessionProviderCalls[0].session).toBe(userSession);
    expect(mocks.sessionProviderCalls[0].refetchOnWindowFocus).toBe(false);
    expect((el as React.ReactElement).key).toBe("user_1");
  });
});

describe("Navbar auth states and prefetch policy", () => {
  beforeEach(() => {
    mocks.useSession.mockReset();
    mocks.linkProps.length = 0;
  });

  it("renders user menu avatar when authenticated and sets prefetch=false on /devices", () => {
    mocks.useSession.mockReturnValue({
      status: "authenticated",
      data: {
        expires: "2027-01-05T06:19:48.734Z",
        user: { id: "user_1", email: "alice@example.com", name: null, image: null, role: "user" }
      }
    });

    const html = renderToStaticMarkup(
      React.createElement(Navbar, { onOpenSidenav: () => {}, brandText: "nav.overview" })
    );

    expect(html).toContain('aria-label="User menu"');
    expect(html).not.toContain('href="/login"');
    expect(html).not.toContain(">登录<");
    const devicesLink = mocks.linkProps.find((p) => p.href === "/devices");
    expect(devicesLink?.prefetch).toBe(false);
  });

  it("renders loading placeholder instead of login link while session status is loading", () => {
    mocks.useSession.mockReturnValue({
      status: "loading",
      data: undefined
    });

    const html = renderToStaticMarkup(
      React.createElement(Navbar, { onOpenSidenav: () => {}, brandText: "nav.overview" })
    );

    expect(html).toContain('data-testid="navbar-auth-loading"');
    expect(html).not.toContain('href="/login"');
    expect(html).not.toContain(">登录<");
    expect(html).not.toContain('aria-label="User menu"');
  });

  it("renders login link with prefetch=false when unauthenticated", () => {
    mocks.useSession.mockReturnValue({
      status: "unauthenticated",
      data: null
    });

    const html = renderToStaticMarkup(
      React.createElement(Navbar, { onOpenSidenav: () => {}, brandText: "nav.overview" })
    );

    expect(html).toContain('href="/login"');
    expect(html).toContain(">登录<");
    expect(html).not.toContain('data-testid="navbar-auth-loading"');
    const loginLink = mocks.linkProps.find((p) => p.href === "/login");
    expect(loginLink?.prefetch).toBe(false);
  });
});

describe("SidebarLinks prefetch policy", () => {
  beforeEach(() => {
    mocks.navLinkProps.length = 0;
  });

  it("sets prefetch=false on all sidebar navigation links", () => {
    const routes = [
      { name: "nav.overview", layout: "", path: "/" },
      { name: "nav.events", layout: "", path: "/events" },
      { name: "nav.devices", layout: "", path: "/devices" },
      { name: "nav.harness", layout: "", path: "/harness" }
    ];

    renderToStaticMarkup(React.createElement(SidebarLinks, { routes: routes as never }));

    expect(mocks.navLinkProps).toHaveLength(4);
    for (const props of mocks.navLinkProps) {
      expect(props.prefetch).toBe(false);
    }
  });
});
