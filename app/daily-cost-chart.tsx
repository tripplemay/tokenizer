"use client";

import { memo, useMemo } from "react";
import { useTranslations } from "next-intl";
import BarChart from "@/components/charts/BarChart";
import LineChart from "@/components/charts/LineChart";
import { chartTypeVisuals } from "@/shared/chart-type";
import { formatUsd } from "@/shared/format";
import { escapeHtml } from "@/shared/html-escape";
import { ChartA11ySummary } from "./_components/chart-a11y-summary";
import { ChartTypeToggle } from "./_components/chart-type-toggle";
import { useChartType } from "./_components/use-chart-type";

type DailyCostRow = { date: string; cost: number };

const COST_COLOR = "#01B574";

function sameCostRows(prev: DailyCostRow[], next: DailyCostRow[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i].date !== next[i].date || prev[i].cost !== next[i].cost) return false;
  }
  return true;
}

export const DailyCostChart = memo(
  function DailyCostChart({ data }: { data: DailyCostRow[] }) {
    const t = useTranslations("chart");
    const [chartType, setChartType, chartTypeReady] = useChartType("daily-cost");
    const visuals = chartTypeVisuals(chartType);

    const series = useMemo(
      () => [{ name: "USD", data: data.map((d) => ({ x: d.date, y: Number(d.cost.toFixed(4)) })) }],
      [data]
    );

    const options = useMemo(
      () => ({
        chart: {
          type: visuals.apexType,
          stacked: visuals.stacked,
          toolbar: { show: false },
          zoom: { enabled: false },
          fontFamily: "DM Sans, sans-serif",
          animations: { dynamicAnimation: { enabled: false } }
        },
        legend: { show: false },
        dataLabels: { enabled: false },
        stroke: visuals.stroke,
        colors: [COST_COLOR],
        fill: visuals.fill,
        ...(visuals.plotOptions ? { plotOptions: visuals.plotOptions } : {}),
        xaxis: {
          type: "datetime" as const,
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
          custom: ({ series: s, dataPointIndex, w }: { series: number[][]; dataPointIndex: number; w: { globals: { seriesX: number[][] } } }) => {
            const xRaw = w.globals.seriesX?.[0]?.[dataPointIndex];
            const date = xRaw ? new Date(xRaw).toISOString().slice(0, 10) : "";
            const value = Number(s[0]?.[dataPointIndex] ?? 0);
            return `
          <div class="duc-tooltip">
            <div class="duc-tooltip-title">${escapeHtml(date)}</div>
            <div class="duc-tooltip-row">
              <span class="duc-tooltip-label">
                <span class="duc-tooltip-dot" style="background:${escapeHtml(COST_COLOR)}"></span>${escapeHtml("USD")}
              </span>
              <span class="duc-tooltip-value">${escapeHtml(formatUsd(value))}</span>
            </div>
          </div>
        `;
          }
        }
      }),
      [visuals]
    );

    const label = t("dailyCostLabel");
    const totalCost = useMemo(() => data.reduce((sum, d) => sum + d.cost, 0), [data]);
    const tableRows = useMemo(
      () => data.map((d) => [d.date, formatUsd(d.cost)]),
      [data]
    );
    const a11ySummary =
      data.length > 0
        ? t("a11y.summaryTotal", { title: label, count: data.length, total: formatUsd(totalCost) })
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
          columns={[t("a11y.date"), t("cost")]}
          rows={tableRows}
        />
      </div>
    );
  },
  (prev, next) => sameCostRows(prev.data, next.data)
);
