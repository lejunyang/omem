import { dayNumber, isoDay } from "./pen.ts";
import { layoutPicture, pictureSchema } from "./spec.ts";
import { CHART_STYLES, chartTheme, primaryOf, STYLE_NAMES, THEME_COLORS, type ChartStyle } from "./theme.ts";

/** What the settings page offers: the styles, and each named theme colour as it comes out in each style. */
export const chartChoices = () => ({
  styles: CHART_STYLES.map((id) => ({ id, ...STYLE_NAMES[id], color: primaryOf(id) })),
  colors: THEME_COLORS.map((c) => ({ ...c, shown: Object.fromEntries(CHART_STYLES.map((s) => [s, primaryOf(s, c.id)])) as Record<ChartStyle, string> })),
});

const days = Array.from({ length: 21 }, (_, i) => isoDay(dayNumber("2026-03-02") + i)), weeks = Array.from({ length: 8 }, (_, i) => isoDay(dayNumber("2026-01-30") + i * 7));
/** Made-up numbers with a bit of everything a theme decides: two lines, phases, an event, a note on a point, one column picked out. */
const example = pictureSchema.parse({
  title: "新页面上线两周，访问超过旧页面", subtitle: "示例数据",
  charts: [
    { kind: "trend", heading: "日访问人数", labels: days, phases: [{ from: days[0], to: days[7], text: "灰度" }, { from: days[8], to: days[20], text: "全量", strong: true }], marks: [{ at: days[8], text: "全量上线" }, { at: days[14], series: "新页面", text: "首次反超" }],
      series: [{ name: "旧页面", values: [820, 805, 790, 812, 760, 520, 500, 742, 700, 655, 640, 602, 410, 388, 540, 505, 470, 452, 430, 300, 280] }, { name: "新页面", values: [90, 110, 128, 150, 170, 120, 118, 230, 390, 452, 480, 520, 372, 380, 610, 655, 690, 720, 748, 530, 541] }] },
    { kind: "columns", heading: "每周反馈", unit: "条", labels: weeks, highlight: weeks[7], series: [{ name: "反馈", values: [18, 23, 16, 21, 27, 19, 14, 9] }] },
  ],
});
/** The example in a style and colour, as an SVG the page shows as it is. */
export const chartPreview = (style: ChartStyle, color: string) => layoutPicture(chartTheme(style, color), example).svg;
