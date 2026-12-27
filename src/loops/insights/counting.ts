// What every section of the data page counts from: the period's runs (one indexed read), who may see
// which, the shared filters, and the small helpers that turn rows into numbers with their records.
import { seqMap } from "../../core/seq.ts";
import { insightFilters, type Filters } from "./filters.ts";
import type { NormalFilters as Normal, RunRow } from "./slots.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { allProfiles } from "../../core/config.ts";
import { accessibleSpaces, OWNER, userName } from "../../core/users.ts";
import { runAudience } from "../../kernel/identity/permissions.ts";
import { visibleRuns, type RunAudience } from "../../kernel/identity/run-scope.ts";
import { modelDisplayName } from "../../kernel/agent/ai/ai-keys.ts";
import { HttpError, localStamp } from "../../core/util.ts";
import { askerOf, CLEAR_LABELS, replyOutcomes, USEFUL_LABELS } from "../chat/reply-outcomes.ts";
// The chat loop's reply outcomes reach the sections through here: one import of it for the module.
export { CLEAR_LABELS, replyOutcomes, USEFUL_LABELS };
import { sceneOf } from "./scenes.ts";
import type { FilterChoice, Metric, RecordRef, Section } from "./types.ts";

// Each expression below is also in runs_insights. SQLite reads its value from the index, never the JSON blobs.
export const RUN_COLUMNS = `id, created_at, kind, status, space_id, user_id, trigger_by, profile_id, ai, started_at, finished_at, roles, quiet,
 json_extract(input, '$.spec') spec, json_extract(trigger, '$.via') via, json_extract(trigger, '$.where') place,
 coalesce(json_extract(input, '$.lark.bot'), json_extract(input, '$.bot')) bot, json_extract(input, '$.continueFrom') root,
 json_extract(output, '$.appliedAt') applied, json_extract(output, '$.discardedAt') discarded, json_extract(output, '$.verdict') verdict,
 json_extract(output, '$.triage.action') triage, json_extract(output, '$.handleRun') handled, json_extract(output, '$.joined') joined,
 json_extract(input, '$.waited') waited`;
export const DAILY_SQL = `select ${RUN_COLUMNS} from runs indexed by runs_insights where created_at >= ? and created_at < ?`;
/**
 * `base`: the runs the viewer may see in the period, before the run filters (the filters' choices come
 * from them, so choosing one does not take the others away); `runs`: after them.
 */
export type Ctx = {
  /** 只在计算上一段时指向本期。两段的查看人、空间和运行筛选相同。 */
  current?: Ctx;
  app: App; viewer: string; owner: boolean; canReadAllRuns: boolean; f: Normal; runs: RunRow[]; base: RunRow[]; ids: Set<string>; records: Map<string, RecordRef[]>;
  audience?: RunAudience; runFilter: ReturnType<typeof visibleRuns>; link: (key: string) => string; names: Names;
};
export const round = (n: number) => Math.round(n * 10) / 10;
export const ratio = (n: number, d: number) => d ? round(100 * n / d) : null;
// Reuse the formatter: creating one per row costs seconds at normal library scale.
const dayFormatters = new Map<string, Intl.DateTimeFormat>();
export function localDay(at: string | number, zone: string) {
  let formatter = dayFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    if (dayFormatters.size >= 16) dayFormatters.delete(dayFormatters.keys().next().value!);
    dayFormatters.set(zone, formatter);
  }
  return formatter.format(new Date(at));
}
export const dayAdd = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
export const previousPeriod = (f: Normal) => ({ from: dayAdd(f.from, -f.days), to: dayAdd(f.from, -1), compare: false });
function midnight(day: string, zone: string) {
  const target = Date.parse(`${day}T00:00:00Z`);
  let ms = target;
  for (let i = 0; i < 5; i++) {
    const local = Date.parse(localStamp(ms, zone, { seconds: true }).replace(" ", "T") + "Z");
    const delta = target - local;
    if (!delta) break;
    ms += delta;
  }
  return new Date(ms).toISOString();
}
export function normalizeFilters(app: App, input: Filters = {}): Normal {
  const parsed = insightFilters.safeParse(input);
  if (!parsed.success) throw new HttpError(400, "筛选条件不正确");
  const f = parsed.data;
  for (const day of [f.from, f.to]) if (day && (!Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)) throw new HttpError(400, "日期须为有效的 YYYY-MM-DD");
  const to = f.to ?? localDay(Date.now(), app.config.timezone);
  const from = f.from ?? dayAdd(to, -29);
  for (const s of [from, to]) if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s)) || new Date(s).toISOString().slice(0, 10) !== s) throw new HttpError(400, "日期须为有效的 YYYY-MM-DD");
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400_000) + 1;
  if (days < 1 || days > 180) throw new HttpError(400, "时间范围要在 1 到 180 天之间");
  return { ...f, from, to, days, start: midnight(from, app.config.timezone), end: midnight(dayAdd(to, 1), app.config.timezone) };
}
export function queryString(f: Normal) {
  return new URLSearchParams(Object.entries(f).filter(([k, v]) => !["start", "end", "days"].includes(k) && v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
}

/** One model under one name: backends report it as “GPT 6.1 Sol”, “GPT-6.1 Sol” or “gpt-6.1-sol”. */
export const modelKey = (m: string | undefined | null) => (m ? m.trim().toLowerCase().replace(/[\s_]+/g, "-") : undefined);
type Ai = { profile?: string; model?: string; raw?: string; recorded?: string; shared?: boolean };
const aiCache = new WeakMap<RunRow, Ai>();
/** The run's backend and model, read once per row: `model` is the key, `raw` as recorded, `recorded` the name the run kept. */
export function aiOf(r: RunRow): Ai {
  let v = aiCache.get(r);
  if (!v) {
    try {
      const j = JSON.parse(r.ai ?? "null") ?? {};
      v = { profile: j.profile ?? r.profile_id ?? undefined, model: modelKey(j.model), raw: typeof j.model === "string" ? j.model : undefined,
        recorded: typeof j.modelName === "string" ? j.modelName : undefined, shared: j.account?.key || j.account?.shared };
    } catch { v = { profile: r.profile_id ?? undefined }; }
    aiCache.set(r, v);
  }
  return v;
}

/**
 * Who brought a run about, from how it came in (`trigger.via`, who) and what it is (scene):
 * - `self`: the owner or a member, in a conversation or by their own action, and what that started (a delegation, its review);
 * - `others`: someone who is not a user — a guest asking the bot, 有人找你, a colleague speaking in a chat the assistant is in;
 * - `background`: omem's own work — schedules, rules, flows, other devices, follow-ups and patrols (提醒与跟进), upkeep;
 * - `unknown`: an older run that kept no trigger and is not upkeep.
 */
export function originOf(r: RunRow): "self" | "others" | "background" | "unknown" {
  if (r.via === "guest" || r.via === "mention" || r.kind === "guest" || r.kind === "mention") return "others";
  const scene = sceneOf(r);
  if (scene === "整理（后台）" || scene === "提醒与跟进") return "background";
  if (r.via === "chat" || r.via === "member") return !r.trigger_by || r.trigger_by.startsWith("user:") ? "self" : "others";
  if (r.via) return "background";
  return r.trigger_by?.startsWith("user:") ? "self" : "unknown";
}
export const ORIGIN_LABELS: Record<ReturnType<typeof originOf>, string> = { self: "本人或成员发起", others: "访客和有人找你", background: "后台", unknown: "没记下" };

/** Names a person reads, never raw ids: backends by their profile's name, models by `modelDisplayName`. */
export type Names = { backend(id: string | undefined): string; backendHint(id: string | undefined): string; model(key: string | undefined): string | Promise<string>; person(key: string): string | Promise<string> };
const RAW_MODEL = /^(\d{6,}|ep-[\w-]+)$/i;
function names(app: App, runs: RunRow[]): Names {
  let profiles: ReturnType<typeof allProfiles> | null = null;
  const profile = (id: string) => (profiles ??= allProfiles(app.config)).find(p => p.id === id);
  // The first name a model is known by: the helper's, else one a run kept when it ran, never a bare number or endpoint.
  const models = new Map<string, string>();
  const shown = new Map<string, string>();
  const model = async (key: string | undefined) => {
    if (!key) return UNKNOWN;
    let name = shown.get(key);
    if (name !== undefined) return name;
    if (!models.size) for (const r of runs) { const a = aiOf(r); if (a.model && !models.has(a.model)) models.set(a.model, a.raw ?? a.model); }
    const raw = models.get(key) ?? key;
    name = await modelDisplayName(raw);
    if (RAW_MODEL.test(name) || !name) {
      const kept = runs.map(aiOf).find(a => a.model === key && a.recorded && !RAW_MODEL.test(a.recorded))?.recorded;
      name = kept ?? `未认出的模型（尾号 ${key.slice(-4)}）`;
    }
    shown.set(key, name);
    return name;
  };
  const people = new Map<string, string>();
  return {
    backend: id => id ? profile(id)?.name ?? id : UNKNOWN,
    backendHint: id => {
      const p = id ? profile(id) : undefined;
      if (!p) return "";
      if (p.peer) return "另一台设备";
      if (p.keyRef) return "API key";
      return ({ acp: "ACP", "claude-cli": "命令行", "codex-cli": "命令行", doubao: "豆包云端", "doubao-cli": "豆包命令行" } as Record<string, string>)[p.transport] ?? "";
    },
    model,
    person: async key => { let n = people.get(key); if (n === undefined) people.set(key, n = await personName(app, key)); return n; },
  };
}
export const UNKNOWN = "没记下";

/** Who started a run, in words: you, a member by name; someone from a channel by the channel and the end of their id. */
export async function personName(app: App, key: string) {
  if (key === "user:owner") return "你";
  if (key.startsWith("user:")) return userName(app, key.slice(5));
  const at = key.indexOf(":");
  if (at <= 0) return key;
  // Feishu people by the name (and email) seen there, whoever looks (docs/v2/loops/reply-sweep.md).
  if (["lark", "bot", "name"].includes(key.slice(0, at))) { const a = await askerOf(app, key); return a.kind === "owner" ? "你" : a.name; }
  return `${({ web: "网页", mcp: "外部 Agent" } as Record<string, string>)[key.slice(0, at)] ?? key.slice(0, at)}用户 …${key.slice(at + 1).slice(-4)}`;
}

export function matchesFilters(f: Normal, r: RunRow) {
  return (!f.space || r.space_id === f.space) && (!f.by || r.trigger_by === f.by) && (!f.bot || r.bot === f.bot)
    && (!f.scene || sceneOf(r) === f.scene) && (!f.profile || r.spec === f.profile || r.roles?.split("|").includes(f.profile))
    && (!f.model || aiOf(r).model === modelKey(f.model)) && (!f.backend || aiOf(r).profile === f.backend)
    && (!f.origin || originOf(r) === f.origin) && (!f.chat || r.place === f.chat);
}
async function readRunsById<T>(c: Pick<Ctx, "app" | "runFilter">, missing: string[], columns: "id" | typeof RUN_COLUMNS, take: (row: T) => void) {
  for (let i = 0; i < missing.length; i += 500) {
    const ids = missing.slice(i, i + 500);
    for (const r of await all<T>(c.app.db, `select ${columns} from runs where id in (${ids.map(() => "?").join(",")}) and ${c.runFilter.sql}`, ...ids, ...c.runFilter.params)) take(r);
  }
}

/** 记录写下时，关联的运行可能在所选日期之前就已启动。 */
export async function runsById(c: Pick<Ctx, "app" | "runFilter">, missing: string[]) {
  const extra = new Map<string, RunRow>();
  await readRunsById<RunRow>(c, missing, RUN_COLUMNS, r => extra.set(r.id, r));
  return extra;
}

/** 只核对可见范围时，不解析运行的输入、输出和触发信息。 */
export async function visibleRunIds(app: App, audience: RunAudience, ids: string[]) {
  const result = new Set<string>();
  await readRunsById<{ id: string }>({ app, runFilter: visibleRuns(audience) }, [...new Set(ids)], "id", r => result.add(r.id));
  return result;
}

export async function insightAccess(app: App, viewer: string) {
  return { allowed: await accessibleSpaces(app, viewer), audience: await runAudience(app, viewer) };
}

export async function context(app: App, viewer: string, f: Normal, access?: Awaited<ReturnType<typeof insightAccess>>): Promise<Ctx> {
  const owner = viewer === OWNER;
  const { allowed, audience } = access ?? await insightAccess(app, viewer);
  if (f.space && allowed !== null && !allowed.includes(f.space)) throw new HttpError(403, "没有这个空间的阅读权限");
  const runFilter = visibleRuns(audience);
  // Even an owner who cannot open members' private spaces may not get records from mixed-scope runs.
  // Members' detailed reports are narrower still: only the runs for them or visibly started by them.
  if (!owner) {
    runFilter.sql += " and (runs.user_id=? or (runs.trigger_by=? and runs.space_id is not null))";
    runFilter.params.push(viewer, `user:${viewer}`);
  }
  const base = await all<RunRow>(app.db, `${DAILY_SQL} and ${runFilter.sql}`, f.start, f.end, ...runFilter.params);
  const runs = base.filter(r => matchesFilters(f, r));
  return { app, viewer, owner, canReadAllRuns: !audience, f, runs, base, ids: new Set(runs.map(r => r.id)), records: new Map(), audience, runFilter, names: names(app, base),
    link: key => `#/insights?${queryString(f)}&detail=${encodeURIComponent(key)}` };
}

export const RUN_STATUS: Record<string, string> = { done: "做完", failed: "失败", cancelled: "取消", running: "进行中", queued: "排队中" };
const runReferences = new WeakMap<RunRow, RecordRef>();
export const refRun = (r: RunRow): RecordRef => {
  let ref = runReferences.get(r);
  if (!ref) { ref = { id: r.id, label: `${sceneOf(r)} · ${RUN_STATUS[r.status] ?? r.status}`, at: r.created_at, link: `#/runs/${r.id}` }; runReferences.set(r, ref); }
  return ref;
};
export const refs = (rs: RunRow[]) => rs.map(refRun);
export function metric(c: Ctx, key: string, label: string, value: number | null, records: RecordRef[], unit?: string, note?: string, cell?: Metric["cell"]): Metric {
  c.records.set(key, records);
  return { key, label, value, link: c.link(key), ...(unit ? { unit } : {}), ...(note ? { note } : {}), ...(cell ? { cell } : {}) };
}
export const percent = (xs: number[], p: number) => xs.length ? round([...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * p) - 1)]) : null;
export const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); return a.length ? round((a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2) : null; };
export const usageRuns = (c: Ctx) => c.runs.filter(r => c.f.housekeeping || sceneOf(r) !== "整理（后台）");
export async function grouped(c: Ctx, s: Section, key: string, label: string, rows: RunRow[], by: (r: RunRow) => string, top?: number, name?: (k: string) => string | Promise<string>) {
  const groups = new Map<string, RunRow[]>();
  for (const r of rows) { const k = by(r); const g = groups.get(k) ?? []; g.push(r); groups.set(k, g); }
  const sorted = [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, top);
  const named = await seqMap(sorted, async ([k]) => await name?.(k) ?? k);
  const points = sorted.map(([k, rs], i) => { const n = named[i]; return metric(c, `${key}:${k}`, `${label} · ${n}`, rs.length, refs(rs), undefined, undefined, { table: label, row: n, col: "次数" }); });
  s.metrics.push(...points);
  const plotted = sorted.slice(0, 12);
  if (plotted.length) s.charts.push({ title: `${label}${sorted.length > 12 ? "（前 12 项，全部见指标）" : ""}`, kind: "hbar", labels: named.slice(0, 12), series: [{ name: "运行", values: plotted.map(x => x[1].length) }], points: points.slice(0, 12) });
}

/** The choices of the shared filters, from the runs the viewer may see in the period (before the run filters). */
export async function filterChoices(c: Ctx) {
  const unique = (xs: (string | null | undefined)[]) => [...new Set(xs.filter((s): s is string => !!s))].sort();
  const people = unique(c.base.map(r => r.trigger_by));
  const byBackend = new Map<string, Set<string>>();
  for (const r of c.base) { const a = aiOf(r); if (a.model) { const s = byBackend.get(a.model) ?? new Set<string>(); if (a.profile) s.add(a.profile); byBackend.set(a.model, s); } }
  const backends: FilterChoice[] = unique(c.base.map(r => aiOf(r).profile)).map(id => ({ value: id, label: c.names.backend(id), ...(c.names.backendHint(id) ? { hint: c.names.backendHint(id) } : {}) }))
    .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  const modelChoices = (await seqMap([...byBackend], async ([key, bs]) => ({ value: key, label: await c.names.model(key), backends: [...bs].sort(), hint: [...bs].map(b => c.names.backend(b)).join("、") })))
    .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  const present = new Set(c.base.map(originOf));
  return {
    spaces: unique(c.base.map(r => r.space_id)), people, peopleNames: Object.fromEntries(await seqMap(people, async k => [k, await c.names.person(k)])),
    profiles: unique(c.base.flatMap(r => [r.spec, ...(r.roles ?? "").split("|")])), models: [...byBackend.keys()].sort(),
    bots: unique(c.base.map(r => r.bot)), chats: unique(c.base.map(r => r.place)),
    backends, modelChoices, origins: (Object.keys(ORIGIN_LABELS) as (keyof typeof ORIGIN_LABELS)[]).filter(o => present.has(o)).map(o => ({ value: o, label: ORIGIN_LABELS[o] })),
  };
}
