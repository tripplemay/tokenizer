import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  SafeApexChart,
  buildSafeChartConfig,
  destroyApexInstanceSafely,
  hasPlottableSeriesData,
  isValidChartContainerSize,
  sanitizeSeriesData
} from "@/components/charts/SafeApexChart";
import { AnimatedNumber } from "../../app/_components/animated-number";

describe("SafeApexChart & AnimatedNumber stability (F001)", () => {
  it("validates container dimensions strictly (>=16 finite px)", () => {
    expect(isValidChartContainerSize(null)).toBe(false);
    expect(isValidChartContainerSize(undefined)).toBe(false);
    expect(isValidChartContainerSize({ width: 0, height: 240 })).toBe(false);
    expect(isValidChartContainerSize({ width: Number.NaN, height: 240 })).toBe(false);
    expect(isValidChartContainerSize({ width: 15, height: 240 })).toBe(false);
    expect(isValidChartContainerSize({ width: 320, height: 240 })).toBe(true);
  });

  it("sanitizes non-finite values in numeric and XY series and detects empty data", () => {
    const cleaned = sanitizeSeriesData([
      {
        name: "Input",
        data: [
          { x: "2026-12-01", y: Number.NaN },
          { x: Number.NaN, y: 120 },
          { x: "2026-12-02", y: Number.POSITIVE_INFINITY },
          { x: "2026-12-03", y: 500 }
        ]
      },
      { name: "Flat", data: [Number.NaN, 10, -Infinity] }
    ]);

    expect(cleaned).toEqual([
      {
        name: "Input",
        data: [
          { x: "2026-12-01", y: 0 },
          { x: "2026-12-02", y: 0 },
          { x: "2026-12-03", y: 500 }
        ]
      },
      { name: "Flat", data: [0, 10, 0] }
    ]);
    expect(hasPlottableSeriesData(cleaned)).toBe(true);
    expect(hasPlottableSeriesData([{ name: "Empty", data: [] }])).toBe(false);
  });

  it("forces finite pixel dimensions and disables ApexCharts built-in resize listeners", () => {
    const config = buildSafeChartConfig({
      type: "bar",
      size: { width: 640.8, height: 288.2 },
      chartData: [{ name: "USD", data: [1, 2] }],
      chartOptions: {
        chart: { stacked: true, fontFamily: "DM Sans", parentHeightOffset: 15 },
        legend: { show: false }
      }
    });

    expect(config.chart).toMatchObject({
      type: "bar",
      stacked: true,
      width: 640,
      height: 288,
      parentHeightOffset: 0,
      redrawOnParentResize: false,
      redrawOnWindowResize: false
    });
  });

  it("decouples layout ResizeObserver container from out-of-flow ApexCharts mount host", () => {
    const html = renderToStaticMarkup(React.createElement(SafeApexChart, { type: "line", chartData: [] }));
    expect(html).toContain('class="relative h-full w-full min-h-[1px]"');
    expect(html).toContain('<div class="absolute inset-0"></div>');
    expect(html).not.toContain("overflow-hidden");

    const src = readFileSync(resolve(process.cwd(), "src/components/charts/SafeApexChart.tsx"), "utf8");
    expect(src).toContain("const el = containerRef.current;");
    expect(src).toContain("ro.observe(el);");
    expect(src).toContain("new ApexChartsCtor(chartEl, config)");
  });

  it("clears pending w.globals.resizeTimer and neutralizes resize hooks before destroy()", () => {
    vi.useFakeTimers();
    const timerSpy = vi.fn();
    const pendingTimer = setTimeout(timerSpy, 150);
    const destroySpy = vi.fn();
    const instance = {
      w: { globals: { resizeTimer: pendingTimer } },
      _windowResize: vi.fn(),
      update: vi.fn(),
      destroy: destroySpy
    };

    destroyApexInstanceSafely(instance);
    vi.advanceTimersByTime(500);

    expect(timerSpy).not.toHaveBeenCalled();
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(instance.w.globals.resizeTimer).toBeNull();
    vi.useRealTimers();
  });

  it("AnimatedNumber renders authoritative value immediately on SSR instead of 0", () => {
    const usdHtml = renderToStaticMarkup(React.createElement(AnimatedNumber, { value: 12.34, kind: "usd" }));
    expect(usdHtml).toBe("$12.34");

    const pctHtml = renderToStaticMarkup(React.createElement(AnimatedNumber, { value: 87.5, kind: "percent" }));
    expect(pctHtml).toBe("87.5%");
  });

  it("BarChart, LineChart, and Sparkline have zero react-apexcharts imports", () => {
    for (const rel of [
      "app/_components/sparkline.tsx",
      "src/components/charts/BarChart.tsx",
      "src/components/charts/LineChart.tsx"
    ]) {
      const src = readFileSync(resolve(process.cwd(), rel), "utf8");
      expect(src).not.toContain("react-apexcharts");
    }
  });
});
