import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterAll, describe, expect, it, vi } from "vitest";
import enMessages from "../../messages/en.json";
import zhMessages from "../../messages/zh-CN.json";
import { pickClientMessages } from "../../src/shared/client-messages";

vi.stubGlobal("React", React);
vi.mock("@/components/charts/BarChart", () => ({
  default: () => React.createElement("div", { "data-testid": "mock-bar-chart" })
}));
vi.mock("@/components/charts/LineChart", () => ({
  default: () => React.createElement("div", { "data-testid": "mock-line-chart" })
}));

import { DailyUsageChart } from "../../app/daily-usage-chart";
import { DailyCostChart } from "../../app/daily-cost-chart";
import { DailySourceChart } from "../../app/daily-source-chart";
import { DailyDeviceCostChart } from "../../app/devices/daily-device-cost-chart";

afterAll(() => vi.unstubAllGlobals());

function renderWithLocale(locale: "en" | "zh-CN", element: React.ReactElement): string {
  const full = locale === "en" ? enMessages : zhMessages;
  return renderToStaticMarkup(
    React.createElement(NextIntlClientProvider, {
      locale,
      timeZone: "UTC",
      messages: pickClientMessages(full),
      children: element
    })
  );
}

describe("F-28 Accessible chart summaries and expandable data tables", () => {
  it.each([
    ["en", "Daily token usage chart", "View data table (2 rows)", "Input", "Output", "Total"],
    ["zh-CN", "每日 token 用量图表", "查看数据表（共 2 条）", "输入", "输出", "总计"]
  ] as const)("renders DailyUsageChart region, sr-only summary, and semantic table in %s", (locale, regionLabel, summaryToggle, colInput, colOutput, colTotal) => {
    const html = renderWithLocale(
      locale,
      React.createElement(DailyUsageChart, {
        data: [
          { date: "2026-12-07", inputTokens: 1200, outputTokens: 300, cachedInputTokens: 0, billableTokens: 1500 },
          { date: "2026-12-08", inputTokens: 2000, outputTokens: 500, cachedInputTokens: 0, billableTokens: 2500 }
        ]
      })
    );

    expect(html).toContain('role="region"');
    expect(html).toContain(`aria-label="${regionLabel}"`);
    expect(html).toContain('class="sr-only"');
    expect(html).toContain("<details");
    expect(html).toContain(summaryToggle);
    expect(html).toContain("<table");
    expect(html).toContain('<caption class="sr-only">');
    expect(html).toContain(`>${colInput}</th>`);
    expect(html).toContain(`>${colOutput}</th>`);
    expect(html).toContain(`>${colTotal}</th>`);
    expect(html).toContain('<th scope="row"');
    expect(html).toContain("2026-12-07");
    expect(html).toContain("4,000");
  });

  it("renders DailyCostChart, DailySourceChart, and DailyDeviceCostChart with regions and semantic tables in en & zh-CN", () => {
    const costHtmlEn = renderWithLocale(
      "en",
      React.createElement(DailyCostChart, {
        data: [{ date: "2026-12-08", cost: 1.25 }]
      })
    );
    expect(costHtmlEn).toContain('aria-label="Daily cost chart"');
    expect(costHtmlEn).toContain("$1.25");
    expect(costHtmlEn).toContain("<table");

    const sourceHtmlZh = renderWithLocale(
      "zh-CN",
      React.createElement(DailySourceChart, {
        dates: ["2026-12-08"],
        series: [
          { name: "claude-code", data: [1500] },
          { name: "codex", data: [500] }
        ]
      })
    );
    expect(sourceHtmlZh).toContain('aria-label="各来源每日用量图表"');
    expect(sourceHtmlZh).toContain(">claude-code</th>");
    expect(sourceHtmlZh).toContain(">codex</th>");
    expect(sourceHtmlZh).toContain("2,000");

    const deviceHtmlEn = renderWithLocale(
      "en",
      React.createElement(DailyDeviceCostChart, {
        dates: ["2026-12-08T00:00:00Z"],
        series: [{ name: "Studio Mac", data: [2.5] }]
      })
    );
    expect(deviceHtmlEn).toContain('aria-label="Daily cost by device chart"');
    expect(deviceHtmlEn).toContain(">Studio Mac</th>");
    expect(deviceHtmlEn).toContain("$2.50");
    expect(deviceHtmlEn).toContain("2026-12-08");
  });

  it("renders sr-only empty summary without empty details table when no data points exist", () => {
    const emptyEn = renderWithLocale(
      "en",
      React.createElement(DailyCostChart, { data: [] })
    );
    expect(emptyEn).toContain('aria-label="Daily cost chart"');
    expect(emptyEn).toContain("no data available");
    expect(emptyEn).not.toContain("<table");

    const emptyZh = renderWithLocale(
      "zh-CN",
      React.createElement(DailySourceChart, { dates: [], series: [] })
    );
    expect(emptyZh).toContain("暂无数据");
    expect(emptyZh).not.toContain("<table");
  });
});
