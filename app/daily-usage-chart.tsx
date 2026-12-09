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

type DailyRow = {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  billableTokens: number;
};

// When granularity is supplied (model detail page), buckets may be sub-day and
// the date string carries an hour ("2026-06-10T08:00"). We parse those into UTC
// timestamps so the datetime axis positions them correctly, and label tooltips
// down to the hour. Omitting the prop preserves the original daily behaviour for
// the dashboard and device pages.
type Granularity = "hour" | "day" | "week";

const INPUT_COLOR = "#4318FF";
const OUTPUT_COLOR = "#6AD2FF";

// Bucket key -> UTC timestamp. The key already encodes the user's wall clock, so
// reading it as UTC makes the datetime axis render that exact wall clock.
function bucketToTs(date: string, granularity: Granularity): number {
  return Date.parse(granularity === "hour" ? `${date}:00Z` : `${date}T00:00:00Z`);
}

function labelForTs(ts: number, granularity: Granularity): string {
  const iso = new Date(ts).toISOString();
  return granularity === "hour" ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

function sameUsageRows(prev: DailyRow[], next: DailyRow[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (
      a.date !== b.date ||
      a.inputTokens !== b.inputTokens ||
      a.outputTokens !== b.outputTokens ||
      a.cachedInputTokens !== b.cachedInputTokens ||
      a.billableTokens !== b.billableTokens
    ) {
      return false;
    }
  }
  return true;
}

export const DailyUsageChart = memo(
  function DailyUsageChart({ data, granularity }: { data: DailyRow[]; granularity?: Granularity }) {
    const t = useTranslations("chart");
    const inputLabel = t("input");
    const outputLabel = t("output");
    const [chartType, setChartType, chartTypeReady] = useChartType("daily-usage");
    const visuals = chartTypeVisuals(chartType);

    const series = useMemo(() => {
      const toX = (d: DailyRow) => (granularity ? bucketToTs(d.date, granularity) : d.date);
      return [
        { name: inputLabel, data: data.map((d) => ({ x: toX(d), y: d.inputTokens })) },
        { name: outputLabel, data: data.map((d) => ({ x: toX(d), y: d.outputTokens })) }
      ];
    }, [data, granularity, inputLabel, outputLabel]);

    const options = useMemo(() => {
      function tooltipHtml(date: string, input: number, output: number): string {
        return `
      <div class="duc-tooltip">
        <div class="duc-tooltip-title">${escapeHtml(date)}</div>
        <div class="duc-tooltip-row">
          <span class="duc-tooltip-label">
            <span class="duc-tooltip-dot" style="background:${escapeHtml(INPUT_COLOR)}"></span>${escapeHtml(inputLabel)}
          </span>
          <span class="duc-tooltip-value">${escapeHtml(formatTokens(input))}</span>
        </div>
        <div class="duc-tooltip-row">
          <span class="duc-tooltip-label">
            <span class="duc-tooltip-dot" style="background:${escapeHtml(OUTPUT_COLOR)}"></span>${escapeHtml(outputLabel)}
          </span>
          <span class="duc-tooltip-value">${escapeHtml(formatTokens(output))}</span>
        </div>
      </div>
    `;
      }

      return {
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
        colors: [INPUT_COLOR, OUTPUT_COLOR],
        fill: visuals.fill,
        ...(visuals.plotOptions ? { plotOptions: visuals.plotOptions } : {}),
        xaxis: {
          type: "datetime" as const,
          labels: { style: { colors: "#A3AED0", fontSize: "12px", fontWeight: "500" } },
          axisBorder: { show: false },
          axisTicks: { show: false }
        },
        // Dual Y axes: Input on the left (huge values once cache reuse is included),
        // Output on the right (smaller scale). Each gets its own range so neither
        // series collapses against the other.
        yaxis: [
          {
            labels: {
              style: { colors: INPUT_COLOR, fontSize: "12px", fontWeight: "500" },
              formatter: (val: number) => formatTokens(val)
            },
            title: { text: inputLabel, style: { color: INPUT_COLOR, fontWeight: "600" } },
            axisBorder: { show: false },
            axisTicks: { show: false }
          },
          {
            opposite: true,
            labels: {
              style: { colors: OUTPUT_COLOR, fontSize: "12px", fontWeight: "500" },
              formatter: (val: number) => formatTokens(val)
            },
            title: { text: outputLabel, style: { color: OUTPUT_COLOR, fontWeight: "600" } },
            axisBorder: { show: false },
            axisTicks: { show: false }
          }
        ],
        grid: { borderColor: "#E0E5F2", strokeDashArray: 5 },
        tooltip: {
          enabled: true,
          shared: true,
          intersect: false,
          custom: ({ series: s, dataPointIndex, w }: { series: number[][]; dataPointIndex: number; w: { globals: { seriesX: number[][] } } }) => {
            const xRaw = w.globals.seriesX?.[0]?.[dataPointIndex];
            const date = xRaw ? (granularity ? labelForTs(Number(xRaw), granularity) : new Date(xRaw).toISOString().slice(0, 10)) : "";
            const input = Number(s[0]?.[dataPointIndex] ?? 0);
            const output = Number(s[1]?.[dataPointIndex] ?? 0);
            return tooltipHtml(date, input, output);
          }
        }
      };
    }, [visuals, granularity, inputLabel, outputLabel]);

    const label = t("dailyUsageLabel");
    const totalTokens = useMemo(
      () => data.reduce((sum, d) => sum + d.inputTokens + d.outputTokens, 0),
      [data]
    );
    const tableRows = useMemo(
      () =>
        data.map((d) => [
          d.date,
          formatTokens(d.inputTokens),
          formatTokens(d.outputTokens),
          formatTokens(d.inputTokens + d.outputTokens)
        ]),
      [data]
    );
    const a11ySummary =
      data.length > 0
        ? t("a11y.summaryTotal", { title: label, count: data.length, total: formatTokens(totalTokens) })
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
          columns={[t("a11y.date"), t("a11y.input"), t("a11y.output"), t("a11y.total")]}
          rows={tableRows}
        />
      </div>
    );
  },
  (prev, next) => prev.granularity === next.granularity && sameUsageRows(prev.data, next.data)
);
