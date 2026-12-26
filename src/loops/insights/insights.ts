// The data page's report (GET /api/insights and friends): which sections there are, each counted on its
// own when asked for, kept a few minutes per viewer and filters, and taken apart for the drawer.
import { seqFilter, seqFlatMap, seqMap } from "../../core/seq.ts";
import { insightCacheKey, insightEntries, type InsightEntry, type NormalFilters as Normal, type RunRow } from "./slots.ts";
import { runFiltered, type Filters, type SectionParams } from "./filters.ts";
export { insightFilters, type Filters } from "./filters.ts";
export { DAILY_SQL, modelKey, normalizeFilters, RUN_COLUMNS } from "./counting.ts";
import type { App } from "../../core/app.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { runAudience } from "../../kernel/identity/permissions.ts";
import { HttpError } from "../../core/util.ts";
import { pageSources } from "../../context/wiki/distill/page-sources.ts";
import { sceneOf, scenes, sceneTable } from "./scenes.ts";
import { GROUPS, META, paramsOf, section } from "./meta.ts";
import { aiOf, context, dayAdd, filterChoices, localDay, metric, normalizeFilters, ORIGIN_LABELS, originOf, previousPeriod, refs, runsById, RUN_STATUS, UNKNOWN, type Ctx, type Names } from "./counting.ts";
import { coverageSection, othersSection, qualitySection, shieldSection, usageSection } from "./sections.ts";
import { costSection, deliverySection, distillSection, flowsSection, knowledgeSection, sendsSection, studySection } from "./sections-work.ts";
import { clearIdleReport, loadIdleReport } from "./idle-report.ts";
import { noticesSection } from "./notices.ts";
import { tokensSection } from "./tokens.ts";
import { hasYield, yieldSection } from "./yield.ts";
import type { Breakdown, Overview, RecordRef, Report, ReportOptions, Section, SectionInfo } from "./types.ts";

type Build = (c: Ctx, params: Record<string, string>) => Section | Promise<Section>;
const BUILTIN: { id: string; build: Build }[] = [
  { id: "usage", build: usageSection }, { id: "coverage", build: coverageSection }, { id: "shield", build: shieldSection }, { id: "notices", build: noticesSection }, { id: "others", build: othersSection },
  { id: "quality", build: qualitySection }, { id: "delivery", build: deliverySection }, { id: "flows", build: flowsSection }, { id: "study", build: studySection },
  { id: "knowledge", build: knowledgeSection }, { id: "distill", build: distillSection },
  { id: "tokens", build: tokensSection }, { id: "sends", build: sendsSection }, { id: "yield", build: yieldSection }, { id: "cost", build: costSection },
];
/** The sections in their place (built-in, then contributions by their anchors), as the modules stand now. */
const entries = (c: Ctx) => seqFilter(insightEntries<Ctx>(BUILTIN, metric, refs)
  // 提醒按收的人数，不按空间和运行筛。
  .filter(e => e.id !== "notices" || (!c.f.space && !runFiltered(c.f)))
  // Model sends belong to the whole instance, with no run or space to filter on.
  .filter(e => e.id !== "sends" || (c.canReadAllRuns && !c.f.space && !runFiltered(c.f))), async e => e.id !== "yield" || await hasYield(c));
/** A contribution sits in the group its anchor is in, unless it names one; with neither, under 其他. */
function groupOf(list: InsightEntry<Ctx>[], e: InsightEntry<Ctx>): string {
  if (META[e.id]) return META[e.id].group;
  if (e.group && GROUPS.some(g => g.id === e.group)) return e.group;
  const anchor = e.after ? list.find(x => x.id === e.after) : undefined;
  return anchor && anchor !== e ? groupOf(list, anchor) : "more";
}
const PAGE_GROUPS = [...GROUPS.slice(0, -1), { id: "more", title: "其他" }, GROUPS.at(-1)!];
function sectionFilters(e: InsightEntry<Ctx>, owner: boolean) {
  const filters = META[e.id]?.filters ?? e.filters;
  return owner ? filters : filters?.map(f => f.key === "by" ? { ...f, choices: f.choices.filter(x => x.value !== "person") } : f).filter(f => f.choices.length);
}
/** The sections as the page lists them: by group, in order within each; and their own filters. */
function sectionIndex(list: InsightEntry<Ctx>[], owner: boolean): SectionInfo[] {
  const info = list.map((e): SectionInfo => {
    const meta = META[e.id];
    const filters = sectionFilters(e, owner);
    return { id: e.id, title: meta?.title ?? e.title ?? e.id, description: meta?.description ?? e.description ?? "", group: groupOf(list, e),
      ...(filters?.length ? { filters } : {}), ...(meta?.optional ? { optional: true } : {}), ...(e.off ? { off: e.off } : {}) };
  });
  const order = (g: string) => PAGE_GROUPS.findIndex(x => x.id === g);
  return info.map((s, i) => ({ s, i })).sort((a, b) => order(a.s.group) - order(b.s.group) || a.i - b.i).map(x => x.s);
}

/**
 * One viewer's counting under one set of filters, kept three minutes: the period's runs (and the period
 * before, when comparing, read only once a section needs it), the sections built so far (by their own
 * filters), and the records behind every number they made.
 */
type Counted = { section: Section; records: Ctx["records"] };
type Entry = { at: number; input: Filters; f: Normal; c: Ctx; prev?: Ctx | null; built: Map<string, Counted>; options?: ReportOptions; full?: Report; runs?: Map<string, RunRow> };
const cache = new WeakMap<App, Map<string, Entry>>();
export function clearInsightsCache(app: App) { cache.delete(app); clearIdleReport(app); }
const LIFE = 180_000;
async function entryFor(app: App, viewer: string, input: Filters): Promise<Entry> {
  const f = normalizeFilters(app, input);
  // Permission state is part of the key: revoked access cannot reuse an older answer.
  const key = JSON.stringify([viewer, f, await accessibleSpaces(app, viewer), await runAudience(app, viewer), insightCacheKey()]);
  let entries = cache.get(app); if (!entries) { entries = new Map(); cache.set(app, entries); }
  const hit = entries.get(key); if (hit && Date.now() - hit.at < LIFE) return hit;
  const e: Entry = { at: Date.now(), input, f, c: await context(app, viewer, f), built: new Map() };
  for (const [k, v] of entries) if (Date.now() - v.at >= LIFE) entries.delete(k);
  if (entries.size >= 8) entries.delete(entries.keys().next().value!);
  entries.set(key, e);
  return e;
}
/**
 * What a section needs from the whole library, read in the read process before the sections are built on the
 * main thread. A request awaits this first; `sections`: the ones it will build, all without it.
 */
export async function readAhead(app: App, viewer: string, input: Filters, sections?: string[] | null) {
  if (sections && !sections.includes("knowledge")) return;
  const { c, built } = await entryFor(app, viewer, input);
  if (c.owner && !c.f.space && ![...built.keys()].some(k => k.startsWith("knowledge?"))) await loadIdleReport(app);
}
/** Whether two periods' answers were swept by the same models (or neither was swept). */
const sameJudges = (a?: Section, b?: Section) => [...(a?.judges ?? [])].sort().join("\n") === [...(b?.judges ?? [])].sort().join("\n");
const judgesText = (s: Section) => s.judges?.length ? `由 ${s.judges.join("、")} 回扫` : "没有回扫过的";
/** Numbers with no earlier self: running totals, the weeks of a period, single runs. */
const NO_PREVIOUS = /^(knowledge:(lessons|pages|read|unopenedPages|idleMemories)$|distill:waitingForUse$|usage:week:|tokens:top:|yield:pace:)/;
/** A section built once per entry and its own filters: compared with the period before when asked. */
async function built(app: App, e: Entry, list: InsightEntry<Ctx>[], id: string, given: Record<string, string> | undefined): Promise<Counted> {
  const entry = list.find(x => x.id === id);
  if (!entry) throw new HttpError(404, "没有这一块");
  const filters = sectionFilters(entry, e.c.owner);
  const params = paramsOf(filters, given);
  // The owner changes the pages' sources on the page itself: a reload must show it.
  const key = `${id}?${new URLSearchParams(params)}${id === "distill" ? JSON.stringify(await pageSources(app)) : ""}`;
  const hit = e.built.get(key);
  if (hit) return hit;
  // 同一指标在不同筛选下可能对应不同记录。每组筛选单独存明细，仍共用期间的运行和用量。
  const c = filters?.length ? { ...e.c, records: new Map<string, RecordRef[]>() } : e.c;
  let s: Section;
  try {
    s = await entry.build(c, params);
    if (e.f.compare && !s.off) {
      e.prev ??= { ...await context(app, e.c.viewer, normalizeFilters(app, { ...e.input, ...previousPeriod(e.f) })), current: e.c };
      const previous = await entry.build(e.prev, params);
      const lookup = new Map(previous.metrics.map(m => [m.key, m]));
      // Another judge is another yardstick: the reply outcomes are then left without an earlier number.
      if (!sameJudges(s, previous)) {
        for (const k of [...lookup.keys()]) if (k.startsWith("quality:reply:")) lookup.delete(k);
        s.notes.push(`回复的结果不和上一段比：上一段${judgesText(previous)}，这一段${judgesText(s)}。`);
      }
      for (const m of s.metrics) if (lookup.has(m.key) && !NO_PREVIOUS.test(m.key)) m.previous = lookup.get(m.key)!.value;
    }
  } catch {
    // No SQL, paths or stored material in public errors.
    s = { ...section(id), title: META[id]?.title ?? entry.title ?? id, description: META[id]?.description ?? entry.description ?? "这部分暂时无法读取。", error: "这部分暂时无法读取，请稍后重试。" };
  }
  const counted = { section: s, records: c.records };
  e.built.set(key, counted);
  return counted;
}
const optionsOf = async (e: Entry) => e.options ??= await filterChoices(e.c);
const head = (app: App, e: Entry) => ({ from: e.f.from, to: e.f.to, timezone: app.config.timezone, owner: e.c.owner, scenes, sceneTable });

/**
 * The report. `sections`: only these are counted and returned, in the page's order (nothing else is
 * built); without it every section, the ones a library does not use (研究, 流程 with nothing to show)
 * left out as before. `params`: each section's own filters (`tokens.by`, `knowledge.kind`).
 */
export async function insights(app: App, viewer: string, input: Filters = {}, opts: { sections?: string[] | null; params?: SectionParams } = {}): Promise<Report> {
  const e = await entryFor(app, viewer, input);
  const list = await entries(e.c);
  const plain = !opts.sections && !Object.keys(opts.params ?? {}).length;
  if (plain && e.full) return e.full;
  const wanted = opts.sections ? new Set(opts.sections) : null;
  const order = sectionIndex(list, e.c.owner).map(s => s.id);
  const sections = await seqMap(order.filter(id => !wanted || wanted.has(id)), async id => (await built(app, e, list, id, opts.params?.[id])).section);
  const report: Report = { ...head(app, e), generatedAt: new Date().toISOString(), options: await optionsOf(e),
    sections: wanted ? sections : list.map(x => sections.find(s => s.id === x.id)!).filter(s => s.off || !s.empty || s.id !== "study" && (s.id !== "flows" || s.notes.length > 0)) };
  if (plain) e.full = report;
  return report;
}
/** The key numbers at the top of the page: what was done, how it ended, by how many, and the tokens. */
const KEYS: [string, string][] = [["usage", "usage:total"], ["usage", "usage:success"], ["usage", "usage:people"], ["tokens", "tokens:total"]];
/** What the page reads first: the sections in order with their groups and filters, the key numbers, the filters' choices. */
export async function insightsOverview(app: App, viewer: string, input: Filters = {}): Promise<Overview> {
  const e = await entryFor(app, viewer, input);
  const list = await entries(e.c);
  const keys = await seqFlatMap(KEYS, async ([id, key]) => {
    const m = (await built(app, e, list, id, undefined)).section.metrics.find(x => x.key === key);
    return m && m.value !== null ? [m] : [];
  });
  return { ...head(app, e), generatedAt: new Date().toISOString(), options: await optionsOf(e), groups: PAGE_GROUPS.map(g => ({ id: g.id, title: g.title })), index: sectionIndex(list, e.c.owner), keys };
}
/** The section a number belongs to: every key starts with its section's id. */
async function owning(app: App, viewer: string, input: Filters, metricKey: string, params?: SectionParams) {
  const e = await entryFor(app, viewer, input);
  const id = metricKey.slice(0, metricKey.indexOf(":"));
  const list = await entries(e.c);
  if (!list.some(x => x.id === id)) throw new HttpError(404, "没有这项统计的明细");
  const { section: s, records: details } = await built(app, e, list, id, params?.[id]);
  const records = details.get(metricKey);
  if (s.error || !records) throw new HttpError(404, "没有这项统计的明细");
  return { e, s, list, id, records };
}
export async function insightRecords(app: App, viewer: string, input: Filters, metricKey: string, offset = 0, params?: SectionParams) {
  const { records } = await owning(app, viewer, input, metricKey, params);
  offset = Math.max(0, Math.floor(offset) || 0);
  return { records: records.slice(offset, offset + 100), total: records.length };
}
/** The ways a number's records are split in its breakdown, in the order the drawer shows them. */
const DIMS: { key: string; label: string; of: (r: RunRow) => string | null; name?: (v: string, n: Names) => string | Promise<string> }[] = [
  { key: "scene", label: "场景", of: r => sceneOf(r) },
  { key: "origin", label: "谁发起的", of: r => originOf(r), name: v => ORIGIN_LABELS[v as keyof typeof ORIGIN_LABELS] ?? v },
  { key: "profile", label: "Agent", of: r => r.spec ?? r.roles?.split("|").filter(Boolean)[0] ?? null },
  { key: "space", label: "空间", of: r => r.space_id },
  { key: "backend", label: "后端", of: r => aiOf(r).profile ?? null, name: (v, n) => n.backend(v) },
  { key: "model", label: "模型", of: r => aiOf(r).model ?? null, name: async (v, n) => await n.model(v) },
  { key: "by", label: "谁触发的", of: r => r.trigger_by ?? (r.user_id ? `user:${r.user_id}` : null), name: async (v, n) => await n.person(v) },
  { key: "chat", label: "在哪个会话", of: r => r.place },
  { key: "status", label: "结果", of: r => r.status, name: v => RUN_STATUS[v] ?? v },
];
const BREAKDOWN_TOP = 8, BREAKDOWN_PAGE = 100;
/**
 * A number taken apart for the drawer: the same records as its record list (same filters, same
 * visibility), counted by day of the period, split by scene / who brought it about / agent / space /
 * backend / model / who / where / how it ended (a split with a single group says nothing and is left
 * out), narrowed by the drawer's own picks (`dim:value`) and a search over the record titles, newest
 * first, a page at a time. Only the number's own section is counted (with its own filters, `params`):
 * the period's runs were read once through the time index; runs a record names outside them (later
 * rounds of a delegation) are read in a few batches. Records keep their counted-only titles: what
 * someone asked is never shown.
 */
export async function insightBreakdown(app: App, viewer: string, input: Filters, metricKey: string, opts: { picks?: string[]; q?: string; offset?: number; params?: SectionParams } = {}): Promise<Breakdown> {
  const { e, s, list, id, records } = await owning(app, viewer, input, metricKey, opts.params);
  const m = [...s.metrics, ...s.charts.flatMap(c => c.points ?? [])].find(x => x.key === metricKey);
  const runs = e.runs ??= new Map(e.c.runs.map(r => [r.id, r]));
  // The run behind each record: named, linked, or the record is the run itself.
  const runOf = (r: RecordRef) => r.run ?? r.link.match(/^#\/runs\/([^/?#]+)/)?.[1] ?? (runs.has(r.id) ? r.id : undefined);
  const missing = [...new Set(records.map(runOf).filter((x): x is string => !!x && !runs.has(x)))].slice(0, 5000);
  const extra = await runsById(e.c, missing);
  const rowOf = (r: RecordRef) => { const x = runOf(r); return x ? runs.get(x) ?? extra.get(x) : undefined; };
  const picks = (opts.picks ?? []).flatMap(p => { const i = p.indexOf(":"); const dim = DIMS.find(d => d.key === p.slice(0, i)); return i > 0 && dim ? [{ dim, value: p.slice(i + 1) }] : []; });
  const valueOf = (d: typeof DIMS[number], row: RunRow | undefined) => row ? d.of(row) ?? UNKNOWN : null;
  const picked = records.filter(r => picks.every(p => valueOf(p.dim, rowOf(r)) === p.value));
  const tz = app.config.timezone;
  // By day: only records dated inside the period (a page's state or a running total has no day).
  const days = Array.from({ length: e.f.days }, (_, i) => dayAdd(e.f.from, i));
  const perDay = new Map(days.map(d => [d, 0]));
  let dated = 0;
  for (const r of picked) {
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) continue;
    const d = localDay(t, tz);
    if (perDay.has(d)) { perDay.set(d, perDay.get(d)! + 1); dated++; }
  }
  const names = new Map<string, string>();
  const named = async (d: typeof DIMS[number], v: string) => { const k = `${d.key}:${v}`; let n = names.get(k); if (n === undefined) names.set(k, n = await d.name?.(v, e.c.names) ?? v); return n; };
  const dims = await seqFlatMap(DIMS, async d => {
    const counts = new Map<string, number>();
    for (const r of picked) { const v = valueOf(d, rowOf(r)); if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1); }
    // A split says something only with two groups it knows apart (not one group and the unrecorded).
    if ([...counts.keys()].filter(v => v !== UNKNOWN).length < 2 && !picks.some(p => p.dim === d)) return [];
    const rows = await seqMap([...counts].sort((a, b) => b[1] - a[1]), async ([value, count]) => ({ value, label: value === UNKNOWN ? UNKNOWN : await named(d, value), count }));
    return [{ key: d.key, label: d.label, rows: rows.slice(0, BREAKDOWN_TOP), more: Math.max(0, rows.length - BREAKDOWN_TOP) }];
  });
  const enrich = async (r: RecordRef) => {
    const row = rowOf(r);
    if (!row) return { ...r };
    const by = DIMS.find(d => d.key === "by")!;
    const who = by.of(row);
    const seconds = row.started_at && row.finished_at ? (Date.parse(row.finished_at) - Date.parse(row.started_at)) / 1000 : NaN;
    return { ...r, ...(who ? { by: await named(by, who) } : {}), ...(Number.isFinite(seconds) && seconds >= 0 ? { seconds: Math.round(seconds) } : {}), result: RUN_STATUS[row.status] ?? row.status };
  };
  const q = opts.q?.trim().toLowerCase();
  const listed = (q ? picked.filter(r => `${r.label} ${typeof r.value === "string" ? r.value : ""}`.toLowerCase().includes(q)) : picked)
    .slice().sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0) || 0);
  let previous = m?.previous;
  // Against the period before, unless the section already compared it (or the number has no earlier self).
  if (previous === undefined && m && !/^(knowledge:(lessons|pages|read|unopenedPages|idleMemories)|distill:waitingForUse$|usage:(week|day):|tokens:top:|yield:pace:store)/.test(metricKey) && !/:\d{4}-\d{2}-\d{2}/.test(metricKey)) {
    try {
      const before = await entryFor(app, viewer, { ...e.input, ...previousPeriod(e.f) });
      const { section: prior } = await built(app, before, list, id, opts.params?.[id]);
      if (!metricKey.startsWith("quality:reply:") || sameJudges(s, prior)) previous = prior.metrics.find(x => x.key === metricKey)?.value;
    } catch { /* the period before may fall outside what can be counted */ }
  }
  return {
    key: metricKey, label: m?.label ?? metricKey, value: m ? m.value : records.length, ...(m?.unit ? { unit: m.unit } : {}), ...(m?.note ? { note: m.note } : {}), ...(previous !== undefined ? { previous } : {}),
    from: e.f.from, to: e.f.to, all: records.length, total: listed.length,
    daily: dated ? { labels: days, values: days.map(d => perDay.get(d)!) } : null,
    dims, picks: await seqMap(picks, async p => ({ dim: p.dim.key, value: p.value, label: `${p.dim.label}：${p.value === UNKNOWN ? UNKNOWN : await named(p.dim, p.value)}` })),
    records: await seqMap(listed.slice(offset, offset + BREAKDOWN_PAGE), enrich),
  };
}
export async function exportInsights(app: App, viewer: string, input: Filters, format: "md" | "csv") {
  const report = await insights(app, viewer, input);
  const rows: string[][] = [["板块", "指标", "值", "上一段", "单位", "样本数", "口径", "明细"]];
  for (const s of report.sections) {
    if (s.empty || s.error) rows.push([s.title, s.empty ?? s.error!, "", "", "", "", s.description, ""]);
    for (const m of s.metrics) rows.push([s.title, m.label, m.value === null ? "—" : String(m.value), m.previous === undefined ? "" : m.previous === null ? "—" : String(m.previous), m.unit ?? "", m.samples === undefined ? "" : String(m.samples), m.note ?? "", m.link]);
    for (const chart of s.charts) {
      if (chart.points) for (const p of chart.points) rows.push([s.title, `${chart.title} · ${p.label}`, p.value === null ? "—" : String(p.value), "", p.unit ?? chart.unit ?? "", p.samples === undefined ? "" : String(p.samples), "图表数据", p.link]);
      else for (const [i, label] of chart.labels.entries()) for (const serie of chart.series) rows.push([s.title, `${chart.title} · ${label} · ${serie.name}`, String(serie.values[i]), "", chart.unit ?? "", "", "图表数据", ""]);
    }
    for (const note of s.notes) rows.push([s.title, "口径", "", "", "", "", note, ""]);
  }
  if (format === "csv") return "\uFEFF" + [["期间", report.from, report.to, report.timezone], ...rows].map(row => row.map(cell => `"${(/^[=+@\-\t\r]/.test(cell) ? "'" : "") + cell.replaceAll('"', '""')}"`).join(",")).join("\r\n");
  const esc = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `# omem 的数据\n\n${report.from} 至 ${report.to}（${report.timezone}）\n\n` + report.sections.map(s => {
    const rs = rows.slice(1).filter(r => r[0] === s.title);
    return `## ${s.title}\n\n${s.description}\n\n| ${rows[0].slice(1).join(" | ")} |\n| ${rows[0].slice(1).map(() => "---").join(" | ")} |\n${rs.map(r => `| ${r.slice(1).map(esc).join(" | ")} |`).join("\n")}`;
  }).join("\n\n");
}
