import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const ROOT = resolve(__dirname, "..", "..");

function flattenKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out.push(...flattenKeys(v, p));
    } else {
      out.push(p);
    }
  }
  return out.sort();
}

describe("frontend code review fixes (Batch 5)", () => {
  it("keeps en.json and zh-CN.json 100% key-symmetric with zero hardcoded Asia/Shanghai", () => {
    const enRaw = readFileSync(resolve(ROOT, "messages/en.json"), "utf8");
    const zhRaw = readFileSync(resolve(ROOT, "messages/zh-CN.json"), "utf8");
    expect(enRaw).not.toContain("Asia/Shanghai");
    expect(zhRaw).not.toContain("Asia/Shanghai");
    expect(flattenKeys(JSON.parse(enRaw))).toEqual(flattenKeys(JSON.parse(zhRaw)));
  });

  it("renders OnboardingCard using next-intl translations rather than hardcoded copy", async () => {
    (globalThis as unknown as { React: typeof React }).React = React;
    vi.resetModules();
    vi.doMock("next-intl/server", () => ({
      getTranslations: async () => (key: string) => `[i18n:${key}]`,
    }));
    vi.doMock("@/components/card", () => ({
      default: ({ children }: { children: React.ReactNode }) =>
        React.createElement("div", { "data-card": "1" }, children),
    }));
    vi.doMock("../../app/_components/enroll-flow-card", () => ({
      EnrollFlowCard: () => React.createElement("div", { "data-enroll": "1" }),
    }));
    const { OnboardingCard } = await import("../../app/_components/onboarding-card");
    const html = renderToStaticMarkup(await OnboardingCard());
    expect(html).toContain("[i18n:title]");
    expect(html).toContain("[i18n:step1Title]");
    expect(html).toContain("[i18n:step3Desc]");
    expect(html).not.toContain("欢迎使用 Tokenizer");
  });

  it("fixes UI resilience, empty states, overflow wrappers, and accessibility attributes", () => {
    const pricingActions = readFileSync(resolve(ROOT, "app/admin/pricing/pricing-actions.tsx"), "utf8");
    expect(pricingActions).toContain("catch (e)");
    expect(pricingActions).toContain('aria-label={`${modelKey} ${field} price`}');
    expect(pricingActions).toContain('role={isError ? "alert" : undefined}');
    expect(pricingActions).toContain('role="alert"');

    const gateActions = readFileSync(resolve(ROOT, "app/harness/gate-actions.tsx"), "utf8");
    expect(gateActions).toContain('aria-label={t("notePlaceholder")}');
    expect(gateActions).toContain('role="alert"');

    const harnessPage = readFileSync(resolve(ROOT, "app/harness/page.tsx"), "utf8");
    expect(harnessPage).toContain('g.decisionAction === "approve"');
    expect(harnessPage).toContain("bg-red-100 text-red-700");

    const modeEditor = readFileSync(resolve(ROOT, "app/harness/[id]/mode-editor.tsx"), "utf8");
    expect(modeEditor).toMatch(/<fieldset[^>]*>\s*<legend/);

    const eventsPage = readFileSync(resolve(ROOT, "app/events/page.tsx"), "utf8");
    expect(eventsPage).toContain('events.subtitlePaged');
    expect(eventsPage).toContain('events.emptyPaged');
    expect(eventsPage).toContain('colSpan={11}');

    const devicesPage = readFileSync(resolve(ROOT, "app/devices/page.tsx"), "utf8");
    expect(devicesPage).toContain('devices.empty');
    expect(devicesPage).toContain('colSpan={10}');

    for (const rel of [
      "app/projects/[id]/page.tsx",
      "app/devices/[id]/page.tsx",
      "app/models/[model]/page.tsx",
    ]) {
      const src = readFileSync(resolve(ROOT, rel), "utf8");
      const tableCount = (src.match(/<table\b/g) ?? []).length;
      const overflowCount = (src.match(/className="overflow-x-auto"/g) ?? []).length;
      expect(overflowCount).toBeGreaterThanOrEqual(tableCount);
      expect(src).toContain('common.emptyTable');
      expect(src).toContain('common.recentEventsLimit');
    }
  });
});
