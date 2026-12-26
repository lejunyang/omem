import { EXTRA, WIDTHS } from "./widths.ts";
import type { Theme } from "./theme.ts";

// What the drawings share: text measured without a browser, numbers as people write them, scales, and a
// pen that collects SVG and remembers what a later label has to keep clear of.

export type Weight = 400 | 500 | 600 | 700 | "serif";
const PLACE = new Map([...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), ...EXTRA].map((c, i) => [c, i]));

/** Text width in px. */
export function textWidth(s: string, size = 12, weight: Weight = 400) {
  const widths = WIDTHS[`${weight}`];
  let w = 0;
  for (const c of s) w += widths[PLACE.get(c) ?? -1] ?? 1000;
  return (w * size) / 1000;
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
export const r2 = (n: number) => Math.round(n * 100) / 100;

/** A value as it is written on a mark: 1,234 · 12.3万 · 58%. */
export function num(n: number | null | undefined, unit = "") {
  if (n === null || n === undefined) return "—";
  const a = Math.abs(n), at = (v: number, d: number) => v.toLocaleString("zh-CN", { maximumFractionDigits: d });
  return `${a >= 1e8 ? `${at(n / 1e8, 2)}亿` : a >= 1e5 ? `${at(n / 1e4, 1)}万` : at(n, a >= 100 ? 0 : a >= 1 ? 1 : 2)}${unit === "%" ? "%" : ""}`;
}
/** Every tick of an axis in one style: 0, 5万, 10万, never 50,000 beside 10万. */
export function axisNum(ticks: number[], unit = "") {
  const top = Math.max(...ticks.map(Math.abs)), [div, word] = top >= 1e8 ? [1e8, "亿"] : top >= 1e5 ? [1e4, "万"] : [1, ""];
  return (v: number) => (v === 0 ? "0" : `${(v / div).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}${word}`) + (unit === "%" ? "%" : "");
}

/** Lines of at most `max` px; breaks between Chinese characters, never inside a Latin word or a number. */
export function wrap(s: string, max: number, size: number, weight: Weight = 400): string[] {
  const parts = s.match(/[A-Za-z0-9.,:%/+\-–&]+|\s+|[^\sA-Za-z0-9]/g) ?? [], lines: string[] = [];
  let cur = "";
  for (const p of parts) {
    // Closing punctuation stays with the word before it.
    if (cur && textWidth(cur + p, size, weight) > max && !/^[，。、；：）！？”」』》%]$/.test(p)) { lines.push(cur.trimEnd()); cur = p.trimStart(); } else cur += p;
  }
  if (cur.trim()) lines.push(cur.trimEnd());
  return lines;
}
/** One line at most `max` px wide, cut with an ellipsis. */
export function clip(s: string, max: number, size: number, weight: Weight = 400) {
  if (textWidth(s, size, weight) <= max) return s;
  let out = [...s];
  while (out.length > 1 && textWidth(`${out.join("")}…`, size, weight) > max) out = out.slice(0, -1);
  return `${out.join("")}…`;
}

/** Round ticks covering [lo, hi], about `count` of them. */
export function scale(lo: number, hi: number, count = 4, unit = "") {
  if (hi <= lo) hi = lo + (Math.abs(lo) || 1);
  const mag = 10 ** Math.floor(Math.log10((hi - lo) / count)), step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => (hi - lo) / s <= count) ?? 10 * mag;
  const min = Math.floor(lo / step + 1e-9) * step, max = Math.ceil(hi / step - 1e-9) * step, ticks: number[] = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(Number(v.toFixed(8)));
  // Nothing is more than all of it: an axis of shares ends at 100%.
  if (unit === "%" && hi <= 102 && max > 100 && ticks.includes(100)) return { min, max: 100, ticks: ticks.filter((t) => t <= 100) };
  return { min, max, ticks };
}

const DAY = 864e5;
export const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
export const dayNumber = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);
export const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();
export const isoDay = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
/** 2026-12-09 as 12/9; anything else as it is. */
export const shortDay = (s: string) => (isDate(s) ? `${Number(s.slice(5, 7))}/${Number(s.slice(8))}` : s);

type Point = readonly [number, number];
type Segment = readonly [number, number, number, number];
/** A piece of a line of text with its own size, weight and colour. */
export type Run = { s: string; size?: number; weight?: Weight; fill?: string };
export type TextOptions = { size?: number; weight?: Weight; fill?: string; anchor?: "start" | "middle" | "end"; halo?: boolean | string; serif?: boolean };
/** A mark explained under the picture by its number. */
export type Note = { date?: string; text: string };

export class Pen {
  th: Theme;
  out: string[] = [];
  defs: string[] = [];
  /** Boxes and lines later labels keep clear of. */
  boxes: Segment[] = [];
  segs: Segment[] = [];
  notes: Note[] = [];
  /** Labels that found no free place: what draws them may number them instead (`attempt`). */
  clashes = 0;
  constructor(th: Theme) { this.th = th; }

  /** Draw one way; when its labels do not fit (`fits` false or a clash), take that back and draw the other way. */
  attempt<T>(first: () => T, fits: (r: T) => boolean, second: () => T): T {
    const was = { out: this.out.length, defs: this.defs.length, boxes: this.boxes.length, segs: this.segs.length, notes: this.notes.length, clashes: this.clashes };
    const r = first();
    if (this.clashes === was.clashes && fits(r)) return r;
    for (const k of ["out", "defs", "boxes", "segs", "notes"] as const) (this[k] as unknown[]).length = was[k];
    this.clashes = was.clashes;
    return second();
  }

  raw(s: string) { this.out.push(s); return this; }
  rect(x: number, y: number, w: number, h: number, fill: string, o: { r?: number; op?: number } = {}) {
    return this.raw(`<rect x="${r2(x)}" y="${r2(y)}" width="${r2(Math.max(0, w))}" height="${r2(Math.max(0, h))}" fill="${fill}"${o.r ? ` rx="${o.r}"` : ""}${o.op !== undefined ? ` fill-opacity="${o.op}"` : ""}/>`);
  }
  /** A column or bar, rounded at the data end only. */
  bar(x: number, y: number, w: number, h: number, fill: string, dir: "up" | "down" | "right" | "flat" = "up") {
    if (w <= 0 || h <= 0) return this;
    const r = dir === "flat" ? 0 : Math.min(this.th.barR, w / 2, h / 2), X = r2(x), Y = r2(y), X1 = r2(x + w), Y1 = r2(y + h);
    const d = !r ? `M${X} ${Y}H${X1}V${Y1}H${X}Z`
      : dir === "up" ? `M${X} ${Y1}V${r2(y + r)}Q${X} ${Y} ${r2(x + r)} ${Y}H${r2(x + w - r)}Q${X1} ${Y} ${X1} ${r2(y + r)}V${Y1}Z`
      : dir === "down" ? `M${X} ${Y}V${r2(y + h - r)}Q${X} ${Y1} ${r2(x + r)} ${Y1}H${r2(x + w - r)}Q${X1} ${Y1} ${X1} ${r2(y + h - r)}V${Y}Z`
      : `M${X} ${Y}H${r2(x + w - r)}Q${X1} ${Y} ${X1} ${r2(y + r)}V${r2(y + h - r)}Q${X1} ${Y1} ${r2(x + w - r)} ${Y1}H${X}Z`;
    return this.raw(`<path d="${d}" fill="${fill}"/>`);
  }
  line(x1: number, y1: number, x2: number, y2: number, stroke: string, o: { w?: number; dash?: string | null; op?: number; cap?: "round" } = {}) {
    return this.raw(`<line x1="${r2(x1)}" y1="${r2(y1)}" x2="${r2(x2)}" y2="${r2(y2)}" stroke="${stroke}" stroke-width="${o.w ?? 1}"${o.dash ? ` stroke-dasharray="${o.dash}"` : ""}${o.op ? ` stroke-opacity="${o.op}"` : ""}${o.cap ? ` stroke-linecap="${o.cap}"` : ""}/>`);
  }
  path(d: string, o: { stroke?: string; w?: number; dash?: string; fill?: string; op?: number }) {
    return this.raw(`<path d="${d}" fill="${o.fill ?? "none"}"${o.op !== undefined ? ` fill-opacity="${o.op}"` : ""}${o.stroke ? ` stroke="${o.stroke}" stroke-width="${o.w ?? 2}" stroke-linejoin="round" stroke-linecap="round"` : ""}${o.dash ? ` stroke-dasharray="${o.dash}"` : ""}/>`);
  }
  dot(x: number, y: number, r: number, fill: string, o: { stroke?: string; w?: number } = {}) {
    return this.raw(`<circle cx="${r2(x)}" cy="${r2(y)}" r="${r}" fill="${fill}"${o.stroke ? ` stroke="${o.stroke}" stroke-width="${o.w ?? 2}"` : ""}/>`);
  }
  text(x: number, y: number, s: string, o: TextOptions = {}) {
    if (!s) return this;
    const { size = 12, weight = 400, fill = this.th.ink, anchor = "start" } = o;
    const halo = o.halo ? ` stroke="${o.halo === true ? this.th.surface : o.halo}" stroke-width="3.5" stroke-linejoin="round" paint-order="stroke"` : "";
    return this.raw(`<text x="${r2(x)}" y="${r2(y)}" font-size="${size}" font-weight="${weight === "serif" ? 700 : weight}" fill="${fill}"${anchor === "start" ? "" : ` text-anchor="${anchor}"`}${o.serif && this.th.serif ? ` font-family="${this.th.serif}"` : ""}${halo}>${esc(s)}</text>`);
  }
  /** Runs one after another on one line, `gap` px apart; returns where the last one ends. */
  runs(x: number, y: number, parts: Run[], o: { anchor?: "end"; gap?: number; halo?: boolean } = {}) {
    const list = parts.filter((p) => p.s), gap = o.gap ?? 5, w = (p: Run) => textWidth(p.s, p.size ?? 12, p.weight ?? 400);
    let cx = o.anchor === "end" ? x - runsWidth(list, gap) : x;
    list.forEach((p, i) => { if (i) cx += gap; this.text(cx, y, p.s, { size: p.size, weight: p.weight, fill: p.fill, halo: o.halo }); cx += w(p); });
    return cx;
  }
  gradient(color: string, from: number, to: number) {
    const id = `g${this.defs.length}`;
    this.defs.push(`<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="${from}"/><stop offset="1" stop-color="${color}" stop-opacity="${to}"/></linearGradient>`);
    return `url(#${id})`;
  }
  hatch(color: string) {
    const id = `h${this.defs.length}`;
    this.defs.push(`<pattern id="${id}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="${color}" stroke-width="1.2"/></pattern>`);
    return `url(#${id})`;
  }
  keep(x: number, y: number, w: number, h: number) { this.boxes.push([x, y, w, h]); }
  badge(x: number, y: number, n: number) {
    this.dot(x, y, 7.5, this.th.badge, { stroke: this.th.surface, w: 1.5 });
    this.text(x, y + (n > 9 ? 3.3 : 3.6), String(n), { size: n > 9 ? 9 : 10, weight: 600, fill: this.th.badgeInk, anchor: "middle" });
    this.keep(x - 8, y - 8, 16, 16);
  }

  /** How many boxes and lines a box would cover. */
  covered(x: number, y: number, w: number, h: number, margin = 2) {
    let boxes = 0, area = 0, lines = 0;
    for (const [ax, ay, aw, ah] of this.boxes) {
      const ox = Math.min(x + w + margin * 2, ax + aw) - Math.max(x - margin * 2, ax), oy = Math.min(y + h + margin, ay + ah) - Math.max(y - margin, ay);
      if (ox > 0 && oy > 0) { boxes++; area += ox * oy; }
    }
    for (const s of this.segs) if (touches(s, x - 3, y - 1, w + 6, h + 2)) lines++;
    return { boxes, area, lines };
  }

  /**
   * A label near a point where it covers no line, mark or other label: every direction at several
   * distances is scored and the cheapest kept, with a thin leader once it sits away from its point.
   */
  callout(px: number, py: number, lines: string[], o: { bounds: Segment; size?: number; fill?: string; prefer?: 1 | -1 }) {
    const size = o.size ?? 11.5, lh = size * 1.42, w = Math.max(...lines.map((l) => textWidth(l, size, 500))), h = lh * lines.length, [bx, by, bw, bh] = o.bounds;
    let best: { cost: number; x: number; y: number; dx: number; dy: number; dist: number; bad: boolean } | undefined;
    for (const [i, [dx, dy]] of DIRECTIONS.entries()) for (const dist of [9, 20, 34, 50, 68, 90]) {
      const side = dx > 0.2 ? 1 : dx < -0.2 ? -1 : 0;
      const x = px + dx * dist + side * (w / 2 + 3) - w / 2, y = py + dy * dist + (dy < 0 ? -h / 2 : dy > 0 ? h / 2 : 0) - h / 2;
      const outside = x < bx || x + w > bx + bw || y < by || y + h > by + bh, c = this.covered(x, y, w, h);
      let cost = dist * 0.55 + i * 1.2 + (o.prefer && Math.sign(dy) !== o.prefer ? 14 : 0) + (outside ? 400 : 0) + c.boxes * 60 + c.area * 0.4 + c.lines * 42;
      // The leader itself should not run across other lines.
      if (dist > 20) for (const s of this.segs) if (crosses(s, [px + dx * 6, py + dy * 6, px + dx * (dist - 3), py + dy * (dist - 3)])) cost += 12;
      if (!best || cost < best.cost) best = { cost, x, y, dx, dy, dist, bad: outside || c.boxes > 0 || c.lines > 1 };
    }
    const b = best!;
    if (b.bad) this.clashes++;
    if (b.dist > 12) this.line(px + b.dx * 6, py + b.dy * 6, px + b.dx * (b.dist - 2), py + b.dy * (b.dist - 2), this.th.leader);
    const anchor = b.dx < -0.2 ? "end" : b.dx > 0.2 ? "start" : "middle";
    lines.forEach((l, k) => this.text(b.x + (anchor === "end" ? w : anchor === "start" ? 0 : w / 2), b.y + lh * k + size * 1.08, l, { size, weight: 500, fill: o.fill, anchor, halo: true }));
    this.keep(b.x, b.y, w, h);
  }
}

export const runsWidth = (parts: Run[], gap = 5) => { const list = parts.filter((p) => p.s); return list.reduce((a, p) => a + textWidth(p.s, p.size ?? 12, p.weight ?? 400), 0) + gap * Math.max(0, list.length - 1); };

const DIRECTIONS: Point[] = [[0, -1], [0.7, -0.75], [-0.7, -0.75], [1, 0], [-1, 0], [0.7, 0.75], [-0.7, 0.75], [0, 1]];
function crosses([x1, y1, x2, y2]: Segment, [x3, y3, x4, y4]: Segment) {
  const d = (a: number, b: number, c: number, e: number, f: number, g: number) => (c - a) * (g - b) - (e - b) * (f - a);
  return d(x3, y3, x4, y4, x1, y1) * d(x3, y3, x4, y4, x2, y2) < 0 && d(x1, y1, x2, y2, x3, y3) * d(x1, y1, x2, y2, x4, y4) < 0;
}
const touches = (s: Segment, x: number, y: number, w: number, h: number) =>
  (s[0] >= x && s[0] <= x + w && s[1] >= y && s[1] <= y + h) || (s[2] >= x && s[2] <= x + w && s[3] >= y && s[3] <= y + h) || crosses(s, [x, y, x + w, y + h]) || crosses(s, [x, y + h, x + w, y]);

/** Straight, or a curve that never overshoots its points (monotone cubic). */
export function curve(pts: Point[], smooth = false): string {
  if (!smooth || pts.length < 3) return pts.map((p, i) => `${i ? "L" : "M"}${r2(p[0])} ${r2(p[1])}`).join("");
  const n = pts.length, dx: number[] = [], m: number[] = [], t: number[] = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1][0] - pts[i][0]; m[i] = (pts[i + 1][1] - pts[i][1]) / dx[i]; }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]);
  let d = `M${r2(pts[0][0])} ${r2(pts[0][1])}`;
  for (let i = 0; i < n - 1; i++) d += `C${r2(pts[i][0] + dx[i] / 3)} ${r2(pts[i][1] + (t[i] * dx[i]) / 3)} ${r2(pts[i + 1][0] - dx[i] / 3)} ${r2(pts[i + 1][1] - (t[i + 1] * dx[i]) / 3)} ${r2(pts[i + 1][0])} ${r2(pts[i + 1][1])}`;
  return d;
}

/** Where a drawing goes; it returns the height it took. */
export type Box = { x: number; y: number; w: number };
export type Drawing = (g: Pen, b: Box) => number;
/** The colour of the k-th series: past the theme's own colours a series is grey and told apart by its name. */
/** A theme colour may leave only four of the style's others; series past the last are a light and a dark grey. */
export const seriesColor = (th: Theme, k: number, muted = false) => (muted ? th.context : th.series[k] ?? (k === th.series.length ? th.context : th.contextInk));
export const seriesInk = (th: Theme, k: number, muted = false) => (muted ? th.contextInk : th.lineInk[k] ?? (k === th.series.length ? th.contextInk : th.ink));
/** Green for good, red for bad, grey for neither. */
export const toneInk = (th: Theme, good?: boolean | null) => (good === true ? th.good : good === false ? th.bad : th.sub);
