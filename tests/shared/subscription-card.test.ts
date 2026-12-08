import * as React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orderQuotaAccounts, summarizeProviderQuota } from "@/shared/quota-presentation";
import type { QuotaLatestProvider } from "@/server/quota";
import { createTranslator } from "next-intl";

const mocks = vi.hoisted(() => ({
  getQuotaLatest: vi.fn(),
  getUserTimezone: vi.fn(),
  getLocale: vi.fn(),
  getTranslations: vi.fn()
}));

vi.mock("@/server/quota", () => ({ getQuotaLatest: mocks.getQuotaLatest }));
vi.mock("@/server/timezone", () => ({ getUserTimezone: mocks.getUserTimezone }));
vi.mock("next-intl/server", () => ({
  getLocale: mocks.getLocale,
  getTranslations: mocks.getTranslations
}));

(globalThis as Record<string, unknown>).React = React;
const { SubscriptionCard } = await import("../../app/_components/subscription-card");

function account(accountKey: string, capturedAt = "2026-08-10T10:00:00.000Z"): QuotaLatestProvider {
  return {
    accountKey,
    capturedAt,
    capturedBy: null,
    windows: [
      {
        windowKey: "rate_limit_primary",
        capturedAt,
        utilization: 0.25,
        usedRaw: 25,
        limitRaw: 100,
        unit: "tokens",
        resetsAt: null,
        rawJson: null
      }
    ]
  };
}

async function render() {
  return renderToStaticMarkup(await SubscriptionCard({ userId: "user-1" }));
}

function setAccounts(accounts: QuotaLatestProvider[]) {
  mocks.getQuotaLatest.mockResolvedValue({ byProvider: {}, accountsByProvider: { "codex-chatgpt": accounts } });
}

describe("SubscriptionCard account rendering", () => {
  beforeEach(() => {
    mocks.getQuotaLatest.mockReset();
    mocks.getUserTimezone.mockResolvedValue("UTC");
    mocks.getLocale.mockResolvedValue("en");
    mocks.getTranslations.mockResolvedValue((key: string, values?: Record<string, string | number>) => {
      if (key === "subscription.codex.title") return "Codex / ChatGPT";
      if (key === "subscription.codex.accountLabel") return `Account: ${values?.account}`;
      if (key === "subscription.codex.rateRemaining") return `Remaining (${values?.window})`;
      if (key === "subscription.codex.otherAccounts") return `Other account snapshots (${values?.count})`;
      if (key === "subscription.codex.pendingRefresh") return "Awaiting refresh";
      if (key === "subscription.codex.unknownValue") return "Unknown";
      return key;
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T12:00:00.000Z"));
  });

  afterEach(() => vi.useRealTimers());

  it("renders one card for the single-account shape", async () => {
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: { "codex-chatgpt": account("account-a") },
      accountsByProvider: { "codex-chatgpt": [account("account-a")] }
    });

    const html = await render();

    expect(html.match(/Codex \/ ChatGPT/g)).toHaveLength(1);
    expect(html).toContain("Account: account-a");
    expect(html).not.toContain("lg:grid-cols-2");
    expect(html).not.toContain("<details");
  });

  it("renders a cached legacy response during rollout", async () => {
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: { "codex-chatgpt": account("legacy-account") }
    });

    const html = await render();

    expect(html).toContain("Account: legacy-account");
  });

  it("renders one Codex card with the latest account outside native collapsed details", async () => {
    const older = account("account-a");
    const newest = account("account-z", "2026-08-10T11:00:00.000Z");
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: { "codex-chatgpt": older },
      accountsByProvider: { "codex-chatgpt": [older, newest] }
    });

    const html = await render();

    expect(html.match(/Codex \/ ChatGPT/g)).toHaveLength(1);
    expect(html).toContain("Account: account-a");
    expect(html).toContain("Account: account-z");
    expect(html).not.toContain("lg:grid-cols-2");
    expect(html.match(/<details\b/g)).toHaveLength(1);
    expect(html.match(/shadow-3xl/g)).toHaveLength(1);
    expect(html).not.toMatch(/<details[^>]*\bopen\b/);
    expect(html).toMatch(/<summary[^>]*>Other account snapshots \(1\)<\/summary>/);
    expect(html.indexOf("Account: account-z")).toBeLessThan(html.indexOf("<details"));
    expect(html.indexOf("Account: account-a")).toBeGreaterThan(html.indexOf("<details"));
  });

  it("preserves the empty-state guidance", async () => {
    mocks.getQuotaLatest.mockResolvedValue({ byProvider: {}, accountsByProvider: {} });
    const html = await render();
    expect(html).toContain("subscription.empty.title");
    expect(html).toContain("https://github.com/openai/codex");
    expect(html).not.toContain("<details");
  });

  it("orders shuffled accounts by capture time without mutating the API array", () => {
    const accounts = [account("a"), account("z", "2026-08-10T11:00:00Z"), account("b", "2026-08-10T10:30:00Z")];
    expect(orderQuotaAccounts(accounts, Date.now()).map((item) => item.accountKey)).toEqual(["z", "b", "a"]);
    expect(accounts.map((item) => item.accountKey)).toEqual(["a", "z", "b"]);
  });

  it("uses accountKey as a deterministic tie-breaker, including equivalent ISO offsets", async () => {
    const accounts = [account("z"), account("b"), account("a", "2026-08-10T18:00:00+08:00")];
    mocks.getQuotaLatest.mockResolvedValue({ byProvider: {}, accountsByProvider: { "codex-chatgpt": accounts } });
    const html = await render();
    expect(html.indexOf("Account: a")).toBeLessThan(html.indexOf("<details"));
    expect(orderQuotaAccounts(accounts, Date.now()).map((item) => item.accountKey)).toEqual(["a", "b", "z"]);
  });

  it("places invalid and future account times after valid reports", () => {
    const accounts = [account("a", "invalid"), account("b", "2026-08-11T12:00:00Z"), account("z")];
    expect(orderQuotaAccounts(accounts, Date.now()).map((item) => item.accountKey)).toEqual(["z", "a", "b"]);
    expect(orderQuotaAccounts(accounts.slice(0, 2).reverse(), Date.now()).map((item) => item.accountKey)).toEqual(["a", "b"]);
  });

  it("keeps old rate limits stale even when the plan has just reported", async () => {
    const snapshot = account("partial", "2026-08-10T12:00:00Z");
    snapshot.windows.push({ ...snapshot.windows[0], windowKey: "plan", rawJson: { label: "Plus" } });
    snapshot.windows[0].capturedAt = "2026-08-10T11:00:00Z";
    snapshot.windows.push({ ...snapshot.windows[0], windowKey: "rate_limit_secondary", capturedAt: "2026-08-10T11:59:00Z", utilization: 0.4 });
    setAccounts([snapshot]);

    const html = await render();
    expect(html).toContain("Awaiting refresh");
    expect(html).not.toContain("75%");
    expect(html).toContain("60%");
    expect(html.match(/style="width:/g)).toHaveLength(1);
  });

  it.each(["rate_limit_primary", "rate_limit_secondary", "code_review_rate_limit_primary", "code_review_rate_limit_secondary"])("hides the current value when %s has reset", async (windowKey) => {
    const snapshot = account("reset", "2026-08-10T12:00:00Z");
    snapshot.windows[0].windowKey = windowKey;
    snapshot.windows[0].resetsAt = "2026-08-10T12:00:00Z";
    setAccounts([snapshot]);
    const html = await render();
    expect(html).toContain("Awaiting refresh");
    expect(html).not.toContain("75%");
    expect(html).not.toContain('style="width:');
  });

  it("does not borrow an account capture time for legacy windows", async () => {
    const snapshot = account("legacy", "2026-08-10T12:00:00Z");
    const { capturedAt: _capturedAt, ...legacyWindow } = snapshot.windows[0];
    mocks.getQuotaLatest.mockResolvedValue({ byProvider: { "codex-chatgpt": { ...snapshot, windows: [legacyWindow] } } });
    const html = await render();
    expect(html).toContain("Awaiting refresh");
    expect(html).not.toContain("75%");
  });

  it.each([NaN, Infinity, -Infinity, -0.1, 1.1, null])("renders unknown instead of an invalid utilization %s", async (utilization) => {
    const snapshot = account("invalid-utilization", "2026-08-10T12:00:00Z");
    snapshot.windows[0].utilization = utilization;
    setAccounts([snapshot]);
    const html = await render();
    expect(html).toContain("Unknown");
    expect(html).not.toContain("Awaiting refresh");
    expect(html).not.toMatch(/NaN%|Infinity%|style="width:/);
  });

  it.each([{ balance: 123.45 }, { unlimited: true }])("hides stale credit values %j using the credit row's own time", async (rawJson) => {
    const snapshot = account("credit", "2026-08-10T12:00:00Z");
    snapshot.windows.push({ ...snapshot.windows[0], windowKey: "credit_balance", capturedAt: "2026-08-10T11:00:00Z", rawJson });
    setAccounts([snapshot]);
    const html = await render();
    expect(html).toContain("75%");
    expect(html).toContain("Awaiting refresh");
    expect(html).not.toContain("$123.45");
    expect(html).not.toContain("∞");
  });

  it.each([[{ balance: 123.45 }, "$123.45"], [{ unlimited: true }, "∞"]])("preserves fresh credit values %j", async (rawJson, expected) => {
    const snapshot = account("credit", "2026-08-10T12:00:00Z");
    snapshot.windows = [{ ...snapshot.windows[0], windowKey: "credit_balance", rawJson }];
    setAccounts([snapshot]);
    expect(await render()).toContain(expected);
  });

  it.each([undefined, "invalid", "2026-08-10T12:00:00.001Z"])("hides credit balances with unknown/future capture %s", async (capturedAt) => {
    const snapshot = account("credit", "2026-08-10T12:00:00Z");
    const credit = { ...snapshot.windows[0], windowKey: "credit_balance", capturedAt, rawJson: { unlimited: true } };
    mocks.getQuotaLatest.mockResolvedValue({ byProvider: { "codex-chatgpt": { ...snapshot, windows: [credit] } } });
    const html = await render();
    expect(html).toContain("Awaiting refresh");
    expect(html).not.toContain("∞");
  });

  it("ships the account label in both locales with the same placeholder", () => {
    const en = JSON.parse(readFileSync("messages/en.json", "utf8"));
    const zh = JSON.parse(readFileSync("messages/zh-CN.json", "utf8"));

    expect(en.subscription.codex.accountLabel).toBe("Account: {account}");
    expect(zh.subscription.codex.accountLabel).toBe("账号：{account}");
  });

  describe.each(["en", "zh-CN"])("real %s translations", (locale) => {
    beforeEach(() => {
      const messages = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
      mocks.getLocale.mockResolvedValue(locale);
      mocks.getTranslations.mockResolvedValue(createTranslator({ locale, messages, onError: (error) => { throw error; } }));
      mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
    });

    it("shows independent capture times, absolute reset status and the last account report", async () => {
      const snapshot = account("latest-account", "2026-08-10T12:00:00Z");
      snapshot.capturedBy = { id: "device-1", name: "Laptop" };
      const base = snapshot.windows[0];
      snapshot.windows = [
        { ...base, windowKey: "plan", rawJson: { label: "Plus" } },
        { ...base, capturedAt: "2026-08-10T11:45:00Z", resetsAt: "2026-08-10T13:00:00Z" },
        { ...base, windowKey: "rate_limit_secondary", capturedAt: "2026-08-10T11:00:00Z", resetsAt: "2026-08-10T11:30:00Z", utilization: 0.1 },
        { ...base, windowKey: "code_review_rate_limit_primary" },
        { ...base, windowKey: "code_review_rate_limit_secondary" },
        { ...base, windowKey: "credit_balance", capturedAt: "2026-08-10T11:59:00Z", rawJson: { balance: 12 } }
      ];
      setAccounts([account("older-account"), snapshot]);

      const html = await render();
      expect(html).toContain(locale === "en" ? "Aug 10, 2026" : "2026年8月10日");
      for (const clock of ["19:45:00", "19:00:00", "19:30:00", "19:59:00", "20:00:00", "21:00:00"]) {
        expect(html).toContain(clock);
      }
      expect(html).toContain("GMT+8");
      expect(html).toContain(locale === "en" ? "Last reported:" : "最近上报：");
      expect(html).toContain(locale === "en" ? "Captured:" : "采集时间：");
      expect(html).toContain(locale === "en" ? "Reported plan: Plus" : "上报套餐：Plus");
      expect(html).toContain(locale === "en" ? "Resets at:" : "重置于：");
      expect(html).toContain(locale === "en" ? "Reset time passed:" : "重置时间已过：");
      expect(html).toContain(locale === "en" ? "Other account snapshots (1)" : "其他账号快照（1）");
      expect(html).toContain("Laptop");
      expect(html).not.toContain("90%");
      expect(html).not.toMatch(/subscription\.[a-zA-Z]|relative\.[a-zA-Z]|\{(?:time|count|plan|device|account)\}|Invalid Date|NaN|ago ago|前前|前后重置|resets in/i);
    });

    it("uses the user's timezone rather than the server's timezone", async () => {
      setAccounts([account("timezone", "2026-08-10T12:00:00Z")]);
      const shanghai = await render();
      mocks.getUserTimezone.mockResolvedValue("America/Los_Angeles");
      const losAngeles = await render();
      expect(shanghai).toContain("20:00:00");
      expect(losAngeles).toContain("05:00:00");
      expect(losAngeles).not.toContain("20:00:00");
      expect(mocks.getUserTimezone).toHaveBeenCalledWith("user-1");
    });

    it("labels invalid or future time metadata as unknown without throwing", async () => {
      const snapshot = account("invalid-times", "2026-08-10T12:00:00.001Z");
      snapshot.windows[0].resetsAt = "not-a-date";
      setAccounts([snapshot]);
      const html = await render();
      expect(html).toContain(locale === "en" ? "Capture time unknown" : "采集时间未知");
      expect(html).toContain(locale === "en" ? "Reset time unknown" : "重置时间未知");
      expect(html).toContain(locale === "en" ? "Last reported: Unknown" : "最近上报：未知");
      expect(html).not.toMatch(/subscription\.|Invalid Date|NaN|75%/);
    });

    it("keeps the translated empty-state installation guidance", async () => {
      setAccounts([]);
      const html = await render();
      expect(html).toContain(locale === "en" ? "No supported coding subscription detected" : "未检测到已配置的订阅工具");
      expect(html).not.toContain("subscription.");
    });
  });

  it("keeps all subscription keys and ICU placeholders aligned between locales", () => {
    function flatten(value: Record<string, unknown>, prefix = ""): Record<string, string> {
      return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
        const path = `${prefix}${key}`;
        return typeof entry === "string" ? [[path, entry]] : Object.entries(flatten(entry as Record<string, unknown>, `${path}.`));
      }));
    }
    const en = flatten(JSON.parse(readFileSync("messages/en.json", "utf8")).subscription);
    const zh = flatten(JSON.parse(readFileSync("messages/zh-CN.json", "utf8")).subscription);
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    for (const key of Object.keys(en)) {
      expect(zh[key].match(/\{[^}]+\}/g)?.sort() ?? [], key).toEqual(en[key].match(/\{[^}]+\}/g)?.sort() ?? []);
    }
  });
});

describe("SubscriptionCard Antigravity & multi-provider rendering", () => {
  afterEach(() => vi.useRealTimers());

  function agyProvider(capturedAt = "2026-12-06T11:55:00.000Z"): QuotaLatestProvider {
    return {
      accountKey: "install-uuid-1",
      capturedAt,
      capturedBy: { id: "dev-1", name: "MacBook-Air" },
      windows: [
        {
          windowKey: "gemini-weekly",
          capturedAt,
          utilization: 0.06301,
          usedRaw: null,
          limitRaw: null,
          unit: "percent",
          resetsAt: "2026-12-13T01:21:37.000Z",
          rawJson: { group: "Gemini Models", limit_window_seconds: 604800 },
        },
        {
          windowKey: "gemini-5h",
          capturedAt,
          utilization: 0.078109,
          usedRaw: null,
          limitRaw: null,
          unit: "percent",
          resetsAt: "2026-12-06T12:15:00.000Z",
          rawJson: { group: "Gemini Models", limit_window_seconds: 18000 },
        },
        {
          windowKey: "3p-5h",
          capturedAt,
          utilization: 0,
          usedRaw: null,
          limitRaw: null,
          unit: "percent",
          resetsAt: null,
          rawJson: { group: "Claude and GPT models", limit_window_seconds: 18000 },
        },
      ],
    };
  }

  it.each([
    { locale: "en", messages: JSON.parse(readFileSync("messages/en.json", "utf8")) },
    { locale: "zh-CN", messages: JSON.parse(readFileSync("messages/zh-CN.json", "utf8")) },
  ])("renders grouped Antigravity card alone without lg:grid-cols-2 ($locale)", async ({ locale, messages }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T12:00:00.000Z"));
    mocks.getLocale.mockResolvedValue(locale);
    mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
    mocks.getTranslations.mockResolvedValue(createTranslator({ locale, messages, onError: (e) => { throw e; } }));
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: { antigravity: agyProvider() },
      accountsByProvider: { antigravity: [agyProvider()] },
    });

    const html = await render();
    expect(html).toContain("Google Antigravity");
    expect(html).not.toContain("lg:grid-cols-2");
    expect(html).toContain("Gemini Models");
    expect(html).toContain("Claude and GPT models");
    expect(html).toContain("94%");
    expect(html).toContain("92%");
    expect(html).toContain("100%");
    expect(html).toContain("MacBook-Air");
    expect(html).not.toMatch(/Awaiting refresh|待刷新/);
  });

  it("renders Codex and Antigravity side-by-side inside lg:grid-cols-2 and marks stale Antigravity rows as awaiting refresh", async () => {
    const enMessages = JSON.parse(readFileSync("messages/en.json", "utf8"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T12:00:00.000Z"));
    mocks.getLocale.mockResolvedValue("en");
    mocks.getUserTimezone.mockResolvedValue("UTC");
    mocks.getTranslations.mockResolvedValue(createTranslator({ locale: "en", messages: enMessages, onError: (e) => { throw e; } }));
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: {
        "codex-chatgpt": account("acct-codex", "2026-12-06T11:58:00.000Z"),
        antigravity: agyProvider("2026-12-06T11:30:00.000Z"),
      },
      accountsByProvider: {
        "codex-chatgpt": [account("acct-codex", "2026-12-06T11:58:00.000Z")],
        antigravity: [agyProvider("2026-12-06T11:30:00.000Z")],
      },
    });

    const html = await render();
    expect(html).toContain("lg:grid-cols-2");
    expect(html).toContain("Codex / ChatGPT");
    expect(html).toContain("Google Antigravity");
    expect(html).toContain("75%");
    expect(html).toContain("Awaiting refresh");
  });

  function grokProvider(capturedAt = "2026-12-07T00:00:00.000Z"): QuotaLatestProvider {
    return {
      accountKey: "grok@example.com",
      capturedAt,
      capturedBy: { id: "dev-1", name: "MacBook-Air" },
      windows: [
        {
          windowKey: "plan",
          capturedAt,
          utilization: null,
          usedRaw: null,
          limitRaw: null,
          unit: "label",
          resetsAt: null,
          rawJson: { label: "supergrok" },
        },
        {
          windowKey: "credits_pool",
          capturedAt,
          utilization: 0.25,
          usedRaw: 37500,
          limitRaw: 150000,
          unit: "percent",
          resetsAt: "2026-12-14T00:00:00.000Z",
          rawJson: {
            limit_window_seconds: 604800,
            products: [{ product: "GrokBuild", usagePercent: 20 }],
          },
        },
      ],
    };
  }

  function cursorQuotaProvider(capturedAt = "2026-12-07T00:00:00.000Z"): QuotaLatestProvider {
    return {
      accountKey: "dev@cursor.sh",
      capturedAt,
      capturedBy: { id: "dev-1", name: "MacBook-Air" },
      windows: [
        {
          windowKey: "plan",
          capturedAt,
          utilization: null,
          usedRaw: null,
          limitRaw: null,
          unit: "label",
          resetsAt: null,
          rawJson: { label: "Premium" },
        },
        {
          windowKey: "plan_included",
          capturedAt,
          utilization: 0.4,
          usedRaw: 2400,
          limitRaw: 6000,
          unit: "percent",
          resetsAt: "2026-12-31T00:00:00.000Z",
          rawJson: { limit_window_seconds: 2592000 },
        },
      ],
    };
  }

  it.each([
    { locale: "en", messages: JSON.parse(readFileSync("messages/en.json", "utf8")) },
    { locale: "zh-CN", messages: JSON.parse(readFileSync("messages/zh-CN.json", "utf8")) },
  ])("renders Grok Build card alone without lg:grid-cols-2 and enforces 15m freshness ($locale)", async ({ locale, messages }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:05:00.000Z"));
    mocks.getLocale.mockResolvedValue(locale);
    mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
    mocks.getTranslations.mockResolvedValue(createTranslator({ locale, messages, onError: (e) => { throw e; } }));
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: { "grok-build": grokProvider() },
      accountsByProvider: { "grok-build": [grokProvider()] },
    });

    const html = await render();
    expect(html).toContain("Grok Build / xAI");
    expect(html).not.toContain("lg:grid-cols-2");
    expect(html).toContain("supergrok");
    expect(html).toContain("75%");
    expect(html).toContain("GrokBuild: 20%");
    expect(html).not.toMatch(/Awaiting refresh|待刷新|subscription\./);

    // Move clock past 15m TTL -> awaiting refresh & hides stale remaining/products
    vi.setSystemTime(new Date("2026-12-07T00:25:00.000Z"));
    const staleHtml = await render();
    expect(staleHtml).toContain(locale === "en" ? "Awaiting refresh" : "待刷新");
    expect(staleHtml).not.toContain("75%");
    expect(staleHtml).not.toContain("GrokBuild: 20%");
  });

  it("renders Cursor alone without lg:grid-cols-2, and all 4 providers together in lg:grid-cols-2", async () => {
    const enMessages = JSON.parse(readFileSync("messages/en.json", "utf8"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:05:00.000Z"));
    mocks.getLocale.mockResolvedValue("en");
    mocks.getUserTimezone.mockResolvedValue("UTC");
    mocks.getTranslations.mockResolvedValue(createTranslator({ locale: "en", messages: enMessages, onError: (e) => { throw e; } }));
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: { cursor: cursorQuotaProvider() },
      accountsByProvider: { cursor: [cursorQuotaProvider()] },
    });

    const cursorOnlyHtml = await render();
    expect(cursorOnlyHtml).toContain('data-provider="cursor"');
    expect(cursorOnlyHtml).toContain("Included quota remaining");
    expect(cursorOnlyHtml).toContain("60%");
    expect(cursorOnlyHtml).not.toContain("lg:grid-cols-2");

    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: {
        "codex-chatgpt": account("acct-codex", "2026-12-07T00:01:00.000Z"),
        antigravity: agyProvider("2026-12-07T00:01:00.000Z"),
        "grok-build": grokProvider("2026-12-07T00:01:00.000Z"),
        cursor: cursorQuotaProvider("2026-12-07T00:01:00.000Z"),
      },
      accountsByProvider: {
        "codex-chatgpt": [account("acct-codex", "2026-12-07T00:01:00.000Z")],
        antigravity: [agyProvider("2026-12-07T00:01:00.000Z")],
        "grok-build": [grokProvider("2026-12-07T00:01:00.000Z")],
        cursor: [cursorQuotaProvider("2026-12-07T00:01:00.000Z")],
      },
    });

    const fourUpHtml = await render();
    expect(fourUpHtml).toContain("lg:grid-cols-2");
    expect(fourUpHtml).toContain("Codex / ChatGPT");
    expect(fourUpHtml).toContain("Google Antigravity");
    expect(fourUpHtml).toContain("Grok Build / xAI");
    expect(fourUpHtml).toContain('data-provider="cursor"');
    expect(fourUpHtml).toContain('aria-expanded="false"');
    expect(fourUpHtml).toContain('data-quota-panel="true"');
    expect(fourUpHtml).toContain('data-summary-provider="codex-chatgpt"');
    expect(fourUpHtml).toContain('data-summary-provider="antigravity"');
    expect(fourUpHtml).toContain('data-summary-provider="grok-build"');
    expect(fourUpHtml).toContain('data-summary-provider="cursor"');
  });
});

describe("SubscriptionCard collapsible summary & summarizeProviderQuota", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("react");
    vi.resetModules();
  });

  it("summarizes bottleneck remaining percentage and tones across windows and accounts", () => {
    const now = Date.parse("2026-12-07T00:05:00.000Z");
    const freshAt = "2026-12-07T00:04:00.000Z";
    const staleAt = "2026-12-06T23:00:00.000Z";

    // Danger (<=10%) wins over healthy (95%) within the primary account.
    const codexDanger: QuotaLatestProvider = {
      accountKey: "acct-1",
      capturedAt: freshAt,
      capturedBy: null,
      windows: [
        { windowKey: "plan", capturedAt: freshAt, utilization: null, usedRaw: null, limitRaw: null, unit: "label", resetsAt: null, rawJson: { label: "Pro" } },
        { windowKey: "rate_limit_primary", capturedAt: freshAt, utilization: 0.05, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null },
        { windowKey: "rate_limit_secondary", capturedAt: freshAt, utilization: 0.9, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }
      ]
    };
    const codexSecondary: QuotaLatestProvider = {
      accountKey: "acct-2",
      capturedAt: staleAt,
      capturedBy: null,
      windows: [
        { windowKey: "rate_limit_primary", capturedAt: staleAt, utilization: 0.5, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }
      ]
    };
    expect(summarizeProviderQuota("codex-chatgpt", [codexDanger, codexSecondary], now)).toEqual({
      provider: "codex-chatgpt",
      remaining: 10,
      tone: "danger",
      accountCount: 2
    });

    // Mixed stale (would be 1%) + fresh (75%) -> ignores stale and reports 75% healthy.
    const mixed: QuotaLatestProvider = {
      accountKey: "acct-mix",
      capturedAt: freshAt,
      capturedBy: null,
      windows: [
        { windowKey: "rate_limit_primary", capturedAt: staleAt, utilization: 0.99, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null },
        { windowKey: "rate_limit_secondary", capturedAt: freshAt, utilization: 0.25, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }
      ]
    };
    expect(summarizeProviderQuota("codex-chatgpt", [mixed], now)).toEqual({
      provider: "codex-chatgpt",
      remaining: 75,
      tone: "healthy",
      accountCount: 1
    });

    // Warning boundary (<=30%, >10%).
    const warningCursor: QuotaLatestProvider = {
      accountKey: "acct-cur",
      capturedAt: freshAt,
      capturedBy: null,
      windows: [
        { windowKey: "plan_included", capturedAt: freshAt, utilization: 0.7, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }
      ]
    };
    expect(summarizeProviderQuota("cursor", [warningCursor], now)).toEqual({
      provider: "cursor",
      remaining: 30,
      tone: "warning",
      accountCount: 1
    });

    // All windows expired or reset -> pending.
    const expiredGrok: QuotaLatestProvider = {
      accountKey: "acct-grok",
      capturedAt: staleAt,
      capturedBy: null,
      windows: [
        { windowKey: "credits_pool", capturedAt: freshAt, utilization: 0.2, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: "2026-12-07T00:05:00.000Z", rawJson: null }
      ]
    };
    expect(summarizeProviderQuota("grok-build", [expiredGrok], now)).toEqual({
      provider: "grok-build",
      remaining: null,
      tone: "pending",
      accountCount: 1
    });

    // Fresh snapshot with invalid utilization -> unknown (not pending).
    const invalidAntigravity: QuotaLatestProvider = {
      accountKey: "acct-agy",
      capturedAt: freshAt,
      capturedBy: null,
      windows: [
        { windowKey: "gemini-5h", capturedAt: freshAt, utilization: Number.NaN, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }
      ]
    };
    expect(summarizeProviderQuota("antigravity", [invalidAntigravity], now)).toEqual({
      provider: "antigravity",
      remaining: null,
      tone: "unknown",
      accountCount: 1
    });
  });

  it("renders collapsed by default in SSR with severity accents, +N multi-account badge, and no stale leak", async () => {
    const enMessages = JSON.parse(readFileSync("messages/en.json", "utf8"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:05:00.000Z"));
    mocks.getLocale.mockResolvedValue("en");
    mocks.getUserTimezone.mockResolvedValue("UTC");
    mocks.getTranslations.mockResolvedValue(createTranslator({ locale: "en", messages: enMessages, onError: (e) => { throw e; } }));

    const primaryCodex: QuotaLatestProvider = {
      accountKey: "acct-1",
      capturedAt: "2026-12-07T00:04:00.000Z",
      capturedBy: null,
      windows: [
        { windowKey: "rate_limit_primary", capturedAt: "2026-12-07T00:04:00.000Z", utilization: 0.92, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }
      ]
    };
    const secondaryCodex = account("acct-2", "2026-12-06T20:00:00.000Z");
    const staleCursor: QuotaLatestProvider = {
      accountKey: "acct-cursor",
      capturedAt: "2026-12-06T20:00:00.000Z",
      capturedBy: null,
      windows: [
        { windowKey: "plan_included", capturedAt: "2026-12-06T20:00:00.000Z", utilization: 0.1, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }
      ]
    };

    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: {},
      accountsByProvider: {
        "codex-chatgpt": [primaryCodex, secondaryCodex],
        cursor: [staleCursor]
      }
    });

    const html = await render();
    expect(html).toContain("Coding quotas");
    expect(html).toContain("Show details");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/<div[^>]*hidden=""[^>]*class="hidden"[^>]*data-quota-panel="true"/);
    expect(html).toContain('data-summary-provider="codex-chatgpt" data-summary-tone="danger"');
    expect(html).toContain(">8%<");
    expect(html).toContain(">+1<");
    expect(html).toContain("border-red-200");
    expect(html).toContain('data-summary-provider="cursor" data-summary-tone="pending"');
    expect(html).toContain("Awaiting refresh");
    // Stale 90% remaining from cursor must not leak into summary bar or detail panel.
    expect(html).not.toContain("90%");
    // Outer wrapper does not add <details> or <Card> shadow-3xl.
    expect(html.match(/<details\b/g)).toHaveLength(1);
    expect(html.match(/shadow-3xl/g)).toHaveLength(2);
  });

  it("toggles expanded state on click and preserves expanded state across summary prop updates", async () => {
    vi.resetModules();
    let expandedState = false;
    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        useId: () => ":quota-panel:",
        useState: <T,>(initial: T) => {
          const val = (expandedState as unknown) as T;
          const setter = (next: T | ((prev: T) => T)) => {
            expandedState =
              typeof next === "function"
                ? ((next as (prev: T) => T)(val) as unknown as boolean)
                : (next as unknown as boolean);
          };
          return [typeof val === "boolean" ? val : initial, setter] as const;
        }
      };
    });

    const { SubscriptionCollapsible } = await import("../../app/_components/subscription-collapsible");
    const renderTree = (remaining: number) =>
      SubscriptionCollapsible({
        title: "Coding quotas",
        expandLabel: "Show details",
        collapseLabel: "Collapse",
        pendingRefreshLabel: "Awaiting refresh",
        summaries: [{ provider: "codex-chatgpt", label: "Codex", remaining, tone: "healthy", accountCount: 1 }],
        children: React.createElement("div", null, "Cards body")
      });

    // Initial mount: collapsed.
    const initialEl = renderTree(75) as React.ReactElement<{ children: React.ReactElement[] }>;
    const initialChildren = React.Children.toArray(initialEl.props.children) as React.ReactElement[];
    const initialBtn = initialChildren[0] as React.ReactElement<{ "aria-expanded": boolean; onClick: () => void }>;
    const initialPanel = initialChildren[1] as React.ReactElement<{ hidden: boolean; className: string }>;
    expect(initialBtn.props["aria-expanded"]).toBe(false);
    expect(initialPanel.props.hidden).toBe(true);
    expect(initialPanel.props.className).toBe("hidden");

    // User clicks to expand.
    initialBtn.props.onClick();
    expect(expandedState).toBe(true);

    // AutoRefresh updates summaries prop without unmounting -> stays expanded.
    const refreshedEl = renderTree(72) as React.ReactElement<{ children: React.ReactElement[] }>;
    const refreshedChildren = React.Children.toArray(refreshedEl.props.children) as React.ReactElement[];
    const refreshedBtn = refreshedChildren[0] as React.ReactElement<{ "aria-expanded": boolean; onClick: () => void }>;
    const refreshedPanel = refreshedChildren[1] as React.ReactElement<{ hidden: boolean; className: string }>;
    expect(refreshedBtn.props["aria-expanded"]).toBe(true);
    expect(refreshedPanel.props.hidden).toBe(false);
    expect(refreshedPanel.props.className).toBe("mt-4");

    // Clicking again collapses it back.
    refreshedBtn.props.onClick();
    expect(expandedState).toBe(false);
  });

  it("summarizes Antigravity Gemini and Claude/GPT pools separately without external spend masking primary", () => {
    const now = Date.parse("2026-12-07T00:05:00.000Z");
    const freshAt = "2026-12-07T00:04:00.000Z";
    const staleAt = "2026-12-06T23:00:00.000Z";

    // Case 1: Gemini 92%/94% + Claude/GPT 50% -> primary 92% healthy + buckets [92, 50].
    const dualAccount: QuotaLatestProvider = {
      accountKey: "agy-dual",
      capturedAt: freshAt,
      capturedBy: null,
      windows: [
        { windowKey: "gemini-weekly", capturedAt: freshAt, utilization: 0.06, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Gemini Models" } },
        { windowKey: "gemini-5h", capturedAt: freshAt, utilization: 0.08, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Gemini Models" } },
        { windowKey: "3p-5h", capturedAt: freshAt, utilization: 0.5, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Claude and GPT models" } }
      ]
    };
    expect(summarizeProviderQuota("antigravity", [dualAccount], now)).toEqual({
      provider: "antigravity",
      remaining: 92,
      tone: "healthy",
      accountCount: 1,
      buckets: [
        { key: "gemini", remaining: 92, tone: "healthy", isPrimary: true },
        { key: "thirdParty", remaining: 50, tone: "healthy", isPrimary: false }
      ]
    });

    // Case 2: Gemini 92% + Claude/GPT 8% (danger) -> top-level stays healthy, thirdParty bucket is danger.
    const lowExternal: QuotaLatestProvider = {
      ...dualAccount,
      windows: [
        dualAccount.windows[1],
        { windowKey: "3p-5h", capturedAt: freshAt, utilization: 0.92, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Claude and GPT models" } }
      ]
    };
    expect(summarizeProviderQuota("antigravity", [lowExternal], now)).toEqual({
      provider: "antigravity",
      remaining: 92,
      tone: "healthy",
      accountCount: 1,
      buckets: [
        { key: "gemini", remaining: 92, tone: "healthy", isPrimary: true },
        { key: "thirdParty", remaining: 8, tone: "danger", isPrimary: false }
      ]
    });

    // Case 3: Gemini 8% (danger) + Claude/GPT 90% -> top-level is danger (8%).
    const lowGemini: QuotaLatestProvider = {
      ...dualAccount,
      windows: [
        { windowKey: "gemini-5h", capturedAt: freshAt, utilization: 0.92, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Gemini Models" } },
        { windowKey: "3p-5h", capturedAt: freshAt, utilization: 0.1, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Claude and GPT models" } }
      ]
    };
    expect(summarizeProviderQuota("antigravity", [lowGemini], now)).toEqual({
      provider: "antigravity",
      remaining: 8,
      tone: "danger",
      accountCount: 1,
      buckets: [
        { key: "gemini", remaining: 8, tone: "danger", isPrimary: true },
        { key: "thirdParty", remaining: 90, tone: "healthy", isPrimary: false }
      ]
    });

    // Case 4: Mixed freshness (Gemini fresh 92%, Claude/GPT stale) -> thirdParty is pending, no stale leak.
    const mixedFresh: QuotaLatestProvider = {
      ...dualAccount,
      windows: [
        dualAccount.windows[1],
        { windowKey: "3p-5h", capturedAt: staleAt, utilization: 0.85, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Claude and GPT models" } }
      ]
    };
    expect(summarizeProviderQuota("antigravity", [mixedFresh], now)).toEqual({
      provider: "antigravity",
      remaining: 92,
      tone: "healthy",
      accountCount: 1,
      buckets: [
        { key: "gemini", remaining: 92, tone: "healthy", isPrimary: true },
        { key: "thirdParty", remaining: null, tone: "pending", isPrimary: false }
      ]
    });

    // Case 5: Both pools stale -> collapses cleanly to single pending without duplicate buckets.
    const allStale: QuotaLatestProvider = {
      accountKey: "agy-stale",
      capturedAt: staleAt,
      capturedBy: null,
      windows: [
        { windowKey: "gemini-5h", capturedAt: staleAt, utilization: 0.08, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Gemini Models" } },
        { windowKey: "3p-5h", capturedAt: staleAt, utilization: 0.5, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Claude and GPT models" } }
      ]
    };
    expect(summarizeProviderQuota("antigravity", [allStale], now)).toEqual({
      provider: "antigravity",
      remaining: null,
      tone: "pending",
      accountCount: 1
    });

    // Case 6: Gemini-only -> single value without buckets; third-party-only -> single Claude/GPT bucket; windowKey fallback when group absent.
    const geminiOnly: QuotaLatestProvider = {
      accountKey: "agy-gemini-only",
      capturedAt: freshAt,
      capturedBy: null,
      windows: [{ windowKey: "gemini-5h", capturedAt: freshAt, utilization: 0.12, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }]
    };
    expect(summarizeProviderQuota("antigravity", [geminiOnly], now)).toEqual({
      provider: "antigravity",
      remaining: 88,
      tone: "healthy",
      accountCount: 1
    });

    const thirdPartyOnly: QuotaLatestProvider = {
      accountKey: "agy-3p-only",
      capturedAt: freshAt,
      capturedBy: null,
      windows: [{ windowKey: "3p-5h", capturedAt: freshAt, utilization: 0.5, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: null }]
    };
    expect(summarizeProviderQuota("antigravity", [thirdPartyOnly], now)).toEqual({
      provider: "antigravity",
      remaining: 50,
      tone: "healthy",
      accountCount: 1,
      buckets: [{ key: "thirdParty", remaining: 50, tone: "healthy", isPrimary: false }]
    });
  });

  it("renders Antigravity dual-pool pill in SSR in both locales while bar border follows Gemini primary tone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:05:00.000Z"));
    const freshAt = "2026-12-07T00:04:00.000Z";
    const staleAt = "2026-12-06T23:00:00.000Z";

    const agyAccount: QuotaLatestProvider = {
      accountKey: "inst-1",
      capturedAt: freshAt,
      capturedBy: { id: "dev-1", name: "MacBook-Air" },
      windows: [
        { windowKey: "gemini-5h", capturedAt: freshAt, utilization: 0.08, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Gemini Models" } },
        { windowKey: "3p-5h", capturedAt: freshAt, utilization: 0.92, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Claude and GPT models" } }
      ]
    };

    for (const locale of ["en", "zh-CN"] as const) {
      const messages = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
      mocks.getLocale.mockResolvedValue(locale);
      mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
      mocks.getTranslations.mockResolvedValue(createTranslator({ locale, messages, onError: (e) => { throw e; } }));
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: { antigravity: agyAccount },
        accountsByProvider: { antigravity: [agyAccount] }
      });

      const html = await render();
      expect(html).toContain('data-summary-provider="antigravity" data-summary-tone="healthy"');
      expect(html).toContain('data-summary-bucket="gemini" data-summary-bucket-tone="healthy"');
      expect(html).toContain('data-summary-bucket="thirdParty" data-summary-bucket-tone="danger"');
      expect(html).toContain("Gemini");
      expect(html).toContain("92%");
      expect(html).toContain("Claude/GPT");
      expect(html).toContain("8%");
      // External pool <=10% must NOT dye the outer collapsible bar border red.
      expect(html).not.toContain("border-red-200");
    }

    // When both groups are stale, SSR collapses to single awaiting refresh without duplicate buckets.
    const zhMessages = JSON.parse(readFileSync("messages/zh-CN.json", "utf8"));
    mocks.getLocale.mockResolvedValue("zh-CN");
    mocks.getTranslations.mockResolvedValue(createTranslator({ locale: "zh-CN", messages: zhMessages, onError: (e) => { throw e; } }));
    mocks.getQuotaLatest.mockResolvedValue({
      byProvider: {},
      accountsByProvider: {
        antigravity: [
          {
            accountKey: "inst-stale",
            capturedAt: staleAt,
            capturedBy: null,
            windows: [
              { windowKey: "gemini-5h", capturedAt: staleAt, utilization: 0.08, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Gemini Models" } },
              { windowKey: "3p-5h", capturedAt: staleAt, utilization: 0.5, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, rawJson: { group: "Claude and GPT models" } }
            ]
          }
        ]
      }
    });
    const staleHtml = await render();
    expect(staleHtml).toContain('data-summary-provider="antigravity" data-summary-tone="pending"');
    expect(staleHtml).not.toContain("data-summary-bucket");
    expect(staleHtml).toContain("待刷新");
  });

  it("renders Kimi Code summary pill, 4 rate windows, fresh vs stale booster_wallet, and multi-account details", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T10:05:00.000Z"));
    const freshAt = "2026-12-08T10:04:00.000Z";
    const staleAt = "2026-12-08T09:00:00.000Z";
    const futureReset = "2026-12-31T00:00:00.000Z";

    const kimiPrimary: QuotaLatestProvider = {
      accountKey: "kimi-acct-1",
      capturedAt: freshAt,
      capturedBy: { id: "dev-1", name: "MacBook-Air" },
      windows: [
        { windowKey: "limit_month_code", capturedAt: freshAt, utilization: 0.72, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: futureReset, rawJson: { limit_window_seconds: 2_592_000 } },
        { windowKey: "limit_month_total", capturedAt: freshAt, utilization: 0.5, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: futureReset, rawJson: { limit_window_seconds: 2_592_000 } },
        { windowKey: "limit_7d", capturedAt: freshAt, utilization: 0.4, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: futureReset, rawJson: { limit_window_seconds: 604_800 } },
        { windowKey: "limit_5h", capturedAt: freshAt, utilization: 0.15, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: futureReset, rawJson: { limit_window_seconds: 18_000 } },
        {
          windowKey: "booster_wallet",
          capturedAt: freshAt,
          utilization: 0.35,
          usedRaw: 175,
          limitRaw: 500,
          unit: "cents",
          resetsAt: null,
          rawJson: {
            balanceCents: 325,
            totalCents: 500,
            monthlyChargeLimitEnabled: true,
            monthlyUsedCents: 175,
            monthlyChargeLimitCents: 1000,
            currency: "USD"
          }
        }
      ]
    };

    const kimiSecondary: QuotaLatestProvider = {
      accountKey: "kimi-acct-2",
      capturedAt: staleAt,
      capturedBy: null,
      windows: [
        { windowKey: "limit_month_code", capturedAt: staleAt, utilization: 0.2, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: futureReset, rawJson: { limit_window_seconds: 2_592_000 } },
        {
          windowKey: "booster_wallet",
          capturedAt: staleAt,
          utilization: 0.9,
          usedRaw: 900,
          limitRaw: 1000,
          unit: "cents",
          resetsAt: null,
          rawJson: { balanceCents: 100, totalCents: 1000, currency: "USD" }
        }
      ]
    };

    for (const locale of ["en", "zh-CN"] as const) {
      const messages = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
      mocks.getLocale.mockResolvedValue(locale);
      mocks.getUserTimezone.mockResolvedValue("Asia/Shanghai");
      mocks.getTranslations.mockResolvedValue(createTranslator({ locale, messages, onError: (e) => { throw e; } }));
      mocks.getQuotaLatest.mockResolvedValue({
        byProvider: {},
        accountsByProvider: { "kimi-code": [kimiPrimary, kimiSecondary] }
      });

      const html = await render();
      expect(html).toContain('data-summary-provider="kimi-code" data-summary-tone="warning"');
      expect(html).toContain('data-provider="kimi-code"');
      expect(html).toContain('data-window-key="limit_month_code"');
      expect(html).toContain('data-window-key="limit_month_total"');
      expect(html).toContain('data-window-key="limit_7d"');
      expect(html).toContain('data-window-key="limit_5h"');
      expect(html).toContain('data-window-key="booster_wallet"');
      expect(html).toContain("$3.25");
      expect(html).toContain("$5.00");
      expect(html).toContain("$1.75");
      expect(html).toContain("$10.00");
      expect(html).toContain("28%");
      // Stale secondary account booster balance must render pendingRefresh, never stale $1.00
      expect(html).not.toContain("$1.00");
      expect(html).toContain("<details");
      expect(html).toContain("kimi-acct-2");
      expect(html).not.toContain("subscription.");
    }

    // No Kimi snapshot -> zero Kimi DOM elements
    mocks.getQuotaLatest.mockResolvedValue({ byProvider: {}, accountsByProvider: {} });
    const emptyHtml = await render();
    expect(emptyHtml).not.toContain('data-provider="kimi-code"');
    expect(emptyHtml).not.toContain('data-summary-provider="kimi-code"');
  });
});
