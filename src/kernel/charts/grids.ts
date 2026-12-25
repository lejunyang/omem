import { clip, curve, dayNumber, isoDay, num, r2, scale, seriesColor, shortDay, textWidth, toneInk, weekday, type Drawing } from "./pen.ts";
import { contrast } from "./color.ts";
import { goodChange, type Good } from "./rows.ts";
import type { Series } from "./trend.ts";

// Drawings on a grid: headline figures, the same small chart for several subjects, heat, calendars, tables.

export type MetricsSpec = { items: { label: string; value: string; unit?: string; change?: string; direction?: "up" | "down" | "flat"; tone?: boolean | null; note?: string; spark?: number[] }[] };
/** Headline figures: the number, its change with an arrow, and its recent course where there is room. */
export function metrics(spec: MetricsSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, n = spec.items.length, gap = th.tileGap, most = Math.max(2, Math.floor((w + gap) / 160)), per = n <= most ? n : Math.ceil(n / Math.ceil(n / most)), each = (w - gap * (per - 1)) / per, h = 104, p = th.tilePad;
    spec.items.forEach((m, i) => {
      const cx = x + (i % per) * (each + gap), cy = y + Math.floor(i / per) * (h + gap), room = each - p * 2;
      if (th.tile) g.rect(cx, cy, each, h, th.tile, { r: th.tileR }); else if (i % per) g.line(cx - gap / 2, cy + 4, cx - gap / 2, cy + h - 6, th.grid);
      g.text(cx + p, cy + 22, clip(m.label, room, 12), { fill: th.sub });
      let big = each < 130 ? 24 : 28;
      while (big > 15 && textWidth(m.value, big, 600) + (m.unit ? textWidth(m.unit, 12) + 5 : 0) > room) big--;
      const end = textWidth(m.value, big, 600);
      g.text(cx + p, cy + 56, m.value, { size: big, weight: 600 });
      if (m.unit) g.text(cx + p + end + 5, cy + 56, m.unit, { fill: th.sub });
      const ink = toneInk(th, m.tone), arrow = m.direction === "up" ? "▲" : m.direction === "down" ? "▼" : "";
      const at = m.change ? g.runs(cx + p, cy + h - 18, [{ s: arrow, size: 9, fill: ink }, { s: clip(m.change, room - 14, 12, 600), weight: 600, fill: ink }], { gap: 4 }) + 6 : cx + p;
      if (m.note && cx + each - p - at > 24) g.text(at, cy + h - 18, clip(m.note, cx + each - p - at, 11.5), { size: 11.5, fill: th.muted });
      const sw = Math.min(84, room - end - (m.unit ? textWidth(m.unit, 12) + 5 : 0) - 16);
      if (m.spark && m.spark.length > 1 && sw > 40) {
        const lo = Math.min(...m.spark), hi = Math.max(...m.spark), sx = cx + each - p - sw, pts = m.spark.map((v, k) => [sx + (k / (m.spark!.length - 1)) * sw, cy + 58 - ((v - lo) / (hi - lo || 1)) * 24] as const);
        g.path(curve(pts, th.smooth), { stroke: th.context, w: 1.8 });
        g.dot(...pts.at(-1)!, 3.4, th.series[0], { stroke: th.tile ?? th.surface, w: 1.5 });
      }
    });
    return Math.ceil(n / per) * (h + gap) - gap;
  };
}

export type MultiplesSpec = { labels: string[]; items: { name: string; note?: string; tone?: "good" | "bad"; series: Series[] }[]; sameScale?: boolean; partial?: boolean; unit?: string; height?: number };
/** The same small chart for several subjects, sharing the dates; each on its own scale unless asked otherwise. */
export function multiples(spec: MultiplesSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { labels, items, unit = "" } = spec, n = labels.length, gap = 26, per = Math.min(items.length, Math.max(1, Math.floor((w + gap) / 230))), each = (w - gap * (per - 1)) / per, h = spec.height ?? 104, rowH = h + 62;
    const top = (list: Series[]) => Math.max(1e-9, ...list.flatMap((s) => s.values).filter((v): v is number => v !== null)) * 1.05, shared = top(items.flatMap((i) => i.series));
    items.forEach((it, i) => {
      const cx = x + (i % per) * (each + gap), cy = y + Math.floor(i / per) * rowH, T = cy + 34, B = T + h, sc = scale(0, spec.sameScale ? shared : top(it.series), 3);
      const L = cx + Math.max(...sc.ticks.map((t) => textWidth(num(t, unit), 10.5))) + 7, R = cx + each - 4, X = (k: number) => L + 5 + (k / Math.max(1, n - 1)) * (R - L - 10), Y = (v: number) => B - (v / sc.max) * h;
      const name = clip(it.name, each, 13, 600), at = textWidth(name, 13, 600) + 8;
      g.text(cx, cy + 13, name, { size: 13, weight: 600 });
      if (it.note && each - at > 30) g.text(cx + at, cy + 13, clip(it.note, each - at, 11.5), { size: 11.5, fill: toneInk(th, it.tone && it.tone === "good"), weight: it.tone ? 500 : 400 });
      for (const t of sc.ticks) { g.line(L, Y(t), R, Y(t), t ? th.grid : th.axis); g.text(L - 6, Y(t) + 3.6, num(t, unit), { size: 10.5, fill: th.muted, anchor: "end" }); }
      it.series.forEach((s, k) => {
        const color = seriesColor(th, k, s.muted), ps = s.values.map((v, j) => (v === null ? null : ([X(j), Y(v)] as const))), whole = spec.partial ? n - 1 : n;
        let from = 0;
        for (let j = 0; j <= whole; j++) if (j === whole || !ps[j]) { const run = ps.slice(from, j).filter((p) => p !== null); if (run.length > 1) g.path(curve(run, th.smooth), { stroke: color }); from = j + 1; }
        const last = ps[n - 1], before = ps[n - 2], end = ps.slice(0, whole).findLast((p) => p);
        if (spec.partial && last && before) { g.path(curve([before, last]), { stroke: color, w: 1.5, dash: "2 4" }); g.dot(...last, 3, th.surface, { stroke: color, w: 1.6 }); }
        if (end) g.dot(...end, 3.4, color, { stroke: th.surface, w: 1.5 });
        const real = s.values.slice(0, whole), hi = real.indexOf(Math.max(...real.filter((v): v is number => v !== null))), words = num(real[hi], unit), half = textWidth(words, 11, 600) / 2 + 2;
        if (hi >= 0) g.text(Math.min(Math.max(X(hi), L + half), R - half + 6), Y(real[hi]!) - 7, words, { size: 11, weight: 600, anchor: "middle", halo: true });
      });
      [...new Set(each < 200 || n < 5 ? [0, n - 1] : [0, Math.floor((n - 1) / 2), n - 1])].forEach((k) => g.text(X(k), B + 15, shortDay(labels[k]), { size: 10.5, fill: th.muted, anchor: k === 0 && n > 1 ? "start" : k === n - 1 ? "end" : "middle" }));
    });
    return Math.ceil(items.length / per) * rowH - 6;
  };
}

export type HeatSpec = { rows: string[]; columns: string[]; values: (number | null)[][]; unit?: string };
/** Weekday by hour, or any grid: one hue, darker is more, the busiest cells written out. */
export function heat(spec: HeatSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { rows, columns, values, unit = "" } = spec, lab = Math.max(...rows.map((r) => textWidth(r, 11.5))) + 12, cw = (w - lab) / columns.length, ch = Math.min(30, Math.max(20, cw * 0.62)), T = y + 20, top = Math.max(1e-9, ...values.flat().map((v) => v ?? 0));
    const every = Math.max(1, Math.ceil((Math.max(...columns.map((c) => textWidth(c, 11))) + 6) / cw));
    columns.forEach((c, j) => { if (!(j % every)) g.text(x + lab + cw * (j + 0.5), y + 11, c, { size: 11, fill: th.muted, anchor: "middle" }); });
    rows.forEach((r, i) => {
      g.text(x, T + ch * (i + 0.5) + 4, r, { size: 11.5, fill: th.sub });
      columns.forEach((_, j) => {
        const v = values[i][j], k = !v || v < 0 ? 0 : Math.min(th.seq.length - 1, 1 + Math.floor((v / top) * (th.seq.length - 1.001))), words = v === null ? "" : num(v, unit);
        g.rect(x + lab + cw * j + 1, T + ch * i + 1, cw - 2, ch - 2, v === null ? g.hatch(th.leader) : th.seq[k], { r: th.cellR });
        if (v !== null && v >= top * 0.72 && textWidth(words, 11, 600) < cw - 4) g.text(x + lab + cw * (j + 0.5), T + ch * (i + 0.5) + 4, words, { size: 11, weight: 600, fill: contrast("#ffffff", th.seq[k]) >= 3 ? "#ffffff" : th.ink, anchor: "middle" });
      });
    });
    const B = T + ch * rows.length + 12;
    g.text(x + lab, B + 9, "少", { size: 11, fill: th.muted });
    th.seq.forEach((c, k) => g.rect(x + lab + 18 + k * 20, B, 18, 10, c, { r: Math.min(2, th.cellR) }));
    g.text(x + lab + 24 + th.seq.length * 20, B + 9, "多", { size: 11, fill: th.muted });
    return B + 14 - y;
  };
}

export type GanttSpec = { rows: { name: string; from: string; to: string; done?: number; late?: boolean; note?: string; milestones?: { at: string; done?: boolean }[] }[]; today?: string };
/** Projects on a calendar: the part done in full colour, milestones as diamonds (filled once passed), today's line. */
export function gantt(spec: GanttSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { rows, today } = spec, dates = rows.flatMap((r) => [r.from, r.to, ...(r.milestones ?? []).map((m) => m.at)]).map(dayNumber);
    const d0 = Math.min(...dates) - 1, rh = 40, T = y + 22, B = T + rh * rows.length;
    const lab = Math.min(w * 0.3, Math.max(...rows.map((r) => textWidth(r.name, 12.5, 500)))), L = x + lab + 20;
    // Notes stand after their bar: the calendar gives up some width when one that ends late has much to say.
    const R = x + w - 8, full = (R - L) / (Math.max(...dates) + 1 - d0), ends = rows.map((r) => Math.max(dayNumber(r.to), ...(r.milestones ?? []).map((m) => dayNumber(m.at))) - d0);
    const dayW = Math.max(full * 0.62, Math.min(full, ...rows.map((r, i) => (R - L - 18 - textWidth(r.note ?? "", 11.5, 500)) / ends[i]))), d1 = Math.floor(d0 + (R - L) / dayW), X = (iso: string) => L + (dayNumber(iso) - d0) * dayW, step = Math.max(1, Math.ceil(44 / (dayW * 7)));
    let weeks = 0;
    for (let d = d0; d <= d1; d++) { const iso = isoDay(d); if (weekday(iso) !== 1 || weeks++ % step) continue; g.line(X(iso), T, X(iso), B, th.grid); if (X(iso) + 34 < R) g.text(X(iso) + 4, y + 12, shortDay(iso), { size: 11, fill: th.muted }); }
    const tx = today && dayNumber(today) >= d0 && dayNumber(today) <= d1 ? X(today) : null;
    rows.forEach((_, i) => { if (i) g.line(x, T + rh * i, R, T + rh * i, th.grid); });
    if (tx !== null) g.line(tx, T - 4, tx, B, th.accent, { w: 1.5 });
    rows.forEach((r, i) => {
      const cy = T + rh * (i + 0.5), a = X(r.from), b = Math.max(a + 4, X(r.to)), marks = r.milestones ?? [];
      g.text(x, cy + 4.5, clip(r.name, lab, 12.5, 500), { size: 12.5, weight: 500 });
      g.rect(a, cy - 7, b - a, 14, r.late ? th.badWash : th.span, { r: Math.max(2, Math.min(7, th.barR)) });
      if (r.done) g.rect(a, cy - 7, ((b - a) * Math.min(100, r.done)) / 100, 14, r.late ? th.badFill : th.series[0], { r: Math.max(2, Math.min(7, th.barR)) });
      for (const m of marks) g.raw(`<path d="M${r2(X(m.at))} ${r2(cy - 7)}l7 7l-7 7l-7 -7z" fill="${m.done ? th.ink : th.surface}" stroke="${th.ink}" stroke-width="1.6"/>`);
      if (!r.note) return;
      const tw = textWidth(r.note, 11.5, 500), first = Math.min(a, ...marks.map((m) => X(m.at) - 8));
      let at = Math.max(b, ...marks.map((m) => X(m.at) + 8)) + 8;
      if (tx !== null && tx > at - 4 && tx < at + tw) at = tx + 8;
      const before = at + tw > x + w && first - 8 - tw > L;
      g.text(before ? first - 8 : Math.min(at, x + w - tw), cy + 4.5, r.note, { size: 11.5, fill: r.late ? th.bad : th.sub, weight: r.late ? 500 : 400, halo: true, anchor: before ? "end" : "start" });
    });
    if (tx !== null) { g.rect(tx - 17, T - 19, 34, 16, th.accent, { r: Math.min(3, th.barR) }); g.text(tx, T - 7, "今天", { size: 11, weight: 600, fill: "#ffffff", anchor: "middle" }); }
    return B - y + 4;
  };
}

export type TableSpec = { columns: { name: string; type?: "text" | "number" | "bar" | "change"; unit?: string; good?: Good; merge?: boolean }[]; rows: { cells: (string | number | null)[]; total?: boolean; highlight?: boolean }[] };
/** A table to read as a picture: bars in cells, changes with an arrow and coloured by whether they are good. */
export function table(spec: TableSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { columns, rows } = spec, rh = 30, right = (j: number) => columns[j].type === "number" || columns[j].type === "change";
    const words = (v: string | number | null, j: number) => (v === null || v === "" ? "—" : typeof v === "string" ? v : `${v.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}${columns[j].unit ?? ""}`);
    // Widths follow the content; what is left over goes to the bars, or evenly.
    const need = columns.map((c, j) => Math.max(textWidth(c.name, 11.5, 600), ...rows.map((r) => textWidth(words(r.cells[j] ?? null, j), 12, 600) + (c.type === "change" ? 14 : 0))) + 22 + (c.type === "bar" ? 60 : 0));
    const sum = need.reduce((a, b) => a + b, 0), bars = columns.filter((c) => c.type === "bar").length, spare = w - sum;
    const widths = spare < 0 ? need.map((n) => (n * w) / sum) : need.map((n, j) => n + (bars ? (columns[j].type === "bar" ? (spare * 0.6) / bars : (spare * 0.4) / Math.max(1, columns.length - bars)) : spare / columns.length));
    const cx = widths.reduce((a, v) => [...a, a.at(-1)! + v], [x]), top = columns.map((c, j) => (c.type === "bar" ? Math.max(1e-9, ...rows.filter((r) => !r.total).map((r) => Number(r.cells[j]) || 0)) : 0));
    if (th.tableHead) g.rect(x, y, w, 30, th.tableHead, { r: th.barR ? 4 : 0 }); else g.line(x, y + 30, x + w, y + 30, th.ink, { w: 1.2 });
    columns.forEach((c, j) => g.text(right(j) ? cx[j + 1] - 12 : cx[j] + 10, y + 19.5, clip(c.name, widths[j] - 14, 11.5, 600), { size: 11.5, weight: 600, fill: th.sub, anchor: right(j) ? "end" : "start" }));
    let cy = y + 30;
    rows.forEach((r, i) => {
      const same = (j: number) => !!columns[j].merge && i > 0 && !rows[i - 1].total && rows[i - 1].cells[j] === r.cells[j], my = cy + rh / 2 + 4.3, weight = r.total || r.highlight ? 600 : 400, group = columns[0].merge && !same(0);
      if (r.highlight) g.rect(x, cy, w, rh, th.focus);
      if (i) g.line(columns[0].merge && !group ? cx[1] : x, cy, x + w, cy, group || rows[i - 1].total ? th.axis : th.grid);
      columns.forEach((c, j) => {
        const v = r.cells[j] ?? null, at = right(j) ? cx[j + 1] - 12 : cx[j] + 10, anchor = right(j) ? "end" as const : "start" as const;
        if (same(j)) return;
        if (v === null || v === "") { if (!(r.total && c.merge) && !(r.total && c.type !== "number" && c.type !== "change" && c.type !== "bar")) g.text(at, my, "—", { fill: th.muted, anchor }); return; }
        if (c.type === "bar" && typeof v === "number") {
          const fig = textWidth(words(top[j], j), 12, 600);
          g.text(cx[j] + 10 + fig, my, words(v, j), { weight, anchor: "end" });
          if (!r.total) g.bar(cx[j] + 18 + fig, cy + 9, (Math.max(0, v) / top[j]) * (widths[j] - fig - 34), 12, r.highlight || !rows.some((q) => q.highlight) ? th.series[0] : th.dimBar, "right");
        } else if (c.type === "change" && typeof v === "number") {
          const ink = toneInk(th, goodChange(v, c.good));
          g.runs(at, my, [{ s: v > 0 ? "▲" : v < 0 ? "▼" : "", size: 9, fill: ink }, { s: v ? words(Math.abs(v), j) : "持平", weight: 500, fill: ink }], { anchor: "end", gap: 4 });
        } else g.text(at, my, clip(words(v, j), widths[j] - 14, 12, weight), { weight: c.merge ? 600 : weight, anchor });
      });
      cy += rh;
    });
    g.line(x, cy, x + w, cy, th.axis);
    return cy - y;
  };
}
