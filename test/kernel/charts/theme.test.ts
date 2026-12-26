import { describe, expect, it } from "vitest";
import { contrast, difference } from "../../../src/kernel/charts/color.ts";
import { seriesColor } from "../../../src/kernel/charts/pen.ts";
import { CHART_STYLES, chartTheme, parseThemeColor, THEME_COLORS } from "../../../src/kernel/charts/theme.ts";

describe("report chart themes", () => {
  // docs/v2/kernel/report-charts.md section 2 states these numbers.
  it.each(CHART_STYLES)("%s keeps neighbouring series apart in every theme colour, also with a colour-vision deficiency", (style) => {
    for (const color of ["", ...THEME_COLORS.map((c) => c.id), "#ffe066", "#003366"]) {
      const theme = chartTheme(style, color), { series, surface } = theme, apart = series.slice(1).map((c, i) => difference(series[i], c));
      // Colours of the style too close to the theme colour are left out; the last series are then greys, still all different.
      expect(series.length, color).toBeGreaterThanOrEqual(4);
      expect(new Set([0, 1, 2, 3, 4, 5].map((k) => seriesColor(theme, k))).size, color).toBe(6);
      expect(Math.min(...apart.map((d) => d.normal)), `${color} 正常视力`).toBeGreaterThanOrEqual(15);
      expect(Math.min(...apart.map((d) => d.cvd)), `${color} 色弱`).toBeGreaterThanOrEqual(7.8);
      expect(contrast(series[0], surface), `${color} 主色对底色`).toBeGreaterThanOrEqual(3);
    }
  });

  it("a theme colour is a name, an id or a hex value; empty keeps the style's own", () => {
    expect(["绿", "green", "#1C5D99", "", null].map(parseThemeColor)).toEqual(["green", "green", "#1c5d99", "", ""]);
    expect(["彩虹", "#12", "red;"].map(parseThemeColor)).toEqual([null, null, null]);
    expect(chartTheme("press", "").series).toEqual(chartTheme("press").series);
    expect(chartTheme("press", "#1c5d99").series[0]).toBe("#1c5d99");
    // Too light for a line on white: a deeper step of the same hue.
    expect(chartTheme("lark", "#ffe066").series[0]).not.toBe("#ffe066");
  });
});
