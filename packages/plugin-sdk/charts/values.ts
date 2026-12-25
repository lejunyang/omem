export type ChartSeries = {
  name: string;
  /** null: no figure at that label. A line breaks there and a column is left out; it is never drawn as 0. */
  values: (number | null)[];
  /** Colour slot (0–7). Defaults to the series' position; give it when a series must keep its colour while others come and go. */
  slot?: number;
  /** Per label: where this series' value at that label is listed (omem's own pages). */
  links?: (string | undefined)[];
};
export type ChartSpec = {
  title?: string;
  kind: "bar" | "line" | "area" | "hbar" | "pie";
  labels: string[];
  series: ChartSeries[];
  stack?: boolean;
  goal?: number;
  /** Not on rows and shares: a dashed line before a label with a word at its top, where what is counted changed. */
  marks?: { label: string; text: string; /** Through the label itself (something that happened that day) instead of before it. */ on?: boolean; /** The line goes on across it: an event or a phase, not figures counted another way from here. */ joined?: boolean }[];
  unit?: string;
  note?: string;
  /** A label to emphasise: its mark in the accent colour with the value written beside it. */
  highlight?: string;
  /** What one mark is, under the title (“一根一天”). */
  caption?: string;
  /** Per label: where its records are listed (a row of a ranking, a day). */
  links?: (string | undefined)[];
  /** hbar only: columns of another unit after the bars, as text. */
  extras?: { name: string; values: string[]; links?: (string | undefined)[] }[];
  /** The numbers as a table under the chart (default on). */
  table?: boolean;
};
/** A spec made ready to draw: every value a number, and which of them only stand for a missing one. */
export type DrawnSeries = Omit<ChartSeries, "values"> & { values: number[]; gaps?: boolean[] };
export type DrawnSpec = Omit<ChartSpec, "series"> & { series: DrawnSeries[] };
/** `good`: which way is good news (up by default); `trend` is read off the change's sign when not given; `spark` is its recent course. */
export type MetricItem = {
  label: string;
  value: string | number;
  unit?: string;
  change?: string;
  trend?: "up" | "down" | "flat";
  good?: "up" | "down" | "none";
  note?: string;
  spark?: number[];
  /** Where the figure's records are listed (omem's own pages). */
  link?: string;
  /** A longer explanation, shown on hover. */
  hint?: string;
  /** A short word beside the label in a warm pill (“待确认”). */
  tag?: string;
  /** No number yet: this line (“还没取到 · 下次 02:50”) stands where the number would, at its height, instead of a dash. */
  pending?: string;
};
/** `even`: every figure the same shape — the label at most two lines, the line under the number one — so a grid of many lines up. */
export type MetricGroup = { title?: string; items: MetricItem[]; note?: string; even?: boolean };
/** `select`: every figure is a button that opens its details (omem's own pages); the page marks the open one with `aria-expanded`. */
export type MetricsOptions = { select?: (index: number) => void };

// ------------------------------------------------------------------ numbers

/** Every digit of a value (tooltips, the data table). */
export const full = (n: number) => n.toLocaleString("zh-CN", { maximumFractionDigits: 4 });
/** A value where room is short (labels on marks, a dial's total): 1.2万, 3.4亿. */
export function compact(n: number) {
  const a = Math.abs(n);
  const r = (x: number) => x.toLocaleString("zh-CN", { maximumFractionDigits: a >= 1e4 ? 1 : a >= 100 ? 0 : a >= 10 ? 1 : 2 });
  return a >= 1e8 ? `${r(n / 1e8)}亿` : a >= 1e4 ? `${r(n / 1e4)}万` : r(n);
}
/** Seconds read as seconds only when they are few (a duration written on a bar). */
export function withUnit(v: number, unit = "", short = true): string {
  if (unit === "秒" && Math.abs(v) >= 7200) return `${Math.round(v / 360) / 10}小时`;
  if (unit === "秒" && Math.abs(v) >= 120) return `${Math.round(v / 6) / 10}分钟`;
  return `${short ? compact(v) : full(v)}${unit === "%" ? "%" : ""}`;
}
/** One style for every tick of an axis, set by its largest: 0, 5,000, 10,000 or 0, 0.5万, 1万 — never both. */
export function axisFormat(ticks: number[]) {
  const top = Math.max(...ticks.map(Math.abs));
  const [div, suffix] = top >= 1e8 ? [1e8, "亿"] : top >= 1e4 ? [1e4, "万"] : [1, ""];
  return (v: number) => (v === 0 ? "0" : `${(v / div).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}${suffix}`);
}
/** Round ticks (steps of 1, 2, 2.5 or 5 × 10ⁿ) covering [lo, hi], about `count` of them; whole numbers stay whole. */
export function niceScale(lo: number, hi: number, count = 3, whole = false) {
  if (hi === lo) hi = lo + (Math.abs(lo) || 1);
  const span = hi - lo;
  const mag = 10 ** Math.floor(Math.log10(span / count));
  let step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => span / x <= count) ?? 10 * mag;
  if (whole && step < 1) step = 1;
  if (whole && !Number.isInteger(step)) step = Math.ceil(step);
  const min = Math.floor(lo / step + 1e-9) * step;
  const max = Math.ceil(hi / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(Number(v.toFixed(10)));
  return { min, max, ticks };
}
/**
 * How much one rung (or tick) is worth: one unit while the largest value is small enough to count
 * (at most `most` of them), else the smallest of 1, 2, 5 × 10ⁿ that keeps it to `most`, so the
 * largest mark has about half to all of that many.
 */
export function rungUnit(largest: number, whole: boolean, most = 45): number {
  const top = Math.abs(largest);
  if (!(top > 0)) return 1;
  if (whole && top <= most) return 1;
  let mag = 10 ** Math.floor(Math.log10(top / most));
  for (let k = 0; k < 40; k++, mag *= 10) {
    for (const m of [1, 2, 5]) {
      const u = Number((m * mag).toPrecision(6));
      if (top / u <= most && (!whole || u >= 1)) return u;
    }
  }
  return top;
}
/** A hundred ticks shared out by value (largest remainder), every part above zero getting at least one. */
export function dialTicks(values: number[], ticks = 100): number[] {
  const vals = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = vals.reduce((a, b) => a + b, 0);
  if (!total) return vals.map(() => 0);
  const raw = vals.map((v) => (v / total) * ticks);
  const out = raw.map((r, i) => (vals[i] > 0 ? Math.max(1, Math.floor(r)) : 0));
  let left = ticks - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).filter(([, i]) => vals[i] > 0).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0 && order.length; k = (k + 1) % order.length, left--) out[order[k][1]]++;
  // Parts lifted to one may have overshot: take back from the largest.
  while (left < 0) {
    const big = out.indexOf(Math.max(...out));
    out[big]--;
    left++;
  }
  return out;
}
/** Rough rendered width of a label at 10–12px (CJK twice as wide), for laying out before drawing. */
export const textW = (t: string, px = 11, spacing = 0) => Array.from(t).reduce((n, ch) => n + (ch.codePointAt(0)! > 0xff ? px : px * 0.6) + spacing, 0);
export function clip(t: string, maxW: number, px = 11) {
  if (textW(t, px) <= maxW) return t;
  const chars = Array.from(t);
  while (chars.length > 1 && textW(chars.join("") + "…", px) > maxW) chars.pop();
  return chars.join("") + "…";
}
/** Dates on an axis: 2026-11-03 reads 11-03 (the year is in the title or the range). */
export const shortLabel = (l: string) => l.replace(/^\d{4}-(\d{2})-(\d{2})(?!\d)/, "$1-$2");
/** Labels that are consecutive days give their weekdays (0 Sunday … 6 Saturday); anything else gives null. */
export function weekdays(labels: string[]): number[] | null {
  if (labels.length < 2) return null;
  const t = labels.map((l) => (/^\d{4}-\d{2}-\d{2}$/.test(l) ? Date.parse(`${l}T00:00:00Z`) : NaN));
  if (t.some((x) => !Number.isFinite(x))) return null;
  for (let i = 1; i < t.length; i++) if (Math.round((t[i] - t[i - 1]) / 86400_000) !== 1) return null;
  return t.map((x) => new Date(x).getUTCDay());
}
const polyline = (pts: [number, number][]) => pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
/**
 * A smooth line through the points that never overshoots them (monotone cubic): it does not dip
 * below zero between two zeros or rise above a peak, so the curve shows no value the data lacks.
 */
export function curve(pts: [number, number][]): string {
  const n = pts.length;
  if (n < 3) return polyline(pts);
  const h: number[] = [], m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(pts[i + 1][0] - pts[i][0]);
    m.push(h[i] ? (pts[i + 1][1] - pts[i][1]) / h[i] : 0);
  }
  // Tangents: flat at a turn, otherwise the weighted harmonic mean of the two slopes around the point.
  const t: number[] = [m[0]];
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (3 * (h[i - 1] + h[i])) / ((2 * h[i] + h[i - 1]) / m[i - 1] + (h[i] + 2 * h[i - 1]) / m[i]));
  t.push(m[n - 2]);
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1], k = h[i] / 3;
    d += ` C${(x0 + k).toFixed(1)},${(y0 + t[i] * k).toFixed(1)} ${(x1 - k).toFixed(1)},${(y1 - t[i + 1] * k).toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
  }
  return d;
}
export const fmtUnit = (u: number, unit: string) => `${full(u)}${unit === "%" ? "%" : unit ? ` ${unit}` : ""}`;

/** A series' colour among several: its slot, else its position. */
export const seriesColor = (ser: Pick<ChartSeries, "slot"> | undefined, i: number) => `var(--chart-${(((ser?.slot ?? i) % 8) + 8) % 8 + 1})`;
/** The colour of a chart's series: the blue of a single series, the categorical slots for several. */
export const colorOf = (d: ChartSpec, si: number) => (d.series.length === 1 ? "var(--chart-seq-3)" : seriesColor(d.series[si], si));
export const ACCENT = "var(--chart-accent)";
