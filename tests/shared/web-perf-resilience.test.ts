import React from "react";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn()
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh })
}));

vi.mock("next/link", () => ({
  default: (props: Record<string, unknown> & { children?: React.ReactNode; href?: string }) => {
    const { href, prefetch: _prefetch, ...rest } = props;
    return React.createElement("a", { ...rest, href: String(href ?? "") }, props.children);
  }
}));

import AppError, { isLikelyNetworkError } from "../../app/error";
import GlobalError from "../../app/global-error";
import { isInternalNavigationTarget } from "../../app/_components/navigation-progress";

const ROOT = process.cwd();
const zhMessages = JSON.parse(readFileSync(resolve(ROOT, "messages/zh-CN.json"), "utf8"));
const enMessages = JSON.parse(readFileSync(resolve(ROOT, "messages/en.json"), "utf8"));

describe("Navigation UX, streaming, CSS cleanup & resilience (F003)", () => {
  it("renders bilingual AppError & GlobalError boundaries with retry/reload controls", () => {
    expect(isLikelyNetworkError(new TypeError("network error"))).toBe(true);
    expect(isLikelyNetworkError(new Error("ChunkLoadError: Loading chunk 123 failed"))).toBe(true);
    expect(isLikelyNetworkError(new Error("Unexpected database failure"))).toBe(false);

    const errHtml = renderToStaticMarkup(
      React.createElement(NextIntlClientProvider, {
        locale: "zh-CN",
        timeZone: "Asia/Shanghai",
        messages: zhMessages,
        children: React.createElement(AppError, {
          error: new TypeError("network error"),
          reset: () => {}
        })
      })
    );
    expect(errHtml).toContain("页面暂时无法加载");
    expect(errHtml).toContain("网络");
    expect(errHtml).toContain("重试");
    expect(errHtml).toContain("刷新页面");
    expect(errHtml).toContain('href="/"');

    const globalHtml = renderToStaticMarkup(
      React.createElement(GlobalError, { error: new Error("boom"), reset: () => {} })
    );
    expect(globalHtml).toContain("Retry");
    expect(globalHtml).toContain("Reload");
  });

  it("maintains errorBoundary translation key parity in zh-CN and en", () => {
    const zhKeys = Object.keys(zhMessages.errorBoundary ?? {}).sort();
    const enKeys = Object.keys(enMessages.errorBoundary ?? {}).sort();
    expect(zhKeys).toEqual(["backHome", "genericHint", "networkHint", "reload", "retry", "title"]);
    expect(enKeys).toEqual(zhKeys);
  });

  it("filters internal navigation click targets accurately for NavigationProgress", () => {
    const mkAnchor = (href: string, target = "", download = false) =>
      ({
        href,
        target,
        hasAttribute: (name: string) => name === "download" && download
      }) as unknown as HTMLAnchorElement;

    expect(isInternalNavigationTarget(mkAnchor("https://token.vpanel.cc/events"), "https://token.vpanel.cc/")).toBe(true);
    expect(isInternalNavigationTarget(mkAnchor("https://token.vpanel.cc/"), "https://token.vpanel.cc/")).toBe(false);
    expect(isInternalNavigationTarget(mkAnchor("https://evil.example/"), "https://token.vpanel.cc/")).toBe(false);
    expect(isInternalNavigationTarget(mkAnchor("https://token.vpanel.cc/events", "_blank"), "https://token.vpanel.cc/")).toBe(false);
    expect(isInternalNavigationTarget(mkAnchor("https://token.vpanel.cc/events", "", true), "https://token.vpanel.cc/")).toBe(false);
  });

  it("removes duplicate Tailwind directives, blocking Google Fonts @imports, and unused global CSS", () => {
    const indexCss = readFileSync(resolve(ROOT, "src/styles/index.css"), "utf8");
    const appCss = readFileSync(resolve(ROOT, "src/styles/App.css"), "utf8");
    const layoutTsx = readFileSync(resolve(ROOT, "app/layout.tsx"), "utf8");

    expect(indexCss).not.toContain("@tailwind");
    for (const css of [indexCss, appCss]) {
      expect(css).not.toContain("fonts.googleapis.com");
    }
    expect(existsSync(resolve(ROOT, "src/styles/MiniCalendar.css"))).toBe(false);
    expect(existsSync(resolve(ROOT, "src/styles/Contact.css"))).toBe(false);
    expect(layoutTsx).not.toContain("Contact.css");
    expect(layoutTsx).not.toContain("MiniCalendar.css");
  });

  it("provides route loading.tsx skeletons, valid favicon.ico, and Nginx non-buffering headers", async () => {
    for (const rel of ["app/loading.tsx", "app/events/loading.tsx", "app/devices/loading.tsx", "app/harness/loading.tsx"]) {
      expect(existsSync(resolve(ROOT, rel)), `${rel} must exist`).toBe(true);
    }

    const ico = readFileSync(resolve(ROOT, "app/favicon.ico"));
    expect(ico.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00]))).toBe(true);

    const nginxConf = readFileSync(resolve(ROOT, "deploy/nginx/tokenizer.conf"), "utf8");
    expect(nginxConf).toContain("proxy_buffering off;");
    expect(nginxConf).toContain("text/x-component");
    expect(nginxConf).not.toContain("$proxy_connection_upgrade");

    const nextCfgMod = await import("../../next.config.mjs");
    const headersFn = nextCfgMod.default.headers as (() => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>>) | undefined;
    expect(typeof headersFn).toBe("function");
    const rules = await headersFn!();
    expect(rules[0].headers).toContainEqual({ key: "X-Accel-Buffering", value: "no" });
  });
});
