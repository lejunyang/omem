import { describe, expect, it } from "vitest";
import { samples, sample } from "../../../scripts/chart-samples.ts";
import { layoutPicture, pictureSchema, PLACES } from "../../../src/kernel/charts/spec.ts";
import { CHART_STYLES, chartTheme } from "../../../src/kernel/charts/theme.ts";
import { chartPreview } from "../../../src/kernel/charts/preview.ts";

const theme = chartTheme("press");
const draw = (charts: unknown[], more: object = {}) => layoutPicture(theme, pictureSchema.parse({ title: "工单少了 9 单", charts, ...more }));
const days = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"];
const line = (more: object = {}) => ({ kind: "trend", labels: days, series: [{ name: "旧页面", values: [30, 41, 38, 12] }], ...more });

describe("report chart pictures", () => {
  it.each(Object.keys(samples))("lays out the sample “%s” in every style at the width of its place", (name) => {
    const p = sample(name);
    for (const style of CHART_STYLES) {
      const drawn = layoutPicture(chartTheme(style), p);
      expect(drawn.width).toBe(PLACES[p.place]);
      expect(drawn.svg).toMatch(/^<svg /);
      expect(drawn.svg).not.toMatch(/NaN|undefined|Infinity/);
      expect(drawn.height).toBeGreaterThan(100);
    }
  });

  it("numbers the marks and lists them below when their words do not fit on the plot", () => {
    const few = draw([line({ marks: [{ at: days[1], text: "上线" }] })]);
    expect(few.notes).toBe(0);
    expect(few.svg).toContain("上线");
    const dense = layoutPicture(theme, sample("dense"));
    expect(dense.notes).toBe(11);
    for (const m of (samples.dense.charts[0] as { marks: { text: string }[] }).marks) expect(dense.svg).toContain(m.text.slice(0, 6));
  });

  it("names everything that is wrong at once", () => {
    const wrong = () => draw([line({ series: [{ name: "旧页面", values: [1, 2] }], marks: [{ at: "2026-03-09", text: "公告" }, { at: days[0], series: "新页面", text: "反超" }] })]);
    expect(wrong).toThrow(/旧页面/);
    expect(wrong).toThrow(/2026-03-09/);
    expect(wrong).toThrow(/新页面/);
  });

  it("text from outside is escaped", () => {
    const { svg } = draw([line({ marks: [{ at: days[1], text: "<script>x</script>" }] })], { title: "a <b> & c" });
    expect(svg).not.toMatch(/<script>|<b>/);
    expect(svg).toContain("&lt;b&gt;");
  });

  it("draws the settings page's example in any theme", () => {
    expect(new Set(CHART_STYLES.map((s) => chartPreview(s, "teal"))).size).toBe(3);
  });
});
