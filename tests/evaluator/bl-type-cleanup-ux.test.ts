/**
 * Independent Evaluator adversarial probes & verification suite for
 * BL-TYPE-CLEANUP-UX (Batch 9, F001-F005).
 *
 * Shallow-clone & CRLF-safe: never assumes deep git history and normalizes
 * all readFileSync text with `.replace(/\r\n/g, "\n")`.
 */
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import vm from "node:vm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../../messages/en.json";
import zhMessages from "../../messages/zh-CN.json";
import { pickClientMessages } from "../../src/shared/client-messages";
import {
  buildThemeCookieHeader,
  resolveInitialTheme,
  THEME_BOOTSTRAP_SCRIPT,
  THEME_COOKIE_NAME,
  THEME_STORAGE_KEY
} from "../../src/shared/theme";
import { formatEnrollmentSuccessHeading } from "../../src/shared/enrollment-status";
import { getActiveRoute } from "../../src/utils/navigation";

const ROOT = resolve(__dirname, "..", "..");
const CJK_RE = /[\u4e00-\u9fff]/;

const pricingState = vi.hoisted(() => ({
  locale: "en" as "en" | "zh-CN",
  queueRows: [] as Array<{
    id: string;
    modelKey: string;
    status: string;
    billableTokens: number;
    input: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    output: number | null;
    source: string | null;
    sourceUrl: string | null;
    confidence: string | null;
    notes: string | null;
  }>,
  counts: {} as Record<string, number>,
  autoEnabled: false
}));

vi.stubGlobal("React", React);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => "/admin/pricing"
}));
vi.mock("next/link", () => ({
  default: (props: Record<string, unknown> & { children?: React.ReactNode; href?: string }) => {
    const { href, prefetch: _prefetch, ...rest } = props;
    return React.createElement("a", { ...rest, href: String(href ?? "") }, props.children);
  }
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: null, status: "unauthenticated" }),
  signOut: vi.fn()
}));
vi.mock("@/components/charts/BarChart", () => ({
  default: () => React.createElement("div", { "data-testid": "mock-bar-chart" })
}));
vi.mock("@/components/charts/LineChart", () => ({
  default: () => React.createElement("div", { "data-testid": "mock-line-chart" })
}));
vi.mock("@/server/auth-session", () => ({
  requireAdmin: async () => undefined
}));
vi.mock("@/server/pricing/queue", () => ({
  getPricingQueue: async () => ({ rows: pricingState.queueRows, counts: pricingState.counts })
}));
vi.mock("@/server/pricing/trigger", () => ({
  isAutoPricingEnabled: () => pricingState.autoEnabled
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async (namespace?: string) => {
    const root = pricingState.locale === "en" ? enMessages : zhMessages;
    const base = namespace
      ? namespace
          .split(".")
          .reduce<unknown>(
            (acc, seg) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[seg] : undefined),
            root
          )
      : root;
    return (key: string, values?: Record<string, unknown>) => {
      const raw = key
        .split(".")
        .reduce<unknown>(
          (acc, seg) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[seg] : undefined),
          base
        );
      if (typeof raw !== "string") return key;
      if (!values) return raw;
      return raw.replace(/\{(\w+)\}/g, (_m, k) => String(values[k] ?? `{${k}}`));
    };
  }
}));

import Navbar from "../../src/components/navbar/index";
import routes from "../../src/routes";
import { DailyUsageChart } from "../../app/daily-usage-chart";
import { DailyCostChart } from "../../app/daily-cost-chart";
import { DailySourceChart } from "../../app/daily-source-chart";
import { DailyDeviceCostChart } from "../../app/devices/daily-device-cost-chart";
import { EnrollFlowCard } from "../../app/_components/enroll-flow-card";
import PricingAdminPage from "../../app/admin/pricing/page";
import { PricingRowActions, ScanButton } from "../../app/admin/pricing/pricing-actions";

afterAll(() => vi.unstubAllGlobals());

function readNorm(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(abs));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(abs);
    }
  }
  return out;
}

function flattenLeaves(obj: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    out.set(prefix, obj);
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [ck, cv] of flattenLeaves(v, next)) {
        out.set(ck, cv);
      }
    } else {
      out.set(next, v);
    }
  }
  return out;
}

function renderWithClientMessages(
  locale: "en" | "zh-CN",
  element: React.ReactElement,
  onError?: (err: Error) => void
): string {
  const full = locale === "en" ? enMessages : zhMessages;
  return renderToStaticMarkup(
    React.createElement(NextIntlClientProvider, {
      locale,
      timeZone: "UTC",
      messages: pickClientMessages(full),
      onError,
      children: element
    })
  );
}

// ---------------------------------------------------------------------------
// F001: strictNullChecks, dead deps, ESLint CLI, legacy cleanup & boundaries
// ---------------------------------------------------------------------------
describe("F001: strictNullChecks, dead deps, ESLint CLI & boundary invariants", () => {
  it("enables strictNullChecks: true and migrates lint to ESLint CLI (--max-warnings=0)", () => {
    const tsconfig = JSON.parse(readNorm("tsconfig.json")) as {
      compilerOptions?: { strictNullChecks?: boolean };
    };
    expect(tsconfig.compilerOptions?.strictNullChecks).toBe(true);

    const pkg = JSON.parse(readNorm("package.json")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.scripts?.lint).toBe("eslint app src --ext .ts,.tsx --max-warnings=0");
    expect(pkg.scripts?.lint).not.toContain("next lint");
  });

  it("removes all 13 dead dependencies from package.json, package-lock.json, app/ and src/", () => {
    const deadDeps = [
      "@chakra-ui/hooks",
      "@chakra-ui/modal",
      "@chakra-ui/popover",
      "@chakra-ui/portal",
      "@chakra-ui/system",
      "@chakra-ui/tooltip",
      "@emotion/react",
      "@emotion/styled",
      "@tanstack/react-table",
      "framer-motion",
      "react-calendar",
      "react-custom-scrollbars-2",
      "recharts"
    ];

    const pkg = JSON.parse(readNorm("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const lock = JSON.parse(readNorm("package-lock.json")) as {
      packages?: Record<string, unknown>;
    };

    for (const dep of deadDeps) {
      expect(pkg.dependencies?.[dep]).toBeUndefined();
      expect(pkg.devDependencies?.[dep]).toBeUndefined();
      const lockKeys = Object.keys(lock.packages ?? {});
      const matched = lockKeys.filter((k) => k === `node_modules/${dep}` || k.endsWith(`/node_modules/${dep}`));
      expect(matched, `lockfile still contains ${dep}`).toEqual([]);
    }

    const sourceFiles = [...walkTsFiles(resolve(ROOT, "app")), ...walkTsFiles(resolve(ROOT, "src"))];
    const importRe = new RegExp(`["'](${deadDeps.map((d) => d.replace("/", "\\/")).join("|")})["'/]`);
    for (const file of sourceFiles) {
      const content = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      expect(importRe.test(content), `Dead dep import found in ${file}`).toBe(false);
    }
  });

  it("removes dead legacy template files while preserving active components and untouched agent capability constants", () => {
    for (const removed of [
      "src/AppWrappers.tsx",
      "src/styles/MiniCalendar.css",
      "src/styles/Contact.css",
      "src/components/footer/FooterAuthDefault.tsx",
      "src/components/calendar/MiniCalendar.tsx",
      "src/components/scrollbar/Scrollbar.tsx"
    ]) {
      expect(existsSync(resolve(ROOT, removed)), `${removed} should be removed`).toBe(false);
    }

    for (const active of [
      "src/components/footer/Footer.tsx",
      "src/components/link/NavLink.tsx",
      "src/components/navbar/index.tsx",
      "src/components/sidebar/index.tsx",
      "src/components/card/index.tsx",
      "src/components/charts/SafeApexChart.tsx"
    ]) {
      expect(existsSync(resolve(ROOT, active)), `${active} must remain active`).toBe(true);
    }

    const fv = readNorm("src/shared/agent-feature-version.ts");
    const fvMatch = fv.match(/export const AGENT_FEATURE_VERSION = (\d+);/);
    expect(Number(fvMatch?.[1] ?? 0)).toBeGreaterThanOrEqual(10);
    expect(fv).toContain("export const MIN_AGENT_FEATURE_VERSION = 9;");

    const releases = JSON.parse(readNorm("src/shared/agent-releases.json")) as {
      releases: Array<{ version: string; agent_feature_version: number }>;
    };
    expect(releases.releases.some((r) => r.version === "1.8.0" && r.agent_feature_version === 10)).toBe(true);
    expect(releases.releases.at(-1)?.agent_feature_version).toBeGreaterThanOrEqual(10);
  });
});

// ---------------------------------------------------------------------------
// F002: Dark-mode FOUC prevention & pickClientMessages runtime completeness
// ---------------------------------------------------------------------------
describe("F002: zero-FOUC theme bootstrap & pickClientMessages payload + completeness", () => {
  it("handles adversarial cookie / localStorage / throwing-storage bootstrap states safely", () => {
    expect(resolveInitialTheme("dark")).toBe("dark");
    expect(resolveInitialTheme("DARK")).toBe("light");
    expect(resolveInitialTheme(undefined)).toBe("light");
    expect(buildThemeCookieHeader("dark")).toBe("tokenizer_theme=dark; path=/; max-age=31536000; SameSite=Lax");

    const run = ({
      cookie,
      stored,
      throwStorage = false,
      prefersDark = false
    }: {
      cookie: string;
      stored?: string | null;
      throwStorage?: boolean;
      prefersDark?: boolean;
    }) => {
      const classes = new Set<string>();
      const writes: string[] = [];
      let curCookie = cookie;
      vm.runInNewContext(THEME_BOOTSTRAP_SCRIPT, {
        window: {
          localStorage: {
            getItem: () => {
              if (throwStorage) throw new Error("SecurityError");
              return stored ?? null;
            }
          },
          matchMedia: () => ({ matches: prefersDark })
        },
        document: {
          documentElement: {
            classList: {
              toggle: (tok: string, force?: boolean) => {
                if (force === true) classes.add(tok);
                else if (force === false) classes.delete(tok);
              }
            }
          },
          get cookie() {
            return curCookie;
          },
          set cookie(v: string) {
            writes.push(v);
            curCookie = v.split(";")[0] ?? "";
          }
        }
      });
      return { dark: classes.has("dark"), writes, curCookie };
    };

    // Unrelated prefix cookie must not match tokenizer_theme
    const decoyCookie = run({ cookie: "other_tokenizer_theme=dark", stored: null, prefersDark: false });
    expect(decoyCookie.dark).toBe(false);
    expect(decoyCookie.writes).toEqual([]);

    // Throwing localStorage falls back cleanly to tokenizer_theme cookie
    const brokenStorage = run({ cookie: `${THEME_COOKIE_NAME}=dark`, throwStorage: true, prefersDark: false });
    expect(brokenStorage.dark).toBe(true);

    // Explicit localStorage("darkmode")="true" overrides stale light cookie and repairs cookie
    const upgradeFromLightCookie = run({ cookie: `${THEME_COOKIE_NAME}=light`, stored: "true" });
    expect(upgradeFromLightCookie.dark).toBe(true);
    expect(upgradeFromLightCookie.curCookie).toBe(`${THEME_COOKIE_NAME}=dark`);
  });

  it("wires SSR cookie theme, bootstrap script, and Navbar auth/theme contracts", () => {
    const layout = readNorm("app/layout.tsx");
    expect(layout).toContain("resolveInitialTheme(cookieStore.get(THEME_COOKIE_NAME)?.value)");
    expect(layout).toContain('className={initialTheme === "dark" ? "dark" : undefined}');
    expect(layout).toContain("suppressHydrationWarning");
    expect(layout).toContain("dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }}");
    expect(layout).toContain("pickClientMessages(messages)");

    const navbar = readNorm("src/components/navbar/index.tsx");
    expect(navbar).toContain(`localStorage.setItem(THEME_STORAGE_KEY`);
    expect(navbar).toContain("document.cookie = buildThemeCookieHeader");
    expect(navbar).toContain('aria-label="User menu"');
    expect(navbar).toContain(">\n            登录\n");
  });

  it("shrinks client messages >50% and resolves Navbar brandText on non-sidebar routes without MISSING_MESSAGE", () => {
    for (const [locale, bundle] of [
      ["en", enMessages],
      ["zh-CN", zhMessages]
    ] as const) {
      const pruned = pickClientMessages(bundle as Record<string, unknown>);
      const fullBytes = Buffer.byteLength(JSON.stringify(bundle), "utf8");
      const prunedBytes = Buffer.byteLength(JSON.stringify(pruned), "utf8");
      const reduction = (fullBytes - prunedBytes) / fullBytes;
      expect(reduction, `${locale} reduction=${reduction.toFixed(3)}`).toBeGreaterThan(0.5);
    }

    // Adversarial probe: routes outside sidebar (e.g. /admin/pricing, /models/gpt-4) fall back to "app.name"
    const fallbackBrandKey = getActiveRoute(routes, "/admin/pricing");
    expect(fallbackBrandKey).toBe("app.name");

    const intlErrors: Error[] = [];
    const navbarHtml = renderWithClientMessages(
      "en",
      React.createElement(Navbar, {
        onOpenSidenav: () => undefined,
        brandText: fallbackBrandKey
      }),
      (err) => intlErrors.push(err)
    );

    expect(intlErrors).toEqual([]);
    expect(navbarHtml).toContain(">Tokenizer</p>");
    expect(navbarHtml).not.toContain(">app.name</p>");
    expect(navbarHtml).toContain(">登录<");
  });
});

// ---------------------------------------------------------------------------
// F003: Accessible chart summaries & semantic tables across all 4 charts
// ---------------------------------------------------------------------------
describe("F003: all 4 ApexCharts components expose accessible regions and semantic tables", () => {
  it("keeps exactly 4 ApexCharts components and renders semantic regions/tables in en and zh-CN", () => {
    const appFiles = walkTsFiles(resolve(ROOT, "app"));
    const chartUsers = appFiles
      .filter((f) => /@\/components\/charts\/(?:BarChart|LineChart|SafeApexChart)/.test(readFileSync(f, "utf8")))
      .map((f) => relative(ROOT, f).replace(/\\/g, "/"))
      .sort();
    expect(chartUsers).toEqual([
      "app/daily-cost-chart.tsx",
      "app/daily-source-chart.tsx",
      "app/daily-usage-chart.tsx",
      "app/devices/daily-device-cost-chart.tsx"
    ]);

    for (const locale of ["en", "zh-CN"] as const) {
      const usageHtml = renderWithClientMessages(
        locale,
        React.createElement(DailyUsageChart, {
          granularity: "hour",
          data: [
            {
              date: "2026-12-08T10:00",
              inputTokens: 1000,
              outputTokens: 250,
              cachedInputTokens: 0,
              billableTokens: 1250
            }
          ]
        })
      );
      expect(usageHtml).toContain('role="region"');
      expect(usageHtml).toContain("<details");
      expect(usageHtml).toContain("<summary");
      expect(usageHtml).toContain("<table");
      expect(usageHtml).toContain('<caption class="sr-only">');
      expect(usageHtml).toContain('<th scope="col"');
      expect(usageHtml).toContain('<th scope="row"');
      expect(usageHtml).toContain("2026-12-08T10:00");
      expect(usageHtml).toContain("1,250");

      const costHtml = renderWithClientMessages(
        locale,
        React.createElement(DailyCostChart, {
          data: [{ date: "2026-12-08", cost: 3.45 }]
        })
      );
      expect(costHtml).toContain('role="region"');
      expect(costHtml).toContain("$3.45");
      expect(costHtml).toContain('<th scope="row"');

      const sourceHtml = renderWithClientMessages(
        locale,
        React.createElement(DailySourceChart, {
          dates: ["2026-12-08"],
          series: [{ name: "codex", data: [2400] }]
        })
      );
      expect(sourceHtml).toContain('role="region"');
      expect(sourceHtml).toContain(">codex</th>");
      expect(sourceHtml).toContain("2,400");

      const deviceHtml = renderWithClientMessages(
        locale,
        React.createElement(DailyDeviceCostChart, {
          dates: ["2026-12-08T12:34:56Z"],
          series: [{ name: "MacBook Pro", data: [1.5] }]
        })
      );
      expect(deviceHtml).toContain('role="region"');
      expect(deviceHtml).toContain(">MacBook Pro</th>");
      expect(deviceHtml).toContain("$1.50");
    }
  });

  it("handles empty datasets and dates-with-empty-series safely", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      const emptyUsage = renderWithClientMessages(locale, React.createElement(DailyUsageChart, { data: [] }));
      expect(emptyUsage).toContain('role="region"');
      expect(emptyUsage).toContain('class="sr-only"');
      expect(emptyUsage).not.toContain("<table");

      const emptyDevice = renderWithClientMessages(
        locale,
        React.createElement(DailyDeviceCostChart, { dates: [], series: [] })
      );
      expect(emptyDevice).toContain('role="region"');
      expect(emptyDevice).not.toContain("<table");

      const noSeries = renderWithClientMessages(
        locale,
        React.createElement(DailySourceChart, { dates: ["2026-12-08"], series: [] })
      );
      expect(noSeries).toContain("<table");
      expect(noSeries).toContain("2026-12-08");
    }
  });
});

// ---------------------------------------------------------------------------
// F004: EnrollFlowCard, admin/pricing i18n, placeholder & locale parity
// ---------------------------------------------------------------------------
describe("F004: bilingual localization, placeholder parity & backward compatibility", () => {
  beforeEach(() => {
    pricingState.locale = "en";
    pricingState.queueRows = [];
    pricingState.counts = {};
    pricingState.autoEnabled = false;
  });

  it("keeps 100% recursive key parity, placeholder parity, and zero CJK in en.json", () => {
    const enLeaves = flattenLeaves(enMessages);
    const zhLeaves = flattenLeaves(zhMessages);
    expect([...enLeaves.keys()].sort()).toEqual([...zhLeaves.keys()].sort());

    for (const [k, enVal] of enLeaves) {
      const zhVal = zhLeaves.get(k);
      expect(typeof enVal, `en.${k}`).toBe("string");
      expect(typeof zhVal, `zh.${k}`).toBe("string");
      expect((enVal as string).length, `empty en.${k}`).toBeGreaterThan(0);
      expect((zhVal as string).length, `empty zh.${k}`).toBeGreaterThan(0);
      expect(enVal as string, `CJK leaked in en.${k}`).not.toMatch(CJK_RE);

      const enPlaceholders = [...(enVal as string).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      const zhPlaceholders = [...(zhVal as string).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      expect(zhPlaceholders, `placeholder mismatch on ${k}`).toEqual(enPlaceholders);
    }
  });

  it("preserves 1-arg formatEnrollmentSuccessHeading and supports optional localized labels", () => {
    expect(formatEnrollmentSuccessHeading("Studio")).toBe("已连接:Studio");
    expect(formatEnrollmentSuccessHeading("   ")).toBe("新设备已连接");
    expect(formatEnrollmentSuccessHeading(undefined)).toBe("新设备已连接");
    expect(
      formatEnrollmentSuccessHeading("Studio", {
        connectedPrefix: "Connected: ",
        newDeviceConnected: "New device connected"
      })
    ).toBe("Connected: Studio");
    expect(
      formatEnrollmentSuccessHeading(null, {
        connectedPrefix: "Connected: ",
        newDeviceConnected: "New device connected"
      })
    ).toBe("New device connected");
  });

  it("renders EnrollFlowCard and PricingAdminPage across empty/populated/autoEnabled states with zero CJK in en", async () => {
    const errors: Error[] = [];
    const enrollEn = renderWithClientMessages("en", React.createElement(EnrollFlowCard, {}), (e) => errors.push(e));
    expect(enrollEn).toContain("Generate install command");
    expect(enrollEn).not.toMatch(CJK_RE);

    const enrollZh = renderWithClientMessages("zh-CN", React.createElement(EnrollFlowCard, {}), (e) => errors.push(e));
    expect(enrollZh).toContain("生成安装命令");

    // Empty pricing queue, autoEnabled=false
    pricingState.locale = "en";
    pricingState.autoEnabled = false;
    const emptyEn = renderWithClientMessages("en", await PricingAdminPage(), (e) => errors.push(e));
    expect(emptyEn).toContain("Model pricing");
    expect(emptyEn).toContain("Auto-lookup is disabled");
    expect(emptyEn).toContain("No models tracked yet.");
    expect(emptyEn).not.toMatch(CJK_RE);

    // Populated pricing queue across all 7 statuses, autoEnabled=true
    pricingState.autoEnabled = true;
    const statuses = ["pending_review", "detected", "failed", "auto_applied", "approved", "ignored", "rejected"];
    pricingState.queueRows = statuses.map((status, idx) => ({
      id: `id-${idx}`,
      modelKey: `model-${status}`,
      status,
      billableTokens: 5000 + idx,
      input: idx % 2 === 0 ? 1.5 : null,
      cacheRead: 0.2,
      cacheWrite: 1.8,
      output: idx % 2 === 0 ? 6.0 : null,
      source: idx === 0 ? "litellm" : null,
      sourceUrl: idx === 0 ? "https://example.com/price" : null,
      confidence: idx === 0 ? "high" : null,
      notes: idx === 0 ? "note" : null
    }));
    pricingState.counts = { pending_review: 1, detected: 1, failed: 1 };

    const popEn = renderWithClientMessages("en", await PricingAdminPage(), (e) => errors.push(e));
    expect(popEn).toContain("7 tracked");
    expect(popEn).toContain("3 awaiting action");
    expect(popEn).toContain("pending review");
    expect(popEn).toContain("auto applied");
    expect(popEn).not.toMatch(CJK_RE);

    pricingState.locale = "zh-CN";
    const popZh = renderWithClientMessages("zh-CN", await PricingAdminPage(), (e) => errors.push(e));
    expect(popZh).toContain("已追踪 7 个");
    expect(popZh).toContain("3 个待处理");
    expect(popZh).toContain("待审核");
    expect(popZh).toContain("自动生效");

    const actionsEn = renderWithClientMessages(
      "en",
      React.createElement(
        "div",
        null,
        React.createElement(ScanButton, {}),
        React.createElement(PricingRowActions, {
          modelKey: "claude-sonnet-4-6",
          status: "pending_review",
          price: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 }
        })
      ),
      (e) => errors.push(e)
    );
    expect(actionsEn).not.toMatch(CJK_RE);
    expect(errors).toEqual([]);

    // Contract preservation on pricing-actions.tsx
    const pricingActionsSrc = readNorm("app/admin/pricing/pricing-actions.tsx");
    expect(pricingActionsSrc).toContain("try {");
    expect(pricingActionsSrc).toContain("catch (e)");
    expect(pricingActionsSrc).toContain('aria-label={`${modelKey} ${field} price`}');
    expect(pricingActionsSrc).toContain('role={isError ? "alert" : undefined}');
    expect(pricingActionsSrc).toContain('role="alert"');
  });
});
