import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildSparklineGeometry, Sparkline } from "../../app/_components/sparkline";

describe("Pure SSR SVG Sparkline (F001)", () => {
  it("handles empty, single-point, flat, and multi-point arrays without NaN", () => {
    expect(buildSparklineGeometry([])).toBeNull();

    const single = buildSparklineGeometry([42], 200, 44);
    expect(single).not.toBeNull();
    expect(single!.linePath).toBe("M 0 22 L 200 22");
    expect(single!.areaPath).not.toContain("NaN");

    const flat = buildSparklineGeometry([10, 10, 10], 200, 44);
    expect(flat).not.toBeNull();
    expect(flat!.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    expect(flat!.linePath).not.toContain("NaN");

    const multi = buildSparklineGeometry([10, 50, 20, 80], 200, 44);
    expect(multi).not.toBeNull();
    expect(multi!.linePath).toContain("Q ");
    expect(multi!.linePath).toContain("T ");
    expect(multi!.linePath).not.toContain("NaN");
    expect(multi!.areaPath).not.toContain("NaN");
  });

  it("normalizes NaN/Infinity inputs cleanly to 0 so SVG paths stay valid", () => {
    const geom = buildSparklineGeometry([Number.NaN, Number.POSITIVE_INFINITY, 100, -Infinity, 50], 200, 40);
    expect(geom).not.toBeNull();
    for (const p of geom!.points) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
    expect(geom!.linePath).not.toContain("NaN");
    expect(geom!.areaPath).not.toContain("NaN");
    expect(geom!.linePath).not.toContain("Infinity");
  });

  it("renders inline SSR SVG with accent color and zero react-apexcharts wrapper", () => {
    const html = renderToStaticMarkup(
      React.createElement(Sparkline, {
        data: [100, 300, 200, 400],
        color: "#F97316",
        height: 40,
        fill: "gradient"
      })
    );
    expect(html).toContain("<svg");
    expect(html).toContain('stroke="#F97316"');
    expect(html).toContain('stop-color="#F97316"');
    expect(html).not.toContain("NaN");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(Sparkline, { data: [], color: "#4318FF", height: 44 })
    );
    expect(emptyHtml).not.toContain("<svg");
    expect(emptyHtml).toContain("height:44px");
  });
});
