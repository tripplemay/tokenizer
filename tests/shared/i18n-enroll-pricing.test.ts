import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../../messages/en.json";
import zhMessages from "../../messages/zh-CN.json";
import { pickClientMessages } from "../../src/shared/client-messages";
import { formatEnrollmentSuccessHeading } from "../../src/shared/enrollment-status";

const state = vi.hoisted(() => ({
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
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() })
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children)
}));
vi.mock("@/server/auth-session", () => ({
  requireAdmin: async () => undefined
}));
vi.mock("@/server/pricing/queue", () => ({
  getPricingQueue: async () => ({ rows: state.queueRows, counts: state.counts })
}));
vi.mock("@/server/pricing/trigger", () => ({
  isAutoPricingEnabled: () => state.autoEnabled
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async (namespace?: string) => {
    const root = state.locale === "en" ? enMessages : zhMessages;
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

import { EnrollFlowCard } from "../../app/_components/enroll-flow-card";
import PricingAdminPage from "../../app/admin/pricing/page";
import { PricingRowActions, ScanButton } from "../../app/admin/pricing/pricing-actions";

afterAll(() => vi.unstubAllGlobals());

function flattenLeafPaths(obj: unknown, prefix = ""): Array<[string, unknown]> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return [[prefix, obj]];
  }
  const out: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out.push(...flattenLeafPaths(v, next));
    } else {
      out.push([next, v]);
    }
  }
  return out;
}

const CJK_RE = /[\u4e00-\u9fff]/;

function renderClient(locale: "en" | "zh-CN", el: React.ReactElement): string {
  const full = locale === "en" ? enMessages : zhMessages;
  return renderToStaticMarkup(
    React.createElement(NextIntlClientProvider, {
      locale,
      timeZone: "UTC",
      messages: pickClientMessages(full),
      children: el
    })
  );
}

describe("i18n symmetry & EnrollFlowCard / admin/pricing localization", () => {
  beforeEach(() => {
    state.locale = "en";
    state.queueRows = [];
    state.counts = {};
    state.autoEnabled = false;
  });

  it("maintains 100% recursive key parity and non-empty leaf strings between en.json and zh-CN.json", () => {
    const enLeaves = new Map(flattenLeafPaths(enMessages));
    const zhLeaves = new Map(flattenLeafPaths(zhMessages));

    const missingInZh = [...enLeaves.keys()].filter((k) => !zhLeaves.has(k));
    const extraInZh = [...zhLeaves.keys()].filter((k) => !enLeaves.has(k));
    expect(missingInZh).toEqual([]);
    expect(extraInZh).toEqual([]);

    for (const [k, v] of enLeaves) {
      expect(typeof v, `en leaf ${k}`).toBe("string");
      expect((v as string).length, `empty en leaf ${k}`).toBeGreaterThan(0);
    }
    for (const [k, v] of zhLeaves) {
      expect(typeof v, `zh leaf ${k}`).toBe("string");
      expect((v as string).length, `empty zh leaf ${k}`).toBeGreaterThan(0);
    }
  });

  it("preserves backward-compatible 1-arg formatEnrollmentSuccessHeading and supports localized labels", () => {
    expect(formatEnrollmentSuccessHeading("Mac Studio")).toBe("已连接:Mac Studio");
    expect(formatEnrollmentSuccessHeading(null)).toBe("新设备已连接");
    expect(
      formatEnrollmentSuccessHeading("Mac Studio", {
        connectedPrefix: "Connected: ",
        newDeviceConnected: "New device connected"
      })
    ).toBe("Connected: Mac Studio");
    expect(
      formatEnrollmentSuccessHeading("   ", {
        connectedPrefix: "Connected: ",
        newDeviceConnected: "New device connected"
      })
    ).toBe("New device connected");
  });

  it("renders EnrollFlowCard and PricingRowActions / ScanButton cleanly in en (zero CJK) and zh-CN", () => {
    const enrollEn = renderClient("en", React.createElement(EnrollFlowCard, {}));
    expect(enrollEn).toContain("Generate install command");
    expect(enrollEn).not.toMatch(CJK_RE);

    const enrollZh = renderClient("zh-CN", React.createElement(EnrollFlowCard, {}));
    expect(enrollZh).toContain("生成安装命令");

    const actionsEn = renderClient(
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
      )
    );
    expect(actionsEn).toContain("Scan now");
    expect(actionsEn).toContain("Approve");
    expect(actionsEn).toContain("Edit");
    expect(actionsEn).toContain("Reject");
    expect(actionsEn).toContain("Re-lookup");
    expect(actionsEn).not.toMatch(CJK_RE);

    const actionsZh = renderClient(
      "zh-CN",
      React.createElement(
        "div",
        null,
        React.createElement(ScanButton, {}),
        React.createElement(PricingRowActions, {
          modelKey: "claude-sonnet-4-6",
          status: "pending_review",
          price: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 }
        })
      )
    );
    expect(actionsZh).toContain("立即扫描");
    expect(actionsZh).toContain("批准");
    expect(actionsZh).toContain("编辑");
    expect(actionsZh).toContain("拒绝");
    expect(actionsZh).toContain("重新查价");
  });

  it("renders /admin/pricing PricingAdminPage in both en (zero CJK) and zh-CN", async () => {
    state.queueRows = [
      {
        id: "p1",
        modelKey: "claude-sonnet-4-6",
        status: "pending_review",
        billableTokens: 12_345,
        input: 3,
        cacheRead: 0.3,
        cacheWrite: 3.75,
        output: 15,
        source: "litellm",
        sourceUrl: null,
        confidence: "high",
        notes: null
      }
    ];
    state.counts = { pending_review: 1 };

    state.locale = "en";
    const enHtml = renderClient("en", await PricingAdminPage());
    expect(enHtml).toContain("Model pricing");
    expect(enHtml).toContain("1 tracked");
    expect(enHtml).toContain("pending review");
    expect(enHtml).not.toMatch(CJK_RE);

    state.locale = "zh-CN";
    const zhHtml = renderClient("zh-CN", await PricingAdminPage());
    expect(zhHtml).toContain("模型定价");
    expect(zhHtml).toContain("已追踪 1 个");
    expect(zhHtml).toContain("待审核");
    expect(zhHtml).toContain("计费 tokens");
  });
});
