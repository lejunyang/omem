import { axisNum, curve, dayNumber, isDate, num, r2, runsWidth, scale, seriesColor, seriesInk, shortDay, textWidth, weekday, wrap, type Box, type Drawing, type Pen, type Run } from "./pen.ts";
import type { Theme } from "./theme.ts";

export type Mark = { at: string; text: string; series?: string };
export type Phase = { from: string; to: string; text: string; strong?: boolean };
export type RefLine = { value: number; text: string };
export type Series = { name: string; values: (number | null)[]; muted?: boolean };
export type TrendSpec = {
  labels: string[]; series: Series[]; unit?: string; height?: number; area?: boolean; start?: number;
  marks?: Mark[]; phases?: Phase[]; lines?: RefLine[]; missing?: Phase[];
  /** The last label is not over yet: why (“截至 12:00”). */
  partial?: string;
};

type Placed = { x: number; runs: Run[]; w: number; flip: boolean; span: [number, number]; lane: number; n?: number };
/**
 * Event names over the plot, each flying from its own hairline like a flag. A name moves up a row when
 * a hairline or another name would run through it; near the right edge it flies to the left.
 */
function lanes(events: { x: number; runs: Run[]; n?: number }[], left: number, right: number) {
  const done: Placed[] = [];
  for (const e of [...events].sort((a, b) => b.x - a.x)) {
    const w = e.n ? 17 : runsWidth(e.runs) + 12, flip = !e.n && e.x + w > right && e.x - w >= left;
    const span: [number, number] = e.n ? [e.x - 8.5, e.x + 8.5] : flip ? [e.x - w, e.x] : [e.x, e.x + w];
    let lane = 0;
    const clash = () => done.some((d) => (d.lane >= lane && d.x !== e.x && d.x > span[0] - 3 && d.x < span[1] + 3) || (lane >= d.lane && e.x > d.span[0] - 3 && e.x < d.span[1] + 3) || (d.lane === lane && span[0] < d.span[1] + 8 && d.span[0] < span[1] + 8));
    while (clash() && lane < 40) lane++;
    done.push({ ...e, w, flip, span, lane });
  }
  return { list: done, rows: done.length ? Math.max(...done.map((d) => d.lane)) + 1 : 0, over: done.some((d) => d.span[1] > right + 2) };
}

/**
 * Figures over dates (or any labels in order), a line per series, named with its last value at its end.
 * Events, phases, notes on points, reference lines, a last day that is not over and days without figures
 * each have one way of being shown. When the words do not fit, every mark becomes a number on the
 * picture and its words go underneath.
 */
export function trend(spec: TrendSpec): Drawing {
  return (g, b) => {
    const wide = b.w > 640, marks = spec.marks ?? [];
    const words = () => draw(g, b, spec, false), fits = (r: Result) => r.rows <= (wide ? 4 : 3) && !r.over && marks.length <= (wide ? 8 : 4);
    return marks.length ? g.attempt(words, fits, () => draw(g, b, spec, true)).height : words().height;
  };
}

type Result = { height: number; rows: number; over: boolean };
function draw(g: Pen, { x, y, w }: Box, spec: TrendSpec, numbered: boolean): Result {
  const th = g.th, { labels, series, unit = "" } = spec, n = labels.length, dated = labels.every(isDate);
  const lastOf = (s: Series) => { let i = n - 1; while (i > 0 && (s.values[i] === null || (spec.partial && i === n - 1))) i--; return i; };
  const endRuns = (s: Series, k: number): Run[] => [{ s: s.name, weight: 500, fill: seriesInk(th, k, s.muted) }, { s: num(s.values[lastOf(s)], unit), weight: 600 }];
  const endW = Math.max(...series.map((s, k) => runsWidth(endRuns(s, k)))) + 14;
  const all = [...series.flatMap((s) => s.values), ...(spec.lines ?? []).map((l) => l.value)].filter((v): v is number => v !== null), low = Math.min(...all), high = Math.max(...all);
  const sc = scale(spec.start ?? Math.min(0, low), high > 0 ? high * 1.02 : high, 4, unit), tick = axisNum(sc.ticks, unit);
  const L = x + Math.max(...sc.ticks.map((t) => textWidth(tick(t), 11))) + 10, R = x + w - endW;
  const days = dated ? labels.map(dayNumber) : labels.map((_, i) => i), span = Math.max(1, days[n - 1] - days[0]), daily = dated && days.every((d, i) => !i || d - days[i - 1] === 1);
  const X = (i: number) => L + 8 + (n === 1 ? (R - L - 16) / 2 : ((days[i] - days[0]) / span) * (R - L - 16)), step = n === 1 ? 40 : Math.min(...labels.slice(1).map((_, i) => X(i + 1) - X(i)));
  const at = (label: string) => labels.indexOf(label), only = series.filter((s) => !s.muted).length === 1 ? series.findIndex((s) => !s.muted) : -1;

  // Which marks sit on a point and which run through the whole plot as an event.
  const marks = (spec.marks ?? []).map((m) => ({ ...m, i: at(m.at), k: m.series ? series.findIndex((s) => s.name === m.series) : -1 })).sort((p, q) => p.i - q.i || p.k - q.k);
  const pinned = (m: (typeof marks)[number]) => { const k = m.k >= 0 ? m.k : numbered ? only : -1; return k >= 0 && series[k].values[m.i] !== null ? k : -1; };
  const first = g.notes.length;
  if (numbered) for (const m of marks) g.notes.push({ date: shortDay(m.at), text: m.text });
  const events = marks.flatMap((m, j) => (pinned(m) >= 0 ? [] : [{ x: X(m.i), n: numbered ? first + j + 1 : undefined, runs: [{ s: dated ? shortDay(m.at) : "", size: 11.5, weight: 600, fill: th.eventInk }, { s: m.text, size: 11.5, weight: 500, fill: th.eventInk2 }] as Run[] }]));
  const lay = lanes(events, x, x + w);

  // Rows above the plot: event names, then the strip of phases.
  const rowH = 21, phases = spec.phases ?? [], stripTop = y + lay.rows * rowH;
  const T = stripTop + (phases.length ? 26 : lay.rows ? 2 : 0) + 6, H = spec.height ?? (w > 640 ? 240 : 180), B = T + H, Y = (v: number) => B - ((Math.max(v, sc.min) - sc.min) / (sc.max - sc.min)) * H;
  const edge = (p: Phase): [number, number] => [X(at(p.from)) - step / 2, X(at(p.to)) + step / 2];

  if (daily && n > 9) labels.forEach((d, i) => { if (weekday(d) === 6) g.rect(X(i) - step / 2, T, Math.min(step * 2, X(n - 1) - X(i) + step / 2), H, th.weekend); });
  for (const t of sc.ticks) { g.line(L, Y(t), R, Y(t), t === (sc.min < 0 ? 0 : sc.min) ? th.axis : th.grid); g.text(L - 8, Y(t) + 4, tick(t), { size: 11, fill: th.muted, anchor: "end" }); }
  if (spec.partial) g.rect(X(n - 1) - Math.min(step / 2, 20), T, Math.min(step, 40), H, th.partial);
  for (const m of spec.missing ?? []) {
    const [a, c] = edge(m), tw = textWidth(m.text, 11);
    g.rect(a, T, c - a, H, g.hatch(th.leader), { op: 0.7 });
    g.text((a + c) / 2, B - 8, m.text, { size: 11, fill: th.sub, anchor: "middle", halo: true });
    g.keep((a + c) / 2 - tw / 2, B - 20, tw, 16);
  }
  axisLabels(g, labels, { X, B, step, daily });
  if (daily && n > 14 && endW > 62) g.text(R + 8, B + 17, "底色为周末", { size: 10.5, fill: th.muted });

  phases.forEach((p, i) => {
    const [a, c] = [edge(p)[0] + 1, edge(p)[1] - 1], words = textWidth(p.text, 11, 500) + 8 > c - a ? "" : p.text;
    g.rect(a, stripTop + 3, c - a, 18, p.strong ? th.phaseStrong : th.phaseBar, { r: th.pill });
    if (words) g.text((a + c) / 2, stripTop + 16, words, { size: 11, weight: 500, fill: p.strong ? th.phaseStrongInk : th.phaseInk, anchor: "middle" });
    if (i) g.line(a - 1, stripTop + 3, a - 1, B, th.axis, { op: 0.7 });
  });
  for (const e of lay.list) {
    const top = y + (lay.rows - 1 - e.lane) * rowH, from = e.n ? top + 17 : top + 2;
    if (phases.length) { g.line(e.x, from, e.x, stripTop + 2, th.event, { dash: th.eventDash }); g.line(e.x, stripTop + 22, e.x, B, th.event, { dash: th.eventDash }); } else g.line(e.x, from, e.x, B, th.event, { dash: th.eventDash });
    g.segs.push([e.x, T, e.x, B]);
    if (e.n) { g.badge(e.x, top + 9, e.n); continue; }
    if (th.flag) g.rect(e.span[0], top + 1, e.w, 17, th.flag, { r: th.pill });
    g.runs(e.span[0] + 6, top + 13.6, e.runs);
  }

  for (const l of spec.lines ?? []) { g.line(L, Y(l.value), R, Y(l.value), th.sub, { w: 1.4, dash: "6 4" }); g.segs.push([L, Y(l.value), R, Y(l.value)]); }
  const pts = series.map((s) => s.values.map((v, i) => (v === null ? null : ([X(i), Y(v)] as const))));
  for (const ps of pts) ps.forEach((p, i) => { const q = ps[i + 1]; if (p && q) g.segs.push([p[0], p[1], q[0], q[1]]); });
  // The first series is what the picture is about: it is drawn last, over the others.
  [...series.keys()].reverse().forEach((k) => line(g, spec, k, pts[k], { B, step, lastOf: lastOf(series[k]) }));

  const wanted = marks.flatMap((m, j) => { const k = pinned(m); return k < 0 ? [] : [{ m, k, n: first + j + 1, p: pts[k][m.i]! }]; });
  refNames(g, spec.lines ?? [], wanted.map((q) => q.p), { L, R, Y });
  if (spec.partial) g.callout(X(n - 1), Math.min(...pts.map((p) => p[n - 1]?.[1] ?? B - 6)), [spec.partial], { bounds: [L, T, x + w - L, H], size: 11, fill: th.warnInk, prefer: 1 });
  ends(g, spec, { R, B, X, Y, lastOf, runs: endRuns });
  for (const q of wanted) g.dot(q.p[0], q.p[1], 4, th.surface, { stroke: seriesColor(th, q.k, series[q.k].muted) });
  for (const q of wanted) {
    if (!numbered) { g.callout(q.p[0], q.p[1], wrap(q.m.text, 150, 11.5, 500), { bounds: [L, T, R - L, H], prefer: -1 }); continue; }
    const spot = [-14, 14, -31, 31].map((d) => ({ d, bad: g.covered(q.p[0] - 8, q.p[1] + d - 8, 16, 16, 0).boxes * 10 + (q.p[1] + d < T || q.p[1] + d > B - 8 ? 25 : 0) + Math.abs(d) / 10 + (d > 0 ? 1 : 0) })).sort((p, r) => p.bad - r.bad)[0];
    if (Math.abs(spot.d) > 20) g.line(q.p[0], q.p[1] + Math.sign(spot.d) * 5, q.p[0], q.p[1] + spot.d, th.leader);
    g.badge(q.p[0], q.p[1] + spot.d, q.n);
  }
  return { height: B + 24 - y, rows: lay.rows, over: lay.over };
}

/** As many labels as fit: Mondays when there is more than a fortnight of days. */
export function axisLabels(g: Pen, labels: string[], o: { X: (i: number) => number; B: number; step: number; daily: boolean }) {
  const words = labels.map(shortDay), room = Math.max(...words.map((s) => textWidth(s, 11))) + 14, n = labels.length;
  const mondays = o.daily && n > 14, unit = mondays ? 7 : 1, every = Math.max(1, Math.ceil(room / (o.step * unit)));
  let week = 0;
  words.forEach((s, i) => {
    if (mondays ? weekday(labels[i]) !== 1 || week++ % every : (n - 1 - i) % every) return;
    g.line(o.X(i), o.B, o.X(i), o.B + 4, g.th.axis);
    g.text(o.X(i), o.B + 17, s, { size: 11, fill: g.th.muted, anchor: "middle" });
  });
}

function line(g: Pen, spec: TrendSpec, k: number, ps: (readonly [number, number] | null)[], o: { B: number; step: number; lastOf: number }) {
  const th = g.th, s = spec.series[k], n = ps.length, color = seriesColor(th, k, s.muted), whole = spec.partial && ps[n - 1] ? n - 1 : n;
  let from = 0;
  for (let i = 0; i <= whole; i++) {
    if (i < whole && ps[i]) continue;
    const run = ps.slice(from, i).filter((p) => p !== null);
    if (run.length > 1) {
      if ((spec.area ?? th.area) && k === 0 && !s.muted) g.path(`${curve(run, th.smooth)}L${r2(run.at(-1)![0])} ${o.B}L${r2(run[0][0])} ${o.B}Z`, th.smooth ? { fill: g.gradient(color, th.areaTop, 0) } : { fill: color, op: 0.08 });
      g.path(curve(run, th.smooth), { stroke: color, w: s.muted ? 1.6 : th.lineW });
    } else if (run.length && n > 16) g.dot(run[0][0], run[0][1], 2.2, color);
    from = i + 1;
  }
  // The day that is not over: dashed, so it does not read as a fall.
  const last = ps[n - 1], before = ps[n - 2];
  if (whole === n - 1 && last && before) g.path(curve([before, last]), { stroke: color, w: 1.6, dash: "2 4" });
  if (n <= 16 && !s.muted) ps.forEach((p, i) => { if (p && i < whole) g.dot(p[0], p[1], th.dotR, color, { stroke: th.surface, w: 1.5 }); });
  const end = ps[o.lastOf];
  if (end) g.dot(end[0], end[1], 4, color, { stroke: th.surface });
  if (whole === n - 1 && last) g.dot(last[0], last[1], 3.4, th.surface, { stroke: color, w: 1.8 });
}

/** What each reference line stands for, written along it where nothing runs through the words. */
function refNames(g: Pen, lines: RefLine[], points: (readonly [number, number])[], o: { L: number; R: number; Y: (v: number) => number }) {
  for (const l of lines) {
    const w = textWidth(l.text, 11.5, 500), at = o.Y(l.value), own = g.segs.findIndex((s) => s[1] === at && s[3] === at && s[0] === o.L);
    const segs = g.segs.filter((_, i) => i !== own), all = g.segs;
    let best: { cost: number; x: number; y: number } | undefined;
    g.segs = segs;
    for (let k = 0; k <= 24; k++) for (const below of [0, 1]) {
      const x = o.L + 4 + ((o.R - o.L - w - 30) * k) / 24, y = at + (below ? 5 : -19), c = g.covered(x, y, w, 14);
      const cost = below * 4 + k * 0.1 + c.lines * 40 + c.boxes * 60 + (points.some((p) => x < p[0] + 9 && x + w > p[0] - 9 && y < p[1] + 24 && y + 14 > p[1] - 24) ? 60 : 0);
      if (!best || cost < best.cost) best = { cost, x, y };
    }
    g.segs = all;
    g.text(best!.x, best!.y + 11.5, l.text, { size: 11.5, weight: 500, fill: g.th.sub, halo: true });
    g.keep(best!.x, best!.y, w, 14);
  }
}

/** Each series named with its last value at its end, pushed apart where lines end close together. */
function ends(g: Pen, spec: TrendSpec, o: { R: number; B: number; X: (i: number) => number; Y: (v: number) => number; lastOf: (s: Series) => number; runs: (s: Series, k: number) => Run[] }) {
  const th: Theme = g.th, n = spec.labels.length;
  const list = spec.series.map((s, k) => { const i = o.lastOf(s), y = o.Y(s.values[i] ?? 0); return { s, k, i, y, at: y }; }).sort((a, b) => a.y - b.y);
  let prev = -Infinity;
  for (const e of list) { e.at = Math.max(e.y, prev + 16); prev = e.at; }
  for (let i = list.length - 1, floor = o.B; i >= 0 && list[i].at > floor; i--) { list[i].at = floor; floor -= 16; }
  for (const e of list) {
    if (Math.abs(e.at - e.y) > 3 || e.i < n - 1) g.path(`M${r2(o.X(e.i) + 8)} ${r2(e.y)}L${r2(o.R + 9)} ${r2(e.at)}`, { stroke: th.leader, w: 1 });
    g.runs(o.R + 12, e.at + 4, o.runs(e.s, e.k));
  }
}
