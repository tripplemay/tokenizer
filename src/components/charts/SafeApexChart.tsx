"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";

export type ChartContainerSize = { width: number; height: number };

const MIN_CONTAINER_DIM = 16;
const RESIZE_DEBOUNCE_MS = 80;

type ApexInstance = {
  render: () => Promise<unknown>;
  updateOptions: (opts: Record<string, unknown>, redraw?: boolean, animate?: boolean) => Promise<unknown>;
  updateSeries: (series: unknown[], animate?: boolean) => Promise<unknown>;
  destroy: () => void;
  _windowResize?: () => void;
  update?: (opts?: unknown) => Promise<unknown>;
  w?: {
    globals?: {
      resizeTimer?: ReturnType<typeof setTimeout> | number | null;
    };
  };
};

export function isValidChartContainerSize(
  size: ChartContainerSize | null | undefined
): size is ChartContainerSize {
  return Boolean(
    size &&
      Number.isFinite(size.width) &&
      Number.isFinite(size.height) &&
      size.width >= MIN_CONTAINER_DIM &&
      size.height >= MIN_CONTAINER_DIM
  );
}

function sanitizeDatum(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "number" ? (Number.isFinite(item) ? item : 0) : item));
  }
  if (value && typeof value === "object") {
    const point = value as { x?: unknown; y?: unknown };
    if (typeof point.x === "number" && !Number.isFinite(point.x)) {
      return null;
    }
    const y =
      typeof point.y === "number"
        ? Number.isFinite(point.y)
          ? point.y
          : 0
        : Array.isArray(point.y)
          ? point.y.map((v) => (typeof v === "number" ? (Number.isFinite(v) ? v : 0) : v))
          : point.y;
    return { ...point, y };
  }
  return value;
}

export function sanitizeSeriesData(series: unknown): unknown[] {
  if (!Array.isArray(series)) return [];
  return series.map((item) => {
    if (item && typeof item === "object" && "data" in item) {
      const entry = item as { data?: unknown };
      const rawData = Array.isArray(entry.data) ? entry.data : [];
      const cleanData = rawData.map(sanitizeDatum).filter((d) => d !== null);
      return { ...entry, data: cleanData };
    }
    if (typeof item === "number") {
      return Number.isFinite(item) ? item : 0;
    }
    return item;
  });
}

export function hasPlottableSeriesData(series: unknown[]): boolean {
  if (!Array.isArray(series) || series.length === 0) return false;
  return series.some((item) => {
    if (typeof item === "number") return true;
    if (item && typeof item === "object" && "data" in item) {
      const data = (item as { data?: unknown }).data;
      return Array.isArray(data) && data.length > 0;
    }
    return false;
  });
}

/**
 * Neutralize ApexCharts' pending resize timers and hooks before destroying the
 * instance so unmounted / detached containers can never throw SVG NaN storms.
 */
export function destroyApexInstanceSafely(instance: unknown): void {
  if (!instance || typeof instance !== "object") return;
  const chart = instance as Partial<ApexInstance>;
  const timer = chart.w?.globals?.resizeTimer;
  if (timer != null) {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
    if (chart.w?.globals) {
      chart.w.globals.resizeTimer = null;
    }
  }
  chart._windowResize = () => {};
  chart.update = () => Promise.resolve(chart);
  try {
    chart.destroy?.();
  } catch {
    // Ignore teardown errors when DOM nodes have already been detached.
  }
}

export function buildSafeChartConfig({
  type,
  size,
  chartData,
  chartOptions
}: {
  type: "bar" | "line";
  size: ChartContainerSize;
  chartData: unknown[];
  chartOptions: Record<string, unknown> | undefined;
}): Record<string, unknown> {
  const baseChart =
    chartOptions && typeof chartOptions.chart === "object" && chartOptions.chart !== null
      ? (chartOptions.chart as Record<string, unknown>)
      : {};
  return {
    ...(chartOptions ?? {}),
    chart: {
      ...baseChart,
      type,
      width: Math.floor(size.width),
      height: Math.floor(size.height),
      parentHeightOffset: 0,
      redrawOnParentResize: false,
      redrawOnWindowResize: false
    },
    series: chartData
  };
}

export function SafeApexChart({
  type,
  chartData,
  chartOptions,
  ready = true
}: {
  type: "bar" | "line";
  chartData: unknown;
  chartOptions?: Record<string, unknown>;
  ready?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<ApexInstance | null>(null);
  const mountedConfigRef = useRef<{ type: "bar" | "line"; size: ChartContainerSize } | null>(null);
  const [visible, setVisible] = useState(false);
  const [size, setSize] = useState<ChartContainerSize | null>(null);

  const cleanSeries = useMemo(() => sanitizeSeriesData(chartData), [chartData]);
  const hasData = useMemo(() => hasPlottableSeriesData(cleanSeries), [cleanSeries]);

  // Defer ApexCharts bundle load & SVG creation until near the viewport.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (typeof IntersectionObserver !== "function") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Measure connected layout container in explicit pixels; never pass "100%" to ApexCharts.
  // Keep ResizeObserver on the outer flow container while ApexCharts mounts into an
  // out-of-flow inset child so ApexCharts minHeight mutations cannot trigger a resize loop.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const measure = () => {
      if (!el.isConnected) return;
      const rect = el.getBoundingClientRect();
      const width = Math.floor(rect.width);
      const height = Math.floor(rect.height);
      if (!isValidChartContainerSize({ width, height })) return;
      setSize((prev) => (prev && prev.width === width && prev.height === height ? prev : { width, height }));
    };

    measure();
    if (typeof ResizeObserver !== "function") return;

    const ro = new ResizeObserver(() => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(measure, RESIZE_DEBOUNCE_MS);
    });
    ro.observe(el);

    return () => {
      if (timer !== null) clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  // Tear down cleanly whenever unmounted or data disappears.
  useEffect(() => {
    return () => {
      if (instanceRef.current) {
        destroyApexInstanceSafely(instanceRef.current);
        instanceRef.current = null;
        mountedConfigRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const containerEl = containerRef.current;
    const chartEl = chartHostRef.current;
    if (
      !ready ||
      !visible ||
      !hasData ||
      !isValidChartContainerSize(size) ||
      !containerEl ||
      !containerEl.isConnected ||
      !chartEl ||
      !chartEl.isConnected
    ) {
      if (!hasData && instanceRef.current) {
        destroyApexInstanceSafely(instanceRef.current);
        instanceRef.current = null;
        mountedConfigRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const config = buildSafeChartConfig({
      type,
      size,
      chartData: cleanSeries,
      chartOptions
    });

    const mountOrUpdate = async () => {
      const existing = instanceRef.current;
      const prevMeta = mountedConfigRef.current;

      if (existing && prevMeta && prevMeta.type === type) {
        if (cancelled || !chartEl.isConnected) return;
        mountedConfigRef.current = { type, size };
        try {
          await existing.updateOptions(config, prevMeta.size.width !== size.width || prevMeta.size.height !== size.height, false);
        } catch {
          if (cancelled || !chartEl.isConnected) return;
          destroyApexInstanceSafely(existing);
          instanceRef.current = null;
          mountedConfigRef.current = null;
        }
        return;
      }

      if (existing) {
        destroyApexInstanceSafely(existing);
        instanceRef.current = null;
        mountedConfigRef.current = null;
      }

      const mod = await import("apexcharts");
      if (cancelled || !chartEl.isConnected) return;

      const ApexChartsCtor = mod.default as unknown as new (
        target: HTMLElement,
        opts: Record<string, unknown>
      ) => ApexInstance;
      const next = new ApexChartsCtor(chartEl, config);
      instanceRef.current = next;
      mountedConfigRef.current = { type, size };
      try {
        await next.render();
      } catch {
        if (instanceRef.current === next) {
          destroyApexInstanceSafely(next);
          instanceRef.current = null;
          mountedConfigRef.current = null;
        }
      }
    };

    void mountOrUpdate();
    return () => {
      cancelled = true;
    };
  }, [ready, visible, hasData, size, type, cleanSeries, chartOptions]);

  return (
    <div ref={containerRef} className="relative h-full w-full min-h-[1px]">
      <div ref={chartHostRef} className="absolute inset-0" />
    </div>
  );
}
