import { type DrawnSpec, full, compact, axisFormat, niceScale, rungUnit, textW, clip, shortLabel, weekdays, curve, fmtUnit, seriesColor, colorOf, ACCENT } from "./values.ts";
import { h, s, anim } from "./dom.ts";
import { type TipRow, tooltip, hover, follow, legend, spread } from "./interaction.ts";

// ------------------------------------------------------------------ columns, lines, areas

/** Columns (ladders of rungs), lines and areas over one value axis. */
export function cartesian(doc: Document, d: DrawnSpec, W: number): HTMLElement[] {
  const n = d.labels.length;
  const m = d.series.length;
  const unit = d.unit ?? "";
  const stacked = m > 1 && !!d.stack && d.kind !== "line";
  const lineLike = d.kind === "line" || d.kind === "area";
  const single = m === 1;
  const hl = d.highlight ? d.labels.indexOf(d.highlight) : -1;
  // Stacks: each label's running totals, positives up and negatives down.
  const base = d.series.map(() => new Array<number>(n).fill(0));
  const top = d.series.map((x) => [...x.values]);
  if (stacked) {
    const pos = new Array<number>(n).fill(0), neg = new Array<number>(n).fill(0);
    d.series.forEach((x, si) => x.values.forEach((v, i) => {
      const acc = v >= 0 ? pos : neg;
      base[si][i] = acc[i];
      acc[i] += v;
      top[si][i] = acc[i];
    }));
  }
  const totals = d.labels.map((_, i) => d.series.reduce((a, x) => a + x.values[i], 0));
  // A label without a figure: for one series, and for all of them (a stack is only missing where every part is).
  const lacks = (si: number, i: number) => !!d.series[si].gaps?.[i];
  const none = d.labels.map((_, i) => d.series.every((_, si) => lacks(si, i)));
  const missing = (si: number, i: number) => (stacked ? none[i] : lacks(si, i));
  const lastOf = (si: number) => Math.max(0, d.labels.findLastIndex((_, i) => !missing(si, i)));
  const peakOf = (si: number) => d.series[si].values.reduce((best, v, i, all) => (!missing(si, i) && (best < 0 || v > all[best]) ? i : best), -1);
  const whole = d.series.every((x) => x.values.every(Number.isInteger)) && (d.goal === undefined || Number.isInteger(d.goal));
  const data = [...top.flatMap((t, si) => t.filter((_, i) => !missing(si, i))), ...(d.series.every((_, si) => d.labels.every((_, i) => missing(si, i))) ? [0] : []), ...(stacked ? base.flat() : []), ...(d.goal !== undefined ? [d.goal] : [])];
  const groups = stacked || d.kind !== "bar" ? 1 : m;
  // Columns are ladders while they can be counted; past sixty a column is a thin solid bar.
  const ladder = d.kind === "bar" && n * groups <= 60;
  const u = ladder ? rungUnit(Math.max(...data.map(Math.abs)), whole) : 1;
  // A line that stays well above zero may start nearer its values; columns and areas stand on zero.
  const floatLine = d.kind === "line" && Math.min(...data) > 0 && Math.min(...data) > Math.max(...data) * 0.45;
  const all = floatLine ? [Math.min(...data) - (Math.max(...data) - Math.min(...data)) * 0.15, ...data] : [...data, 0];
  const sc = ladder
    ? { min: Math.min(0, Math.floor(Math.min(...all) / u) * u), max: Math.max(u, Math.ceil(Math.max(...all) / u) * u), ticks: [] as number[] }
    : niceScale(Math.min(...all), Math.max(...all), 3, whole);
  const { min, max, ticks } = sc;

  const valued = ladder && n * groups <= 16;
  let H = W < 480 ? 188 : 216, T = 26;
  const B = 24;
  const tickLabels = ticks.map(axisFormat(ticks));
  const L = ticks.length ? Math.ceil(Math.max(...tickLabels.map((t) => textW(t, 10, 1)))) + 12 : 4;

  // Lines are named where they end; when the names would take too much of a narrow chart, a legend does it.
  const ends = lineLike && !stacked ? d.series.map((ser, si) => ({ si, v: top[si][lastOf(si)], text: compact(ser.values[lastOf(si)]), name: single ? "" : ser.name })) : [];
  const endW = (e: { text: string; name: string }) => textW(e.text, 12) + (e.name ? textW(e.name, 10.5, 0.8) + 6 : 0);
  let named = ends.length > 0 && !single;
  let R = ends.length ? Math.ceil(Math.max(...ends.map(endW))) + 16 : 8;
  if (named && R > W * 0.3) {
    named = false;
    R = Math.ceil(Math.max(...ends.map((e) => textW(e.text, 12)))) + 16;
  }
  if (!named) ends.forEach((e) => (e.name = ""));
  // A stack names its parts beside the last column when every part is there and there is room.
  const lastParts = stacked && ladder ? d.series.map((ser, si) => ({ si, v: ser.values[n - 1], name: ser.name })) : [];
  const partW = lastParts.length ? Math.ceil(Math.max(...lastParts.map((p) => textW(p.name, 10.5, 0.8)))) + 14 : 0;
  const stackNamed = lastParts.length > 0 && lastParts.every((p) => p.v > 0) && partW < W * 0.24;
  if (stackNamed) R = Math.max(R, partW);
  // The last column's value stands above it, unless a taller column beside it would be written over: then to its right.
  const peakAt = totals.indexOf(Math.max(...totals)), lastText = compact(totals[n - 1]);
  const reach = Math.ceil(textW(lastText, 12) / 2 / ((W - L - R) / n));
  const lastBeside = d.kind === "bar" && groups === 1 && !valued && hl < 0 && peakAt !== n - 1 && !none[n - 1] && totals[n - 1] >= 0
    && totals.slice(Math.max(0, n - 1 - reach), n - 1).some((t) => t > totals[n - 1]);
  if (lastBeside) R = Math.max(R, Math.ceil(textW(lastText, 12)) + 14);
  const needLegend = m > 1 && !named && !stackNamed;

  const y = (v: number) => T + (H - T - B) * (1 - (v - min) / (max - min));
  const band = (W - L - R) / n;
  const cx = (i: number) => L + band * (i + 0.5);
  // Words over the plot at the marks, each in the first row where nothing is in its way; more rows push the plot down.
  const words = (d.marks ?? []).flatMap((mark) => {
    const i = d.labels.indexOf(mark.label);
    if (i < (mark.on ? 0 : 1)) return [];
    const x = Math.round(mark.on ? cx(i) : L + band * i) + 0.5, w = textW(mark.text, 10, 1) + 6, left = x + w > W && x - w > 0;
    return [{ x, text: clip(mark.text, W - 24, 10), left, from: left ? x - w : x, to: left ? x : x + w, row: 0 }];
  }).sort((a, b) => b.x - a.x);
  words.forEach((q, k) => { while (words.slice(0, k).some((p) => (p.row === q.row && p.from < q.to + 6 && q.from < p.to + 6) || (p.row >= q.row && p.x > q.from - 2 && p.x < q.to + 2 && p.x !== q.x))) q.row++; });
  const wordRows = Math.max(0, ...words.map((q) => q.row));
  T += wordRows * 14; H += wordRows * 14;
  const svg = s(doc, "svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": ariaSummary(d) });

  ticks.forEach((t, k) => {
    if (t === 0 && !floatLine) return;
    svg.append(s(doc, "text", { x: L - 10, y: y(t) + 3.5, "text-anchor": "end", class: "oc-axis" }, tickLabels[k]));
    svg.append(s(doc, "line", { x1: L - 6, x2: L - 2, y1: Math.round(y(t)) + 0.5, y2: Math.round(y(t)) + 0.5, class: "oc-tick" }));
  });

  // The floor: a baseline with one tick per label (a barcode of the days, Mondays longer), labels as many as fit.
  const y0 = Math.round(y(floatLine ? min : Math.max(0, min))) + 0.5;
  const days = weekdays(d.labels);
  const labelW = Math.max(...d.labels.map((l) => textW(shortLabel(l), 10, 1))) + 12;
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((W - L - R) / Math.max(30, Math.min(120, labelW))))));
  const shown = new Set<number>();
  for (let i = 0; i < n; i += every) shown.add(i);
  const lastShown = Math.max(...shown);
  if (lastShown !== n - 1) {
    if (n - 1 - lastShown < every * 0.75 && lastShown !== 0) shown.delete(lastShown);
    shown.add(n - 1);
  }
  const floor = s(doc, "g");
  svg.append(floor);
  d.labels.forEach((l, i) => {
    if (n > 1 && (lineLike || n > 6)) {
      const major = days ? days[i] === 1 : false;
      floor.append(s(doc, "line", { x1: Math.round(cx(i)) + 0.5, x2: Math.round(cx(i)) + 0.5, y1: y0 + 2, y2: y0 + (major ? 7 : 5), class: `oc-tick${major ? " major" : ""}` }));
    }
    if (!shown.has(i)) return;
    const t = clip(shortLabel(l), Math.max(36, band * every - 6), 10);
    const half = textW(t, 10, 1) / 2;
    floor.append(s(doc, "text", { x: Math.max(half, Math.min(W - half, cx(i))), y: H - 4, "text-anchor": "middle", class: "oc-axis" }, t));
  });

  const marks = s(doc, "g");
  svg.append(marks);
  const keyPoints: { x: number; y: number; text: string; color: string; accent?: boolean; delay: number }[] = [];
  const DRAW = 900;
  const at = (x: number) => ((x - L) / Math.max(1, W - L - R)) * DRAW;
  /** Hover: the groups that stay, the rest fade. */
  const groupsBy: SVGElement[] = [];

  if (lineLike) {
    const dotsOn = d.kind === "line" && pointsOn(d, band);
    d.series.forEach((ser, si) => {
      const color = colorOf(d, si);
      const g = s(doc, "g", { class: "oc-series" });
      groupsBy.push(g);
      marks.append(g);
      const pts = top[si].map((v, i) => [cx(i), y(v)] as [number, number]);
      const peak = hl >= 0 && !missing(si, hl) ? hl : Math.max(0, peakOf(si)), end = lastOf(si);
      // The stretches between gaps, each drawn on its own; a figure alone between two gaps is a dot.
      // Never joined over a mark either: the two sides do not count the same thing.
      const runs: [number, number][][] = [], parted = new Set(d.marks?.filter((m) => !m.joined).map((m) => d.labels.indexOf(m.label)));
      pts.forEach((p, i) => { if (missing(si, i)) return; if (i && !missing(si, i - 1) && !parted.has(i)) runs[runs.length - 1].push(p); else runs.push([p]); });
      if (!runs.length) return;
      if (d.kind === "area" && (single || stacked)) {
        // One hairline per label from the floor (or the part below) up to the line: the area is made of countable days.
        pts.forEach(([px, py], i) => {
          if (missing(si, i)) return;
          const from = stacked ? y(base[si][i]) : y(0);
          if (Math.abs(from - py) < 0.5) return;
          const key = !stacked && i === peak;
          const ln = s(doc, "line", { x1: px, x2: px, y1: from, y2: py, stroke: key ? ACCENT : color, "stroke-width": key ? 1.5 : 1, opacity: key ? 1 : stacked ? 0.75 : 0.5 });
          g.append(anim(ln, "grow", (i / n) * 700, 320));
        });
      } else if (d.kind === "area") {
        // Several areas on their own: the lines, each over the faintest wash of its colour.
        g.append(anim(s(doc, "path", { d: runs.map((r) => `${curve(r)} L${r[r.length - 1][0]},${y(0)} L${r[0][0]},${y(0)} Z`).join(" "), fill: color, "fill-opacity": 0.07, stroke: "none" }), "in", 300, 600));
      }
      if (!stacked || si === m - 1) {
        // A stack's outline is the total's.
        const path = s(doc, "path", { d: runs.map(curve).join(" "), fill: "none", stroke: stacked ? "var(--ink-2)" : single && d.kind === "area" ? "var(--chart-seq-4)" : color, "stroke-width": single ? 1.5 : 1.75, "stroke-linejoin": "round", "stroke-linecap": "round", pathLength: 1, "stroke-dasharray": "1 2" });
        g.append(anim(path, "draw", 0, DRAW));
        if (!dotsOn) for (const r of runs) if (r.length === 1) g.append(anim(s(doc, "circle", { cx: r[0][0], cy: r[0][1], r: 2, fill: color, class: "oc-dot" }), "pop", at(r[0][0]), 200));
      }
      if (dotsOn) pts.forEach(([px, py], i) => {
        if (i === end || i === peak || missing(si, i)) return;
        const hollow = days && (days[i] === 0 || days[i] === 6);
        const dot = s(doc, "circle", { cx: px, cy: py, r: n <= 14 ? 2.6 : 2.1, fill: hollow ? undefined : color, stroke: hollow ? color : undefined, class: hollow ? "oc-hollow" : "" });
        g.append(anim(dot, "pop", at(px), 200));
      });
      if (!stacked) {
        if (peak !== end && (single || hl >= 0)) keyPoints.push({ x: pts[peak][0], y: pts[peak][1], text: compact(ser.values[peak]), color: single ? ACCENT : color, accent: single, delay: at(pts[peak][0]) });
        else if (!single && peak !== end) g.append(anim(s(doc, "circle", { cx: pts[peak][0], cy: pts[peak][1], r: 2.5, fill: color, class: "oc-dot" }), "pop", at(pts[peak][0]), 200));
        g.append(anim(s(doc, "circle", { cx: pts[end][0], cy: pts[end][1], r: 3.75, fill: single ? "var(--chart-seq-4)" : color, class: "oc-dot" }), "pop", DRAW - 60, 240));
      }
    });
    if (stacked) {
      const k = hl >= 0 ? hl : totals.indexOf(Math.max(...totals));
      keyPoints.push({ x: cx(k), y: y(Math.max(...top.map((t) => t[k]))), text: compact(totals[k]), color: "var(--ink)", delay: at(cx(k)) });
    }
    for (const p of spread(ends.map((e) => ({ ...e, ty: y(e.v) })), T - 8, H - B - 2, 15)) {
      const x = cx(n - 1) + 9;
      marks.append(anim(s(doc, "text", { x, y: p.ty + 4, class: "oc-val key" }, p.text), "in", DRAW, 260));
      if (p.name) marks.append(anim(s(doc, "text", { x: x + textW(p.text, 12) + 5, y: p.ty + 4, class: "oc-name" }, p.name), "in", DRAW + 60, 260));
    }
  } else {
    // Columns.
    const gap = groups > 1 ? Math.max(2, Math.min(4, band * 0.06)) : 0;
    const w = Math.max(2, Math.min(single || stacked ? 30 : 16, (band * (single || stacked ? 0.6 : 0.74) - gap * (groups - 1)) / groups));
    const pitch = Math.abs(y(u) - y(0));
    const rungH = pitch >= 10 ? 2.5 : pitch >= 7 ? 2 : pitch >= 4.5 ? 1.5 : 1;
    const peakIdx = totals.indexOf(Math.max(...totals));
    const keyIdx = new Set<number>(hl >= 0 ? [hl] : valued ? [] : [peakIdx, n - 1]);
    // The accent goes on the highlighted column, else on a single series' highest (when there are several to compare).
    const accentCol = single ? (hl >= 0 ? hl : n >= 3 && totals.filter((t) => t === totals[peakIdx]).length === 1 ? peakIdx : -1) : -1;
    const rungsMost = Math.max(1, Math.round((max - Math.min(0, min)) / u));
    const colStagger = Math.min(45, 320 / n);
    const perRung = 560 / rungsMost;
    for (let i = 0; i < n; i++) {
      const col = s(doc, "g", { class: "oc-col" });
      groupsBy.push(col);
      marks.append(col);
      d.series.forEach((ser, si) => {
        const color = single ? (i === accentCol ? ACCENT : "var(--chart-seq-3)") : seriesColor(ser, si);
        const x = groups === 1 ? cx(i) - w / 2 : cx(i) - (groups * w + gap * (groups - 1)) / 2 + si * (w + gap);
        const v = ser.values[i];
        if (!v) return;
        if (!ladder) {
          const a = y(stacked ? base[si][i] : 0), b = y(top[si][i]);
          col.append(anim(s(doc, "rect", { x, y: Math.min(a, b), width: w, height: Math.max(0.5, Math.abs(a - b) - (stacked ? 1 : 0)), fill: color }), "grow", i * colStagger, 420));
          return;
        }
        // Rungs from the part below (zero, or the stack under it) to the value, counted from the floor so every fifth of the column is heavier.
        const sign = v >= 0 ? 1 : -1;
        const from = stacked ? Math.round(Math.abs(base[si][i]) / u) : 0;
        const exact = Math.abs(stacked ? top[si][i] : v) / u;
        const to = stacked ? Math.round(exact) : Math.floor(exact + 1e-9);
        const rest = stacked ? 0 : exact - to;
        const rung = (k: number, width: number) => {
          const ry = y(sign * (k + 0.5) * u);
          const heavy = (k + 1) % 5 === 0;
          const over = single && d.goal !== undefined && (k + 1) * u > d.goal + 1e-9;
          const line = s(doc, "line", { x1: x + (w - width) / 2, x2: x + (w + width) / 2, y1: ry, y2: ry, stroke: over ? ACCENT : color, "stroke-width": heavy ? rungH + 0.75 : rungH, opacity: heavy || width < w ? 1 : single ? 0.58 : 0.82, class: "oc-rung" });
          col.append(anim(line, "up", i * colStagger + k * perRung, 200));
        };
        for (let k = from; k < to; k++) rung(k, w);
        if (rest >= 0.12) rung(to, Math.max(2, w * rest));
      });
      if (!stacked && groups > 1 && (valued || keyIdx.has(i))) {
        d.series.forEach((ser, si) => {
          if (lacks(si, i)) return;
          const v = ser.values[i];
          const x = cx(i) - (groups * w + gap * (groups - 1)) / 2 + si * (w + gap) + w / 2;
          col.append(anim(s(doc, "text", { x, y: v >= 0 ? y(v) - 6 : y(v) + 13, "text-anchor": "middle", class: `oc-val${keyIdx.has(i) ? " key" : ""}` }, compact(v)), "in", i * colStagger + 600, 260));
        });
      } else if (!none[i] && (valued || keyIdx.has(i)) && !(lastBeside && i === n - 1)) {
        const v = totals[i];
        const hi = stacked ? Math.min(...top.map((t) => y(t[i])), y(0)) : y(v);
        const cls = `oc-val${keyIdx.has(i) || valued ? " key" : ""}${i === accentCol ? " accent" : ""}`;
        col.append(anim(s(doc, "text", { x: cx(i), y: v >= 0 ? hi - 7 : y(v) + 14, "text-anchor": "middle", class: cls }, compact(v)), "in", i * colStagger + Math.min(560, Math.abs(v / u) * perRung) + 120, 260));
      }
    }
    if (stackNamed || lastBeside) {
      // Beside the last column: its value when it has no room above, and each part's name at the middle of its rungs.
      const beside = lastBeside ? [{ si: -1, v: totals[n - 1], name: lastText, ty: y(totals[n - 1]) - 4 }] : [];
      const parts = spread([...beside, ...(stackNamed ? lastParts.map((p) => ({ ...p, ty: y((base[p.si][n - 1] + top[p.si][n - 1]) / 2) })) : [])], T, H - B - 4, 14);
      const x0 = cx(n - 1) + w / 2 + 8;
      for (const p of parts) if (p.si < 0) marks.append(anim(s(doc, "text", { x: x0, y: p.ty + 4, class: "oc-val key" }, p.name), "in", 900, 260));
      else marks.append(anim(s(doc, "text", { x: x0, y: p.ty + 3.5, class: "oc-name", fill: seriesColor(d.series[p.si], p.si) }, p.name), "in", 900, 260));
    }
  }
  // The written key points: a dot and its value above (below when it would leave the chart).
  for (const k of keyPoints) {
    marks.append(anim(s(doc, "circle", { cx: k.x, cy: k.y, r: 4, fill: k.color, class: "oc-dot" }), "pop", k.delay, 260));
    marks.append(anim(s(doc, "text", { x: k.x, y: k.y - 10 < T - 14 ? k.y + 18 : k.y - 10, "text-anchor": "middle", class: `oc-val key${k.accent ? " accent" : ""}` }, k.text), "in", k.delay + 80, 260));
  }
  svg.append(s(doc, "line", { x1: L, x2: W - R + (ends.length ? 4 : 0), y1: y0, y2: y0, class: "oc-base" }));
  if (d.goal !== undefined) {
    const gy = y(d.goal);
    svg.append(s(doc, "line", { x1: L, x2: W - R, y1: gy, y2: gy, class: "oc-goal" }));
    svg.append(s(doc, "text", { x: W - R, y: gy - 5, "text-anchor": "end", class: "oc-axis" }, `目标 ${compact(d.goal)}`));
  }
  for (const q of words) {
    const top = (wordRows - q.row) * 14;
    svg.append(s(doc, "line", { x1: q.x, x2: q.x, y1: top + 2, y2: y0, class: "oc-goal" }));
    svg.append(s(doc, "text", { x: q.left ? q.x - 6 : q.x + 6, y: top + 10, "text-anchor": q.left ? "end" : "start", class: "oc-axis" }, q.text));
  }
  const cross = s(doc, "line", { x1: 0, x2: 0, y1: T - 10, y2: y0, class: "oc-cross", visibility: "hidden" });
  const focusDot = s(doc, "circle", { r: 4.5, fill: "none", stroke: "var(--ink)", "stroke-width": 1.25, visibility: "hidden" });
  svg.append(cross, focusDot);
  const hit = s(doc, "rect", { x: L, y: 0, width: W - L - R, height: H, fill: "transparent" });
  svg.append(hit);

  const clickable = !!(d.links?.some(Boolean) || d.series.some((x) => x.links?.some(Boolean)));
  const plot = h(doc, "div", { class: `oc-plot${clickable ? " clickable" : ""}`, tabindex: 0, "aria-label": `${d.title ?? "图表"}：方向键逐个看数值${clickable ? "，回车打开明细" : ""}` });
  plot.append(svg);
  const tip = tooltip(doc, plot);
  const slotAt = (x: number) => (x < L || x > W - R ? -1 : Math.min(n - 1, Math.max(0, Math.floor((x - L) / band))));
  const scale = () => W / (svg.getBoundingClientRect().width || W);
  const nearestSeries = (i: number, py: number) => (py < 0 || m < 2 ? -1 : top.map((t, k) => [lacks(k, i) ? Infinity : Math.abs(y(t[i]) - py * scale()), k]).sort((a, b) => a[0] - b[0])[0][1]);
  hover(
    plot,
    hit,
    n,
    (x) => slotAt(x * scale()),
    (i, py) => {
      svg.classList.add("oc-hovering");
      if (lineLike) {
        // The readout line follows; the line nearest the pointer stays, the others fade.
        cross.setAttribute("x1", String(cx(i)));
        cross.setAttribute("x2", String(cx(i)));
        cross.setAttribute("visibility", "visible");
        const near = stacked ? -1 : nearestSeries(i, py);
        groupsBy.forEach((g, k) => g.classList.toggle("on", near < 0 || k === near));
        const fs = near >= 0 ? near : single ? 0 : -1;
        if (fs >= 0 && !lacks(fs, i)) {
          focusDot.setAttribute("cx", String(cx(i)));
          focusDot.setAttribute("cy", String(y(top[fs][i])));
          focusDot.setAttribute("visibility", "visible");
        } else focusDot.setAttribute("visibility", "hidden");
      } else groupsBy.forEach((g, k) => g.classList.toggle("on", k === i));
      const out: TipRow[] = d.series.map((ser, si) => ({ key: colorOf(d, si), name: ser.name, value: lacks(si, i) ? "没有数" : `${full(ser.values[i])}${unit}` }));
      if (stacked && !none[i]) out.push({ key: "transparent", name: "合计", value: `${full(totals[i])}${unit}` });
      tip.show(cx(i) / scale(), Math.min(H - B, ...top.flatMap((t, si) => (lacks(si, i) ? [] : [y(t[i])]))) / scale(), d.labels[i], out);
    },
    () => {
      svg.classList.remove("oc-hovering");
      groupsBy.forEach((g) => g.classList.remove("on"));
      cross.setAttribute("visibility", "hidden");
      focusDot.setAttribute("visibility", "hidden");
      tip.hide();
    },
    clickable
      ? (i, px, py) => {
          // The series under the pointer (a stack's part, the nearest line), else the label's own records.
          let si = -1;
          if (py >= 0 && m > 1) {
            const v = min + (max - min) * (1 - (py * scale() - T) / (H - T - B));
            if (stacked) si = d.series.findIndex((_, k) => Math.min(base[k][i], top[k][i]) <= v && v <= Math.max(base[k][i], top[k][i]));
            else if (lineLike) si = nearestSeries(i, py);
            else si = Math.min(m - 1, Math.max(0, Math.floor(((px * scale() - (cx(i) - band * 0.37)) / (band * 0.74)) * m)));
          }
          follow(doc, (si >= 0 ? d.series[si].links?.[i] : undefined) ?? d.links?.[i] ?? d.series.map((x) => x.links?.[i]).find(Boolean));
        }
      : undefined,
  );
  // The reading rule under the chart: what one rung or one dot is.
  const rule = ladder
    ? [`一格 = ${fmtUnit(u, unit)}`, "每五格加粗", d.goal !== undefined && single ? "过目标的格标红" : ""]
    : d.kind === "line" && pointsOn(d, band)
      ? [days ? "一点一天 · 空心是周末" : "一点一个值", "标出最高和最后"]
      : d.kind === "area" && (single || stacked)
        ? [days ? "一根竖线一天" : "一根竖线一个值", single ? "最高的那根加深" : "按种类分段"]
        : [];
  const absent = d.labels.filter((_, i) => none[i]);
  if (absent.length) rule.push(`${absent.slice(0, 3).map(shortLabel).join("、")}${absent.length > 3 ? ` 等 ${absent.length} ${days ? "天" : "处"}` : ""} 没有数`);
  const foot = rule.filter(Boolean).length ? h(doc, "p", { class: "oc-foot" }, rule.filter(Boolean).join(" · ")) : null;
  return [needLegend ? legend(doc, d, stacked) : null, plot, foot].filter((x): x is HTMLElement => !!x);
}
const pointsOn = (d: DrawnSpec, band: number) => d.series.length === 1 && d.labels.length <= 45 && band >= 6;

/** What a screen reader hears for the picture: the title, the range of labels and each series' total or last value. */
export function ariaSummary(d: DrawnSpec) {
  const n = d.labels.length;
  const range = n > 1 ? `${d.labels[0]} 到 ${d.labels[n - 1]}` : d.labels[0] ?? "";
  const per = d.series.map((x) => `${x.name} ${d.kind === "line" ? `最后 ${full(x.values[Math.max(0, x.values.findLastIndex((_, i) => !x.gaps?.[i]))])}` : `合计 ${full(x.values.reduce((a, b) => a + b, 0))}`}`).join("，");
  return `${d.title ?? "图表"}${d.unit ? `（${d.unit}）` : ""}：${range}；${per}`;
}
