import { axisNum, num, scale, seriesColor, shortDay, textWidth, wrap, type Box, type Drawing, type Pen } from "./pen.ts";
import type { Mark, Phase, RefLine, Series } from "./trend.ts";

export type ColumnsSpec = {
  labels: string[]; series: Series[]; unit?: string; height?: number;
  /** The label the headline is about: full colour and a larger figure, the rest faded. */
  highlight?: string;
  /** Several series stand next to each other (two periods, plan and actual) instead of adding up to one column. */
  beside?: boolean;
  marks?: Mark[]; phases?: Phase[]; lines?: RefLine[]; partial?: string;
};

/** Columns, alone, stacked or side by side: the total (or each figure) on them, reference lines named at the side, stretches of labels bracketed underneath. */
export function columns(spec: ColumnsSpec): Drawing {
  return (g, b) => {
    const marks = spec.marks ?? [], words = () => draw(g, b, spec, false);
    return marks.length ? g.attempt(words, () => marks.length <= (b.w > 640 ? 5 : 2), () => draw(g, b, spec, true)) : words();
  };
}

function draw(g: Pen, { x, y, w }: Box, spec: ColumnsSpec, numbered: boolean) {
  const th = g.th, { labels, series, unit = "" } = spec, n = labels.length, m = series.length;
  const apart = !!spec.beside && m > 1, figures = labels.map((_, i) => series.map((s) => s.values[i] ?? 0));
  // What stands on a label: the stack's height, or the tallest of the columns next to each other.
  const total = figures.map((v) => (apart ? Math.max(...v) : v.reduce((a, c) => a + c, 0))), empty = labels.map((_, i) => series.every((s) => s.values[i] === null));
  const refs = spec.lines ?? [], low = Math.min(0, ...total, ...(apart ? figures.flat() : [])), high = Math.max(...total, ...refs.map((r) => r.value), low + 1e-9) * 1.08;
  const ticks = scale(low, high, 4).ticks.filter((t) => t <= high), tick = axisNum(ticks, unit), min = Math.min(low, ticks[0]);
  const L = x + Math.max(...ticks.map((t) => textWidth(tick(t), 11))) + 10, R = x + w - Math.max(0, ...refs.map((r) => textWidth(r.text, 11.5, 500) + 10));
  const marks = (spec.marks ?? []).map((k) => ({ ...k, i: labels.indexOf(k.at) })).sort((a, b) => a.i - b.i);
  const lines = marks.map((k) => (numbered ? [] : wrap(k.text, 110, 11.5, 500))), above = numbered ? 20 : Math.max(0, ...lines.map((l) => l.length * 15 + 8));
  const T = y + 18 + above, H = spec.height ?? (w > 640 ? 200 : 170), B = T + H, band = (R - L) / n, bar = Math.min(34, band * 0.62), Y = (v: number) => B - ((v - min) / (high - min)) * H;
  const hi = spec.highlight === undefined ? -1 : labels.indexOf(spec.highlight), last = spec.partial ? n - 1 : -1;

  if (last >= 0) g.rect(L + band * last + 1, T - 10, band - 2, H + 10, th.partial);
  for (const t of ticks) { g.line(L, Y(t), R, Y(t), t === 0 ? th.axis : th.grid); g.text(L - 8, Y(t) + 4, tick(t), { size: 11, fill: th.muted, anchor: "end" }); }
  let side = -Infinity;
  for (const r of [...refs].sort((a, b) => b.value - a.value)) { g.line(L, Y(r.value), R, Y(r.value), th.sub, { w: 1.4, dash: "6 4" }); side = Math.max(Y(r.value) + 4, side + 15); g.text(R + 8, side, r.text, { size: 11.5, weight: 500, fill: th.sub }); }

  // A figure on every column while they are wide enough; past that on the highlighted, the highest and the last.
  const each = Math.min(24, (band * 0.78) / m), room = apart ? each + 1 : band;
  const wide = Math.max(...(apart ? figures.flat() : total).map((t) => textWidth(num(t, unit), 11.5))) + (apart ? 0 : 4) <= room, top = total.indexOf(Math.max(...total));
  const every = Math.max(1, Math.ceil((Math.max(...labels.map((l) => textWidth(shortDay(l), 11))) + 8) / band));
  labels.forEach((l, i) => {
    const cx = L + band * (i + 0.5), dim = hi >= 0 && i !== hi, live = series.map((s, k) => ({ k, v: s.values[i] ?? 0 })).filter((s) => s.v !== 0), down = total[i] < 0;
    if (apart) {
      series.forEach((s, k) => {
        const v = s.values[i], bx = cx - (each * m) / 2 + each * k;
        if (v !== null && v !== 0) g.bar(bx + 1, Math.min(Y(v), Y(0)), each - 2, Math.abs(Y(v) - Y(0)), dim ? th.tint[k] ?? th.context : seriesColor(th, k, s.muted), v < 0 ? "down" : "up");
        if (wide || i === hi) g.text(bx + each / 2, (v ?? 0) < 0 ? Y(v!) + 15 : Y(v ?? 0) - 6, v === null ? "—" : num(v, unit), { size: 11.5, weight: i === hi ? 600 : 400, fill: i === hi ? th.ink : th.sub, anchor: "middle", halo: i === last ? th.partial : true });
      });
    }
    let base = Y(0);
    if (!apart) live.forEach(({ k, v }, j) => {
      const h = Math.abs(Y(v) - Y(0)), color = dim ? (m > 1 ? th.tint[k] ?? th.context : th.dimBar) : seriesColor(th, k, series[k].muted);
      g.bar(cx - bar / 2, down ? base : base - h, bar, h, color, down ? "down" : j === live.length - 1 ? "up" : "flat");
      if (j) g.line(cx - bar / 2, base, cx + bar / 2, base, th.surface, { w: 2 });
      base += down ? h : -h;
    });
    if (!apart && (wide || i === hi || i === top || i === n - 1)) {
      const at = down ? base + 15 : base - 6, words = empty[i] ? "—" : num(total[i], unit), tw = textWidth(words, 12, 600);
      for (const r of refs) if (Math.abs(Y(r.value) - (at - 4)) < 9) g.rect(cx - tw / 2 - 4, Y(r.value) - 2, tw + 8, 4, i === last ? th.partial : th.surface);
      g.text(cx, at, words, { size: i === hi ? 14 : 11.5, weight: i === hi ? 600 : 400, fill: i === hi ? th.ink : th.sub, anchor: "middle", halo: i === last ? th.partial : true });
    }
    if (i === hi || !((n - 1 - i) % every)) g.text(cx, B + 17, shortDay(l), { size: 11, fill: i === hi ? th.ink : th.muted, weight: i === hi ? 600 : 400, anchor: "middle" });
  });
  if (last >= 0) g.text(Math.min(L + band * (last + 0.5), x + w - textWidth(spec.partial!, 10.5) / 2), T - 14, spec.partial!, { size: 10.5, fill: th.warnInk, anchor: "middle", halo: true });

  const taken: [number, number][] = [];
  marks.forEach((k, j) => {
    const cx = L + band * (k.i + 0.5), over = Y(Math.max(0, total[k.i])) - 20;
    if (numbered) { g.notes.push({ date: shortDay(k.at), text: k.text }); g.badge(cx, over - 6, g.notes.length); return; }
    const tw = Math.max(...lines[j].map((s) => textWidth(s, 11.5, 500))), mid = Math.min(Math.max(cx, L + tw / 2), x + w - tw / 2), h = lines[j].length * 15;
    if (taken.some(([a, b]) => mid - tw / 2 < b + 8 && mid + tw / 2 > a - 8) || total.some((t, i) => i !== k.i && Math.abs(L + band * (i + 0.5) - mid) < tw / 2 + bar / 2 && Y(t) - 18 < over - 10)) g.clashes++;
    taken.push([mid - tw / 2, mid + tw / 2]);
    g.line(cx, over + 1, cx, over - 8, th.leader);
    lines[j].forEach((s, i) => g.text(mid, over - 13 - h + 15 * (i + 1), s, { size: 11.5, weight: 500, anchor: "middle", halo: true }));
  });

  let bottom = B + 24;
  for (const p of spec.phases ?? []) {
    const a = L + band * labels.indexOf(p.from) + 5, c = L + band * (labels.indexOf(p.to) + 1) - 5;
    g.line(a, B + 25, c, B + 25, th.axis);
    g.text((a + c) / 2, B + 40, p.text, { size: 11, fill: th.sub, anchor: "middle" });
    bottom = B + 46;
  }
  return bottom - y;
}

export type WaterfallSpec = { steps: { name: string; value: number; total?: boolean }[]; good?: "up" | "down" | "none"; unit?: string; height?: number };
/** What moved a total from one figure to another. A step of more than half the total starts the axis above zero, and says so. */
export function waterfall(spec: WaterfallSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { steps, unit = "" } = spec, n = steps.length, H = spec.height ?? 190, T = y + 20, B = T + H, band = w / n, bar = Math.min(46, band * 0.58);
    let sum = 0;
    const bars = steps.map((s) => { if (s.total) { sum = s.value; return { s, a: 0, b: s.value }; } const a = sum; sum += s.value; return { s, a, b: sum }; });
    const low = Math.min(0, ...bars.map((b) => Math.min(b.a, b.b))), high = Math.max(...bars.flatMap((b) => [b.a, b.b]), low + 1e-9), Y = (v: number) => B - ((v - low) / (high * 1.08 - low)) * H;
    g.line(x, Y(0), x + w, Y(0), th.axis);
    let bottom = B;
    bars.forEach((b, i) => {
      const cx = x + band * (i + 0.5), top = Y(Math.max(b.a, b.b)), foot = Y(Math.min(b.a, b.b)), good = spec.good === "none" || !b.s.value ? null : b.s.value > 0 === ((spec.good ?? "up") === "up");
      if (b.s.total) g.bar(cx - bar / 2, top, bar, foot - top, th.series[0], b.b < 0 ? "down" : "up"); else g.rect(cx - bar / 2, top, bar, Math.max(2, foot - top), good === null ? th.context : good ? th.goodFill : th.badFill, { r: Math.min(2, th.barR) });
      if (i < n - 1) g.line(cx + bar / 2, Y(b.b), cx + band - bar / 2, Y(b.b), th.context, { dash: "2 3" });
      g.text(cx, top - 7, b.s.total ? num(b.s.value, unit) : `${b.s.value > 0 ? "+" : "−"}${num(Math.abs(b.s.value), unit)}`, { size: b.s.total ? 14 : 12.5, weight: 600, anchor: "middle" });
      wrap(b.s.name, band - 8, 11.5).forEach((l, k) => { g.text(cx, B + 17 + k * 15, l, { size: 11.5, fill: th.sub, anchor: "middle" }); bottom = Math.max(bottom, B + 24 + k * 15); });
    });
    return bottom - y;
  };
}
