import { axisNum, clip, num, r2, runsWidth, scale, seriesColor, textWidth, toneInk, type Drawing, type Run } from "./pen.ts";

// Drawings with one named row per thing: rankings, last period against this one, funnels, shares, progress.

export type Good = "up" | "down" | "none";
/** Whether a change is good news: rising unless said otherwise; null when it is neither. */
export const goodChange = (delta: number, good: Good = "up") => (good === "none" || !delta ? null : delta > 0 === (good === "up"));
export const percentChange = (before: number, after: number) => {
  if (!before) return after ? "新增" : "持平";
  const p = ((after - before) / Math.abs(before)) * 100, shown = Math.abs(p) >= 10 ? Math.round(p) : Math.round(p * 10) / 10;
  return shown ? `${shown > 0 ? "+" : "−"}${Math.abs(shown).toLocaleString("zh-CN")}%` : "持平";
};
/** Room for the names on the left, never more than two fifths of the picture. */
function nameColumn(names: string[], w: number, size = 12.5, weight: 400 | 500 = 500) {
  const room = Math.min(w * 0.4, Math.max(...names.map((s) => textWidth(s, size, weight))));
  return { room, cut: (s: string) => clip(s, room, size, weight) };
}

export type RankingSpec = { rows: { name: string; value: number; before?: number; highlight?: boolean; note?: string }[]; good?: Good; unit?: string };
/** Bars in the given order; what it was before is a tick, the difference stands at the end. */
export function ranking(spec: RankingSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { rows, unit = "" } = spec, rh = 30, name = nameColumn(rows.map((r) => r.name), w), any = rows.some((r) => r.highlight);
    const side = rows.map((r): Run => {
      if (r.note) return { s: r.note, weight: 500, fill: th.sub };
      if (r.before === undefined) return { s: "" };
      const d = r.value - r.before;
      return { s: d ? `${d > 0 ? "+" : "−"}${num(Math.abs(d), unit)}` : "持平", weight: 500, fill: toneInk(th, goodChange(d, spec.good ?? "none")) };
    });
    const sideW = Math.max(...side.map((s) => textWidth(s.s, 12, 500))), valueW = Math.max(...rows.map((r) => textWidth(num(r.value, unit), 12.5, 600))) + 16;
    const L = x + name.room + 14, R = x + w - (sideW ? sideW + 14 : 0) - valueW, top = Math.max(...rows.flatMap((r) => [r.value, r.before ?? 0]), 1e-9), X = (v: number) => L + (v / top) * (R - L);
    rows.forEach((r, i) => {
      const cy = y + rh * (i + 0.5), end = X(r.value), was = r.before === undefined ? null : X(r.before);
      g.text(L - 14, cy + 4.5, name.cut(r.name), { size: 12.5, anchor: "end", weight: r.highlight ? 600 : 400, fill: r.highlight ? th.ink : th.sub });
      g.bar(L, cy - 8, end - L, 16, r.highlight || !any ? th.series[0] : th.dimBar, "right");
      if (was !== null) g.line(was, cy - 11, was, cy + 11, th.ink, { w: 2 });
      g.text((was !== null && was > end && was - end < valueW ? was : end) + 8, cy + 4.5, num(r.value, unit), { size: 12.5, weight: 600 });
      g.text(x + w, cy + 4.5, side[i].s, { weight: 500, anchor: "end", fill: side[i].fill });
    });
    g.line(L, y, L, y + rh * rows.length, th.axis);
    return rh * rows.length + 4;
  };
}

export type CompareSpec = { rows: { name: string; before: number; after: number; change?: string; note?: string; good?: Good }[]; unit?: string; good?: Good };
/** Two dots on one scale joined by a bar, a row per measure; the change and why at the end. */
export function compare(spec: CompareSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { rows, unit = "" } = spec, rh = 38, name = nameColumn(rows.map((r) => r.name), w), B = y + rows.length * rh;
    const side = rows.map((r): Run[] => [{ s: r.change ?? percentChange(r.before, r.after), size: 12.5, weight: 600, fill: toneInk(th, goodChange(r.after - r.before, r.good ?? spec.good ?? "none")) }, { s: r.note ?? "", size: 11.5, fill: th.sub }]);
    // In a narrow picture the reasons would leave no room for the dots: they go under the change instead.
    const under = Math.max(...side.map((s) => runsWidth(s, 8))) > w * 0.42, sideW = Math.max(...side.map((s) => (under ? Math.max(...s.map((p) => textWidth(p.s, p.size, p.weight))) : runsWidth(s, 8))));
    const L = x + name.room + 18, R = x + w - Math.min(sideW, w * 0.4) - 50, top = Math.max(...rows.flatMap((r) => [r.before, r.after]), 1e-9), ticks = scale(0, top, R - L > 260 ? 4 : 2).ticks.filter((t) => t <= top * 1.04), tick = axisNum(ticks, unit), X = (v: number) => L + (v / (top * 1.04)) * (R - L);
    for (const t of ticks) { g.line(X(t), y, X(t), B, t === 0 ? th.axis : th.grid); g.text(X(t), B + 16, tick(t), { size: 11, fill: th.muted, anchor: "middle" }); }
    rows.forEach((r, i) => {
      const cy = y + rh * (i + 0.5), a = X(r.before), b = X(r.after), up = r.after >= r.before;
      g.text(x, cy + 4.5, name.cut(r.name), { size: 12.5, weight: 500 });
      g.line(a, cy, b, cy, th.span, { w: 6, cap: "round" });
      g.dot(a, cy, 5, th.surface, { stroke: th.contextInk });
      g.dot(b, cy, 6, th.series[0], { stroke: th.surface, w: 1.5 });
      const put = (v: number, at: number, left: boolean, o: { size: number; weight?: 600; fill?: string }) => {
        const s = num(v, unit), over = left && at - 12 - textWidth(s, o.size, o.weight ?? 400) < L + 4;
        g.text(over ? at : at + (left ? -12 : 12), over ? cy - 11 : cy + 4, s, { ...o, anchor: over ? "middle" : left ? "end" : "start", halo: true });
      };
      put(r.before, a, up, { size: 11.5, fill: th.sub });
      put(r.after, b, !up, { size: 12, weight: 600 });
      const sx = x + w - Math.min(sideW, w * 0.4);
      if (under) { g.text(sx, cy + (r.note ? -2 : 4.5), side[i][0].s, side[i][0]); g.text(sx, cy + 13, clip(r.note ?? "", w * 0.4, 11.5), side[i][1]); } else g.runs(sx, cy + 4.5, side[i], { gap: 8 });
    });
    return B + 22 - y;
  };
}

export type FunnelSpec = { steps: { name: string; value: number; note?: string }[]; unit?: string };
/** Steps of one flow: the share kept is written between two bars, the step that loses most in red. */
export function funnel(spec: FunnelSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { steps, unit = "" } = spec, bh = 34, gap = 24, name = nameColumn(steps.map((s) => s.name), w), L = x + name.room + 20, top = Math.max(steps[0].value, 1e-9);
    const share = (v: number) => `${Math.round((v / top) * 1000) / 10}%`;
    const label = (i: number): Run[] => [{ s: num(steps[i].value, unit), size: 13, weight: 600 }, { s: i ? `占首步 ${share(steps[i].value)}` : "", size: 11.5, fill: th.muted }];
    const W = Math.max(60, x + w - L - Math.max(...steps.map((_, i) => runsWidth(label(i), 8))) - 12);
    const kept = steps.map((s, i) => (i && steps[i - 1].value ? s.value / steps[i - 1].value : 1)), worst = kept.indexOf(Math.min(...kept.slice(1)));
    steps.forEach((s, i) => {
      const cy = y + i * (bh + gap), len = Math.max(3, (s.value / top) * W);
      g.text(x, cy + bh / 2 + 4.5, name.cut(s.name), { size: 12.5, weight: 500 });
      if (i) {
        const before = Math.max(3, (steps[i - 1].value / top) * W), ink = i === worst && steps.length > 2 ? th.bad : th.sub;
        g.path(`M${r2(L)} ${r2(cy - gap)}L${r2(L + before)} ${r2(cy - gap)}L${r2(L + len)} ${r2(cy)}L${r2(L)} ${r2(cy)}Z`, { fill: th.span, op: 0.6 });
        g.runs(L + 10, cy - gap / 2 + 4, [{ s: `↓ ${Math.round(kept[i] * 1000) / 10}%`, size: 11.5, weight: 600, fill: ink }, { s: s.note ?? "", size: 11.5, fill: ink }], { gap: 8 });
      }
      g.rect(L, cy, len, bh, th.ordinal[Math.min(i, th.ordinal.length - 1)], { r: th.barR });
      g.runs(L + len + 10, cy + bh / 2 + 4.5, label(i), { gap: 8 });
    });
    return steps.length * (bh + gap) - gap;
  };
}

export type SharesSpec = { parts: string[]; rows: { name: string; values: number[] }[]; unit?: string };
/** A whole split the same way at several dates or groups; the share is written where it fits, the total at the end. */
export function shares(spec: SharesSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { rows, unit = "" } = spec, rh = 34, name = nameColumn(rows.map((r) => r.name), w), totals = rows.map((r) => r.values.reduce((a, b) => a + b, 0)), percent = unit === "%" || totals.every((t) => Math.abs(t - 100) < 0.6);
    const L = x + name.room + 14, W = x + w - L - (percent ? 0 : Math.max(...totals.map((t) => textWidth(num(t), 12, 600))) + 14);
    rows.forEach((r, i) => {
      const cy = y + i * rh, last = i === rows.length - 1;
      let cx = L;
      g.text(x, cy + 18, name.cut(r.name), { fill: last ? th.ink : th.sub, weight: last ? 600 : 400 });
      r.values.forEach((v, k) => {
        const len = totals[i] ? (v / totals[i]) * W : 0, words = `${Math.round((v / (totals[i] || 1)) * 100)}%`;
        g.rect(cx, cy, len - 2, 26, seriesColor(th, k), { r: th.barR ? 3 : 0 });
        if (textWidth(words, 11.5, 600) + 12 < len) g.text(cx + 8, cy + 17.3, words, { size: 11.5, weight: 600, fill: th.onSeries[k] ?? th.ink });
        cx += len;
      });
      if (!percent) g.text(x + w, cy + 18, num(totals[i]), { weight: 600, anchor: "end" });
    });
    return rows.length * rh - 8;
  };
}

export type ProgressSpec = { rows: { name: string; value: number; goal?: number; note?: string; late?: boolean }[] };
/** How far each named thing is (0–100) towards its own goal: short of it by more than ten points, or `late`, is red. */
export function progress(spec: ProgressSpec): Drawing {
  return (g, { x, y, w }) => {
    const th = g.th, { rows } = spec, rh = 34, name = nameColumn(rows.map((r) => r.name), w), side = Math.max(...rows.map((r) => textWidth(r.note ?? "", 11.5))), figure = textWidth("100%", 12.5, 600), L = x + name.room + 16, W = x + w - L - figure - 14 - (side ? side + 10 : 0);
    rows.forEach((r, i) => {
      const cy = y + i * rh + 15, short = r.goal === undefined ? 0 : r.goal - r.value, tone = r.late || short > 10 ? "bad" : short > 0 ? "warn" : "", fill = tone === "bad" ? th.badFill : tone === "warn" ? th.warn : th.series[0];
      g.text(x, cy + 4.5, name.cut(r.name), { size: 12.5 });
      g.rect(L, cy - 4.5, W, 9, tone === "bad" ? th.badWash : tone === "warn" ? th.warnWash : th.span, { r: 4.5 });
      if (r.value > 0) g.rect(L, cy - 4.5, Math.max(9, (W * Math.min(100, r.value)) / 100), 9, fill, { r: 4.5 });
      if (r.goal !== undefined) { const at = L + (W * Math.min(100, r.goal)) / 100; g.line(at, cy - 9, at, cy + 9, th.ink, { w: 1.6 }); }
      g.text(L + W + 14 + figure, cy + 4.5, `${Math.round(r.value)}%`, { size: 12.5, weight: 600, anchor: "end" });
      g.text(L + W + 24 + figure, cy + 4.5, r.note ?? "", { size: 11.5, fill: tone === "bad" ? th.bad : tone === "warn" ? th.warnInk : th.sub });
    });
    return rows.length * rh;
  };
}
