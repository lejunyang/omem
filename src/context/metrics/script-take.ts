import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { HttpError, json, localStamp, now, sameJson, sha256, truncate } from "../../core/util.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { wakeScripts, type ScriptArgs, type ScriptRun } from "../../kernel/runs/script-watch.ts";
import { metricAccount } from "./account.ts";
import { current } from "./basis.ts";
import { COLLECTED, defineMetric, describeChange, dimsKey, dimsText, getMetric, recordPoints, type Metric, type MetricBy, type MetricInput } from "./metrics.ts";

/**
 * A metric taken by a saved script (docs/v2/context/script-metrics.md): the host runs a read-only script of
 * the owner's 预查库 on time and writes what it prints; no model is asked while that works. The script is
 * given the days it should cover (`from`, `to` in its args), a little before the newest point and back to
 * a day that is missing, so a missed day is filled the next time and a late correction overwrites.
 *
 * What is not a number is never one: a run that failed, an output that does not read, other dimensions
 * than before, figures that disagree with the ones already there, or a source that stopped giving new
 * days is a `trouble`, and an agent is asked once per trouble (agent-collection.ts). A figure past its
 * threshold is a `jump`: an agent looks at it before the owner hears of it, unless they want it plain.
 */
export const onChangeKinds = ["look", "tell"] as const;
export const metricScriptSchema = z.object({
  name: z.string().trim().min(1).max(40).describe("预查库里的脚本名；刚用 propose_probe 提、本人还没保存的也行"),
  args: z.record(z.string().min(1).max(60), z.union([z.string().max(2000), z.number(), z.boolean()])).optional().describe("交给脚本的参数，几个指标可以共用一个脚本"),
  after: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "写成 09:00 这样").optional().describe("每天几点以后取，默认 09:00；前一天的数出得晚就往后写"),
  on_change: z.enum(onChangeKinds).optional().describe("数超过门槛时：look 先叫 AI 看一眼再决定要不要告诉本人（默认），tell 直接告诉本人"),
});
export type MetricScript = { name: string; args?: ScriptArgs; after?: string; on_change?: (typeof onChangeKinds)[number] };

export type TroubleKind = "run" | "output" | "dims" | "differs" | "stale" | "gone";
export type Trouble = { kind: TroubleKind; text: string; sig: string; at: string };
export type Take = {
  at: string; ok: boolean; runId?: string; from: string; to: string;
  /** Points written, of them new ones and changed ones. */
  points?: number; added?: number; changed?: number;
  /** Days asked for that have no number. */
  missing?: string[];
  text?: string;
};
/** How the takes of one script went, kept with the metric (`settings.take`); gone when it gets another script. */
export type TakeState = {
  since: string;
  /** The saved version of the script whose numbers were held against the ones there were. */
  version?: string;
  /** The version the last take ran: other code is tried at once. */
  tried?: string;
  dims?: string[];
  fails: number;
  trouble?: Trouble;
  /** The last run asked to see to it, and whether the owner has been told that it still stands. */
  asked?: { sig: string; kind: TroubleKind; runId: string; at: string; told?: boolean };
  jump?: { lines: string[]; at: string; runId?: string };
  recent: Take[];
};

export const AFTER_DEFAULT = "09:00";
const DAY = 86400_000, HOUR = 3600_000;
const RECENT = 12;
const OUTPUT_LIMIT = 1_000_000, POINTS_LIMIT = 5000;
/** Tries in a row before an agent is asked about a script that did not run: a network that is back in an hour needs nobody. */
export const TRIES = 3;
const RETRY = 20 * 60_000, LATE = 3 * HOUR, BROKEN = 6 * HOUR;
/** No new day for this long, while the script runs well, is a source that stopped. */
const STALE: Record<string, number> = { hourly: 6 * HOUR, daily: 3 * DAY, weekly: 21 * DAY };

const local = (app: App, ms: number) => localStamp(ms, app.config.timezone);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const byDay = (m: Pick<Metric, "schedule">) => m.schedule !== "hourly";
/** Points of one day (or hour) are the same point however their time was written. */
const slot = (m: Pick<Metric, "schedule">, at: string) => at.slice(0, byDay(m) ? 10 : 13);

export const fresh = (at: string): TakeState => ({ since: at, fails: 0, recent: [] });

/** Whether the script can take it now: saved in the library, and the metric is the owner's to take (it runs with their logins). */
export async function scriptVersion(app: App, m: Metric): Promise<string | null> {
  const account = m.script && await metricAccount(app, m);
  return account && await isOwner(app, account) ? await wakeScripts()?.version(app, m.script!.name) ?? null : null;
}

// ------------------------------------------------------------------ what to ask for, and when

export type Window = { from: string; to: string };

/** The days (or hours) a take asks for: whole days up to yesterday, from two before the newest one or from the first missing in two weeks. */
export async function takeWindow(app: App, m: Metric, at: number, whole = false): Promise<Window> {
  const newest = m.id ? (await one<{ at: string | null }>(app.db, "select max(at) at from metric_points where metric_id = ?", m.id))?.at ?? null : null;
  if (!byDay(m)) {
    const start = newest && !whole ? Math.max(Date.parse(newest) - 3 * HOUR, at - 7 * DAY) : at - 2 * DAY;
    return { from: new Date(Math.min(start, at - HOUR)).toISOString(), to: new Date(at).toISOString() };
  }
  const to = addDays(local(app, at).slice(0, 10), -1), first = addDays(to, m.schedule === "weekly" ? -55 : -13);
  if (!newest || whole) return { from: first, to };
  if (m.schedule === "weekly") return { from: min(first, addDays(newest.slice(0, 10), -14)), to };
  const gap = (await missingDays(app, m, { from: first, to }))[0];
  const from = min(addDays(newest.slice(0, 10), -2), gap ?? to);
  return { from: from < addDays(to, -89) ? addDays(to, -89) : min(from, to), to };
}
const min = (a: string, b: string) => (a < b ? a : b);

/** Days of the window without any point, after the first one there is: before it the metric was not taken, or measured something else. */
async function missingDays(app: App, m: Metric, w: Window): Promise<string[]> {
  const have = new Set((await all<{ d: string }>(app.db, "select distinct substr(at,1,10) d from metric_points where metric_id = ? and at >= ?", m.id, w.from)).map((r) => r.d));
  const oldest = (await one<{ d: string | null }>(app.db, "select min(at) d from metric_points where metric_id = ?", m.id))?.d?.slice(0, 10);
  const first = oldest && [oldest, m.changedBasis?.at(-1)?.day ?? ""].sort()[1], out: string[] = [];
  if (first) for (let d = w.from > first ? w.from : first; d <= w.to; d = addDays(d, 1)) if (!have.has(d)) out.push(d);
  return out;
}

/** When the next take is due, in ms: a script (or code) not tried yet is now; a failed one soon, then every few hours; a day that is not out yet every three hours. */
export async function scriptDue(app: App, m: Metric): Promise<number> {
  if (!m.lastAttemptAt || !m.take?.tried || m.take.tried !== await scriptVersion(app, m)) return 0;
  const last = Date.parse(m.lastAttemptAt), { trouble, fails } = m.take;
  if (m.schedule === "hourly") return last + (trouble && fails < TRIES ? RETRY : HOUR - 5 * 60_000);
  if (trouble) return last + (trouble.kind === "run" && fails < TRIES ? RETRY : BROKEN);
  const after = m.script?.after ?? AFTER_DEFAULT;
  /** The first moment from `ms` on that is past the hour of day it is taken at. */
  const open = (ms: number) => {
    if (local(app, ms).slice(11, 16) >= after) return ms;
    const [h, min] = after.split(":").map(Number), [nh, nm] = local(app, ms).slice(11, 16).split(":").map(Number);
    return ms + ((h - nh) * 60 + min - nm) * 60_000;
  };
  if (m.schedule === "weekly") return open(last + 7 * DAY - 12 * HOUR);
  const newest = (await one<{ at: string | null }>(app.db, "select max(at) at from metric_points where metric_id = ?", m.id))?.at?.slice(0, 10);
  if (!newest || newest < addDays(local(app, last).slice(0, 10), -1)) return open(last + LATE);
  // The same hour of the next day: past midnight first, then its hour.
  const [h, mi] = local(app, last).slice(11, 16).split(":").map(Number);
  return open(last + DAY - (h * 60 + mi) * 60_000);
}

// ------------------------------------------------------------------ reading what it printed

const pointSchema = z.strictObject({
  at: z.union([z.iso.datetime({ offset: true, local: true }), z.iso.date()], "at 要是日期或 ISO 时间").optional(),
  value: z.number("value 要是数字，没有数就写 null 或不列这一条").nullable(),
  dims: z.record(z.string().min(1).max(120), z.string("维度的值要是文字").max(500)).optional(),
  note: z.string().max(300).optional(),
});
const outputSchema = z.union([z.array(pointSchema).max(POINTS_LIMIT), z.strictObject({ points: z.array(pointSchema).max(POINTS_LIMIT) })]);
export type ScriptPoint = { at: string; value: number; dims?: Record<string, string>; note?: string };
type Read = { points: ScriptPoint[]; dims: string[] } | { trouble: { kind: TroubleKind; text: string } };

/** Which dimensions its points are split by, one entry per combination ("" for a total). */
const splits = (points: { dims?: Record<string, string> }[]) => [...new Set(points.map((p) => Object.keys(p.dims ?? {}).sort().join("、")))].sort();
const splitText = (s: string[]) => s.map((x) => x || "不分").join("；");

/** The points in an output, or what is wrong with it. A value that is null is a day without a number, not a 0. */
export function readOutput(m: Metric, output: string, w: Window, at: number): Read {
  const bad = (text: string): Read => ({ trouble: { kind: "output", text } });
  if (output.length >= OUTPUT_LIMIT - 1000) return bad("输出太长（超过一百万字），缩小范围或先汇总");
  let raw: unknown;
  try { raw = JSON.parse(output); } catch { return bad(`输出不是 JSON：${truncate(output.replace(/\s+/g, " "), 200) || "（没有输出）"}`); }
  const parsed = outputSchema.safeParse(raw);
  if (!parsed.success) {
    // Of a union's two ways to read it, the one that got further says what is wrong.
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? (raw as { points?: unknown }).points : undefined;
    if (!Array.isArray(list)) return bad("输出要是一个数组，或者 {points: […]}，每一条写 at、value 和 dims");
    if (list.length > POINTS_LIMIT) return bad(`一次给了 ${list.length} 条，最多 ${POINTS_LIMIT}`);
    const i = list.findIndex((x) => !pointSchema.safeParse(x).success), why = pointSchema.safeParse(list[i]).error?.issues[0];
    return bad(i < 0 ? "输出里有不认识的字段，只要 points" : `第 ${i + 1} 条不对：${why?.path.join(".") ?? ""} ${why?.message ?? ""}（${truncate(JSON.stringify(list[i]) ?? "", 160)}）`);
  }
  const points: ScriptPoint[] = [], seen = new Set<string>();
  for (const p of Array.isArray(parsed.data) ? parsed.data : parsed.data.points) {
    if (p.value === null) continue;
    const t = p.at ?? new Date(at).toISOString();
    if (Date.parse(t) > at + DAY) return bad(`${t} 还没到，不该有数`);
    // Older than asked for: a script that always prints a year of history does not rewrite it every day.
    if (slot(m, t) < slot(m, w.from)) continue;
    const key = `${slot(m, t)}|${dimsKey(p.dims)}`;
    if (seen.has(key)) return bad(`${t} ${dimsText(p.dims ?? {})}出现了两次`);
    seen.add(key);
    points.push({ at: t, value: p.value, ...(p.dims ? { dims: p.dims } : {}), ...(p.note ? { note: p.note } : {}) });
  }
  return { points, dims: splits(points) };
}

/** The numbers there are for the window, by day and dimensions, of what it measures now. */
async function known(app: App, m: Metric, w: Window) {
  const rows = m.id ? await all<{ at: string; value: number; dims: string }>(app.db, "select at, value, dims from metric_points where metric_id = ? and at >= ? order by at", m.id, w.from) : [];
  return new Map(rows.filter((r) => current(m, r.at)).map((r) => [`${slot(m, r.at)}|${r.dims}`, { ...r, dims: json<Record<string, string>>(r.dims, {}) }]));
}

/**
 * The first numbers of a script (or of its changed code) against the ones already there: split another
 * way, or more than a third of the settled days off by over 5%, and it measures something else.
 */
async function against(app: App, m: Metric, points: ScriptPoint[], dims: string[], w: Window): Promise<{ kind: TroubleKind; text: string } | null> {
  const before = await known(app, m, w);
  if (!points.length || !before.size) return null;
  const was = m.take?.dims ?? splits([...before.values()]);
  if (!sameJson(was, dims)) return { kind: "dims", text: `脚本给的数按「${splitText(dims)}」分，原来的按「${splitText(was)}」分` };
  const settled = byDay(m) ? addDays(w.to, -1) : new Date(Date.parse(w.to) - 3 * HOUR).toISOString();
  const pairs = points.flatMap((p) => {
    const old = slot(m, p.at) < slot(m, settled) ? before.get(`${slot(m, p.at)}|${dimsKey(p.dims)}`) : undefined;
    return old ? [{ p, old: old.value }] : [];
  });
  const off = pairs.filter(({ p, old }) => Math.abs(p.value - old) > Math.max(Math.abs(old), Math.abs(p.value)) * 0.05);
  if (off.length * 3 <= pairs.length) return null;
  return { kind: "differs", text: `和已有的数对不上，${pairs.length} 个里有 ${off.length} 个差 5% 以上：${off.slice(-3).map(({ p, old }) => `${slot(m, p.at)} ${dimsText(p.dims ?? {})}原来 ${old}${m.unit}，脚本给 ${p.value}${m.unit}`).join("；")}` };
}

// ------------------------------------------------------------------ one take

type Outcome = { window: Window; run: ScriptRun & { runId?: string }; version: string } & ({ points: ScriptPoint[]; dims: string[] } | { trouble: { kind: TroubleKind; text: string } });

async function runScript(app: App, m: Metric, version: string, at: number, o: { parentId: string | null; userId: string; accept?: boolean }): Promise<Outcome> {
  const checked = m.take?.version === version;
  const window = await takeWindow(app, m, at, !checked);
  let r: Outcome["run"];
  try {
    r = await wakeScripts()!.tryOnce(app, m.script!.name, { ...m.script!.args, ...window }, { parentId: o.parentId, spaceId: m.spaceId, userId: o.userId, title: `取指标「${m.name}」`, via: "metric", outputLimit: OUTPUT_LIMIT });
  } catch (e) {
    r = { ok: false, output: "", error: (e as Error).message, ms: 0 };
  }
  const base = { window, run: r, version };
  if (!r.ok) return { ...base, trouble: { kind: "run", text: r.error ?? "没有跑成" } };
  const read = readOutput(m, r.output, window, at);
  if ("trouble" in read) return { ...base, ...read };
  const wrong = o.accept ? null
    : !checked ? await against(app, m, read.points, read.dims, window)
    : read.points.length && m.take?.dims && !sameJson(m.take.dims, read.dims) ? { kind: "dims" as const, text: `数的分法变了：原来按「${splitText(m.take.dims)}」，现在按「${splitText(read.dims)}」` }
    : null;
  return wrong ? { ...base, trouble: wrong } : { ...base, ...read };
}

/** Which points are new or different: the same figures written again are neither. Days written another way keep the time they have. */
async function sorted(app: App, m: Metric, points: ScriptPoint[], w: Window) {
  const before = await known(app, m, w);
  let added = 0, changed = 0;
  const keyed = points.map((p) => {
    const old = before.get(`${slot(m, p.at)}|${dimsKey(p.dims)}`);
    if (!old) added++;
    else if (old.value !== p.value) changed++;
    return old ? { ...p, at: old.at } : p;
  });
  return { points: keyed, added, changed };
}

const signature = (kind: TroubleKind, version: string, text: string) => sha256(`${kind}|${version}|${kind === "run" || kind === "output" ? text.replace(/\d+/g, "0").slice(0, 200) : ""}`).slice(0, 12);

/** Change the state kept with the metric, as it is now. `at`: this was a take; `lastError` is what the pages and the tools already show. */
export async function changeTake(app: App, id: string, change: (s: TakeState) => TakeState, at?: string) {
  await tx(app.db, async () => {
    const settings = json<{ take?: TakeState }>((await one<{ settings: string }>(app.db, "select settings from metrics where id = ?", id))?.settings ?? "", {});
    const take = change(settings.take ?? fresh(at ?? now()));
    const seen = at ? { lastAttemptAt: at, lastError: take.trouble?.text, lastErrorAt: take.trouble ? at : undefined } : {};
    await run(app.db, "update metrics set settings = ?, updated_at = ? where id = ?", JSON.stringify({ ...settings, ...seen, take }), now(), id);
  });
}

/** The trouble as kept: `at` is when this kind of it began. */
const troubled = (s: TakeState, t: { kind: TroubleKind; text: string }, version: string, at: string): Trouble =>
  ({ kind: t.kind, text: truncate(t.text, 400), sig: signature(t.kind, version, t.text), at: s.trouble?.kind === t.kind ? s.trouble.at : at });

/** What came of one run of the script, written: the points, how it went, and what has to be seen to. */
async function keep(app: App, m: Metric, o: Outcome, at: number, tell: boolean) {
  const iso = new Date(at).toISOString(), was = m.take ?? fresh(iso);
  const entry: Take = { at: iso, ok: !("trouble" in o), ...(o.run.runId ? { runId: o.run.runId } : {}), ...o.window };
  const state: Partial<TakeState> = { tried: o.version };
  let changes: Awaited<ReturnType<typeof recordPoints>> = [];
  let trouble = "trouble" in o ? o.trouble : null;
  if ("points" in o) {
    // A day from before it measured something else keeps the figure it has.
    const { points, added, changed } = await sorted(app, m, o.points.filter((p) => current(m, p.at)), o.window);
    // A look first: what happened goes on the timeline now, the owner hears of it from the look.
    if (points.length) changes = await recordPoints(app, m.id, points, o.run.runId ?? null, { tell: !tell ? "none" : m.script?.on_change === "tell" ? "owner" : "timeline" });
    const missing = m.schedule === "daily" ? await missingDays(app, m, o.window) : [];
    Object.assign(entry, { points: points.length, added, changed, ...(missing.length ? { missing } : {}) });
    Object.assign(state, { version: o.version, ...(o.points.length ? { dims: o.dims } : {}) });
    const newest = (await one<{ at: string | null }>(app.db, "select max(at) at from metric_points where metric_id = ?", m.id))?.at;
    const quiet = at - Math.max(Date.parse(newest ?? was.since), Date.parse(was.since));
    if (quiet > STALE[m.schedule] + (byDay(m) ? DAY : 0)) trouble = { kind: "stale", text: newest ? `脚本能跑，但 ${newest.slice(0, 10)} 以后一直没有新数` : "脚本能跑，但一直没有给过数" };
  }
  if (trouble) entry.text = truncate(trouble.text, 400);
  const jumped = changes.filter((c) => c.fresh && !c.ruled).map((c) => dimsText(c.dims) + describeChange(m, c.change));
  if (tell && jumped.length && m.status === "active" && m.script?.on_change !== "tell") state.jump = { lines: jumped.slice(0, 8), at: iso };
  await changeTake(app, m.id, (s) => ({
    ...s, ...state, recent: [...s.recent, entry].slice(-RECENT),
    ...(trouble ? { fails: s.fails + 1, trouble: troubled(s, trouble, o.version, iso) } : { fails: 0, trouble: undefined, asked: undefined }),
  }), iso);
  return { entry, changes };
}

/** Run the script of a metric now and write what it gives (the periodic take, and 现在取一次 on the page). */
export async function takeByScript(app: App, id: string, at = Date.now(), parentId: string | null = null): Promise<Take | null> {
  const m = await getMetric(app, id), version = m && await scriptVersion(app, m);
  if (!m || !version || !COLLECTED.includes(m.status) || m.schedule === "none") return null;
  const o = await runScript(app, m, version, at, { parentId, userId: (await metricAccount(app, m))! });
  // Changed, paused or dropped while the script ran: its numbers belong to what was.
  const still = await getMetric(app, id);
  if (!still || !COLLECTED.includes(still.status) || !sameJson(still.script, m.script) || still.spaceId !== m.spaceId || still.schedule !== m.schedule) return null;
  return (await keep(app, still, o, at, true)).entry;
}

/** A script that left the library, for a metric that has no other way to be taken. */
export async function scriptGone(app: App, m: Metric, at: number) {
  const iso = new Date(at).toISOString();
  await changeTake(app, m.id, (s) => ({ ...s, fails: s.fails + 1, trouble: troubled(s, { kind: "gone", text: `预查库里没有脚本「${m.script!.name}」了` }, "", iso) }), iso);
}

// ------------------------------------------------------------------ giving a metric its script

export type SaveMetric = Omit<MetricInput, "newBasis"> & { acceptDiff?: boolean; basisChanged?: boolean };

/**
 * Define or change a metric; with a script, the script runs once first, and nothing is saved when it
 * gives nothing that reads or numbers that disagree with the ones there are. Nor is another unit over figures
 * of the old one. Whoever is saving says which it is: `acceptDiff`, the figures there are were wrong and the script's
 * replace them (or only the unit's name was); `basisChanged`, it measures something else from now on, and the older
 * figures stay as they are, apart (basis.ts). A script the owner has on a card is taken as it is and starts when they save it.
 */
export async function saveMetric(app: App, input: SaveMetric, by: MetricBy & { userId: string }): Promise<{ metric: Metric; note: string }> {
  const { acceptDiff, basisChanged, ...asked } = input, settled = acceptDiff || basisChanged;
  const prev = await getMetric(app, input.id ?? input.name);
  const unit = prev?.lastAt && prev.unit && input.unit !== undefined && input.unit.trim() !== prev.unit ? prev.unit : undefined;
  const rest: MetricInput = { ...asked, ...(basisChanged ? { newBasis: unit ? `以前的单位是「${unit}」` : "以前是另一种算法" } : {}) };
  /** Saved without new figures to hold against the old ones: another unit has to be explained by whoever changes it. */
  const define = async () => {
    if (unit && !settled) throw new HttpError(409, `单位从「${unit}」改成「${input.unit!.trim()}」，已经有的数还是原来的单位。弄清是只改了写法、数还是那些，还是口径变了`);
    const metric = await defineMetric(app, rest, by), begun = basisChanged && metric.changedBasis?.at(-1);
    return { metric, begun: begun ? `口径从 ${begun.day} 起算新的：以前的数留着，不和以后的比，新的从第二个数起才有得比。` : "" };
  };
  if (!input.script || (prev && !settled && !prev.take?.trouble && sameJson(prev.script, input.script))) {
    const { metric, begun } = await define();
    return { metric, note: begun };
  }
  if (!await isOwner(app, by.userId)) throw new HttpError(403, "脚本在这台机器上以本人的登录执行，只有本人的指标能用脚本取");
  const lib = wakeScripts();
  if (!lib) throw new HttpError(400, "这里没有预查库，不能用脚本取数");
  const name = input.script.name, version = await lib.version(app, name);
  if (!version) {
    if (!await lib.proposed(app, name)) {
      const list = await lib.list(app);
      throw new HttpError(404, `预查库里没有「${name}」。${list.length ? `现有的：\n${list.map((p) => `- ${p.name}：${p.description}`).join("\n")}` : "库里还没有脚本，先用 propose_probe 提一个。"}`);
    }
    const { metric, begun } = await define();
    return { metric, note: `脚本「${name}」等本人保存，保存以后开始用它取数${metric.query ? "，在那之前还是按查法取" : ""}。${begun}` };
  }
  const schedule = input.schedule ?? prev?.schedule ?? "none";
  if (schedule === "none") throw new HttpError(400, "用脚本取数要写多久取一次（schedule）：hourly、daily 或 weekly");
  const at = Date.now();
  const draft = { ...prev, id: prev?.id ?? "", name: input.name, unit: input.unit ?? prev?.unit ?? "", schedule, script: input.script, spaceId: input.spaceId ?? prev?.spaceId ?? "personal", take: undefined } as Metric;
  const o = await runScript(app, draft, version, at, { parentId: by.runId ?? null, userId: by.userId, accept: settled });
  if ("trouble" in o) {
    const own = o.trouble.kind === "dims" || o.trouble.kind === "differs";
    throw new HttpError(own ? 409 : 400, `脚本「${name}」${own ? "" : "没取成，没有保存："}${o.trouble.text}${own ? "。先弄清哪边的口径对：脚本不对就改脚本；脚本才对的，确认以后已有的数会换成它的；两边都没算错、只是口径变了，以前的数留着，从现在起按新的算" : ""}`);
  }
  if (!o.points.length) throw new HttpError(400, `脚本「${name}」跑成了，但 ${o.window.from} 到 ${o.window.to} 一个数都没给，没有保存：看它有没有读参数 from、to`);
  // The script's figures are at hand here and agree with the older ones, or were said to be right: a unit alone asks nothing.
  const saved = await defineMetric(app, rest, by), begun = basisChanged && saved.changedBasis?.at(-1);
  const { entry } = await keep(app, saved, o, at, false);
  return { metric: (await getMetric(app, saved.id))!, note: `脚本「${name}」试跑通过，${begun ? `口径从 ${begun.day} 起算新的，以前的数留着，不和以后的比，新的从第二个数起才有得比` : takeText(entry)}。以后由宿主按时跑它取数，不用 AI。` };
}

/** One take in words, for the tool and the page. */
export function takeText(t: Take) {
  if (!t.ok || t.text) return t.text ?? "没取成";
  const parts = [t.added ? `新的 ${t.added} 条` : "", t.changed ? `改了 ${t.changed} 条` : ""].filter(Boolean).join("，");
  const short = (d: string) => d.slice(5, 16).replace("T", " ");
  return `${short(t.from)} 到 ${short(t.to)}：${parts || (t.points ? "和原来一样" : "没有新数")}${t.missing?.length ? `，还缺 ${t.missing.slice(0, 5).map(short).join("、")}${t.missing.length > 5 ? ` 等 ${t.missing.length} 天` : ""}` : ""}`;
}
