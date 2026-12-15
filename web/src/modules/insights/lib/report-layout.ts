import type { ChartSpec, MetricItem } from "@omem-ai/plugin-sdk/charts";
import type { Metric, Section } from "../../../../../src/loops/insights/types";

/**
 * How one section of omem's own report is laid out on the data page. Plain numbers are figures.
 * Numbers the server marked as cells of a table become rows of bars: the columns in the first column's
 * unit are bars side by side (each in its own colour, its value at the bar's end), the others (a rate,
 * hours) text at the row's end. A chart whose every point is already shown as a figure or a cell is not
 * drawn a second time. Every bar, figure and cell opens its drawer.
 */
export type Block = { key: string; kind: "rows" | "bars" | "trend"; wide: boolean; spec: Omit<ChartSpec, "kind">; empty?: boolean };
export type Laid = { figs: MetricItem[]; leadFigs: MetricItem[]; blocks: Block[]; leadBlocks: Block[]; hidden: number };
type Chart = Section["charts"][number];

export const num = (v: number | null | undefined) => v == null ? "—" : Number.isInteger(v) ? v.toLocaleString("zh-CN") : String(v);
/** Seconds read as seconds only when they are few; tokens past a hundred thousand read in 万 (whole ones past a million) or 亿. */
export function shown(m: { value: number | null; unit?: string } | undefined): { value: string; unit: string } {
  if (!m || m.value == null) return { value: "—", unit: "" };
  if (m.unit === "秒" && m.value >= 7200) return { value: String(Math.round(m.value / 360) / 10), unit: "小时" };
  if (m.unit === "秒" && m.value >= 120) return { value: String(Math.round(m.value / 6) / 10), unit: "分钟" };
  if (m.unit === "token" && m.value >= 100_000_000) return { value: String(Math.round(m.value / 10_000_000) / 10), unit: "亿 token" };
  if (m.unit === "token" && m.value >= 1_000_000) return { value: Math.round(m.value / 10_000).toLocaleString("zh-CN"), unit: "万 token" };
  if (m.unit === "token" && m.value >= 100_000) return { value: String(Math.round(m.value / 1000) / 10), unit: "万 token" };
  return { value: num(m.value), unit: m.unit ?? "" };
}
export function figure(m: Metric, here: (link?: string) => string | undefined, label = m.label): MetricItem {
  const v = shown(m);
  const prev = m.previous !== undefined ? shown({ value: m.previous ?? null, unit: m.unit }) : null;
  return { label, value: v.value, unit: v.unit, link: here(m.link), hint: m.note ?? "看是哪些记录", note: prev ? `上一段 ${prev.value}${prev.unit}` : m.samples !== undefined ? `${m.samples} 个样本` : undefined };
}

function tableBlocks(s: Section): Block[] {
  const out = new Map<string, { cols: string[]; rows: Map<string, Map<string, Metric>> }>();
  for (const m of s.metrics) {
    if (!m.cell) continue;
    let t = out.get(m.cell.table);
    if (!t) out.set(m.cell.table, t = { cols: [], rows: new Map() });
    if (!t.cols.includes(m.cell.col)) t.cols.push(m.cell.col);
    let r = t.rows.get(m.cell.row);
    if (!r) t.rows.set(m.cell.row, r = new Map());
    r.set(m.cell.col, m);
  }
  return [...out].map(([title, t]) => {
    const rows = [...t.rows];
    const unitOf = (col: string) => rows.map(([, cells]) => cells.get(col)?.unit).find(u => u !== undefined);
    const unit = unitOf(t.cols[0]);
    const bars = t.cols.filter(c => unitOf(c) === unit), extras = t.cols.filter(c => unitOf(c) !== unit);
    const series = bars.map((col, slot) => ({ name: col, slot, values: rows.map(([, cells]) => cells.get(col)?.value ?? 0), links: bars.length > 1 ? rows.map(([, cells]) => cells.get(col)?.link) : undefined }));
    // Rows that are weeks or days read as a course: one line per column, each point opening its records.
    if (bars.length > 1 && !extras.length && rows.length >= 3 && rows.every(([label]) => /^\d{4}-\d{2}-\d{2}/.test(label)))
      return { key: `t:${title}`, kind: "trend" as const, wide: true, spec: { title, unit, labels: rows.map(([label]) => label), series: series.map(x => ({ ...x, links: rows.map(([, cells]) => cells.get(x.name)?.link) })) } };
    return { key: `t:${title}`, kind: "rows" as const, wide: bars.length > 1 || extras.length > 1, spec: {
      title, unit, labels: rows.map(([label]) => label), series,
      links: bars.length === 1 ? rows.map(([, cells]) => cells.get(t.cols[0])?.link) : undefined,
      extras: extras.map(col => ({ name: col, values: rows.map(([, cells]) => { const v = shown(cells.get(col)); return v.value === "—" ? "" : `${v.value}${v.unit}`; }), links: rows.map(([, cells]) => cells.get(col)?.link) })),
    } };
  });
}
const dayLabels = (labels: string[]) => labels.length > 1 && labels.every(l => /^\d{4}-\d{2}-\d{2}$/.test(l));
function chartBlocks(s: Section, scenes: readonly string[]): Block[] {
  const shownKeys = new Set(s.metrics.map(m => m.key));
  return s.charts.filter(c => !(c.points?.length && c.points.every(p => shownKeys.has(p.key)))).map((c: Chart): Block => {
    const n = c.labels.length, m = c.series.length;
    // Points come label by label, a series after another within a label (or one per label for a single series).
    const at = (i: number, si: number) => c.points?.length === n * m ? c.points[i * m + si]?.link : undefined;
    if (c.kind === "hbar") return { key: `c:${c.title}`, kind: "rows", wide: false, spec: { title: c.title, unit: c.unit, labels: c.labels, series: c.series, links: c.points?.length === n ? c.points.map(p => p.link) : undefined } };
    // A series keeps its colour by its place among the scenes (or in the chart), whichever of them are drawn.
    const series = c.series.map((x, si) => ({ ...x, slot: scenes.includes(x.name) ? scenes.indexOf(x.name) : si, links: c.labels.map((_, i) => at(i, si)) })).filter(x => x.values.some(v => v));
    const empty = !series.length;
    // A count per day added up over kinds reads best as stacked columns, one a day.
    if (c.stack) return { key: `c:${c.title}`, kind: "bars", wide: true, empty, spec: { title: c.title, unit: c.unit, labels: c.labels, series, stack: true, caption: dayLabels(c.labels) ? "一根一天" : undefined } };
    return { key: `c:${c.title}`, kind: "trend", wide: true, empty, spec: { title: c.title, unit: c.unit, labels: c.labels, series, caption: dayLabels(c.labels) ? "一点一天" : undefined } };
  });
}
/** A ranking shows this many rows until its section is opened. */
const ROWS = 8;
function firstRows(spec: Block["spec"], n: number): Block["spec"] {
  return { ...spec, labels: spec.labels.slice(0, n), series: spec.series.map(x => ({ ...x, values: x.values.slice(0, n), ...(x.links ? { links: x.links.slice(0, n) } : {}) })),
    ...(spec.links ? { links: spec.links.slice(0, n) } : {}), ...(spec.extras ? { extras: spec.extras.map(e => ({ ...e, values: e.values.slice(0, n), ...(e.links ? { links: e.links.slice(0, n) } : {}) })) } : {}) };
}
function localize(b: Block, here: (link?: string) => string | undefined): Block {
  const s = b.spec;
  return { ...b, spec: { ...s, ...(s.links ? { links: s.links.map(here) } : {}), series: s.series.map(x => (x.links ? { ...x, links: x.links.map(here) } : x)), ...(s.extras ? { extras: s.extras.map(e => (e.links ? { ...e, links: e.links.map(here) } : e)) } : {}) } };
}

/**
 * 知识用上了没有 draws its search funnel, never-found list and searches that opened nothing itself
 * (components/SearchFunnel); the same numbers the report carries as figures are not repeated.
 */
const FUNNEL_KEYS = /^knowledge:(funnel:|searches$|unopened|unopenedRate$|unopenedRuns$)/;
export function trimmed(s: Section, funnel: boolean): Section {
  if (s.id !== "knowledge" || !funnel) return s;
  return { ...s, metrics: s.metrics.filter(m => !FUNNEL_KEYS.test(m.key)), charts: s.charts.filter(c => !c.points?.some(p => FUNNEL_KEYS.test(p.key))) };
}

export type LayoutOptions = {
  scenes: readonly string[];
  /** Numbers already in the row at the top of the page. */
  keyKeys: Set<string>;
  here: (link?: string) => string | undefined;
  /** Rows the server leaves as ids: spaces and run kinds, by the table they are in. */
  rowName: (table: string, row: string) => string;
  /** How much shows before the section is opened: 2 is a chart, or two rankings side by side. */
  room?: number;
};
/** What a section shows before it is opened: its main chart or two (a wide one counts as two), a ranking's first rows, and up to six figures. */
export function layoutSection(s: Section, o: LayoutOptions): Laid {
  const named = (b: Block): Block => ({ ...b, spec: { ...b.spec, labels: b.spec.labels.map(l => o.rowName(b.spec.title ?? "", l)) } });
  const blocks = [...chartBlocks(s, o.scenes), ...tableBlocks(s)].filter(b => !b.empty).map(b => localize(named(b), o.here));
  let room = o.room ?? 2, lead = 0;
  for (const b of blocks) { const w = b.wide ? 2 : 1; if (lead && w > room) break; room -= w; lead++; if (room <= 0) break; }
  const plain = s.metrics.filter(m => !m.cell && !o.keyKeys.has(m.key));
  const figs = plain.map(m => figure(m, o.here));
  const short = blocks.map(b => b.kind === "rows" && b.spec.labels.length > ROWS ? { ...b, spec: firstRows(b.spec, ROWS) } : b);
  const cut = short.slice(0, lead).reduce((n, b, i) => n + (b === blocks[i] ? 0 : 1), 0);
  return { figs, leadFigs: figs.slice(0, 6), blocks, leadBlocks: short.slice(0, lead), hidden: blocks.length - lead + Math.max(0, figs.length - 6) + cut };
}
/** A section's 怎么数的: each number's note once, then the section's own notes. */
export function sectionNotes(s: Section): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of s.metrics) {
    if (!m.note || seen.has(m.note)) continue;
    seen.add(m.note);
    out.push(`${m.cell ? m.cell.col : m.label}：${m.note}`);
  }
  return [...out, ...s.notes];
}
