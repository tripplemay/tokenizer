import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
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

const ROOT = process.cwd();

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

function getNestedPath(obj: unknown, dotPath: string): unknown {
  let cur = obj;
  for (const seg of dotPath.split(".")) {
    if (!cur || typeof cur !== "object" || !(seg in cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function runBootstrapScript({
  stored,
  cookie,
  prefersDark = false
}: {
  stored: string | null;
  cookie: string;
  prefersDark?: boolean;
}) {
  const classes = new Set<string>();
  const cookieWrites: string[] = [];
  const storage = new Map<string, string>();
  if (stored !== null) {
    storage.set(THEME_STORAGE_KEY, stored);
  }
  let currentCookie = cookie;

  const doc = {
    documentElement: {
      classList: {
        toggle(token: string, force?: boolean) {
          if (force === undefined) {
            if (classes.has(token)) classes.delete(token);
            else classes.add(token);
          } else if (force) {
            classes.add(token);
          } else {
            classes.delete(token);
          }
        },
        contains(token: string) {
          return classes.has(token);
        }
      }
    },
    get cookie() {
      return currentCookie;
    },
    set cookie(val: string) {
      cookieWrites.push(val);
      const kv = val.split(";")[0];
      const eq = kv.indexOf("=");
      if (eq > 0) {
        const k = kv.slice(0, eq).trim();
        const v = kv.slice(eq + 1).trim();
        currentCookie = `${k}=${v}`;
      }
    }
  };

  const win = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null
    },
    matchMedia: () => ({ matches: prefersDark })
  };

  vm.runInNewContext(THEME_BOOTSTRAP_SCRIPT, {
    window: win,
    document: doc
  });

  return {
    isDark: classes.has("dark"),
    cookieWrites,
    currentCookie
  };
}

describe("Dark-mode zero-FOUC theme helpers", () => {
  it("resolves initial SSR theme strictly from cookie", () => {
    expect(resolveInitialTheme("dark")).toBe("dark");
    expect(resolveInitialTheme("light")).toBe("light");
    expect(resolveInitialTheme(undefined)).toBe("light");
    expect(resolveInitialTheme(null)).toBe("light");
    expect(resolveInitialTheme("invalid")).toBe("light");
    expect(buildThemeCookieHeader("dark")).toContain(`${THEME_COOKIE_NAME}=dark`);
    expect(buildThemeCookieHeader("light")).toContain("SameSite=Lax");
  });

  it("applies dark class synchronously before paint and backfills cookie for legacy localStorage users", () => {
    const legacyDark = runBootstrapScript({ stored: "true", cookie: "" });
    expect(legacyDark.isDark).toBe(true);
    expect(legacyDark.currentCookie).toBe(`${THEME_COOKIE_NAME}=dark`);

    const storedLightOverridesDarkCookie = runBootstrapScript({
      stored: "false",
      cookie: `${THEME_COOKIE_NAME}=dark`
    });
    expect(storedLightOverridesDarkCookie.isDark).toBe(false);
    expect(storedLightOverridesDarkCookie.currentCookie).toBe(`${THEME_COOKIE_NAME}=light`);

    const cookieOnlyDark = runBootstrapScript({
      stored: null,
      cookie: `${THEME_COOKIE_NAME}=dark`
    });
    expect(cookieOnlyDark.isDark).toBe(true);
    expect(cookieOnlyDark.cookieWrites).toHaveLength(0);

    const mediaPrefersDark = runBootstrapScript({
      stored: null,
      cookie: "",
      prefersDark: true
    });
    expect(mediaPrefersDark.isDark).toBe(true);
    expect(mediaPrefersDark.currentCookie).toBe(`${THEME_COOKIE_NAME}=dark`);
  });

  it("wires SSR initial theme cookie, suppressHydrationWarning, inline bootstrap script, and Navbar sync", () => {
    const layoutSrc = readFileSync(resolve(ROOT, "app/layout.tsx"), "utf8").replace(/\r\n/g, "\n");
    const navbarSrc = readFileSync(resolve(ROOT, "src/components/navbar/index.tsx"), "utf8").replace(
      /\r\n/g,
      "\n"
    );

    expect(layoutSrc).toContain("resolveInitialTheme");
    expect(layoutSrc).toContain("THEME_BOOTSTRAP_SCRIPT");
    expect(layoutSrc).toContain("pickClientMessages");
    expect(layoutSrc).toContain("suppressHydrationWarning");
    expect(layoutSrc).toContain("dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }}");
    expect(navbarSrc).toContain("buildThemeCookieHeader");
    expect(navbarSrc).toContain("THEME_STORAGE_KEY");
  });
});

describe("pickClientMessages pruning & full client key coverage", () => {
  it("shrinks serialized client payload by >50% for both locales and drops server-only namespaces", () => {
    for (const [label, full] of [
      ["en", enMessages],
      ["zh-CN", zhMessages]
    ] as const) {
      const pruned = pickClientMessages(full as Record<string, unknown>);
      const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
      const prunedBytes = Buffer.byteLength(JSON.stringify(pruned), "utf8");
      const reduction = (fullBytes - prunedBytes) / fullBytes;

      expect(reduction, `${label} reduction=${reduction.toFixed(3)}`).toBeGreaterThan(0.5);
      for (const excluded of [
        "home",
        "events",
        "project",
        "device",
        "login",
        "subscription",
        "onboarding",
        "budgetBanner",
        "timezone",
        "common"
      ]) {
        expect(pruned).not.toHaveProperty(excluded);
      }
      expect(getNestedPath(pruned, "app.name")).toBe("Tokenizer");
      expect(getNestedPath(pruned, "harness.detail")).toBeUndefined();
      expect(getNestedPath(pruned, "devices.columns")).toBeUndefined();
      expect(getNestedPath(pruned, "modelDetail.title")).toBeUndefined();
    }
  });

  it('covers every literal translation key used inside every "use client" component', () => {
    const prunedEn = pickClientMessages(enMessages as Record<string, unknown>);
    const prunedZh = pickClientMessages(zhMessages as Record<string, unknown>);
    const clientFiles = [
      ...walkTsFiles(resolve(ROOT, "app")),
      ...walkTsFiles(resolve(ROOT, "src/components"))
    ].filter((file) => {
      const src = readFileSync(file, "utf8");
      return /^["']use client["']/m.test(src);
    });

    expect(clientFiles.length).toBeGreaterThan(10);

    for (const file of clientFiles) {
      const src = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      const translatorDecls = [...src.matchAll(/\bconst\s+(\w+)\s*=\s*useTranslations\((?:"([^"]+)")?\)/g)];
      if (translatorDecls.length === 0) continue;

      for (const match of translatorDecls) {
        const fnName = match[1];
        const prefix = match[2] ?? "";
        const callRegex = new RegExp(`\\b${fnName}\\(\\s*"([^"]+)"`, "g");
        for (const callMatch of src.matchAll(callRegex)) {
          const key = callMatch[1];
          const fullPath = prefix ? `${prefix}.${key}` : key;
          expect(
            getNestedPath(prunedEn, fullPath),
            `Missing ${fullPath} in pruned en (${file})`
          ).toBeDefined();
          expect(
            getNestedPath(prunedZh, fullPath),
            `Missing ${fullPath} in pruned zh-CN (${file})`
          ).toBeDefined();
        }
      }
    }
  });
});
