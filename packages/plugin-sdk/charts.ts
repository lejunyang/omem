import {
  type ChartSpec, type DrawnSeries, type DrawnSpec, type MetricItem, type MetricGroup, type MetricsOptions, full, compact, withUnit, rungUnit, dialTicks, textW, clip, curve, fmtUnit,
  seriesColor, ACCENT,
} from "./charts/values.ts";
import { ensureChartStyle, h, s, linkOr, anim, playWhenSeen, countUp } from "./charts/dom.ts";
import { tooltip, hover, legend, spread } from "./charts/interaction.ts";
import { cartesian, ariaSummary } from "./charts/cartesian.ts";

export { type ChartSeries, type ChartSpec, type MetricItem, type MetricGroup, type MetricsOptions, full, compact, withUnit, rungUnit, dialTicks, curve, seriesColor } from "./charts/values.ts";
export { ensureChartStyle, setChartMotion } from "./charts/dom.ts";

/**
 * omem's charts and figures, drawn without a framework (docs/v2/kernel/interactive-ui.md, “图表的样子”).
 * One drawing for every place that shows a chart: component blocks (blocks.ts, so agents' `show`
 * and plugin pages), and omem's own pages through the thin Vue components in
 * web/src/components/charts/. Feishu cards cannot run this; src/adapters/channels/lark/cards/lark-ui.ts builds a VChart
 * spec in the same colours.
 *
 * The look is “countable units”: the unit a reader would count is drawn as a mark of its own.
 * - Columns are ladders of thin rungs, one rung a unit (or a round number of units, said under the
 *   chart), every fifth rung heavier; the value is written on top.
 * - Rows are runs of short upright ticks, the value at the end of the run.
 * - A line has a dot per point (hollow on weekends for days), a barcode of one tick per label on its
 *   floor, and its highest and last points written beside a larger dot.
 * - An area is a hairline per point from the floor up to an outline, the peak's hairline drawn in.
 * - Shares are a dial of a hundred ticks, one tick a percent, coloured by part, named around the rim.
 * - Figures are large numbers under a small spaced label, with a course drawn the same way.
 * Colour: one series is the blue ramp (`--chart-seq-*`); several are the categorical slots
 * `--chart-1`…`--chart-8`, named on the chart; `--chart-accent` marks the one thing to look at (the
 * highlighted label, a peak, what passes a goal). No frames, no fills behind the marks.
 * Motion: when a chart first comes into view its marks are drawn in once (rungs climb, lines are
 * stroked, hairlines rise, the dial sweeps, numbers count up), about a second, never looping; not at
 * all under `prefers-reduced-motion`, inside `[data-chart-still]`, with `<html data-chart-motion="off">`
 * or after `setChartMotion(false)`. On hover the pointed mark stays and the rest fade.
 * Every chart can be read without colour or pointer: values on the marks, a tooltip that the arrow
 * keys step through, and the numbers as a table (“看数据”).
 *
 * Text goes in through textContent only. Colours are CSS variables only.
 */

// ------------------------------------------------------------------ the frame

/**
 * Draw a chart into `el` (replacing what is there) at the width it gets, redrawn when that changes.
 * Returns a function that stops following the width.
 */
export function mountChart(el: HTMLElement, spec: ChartSpec): () => void {
  const doc = el.ownerDocument;
  ensureChartStyle(doc);
  el.classList.add("oc");
  const d = normalize(spec);
  const unitText = d.unit && d.unit !== "%" ? `单位：${d.unit}` : "";
  const sub = [d.caption, unitText].filter(Boolean).join(" · ");
  const head = d.title || sub ? h(doc, "div", { class: "oc-head" }, d.title ? h(doc, "span", { class: "oc-title" }, d.title) : null, sub ? h(doc, "span", { class: "oc-sub" }, sub) : null) : null;
  const body = h(doc, "div", { class: "oc", style: "gap:8px" });
  const note = d.note ? h(doc, "p", { class: "oc-note" }, d.note) : null;
  // Rows already show every value as text; the others fold their numbers into a table.
  const table = d.table !== false && d.kind !== "hbar";
  // Past a handful of columns a row of bars squeezes to nothing and the headings run over each
  // other: the numbers themselves are the picture then.
  const columns = d.kind === "hbar" && d.series.length + (d.extras?.length ?? 0) > MOST_ROW_COLUMNS;
  el.replaceChildren(...[head, body, note, table ? dataTable(doc, d) : null].filter((x): x is HTMLElement => !!x));
  let stopMotion = () => {};
  let counters: Element[] = [];
  let armed = false, played = false;
  const arm = () => {
    if (armed) return;
    armed = true;
    stopMotion = playWhenSeen(body, () => {
      played = true;
      counters.forEach((c) => countUp(c));
    });
  };
  // Everything is drawn for a width (rows only to pick how much a tick is worth).
  let drawnAt = 0;
  const draw = () => {
    const w = Math.max(240, Math.min(960, Math.round(body.clientWidth || el.clientWidth || 600)));
    if (Math.abs(w - drawnAt) < 8) return;
    // A redraw after the entrance has played draws the marks plain.
    if (played) body.classList.remove("oc-anim", "oc-run");
    drawnAt = w;
    const out = columns ? [numberTable(doc, d, true)] : d.kind === "pie" ? dial(doc, d, w) : d.kind === "hbar" ? rows(doc, d, w) : cartesian(doc, d, w);
    counters = Array.from(out.flatMap((x) => Array.from(x.querySelectorAll(".oc-count"))));
    body.replaceChildren(...out);
    arm();
  };
  draw();
  if (typeof ResizeObserver === "undefined") return () => stopMotion();
  const ro = new ResizeObserver(draw);
  ro.observe(body);
  return () => {
    ro.disconnect();
    stopMotion();
  };
}

function normalize(spec: ChartSpec): DrawnSpec {
  const n = spec.labels.length;
  const series = (spec.kind === "pie" ? spec.series.slice(0, 1) : spec.series).map((x): DrawnSeries => ({
    ...x,
    values: Array.from({ length: n }, (_, i) => (Number.isFinite(x.values[i]) ? x.values[i]! : 0)),
    ...(x.values.includes(null) ? { gaps: Array.from({ length: n }, (_, i) => x.values[i] === null) } : {}),
  }));
  return { ...spec, series };
}

const MOST_ROW_COLUMNS = 6;

/** The numbers as a table, folded under the chart: the way to read it without the picture. */
function dataTable(doc: Document, d: DrawnSpec) {
  return h(doc, "details", {}, h(doc, "summary", {}, "看数据"), numberTable(doc, d));
}

/** `wide`: shown in place of the chart, so headings wrap and the table takes the width there is. */
function numberTable(doc: Document, d: DrawnSpec, wide = false) {
  const unit = d.unit ?? "";
  const cell = (ser: DrawnSeries, i: number) => {
    if (ser.gaps?.[i]) return h(doc, "td", { class: "num" }, "—");
    const text = `${full(ser.values[i])}${unit}`;
    const href = ser.links?.[i] ?? (d.series.length === 1 ? d.links?.[i] : undefined);
    return h(doc, "td", { class: "num" }, href ? h(doc, "a", { href }, text) : text);
  };
  const extras = d.extras ?? [];
  const extra = (x: (typeof extras)[number], i: number) => {
    const text = x.values[i] || (wide ? "—" : "");
    const href = x.links?.[i];
    return h(doc, "td", { class: "num" }, href && text ? h(doc, "a", { href }, text) : text);
  };
  return h(doc, "div", { class: "oc-scroll" }, h(doc, "table", wide ? { class: "oc-wide" } : {},
    h(doc, "thead", {}, h(doc, "tr", {}, h(doc, "th", {}, ""), ...d.series.map((ser) => h(doc, "th", {}, ser.name)), ...extras.map((x) => h(doc, "th", {}, x.name)))),
    h(doc, "tbody", {}, ...d.labels.map((l, i) => h(doc, "tr", {}, h(doc, "th", {}, l), ...d.series.map((ser) => cell(ser, i)), ...extras.map((x) => extra(x, i))))),
  ));
}

// ------------------------------------------------------------------ rows

/**
 * Rows in the given order (rankings, long names, several measures side by side): the name on the
 * left, a run of short upright ticks (one a unit, every fifth taller) and the value at its end, other
 * columns as text at the end of the row. Plain HTML with a stretched SVG per run, so names wrap to the
 * room there is, rows can be links and nothing needs redrawing. A table of one or two rows is a number
 * and a thin bar: a run of ticks would only look odd there.
 */
function rows(doc: Document, d: DrawnSpec, W: number): HTMLElement[] {
  const n = d.labels.length;
  const m = d.series.length;
  const stacked = m > 1 && !!d.stack;
  const unit = d.unit ?? "";
  const hl = d.highlight ? d.labels.indexOf(d.highlight) : -1;
  const sums = d.labels.map((_, i) => d.series.reduce((a, x) => a + Math.max(0, x.values[i]), 0));
  const negs = d.labels.map((_, i) => d.series.reduce((a, x) => a + Math.min(0, x.values[i]), 0));
  const vals = stacked ? [...sums, ...negs] : d.series.flatMap((x) => x.values);
  const whole = vals.every(Number.isInteger);
  const plain = n <= 2 && m === 1;
  // About one tick every four or five pixels of the run at its longest.
  const runW = Math.max(100, W * 0.6 - (d.extras?.length ?? 0) * 70);
  const u = rungUnit(Math.max(...vals.map(Math.abs), ...(d.goal !== undefined ? [Math.abs(d.goal)] : [])), whole, Math.max(12, Math.min(110, Math.round(runW / 4.5))));
  const lo = Math.min(0, Math.floor(Math.min(...vals, ...(d.goal !== undefined ? [d.goal] : [])) / u) * u);
  const hi = Math.max(u, Math.ceil(Math.max(0, ...vals, ...(d.goal !== undefined ? [d.goal] : [])) / u) * u);
  const span = hi - lo;
  const pct = (v: number) => ((v - lo) / span) * 100;
  const valueText = (v: number) => withUnit(v, unit);
  const names = m > 1 && !stacked;
  const longest = Math.max(...(stacked ? d.labels.map((_, i) => valueText(d.series.reduce((a, x) => a + x.values[i], 0))) : d.series.flatMap((x) => x.values.map(valueText))).map((t) => t.length));
  const nameRoom = names ? Math.max(...d.series.map((x) => textW(x.name, 10.5, 0.8) / 12)) + 0.6 : 0;
  const room = `${Math.max(2.4, longest * 0.62 + 1.4 + nameRoom)}em`;
  const roomLeft = lo < 0 ? room : "0px";
  const extras = d.extras ?? [];
  const labelW = Math.min(16, Math.max(4, Math.max(...d.labels.map((l) => textW(l, 13) / 13)) + 0.6));
  const style = `--label-w:${labelW}em;${extras.length ? `--extras:auto;` : ""}`;
  const list = h(doc, "div", { class: "oc-rows", style, role: "list", "aria-label": ariaSummary(d) });
  if (extras.length) list.append(h(doc, "div", { class: "oc-row head", "aria-hidden": "true" }, h(doc, "span", {}, ""), h(doc, "span", {}, ""), h(doc, "span", { class: "oc-extras", style: `--n:${extras.length}` }, ...extras.map((x) => h(doc, "span", {}, x.name)))));
  const S = span / u;
  // Ticks no further apart than seven pixels: a short run stays short instead of stretching.
  const runMax = plain ? "" : `max-width:${Math.ceil(S * 7)}px`;
  if (d.goal !== undefined) {
    list.append(h(doc, "div", { class: "oc-row head", "aria-hidden": "true" }, h(doc, "span", {}, ""), h(doc, "span", {}, h(doc, "span", { class: "oc-goal-label", style: `display:block;margin-left:${roomLeft};margin-right:${room};${runMax}` }, h(doc, "span", { style: `left:${pct(d.goal)}%` }, `目标 ${compact(d.goal)}`))), extras.length ? h(doc, "span", {}, "") : null));
  }
  /** One run of ticks from `from` to `to` (in units, zero at `lo`), in a colour; ticks past the goal in the accent. */
  const run = (svg: SVGElement, from: number, to: number, color: string, accentFrom = Infinity, startK = 0) => {
    const dir = to >= from ? 1 : -1;
    const count = Math.abs(to - from);
    const fullN = Math.floor(count + 1e-9);
    const rest = count - fullN;
    const tick = (k: number, part: number) => {
      const x = from + dir * (k + 0.5);
      const heavy = (startK + k + 1) % 5 === 0;
      const c = (startK + k + 1) * u > accentFrom + 1e-9 ? ACCENT : color;
      svg.append(s(doc, "line", { x1: x, x2: x, y1: heavy ? 0 : 3.5 + (1 - part) * 9.5, y2: 14, stroke: c, "stroke-width": heavy ? 1.6 : 1.1, opacity: heavy || part < 1 ? 1 : 0.7 }));
    };
    for (let k = 0; k < fullN; k++) tick(k, 1);
    if (rest >= 0.12) tick(fullN, Math.max(0.25, rest));
  };
  const runSvg = () => s(doc, "svg", { class: "oc-ticks", viewBox: `0 0 ${S} 14`, preserveAspectRatio: "none", "aria-hidden": "true" });
  for (let i = 0; i < n; i++) {
    const rowLink = d.links?.[i];
    const seriesLinked = !rowLink && d.series.some((x) => x.links?.[i]);
    const label = d.labels[i];
    const said = stacked
      ? `${label}：合计 ${full(d.series.reduce((a, x) => a + x.values[i], 0))}${unit}（${d.series.map((x) => `${x.name} ${full(x.values[i])}`).join("，")}）`
      : `${label}：${d.series.map((x) => `${m > 1 ? `${x.name} ` : ""}${full(x.values[i])}${unit}`).join("，")}`;
    const row = linkOr(doc, rowLink, names ? "oc-row multi" : "oc-row", { role: "listitem", "aria-label": said, title: said });
    row.append(h(doc, "span", { class: `oc-row-label${hl === i ? " key" : ""}` }, label));
    const bars = h(doc, "span", { class: `oc-bars${names ? " multi" : ""}` });
    const delay = Math.min(i * 55, 360);
    // The goal is drawn through each run, at its place on the run's own scale.
    const track = (href?: string, aria?: string) => {
      const t = h(doc, href ? "a" : "span", { class: "oc-track", style: `--room:${room};--room-left:${roomLeft};${runMax}`, ...(href ? { href, "aria-label": aria } : {}) });
      if (d.goal !== undefined) t.append(h(doc, "span", { class: "oc-goal-v", style: `left:${pct(d.goal)}%` }));
      return t;
    };
    if (stacked) {
      const t = track();
      const svg = runSvg();
      let pos = 0;
      d.series.forEach((ser, si) => {
        const v = Math.max(0, ser.values[i]);
        if (!v) return;
        run(svg, (0 - lo) / u + pos / u, (0 - lo) / u + (pos + v) / u, seriesColor(ser, si), Infinity, Math.round(pos / u));
        pos += v;
      });
      t.append(anim(svg, "wipe", delay, 700));
      const total = d.series.reduce((a, x) => a + x.values[i], 0);
      t.append(anim(h(doc, "span", { class: "oc-bar-v key", style: `left:${pct(Math.max(0, sums[i]))}%` }, valueText(total)), "in", delay + 560, 260));
      bars.append(t);
    } else {
      d.series.forEach((ser, si) => {
        const v = ser.values[i];
        const href = seriesLinked ? ser.links?.[i] : undefined;
        const t = track(href, `${label} ${ser.name} ${full(v)}${unit}`);
        const color = m === 1 ? (hl === i ? ACCENT : "var(--chart-seq-3)") : seriesColor(ser, si);
        if (plain) {
          const a = pct(Math.min(0, v)), b = pct(Math.max(0, v));
          t.append(anim(h(doc, "span", { class: "oc-thin", style: `left:${a}%;width:${Math.max(b - a, v ? 0.6 : 0)}%;background:${color}` }), "wipe", delay, 600));
        } else {
          const svg = runSvg();
          run(svg, (0 - lo) / u, (v - lo) / u, color, m === 1 && d.goal !== undefined ? d.goal : Infinity);
          t.append(anim(svg, "wipe", delay + si * 40, 700));
        }
        const key = hl === i || (m === 1 && hl < 0 && n > 2 && v === Math.max(...ser.values) && v > 0);
        const valueEl = h(doc, "span", { class: `oc-bar-v${key ? " key" : ""}`, style: v < 0 ? `right:${100 - pct(v)}%` : `left:${pct(v)}%` }, valueText(v), names ? h(doc, "small", {}, ser.name) : null);
        t.append(anim(valueEl, "in", delay + si * 40 + 520, 260));
        bars.append(t);
      });
    }
    row.append(bars);
    if (extras.length) row.append(h(doc, "span", { class: "oc-extras", style: `--n:${extras.length}` }, ...extras.map((x) => {
      const t = x.values[i] ?? "";
      const href = x.links?.[i];
      return href && !rowLink ? h(doc, "a", { href }, t) : h(doc, "span", {}, t || "—");
    })));
    list.append(row);
  }
  const foot = plain ? null : h(doc, "p", { class: "oc-foot" }, [`一格 = ${fmtUnit(u, unit)}`, "每五格加长", stacked ? "颜色分种类" : "", hl >= 0 && m === 1 ? "红的是要看的那一行" : ""].filter(Boolean).join(" · "));
  return [stacked ? legend(doc, d, true) : null, list, foot].filter((x): x is HTMLElement => !!x);
}

// ------------------------------------------------------------------ shares

/**
 * Shares of a whole as a dial: a hundred ticks round a circle, one tick a percent, coloured by part
 * from twelve o'clock clockwise, each part named with its share at the rim, the total in the middle.
 */
function dial(doc: Document, d: DrawnSpec, W: number): HTMLElement[] {
  const ser = d.series[0];
  const values = ser.values.map((v) => Math.max(0, v));
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const unit = d.unit ?? "";
  const counts = dialTicks(values);
  const narrow = W < 420;
  const R = narrow ? 64 : 78, r = R - (narrow ? 15 : 18);
  const labelRoom = Math.min(150, Math.max(...d.labels.map((l, i) => textW(`${clip(l, 96, 10.5)} · ${Math.round((values[i] / total) * 100)}%`, 10.5, 0.8))) + 22);
  const VW = Math.min(W, Math.max(2 * (R + labelRoom), 2 * R + 40));
  const c0x = VW / 2, c0y = R + 28;
  const VH = 2 * R + 56;
  const share = (v: number) => `${Math.round((v / total) * 1000) / 10}%`;
  const svg = s(doc, "svg", { viewBox: `0 0 ${VW} ${VH}`, role: "img", "aria-label": `${d.title ?? "构成"}：${d.labels.map((l, i) => `${l} ${full(ser.values[i])}${unit}（${share(values[i])}）`).join("，")}`, style: `max-width:${VW}px;margin:0 auto` });
  const parts: SVGElement[] = [];
  const pos = (rad: number, a: number) => [c0x + rad * Math.cos(a), c0y + rad * Math.sin(a)] as const;
  const angle = (t: number) => -Math.PI / 2 + ((t + 0.5) / 100) * Math.PI * 2;
  let t = 0;
  const mids: { i: number; a: number }[] = [];
  counts.forEach((c, i) => {
    const g = s(doc, "g", { class: "oc-part" });
    parts.push(g);
    svg.append(g);
    const color = seriesColor({ slot: i }, i);
    for (let k = 0; k < c; k++, t++) {
      const a = angle(t);
      const tenth = (t + 1) % 10 === 0;
      const [x1, y1] = pos(r, a), [x2, y2] = pos(tenth ? R + 3 : R, a);
      g.append(anim(s(doc, "line", { x1, y1, x2, y2, stroke: color, "stroke-width": narrow ? 1.6 : 1.9, "stroke-linecap": "butt" }), "in", t * 7, 160));
    }
    if (c) mids.push({ i, a: angle(t - c / 2 - 0.5) });
  });
  // Every tenth tick has a dot just outside the rim, to read the dial like a clock.
  for (let k = 9; k < 100; k += 10) {
    const [x, y] = pos(R + 7, angle(k));
    svg.append(anim(s(doc, "circle", { cx: x, cy: y, r: 0.9, fill: "var(--chart-axis)" }), "in", k * 7, 160));
  }
  // Names at the rim, each side pushed apart.
  const placed = mids.map((p) => {
    const right = Math.cos(p.a) >= 0;
    const [ax, ay] = pos(R + 10, p.a);
    return { ...p, right, ax, ay, ty: ay };
  });
  for (const side of [true, false]) {
    const list = spread(placed.filter((p) => p.right === side), 8, VH - 6, 14);
    for (const p of list) {
      const tx = c0x + (side ? 1 : -1) * (R + 18);
      const [lx, ly] = pos(R + 4, p.a);
      const color = seriesColor({ slot: p.i }, p.i);
      svg.append(anim(s(doc, "path", { d: `M${lx},${ly} L${p.ax},${p.ay} L${tx + (side ? -4 : 4)},${p.ty}`, fill: "none", stroke: color, "stroke-width": 1, opacity: 0.7 }), "in", 700, 300));
      const text = s(doc, "text", { x: tx, y: p.ty + 3.5, "text-anchor": side ? "start" : "end", class: "oc-name" });
      const name = clip(d.labels[p.i], Math.max(40, labelRoom - 60), 10.5);
      const n1 = s(doc, "tspan", {}, `${name} · `);
      const n2 = s(doc, "tspan", { fill: "var(--ink)", "font-weight": 650 }, values[p.i] / total < 0.01 ? "<1%" : `${Math.round((values[p.i] / total) * 100)}%`);
      text.append(n1, n2);
      svg.append(anim(text, "in", 760, 300));
    }
  }
  // The total, unless the parts are already shares of 100.
  if (unit !== "%") svg.append(s(doc, "text", { x: c0x, y: c0y + 6, "text-anchor": "middle", class: "oc-total oc-count" }, compact(total)));
  svg.append(s(doc, "text", { x: c0x, y: c0y + (unit !== "%" ? 22 : 4), "text-anchor": "middle", class: "oc-axis" }, unit !== "%" ? (unit ? `合计 · ${unit}` : "合计") : "一格 1%"));
  const plot = h(doc, "div", { class: "oc-plot", tabindex: 0, "aria-label": `${d.title ?? "构成"}：方向键逐个看数值` });
  plot.append(svg);
  const tip = tooltip(doc, plot);
  const focus = (i: number) => {
    svg.classList.toggle("oc-hovering", i >= 0);
    parts.forEach((p, j) => p.classList.toggle("on", j === i));
  };
  hover(
    plot,
    svg,
    d.labels.length,
    (x, yy) => {
      const k = VW / (svg.getBoundingClientRect().width || VW);
      const px = x * k - c0x, py = yy * k - c0y;
      const dist = Math.hypot(px, py);
      if (dist < r - 6 || dist > R + 10) return -1;
      let a = Math.atan2(py, px) + Math.PI / 2;
      if (a < 0) a += Math.PI * 2;
      const tick = Math.floor((a / (Math.PI * 2)) * 100);
      let acc = 0;
      for (let i = 0; i < counts.length; i++) {
        acc += counts[i];
        if (tick < acc) return i;
      }
      return counts.length - 1;
    },
    (i) => {
      focus(i);
      const k = VW / (svg.getBoundingClientRect().width || VW);
      tip.show((c0x + R * 0.6) / k, c0y / k, d.labels[i], [{ key: seriesColor({ slot: i }, i), name: share(values[i]), value: `${full(ser.values[i])}${unit}` }]);
    },
    () => {
      focus(-1);
      tip.hide();
    },
  );
  return [plot, h(doc, "p", { class: "oc-foot" }, "一格 = 1% · 从十二点起顺时针 · 每十格一个点")];
}

// ------------------------------------------------------------------ figures

/** Which way a metric moved: as given, else read off the start of its change (src/kernel/asks/ui-blocks.ts, metricTrend). */
export function trendOf(m: Pick<MetricItem, "trend" | "change">): "up" | "down" | "flat" | null {
  if (m.trend) return m.trend;
  const c = m.change?.trim();
  if (!c) return null;
  if (/^[+＋↑▲]/.test(c)) return /^[+＋]\s*0+(\.0+)?(?![\d.])/.test(c) ? "flat" : "up";
  if (/^[-−–↓▼]/.test(c)) return /^[-−–]\s*0+(\.0+)?(?![\d.])/.test(c) ? "flat" : "down";
  return /^(持平|不变|0+(\.0+)?%?$)/.test(c) ? "flat" : null;
}

/** A recent course drawn like an area: a hairline per value up to a thin line, a dot on the last value. */
export function sparkline(doc: Document, values: number[], label?: string) {
  ensureChartStyle(doc);
  const W = 150, H = 30, P = 3;
  // A small wobble stays small: the line spans at least a fifth of the level it moves around.
  const mid = (Math.min(...values) + Math.max(...values)) / 2;
  const span = Math.max(Math.max(...values) - Math.min(...values), Math.abs(mid) * 0.2) || 1;
  const lo = Math.min(mid - span / 2, Math.min(...values) >= 0 ? Math.max(0, mid - span) : mid - span / 2), hi = mid + span / 2;
  const x = (i: number) => P + ((W - 2 * P) * i) / Math.max(1, values.length - 1);
  const y = (v: number) => P + (H - 2 * P) * (1 - (v - lo) / (hi - lo));
  const pts = values.map((v, i) => [x(i), y(v)] as [number, number]);
  const svg = s(doc, "svg", { viewBox: `0 0 ${W} ${H}`, class: "oc-spark", ...(label ? { role: "img", "aria-label": label } : { "aria-hidden": "true" }) });
  if (values.length <= 60) pts.forEach(([px, py], i) => svg.append(anim(s(doc, "line", { x1: px, x2: px, y1: H, y2: py, class: "oc-spark-hair" }), "grow", (i / values.length) * 600, 260)));
  svg.append(anim(s(doc, "path", { d: curve(pts), class: "oc-spark-line", pathLength: 1, "stroke-dasharray": "1 2" }), "draw", 0, 800));
  const [ex, ey] = pts[pts.length - 1];
  svg.append(anim(s(doc, "circle", { cx: ex, cy: ey, r: 2.5, class: "oc-spark-dot" }), "pop", 760, 220));
  return svg;
}

/** One figure: its small spaced label, the number, the change (arrow, and green or red by whether that way is good) with its basis, and its recent course. */
function metricEl(doc: Document, m: MetricItem, select?: () => void) {
  const t = trendOf(m);
  const tone = !t ? "" : t === "flat" || m.good === "none" ? "neutral" : t === (m.good ?? "up") ? "good" : "bad";
  const change = m.change?.trim();
  const arrow = change && t && !/^[↑↓→▲▼]/.test(change) ? `${{ up: "↑", down: "↓", flat: "→" }[t]} ` : "";
  const el = select ? h(doc, "button", { type: "button", class: "oc-metric", title: m.hint, "aria-expanded": "false" }) : linkOr(doc, m.link, "oc-metric", { title: m.hint });
  if (select) el.addEventListener("click", select);
  const value = String(m.value);
  el.append(
    h(doc, "span", { class: "oc-mlabel", title: m.hint ? undefined : m.label }, m.label, m.tag ? h(doc, "span", { class: "oc-mtag" }, m.tag) : null),
    m.pending
      ? h(doc, "span", { class: "oc-mpending" }, m.pending)
      : h(doc, "span", { class: "oc-mvalue", "aria-label": `${value}${m.unit?.trim() ?? ""}` }, h(doc, "b", { class: "oc-count", "aria-hidden": "true" }, value), m.unit?.trim() ? h(doc, "span", { "aria-hidden": "true" }, m.unit.trim()) : null),
  );
  if (change || m.note) el.append(h(doc, "span", { class: "oc-mfoot" }, change ? h(doc, "span", { class: "oc-delta", "data-tone": tone || "neutral" }, `${arrow}${change}`) : null, m.note ? h(doc, "span", {}, m.note) : null));
  if (m.spark && m.spark.length > 1) el.append(sparkline(doc, m.spark, `${m.label}最近的走势：${m.spark.map(full).join("、")}`));
  return el;
}

/** A row of figures divided by hairlines: as even as the count allows (up to four in a row), two to a row when narrow. Numbers count up when first seen. */
export function metricsElement(doc: Document, g: MetricGroup, opts: MetricsOptions = {}) {
  ensureChartStyle(doc);
  const n = g.items.length;
  const cols = n <= 4 ? n : n <= 6 ? 3 : 4;
  const select = opts.select;
  const row = h(doc, "div", { class: "oc-metrics", style: `--cols:${cols};--cols-narrow:${Math.min(2, n)}` }, ...g.items.map((m, i) => metricEl(doc, m, select ? () => select(i) : undefined)));
  const el = h(doc, "div", { class: g.even ? "oc-mgroup oc-even" : "oc-mgroup" },
    g.title ? h(doc, "span", { class: "oc-mtitle" }, g.title) : null,
    row,
    g.note ? h(doc, "p", { class: "oc-note" }, g.note) : null);
  // The observer starts once the element is in a page; a figure never seen stays as written.
  queueMicrotask(() => playWhenSeen(row, () => row.querySelectorAll(".oc-count").forEach((c) => countUp(c))));
  return el;
}
