/**
 * Independent Evaluator adversarial probes & verification suite for
 * BL-FRONTEND-REVIEW-REMAINDER (Batch 5, F001-F005).
 *
 * 100% shallow-clone-safe: never runs `git diff <sha>..HEAD`; audits workspace
 * artifacts statically and exercises runtime behavior across URL security,
 * login/session redirects, historical empty-range branching, timezone refresh,
 * local-midnight daily bounds, half-open bucket keys, model range clamping,
 * gitOnly pre-TopK filtering, i18n parity, SSR empty states, overflow wrappers,
 * and accessibility attributes.
 */
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildLoginRedirectUrl, buildReturnPath, safeCallbackPath } from "@/shared/url";
import {
  bucketKeys,
  clampModelRange,
  DEFAULT_MODEL_RANGE_DAYS,
  MAX_MODEL_RANGE_DAYS,
  wallClockToUtc,
} from "@/server/time-buckets";

const ROOT = resolve(__dirname, "..", "..");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function makeTranslatorFromMessages(locale: "en" | "zh-CN", namespace?: string) {
  const bundle = JSON.parse(
    readFileSync(resolve(ROOT, "messages", `${locale}.json`), "utf8")
  ) as Record<string, unknown>;

  function resolvePath(root: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((node, part) => {
      if (node && typeof node === "object" && part in (node as Record<string, unknown>)) {
        return (node as Record<string, unknown>)[part];
      }
      return undefined;
    }, root);
  }

  const base = namespace ? resolvePath(bundle, namespace) : bundle;
  if (base === undefined) {
    throw new Error(`Missing i18n namespace (${locale}): ${namespace}`);
  }
  const t = (key: string, values?: Record<string, unknown>): string => {
    const raw = resolvePath(base, key);
    if (typeof raw !== "string") {
      throw new Error(`Missing i18n key (${locale}): ${namespace ? `${namespace}.` : ""}${key}`);
    }
    return raw.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name] ?? ""));
  };
  t.has = (key: string): boolean => typeof resolvePath(base, key) === "string";
  return t;
}

function flattenKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...flattenKeys(v, p));
    } else {
      keys.push(p);
    }
  }
  return keys.sort();
}

function findElement(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): React.ReactElement<Record<string, unknown>> | null {
  if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return null;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    if (predicate(el)) return el;
    if (el.props && "children" in el.props) {
      return findElement(el.props.children as React.ReactNode, predicate);
    }
  }
  return null;
}

const mockedIds = new Set<string>();
function mockModule(id: string, factory: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  mockedIds.add(id);
  vi.doMock(id, factory);
}

afterEach(() => {
  for (const id of mockedIds) {
    vi.doUnmock(id);
  }
  mockedIds.clear();
  vi.restoreAllMocks();
  vi.resetModules();
});

// ---------------------------------------------------------------------------
// F-03 & F-16: Open-redirect hardening, return paths, requireSession/Admin, LoginPage
// ---------------------------------------------------------------------------
describe("F-03 & F-16: deep-link return path, open-redirect defense & login error guard", () => {
  it.each([
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/%2Fevil.example",
    "/%5Cevil.example",
    "/%252F%252Fevil.example",
    "https://evil.example/steal",
    "http://evil.example",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "/events\nLocation: https://evil.example",
    "/devices\tadmin",
    " /projects/1",
    "/projects/1 ",
    `/${"%25".repeat(17)}2F%2Fevil.example`,
  ])("blocks adversarial redirect vector %j", (vector) => {
    expect(safeCallbackPath(vector)).toBe("/");
    expect(buildReturnPath(vector)).toBe("/");
    expect(buildLoginRedirectUrl(vector)).toBe("/login");
    expect(buildLoginRedirectUrl(vector, "Configuration")).toBe("/login?error=Configuration");
  });

  it("rejects control chars smuggled inside query parameters after decoding", () => {
    expect(buildReturnPath("/events", { cursor: "abc\ndef" })).toBe("/");
    expect(buildReturnPath("/models/claude", { from: "2026-06-01T00:00", evil: "\r\n" })).toBe("/");
  });

  it("preserves safe multi-value query params and encodes callbackUrl + error cleanly", () => {
    const ret = buildReturnPath("/models/claude-4", {
      from: "2026-06-01T00:00",
      to: "2026-06-08T00:00",
      tag: ["a", "b"],
      ignored: undefined,
    });
    expect(ret).toBe("/models/claude-4?from=2026-06-01T00%3A00&to=2026-06-08T00%3A00&tag=a&tag=b");
    expect(buildLoginRedirectUrl(ret)).toBe(`/login?callbackUrl=${encodeURIComponent(ret)}`);
    expect(buildLoginRedirectUrl(ret, "Configuration")).toBe(
      `/login?error=Configuration&callbackUrl=${encodeURIComponent(ret)}`
    );
  });

  it("wires requireSession / requireAdmin with explicit callback paths across all 11 protected pages", () => {
    const expectedPages = [
      { path: "app/page.tsx", snippet: 'requireSession(buildReturnPath("/", params))' },
      { path: "app/events/page.tsx", snippet: 'requireSession(buildReturnPath("/events", params))' },
      { path: "app/devices/page.tsx", snippet: 'requireSession(buildReturnPath("/devices", params))' },
      { path: "app/devices/[id]/page.tsx", snippet: "requireSession(buildReturnPath(`/devices/${encodeURIComponent(id)}`, sp))" },
      { path: "app/projects/[id]/page.tsx", snippet: "requireSession(buildReturnPath(`/projects/${encodeURIComponent(id)}`))" },
      { path: "app/models/[model]/page.tsx", snippet: "requireSession(buildReturnPath(`/models/${encodeURIComponent(model)}`, sp))" },
      { path: "app/budgets/page.tsx", snippet: 'requireSession("/budgets")' },
      { path: "app/admin/pricing/page.tsx", snippet: 'requireAdmin("/admin/pricing")' },
      { path: "app/harness/page.tsx", snippet: 'requireSession("/harness")' },
      { path: "app/harness/analytics/page.tsx", snippet: 'requireSession("/harness/analytics")' },
      { path: "app/harness/[id]/page.tsx", snippet: "requireSession(buildReturnPath(`/harness/${encodeURIComponent(id)}`, query))" },
    ];
    for (const item of expectedPages) {
      const src = readFileSync(resolve(ROOT, item.path), "utf8");
      expect(src).toContain(item.snippet);
    }
  });

  it("persists sanitized callbackUrl in hidden input, preserves NEXT_REDIRECT, and catches config errors in LoginPage", async () => {
    (globalThis as Record<string, unknown>).React = React;
    vi.resetModules();

    const redirectCalls: string[] = [];
    const signInMock = vi.fn();
    let currentSession: { user: { id: string } } | null = null;

    mockModule("next/navigation", () => ({
      redirect: (url: string) => {
        redirectCalls.push(url);
        const err = new Error(`REDIRECT:${url}`) as Error & { digest?: string };
        err.digest = `NEXT_REDIRECT;replace;${url};303;`;
        throw err;
      },
    }));
    mockModule("next-intl/server", () => ({
      getTranslations: async () => makeTranslatorFromMessages("en"),
    }));
    mockModule("@/auth", () => ({ signIn: signInMock }));
    mockModule("@/server/auth-session", () => ({
      getRequestSession: async () => currentSession,
    }));
    mockModule("../../app/_components/login-shell", () => ({
      LoginShell: ({ children }: { children: React.ReactNode }) =>
        React.createElement("main", null, children),
    }));
    mockModule("../../app/_components/login-submit-button", () => ({
      LoginSubmitButton: ({ idleLabel }: { idleLabel: string }) =>
        React.createElement("button", { type: "submit" }, idleLabel),
    }));

    const { default: LoginPage } = await import("../../app/login/page");

    // 1) Malicious callbackUrl gets clamped to "/" in hidden field
    const evilTree = await LoginPage({
      searchParams: Promise.resolve({ callbackUrl: "//evil.example" }),
    });
    const evilHtml = renderToStaticMarkup(evilTree);
    expect(evilHtml).toContain('type="hidden" name="callbackUrl" value="/"');

    // 2) Valid deep-link callbackUrl + Configuration error alert (role="alert")
    const tree = await LoginPage({
      searchParams: Promise.resolve({
        callbackUrl: "/models/claude-4?from=2026-06-01",
        error: "Configuration",
      }),
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('type="hidden" name="callbackUrl" value="/models/claude-4?from=2026-06-01"');
    expect(html).toContain('role="alert"');

    // 3) Extract the real server action from <form action={loginAction}>
    const formEl = findElement(tree, (el) => el.type === "form");
    expect(formEl).not.toBeNull();
    const action = formEl!.props.action as (fd: FormData) => Promise<void>;

    // 3a) NEXT_REDIRECT thrown by signIn("resend") must be rethrown intact, not rewritten to ?error=Configuration
    signInMock.mockRejectedValueOnce(
      Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login/verify;303;" })
    );
    const fdOk = new FormData();
    fdOk.set("email", "alice@example.com");
    fdOk.set("callbackUrl", "/models/claude-4?from=2026-06-01");
    await expect(action(fdOk)).rejects.toMatchObject({
      digest: "NEXT_REDIRECT;replace;/login/verify;303;",
    });
    expect(signInMock).toHaveBeenCalledWith("resend", {
      email: "alice@example.com",
      redirectTo: "/models/claude-4?from=2026-06-01",
    });

    // 3b) Non-redirect error (e.g., missing AUTH_RESEND_KEY) redirects to ?error=Configuration&callbackUrl=...
    redirectCalls.length = 0;
    signInMock.mockRejectedValueOnce(new Error("MissingAdapter: resend provider not configured"));
    const fdErr = new FormData();
    fdErr.set("email", "alice@example.com");
    fdErr.set("callbackUrl", "/models/claude-4?from=2026-06-01");
    await expect(action(fdErr)).rejects.toThrow(
      "REDIRECT:/login?error=Configuration&callbackUrl=%2Fmodels%2Fclaude-4%3Ffrom%3D2026-06-01"
    );

    // 3c) Tampered FormData callbackUrl is sanitized before reaching signIn & fallback redirect
    redirectCalls.length = 0;
    signInMock.mockRejectedValueOnce(new Error("Config error"));
    const fdTampered = new FormData();
    fdTampered.set("email", "alice@example.com");
    fdTampered.set("callbackUrl", "https://evil.example/phish");
    await expect(action(fdTampered)).rejects.toThrow("REDIRECT:/login?error=Configuration");
    expect(signInMock).toHaveBeenLastCalledWith("resend", {
      email: "alice@example.com",
      redirectTo: "/",
    });

    // 4) Already logged in visitor redirects directly to safe callbackUrl
    currentSession = { user: { id: "u-1" } };
    await expect(
      LoginPage({ searchParams: Promise.resolve({ callbackUrl: "/harness/p1?view=history" }) })
    ).rejects.toThrow("REDIRECT:/harness/p1?view=history");
  });
});

// ---------------------------------------------------------------------------
// F-24: hasAnyUsageEvent & historical empty-range vs fresh onboarding on HomePage
// ---------------------------------------------------------------------------
describe("F-24: hasAnyUsageEvent & historical empty-range branching", () => {
  it("checks usageEvent existence scoped to tenantId in hasAnyUsageEvent", async () => {
    vi.resetModules();
    const findFirst = vi.fn()
      .mockResolvedValueOnce({ id: "ev-1" })
      .mockResolvedValueOnce(null);

    mockModule("@/server/db", () => ({
      prisma: { usageEvent: { findFirst } },
    }));
    mockModule("next/cache", () => ({
      unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
    }));

    const { hasAnyUsageEvent } = await import("../../src/server/summaries");
    expect(await hasAnyUsageEvent("tenant-a")).toBe(true);
    expect(await hasAnyUsageEvent("tenant-b")).toBe(false);
    expect(findFirst).toHaveBeenNthCalledWith(1, {
      where: { userId: "tenant-a" },
      select: { id: true },
    });
    expect(findFirst).toHaveBeenNthCalledWith(2, {
      where: { userId: "tenant-b" },
      select: { id: true },
    });
  });

  it("renders OnboardingCard for fresh users, but keeps PageBanner + RangeSelector + empty-range card for established users in 7d/30d", async () => {
    (globalThis as Record<string, unknown>).React = React;
    vi.resetModules();

    const state = { hasAny: true };
    const zeroOverview = {
      summary: {
        range: "7d" as const,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningOutputTokens: 0,
        billableTokens: 0,
        cacheHitRate: 0,
        totalCost: 0,
        unpricedTokens: 0,
        priorCompute: null,
        priorCost: null,
        eventCount: 0,
        projectCount: 0,
        deviceCount: 0,
        lastEventAt: null,
        unknownProjectTokens: 0,
        unknownProjectBillable: 0,
        unknownModelTokens: 0,
        unknownModelBillable: 0,
        fallbackEvents: 0,
      },
      projectsAll: [],
      projectsGitOnly: [],
      devices: [],
      sources: [],
      models: [],
    };

    mockModule("next/link", () => ({
      default: ({ href, children }: { href: string; children: React.ReactNode }) =>
        React.createElement("a", { href }, children),
    }));
    mockModule("next-intl/server", () => ({
      getTranslations: async () => makeTranslatorFromMessages("en"),
    }));
    mockModule("@/server/auth-session", () => ({
      requireSession: async () => ({ user: { id: "t-1", role: "user" } }),
    }));
    mockModule("@/server/timezone", () => ({
      getUserTimezone: async () => "America/Los_Angeles",
    }));
    mockModule("@/server/fresh-cache", () => ({
      getDashboardVersion: async () => "v1",
    }));
    mockModule("@/server/quota", () => ({
      getQuotaLatest: async () => [],
    }));
    mockModule("@/server/subscription-equivalent", () => ({
      getSubscriptionEquivalentMonthly: async () => null,
    }));
    mockModule("@/server/budgets", () => ({
      getBudgetStatuses: async () => [],
    }));
    mockModule("@/server/summaries", () => ({
      getHomepageDailyBundle: async () => ({
        dailySummary: [],
        dailyCost: [],
        dailyBySource: { dates: [], sources: [], series: [] },
      }),
      getHomepageOverviewBundle: async () => zeroOverview,
      hasAnyUsageEvent: async () => state.hasAny,
    }));
    mockModule("@/components/card", () => ({
      default: ({ children }: { children: React.ReactNode }) =>
        React.createElement("div", { "data-card": "1" }, children),
    }));
    mockModule("@/components/widget/Widget", () => ({
      default: ({ title }: { title: string }) => React.createElement("div", null, title),
    }));
    mockModule("../../app/daily-usage-chart", () => ({ DailyUsageChart: () => null }));
    mockModule("../../app/daily-cost-chart", () => ({ DailyCostChart: () => null }));
    mockModule("../../app/daily-source-chart", () => ({ DailySourceChart: () => null }));
    mockModule("../../app/_components/project-icon", () => ({ ProjectIcon: () => null }));
    mockModule("../../app/_components/model-link", () => ({ ModelLink: () => null }));
    mockModule("../../app/_components/git-filter-toggle", () => ({ GitFilterToggle: () => null }));
    mockModule("../../app/_components/sparkline", () => ({ Sparkline: () => null }));
    mockModule("../../app/_components/animated-number", () => ({ AnimatedNumber: () => null }));
    mockModule("../../app/_components/share-bar", () => ({ ShareBar: () => null }));
    mockModule("../../app/_components/source-card-grid", () => ({ SourceCardGrid: () => null }));
    mockModule("../../app/_components/platform-icon", () => ({ PlatformIcon: () => null }));
    mockModule("../../app/_components/subscription-card", () => ({ SubscriptionCard: () => null }));
    mockModule("../../app/_components/client-relative-time", () => ({ ClientRelativeTime: () => null }));
    mockModule("../../app/_components/client-status-badge", () => ({ ClientStatusBadge: () => null }));
    mockModule("../../app/_components/auto-refresh", () => ({
      AutoRefresh: () => null,
    }));
    mockModule("../../app/_components/onboarding-card", () => ({
      OnboardingCard: () => React.createElement("div", { "data-onboarding": "1" }, "ONBOARDING"),
    }));
    mockModule("../../app/_components/page-banner", () => ({
      PageBanner: ({ title, note, rightSlot }: { title: string; note: React.ReactNode; rightSlot: React.ReactNode }) =>
        React.createElement("header", null, title, note, rightSlot),
    }));
    mockModule("../../app/_components/range-selector", () => ({
      RangeSelector: ({ current }: { current: string }) =>
        React.createElement("nav", { "data-range-selector": current }),
    }));

    const { default: HomePage } = await import("../../app/page");

    // 1) Established user in 7d with zero events + gitOnly=1 keeps RangeSelector & preserves gitOnly=1 in All link
    state.hasAny = true;
    const htmlEmptyRange = renderToStaticMarkup(
      await HomePage({ searchParams: Promise.resolve({ range: "7d", gitOnly: "1" }) })
    );
    expect(htmlEmptyRange).not.toContain("ONBOARDING");
    expect(htmlEmptyRange).toContain('data-range-selector="7d"');
    expect(htmlEmptyRange).toContain('href="/?range=all&amp;gitOnly=1"');
    expect(htmlEmptyRange).toContain("No usage recorded in this window");
    expect(htmlEmptyRange).toContain("View all time");

    // 2) Brand new user in 7d with hasAnyUsageEvent=false lands on OnboardingCard
    state.hasAny = false;
    const htmlFresh = renderToStaticMarkup(
      await HomePage({ searchParams: Promise.resolve({ range: "7d" }) })
    );
    expect(htmlFresh).toContain("ONBOARDING");
    expect(htmlFresh).not.toContain("data-range-selector");

    // 3) range=all with zero events always renders OnboardingCard
    state.hasAny = true;
    const htmlAllEmpty = renderToStaticMarkup(
      await HomePage({ searchParams: Promise.resolve({ range: "all" }) })
    );
    expect(htmlAllEmpty).toContain("ONBOARDING");
  });
});

// ---------------------------------------------------------------------------
// F-25: TimezoneReporter single router.refresh() guard
// ---------------------------------------------------------------------------
describe("F-25: TimezoneReporter first-load timezone sync & single refresh guard", () => {
  it("calls router.refresh() once on successful PATCH, skips when already reported or unchanged, and guards unmount", async () => {
    vi.resetModules();

    const store = new Map<string, string>();
    const refreshMock = vi.fn();
    const fetchMock = vi.fn();
    const cleanups: Array<() => void> = [];

    (globalThis as Record<string, unknown>).window = {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    };
    (globalThis as Record<string, unknown>).fetch = fetchMock;

    const origDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: Intl.DateTimeFormat,
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions
    ) {
      if (!locales && !options) {
        return {
          resolvedOptions: () => ({ timeZone: "America/Los_Angeles" }),
        } as unknown as Intl.DateTimeFormat;
      }
      return new origDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);

    mockModule("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        useEffect: (fn: () => void | (() => void)) => {
          const cleanup = fn();
          if (typeof cleanup === "function") cleanups.push(cleanup);
        },
      };
    });
    mockModule("next/navigation", () => ({
      useRouter: () => ({ refresh: refreshMock }),
    }));

    const { TimezoneReporter } = await import("../../app/_components/timezone-reporter");

    // 1) Same timezone as initialTimezone -> no PATCH, no refresh, caches in sessionStorage
    TimezoneReporter({ initialTimezone: "America/Los_Angeles" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
    expect(store.get("tokenizer.tz.reported")).toBe("America/Los_Angeles");

    // 2) Different timezone & not yet cached -> PATCH once -> res.ok -> refresh once
    store.clear();
    fetchMock.mockResolvedValueOnce({ ok: true });
    TimezoneReporter({ initialTimezone: "UTC" });
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/me/timezone",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ timezone: "America/Los_Angeles" }),
      })
    );
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(store.get("tokenizer.tz.reported")).toBe("America/Los_Angeles");

    // 3) Re-render in same tab session -> sessionStorage guard prevents second PATCH/refresh
    TimezoneReporter({ initialTimezone: "UTC" });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledTimes(1);

    // 4) Non-ok response -> does not refresh and does not record sessionStorage
    store.clear();
    fetchMock.mockResolvedValueOnce({ ok: false });
    TimezoneReporter({ initialTimezone: "UTC" });
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(store.has("tokenizer.tz.reported")).toBe(false);

    // 5) Unmount before fetch resolves -> cancelled flag blocks router.refresh()
    store.clear();
    let resolveFetch!: (v: { ok: boolean }) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<{ ok: boolean }>((res) => {
        resolveFetch = res;
      })
    );
    TimezoneReporter({ initialTimezone: "UTC" });
    cleanups.at(-1)?.();
    resolveFetch({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshMock).toHaveBeenCalledTimes(1);

    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).fetch;
  });
});

// ---------------------------------------------------------------------------
// F-09 & F-20: i18n parity, zero Asia/Shanghai, OnboardingCard, chart tz/allRangeNote
// ---------------------------------------------------------------------------
describe("F-09 & F-20: i18n parity, zero hardcoded Asia/Shanghai & OnboardingCard bilingual SSR", () => {
  it("contains zero hardcoded Asia/Shanghai and keeps en.json and zh-CN.json 100% symmetric", () => {
    const enRaw = readFileSync(resolve(ROOT, "messages/en.json"), "utf8");
    const zhRaw = readFileSync(resolve(ROOT, "messages/zh-CN.json"), "utf8");
    expect(enRaw).not.toContain("Asia/Shanghai");
    expect(zhRaw).not.toContain("Asia/Shanghai");

    const enKeys = flattenKeys(JSON.parse(enRaw));
    const zhKeys = flattenKeys(JSON.parse(zhRaw));
    expect(enKeys).toEqual(zhKeys);

    const requiredKeys = [
      "onboarding.title",
      "onboarding.description",
      "onboarding.step1Title",
      "onboarding.step1Desc",
      "onboarding.step2Title",
      "onboarding.step2Desc",
      "onboarding.step3Title",
      "onboarding.step3Desc",
      "home.emptyRange.title",
      "home.emptyRange.description",
      "home.emptyRange.showAll",
      "home.daily.allRangeNote",
      "devices.dailyByDevice.allRangeNote",
      "device.daily.allRangeNote",
      "modelDetail.range.clampedNotice",
      "events.subtitlePaged",
      "events.empty",
      "events.emptyPaged",
      "devices.empty",
      "common.emptyTable",
      "common.recentEventsLimit",
    ];
    for (const k of requiredKeys) {
      expect(enKeys).toContain(k);
    }
  });

  it("renders OnboardingCard in both English and Simplified Chinese using real message bundles", async () => {
    (globalThis as Record<string, unknown>).React = React;
    for (const locale of ["en", "zh-CN"] as const) {
      vi.resetModules();
      mockModule("next-intl/server", () => ({
        getTranslations: async (ns?: string) => makeTranslatorFromMessages(locale, ns),
      }));
      mockModule("@/components/card", () => ({
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement("div", null, children),
      }));
      mockModule("../../app/_components/enroll-flow-card", () => ({
        EnrollFlowCard: () => React.createElement("div", null, "ENROLL"),
      }));

      const { OnboardingCard } = await import("../../app/_components/onboarding-card");
      const html = renderToStaticMarkup(await OnboardingCard());
      if (locale === "en") {
        expect(html).toContain("Welcome to Tokenizer");
        expect(html).not.toContain("欢迎使用 Tokenizer");
      } else {
        expect(html).toContain("欢迎使用 Tokenizer");
        expect(html).not.toContain("Welcome to Tokenizer");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// F-10, F-11, F-26: localRangeStartUtc, half-open bucketKeys, clampModelRange
// ---------------------------------------------------------------------------
describe("F-10, F-11 & F-26: localRangeStartUtc, half-open bucketKeys & clampModelRange", () => {
  it("aligns localRangeStartUtc to local midnight across UTC+8, UTC-7/8 DST, and half-hour zones", async () => {
    vi.resetModules();
    mockModule("@/server/db", () => ({ prisma: {} }));
    mockModule("@/server/model-prices", () => ({ getEffectivePrices: vi.fn() }));
    mockModule("next/cache", () => ({
      unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
    }));

    const { localDateRange, localRangeStartUtc } = await import("../../src/server/summaries");

    // UTC+8 midnight alignment
    const shNow = new Date("2026-05-25T16:30:00Z"); // 2026-05-26 00:30 Shanghai
    const shDates = localDateRange("Asia/Shanghai", 7, shNow);
    expect(shDates[0]).toBe("2026-05-20");
    expect(localRangeStartUtc(shDates, "Asia/Shanghai", 7, shNow).toISOString()).toBe(
      "2026-05-19T16:00:00.000Z"
    );

    // US fall-back DST day (2026-11-01): midnight is PDT (UTC-7) = 07:00Z
    const laFallNow = new Date("2026-11-02T12:00:00Z");
    const laFallDates = localDateRange("America/Los_Angeles", 2, laFallNow);
    expect(laFallDates).toEqual(["2026-11-01", "2026-11-02"]);
    expect(localRangeStartUtc(laFallDates, "America/Los_Angeles", 2, laFallNow).toISOString()).toBe(
      "2026-11-01T07:00:00.000Z"
    );

    // Half-hour zone Asia/Kolkata (UTC+5:30): 2026-06-01T00:00+05:30 = 2026-05-31T18:30:00Z
    const inNow = new Date("2026-06-02T01:00:00Z");
    const inDates = localDateRange("Asia/Kolkata", 2, inNow);
    expect(inDates).toEqual(["2026-06-01", "2026-06-02"]);
    expect(localRangeStartUtc(inDates, "Asia/Kolkata", 2, inNow).toISOString()).toBe(
      "2026-05-31T18:30:00.000Z"
    );

    // Invalid timezone or empty dates falls back cleanly to rolling lookback
    expect(localRangeStartUtc([], "UTC", 7, shNow).getTime()).toBe(shNow.getTime() - 7 * DAY_MS);
    expect(localRangeStartUtc(["2026-05-20"], "Invalid/Zone_Name", 7, shNow).getTime()).toBe(
      shNow.getTime() - 7 * DAY_MS
    );
  });

  it("emits half-open [fromMs, toMs) bucketKeys across hour/day/week, DST, and invalid spans", () => {
    // Exact boundary: [08:00, 11:00) -> 3 buckets, NOT 4
    const hFrom = wallClockToUtc("2026-06-10T08:00", "Asia/Kolkata").getTime();
    const hTo = wallClockToUtc("2026-06-10T11:00", "Asia/Kolkata").getTime();
    expect(bucketKeys(hFrom, hTo, "hour", "Asia/Kolkata")).toEqual([
      "2026-06-10T08:00",
      "2026-06-10T09:00",
      "2026-06-10T10:00",
    ]);
    // 1 ms past boundary includes 11:00 bucket
    expect(bucketKeys(hFrom, hTo + 1, "hour", "Asia/Kolkata")).toEqual([
      "2026-06-10T08:00",
      "2026-06-10T09:00",
      "2026-06-10T10:00",
      "2026-06-10T11:00",
    ]);

    // Daily boundary across US DST spring-forward (2026-03-08 -> 2026-03-10)
    const dFrom = wallClockToUtc("2026-03-08T00:00", "America/New_York").getTime();
    const dTo = wallClockToUtc("2026-03-10T00:00", "America/New_York").getTime();
    expect(bucketKeys(dFrom, dTo, "day", "America/New_York")).toEqual([
      "2026-03-08",
      "2026-03-09",
    ]);

    // Weekly exact Monday boundary
    const wFrom = wallClockToUtc("2026-06-08T00:00", "UTC").getTime();
    const wTo = wallClockToUtc("2026-06-15T00:00", "UTC").getTime();
    expect(bucketKeys(wFrom, wTo, "week", "UTC")).toEqual(["2026-06-08"]);

    // Non-positive or non-finite spans return []
    expect(bucketKeys(hTo, hFrom, "hour", "UTC")).toEqual([]);
    expect(bucketKeys(hFrom, hFrom, "day", "UTC")).toEqual([]);
    expect(bucketKeys(NaN, hTo, "day", "UTC")).toEqual([]);
    expect(bucketKeys(hFrom, Infinity, "day", "UTC")).toEqual([]);
  });

  it("clamps model ranges exceeding MAX_MODEL_RANGE_DAYS (366) while keeping exact 366d unclamped", () => {
    expect(MAX_MODEL_RANGE_DAYS).toBe(366);
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);

    // Exact 366d is NOT clamped
    expect(clampModelRange(now - 366 * DAY_MS, now, now)).toEqual({
      fromMs: now - 366 * DAY_MS,
      toMs: now,
      clamped: false,
    });

    // 366d + 1ms IS clamped
    expect(clampModelRange(now - 366 * DAY_MS - 1, now, now)).toEqual({
      fromMs: now - 366 * DAY_MS,
      toMs: now,
      clamped: true,
    });

    // Inverted or invalid falls back to DEFAULT_MODEL_RANGE_DAYS (7d) with clamped=false
    expect(clampModelRange(now + 1000, now, now)).toEqual({
      fromMs: now - DEFAULT_MODEL_RANGE_DAYS * DAY_MS,
      toMs: now,
      clamped: false,
    });
    expect(clampModelRange(NaN, now, now)).toEqual({
      fromMs: now - DEFAULT_MODEL_RANGE_DAYS * DAY_MS,
      toMs: now,
      clamped: false,
    });
  });
});

// ---------------------------------------------------------------------------
// F-34: gitOnly pre-TopK filtering in getProjectSummary & getHomepageOverviewBundle
// ---------------------------------------------------------------------------
describe("F-34: gitOnly pre-TopK filtering prevents #41+ Git projects from being truncated", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("filters to Git projects before take:20 in getProjectSummary when top 40 projects are non-Git", async () => {
    const findManyProject = vi.fn()
      .mockResolvedValueOnce([
        // 40 local projects have null/blank repoKey (only Git ones come back or blank ones get filtered)
        { id: "p-blank", repoKey: "   " },
        { id: "p-git-41", repoKey: "github.com/org/repo-41" },
        { id: "p-git-42", repoKey: "github.com/org/repo-42" },
      ])
      .mockResolvedValueOnce([
        {
          id: "p-git-41",
          name: "repo-41",
          workspacePath: "/work/41",
          repoKey: "github.com/org/repo-41",
          repoRemote: null,
        },
        {
          id: "p-git-42",
          name: "repo-42",
          workspacePath: "/work/42",
          repoKey: "github.com/org/repo-42",
          repoRemote: null,
        },
      ]);

    const groupBy = vi.fn()
      .mockResolvedValueOnce([
        {
          projectId: "p-git-41",
          _sum: { totalTokens: 100, inputTokens: 80, outputTokens: 20, cachedInputTokens: 0, cacheWriteTokens: 0 },
          _max: { occurredAt: new Date("2026-12-08T00:00:00Z") },
          _count: 1,
        },
        {
          projectId: "p-git-42",
          _sum: { totalTokens: 50, inputTokens: 40, outputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0 },
          _max: { occurredAt: new Date("2026-12-08T00:00:00Z") },
          _count: 1,
        },
      ])
      .mockResolvedValueOnce([]);

    mockModule("@/server/db", () => ({
      prisma: {
        project: { findMany: findManyProject },
        usageEvent: { groupBy },
      },
    }));
    mockModule("@/server/model-prices", () => ({
      getEffectivePrices: async () => ({}),
    }));
    mockModule("next/cache", () => ({
      unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
    }));

    const { getProjectSummary } = await import("../../src/server/summaries");
    const out = await getProjectSummary("tenant-41", "30d", "gitOnly");

    expect(out.map((r) => r.projectId)).toEqual(["p-git-41", "p-git-42"]);
    expect(findManyProject).toHaveBeenNthCalledWith(1, {
      where: { userId: "tenant-41", repoKey: { not: null } },
      select: { id: true, repoKey: true },
    });
    expect(groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          projectId: { in: ["p-git-41", "p-git-42"] },
        }),
        take: 20,
      })
    );
  });

  it("retains #25+ Git projects in projectsGitOnly inside getHomepageOverviewBundle", async () => {
    const localProjects = Array.from({ length: 25 }, (_, i) => ({
      id: `local-${i}`,
      name: `local-${i}`,
      workspacePath: `/tmp/local-${i}`,
      repoKey: null,
      repoRemote: null,
    }));
    const gitProjects = [
      { id: "git-26", name: "git-26", workspacePath: "/work/git-26", repoKey: "github.com/a/b", repoRemote: null },
    ];
    const groupingRows = [
      ...localProjects.map((p, idx) => ({
        groupingMask: 3,
        model: "claude-4",
        projectId: p.id,
        deviceId: null,
        source: null,
        events: 1n,
        totalTokens: BigInt(10_000 - idx),
        inputTokens: 100n,
        outputTokens: 50n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        maxOccurredAt: new Date("2026-12-08T00:00:00Z"),
      })),
      {
        groupingMask: 3,
        model: "claude-4",
        projectId: "git-26",
        deviceId: null,
        source: null,
        events: 1n,
        totalTokens: 10n,
        inputTokens: 8n,
        outputTokens: 2n,
        cachedInputTokens: 0n,
        cacheWriteTokens: 0n,
        reasoningOutputTokens: 0n,
        fallbackEvents: 0n,
        maxOccurredAt: new Date("2026-12-08T00:00:00Z"),
      },
    ];

    mockModule("@/server/db", () => ({
      prisma: {
        project: { findMany: async () => [...localProjects, ...gitProjects] },
        device: { findMany: async () => [] },
        usageEvent: {
          findFirst: async () => null,
          $queryRaw: undefined,
        },
        $queryRaw: async () => groupingRows,
      },
    }));
    mockModule("@/server/model-prices", () => ({
      getEffectivePrices: async () => ({}),
    }));
    mockModule("next/cache", () => ({
      unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
    }));

    const { getHomepageOverviewBundle } = await import("../../src/server/summaries");
    const bundle = await getHomepageOverviewBundle("tenant-rollup", "all");

    expect(bundle.projectsAll).toHaveLength(20);
    expect(bundle.projectsAll.some((p) => p.projectId === "git-26")).toBe(false);
    expect(bundle.projectsGitOnly.map((p) => p.projectId)).toEqual(["git-26"]);
  });
});

// ---------------------------------------------------------------------------
// F-15, F-18, F-19, F-27, F-30: Runtime SSR empty states, paged subtitle, badges, overflow, a11y
// ---------------------------------------------------------------------------
describe("F-15, F-18, F-19, F-27 & F-30: runtime SSR empty states, paged subtitle, badges & a11y", () => {
  it("renders EventsPage paged subtitle and empty-state rows for initial and paged views", async () => {
    (globalThis as Record<string, unknown>).React = React;
    vi.resetModules();

    mockModule("next/link", () => ({
      default: ({ href, children }: { href: string; children: React.ReactNode }) =>
        React.createElement("a", { href }, children),
    }));
    mockModule("next-intl/server", () => ({
      getTranslations: async () => makeTranslatorFromMessages("en"),
    }));
    mockModule("@/server/auth-session", () => ({
      requireSession: async () => ({ user: { id: "t-ev" } }),
    }));
    mockModule("@/server/timezone", () => ({
      getUserTimezone: async () => "UTC",
    }));
    mockModule("@/server/db", () => ({
      prisma: { usageEvent: { findMany: async () => [] } },
    }));
    mockModule("@/components/card", () => ({
      default: ({ children }: { children: React.ReactNode }) =>
        React.createElement("div", null, children),
    }));
    mockModule("../../app/_components/page-banner", () => ({
      PageBanner: ({ title, subtitle }: { title: string; subtitle: React.ReactNode }) =>
        React.createElement("header", null, title, subtitle),
    }));

    const { default: EventsPage } = await import("../../app/events/page");

    // 1) Initial load with 0 events
    const initialHtml = renderToStaticMarkup(
      await EventsPage({ searchParams: Promise.resolve({}) })
    );
    expect(initialHtml).toContain('colSpan="11"');
    expect(initialHtml).toContain("No usage events recorded yet.");
    expect(initialHtml).toContain("Latest 0 raw usage events;");

    // 2) Paged load (valid CUID cursor) with 0 events
    const { encodeEventsCursor } = await import("../../src/server/events-cursor");
    const cursor = encodeEventsCursor({
      occurredAt: new Date("2026-12-08T00:00:00Z"),
      id: "cm4abcdef0123456789abcdef",
    });
    const pagedHtml = renderToStaticMarkup(
      await EventsPage({ searchParams: Promise.resolve({ cursor }) })
    );
    expect(pagedHtml).toContain('colSpan="11"');
    expect(pagedHtml).toContain("No older events on this page.");
    expect(pagedHtml).toContain("Showing 0 historical raw usage events from this cursor;");
  });

  it("renders empty-state table rows, recentEventsLimit disclosure, and overflow-x-auto on Project, Device, and Model detail pages", async () => {
    (globalThis as Record<string, unknown>).React = React;
    vi.resetModules();

    mockModule("next/link", () => ({
      default: ({ href, children }: { href: string; children: React.ReactNode }) =>
        React.createElement("a", { href }, children),
    }));
    mockModule("next-intl/server", () => ({
      getTranslations: async () => makeTranslatorFromMessages("en"),
    }));
    mockModule("@/server/auth-session", () => ({
      requireSession: async () => ({ user: { id: "t-det", role: "user" } }),
    }));
    mockModule("@/server/timezone", () => ({
      getUserTimezone: async () => "UTC",
    }));
    mockModule("@/server/fresh-cache", () => ({
      getDashboardVersion: async () => "v1",
    }));
    mockModule("@/server/db", () => ({
      prisma: {
        project: {
          findFirst: async () => ({
            id: "proj-1",
            name: "Proj 1",
            workspacePath: "/work/p1",
            repoKey: "github.com/a/b",
          }),
        },
        harnessProject: { findMany: async () => [] },
      },
    }));
    mockModule("@/server/summaries", () => ({
      getProjectDetail: async () => ({
        totals: { _sum: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 } },
        events: [],
        bySource: [],
        byModel: [],
        projectCost: 0,
      }),
      getDeviceDetail: async () => ({
        device: {
          id: "dev-1",
          name: "Dev 1",
          hostname: "mac.local",
          platform: "darwin",
          lastSeenAt: null,
          lastSyncAt: null,
          reportedAt: null,
          agentVersion: null,
          agentReleaseVersion: null,
          reporterTokenPrefix: null,
          queueDepth: null,
          lastSyncStatus: null,
          lastError: null,
          lastHarnessSyncAt: null,
          harnessSyncStatus: null,
          harnessDiagnostics: null,
        },
        totals: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningOutputTokens: 0,
          billableTokens: 0,
          cacheHitRate: 0,
          cost: 0,
          eventCount: 0,
        },
        events: [],
        byProject: [],
        byModel: [],
        bySource: [],
      }),
      getDailyForDevice: async () => [],
      getModelDetail: async () => ({
        model: "claude-4",
        price: null,
        costBreakdown: null,
        totals: {
          totalTokens: 100,
          inputTokens: 80,
          outputTokens: 20,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningOutputTokens: 0,
          billableTokens: 100,
          cacheHitRate: 0,
          cost: 0,
          eventCount: 1,
        },
        events: [],
        byProject: [],
        byDevice: [],
        bySource: [],
        fallback: { out: [], in: [] },
      }),
      getDailyForModel: async () => ({ granularity: "day" as const, points: [] }),
    }));
    mockModule("@/components/card", () => ({
      default: ({ children }: { children: React.ReactNode }) =>
        React.createElement("div", null, children),
    }));
    mockModule("@/components/widget/Widget", () => ({
      default: ({ title }: { title: string }) => React.createElement("div", null, title),
    }));
    mockModule("../../app/_components/auto-refresh", () => ({ AutoRefresh: () => null }));
    mockModule("../../app/_components/page-banner", () => ({
      PageBanner: ({ title, note, rightSlot }: { title: React.ReactNode; note?: React.ReactNode; rightSlot?: React.ReactNode }) =>
        React.createElement("header", null, title, note, rightSlot),
    }));
    mockModule("../../app/_components/project-icon", () => ({ ProjectIcon: () => null }));
    mockModule("../../app/_components/source-pill", () => ({ SourcePill: () => null }));
    mockModule("../../app/_components/model-link", () => ({ ModelLink: () => null }));
    mockModule("../../app/_components/harness-health-badge", () => ({ HarnessHealthBadge: () => null }));
    mockModule("../../app/daily-usage-chart", () => ({ DailyUsageChart: () => null }));
    mockModule("../../app/models/[model]/model-range-picker", () => ({
      ModelRangePicker: () => React.createElement("div", { "data-range-picker": "1" }),
    }));

    const { default: ProjectPage } = await import("../../app/projects/[id]/page");
    const projHtml = renderToStaticMarkup(await ProjectPage({ params: Promise.resolve({ id: "proj-1" }) }));
    expect(projHtml).toContain("Showing up to the latest 100 raw events.");
    expect(projHtml).toContain("No records in this view.");
    expect((projHtml.match(/class="overflow-x-auto"/g) ?? []).length).toBeGreaterThanOrEqual(
      (projHtml.match(/<table\b/g) ?? []).length
    );

    const { default: DeviceDetailPage } = await import("../../app/devices/[id]/page");
    const devHtml = renderToStaticMarkup(
      await DeviceDetailPage({
        params: Promise.resolve({ id: "dev-1" }),
        searchParams: Promise.resolve({}),
      })
    );
    expect(devHtml).toContain("Showing up to the latest 100 raw events.");
    expect(devHtml).toContain("No records in this view.");
    expect((devHtml.match(/class="overflow-x-auto"/g) ?? []).length).toBeGreaterThanOrEqual(
      (devHtml.match(/<table\b/g) ?? []).length
    );

    const { default: ModelDetailPage } = await import("../../app/models/[model]/page");
    // 500-day range triggers clampedNotice (F-26) and renders all 4 empty tables with overflow-x-auto
    const modHtml = renderToStaticMarkup(
      await ModelDetailPage({
        params: Promise.resolve({ model: "claude-4" }),
        searchParams: Promise.resolve({ from: "2024-01-01T00:00", to: "2026-12-08T00:00" }),
      })
    );
    expect(modHtml).toContain("Custom range exceeded 366 days and was clamped to the latest 366-day span ending at the selected end time.");
    expect(modHtml).toContain("Showing up to the latest 100 raw events.");
    expect(modHtml).toContain("No records in this view.");
    expect((modHtml.match(/class="overflow-x-auto"/g) ?? []).length).toBeGreaterThanOrEqual(
      (modHtml.match(/<table\b/g) ?? []).length
    );
  });

  it("renders HarnessPage rejected gate badge in semantic red distinct from green approved badge", async () => {
    (globalThis as Record<string, unknown>).React = React;
    vi.resetModules();

    mockModule("next/link", () => ({
      default: ({ href, children }: { href: string; children: React.ReactNode }) =>
        React.createElement("a", { href }, children),
    }));
    mockModule("next-intl/server", () => ({
      getTranslations: async (ns?: string) => makeTranslatorFromMessages("en", ns),
    }));
    mockModule("@/server/auth-session", () => ({
      requireSession: async () => ({ user: { id: "t-h" } }),
    }));
    mockModule("@/server/timezone", () => ({
      getUserTimezone: async () => "UTC",
    }));
    mockModule("@/server/harness-sign", () => ({
      signingKeyReady: () => true,
    }));
    mockModule("@/server/db", () => ({
      prisma: {
        harnessProject: {
          findMany: async () => [],
          count: async () => 0,
        },
        harnessGate: {
          findMany: async () => [
            {
              id: "g-approve",
              gateId: "gate-1",
              kind: "spec_lock",
              batch: "BL-1",
              fromStatus: "planning",
              toStatus: "building",
              raisedAt: new Date("2026-12-08T00:00:00Z"),
              raisedBy: "planner",
              detail: "ok",
              evidence: [],
              decisionAction: "approve",
              decisionBy: "admin",
              decisionAt: new Date("2026-12-08T01:00:00Z"),
              decisionNote: null,
              relayedAt: null,
              harnessProject: { name: "proj-a", repoKey: "github.com/a/b" },
            },
            {
              id: "g-reject",
              gateId: "gate-2",
              kind: "spec_lock",
              batch: "BL-2",
              fromStatus: "planning",
              toStatus: "building",
              raisedAt: new Date("2026-12-08T00:00:00Z"),
              raisedBy: "planner",
              detail: "nope",
              evidence: [],
              decisionAction: "reject",
              decisionBy: "admin",
              decisionAt: new Date("2026-12-08T01:00:00Z"),
              decisionNote: "fix first",
              relayedAt: null,
              harnessProject: { name: "proj-b", repoKey: "github.com/a/c" },
            },
          ],
          count: async () => 0,
        },
      },
    }));
    mockModule("@/components/card", () => ({
      default: ({ children }: { children: React.ReactNode }) =>
        React.createElement("div", null, children),
    }));
    mockModule("../../app/_components/auto-refresh", () => ({ AutoRefresh: () => null }));
    mockModule("../../app/_components/pending-gates-badge", () => ({ PendingGatesSync: () => null }));
    mockModule("../../app/harness/evidence-list", () => ({ EvidenceList: () => null }));
    mockModule("../../app/harness/gate-actions", () => ({ GateActions: () => null }));
    mockModule("../../app/harness/mode-badges", () => ({ default: () => null }));
    mockModule("../../app/_components/harness-health-badge", () => ({ HarnessHealthBadge: () => null }));

    const { default: HarnessPage } = await import("../../app/harness/page");
    const html = renderToStaticMarkup(await HarnessPage());
    expect(html).toContain("bg-green-100 text-green-700");
    expect(html).toContain("bg-red-100 text-red-700");
  });

  it("enforces ScanButton try/catch, ModelRangePicker prop sync, a11y roles/labels, and ModeEditor <fieldset><legend> structure", () => {
    const pricingActions = readFileSync(resolve(ROOT, "app/admin/pricing/pricing-actions.tsx"), "utf8");
    expect(pricingActions).toContain("try {");
    expect(pricingActions).toContain("catch (e)");
    expect(pricingActions).toContain('aria-label={`${modelKey} ${field} price`}');
    expect(pricingActions).toContain('role={isError ? "alert" : undefined}');
    expect(pricingActions).toContain('role="alert"');

    const gateActions = readFileSync(resolve(ROOT, "app/harness/gate-actions.tsx"), "utf8");
    expect(gateActions).toContain('aria-label={t("notePlaceholder")}');
    expect(gateActions).toContain('role="alert"');

    const modeEditor = readFileSync(resolve(ROOT, "app/harness/[id]/mode-editor.tsx"), "utf8");
    expect(modeEditor).toMatch(/<fieldset[^>]*>\s*<legend/);
    expect(modeEditor).not.toMatch(/<fieldset[^>]*>\s*<div[^>]*>\s*<legend/);

    const picker = readFileSync(resolve(ROOT, "app/models/[model]/model-range-picker.tsx"), "utf8");
    expect(picker).toContain("setLocalFrom(from);");
    expect(picker).toContain("setLocalTo(to);");
    expect(picker).toContain("[from, to]");

    const devicesPage = readFileSync(resolve(ROOT, "app/devices/page.tsx"), "utf8");
    expect(devicesPage).toContain('devices.dailyByDevice.allRangeNote');
    expect(devicesPage).toContain('devices.empty');
    expect(devicesPage).toContain("colSpan={10}");
  });
});
