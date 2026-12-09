"use client";

import { memo, useMemo } from "react";
import { useTranslations } from "next-intl";
import BarChart from "@/components/charts/BarChart";
import LineChart from "@/components/charts/LineChart";
import { chartTypeVisuals } from "@/shared/chart-type";
import { formatUsd } from "@/shared/format";
import { escapeHtml } from "@/shared/html-escape";
import { ChartA11ySummary } from "../_components/chart-a11y-summary";
import { ChartTypeToggle } from "../_components/chart-type-toggle";
import { useChartType } from "../_components/use-chart-type";

type SeriesItem = { name: string; data: number[] };

// Cycled palette — first 4 devices get accent colours, the rest cycle the
// neutral palette. Most users will have <5 devices so this is plenty.
const PALETTE = ["#4318FF", "#FF6F61", "#01B574", "#FFB547", "#6AD2FF", "#A3AED0", "#FF5630"];

function sameSeriesProps(
  prevDates: string[],
  prevSeries: SeriesItem[],
  nextDates: string[],
  nextSeries: SeriesItem[]
): boolean {
  if (prevDates !== nextDates) {
    if (prevDates.length !== nextDates.length) return false;
    for (let i = 0; i < prevDates.length; i += 1) {
      if (prevDates[i] !== nextDates[i]) return false;
    }
  }
  if (prevSeries !== nextSeries) {
    if (prevSeries.length !== nextSeries.length) return false;
    for (let i = 0; i < prevSeries.length; i += 1) {
      const a = prevSeries[i];
      const b = nextSeries[i];
      if (a.name !== b.name || a.data.length !== b.data.length) return false;
      for (let j = 0; j < a.data.length; j += 1) {
        if (a.data[j] !== b.data[j]) return false;
      }
    }
  }
  return true;
}

export const DailyDeviceCostChart = memo(
  function DailyDeviceCostChart({ dates, series }: { dates: string[]; series: SeriesItem[] }) {
    const t = useTranslations("chart");
    const [chartType, setChartType, chartTypeReady] = useChartType("daily-device-cost");
    // Per-device cost composes a daily total, so bar mode stacks. Line mode draws
    // one independent line per device (a stacked line reads as ambiguous bands).
    const visuals = chartTypeVisuals(chartType, { stacked: true });

    const colors = useMemo(
      () => series.map((_, i) => PALETTE[i % PALETTE.length]),
      [series]
    );
    // Pre-format dates strictly to YYYY-MM-DD so the tooltip stays consistent
    // regardless of locale.
    const safeDates = useMemo(() => dates.map((d) => d.slice(0, 10)), [dates]);

    const options = useMemo(
      () => ({
        chart: {
          type: visuals.apexType,
          toolbar: { show: false },
          zoom: { enabled: false },
          fontFamily: "DM Sans, sans-serif",
          stacked: visuals.stacked,
          animations: { dynamicAnimation: { enabled: false } }
        },
        legend: { show: true, position: "top" as const, horizontalAlign: "right" as const, labels: { colors: "#A3AED0" } },
        dataLabels: { enabled: false },
        stroke: visuals.stroke,
        colors,
        fill: visuals.fill,
        ...(visuals.plotOptions ? { plotOptions: visuals.plotOptions } : {}),
        xaxis: {
          type: "category" as const,
          categories: safeDates,
          labels: { style: { colors: "#A3AED0", fontSize: "12px", fontWeight: "500" } },
          axisBorder: { show: false },
          axisTicks: { show: false }
        },
        yaxis: {
          labels: {
            style: { colors: "#A3AED0", fontSize: "12px", fontWeight: "500" },
            formatter: (val: number) => formatUsd(val)
          },
          axisBorder: { show: false },
          axisTicks: { show: false }
        },
        grid: { borderColor: "#E0E5F2", strokeDashArray: 5 },
        tooltip: {
          enabled: true,
          shared: true,
          intersect: false,
          // Custom HTML so the popup has a proper background (the default
          // ApexCharts tooltip ships transparent and reads poorly on top of
          // the stacked series).
          custom: ({ series: s, dataPointIndex }: { series: number[][]; dataPointIndex: number }) => {
            const date = safeDates[dataPointIndex] ?? "";
            const rows = series
              .map((item, i) => {
                const value = Number(s[i]?.[dataPointIndex] ?? 0);
                if (value === 0) return "";
                return `
              <div class="duc-tooltip-row">
                <span class="duc-tooltip-label">
                  <span class="duc-tooltip-dot" style="background:${escapeHtml(colors[i])}"></span>${escapeHtml(item.name)}
                </span>
                <span class="duc-tooltip-value">${escapeHtml(formatUsd(value))}</span>
              </div>
            `;
              })
              .join("");
            return `<div class="duc-tooltip"><div class="duc-tooltip-title">${escapeHtml(date)}</div>${rows}</div>`;
          }
        }
      }),
      [visuals, safeDates, series, colors]
    );

    const label = t("dailyDeviceCostLabel");
    const { totalCost, tableRows } = useMemo(() => {
      let grandTotal = 0;
      const rows = safeDates.map((date, idx) => {
        let dayTotal = 0;
        const cells = series.map((s) => {
          const v = Number(s.data[idx] ?? 0);
          dayTotal += v;
          return formatUsd(v);
        });
        grandTotal += dayTotal;
        return [date, ...cells, formatUsd(dayTotal)];
      });
      return { totalCost: grandTotal, tableRows: rows };
    }, [safeDates, series]);
    const a11ySummary =
      safeDates.length > 0
        ? t("a11y.summaryTotal", { title: label, count: safeDates.length, total: formatUsd(totalCost) })
        : t("a11y.emptySummary", { title: label });

    return (
      <div role="region" aria-label={label} className="flex h-full flex-col">
        <div className="mb-1 flex justify-end">
          <ChartTypeToggle value={chartType} onChange={setChartType} />
        </div>
        <div className="min-h-0 flex-1">
          {chartType === "bar" ? (
            <BarChart chartData={series} chartOptions={options} ready={chartTypeReady} />
          ) : (
            <LineChart chartData={series} chartOptions={options} ready={chartTypeReady} />
          )}
        </div>
        <ChartA11ySummary
          title={label}
          summary={a11ySummary}
          toggleLabel={t("a11y.showDataTable", { count: tableRows.length })}
          caption={t("a11y.dataTableCaption", { title: label })}
          columns={[t("a11y.date"), ...series.map((s) => s.name), t("a11y.total")]}
          rows={tableRows}
        />
      </div>
    );
  },
  (prev, next) => sameSeriesProps(prev.dates, prev.series, next.dates, next.series)
);
