import React, { useId } from "react";

export type SparklinePoint = { x: number; y: number };

export type SparklineGeometry = {
  width: number;
  height: number;
  points: SparklinePoint[];
  linePath: string;
  areaPath: string;
};

const DEFAULT_WIDTH = 200;
const PAD_Y = 4;

/**
 * Compute smooth, finite SVG path geometry for a sparkline series.
 * All non-finite values are normalized to 0 so invalid data can never emit NaN.
 */
export function buildSparklineGeometry(
  raw: readonly number[],
  width = DEFAULT_WIDTH,
  height = 44
): SparklineGeometry | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const safeWidth = Number.isFinite(width) && width > 0 ? width : DEFAULT_WIDTH;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 44;
  const values = raw.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0));

  let min = values[0];
  let max = values[0];
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] < min) min = values[i];
    if (values[i] > max) max = values[i];
  }

  const usableHeight = Math.max(1, safeHeight - PAD_Y * 2);
  const span = max - min;
  const fmt = (n: number) => (Number.isFinite(n) ? Number(n.toFixed(2)) : 0);

  if (values.length === 1) {
    const midY = fmt(safeHeight / 2);
    const pts = [
      { x: 0, y: midY },
      { x: safeWidth, y: midY }
    ];
    return {
      width: safeWidth,
      height: safeHeight,
      points: pts,
      linePath: `M 0 ${midY} L ${safeWidth} ${midY}`,
      areaPath: `M 0 ${midY} L ${safeWidth} ${midY} L ${safeWidth} ${safeHeight} L 0 ${safeHeight} Z`
    };
  }

  const stepX = safeWidth / (values.length - 1);
  const points: SparklinePoint[] = values.map((v, i) => {
    const ratio = span > 0 ? (v - min) / span : 0.5;
    const x = fmt(i * stepX);
    const y = fmt(PAD_Y + usableHeight * (1 - ratio));
    return { x, y };
  });

  // Smooth quadratic midpoint Bezier curve through all points.
  let linePath = `M ${points[0].x} ${points[0].y}`;
  if (points.length === 2) {
    linePath += ` L ${points[1].x} ${points[1].y}`;
  } else {
    for (let i = 1; i < points.length - 1; i += 1) {
      const midX = fmt((points[i].x + points[i + 1].x) / 2);
      const midY = fmt((points[i].y + points[i + 1].y) / 2);
      linePath += ` Q ${points[i].x} ${points[i].y} ${midX} ${midY}`;
    }
    const last = points[points.length - 1];
    linePath += ` T ${last.x} ${last.y}`;
  }

  const first = points[0];
  const last = points[points.length - 1];
  const areaPath = `${linePath} L ${last.x} ${safeHeight} L ${first.x} ${safeHeight} Z`;

  return {
    width: safeWidth,
    height: safeHeight,
    points,
    linePath,
    areaPath
  };
}

// Tiny in-card trend visual: pure SSR-rendered SVG (zero ApexCharts / JS cost),
// fills full width, fixed small height, no axes, no tooltip.
export function Sparkline({
  data,
  color = "#4318FF",
  height = 44,
  fill = "gradient"
}: {
  data: number[];
  color?: string;
  height?: number;
  fill?: "gradient" | "solid";
}) {
  const rawId = useId();
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 44;
  const geom = buildSparklineGeometry(data, DEFAULT_WIDTH, safeHeight);
  if (!geom) {
    return <div style={{ height: safeHeight }} className="w-full" />;
  }

  const gradId = `spark-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  return (
    <div className="w-full overflow-hidden" style={{ height: safeHeight }}>
      <svg
        role="presentation"
        aria-hidden="true"
        className="block h-full w-full"
        viewBox={`0 0 ${geom.width} ${geom.height}`}
        preserveAspectRatio="none"
      >
        {fill === "gradient" ? (
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.38} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
        ) : null}
        <path
          d={geom.areaPath}
          fill={fill === "gradient" ? `url(#${gradId})` : color}
          fillOpacity={fill === "gradient" ? 1 : 0.2}
        />
        <path
          d={geom.linePath}
          fill="none"
          stroke={color}
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}
