import { contrast, difference, fromLch, isHex, readable, toLch, type Lch } from "./color.ts";

/**
 * How a report chart looks (docs/v2/kernel/report-charts.md): a style (shapes, type, neutrals, how many
 * colours speak at once) and, chosen apart from it, a theme colour. The style brings its own first
 * colour; another one recolours everything that follows the first series (tints, steps, phases) and
 * reorders the rest so neighbours stay apart, also for people with colour-vision deficiency.
 */
export const CHART_STYLES = ["press", "lark", "soft"] as const;
export type ChartStyle = (typeof CHART_STYLES)[number];
export const STYLE_NAMES: Record<ChartStyle, { name: string; about: string }> = {
  press: { name: "报刊", about: "宋体标题、直角柱、颜色克制，像财经报刊里的配图" },
  lark: { name: "飞书原生", about: "飞书的蓝和灰，和文档、卡片里自带的块一致" },
  soft: { name: "柔光面板", about: "浅底、圆角、曲线带渐变，最活泼" },
};

/** Named theme colours: a hue, given the depth that suits the style. */
const NAMED = {
  blue: ["蓝", 255], indigo: ["靛", 275], purple: ["紫", 303], rose: ["玫红", 2], red: ["红", 27], orange: ["橙", 50],
  amber: ["金", 80], green: ["绿", 150], teal: ["青", 188], ink: ["墨", 260],
} as const satisfies Record<string, readonly [string, number]>;
export type ThemeColor = keyof typeof NAMED;
export const THEME_COLORS = Object.entries(NAMED).map(([id, [name]]) => ({ id: id as ThemeColor, name }));

export type Theme = {
  style: ChartStyle;
  sans: string;
  serif: string | null;
  /** The headline in the serif face. */
  serifTitle: boolean;
  /** The short bar over the headline. */
  kicker: string | null;
  /** The picture stands on a tinted, rounded panel. */
  panel: boolean;
  surface: string; ink: string; sub: string; muted: string; grid: string; axis: string; leader: string;
  series: string[]; lineInk: string[]; onSeries: string[]; tint: string[];
  /** Marks that only give context to the one in colour. */
  dimBar: string; context: string; contextInk: string;
  /** Steps of one flow, dark to light, and one hue from little to much. */
  ordinal: string[]; seq: string[]; span: string;
  good: string; bad: string; goodFill: string; badFill: string; badWash: string; warn: string; warnWash: string; warnInk: string;
  accent: string; weekend: string; partial: string;
  phase: string; phaseBar: string; phaseInk: string; phaseStrong: string; phaseStrongInk: string;
  event: string; eventDash: string | null; eventInk: string; eventInk2: string; flag: string | null; pill: number;
  badge: string; badgeInk: string; focus: string; tableHead: string | null;
  tile: string | null; tileR: number; tileGap: number; tilePad: number; barR: number; cellR: number;
  smooth: boolean; area: boolean; areaTop: number; lineW: number; dotR: number;
  /** Margins and headline size of a full picture and of a narrow one (`S`). */
  pad: number; padS: number; top: number; bottom: number; title: number; titleS: number; footRule: boolean;
};

const lark: Theme = {
  style: "lark", sans: "'Noto Sans SC','Noto Sans CJK SC','PingFang SC','Microsoft YaHei',sans-serif", serif: null, serifTitle: false, kicker: null, panel: false,
  surface: "#ffffff", ink: "#1f2329", sub: "#646a73", muted: "#8f959e", grid: "#eff0f1", axis: "#d0d3d6", leader: "#bbbfc4",
  series: ["#3370ff", "#ff8f1f", "#00a88f", "#8f5cf0", "#e0a800", "#e8467c"], lineInk: ["#245bdb", "#b85a00", "#04786a", "#6b3fc4", "#8a6500", "#b82d5d"], onSeries: ["#ffffff", "#1f2329", "#ffffff", "#ffffff", "#1f2329", "#ffffff"],
  tint: ["#a9c3ff", "#ffd3a5", "#a3dfd6", "#d3c2fa", "#f3dc99", "#f6b5cb"], dimBar: "#a9c3ff", context: "#bbbfc4", contextInk: "#646a73",
  ordinal: ["#245bdb", "#3370ff", "#6b95ff", "#94b4ff", "#bacefd"], seq: ["#f2f3f5", "#dbe6ff", "#adc6ff", "#7ea5ff", "#4e83fd", "#245bdb"], span: "#e1eaff",
  good: "#1f8f3e", bad: "#d83931", goodFill: "#41b35d", badFill: "#f54a45", badWash: "#fde2e2", warn: "#ff8f1f", warnWash: "#ffead2", warnInk: "#b85a00",
  accent: "#f54a45", weekend: "#f7f8fa", partial: "#fff5eb", phase: "#eef3ff", phaseBar: "#e1eaff", phaseInk: "#245bdb", phaseStrong: "#3370ff", phaseStrongInk: "#ffffff",
  event: "#8f959e", eventDash: "3 3", eventInk: "#1f2329", eventInk2: "#646a73", flag: "#f2f3f5", pill: 4,
  badge: "#1f2329", badgeInk: "#ffffff", focus: "#fff8e6", tableHead: "#f2f3f5",
  tile: "#f7f8fa", tileR: 8, tileGap: 12, tilePad: 16, barR: 3, cellR: 3,
  smooth: false, area: false, areaTop: 0.14, lineW: 2.2, dotR: 3, pad: 24, padS: 18, top: 20, bottom: 18, title: 18, titleS: 16, footRule: false,
};

const press: Theme = {
  ...lark, style: "press", serif: "'Noto Serif SC','Noto Serif CJK SC','Source Han Serif SC','Songti SC',serif", serifTitle: true, kicker: "#c8452d",
  ink: "#1a1a18", sub: "#5c5a55", muted: "#8b8881", grid: "#e9e6e0", axis: "#3a3936", leader: "#a9a59c",
  series: ["#1c5d99", "#c8452d", "#0f8c7e", "#c08a2b", "#8a4b9c", "#5f7f3a"], lineInk: ["#1c5d99", "#b53a24", "#16736a", "#8a6014", "#74398a", "#4c682c"], onSeries: ["#ffffff", "#ffffff", "#ffffff", "#1a1a18", "#ffffff", "#ffffff"],
  tint: ["#b9cde0", "#eec4bb", "#bcdcd8", "#ead7b1", "#dac5e0", "#ccd8bd"], dimBar: "#c9c5bc", context: "#b9b5ab", contextInk: "#6b6861",
  ordinal: ["#143f69", "#1c5d99", "#4b83b5", "#84abcd", "#b9cde0"], seq: ["#f3f1ec", "#dbe5ee", "#b0c8dd", "#7ba3c6", "#4179ab", "#143f69"], span: "#dfe7ee",
  good: "#2d7a43", bad: "#b53a24", goodFill: "#4d9a62", badFill: "#c8452d", badWash: "#f3dcd6", warn: "#c08a2b", warnWash: "#f1e4c9", warnInk: "#8a6014",
  accent: "#c8452d", weekend: "#f8f6f2", partial: "#f8f1e2", phase: "#f3f1ec", phaseBar: "#eeebe4", phaseInk: "#5c5a55", phaseStrong: "#1a1a18",
  event: "#1a1a18", eventDash: null, eventInk: "#1a1a18", eventInk2: "#5c5a55", flag: null, pill: 0,
  badge: "#c8452d", focus: "#fbf4e4", tableHead: null, tile: null, tileGap: 28, tilePad: 0, tileR: 0, barR: 0, cellR: 0,
  lineW: 2.4, dotR: 2.8, top: 16, title: 21, titleS: 18, footRule: true,
};

const soft: Theme = {
  ...lark, style: "soft", panel: true,
  surface: "#f6f7fc", ink: "#171a2b", sub: "#5d6480", muted: "#8d93ab", grid: "#e6e9f3", axis: "#cdd2e3", leader: "#b4bad0",
  series: ["#4c63f0", "#ff7a45", "#12a594", "#e5a50a", "#a24bd6", "#e5488a"], lineInk: ["#3a4fd0", "#c04a17", "#0c7a6d", "#8c6400", "#8135b0", "#b92f69"], onSeries: ["#ffffff", "#171a2b", "#ffffff", "#171a2b", "#ffffff", "#ffffff"],
  tint: ["#c3cbfb", "#ffd0bc", "#afe0da", "#f5dfa6", "#dfc0f0", "#f7bcd6"], dimBar: "#c3cbfb", context: "#bcc2d8", contextInk: "#5d6480",
  ordinal: ["#3347cf", "#4c63f0", "#7486f5", "#9daaf8", "#c3cbfb"], seq: ["#eceef7", "#d9defc", "#b3bcfa", "#8694f6", "#5f72f2", "#3347cf"], span: "#e0e5fd",
  goodFill: "#2fb47c", good: "#13804f", badFill: "#f0565b", bad: "#cf2f38", badWash: "#fddfe1", accent: "#ff7a45",
  weekend: "#eff1f9", partial: "#fdf0e8", phase: "#eaedfd", phaseBar: "#e3e8fd", phaseInk: "#3a4fd0", phaseStrong: "#4c63f0",
  event: "#8d93ab", eventDash: "2 3", eventInk: "#171a2b", eventInk2: "#5d6480", flag: "#ffffff", pill: 8.5,
  badge: "#171a2b", focus: "#ffffff", tableHead: "#eaedf8", tile: "#ffffff", tileR: 12, tileGap: 14, tilePad: 18, barR: 7, cellR: 5,
  smooth: true, area: true, areaTop: 0.24, lineW: 2.8, dotR: 3.2, pad: 28, padS: 20, top: 24, bottom: 22, title: 19, footRule: false,
};
const STYLES: Record<ChartStyle, Theme> = { press, lark, soft };

/** The depth a named colour gets in each style: subdued in print, bright on a screen. */
const DEPTH: Record<ChartStyle, { l: number; c: number }> = { press: { l: 0.47, c: 0.115 }, lark: { l: 0.58, c: 0.2 }, soft: { l: 0.57, c: 0.19 } };

/** `blue`, `蓝` or `#1c5d99`; null when it is none of these, empty string for the style's own. */
export function parseThemeColor(value: string | null | undefined): string | null {
  const s = (value ?? "").trim().toLowerCase();
  if (!s || s === "default" || s === "auto" || s === "默认") return "";
  const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/.exec(s)?.[1];
  if (hex) return `#${hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex}`;
  return THEME_COLORS.find((c) => c.id === s || c.name === s || `${c.name}色` === s)?.id ?? null;
}

/** What a theme colour is in a style, dark enough for a line to be seen on its surface. */
export function primaryOf(style: ChartStyle, color?: string | null): string {
  const th = STYLES[style], parsed = parseThemeColor(color);
  if (!parsed) return th.series[0];
  if (isHex(parsed)) return readable(parsed, th.surface, 3);
  const [, h] = NAMED[parsed as ThemeColor], d = DEPTH[style];
  // Yellow and orange turn to mud at the depth of the others; ink is all but grey.
  const lch: Lch = parsed === "ink" ? { l: 0.36, c: 0.025, h } : parsed === "amber" ? { l: d.l + 0.1, c: d.c, h } : parsed === "orange" ? { l: d.l + 0.07, c: d.c + 0.02, h } : { ...d, h };
  return readable(fromLch(lch), th.surface, 3);
}

const made = new Map<string, Theme>();
/** The theme of a style in a colour (a name, a hex value, or nothing for the style's own). */
export function chartTheme(style: ChartStyle, color?: string | null): Theme {
  const primary = primaryOf(style, color), key = `${style} ${primary}`;
  let th = made.get(key);
  if (!th) {
    th = primary === STYLES[style].series[0] ? STYLES[style] : recolored(STYLES[style], primary);
    if (made.size > 200) made.clear();
    made.set(key, th);
  }
  return th;
}

function recolored(th: Theme, primary: string): Theme {
  const from = toLch(th.series[0]), to = toLch(primary);
  // A tint keeps its place between the colour and white (or black), its share of the colour and its small hue drift.
  const follow = (hex: string) => {
    const t = toLch(hex);
    const l = t.l >= from.l ? 1 - ((1 - t.l) * (1 - to.l)) / (1 - from.l) : (t.l * to.l) / from.l;
    return fromLch({ l, c: (t.c / from.c) * to.c, h: to.h + (t.h - from.h) });
  };
  // Greys of the panel style lean towards its colour: same lightness, other hue.
  const lean = (hex: string) => { const t = toLch(hex); return fromLch({ l: t.l, c: Math.min(t.c, to.c), h: to.h }); };
  const rest = others(th, primary);
  const on = (hex: string) => (contrast("#ffffff", hex) >= 3 ? "#ffffff" : th.ink);
  const out: Theme = {
    ...th,
    series: [primary, ...rest.map((i) => th.series[i])],
    lineInk: [readable(primary, th.surface, 4.5), ...rest.map((i) => th.lineInk[i])],
    onSeries: [on(primary), ...rest.map((i) => th.onSeries[i])],
    tint: [follow(th.tint[0]), ...rest.map((i) => th.tint[i])],
    ordinal: th.ordinal.map(follow),
    seq: [th.seq[0], ...th.seq.slice(1).map(follow)],
    span: follow(th.span),
  };
  if (th.style === "press") return { ...out, kicker: primary, badge: primary };
  Object.assign(out, { dimBar: follow(th.dimBar), phase: follow(th.phase), phaseBar: follow(th.phaseBar), phaseInk: readable(follow(th.phaseInk), th.surface, 4.5), phaseStrong: primary, phaseStrongInk: on(primary) });
  if (th.style === "soft")
    for (const k of ["surface", "ink", "sub", "muted", "grid", "axis", "leader", "context", "contextInk", "weekend", "event", "eventInk", "eventInk2", "tableHead", "badge"] as const) out[k] = lean(th[k]!);
  if (th.style === "soft") out.seq[0] = lean(th.seq[0]);
  return out;
}

/**
 * The style's other colours, those too close to the theme colour left out, in the best order there is:
 * neighbours (they touch in a stack) apart first, then the first four apart from one another.
 */
function others(th: Theme, primary: string): number[] {
  const worst = (a: string, b: string) => { const d = difference(a, b); return Math.min(d.cvd, d.normal / 2); };
  const left = th.series.map((_, i) => i).filter((i) => difference(th.series[i], primary).normal >= 15);
  const color = (i: number) => (i < 0 ? primary : th.series[i]);
  const known = new Map<string, number>();
  const gap = (a: number, b: number) => { const k = a < b ? `${a},${b}` : `${b},${a}`; if (!known.has(k)) known.set(k, worst(color(a), color(b))); return known.get(k)!; };
  let best: number[] = left, top = -1;
  const visit = (order: number[], rest: number[]) => {
    if (rest.length) { rest.forEach((r) => visit([...order, r], rest.filter((x) => x !== r))); return; }
    const near = Math.min(...order.slice(1).map((x, i) => gap(order[i], x))), first = order.slice(0, 4);
    const score = 10 * Math.min(9, near) + Math.min(12, ...first.flatMap((a, i) => first.slice(i + 1).map((b) => gap(a, b)))) + 0.1 * gap(order[0], order[1] ?? order[0]);
    if (score > top) { top = score; best = order.slice(1); }
  };
  visit([-1], left);
  return best;
}
