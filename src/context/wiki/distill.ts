import { queryTerms, terms } from "../search/tokenize.ts";
import { missScoutBudget } from "./miss-scout.ts";
import { queueMissLeads, missReadAccess, skipUnreadableMissLeads } from "./miss-leads.ts";
import type { App } from "../../core/app.ts";
import type { RoleName } from "../../core/config.ts";
import { all, one, run, tx, withinTx } from "../../core/db.ts";
import { hostAccount, requireSpaceJob, spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import { runReadScope, runSpaceLimit, runSubjects } from "../../kernel/identity/run-subjects.ts";
import { personalSpaceId } from "../../core/users.ts";
import { can, requirePerm } from "../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../kernel/identity/visibility.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { createRun, getRun, type Run, type RunContext } from "../../kernel/agent/run/runs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { wikiWritesItself } from "./auto-writing.ts";
import { generateWiki } from "./generate.ts";
import { pageExists, resolveSourceRef } from "./store.ts";
import { refsIn } from "./questions.ts";
import { heldPage } from "./outline/gate.ts";
import { plannerAI } from "./outline/planning.ts";
import { PAGE_WAITS, pagesWait } from "./outline/state.ts";
import { waitedOutAI } from "../../kernel/agent/prompt/ai-policy.ts";
import { DEMAND_DAYS, matchedQueryWords } from "./distill/demand.ts";
import { namedPage, putOff, readableRefs, taskCorrection, UNREADABLE_NOTE, type NominationKind, type NominationStatus, type NominationRow } from "./distill/nominations.ts";
import { slowNominations } from "./distill/page-sources.ts";
import { scoutTask, nominationText, rowsOf, pageTask, experienceTask, methodTask, fileTask, readSpacesFor, pageSpaces, dataTask, briefFor } from "./distill/tasks.ts";

export { NOMINATION_KINDS, type NominationKind, KIND_LABELS, type NominationStatus, STATUS_LABELS, type NominationRow, existingWrites, nominatorOf, type NominateInput, nominate, reviewCorrected, type Settlement, settleNominations, afterSweep } from "./distill/nominations.ts";
export { nominationText, backfillTask } from "./distill/tasks.ts";

const METHOD_TOOLS = ["list_skills", "read_skill", "save_skill"];
const NO_METHOD_TOOLS = ["list_skills", "save_skill"];

const DAY = 86400_000;
/** One batch: so many nominations of one space and one sort (pages and experiences), or data lookups. */
export const BATCH = 10;
export const DATA_BATCH = 25;
/** A sort of a space is written once it has this many waiting, or its oldest has waited this long. */
const READY = 3;
export const WAIT_MS = 2 * DAY;
/** Writing runs a day on one account's quota (each batch is one; a page batch also queues its checked page writes). */
export const RUNS_PER_DAY = 8;
/** So many batches at once, each of another account. */
export const WRITING_PARALLEL = 3;
/** 这些上限现在都能在设置里改（config.wiki.distill），上面的常量只是默认值。 */
const limits = (app: App) => app.config.wiki.distill;
const scoutLimit = (app: App, s: Scout) => ({ batch: s.batch, perDay: s.perDay, parallel: s.parallel, ...(limits(app).scouts as Record<string, Partial<Pick<Scout, "batch" | "perDay" | "parallel">> | undefined>)[s.kind] });
/** A nomination left without a word, or whose page did not get written, goes back once; after that it waits for its material to change. */
const MAX_TRIES = 2;

const groupOf = (kind: NominationKind) => (kind === "case" || kind === "knowledge" ? "page" : kind);

// ---------------------------------------------------------------- what was there before this existed

/**
 * What was there before nominating existed is a one-time job of its own size (hundreds of recorded
 * lookups and judged tasks, days of writing runs, work files leaving search): it starts when the owner
 * says so, part by part, having seen what it comes to (`backlogEstimate`). Until then only what is new
 * since this first ran is nominated. `lookups`: recorded data lookups; `tasks`:
 * tasks the sweep judged earlier (the backfill); `files`: filing the work files already there.
 */
export const BACKLOG_PARTS = ["lookups", "tasks", "files"] as const;
export type BacklogPart = (typeof BACKLOG_PARTS)[number];
const BACKLOG_KEY = "distill_backlog";
const SINCE_KEY = "distill_since";
const kv = (app: App, key: string) => one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value;
/** When nominating first ran here: what is older is the backlog. */
export function distillSince(app: App) {
  const v = kv(app, SINCE_KEY);
  if (v) return v;
  const at = now();
  run(app.db, "insert or ignore into kv(key, value) values(?, ?)", SINCE_KEY, at);
  return kv(app, SINCE_KEY) ?? at;
}
export function backlogParts(app: App): Partial<Record<BacklogPart, string>> {
  return json<Partial<Record<BacklogPart, string>>>(kv(app, BACKLOG_KEY), {});
}
/** While the wiki module is off no part counts as started: the patrol files no work records and the sweep backfills no tasks. */
export const backlogStarted = (app: App, part: BacklogPart) => moduleEnabled("wiki") && !!backlogParts(app)[part];
export function startBacklog(app: App, parts: BacklogPart[]) {
  const at = now();
  return withinTx(app.db, () => {
    const next = { ...Object.fromEntries(parts.map((p) => [p, at])), ...backlogParts(app) };
    run(app.db, "insert or replace into kv(key, value) values(?, ?)", BACKLOG_KEY, JSON.stringify(next));
    return next;
  });
}
/** What each part of the backlog comes to, for the owner to see before starting it. */
export async function backlogEstimate(app: App) {
  const since = distillSince(app);
  const n = (sql: string, ...args: (string | number)[]) => one<{ n: number }>(app.db, sql, ...args)?.n ?? 0;
  // Before the owner starts it: what would become leads; after: the leads still waiting for the check.
  const lookups = backlogStarted(app, "lookups") ? n("select count(*) n from distill_leads where outcome is null and kind in ('query','finding')")
    : n("select count(*) n from data_queries q where q.at < ? and not exists(select 1 from distill_nominations d where d.query_id = q.id)", since);
  const tasks = n("select count(*) n from reply_tasks where nominated_at is null and rounds > 0");
  const { fileWorkRecords } = await import("../sources/work.ts");
  return {
    since, started: backlogParts(app),
    lookups: { waiting: lookups, batches: Math.ceil(lookups / scoutLimit(app, SCOUTS[0]).batch) },
    tasks: { waiting: tasks, runs: Math.ceil(tasks / limits(app).backfill.batch), days: limits(app).backfill.runsPerDay ? Math.ceil(tasks / limits(app).backfill.batch / limits(app).backfill.runsPerDay) : null },
    files: fileWorkRecords(app),
    writingRunsPerDay: limits(app).writing.runsPerDay,
  };
}

// ---------------------------------------------------------------- leads the lead check looks into

/**
 * The two checks: data leads (lookups and definitions found) and the work files already there. Each takes
 * so many leads of one space a run, so many runs a day, and runs side by side up to `parallel` while its
 * AI has room.
 */
type Scout = { kind: "distill-scout" | "file-scout" | "miss-scout"; role: RoleName; leads: string[]; batch: number; perDay: number; parallel: number; title: (n: number) => string };
export const SCOUTS: Scout[] = [
  { kind: "distill-scout", role: "distill-scout", leads: ["query", "finding"], batch: 20, perDay: 60, parallel: 3, title: (n) => `核查口径线索（${n} 条）` },
  { kind: "file-scout", role: "file-scout", leads: ["file"], batch: 8, perDay: 60, parallel: 3, title: (n) => `核查工作文件（${n} 份）` },
  { kind: "miss-scout", role: "miss-scout", leads: ["miss"], batch: 10, perDay: 6, parallel: 2, title: (n) => `核查没搜到的问题（${n} 条）` },
];
export const SCOUT_BATCH = SCOUTS[0].batch;
const CUTOVER_KEY = "distill_leads_since";
const FILES_KEY = "distill_file_leads_at";
/** A run that failed this often (the AI broke off, not the check saying nothing) gives its leads up. */
const MAX_FAILURES = 5;

/** Old lookups without a space stay with the person the answer was for. */
function lookupSpace(app: App, q: { space_id: string | null; run_id: string }) {
  if (q.space_id) return q.space_id;
  if (!one(app.db, "select 1 from runs where id=?", q.run_id)) return null;
  return personalSpaceId(runSubjects(app, q.run_id).beneficiaryId);
}

/**
 * Leads nobody with the context has looked into, queued for the checks rather than nominated as they
 * are: data lookups the sweep recorded before nominations carried a draft (the sweep nominates what it
 * found itself since), and, once, every work file there was then (what is written after is written by a
 * run that knows what it is). Definitions 整理 reads are nominated by it on the spot; those it left as
 * findings before are looked into while their leads last. The first time, waiting
 * nominations the host had made of lookups one each go back to leads.
 */
export function queueLeads(app: App, misses = false) {
  let cutover = kv(app, CUTOVER_KEY);
  if (!cutover) {
    cutover = now();
    tx(app.db, () => {
      run(app.db, "insert or ignore into kv(key, value) values(?, ?)", CUTOVER_KEY, cutover!);
      run(app.db, "delete from distill_nominations where origin in ('queries', 'ingest') and status = 'pending' and batch_run is null and write_run is null");
    });
  }
  const from = backlogStarted(app, "lookups") ? "" : distillSince(app);
  const at = now();
  let n = 0;
  const add = (kind: string, ref: string, space: string, object: string) =>
    Number(run(app.db, "insert or ignore into distill_leads(id, kind, ref_id, space_id, object, created_at) values(?,?,?,?,?,?)", newId("dl"), kind, ref, space, truncate(object, 120), at).changes);
  for (const q of all<{ id: string; space_id: string | null; run_id: string; sources: string; question: string }>(app.db,
    `select q.id, q.space_id, q.run_id, q.sources, q.question from data_queries q where q.at >= ? and q.at < ? and not exists(select 1 from distill_nominations d where d.query_id = q.id)
       and not exists(select 1 from distill_leads l where l.kind = 'query' and l.ref_id = q.id)`, from, cutover)) {
    const space = lookupSpace(app, q);
    if (space) n += add("query", q.id, space, json<string[]>(q.sources, [])[0] ?? q.question);
  }
  if (!kv(app, FILES_KEY)) {
    tx(app.db, () => {
      run(app.db, "insert or ignore into kv(key, value) values(?, ?)", FILES_KEY, at);
      for (const f of all<{ id: string; space_id: string; uri: string }>(app.db, "select id, space_id, uri from sources where kind = 'work' and deleted_at is null")) n += add("file", f.id, f.space_id, f.uri.replace(/^work\//, ""));
    });
  }
  if (misses) n += queueMissLeads(app).length;
  return n;
}

/**
 * A check that ended (or is gone) with leads it said nothing about: they wait once more, then are
 * dropped. A check that failed does not count against its leads, up to a point: the AI may break off
 * (some do, often), and the next run takes them again.
 */
export function settleScouts(app: App) {
  const stale = all<{ id: string; tries: number; failures: number; status: string | null }>(app.db, `select l.id, l.tries, l.failures, r.status from distill_leads l left join runs r on r.id = l.run_id
    where l.outcome is null and l.run_id is not null and coalesce(r.status, '') not in ('queued','running')`);
  for (const l of stale) {
    const failed = l.status === "failed" || l.status === "cancelled";
    const tries = l.tries + (failed ? 0 : 1);
    const failures = l.failures + (failed ? 1 : 0);
    const out = tries >= MAX_TRIES ? "核查两次都没有结论" : failures >= MAX_FAILURES ? `核查运行失败了 ${failures} 次` : null;
    run(app.db, "update distill_leads set run_id = null, tries = ?, failures = ?, outcome = ?, note = ?, settled_at = ? where id = ?", tries, failures, out ? "skipped" : null, out ?? "", out ? now() : null, l.id);
  }
}

/** The next checks: for each, the space whose leads waited longest, its leads in order so related ones go together. */
export async function scheduleScout(app: App, at = Date.now(), opts: { only?: string; force?: boolean; limit?: number; leadIds?: string[] } = {}): Promise<Run[]> {
  settleScouts(app);
  const made: Run[] = [];
  let left = opts.limit ?? Infinity;
  for (const s of SCOUTS) {
    if (opts.only && opts.only !== s.kind) continue;
    const miss = s.kind === "miss-scout" ? missScoutBudget(app, new Date(at).toISOString()) : null;
    if (miss && !miss.enabled && !opts.force) continue;
    // Batch size, parallel runs and the day's share come from the settings (`wiki.distill.scouts`); the
    // check of missed searches has no entry there yet and keeps its own daily budget (`missScoutBudget`).
    const lim = scoutLimit(app, s);
    const cap = miss ? miss.remaining : lim.perDay;
    const selected = JSON.stringify(opts.leadIds ?? null);
    const kinds = JSON.stringify(s.leads);
    const busy = one<{ n: number }>(app.db, "select count(*) n from runs where kind = ? and status in ('queued','running')", s.kind)?.n ?? 0;
    let today = miss ? 0 : one<{ n: number }>(app.db, "select count(*) n from runs where kind = ? and created_at >= ?", s.kind, new Date(at - DAY).toISOString())?.n ?? 0;
    const blocked: string[] = [];
    for (let i = busy; i < lim.parallel && today < cap && left > 0; i++, today++) {
      const next = () => one<{ id: string; space_id: string; userId: string | null; scope: string | null }>(app.db, `select id,space_id,json_extract(miss,'$.userId') userId,
        (select scope from runs where id=ref_id) scope from distill_leads indexed by distill_leads_open
        where outcome is null and run_id is null and kind in (select value from json_each(?)) and (? = 'null' or id in (select value from json_each(?)))
          and exists(select 1 from spaces sp join users u on u.id=sp.owner_id
            where sp.id=distill_leads.space_id and u.status='active' and u.disabled_at is null and u.id not in (select value from json_each(?)))
        order by created_at, ref_id limit 1`, kinds, selected, selected, JSON.stringify(blocked));
      let first = next();
      while (first && miss && !missReadAccess(app, first.userId!, first.space_id, first.scope).readable) {
        skipUnreadableMissLeads(app, [first.id]);
        first = next();
      }
      if (!first) break;
      const userId = spaceJobUser(app, first.space_id)!;
      if (!can(app, userId, "space.read", first.space_id) || await roleBlocked(app, s.role, userId)) {
        // This account's leads wait; the next in line goes on.
        blocked.push(userId);
        i--; today--;
        continue;
      }
      if (spaceJobUser(app, first.space_id) !== userId || !can(app, userId, "space.read", first.space_id)) continue;
      const ids = all<{ id: string }>(app.db, `select id from distill_leads where outcome is null and run_id is null and space_id = ?
        and kind in (select value from json_each(?)) and (? = 'null' or id in (select value from json_each(?)))
        and (? <> 'miss-scout' or (json_extract(miss,'$.userId') = ? and (select scope from runs where id=ref_id) is ?))
        order by case when kind <> 'miss' then object end, created_at, ref_id limit ?`, first.space_id, kinds, selected, selected, s.kind, first.userId, first.scope, Math.min(lim.batch, left)).map((r) => r.id);
      const spaces = miss ? missReadAccess(app, first.userId!, first.space_id, first.scope).readScope : [first.space_id];
      if (!ids.length || (spaces && !spaces.includes(first.space_id))) continue;
      const r = createRun(app, { kind: s.kind, spaceId: first.space_id, userId, title: s.title(ids.length), input: { leads: ids, ...(spaces ? { spaces } : {}) } });
      run(app.db, "update distill_leads set run_id = ? where id in (select value from json_each(?))", r.id, JSON.stringify(ids));
      made.push(r);
      left -= ids.length;
    }
  }
  return made;
}

export type LeadSettlement = { id: string; outcome: "covered" | "not_definition" | "not_knowledge" | "nothing" | "unclear"; note: string };
export const LEAD_OUTCOMES: Record<string, string> = { nominated: "已提名", covered: "已有的写清了", not_definition: "不是口径", not_knowledge: "不算知识", nothing: "没有要改或要留的", unclear: "查不清", skipped: "没有结论" };

/** The lead check's word on leads it does not nominate (`settle_leads`). */
export function settleLeads(app: App, runId: string, items: LeadSettlement[]) {
  const out: string[] = [];
  return withinTx(app.db, () => {
    for (const s of items) {
      const note = s.note.trim();
      if (note.length < 4) { out.push(`${s.id}：note 写一句为什么（已有哪份写了、为什么不是口径或没什么要留、卡在哪）`); continue; }
      const done = run(app.db, "update distill_leads set outcome = ?, note = ?, settled_at = ? where id = ? and run_id = ? and outcome is null", s.outcome, truncate(note, 300), now(), s.id, runId);
      out.push(`${s.id}：${Number(done.changes) ? LEAD_OUTCOMES[s.outcome] : "不在这次核查里，或已经有结论"}`);
    }
    const left = all<{ id: string }>(app.db, "select id from distill_leads where run_id = ? and outcome is null", runId).map((r) => r.id);
    out.push(left.length ? `还没有结论的线索：${left.join("、")}` : "这次的线索都有结论了");
    return out.join("\n");
  });
}

/** Run kinds `distill-scout`, `file-scout` and `miss-scout`, registered by the wiki module (module/data.ts). */
export async function scout(ctx: RunContext) {
  const app = ctx.app;
  const space = ctx.run.spaceId!;
  const ids = (ctx.run.input as { leads?: string[] }).leads ?? [];
  const leads = all<{ id: string; kind: string; ref_id: string; space_id: string; userId: string; scope: string | null }>(app.db, `select id,kind,ref_id,space_id,
    json_extract(miss,'$.userId') userId,(select scope from runs where id=ref_id) scope from distill_leads
    where id in (select value from json_each(?)) and run_id = ? and outcome is null order by object, created_at`, JSON.stringify(ids), ctx.run.id);
  if (!leads.length) return { quiet: true, summary: "这些线索都已经有结论了" };
  const { runRole } = await import("../../kernel/agent/run/runner.ts");
  const { role, leads: kinds } = SCOUTS.find((s) => s.kind === ctx.run.kind)!;
  const first = leads[0];
  if (leads.some(l => l.space_id !== space || !kinds.includes(l.kind) || (ctx.run.kind === "miss-scout" &&
      (l.kind !== "miss" || l.userId !== first.userId || l.scope !== first.scope))))
    throw new HttpError(403, "核查线索的空间、提问人或原始范围不一致");
  const access = ctx.run.kind === "miss-scout" ? missReadAccess(app, first.userId, space, first.scope) : { readScope: [space], readable: true };
  // 排批后、模型启动前权限也可能收回；此时正常结案，避免把访问拒绝当 AI 失败重排。
  if (!access.readable) {
    skipUnreadableMissLeads(app, leads.map(l => l.id));
    return { quiet: true, summary: "原提问人已读不到这个空间" };
  }
  const { userId } = requireSpaceJob(app, ctx.run);
  const readScope = access.readScope ? runReadScope(app, ctx.run.id, access.readScope) : runSpaceLimit(app, ctx.run.id);
  for (const lead of leads) {
    if (lead.kind === "query") {
      const q = one<{ space_id: string | null; run_id: string }>(app.db, "select space_id,run_id from data_queries where id=?", lead.ref_id);
      if (q && lookupSpace(app, q) !== space) throw new HttpError(403, "查数记录不属于这次核查的空间");
    }
    if (lead.kind !== "file" && lead.kind !== "finding") continue;
    const source = lead.kind === "file" ? lead.ref_id
      : one<{ source_id: string }>(app.db, "select source_id from source_findings where id=?", lead.ref_id)?.source_id;
    if (source && (!one(app.db, "select 1 from sources where id=? and space_id=? and deleted_at is null", source, space)
        || sourceVisible(app, userId, source) !== true)) throw new HttpError(403, "核查材料已移走或不可见");
  }
  const alsoRead = readScope ?? all<{ id: string }>(app.db, "select id from spaces").map(s => s.id);
  const r = await runRole(app, { role, spaceId: space, spaces: [space], alsoRead, readScope: readScope ?? undefined, task: scoutTask(app, space, leads, ctx.run.kind), runId: ctx.run.id, userId, signal: ctx.signal, onEvent: (e: { type: string }) => ctx.event(e.type, e) });
  const after = all<{ outcome: string | null }>(app.db, "select outcome from distill_leads where id in (select value from json_each(?))", JSON.stringify(ids));
  const count = (o: string) => after.filter((l) => l.outcome === o).length;
  return { quiet: true, leads: ids.length, nominated: count("nominated"), covered: count("covered"), notDefinition: count("not_definition"), notKnowledge: count("not_knowledge"), nothing: count("nothing"), unclear: count("unclear"), summary: truncate(r.text.trim(), 1500) };
}

// ---------------------------------------------------------------- batches

/** Whose quota a role's run for this account would start on now, or why no AI can take it. */
async function roleAccount(app: App, role: RoleName, userId: string): Promise<{ payer: string } | { problem: string }> {
  try {
    return (await import("../../kernel/agent/run/profiles.ts")).startingAccount(app, role, userId);
  } catch (e) {
    return { problem: (e as Error).message };
  }
}

/** Why a role's run could not start on an AI now; null when it could. */
export async function roleBlocked(app: App, role: RoleName, userId = hostAccount(app).userId): Promise<string | null> {
  const r = await roleAccount(app, role, userId);
  return "problem" in r ? r.problem : null;
}

/** How much a page nomination was asked for lately: what nobody asked about is written last, never dropped. */
function pageDemand(app: App, rows: NominationRow[], at: number, demand: Map<string, number>) {
  const since = new Date(at - DEMAND_DAYS * DAY).toISOString();
  const until = new Date(at).toISOString();
  const queries = all<{ query: string }>(app.db,
    `select s.query from search_log s join runs r on r.id = s.run_id
     where r.space_id = ? and s.purpose = 'answer' and s.at >= ? and s.at <= ?`,
    rows[0].space_id, since, until).map(s => queryTerms(s.query));
  for (const n of rows) {
    const words = new Set(terms(`${n.object ?? ""} ${n.conclusion}`));
    let score = 0;
    for (const query of queries) if (matchedQueryWords(query, words)) score++;
    if (n.created_at > since && (n.corrected || n.origin === "sweep" || n.origin === "backfill" ||
        (n.origin === "scout" && one(app.db, "select 1 from distill_leads where nomination = ? and kind = 'miss'", n.id)))) score++;
    demand.set(n.id, score);
  }
}

/** Nominations waiting for a batch, by space and group, oldest first. */
function waitingGroups(app: App) {
  const rows = all<NominationRow>(app.db, "select * from distill_nominations indexed by distill_nominations_status where status = 'pending' and batch_run is null order by created_at");
  const groups = new Map<string, NominationRow[]>();
  for (const r of rows) {
    const key = `${r.space_id}\u0000${groupOf(r.kind)}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return groups;
}
const due = (rs: NominationRow[], at: number) => rs.length >= READY || (rs.length > 0 && at - Date.parse(rs[0].created_at) >= WAIT_MS);

/** 待写的页面提名在等提纲或样张的，写明在等什么（数据页）。 */
function waitReasons(app: App, rows: NominationRow[]) {
  const pages = rows.filter((n) => n.status === "pending" && !n.batch_run && groupOf(n.kind) === "page");
  const waits = new Map([...new Set(pages.map((n) => n.space_id))].map((id) => [id, pagesWait(app, id)]));
  return new Map(pages.flatMap((n) => { const wait = waits.get(n.space_id); return wait ? [[n.id, PAGE_WAITS[wait]] as const] : []; }));
}

type Batch = { space: string; group: string; userId: string; ids: string[] };
type Line = { turns: { key: string; rs: NominationRow[]; userId: string }[]; demand: Map<string, number>; slow: ReturnType<typeof slowNominations> };

export const nextBatch = (app: App, at = Date.now()): Batch | null => pickBatch(app, waitingLine(app, at));

/** The groups that are due, the first in line first, each with the account that writes it. */
function waitingLine(app: App, at: number): Line {
  const groups = waitingGroups(app);
  // Take turns: the group written longest ago goes first, then the larger. By size alone the data
  // definitions, which come by the hundred, took every batch of the day and cases, experience and methods waited.
  const lastRun = (key: string) => {
    const [space, group] = key.split("\u0000");
    return one<{ at: string | null }>(app.db, "select max(created_at) at from runs where kind = 'distill' and space_id = ? and json_extract(input, '$.group') = ?", space, group)?.at ?? "";
  };
  const demand = new Map<string, number>();
  // 名额收紧了的来源（distill/page-sources.ts）：提名排在后面，当天占满一半批数的先等着。
  const slow = slowNominations(app, [...groups.values()].filter(rs => groupOf(rs[0].kind) === "page").flat(), at);
  for (const [key, rs] of groups) {
    if (groupOf(rs[0].kind) !== "page" || !due(rs, at)) continue;
    // 提纲或样张还没定的空间，页面提名先等着（outline/state.ts）。
    const wait = !!pagesWait(app, rs[0].space_id);
    if (!wait) pageDemand(app, rs, at, demand);
    groups.set(key, wait ? [] : rs.filter(n => !slow.wait.has(n.id)));
  }
  const ready = [...groups].filter(([, rs]) => due(rs, at))
    .map(([key, rs]) => ({ key, rs, last: lastRun(key) }))
    .sort((a, b) => a.last.localeCompare(b.last) || b.rs.length - a.rs.length || a.rs[0].created_at.localeCompare(b.rs[0].created_at));
  const turns: Line["turns"] = [];
  for (const { key, rs } of ready) {
    const { space_id: space, kind } = rs[0], userId = spaceJobUser(app, space);
    if (userId && can(app, userId, groupOf(kind) === "page" ? "wiki.write" : "space.read", space)) turns.push({ key, rs, userId });
  }
  return { turns, demand, slow };
}

/** The batch whose turn it is, leaving out the accounts in `skip`. */
function pickBatch(app: App, { turns, demand, slow }: Line, skip?: ReadonlySet<string>): Batch | null {
  const eligible = turns.filter(t => !skip?.has(t.userId));
  // 轮到页面才比较各空间最高分，同分沿用轮转顺序。
  let next = eligible[0];
  if (!next) return null;
  if (groupOf(next.rs[0].kind) === "page") {
    let highest = -1;
    for (const turn of eligible) {
      for (const n of turn.rs) {
        const score = demand.get(n.id);
        if (score !== undefined && !slow.last.has(n.id) && score > highest) {
          next = turn;
          highest = score;
        }
      }
    }
  }
  const { key, rs, userId } = next;
  const [space, group] = key.split("\u0000");
  const checked = (n: NominationRow) => n.note.startsWith("later:");
  const sorted = [...rs].sort((a, b) => Number(checked(b)) - Number(checked(a)) || Number(slow.last.has(a.id)) - Number(slow.last.has(b.id)) || (demand.get(b.id) ?? 0) - (demand.get(a.id) ?? 0) ||
    a.topic.localeCompare(b.topic) || b.corrected - a.corrected || a.created_at.localeCompare(b.created_at));
  return { space, group, userId, ids: sorted.slice(0, group === "data" ? limits(app).writing.dataBatch : limits(app).writing.batch).map((r) => r.id) };
}

/** 新空间有到期的页面提名：先起一次自动规划，由它交收录提纲的提议。一个空间一天最多一次。 */
function startOutlines(app: App, at: number): Run[] {
  return [...waitingGroups(app).values()].flatMap((rs) => {
    const spaceId = rs[0].space_id, userId = spaceJobUser(app, spaceId);
    if (groupOf(rs[0].kind) !== "page" || !due(rs, at) || pagesWait(app, spaceId) !== "draft" || !userId || !can(app, userId, "wiki.write", spaceId)) return [];
    if (one(app.db, "select 1 from runs where kind = 'wiki-plan' and space_id = ? and (created_at >= ? or status in ('queued','running'))", spaceId, new Date(at - DAY).toISOString())) return [];
    return [generateWiki(app, { spaceId, userId, auto: true })];
  });
}

/**
 * Called on the patrol's tick: settle what writing runs finished, queue new leads and the next lead check,
 * and queue the next writing batches. A space is written for the account it belongs to, on the AI that account
 * may use. An account has one batch at a time, its pages included, and a day's share counted on whose quota it
 * spends; several accounts write side by side, and one that cannot start now leaves its turn to the next in line.
 */
export async function scheduleDistill(app: App, at = Date.now()): Promise<Run[]> {
  // The patrol calls this from the core; with the wiki module off nothing is checked or written.
  if (!moduleEnabled("wiki")) return [];
  settleWrites(app);
  queueLeads(app);
  const started = await scheduleScout(app, at);
  if (!wikiWritesItself(app)) return started;
  started.push(...startOutlines(app, at));
  const { runsPerDay, parallel } = limits(app).writing;
  const writing = all<{ user_id: string; payer: string | null }>(app.db, `select distinct r.user_id, coalesce(r.payer_id, b.payer_id) payer from runs r left join runs b on b.id = r.parent_id
    where r.status in ('queued','running') and (r.kind = 'distill' or b.kind = 'distill')`);
  let room = parallel - new Set(writing.map(r => r.user_id)).size;
  if (!runsPerDay || room <= 0) return started;
  const today = new Map(all<{ payer: string; n: number }>(app.db, "select coalesce(payer_id, user_id) payer, count(*) n from runs where kind = 'distill' and created_at >= ? group by 1",
    new Date(at - DAY).toISOString()).map(r => [r.payer, r.n]));
  const taken = new Set(writing.flatMap(r => [r.user_id, r.payer ?? r.user_id]));
  const line = waitingLine(app, at);
  for (let next = pickBatch(app, line, taken); next && room > 0; next = pickBatch(app, line, taken)) {
    const { space, userId } = next;
    taken.add(userId);
    const ai = await roleAccount(app, "wiki-writer", userId);
    if ("problem" in ai || (ai.payer !== userId && taken.has(ai.payer)) || (today.get(ai.payer) ?? 0) >= runsPerDay) continue;
    if (userId !== spaceJobUser(app, space) || !can(app, userId, "space.read", space)) continue;
    taken.add(ai.payer);
    started.push(startBatch(app, next, userId));
    room--;
  }
  return started;
}

export function startBatch(app: App, next: { space: string; group: string; ids: string[] }, userId: string) {
  const label = next.group === "page" ? "案例和知识页" : next.group === "method" ? "查法" : next.group === "experience" ? "经验" : next.group === "file" ? "工作文件" : "数据口径";
  const r = createRun(app, { kind: "distill", spaceId: next.space, userId, title: `沉淀${label}（${next.ids.length} 条提名）`, input: { ids: next.ids, group: next.group } });
  run(app.db, "update distill_nominations set batch_run = ?, updated_at = ? where id in (select value from json_each(?))", r.id, now(), JSON.stringify(next.ids));
  return r;
}

/** Run kind `distill`, registered by the wiki module (module/data.ts). */
export async function runDistill(ctx: RunContext) {
  const app = ctx.app;
  const space = ctx.run.spaceId!;
  const { ids = [], group } = ctx.run.input as { ids?: string[]; group?: string };
  const pending = rowsOf(app, ids).filter((n) => n.status === "pending");
  if (!pending.length) return { quiet: true, summary: "这批提名都已经有结论了" };
  const { runRole } = await import("../../kernel/agent/run/runner.ts");
  const { userId } = requireSpaceJob(app, ctx.run);
  if (pending.some(n => n.space_id !== space || (n.batch_run && n.batch_run !== ctx.run.id)))
    throw new HttpError(403, "提名已换空间或不属于本批");
  const readable = (material: NominationRow[]) => {
    if (requireSpaceJob(app, ctx.run).userId !== userId) throw new HttpError(403, "提名写作账号已变化");
    if (group === "page") requirePerm(app, userId, "wiki.write", space);
    const requested = readSpacesFor(app, space, material);
    const allowed = runReadScope(app, ctx.run.id, requested);
    if (allowed.length !== requested.length) throw new HttpError(403, "提名的原始材料已不可读");
    return allowed;
  };
  // Beside the nominations' own spaces, which all must stay readable: what any writer of this space reads, as far as this account may.
  const along = (from: string[], slug?: string) => {
    const spaces = new Set(from);
    for (const id of runReadScope(app, ctx.run.id, pageSpaces(app, space, slug))) if (can(app, userId, "space.read", id)) spaces.add(id);
    return [...spaces];
  };
  const writerScope = runSpaceLimit(app, ctx.run.id);
  const changed: NominationRow[] = [];
  const list = pending.filter(n => {
    const refs = json<string[]>(n.refs, []);
    const kept = readableRefs(app, userId, writerScope, refs);
    const removed = kept.length !== refs.length;
    // 原空间是整条提名的来源，删掉运行引用也不能绕过它。
    if ((n.origin_space && writerScope && !writerScope.includes(n.origin_space)) || (removed && !kept.length)) {
      n.status = "rejected";
      n.note = UNREADABLE_NOTE;
    }
    if (removed || n.status === "rejected") {
      n.refs = JSON.stringify(kept);
      if (removed && n.task_id && n.wrong) n.wrong = taskCorrection(app, n.task_id, new Set(kept), n.wrong);
      changed.push(n);
    }
    return n.status === "pending";
  });
  const skipped = pending.length - list.length;
  const readSpaces = along(readable(list));
  for (const n of changed)
    run(app.db, "update distill_nominations set refs = ?, wrong = ?, status = ?, note = ?, updated_at = ? where id = ?", n.refs, n.wrong, n.status, n.note, now(), n.id);
  const on = (e: { type: string }) => ctx.event(e.type, e);
  let summary = "";
  if (list.length && group === "page") {
    list.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    const r = await runRole(app, { role: "wiki-planner", stageKey: "distill/plan", spaceId: space, spaces: [space], alsoRead: readSpaces, readScope: readSpaces, task: pageTask(app, space, list), runId: ctx.run.id, userId, signal: ctx.signal, onEvent: on, addTools: ["settle_nominations", "read_run"], denyTools: NO_METHOD_TOOLS, ...plannerAI(app, ctx.run, userId) });
    readable(list);
    summary = r.text.trim();
    // Pages the plan names, each written and checked by the usual writing run, with the nominations settled into it.
    const plan = (json<{ plan?: { slug: string; title: string; kind: string; question: string; outline: string; entry_points: string[]; section?: string; who?: string }[] }>(one<{ output: string }>(app.db, "select output from runs where id = ?", ctx.run.id)?.output ?? "{}", {}).plan ?? []);
    const into = new Map<string, NominationRow[]>();
    for (const n of rowsOf(app, ids).filter((x) => x.status === "pending" && x.write_run === null && x.note.startsWith("page:"))) {
      const slug = namedPage(n.note);
      into.set(slug, [...(into.get(slug) ?? []), n]);
    }
    const briefs = [...plan, ...[...into].filter(([slug]) => !plan.some((p) => p.slug === slug)).map(([slug, ns]) => briefFor(ns[0], slug))].slice(0, limits(app).writing.pagesPerBatch);
    const written = new Set(all<{ input: string }>(app.db, "select input from runs where parent_id = ? and space_id=? and user_id=? and kind = 'wiki-write' limit 1000", ctx.run.id, space, userId).map(r => json<{ brief?: { slug?: string } }>(r.input, {}).brief?.slug));
    for (const b of briefs) {
      if (written.has(b.slug)) continue;
      const ns = into.get(b.slug) ?? [];
      const material = ns.length ? ns : list;
      const evidence = readable(material), allowed = along(evidence, b.slug);
      const w = createRun(app, { kind: "wiki-write", spaceId: space, title: `沉淀：${b.title}`, parentId: ctx.run.id, userId,
        input: { brief: b, readSpaces: allowed, spaces: allowed, evidenceSpaces: evidence, distillEvidence: true, gate: true, distill: ns.map((n) => n.id), existed: pageExists(app, space, b.slug), instructions: `这页来自提名。用 read_run 核对排查时实际执行的查询和结果，再回到材料核实、引用。\n${material.map((n) => nominationText(app, n)).join("\n")}` } });
      run(app.db, "update distill_nominations set write_run = ?, updated_at = ? where id in (select value from json_each(?))", w.id, now(), JSON.stringify(ns.map((n) => n.id)));
    }
  } else if (list.length) {
    const method = group === "method";
    const files = group === "data" || group === "file";
    const task = method ? methodTask(app, space, list) : group === "data" ? dataTask(app, space, list) : group === "file" ? fileTask(app, space, list) : experienceTask(app, space, list);
    const tools = ["settle_nominations", "read_run", ...(method ? METHOD_TOOLS : files ? ["write_file"] : ["remember", "supersede", "recall", "list_memory_folders"])];
    const scope = method ? { investigationTools: [...tools, "search", "read_source"] } : { denyTools: NO_METHOD_TOOLS };
    const r = await runRole(app, { role: "wiki-writer", stageKey: "distill/write", spaceId: space, spaces: [space], alsoRead: readSpaces, readScope: readSpaces, task, runId: ctx.run.id, userId, signal: ctx.signal, onEvent: on, addTools: tools, ...scope });
    readable(list);
    summary = r.text.trim();
  }
  // What the batch left without a word goes back to wait once more; pages past its share go first in the next.
  for (const n of rowsOf(app, ids).filter((n) => n.status === "pending" && !n.write_run)) {
    const later = n.note.startsWith("later:");
    if (n.note.startsWith("page:")) putOff(app, n.id, namedPage(n.note), n.note.split("\n").slice(1).join("\n"));
    else if (!later || n.batch_run) goBack(app, n, "写作两次都没有给出结论", later ? n.note : ""); // without a batch it was put off just now
  }
  const after = rowsOf(app, ids);
  const count = (s: NominationStatus) => after.filter((n) => n.status === s).length;
  if (skipped) summary = [`${skipped} 条因依据读不到没有写。`, summary].filter(Boolean).join("\n");
  return { quiet: true, nominations: ids.length, written: count("written"), merged: count("merged"), rejected: count("rejected"), insufficient: count("insufficient"), writing: after.filter((n) => n.status === "pending" && n.write_run).length, summary: truncate(summary, 1500) };
}

/** Another batch takes it; the second time it waits for what it cites to change, with why. */
function goBack(app: App, n: NominationRow, why: string, note: string) {
  const tries = n.tries + 1, stop = tries >= MAX_TRIES;
  run(app.db, "update distill_nominations set write_run = null, batch_run = null, tries = ?, status = ?, note = ?, updated_at = ? where id = ?",
    tries, stop ? "insufficient" : "pending", stop ? truncate(`${why}，引用的材料有更新时再写`, 300) : note, now(), n.id);
}

/**
 * A published page counts as written (a new page) or merged (the page was there), also when its check ended
 * with points still open: they are on the page (its check record and open questions), where the nightly audit
 * and later material take them up. A writer that stopped for lack of material leaves the nomination waiting
 * for that material; a failed run waits for another batch, and one that never got an AI does not count as tried.
 */
export function settleWriteRun(app: App, r: Run) {
  if (!moduleEnabled("wiki")) return;
  const ids = (r.input as { distill?: string[] }).distill;
  if (!ids?.length || (r.status !== "done" && r.status !== "failed" && r.status !== "cancelled")) return;
  const { page, published, stayQuiet } = r.output, held = heldPage(r);
  const slug = (r.input as { brief?: { slug?: string } }).brief?.slug ?? "";
  const space = r.spaceId ?? "";
  const saved = r.status === "done" && published === true && page;
  const before = !!(r.input as { existed?: boolean }).existed;
  tx(app.db, () => {
    for (const n of rowsOf(app, ids)) {
      if (n.status !== "pending" || n.write_run !== r.id) continue;
      if (r.status === "done" && stayQuiet) {
        run(app.db, "update distill_nominations set status = 'insufficient', note = ?, updated_at = ? where id = ?", String(stayQuiet), now(), n.id);
      } else if (r.status === "done" && held) {
        // 判了不单独成页，不算没写成。要并进已有页的已经改由那次修改结算（outline/gate.ts）。
        run(app.db, "update distill_nominations set status = 'rejected', note = ?, updated_at = ? where id = ?", truncate(`没有单独成页：${held.reason}`, 300), now(), n.id);
      } else if (saved) {
        run(app.db, "update distill_nominations set status = ?, result = ?, written_at = ?, updated_at = ? where id = ?", before ? "merged" : "written", JSON.stringify([`page:${space}/${slug}`]), now(), now(), n.id);
      } else if (waitedOutAI(r.error)) {
        run(app.db, "update distill_nominations set write_run = null where id = ?", n.id);
        putOff(app, n.id, slug, "上次没等到可用的 AI");
      } else goBack(app, n, `页面 ${slug} 两次都没有写成`, "");
    }
  });
}

/** Writing runs that ended while nobody was listening (a restart): settled on the next tick. */
export function settleWrites(app: App) {
  // Planned again only when a material the nomination names changed. One that names none stays as it is:
  // any new material in the space would send it round again, and the writer would stop for the same reason.
  for (const n of all<NominationRow>(app.db, "select * from distill_nominations where status = 'insufficient'")) {
    const changed = refsIn([...json<string[]>(n.refs, []), n.detail].join("\n")).some(ref => {
      const source = resolveSourceRef(app, n.space_id, ref.slice(4).split("#")[0]);
      return source && one(app.db, "select 1 from sources where id = ? and deleted_at is null and updated_at > ?", source.id, n.updated_at);
    });
    if (changed)
      run(app.db, "update distill_nominations set status = 'pending', batch_run = null, write_run = null, tries = 0, updated_at = ? where id = ?", now(), n.id);
  }
  for (const w of all<{ write_run: string }>(app.db, "select distinct write_run from distill_nominations where status = 'pending' and write_run is not null")) {
    try {
      const r = getRun(app, w.write_run);
      if (r.status === "done" || r.status === "failed" || r.status === "cancelled") settleWriteRun(app, r);
    } catch {
      run(app.db, "update distill_nominations set write_run = null, batch_run = null where write_run = ?", w.write_run);
    }
  }
  // A batch run that is gone or ended without settling everything: its nominations wait again.
  run(app.db, `update distill_nominations set batch_run = null where status = 'pending' and write_run is null and batch_run is not null
    and not exists(select 1 from runs r where r.id = batch_run and r.status in ('queued','running'))`);
}

// ---------------------------------------------------------------- what came of it (数据页)

/**
 * The numbers the data page shows: nominated, written by sort, merged, rejected, short of material, earlier
 * writes sent back after a correction, and how often what was written got used afterwards — pages read,
 * memories recalled and used, entries cited — plus the backfill's progress.
 */
export function distillStats(app: App, o: { from: string; to: string; spaces: string[] | null }) {
  const rows = all<NominationRow>(app.db, "select * from distill_nominations where created_at >= ? and created_at < ?", o.from, o.to).filter((n) => !o.spaces || o.spaces.includes(n.space_id));
  const done = rows.filter((n) => n.status === "written" || n.status === "merged");
  const results = done.flatMap((n) => json<string[]>(n.result, []).map((r) => ({ n, r })));
  // We do not track the use of a specific skill edit.
  const used = results.filter(({ r }) => !r.startsWith("skill:")).map(({ n, r }) => {
    const after = n.written_at ?? n.updated_at;
    if (r.startsWith("page:")) {
      const [space, ...slug] = r.slice(5).split("/");
      return { n, r, uses: one<{ n: number }>(app.db, "select coalesce(sum(n), 0) n from page_reads where space_id = ? and slug = ? and day >= ?", space, slug.join("/"), after.slice(0, 10))?.n ?? 0 };
    }
    if (r.startsWith("mem:")) return { n, r, uses: one<{ n: number }>(app.db, "select count(*) n from memory_recalls where memory_id = ? and used = 1 and at >= ?", r.slice(4), after)?.n ?? 0 };
    return { n, r, uses: one<{ n: number }>(app.db, "select count(*) n from source_cites where source_id = ? and at >= ?", r.slice(4).replace(/#.*$/, ""), after)?.n ?? 0 };
  });
  // Earlier writes sent back after a correction, and which of them the review changed: a memory rewritten
  // (superseded) or retracted, a page whose checked rewrite was saved.
  const rechecks = all<{ target: string; task_id: string; run_id: string | null; at: string }>(app.db, "select target, task_id, run_id, at from distill_rechecks where at >= ? and at < ?", o.from, o.to)
    .filter((x) => !o.spaces || o.spaces.includes(x.target.startsWith("mem:") ? one<{ space_id: string }>(app.db, "select space_id from memories where id = ?", x.target.slice(4))?.space_id ?? "" : x.target.slice(5).split("/")[0]))
    .map((x) => {
      const changed = x.target.startsWith("mem:")
        ? !!one(app.db, "select 1 from memories where id = ? and reviewed_at >= ? and review_verdict in ('rewrite','retract')", x.target.slice(4), x.at)
        : !!x.run_id && !!one(app.db, "select 1 from runs where id = ? and status = 'done' and json_extract(output, '$.page') is not null", x.run_id);
      const pending = x.target.startsWith("mem:") ? !!one(app.db, "select 1 from memories where id = ? and reviewed_at is null", x.target.slice(4)) : !!x.run_id && !!one(app.db, "select 1 from runs where id = ? and status in ('queued','running')", x.run_id);
      return { ...x, changed, pending };
    });
  return { rows, done, used, rechecks, waits: waitReasons(app, rows), backfill: backfillProgress(app) };
}

// ---------------------------------------------------------------- tasks swept before nominating existed

/** Tasks one backfill run reads for nominations; runs a day (newest tasks first). */
export const BACKFILL_BATCH = 15;
export const BACKFILL_RUNS_PER_DAY = 6;

/**
 * Tasks the sweep handed in before it could nominate (or whose run ended before it did): newest first,
 * each read once. Only tasks someone actually did something for: a task nobody answered is not material.
 */
export function backfillPending(app: App, limit = limits(app).backfill.batch) {
  return all<{ id: string }>(app.db, "select id from reply_tasks where nominated_at is null and rounds > 0 order by last_at desc limit ?", limit).map((r) => r.id);
}

export function backfillProgress(app: App) {
  return { ...one<{ all: number; done: number }>(app.db, "select count(*) \"all\", coalesce(sum(nominated_at is not null), 0) done from reply_tasks where rounds > 0")!, started: backlogStarted(app, "tasks") };
}

/**
 * When the sweep has no answers waiting: the next backfill run, under the sweep's own judge and hours,
 * a few a day. The caller (`scheduleOutcomeReview`) has checked the judge and that nothing else runs.
 */
export function backfillRun(app: App, at = Date.now()) {
  if (!app.config.members.ownerSeesPersonal || !backlogStarted(app, "tasks")) return null;
  const since = new Date(at - DAY).toISOString();
  if ((one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'outcome-review' and json_extract(input, '$.nominate') is not null and created_at >= ?", since)?.n ?? 0) >= limits(app).backfill.runsPerDay) return null;
  const ids = backfillPending(app);
  if (!ids.length) return null;
  const { userId, spaceId } = hostAccount(app);
  return createRun(app, { kind: "outcome-review", userId, spaceId, title: `回扫提名（补以前的 ${ids.length} 件）`, input: { nominate: ids } });
}
