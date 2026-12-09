"use client";

import { memo, useMemo } from "react";
import { useTranslations } from "next-intl";
import BarChart from "@/components/charts/BarChart";
import LineChart from "@/components/charts/LineChart";
import { chartTypeVisuals } from "@/shared/chart-type";
import { formatTokens } from "@/shared/format";
import { escapeHtml } from "@/shared/html-escape";
import { ChartA11ySummary } from "./_components/chart-a11y-summary";
import { ChartTypeToggle } from "./_components/chart-type-toggle";
import { useChartType } from "./_components/use-chart-type";

type SeriesItem = { name: string; data: number[] };

// Brand-ish accent colours per source. Falls back to a neutral palette if a
// new source shows up.
const SOURCE_COLORS: Record<string, string> = {
  "claude-code": "#FF6F61",
  codex: "#4318FF",
  opencode: "#01B574",
  aider: "#FFB547",
  kimicode: "#D946EF",
  antigravity: "#0EA5E9",
  "grok-build": "#F97316",
  cursor: "#6366F1"
};
const FALLBACK_PALETTE = ["#FFB547", "#6AD2FF", "#A3AED0", "#FF5630"];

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

export const DailySourceChart = memo(
  function DailySourceChart({ dates, series }: { dates: string[]; series: SeriesItem[] }) {
    const t = useTranslations("chart");
    const [chartType, setChartType, chartTypeReady] = useChartType("daily-source");
    // Sources are shown at their true magnitude, never stacked — see the note
    // below — so bar mode draws grouped (side-by-side) columns.
    const visuals = chartTypeVisuals(chartType, { stacked: false });

    // Order series by their peak value DESCENDING so the largest source is
    // drawn first (behind), letting smaller sources stay visible on top.
    const orderedSeries = useMemo(
      () =>
        [...series].sort(
          (a, b) => (b.data.length ? Math.max(...b.data) : 0) - (a.data.length ? Math.max(...a.data) : 0)
        ),
      [series]
    );
    const colors = useMemo(
      () => orderedSeries.map((s, i) => SOURCE_COLORS[s.name] ?? FALLBACK_PALETTE[i % FALLBACK_PALETTE.length]),
      [orderedSeries]
    );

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
        // type: "category" + categories + number[] data is the combination that
        // makes discrete-day data line up with the axis labels.
        xaxis: {
          type: "category" as const,
          categories: dates,
          labels: { style: { colors: "#A3AED0", fontSize: "12px", fontWeight: "500" }, rotate: 0, hideOverlappingLabels: true },
          axisBorder: { show: false },
          axisTicks: { show: false }
        },
        yaxis: {
          labels: {
            style: { colors: "#A3AED0", fontSize: "12px", fontWeight: "500" },
            formatter: (val: number) => formatTokens(val)
          },
          axisBorder: { show: false },
          axisTicks: { show: false }
        },
        grid: { borderColor: "#E0E5F2", strokeDashArray: 5 },
        tooltip: {
          enabled: true,
          shared: true,
          intersect: false,
          // Use the same .duc-tooltip markup as the other charts so the hover
          // popup has a proper background in both light and dark mode (the
          // default ApexCharts tooltip ships transparent).
          custom: ({ series: s, dataPointIndex }: { series: number[][]; dataPointIndex: number }) => {
            const date = dates[dataPointIndex] ?? "";
            const rows = orderedSeries
              .map((item, i) => {
                const value = Number(s[i]?.[dataPointIndex] ?? 0);
                return `
              <div class="duc-tooltip-row">
                <span class="duc-tooltip-label">
                  <span class="duc-tooltip-dot" style="background:${escapeHtml(colors[i])}"></span>${escapeHtml(item.name)}
                </span>
                <span class="duc-tooltip-value">${escapeHtml(formatTokens(value))}</span>
              </div>
            `;
              })
              .join("");
            return `<div class="duc-tooltip"><div class="duc-tooltip-title">${escapeHtml(date)}</div>${rows}</div>`;
          }
        }
      }),
      [visuals, dates, orderedSeries, colors]
    );

    const label = t("dailySourceLabel");
    const { totalTokens, tableRows } = useMemo(() => {
      let grandTotal = 0;
      const rows = dates.map((date, idx) => {
        let dayTotal = 0;
        const cells = orderedSeries.map((s) => {
          const v = Number(s.data[idx] ?? 0);
          dayTotal += v;
          return formatTokens(v);
        });
        grandTotal += dayTotal;
        return [date, ...cells, formatTokens(dayTotal)];
      });
      return { totalTokens: grandTotal, tableRows: rows };
    }, [dates, orderedSeries]);
    const a11ySummary =
      dates.length > 0
        ? t("a11y.summaryTotal", { title: label, count: dates.length, total: formatTokens(totalTokens) })
        : t("a11y.emptySummary", { title: label });

    return (
      <div role="region" aria-label={label} className="flex h-full flex-col">
        <div className="mb-1 flex justify-end">
          <ChartTypeToggle value={chartType} onChange={setChartType} />
        </div>
        <div className="min-h-0 flex-1">
          {chartType === "bar" ? (
            <BarChart chartData={orderedSeries} chartOptions={options} ready={chartTypeReady} />
          ) : (
            <LineChart chartData={orderedSeries} chartOptions={options} ready={chartTypeReady} />
          )}
        </div>
        <ChartA11ySummary
          title={label}
          summary={a11ySummary}
          toggleLabel={t("a11y.showDataTable", { count: tableRows.length })}
          caption={t("a11y.dataTableCaption", { title: label })}
          columns={[t("a11y.date"), ...orderedSeries.map((s) => s.name), t("a11y.total")]}
          rows={tableRows}
        />
      </div>
    );
  },
  (prev, next) => sameSeriesProps(prev.dates, prev.series, next.dates, next.series)
);
