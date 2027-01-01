import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../core/seq.ts";
import { isDefinitionPath } from "../metrics/definitions.ts";
import { terms } from "../search/tokenize.ts";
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
import { listShelved } from "./pages/shelved.ts";
import { matchesShelved } from "./pages/near.ts";
import { isWikiKnowledgePage, requestedPage } from "./pages/kind.ts";
import { refsIn } from "./questions.ts";
import { heldPage } from "./outline/gate.ts";
import { plannerAI } from "./outline/planning.ts";
import { pagesWait } from "./outline/state.ts";
import { noAITook } from "../../kernel/agent/prompt/ai-policy.ts";
import { DEMAND_DAYS, matchedQueryWords, type Question } from "./distill/demand.ts";
import { scoutDestinations, reviewDataQueue } from "./distill/data-route.ts";
import { dataEnabled, dataWritable, holdData } from "./distill/data.ts";
import { due, eligibleGroups, isPages, observeReady, waitingGroups, writingQueue } from "./distill/queue.ts";
import { namedPage, putOff, readableRefs, taskCorrection, UNREADABLE_NOTE, type NominationStatus, type NominationRow } from "./distill/nominations.ts";
export { WAIT_MS } from "./distill/queue.ts";
import { scoutTask, nominationText, rowsOf, pageTask, experienceTask, methodTask, fileTask, readSpacesFor, pageSpaces, dataTask, briefFor } from "./distill/tasks.ts";

export { NOMINATION_KINDS, type NominationKind, KIND_LABELS, type NominationStatus, STATUS_LABELS, type NominationRow, existingWrites, nominatorOf, type NominateInput, nominate, reviewCorrected, type Settlement, settleNominations, afterSweep } from "./distill/nominations.ts";
export { nominationText, backfillTask } from "./distill/tasks.ts";

const METHOD_TOOLS = ["list_skills", "read_skill", "save_skill"];
const NO_METHOD_TOOLS = ["list_skills", "save_skill"];

const DAY = 86400_000;
/** One batch: so many nominations of one space and one sort (pages and experiences), or data lookups. */
export const BATCH = 10;
export const DATA_BATCH = 25;
/** Writing runs a day on one account's quota (each batch is one; a page batch also queues its checked page writes). */
export const RUNS_PER_DAY = 8;
/** So many batches at once, each of another account. */
export const WRITING_PARALLEL = 3;
/** 这些上限现在都能在设置里改（config.wiki.distill），上面的常量只是默认值。 */
const limits = (app: App) => app.config.wiki.distill;
const scoutLimit = (app: App, s: Scout) => ({ batch: s.batch, perDay: s.perDay, parallel: s.parallel, ...(limits(app).scouts as Record<string, Partial<Pick<Scout, "batch" | "perDay" | "parallel">> | undefined>)[s.kind] });
/** A nomination left without a word, or whose page did not get written, goes back once; after that it waits for its material to change. */
const MAX_TRIES = 2;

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
const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;
/** When nominating first ran here: what is older is the backlog. */
export async function distillSince(app: App) {
  const v = await kv(app, SINCE_KEY);
  if (v) return v;
  const at = now();
  await run(app.db, "insert or ignore into kv(key, value) values(?, ?)", SINCE_KEY, at);
  return await kv(app, SINCE_KEY) ?? at;
}
export async function backlogParts(app: App): Promise<Partial<Record<BacklogPart, string>>> {
  return json<Partial<Record<BacklogPart, string>>>(await kv(app, BACKLOG_KEY), {});
}
/** While the wiki module is off no part counts as started: the patrol files no work records and the sweep backfills no tasks. */
export const backlogStarted = async (app: App, part: BacklogPart) => moduleEnabled("wiki") && !!(await backlogParts(app))[part];
export async function startBacklog(app: App, parts: BacklogPart[]) {
  const at = now();
  return withinTx(app.db, async () => {
    const next = { ...Object.fromEntries(parts.map((p) => [p, at])), ...await backlogParts(app) };
    await run(app.db, "insert or replace into kv(key, value) values(?, ?)", BACKLOG_KEY, JSON.stringify(next));
    return next;
  });
}
/** What each part of the backlog comes to, for the owner to see before starting it. */
export async function backlogEstimate(app: App) {
  const since = await distillSince(app);
  const n = async (sql: string, ...args: (string | number)[]) => (await one<{ n: number }>(app.db, sql, ...args))?.n ?? 0;
  // Before the owner starts it: what would become leads; after: the leads still waiting for the check.
  const lookups = await backlogStarted(app, "lookups") ? await n("select count(*) n from distill_leads where outcome is null and kind in ('query','finding')")
    : await n("select count(*) n from data_queries q where q.at < ? and not exists(select 1 from distill_nominations d where d.query_id = q.id)", since);
  const tasks = await n("select count(*) n from reply_tasks where nominated_at is null and rounds > 0");
  const { fileWorkRecords } = await import("../sources/work.ts");
  return {
    since, started: await backlogParts(app),
    lookups: { waiting: lookups, batches: Math.ceil(lookups / scoutLimit(app, SCOUTS[0]).batch) },
    tasks: { waiting: tasks, runs: Math.ceil(tasks / limits(app).backfill.batch), days: limits(app).backfill.runsPerDay ? Math.ceil(tasks / limits(app).backfill.batch / limits(app).backfill.runsPerDay) : null },
    files: await fileWorkRecords(app),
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
async function lookupSpace(app: App, q: { space_id: string | null; run_id: string }) {
  if (q.space_id) return q.space_id;
  if (!await one(app.db, "select 1 from runs where id=?", q.run_id)) return null;
  return personalSpaceId((await runSubjects(app, q.run_id)).beneficiaryId);
}

/**
 * Leads nobody with the context has looked into, queued for the checks rather than nominated as they
 * are: data lookups the sweep recorded before nominations carried a draft (the sweep nominates what it
 * found itself since), and, once, every work file there was then (what is written after is written by a
 * run that knows what it is). Definitions 整理 reads are nominated by it on the spot; those it left as
 * findings before are looked into while their leads last. The first time, waiting
 * nominations the host had made of lookups one each go back to leads.
 */
export async function queueLeads(app: App, misses = false) {
  let cutover = await kv(app, CUTOVER_KEY);
  if (!cutover) {
    cutover = now();
    await tx(app.db, async () => {
      await run(app.db, "insert or ignore into kv(key, value) values(?, ?)", CUTOVER_KEY, cutover!);
      await run(app.db, "delete from distill_nominations where origin in ('queries', 'ingest') and status = 'pending' and batch_run is null and write_run is null");
    });
  }
  const from = await backlogStarted(app, "lookups") ? "" : await distillSince(app);
  const at = now();
  let n = 0;
  const add = async (kind: string, ref: string, space: string, object: string) =>
    Number((await run(app.db, "insert or ignore into distill_leads(id, kind, ref_id, space_id, object, created_at) values(?,?,?,?,?,?)", newId("dl"), kind, ref, space, truncate(object, 120), at)).changes);
  for (const q of await all<{ id: string; space_id: string | null; run_id: string; sources: string; question: string }>(app.db,
    `select q.id, q.space_id, q.run_id, q.sources, q.question from data_queries q where q.at >= ? and q.at < ? and not exists(select 1 from distill_nominations d where d.query_id = q.id)
       and not exists(select 1 from distill_leads l where l.kind = 'query' and l.ref_id = q.id)`, from, cutover)) {
    const space = await lookupSpace(app, q);
    if (space) n += await add("query", q.id, space, json<string[]>(q.sources, [])[0] ?? q.question);
  }
  if (!await kv(app, FILES_KEY)) {
    await tx(app.db, async () => {
      await run(app.db, "insert or ignore into kv(key, value) values(?, ?)", FILES_KEY, at);
      for (const f of await all<{ id: string; space_id: string; uri: string }>(app.db, "select id, space_id, uri from sources where kind = 'work' and deleted_at is null"))
        if (!isDefinitionPath(f.uri)) n += await add("file", f.id, f.space_id, f.uri.replace(/^work\//, ""));
    });
  }
  if (misses) n += (await queueMissLeads(app)).length;
  return n;
}

/**
 * A check that ended (or is gone) with leads it said nothing about: they wait once more, then are
 * dropped. A check that failed does not count against its leads, up to a point: the AI may break off
 * (some do, often), and the next run takes them again.
 */
export async function settleScouts(app: App) {
  const stale = await all<{ id: string; tries: number; failures: number; status: string | null }>(app.db, `select l.id, l.tries, l.failures, r.status from distill_leads l left join runs r on r.id = l.run_id
    where l.outcome is null and l.run_id is not null and coalesce(r.status, '') not in ('queued','running')`);
  for (const l of stale) {
    const failed = l.status === "failed" || l.status === "cancelled";
    const tries = l.tries + (failed ? 0 : 1);
    const failures = l.failures + (failed ? 1 : 0);
    const out = tries >= MAX_TRIES ? "核查两次都没有结论" : failures >= MAX_FAILURES ? `核查运行失败了 ${failures} 次` : null;
    await run(app.db, "update distill_leads set run_id = null, tries = ?, failures = ?, outcome = ?, note = ?, settled_at = ? where id = ?", tries, failures, out ? "skipped" : null, out ?? "", out ? now() : null, l.id);
  }
}

/** The next checks: for each, the space whose leads waited longest, its leads in order so related ones go together. */
export async function scheduleScout(app: App, at = Date.now(), opts: { only?: string; force?: boolean; limit?: number; leadIds?: string[] } = {}): Promise<Run[]> {
  await settleScouts(app);
  const made: Run[] = [];
  let left = opts.limit ?? Infinity;
  for (const s of SCOUTS) {
    if (opts.only && opts.only !== s.kind) continue;
    if (s.kind === "distill-scout" && !dataEnabled()) continue;
    const miss = s.kind === "miss-scout" ? await missScoutBudget(app, new Date(at).toISOString()) : null;
    if (miss && !miss.enabled && !opts.force) continue;
    // Batch size, parallel runs and the day's share come from the settings (`wiki.distill.scouts`); the
    // check of missed searches has no entry there yet and keeps its own daily budget (`missScoutBudget`).
    const lim = scoutLimit(app, s);
    const cap = miss ? miss.remaining : lim.perDay;
    const selected = JSON.stringify(opts.leadIds ?? null);
    const kinds = JSON.stringify(s.leads);
    const busy = (await one<{ n: number }>(app.db, "select count(*) n from runs where kind = ? and status in ('queued','running')", s.kind))?.n ?? 0;
    let today = miss ? 0 : (await one<{ n: number }>(app.db, "select count(*) n from runs where kind = ? and created_at >= ?", s.kind, new Date(at - DAY).toISOString()))?.n ?? 0;
    const blocked: string[] = [];
    for (let i = busy; i < lim.parallel && today < cap && left > 0; i++, today++) {
      const next = () => one<{ id: string; space_id: string; userId: string | null; scope: string | null }>(app.db, `select id,space_id,json_extract(miss,'$.userId') userId,
        (select scope from runs where id=ref_id) scope from distill_leads indexed by distill_leads_open
        where outcome is null and run_id is null and kind in (select value from json_each(?)) and (? = 'null' or id in (select value from json_each(?)))
          and exists(select 1 from spaces sp join users u on u.id=sp.owner_id
            where sp.id=distill_leads.space_id and sp.kind <> 'worktree' and u.status='active' and u.disabled_at is null and u.id not in (select value from json_each(?)))
        order by created_at, ref_id limit 1`, kinds, selected, selected, JSON.stringify(blocked));
      let first = await next();
      while (first && miss && !(await missReadAccess(app, first.userId!, first.space_id, first.scope)).readable) {
        await skipUnreadableMissLeads(app, [first.id]);
        first = await next();
      }
      if (!first) break;
      const userId = (await spaceJobUser(app, first.space_id))!;
      if (!await can(app, userId, "space.read", first.space_id) || await roleBlocked(app, s.role, userId)) {
        // This account's leads wait; the next in line goes on.
        blocked.push(userId);
        i--; today--;
        continue;
      }
      if (await spaceJobUser(app, first.space_id) !== userId || !await can(app, userId, "space.read", first.space_id)) continue;
      const leads = await all<{ id: string; source: string | null }>(app.db, `select id,
        case when kind='file' then ref_id when kind='finding' then (select source_id from source_findings where id=ref_id) end source
        from distill_leads where outcome is null and run_id is null and space_id = ?
        and kind in (select value from json_each(?)) and (? = 'null' or id in (select value from json_each(?)))
        and (? <> 'miss-scout' or (json_extract(miss,'$.userId') = ? and (select scope from runs where id=ref_id) is ?))
        order by case when kind <> 'miss' then object end, created_at, ref_id limit ?`, first.space_id, kinds, selected, selected, s.kind, first.userId, first.scope, Math.min(lim.batch, left));
      const ids = leads.map(l => l.id);
      const spaces = miss ? (await missReadAccess(app, first.userId!, first.space_id, first.scope)).readScope : [first.space_id];
      if (!ids.length || (spaces && !spaces.includes(first.space_id))) continue;
      const sources = leads.flatMap(l => l.source ? [l.source] : []);
      if (sources.length && spaces && dataEnabled()) spaces.push(...await scoutDestinations(app, userId, first.space_id, sources));
      const r = await createRun(app, { kind: s.kind, spaceId: first.space_id, userId, title: s.title(ids.length), input: { leads: ids, ...(spaces ? { spaces } : {}) } });
      await run(app.db, "update distill_leads set run_id = ? where id in (select value from json_each(?))", r.id, JSON.stringify(ids));
      made.push(r);
      left -= ids.length;
    }
  }
  return made;
}

export type LeadSettlement = { id: string; outcome: "covered" | "not_definition" | "not_knowledge" | "nothing" | "unclear"; note: string };
export const LEAD_OUTCOMES: Record<string, string> = { nominated: "已提名", covered: "已有的写清了", not_definition: "不是口径", not_knowledge: "不算知识", nothing: "没有要改或要留的", unclear: "查不清", skipped: "没有结论" };

/** The lead check's word on leads it does not nominate (`settle_leads`). */
export async function settleLeads(app: App, runId: string, items: LeadSettlement[]) {
  const out: string[] = [];
  return withinTx(app.db, async () => {
    for (const s of items) {
      const note = s.note.trim();
      if (note.length < 4) { out.push(`${s.id}：note 写一句为什么（已有哪份写了、为什么不是口径或没什么要留、卡在哪）`); continue; }
      const done = await run(app.db, "update distill_leads set outcome = ?, note = ?, settled_at = ? where id = ? and run_id = ? and outcome is null", s.outcome, truncate(note, 300), now(), s.id, runId);
      out.push(`${s.id}：${Number(done.changes) ? LEAD_OUTCOMES[s.outcome] : "不在这次核查里，或已经有结论"}`);
    }
    const left = (await all<{ id: string }>(app.db, "select id from distill_leads where run_id = ? and outcome is null", runId)).map((r) => r.id);
    out.push(left.length ? `还没有结论的线索：${left.join("、")}` : "这次的线索都有结论了");
    return out.join("\n");
  });
}

/** Run kinds `distill-scout`, `file-scout` and `miss-scout`, registered by the wiki module (module/data.ts). */
export async function scout(ctx: RunContext) {
  const app = ctx.app;
  const space = ctx.run.spaceId!;
  const ids = (ctx.run.input as { leads?: string[] }).leads ?? [];
  const leads = await all<{ id: string; kind: string; ref_id: string; space_id: string; userId: string; scope: string | null }>(app.db, `select id,kind,ref_id,space_id,
    json_extract(miss,'$.userId') userId,(select scope from runs where id=ref_id) scope from distill_leads
    where id in (select value from json_each(?)) and run_id = ? and outcome is null order by object, created_at`, JSON.stringify(ids), ctx.run.id);
  if (!leads.length) return { quiet: true, summary: "这些线索都已经有结论了" };
  if (ctx.run.kind === "distill-scout" && !dataEnabled()) {
    await run(app.db, "update distill_leads set run_id=null where run_id=? and outcome is null", ctx.run.id);
    return { quiet: true, summary: "口径线索留待核查" };
  }
  const { runRole } = await import("../../kernel/agent/run/runner.ts");
  const { role, leads: kinds } = SCOUTS.find((s) => s.kind === ctx.run.kind)!;
  const first = leads[0];
  if (leads.some(l => l.space_id !== space || !kinds.includes(l.kind) || (ctx.run.kind === "miss-scout" &&
      (l.kind !== "miss" || l.userId !== first.userId || l.scope !== first.scope))))
    throw new HttpError(403, "核查线索的空间、提问人或原始范围不一致");
  const access = ctx.run.kind === "miss-scout" ? await missReadAccess(app, first.userId, space, first.scope) : { readScope: [space], readable: true };
  // 排批后、模型启动前权限也可能收回；此时正常结案，避免把访问拒绝当 AI 失败重排。
  if (!access.readable) {
    await skipUnreadableMissLeads(app, leads.map(l => l.id));
    return { quiet: true, summary: "原提问人已读不到这个空间" };
  }
  const { userId } = await requireSpaceJob(app, ctx.run);
  const readScope = access.readScope ? await runReadScope(app, ctx.run.id, access.readScope) : await runSpaceLimit(app, ctx.run.id);
  for (const lead of leads) {
    if (lead.kind === "query") {
      const q = await one<{ space_id: string | null; run_id: string }>(app.db, "select space_id,run_id from data_queries where id=?", lead.ref_id);
      if (q && await lookupSpace(app, q) !== space) throw new HttpError(403, "查数记录不属于这次核查的空间");
    }
    if (lead.kind !== "file" && lead.kind !== "finding") continue;
    const source = lead.kind === "file" ? lead.ref_id
      : (await one<{ source_id: string }>(app.db, "select source_id from source_findings where id=?", lead.ref_id))?.source_id;
    if (source && (!await one(app.db, "select 1 from sources where id=? and space_id=? and deleted_at is null", source, space)
        || await sourceVisible(app, userId, source) !== true)) throw new HttpError(403, "核查材料已移走或不可见");
  }
  const alsoRead = readScope ?? (await all<{ id: string }>(app.db, "select id from spaces")).map(s => s.id);
  const r = await runRole(app, { role, spaceId: space, spaces: [space], alsoRead, readScope: readScope ?? undefined, task: await scoutTask(app, space, leads, ctx.run.kind, userId), runId: ctx.run.id, userId, signal: ctx.signal, onEvent: (e: { type: string }) => ctx.event(e.type, e) });
  const after = await all<{ outcome: string | null }>(app.db, "select outcome from distill_leads where id in (select value from json_each(?))", JSON.stringify(ids));
  const count = (o: string) => after.filter((l) => l.outcome === o).length;
  return { quiet: true, leads: ids.length, nominated: count("nominated"), covered: count("covered"), notDefinition: count("not_definition"), notKnowledge: count("not_knowledge"), nothing: count("nothing"), unclear: count("unclear"), summary: truncate(r.text.trim(), 1500) };
}

// ---------------------------------------------------------------- batches

/** Whose quota a role's run for this account would start on now and how many pages at a time, or why no AI can take it. */
async function roleAccount(app: App, role: RoleName, userId: string): Promise<{ payer: string; pages: number } | { problem: string }> {
  try {
    return await (await import("../../kernel/agent/run/profiles.ts")).startingAccount(app, role, userId);
  } catch (e) {
    return { problem: (e as Error).message };
  }
}

/** Why a role's run could not start on an AI now; null when it could. */
export async function roleBlocked(app: App, role: RoleName, userIdGiven?: Awaited<ReturnType<typeof hostAccount>>["userId"]): Promise<string | null> {
  const userId = userIdGiven === undefined ? (await hostAccount(app)).userId : userIdGiven;
  const r = await roleAccount(app, role, userId);
  return "problem" in r ? r.problem : null;
}

/** How much a page nomination was asked for lately: what nobody asked about is written last, never dropped. */
async function pageDemand(app: App, rows: NominationRow[], questions: Question[], at: number, demand: Map<string, number>) {
  const since = new Date(at - DEMAND_DAYS * DAY).toISOString();
  const queries = questions.filter(q => q.space === rows[0].space_id).map(q => q.words);
  for (const n of rows) {
    const words = new Set(terms(`${n.object ?? ""} ${n.conclusion}`));
    let score = 0;
    for (const query of queries) if (matchedQueryWords(query, words)) score++;
    if (n.created_at > since && (n.corrected || n.origin === "sweep" || n.origin === "backfill" ||
        (n.origin === "scout" && await one(app.db, "select 1 from distill_leads where nomination = ? and kind = 'miss'", n.id)))) score++;
    demand.set(n.id, score);
  }
}

type Batch = { space: string; group: string; userId: string; ids: string[] };
type Line = { turns: { key: string; rs: NominationRow[]; userId: string; last: string }[]; demand: Map<string, number>; slow: Awaited<ReturnType<typeof eligibleGroups>>["slow"] };

export const nextBatch = async (app: App, at = Date.now()): Promise<Batch | null> => pickBatch(app, await waitingLine(app, at));

/** The groups that are due, the first in line first, each with the account that writes it. */
async function waitingLine(app: App, at: number, waiting?: Awaited<ReturnType<typeof waitingGroups>>, observe = false): Promise<Line> {
  const queue = waiting ?? await waitingGroups(app, at);
  const { ready, slow, states } = await eligibleGroups(app, at, queue);
  if (observe) await observeReady(app, at, states);
  // Take turns: the group written longest ago goes first, then the larger. By size alone the data
  // definitions, which come by the hundred, took every batch of the day and cases, experience and methods waited.
  // 只看近 30 天的批次：更早写的和没写过一样，都在最前。
  const batches = await all<{ space_id: string; user_id: string; grp: string; at: string }>(app.db,
    "select space_id, user_id, json_extract(input, '$.group') grp, created_at at from runs where kind = 'distill' and created_at >= ? order by created_at desc", new Date(at - DEMAND_DAYS * DAY).toISOString());
  const demand = new Map<string, number>();
  const turns = ready.map(({ key, rs, userId }) => ({ key, rs, userId, last: batches.find(b => `${b.space_id}\u0000${b.grp}` === key)?.at ?? "" }))
    .sort((a, b) => a.last.localeCompare(b.last) || b.rs.length - a.rs.length || a.rs[0].created_at.localeCompare(b.rs[0].created_at));
  for (const { rs } of turns) if (isPages(rs)) await pageDemand(app, rs, queue.questions, at, demand);
  // 轮到页面时写的是这个账号最常被问的空间（pickBatch），不一定是排在最前的那个。所以它的 n 个空间按最近 n 批页面排：
  // 每写一批，最前的那次就用掉了；各按各的上一批排，没被选中的会一直占着最前，别的类别轮不到。
  for (const userId of new Set(turns.map(t => t.userId))) {
    const pages = turns.filter(t => t.userId === userId && isPages(t.rs));
    const written = batches.filter(b => b.user_id === userId && b.grp === "page");
    pages.forEach((t, i) => { t.last = written[pages.length - 1 - i]?.at ?? ""; });
  }
  return { turns: turns.sort((a, b) => a.last.localeCompare(b.last)), demand, slow };
}

/** The batch whose turn it is, leaving out the spaces and the people in `skip`. */
function pickBatch(app: App, { turns, demand, slow }: Line, skip?: { spaces: ReadonlySet<string>; users: ReadonlySet<string> }): Batch | null {
  const eligible = turns.filter(t => !skip?.spaces.has(t.rs[0].space_id) && !skip?.users.has(t.userId));
  // 轮到页面才比较这个账号各空间的最高分，同分沿用轮转顺序。
  let next = eligible[0];
  if (!next) return null;
  if (isPages(next.rs)) {
    let highest = -1;
    for (const turn of eligible.filter(t => t.userId === next.userId)) {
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

/** 新空间有到期的页面提名：先起一次自动规划，由它交目录提纲的提议。一个空间一天最多一次。 */
async function startOutlines(app: App, at: number, groups: Map<string, NominationRow[]>): Promise<Run[]> {
  return seqFlatMap([...groups.values()], async (rs) => {
    const spaceId = rs[0].space_id, userId = await spaceJobUser(app, spaceId);
    if (!isPages(rs) || !due(rs, at) || await pagesWait(app, spaceId) !== "draft" || !userId || !await can(app, userId, "wiki.write", spaceId)) return [];
    if (await one(app.db, "select 1 from runs where kind = 'wiki-plan' and space_id = ? and (created_at >= ? or status in ('queued','running'))", spaceId, new Date(at - DAY).toISOString())) return [];
    return [await generateWiki(app, { spaceId, userId, auto: true })];
  });
}

/**
 * Called on the patrol's tick: settle what writing runs finished, queue new leads and the next lead check,
 * and queue the next writing batches. A space is written for the account it belongs to, on the AI that account
 * may use, one batch at a time with its pages, so that a plan sees the pages of the one before. Whose quota it spends
 * bounds the rest: a day's share, and no further batch while the pages still to come keep that AI busy
 * (`pagesAtOnce`). Several batches are written side by side, and one that cannot start leaves its turn to the next in line.
 */
export async function scheduleDistill(app: App, at = Date.now()): Promise<Run[]> {
  // The patrol calls this from the core; with the wiki module off nothing is checked or written.
  if (!moduleEnabled("wiki")) return [];
  await settleWrites(app);
  await queueLeads(app);
  const started = await scheduleScout(app, at);
  const { runsPerDay, parallel } = limits(app).writing;
  if (!wikiWritesItself(app) || !runsPerDay) {
    if (await one(app.db, "select 1 from distill_nominations where status = 'pending' and ready_since is not null limit 1"))
      await run(app.db, "update distill_nominations set ready_since = null where status = 'pending' and ready_since is not null");
    if (!wikiWritesItself(app)) return started;
  }
  const waiting = await waitingGroups(app, at);
  started.push(...await startOutlines(app, at, waiting.groups));
  if (!runsPerDay) return started;
  const writing = await all<{ batch: string | null; space_id: string; payer: string; plans: string | null }>(app.db, `select case when r.kind = 'distill' then r.id when b.kind = 'distill' then b.id end batch,
    r.space_id, coalesce(r.payer_id, b.payer_id, r.user_id) payer, case when r.kind = 'distill' then r.input end plans
    from runs r left join runs b on b.id = r.parent_id where r.status in ('queued','running') and r.kind in ('distill','wiki-write','wiki-resolve')`);
  const batches = writing.filter(r => r.batch);
  let room = parallel - new Set(batches.map(r => r.batch)).size;
  const line = await waitingLine(app, at, waiting, true);
  if (room <= 0) return started;
  // 每个账号还要写几页：排队和在写的，加上还在规划的（一条提名最多一页；别的类别一批只占一个位子）。
  const ahead = new Map<string, number>(), add = (payer: string, n: number) => ahead.set(payer, (ahead.get(payer) ?? 0) + n);
  const toCome = (b: { group?: string; ids?: string[] }) => b.group === "page" ? b.ids?.length ?? 1 : 1;
  for (const r of writing) add(r.payer, toCome(json(r.plans, {})));
  const today = new Map((await all<{ payer: string; n: number }>(app.db, "select coalesce(payer_id, user_id) payer, count(*) n from runs where kind = 'distill' and created_at >= ? group by 1",
    new Date(at - DAY).toISOString())).map(r => [r.payer, r.n]));
  const skip = { spaces: new Set(batches.map(r => r.space_id)), users: new Set<string>() };
  for (let next = pickBatch(app, line, skip); next && room > 0; next = pickBatch(app, line, skip)) {
    const { space, userId } = next;
    skip.spaces.add(space);
    const ai = await roleAccount(app, "wiki-writer", userId);
    if ("problem" in ai || (ahead.get(ai.payer) ?? 0) >= ai.pages || (today.get(ai.payer) ?? 0) >= runsPerDay) { skip.users.add(userId); continue; }
    if (userId !== await spaceJobUser(app, space) || !await can(app, userId, "space.read", space)) continue;
    if (next.group === "data") {
      const rows = (await rowsOf(app, next.ids)).filter(n => n.status === "pending" && n.space_id === space && !n.batch_run);
      next.ids = (await writableData(app, rows)).map(n => n.id);
      if (!next.ids.length) continue;
    }
    started.push(await startBatch(app, next, userId));
    add(ai.payer, toCome(next));
    today.set(ai.payer, (today.get(ai.payer) ?? 0) + 1);
    room--;
  }
  return started;
}

export async function startBatch(app: App, next: { space: string; group: string; ids: string[] }, userId: string) {
  const label = next.group === "page" ? "案例和知识页" : next.group === "method" ? "查法" : next.group === "experience" ? "经验" : next.group === "file" ? "工作文件" : "数据口径";
  const r = await createRun(app, { kind: "distill", spaceId: next.space, userId, title: `沉淀${label}（${next.ids.length} 条提名）`, input: { ids: next.ids, group: next.group } });
  await run(app.db, "update distill_nominations set batch_run = ?, ready_since = null, updated_at = ? where id in (select value from json_each(?))", r.id, now(), JSON.stringify(next.ids));
  return r;
}

/** 只检查本次要写的一批，避免每次巡检都逐条查全部积压提名的权限。 */
async function writableData(app: App, rows: NominationRow[]) {
  const blocked = await seqFilter(rows, async n => !dataEnabled() || !await dataWritable(app, n));
  for (const n of blocked) await holdData(app, n);
  return rows.filter(n => !blocked.includes(n));
}

/** Run kind `distill`, registered by the wiki module (module/data.ts). */
export async function runDistill(ctx: RunContext) {
  const app = ctx.app;
  const space = ctx.run.spaceId!;
  const { ids = [], group } = ctx.run.input as { ids?: string[]; group?: string };
  let pending = (await rowsOf(app, ids)).filter((n) => n.status === "pending");
  if (pending.some(n => (n.kind === "data") !== (group === "data"))) throw new HttpError(403, "口径提名与写作批次不匹配");
  if (pending.some(n => n.space_id !== space || (n.batch_run && n.batch_run !== ctx.run.id)))
    throw new HttpError(403, "提名已换空间或不属于本批");
  if (group === "data") pending = await writableData(app, pending);
  if (!pending.length) return { quiet: true, summary: "这批提名都已经有结论了" };
  const { runRole } = await import("../../kernel/agent/run/runner.ts");
  const { userId } = await requireSpaceJob(app, ctx.run);
  const readable = async (material: NominationRow[]) => {
    if ((await requireSpaceJob(app, ctx.run)).userId !== userId) throw new HttpError(403, "提名写作账号已变化");
    if (group === "page") await requirePerm(app, userId, "wiki.write", space);
    const requested = await readSpacesFor(app, space, material);
    const allowed = await runReadScope(app, ctx.run.id, requested);
    if (allowed.length !== requested.length) throw new HttpError(403, "提名的原始材料已不可读");
    return allowed;
  };
  // Beside the nominations' own spaces, which all must stay readable: what any writer of this space reads, as far as this account may.
  const along = async (from: string[], slug?: string) => {
    const spaces = new Set(from);
    for (const id of await runReadScope(app, ctx.run.id, await pageSpaces(app, space, slug))) if (await can(app, userId, "space.read", id)) spaces.add(id);
    return [...spaces];
  };
  const writerScope = await runSpaceLimit(app, ctx.run.id);
  const changed: NominationRow[] = [];
  const list = await seqFilter(pending, async n => {
    const refs = json<string[]>(n.refs, []);
    const kept = await readableRefs(app, userId, writerScope, refs);
    const removed = kept.length !== refs.length;
    // 原空间是整条提名的来源，删掉运行引用也不能绕过它。
    if ((n.origin_space && writerScope && !writerScope.includes(n.origin_space)) || (removed && !kept.length)) {
      n.status = "rejected";
      n.note = UNREADABLE_NOTE;
    }
    if (removed || n.status === "rejected") {
      n.refs = JSON.stringify(kept);
      if (removed && n.task_id && n.wrong) n.wrong = await taskCorrection(app, n.task_id, new Set(kept), n.wrong);
      changed.push(n);
    }
    return n.status === "pending";
  });
  const skipped = pending.length - list.length;
  const readSpaces = group === "data" ? await readable(list) : await along(await readable(list));
  for (const n of changed)
    await run(app.db, "update distill_nominations set refs = ?, wrong = ?, status = ?, note = ?, updated_at = ? where id = ?", n.refs, n.wrong, n.status, n.note, now(), n.id);
  const on = (e: { type: string }) => ctx.event(e.type, e);
  let summary = "";
  if (list.length && group === "page") {
    list.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    const r = await runRole(app, { role: "wiki-planner", stageKey: "distill/plan", spaceId: space, spaces: [space], alsoRead: readSpaces, readScope: readSpaces, task: await pageTask(app, space, list), runId: ctx.run.id, userId, signal: ctx.signal, onEvent: on, addTools: ["settle_nominations", "read_run"], denyTools: NO_METHOD_TOOLS, ...await plannerAI(app, ctx.run, userId) });
    await readable(list);
    summary = r.text.trim();
    // Pages the plan names, each written and checked by the usual writing run, with the nominations settled into it.
    const plan = (json<{ plan?: { slug: string; title: string; kind: string; question: string; outline: string; entry_points: string[]; section?: string; who?: string }[] }>((await one<{ output: string }>(app.db, "select output from runs where id = ?", ctx.run.id))?.output ?? "{}", {}).plan ?? []);
    const into = new Map<string, NominationRow[]>();
    for (const n of (await rowsOf(app, ids)).filter((x) => x.status === "pending" && x.write_run === null && x.note.startsWith("page:"))) {
      const slug = namedPage(n.note);
      into.set(slug, [...(into.get(slug) ?? []), n]);
    }
    const briefs = [...plan, ...[...into].filter(([slug]) => !plan.some((p) => p.slug === slug)).map(([slug, ns]) => briefFor(ns[0], slug))].slice(0, limits(app).writing.pagesPerBatch);
    const written = new Set((await all<{ input: string }>(app.db, "select input from runs where parent_id = ? and space_id=? and user_id=? and kind = 'wiki-write' limit 1000", ctx.run.id, space, userId)).map(r => json<{ brief?: { slug?: string } }>(r.input, {}).brief?.slug));
    // 新页提名到规划这一步才有确定的标题和路径。没有交计划时也会按结算里的路径补一份简报。
    const shelved = await listShelved(app, userId, space);
    for (const b of briefs) {
      if (written.has(b.slug)) continue;
      const ns = into.get(b.slug) ?? [];
      if (isWikiKnowledgePage(space, b.slug, b.kind) && matchesShelved(shelved, b.slug, b.title)) {
        const requested = await seqSome(ns, n => requestedPage(app, n.run_id));
        summary = `${b.slug}：${requested ? "有一页收起了，恢复它可能更快" : "这页已经收起"}\n${summary}`;
        if (!requested) {
          for (const n of ns) await run(app.db, "update distill_nominations set status = 'rejected', note = ?, updated_at = ? where id = ?", "这页已经收起", now(), n.id);
          continue;
        }
      }
      const material = ns.length ? ns : list;
      const evidence = await readable(material), allowed = await along(evidence, b.slug);
      const w = await createRun(app, { kind: "wiki-write", spaceId: space, title: `沉淀：${b.title}`, parentId: ctx.run.id, userId,
        input: { brief: b, readSpaces: allowed, spaces: allowed, evidenceSpaces: evidence, distillEvidence: true, gate: true, distill: ns.map((n) => n.id), existed: pageExists(app, space, b.slug), instructions: `这页来自提名。用 read_run 核对排查时实际执行的查询和结果，再回到材料核实、引用。\n${(await seqMap(material, (n) => nominationText(app, n))).join("\n")}` } });
      await run(app.db, "update distill_nominations set write_run = ?, updated_at = ? where id in (select value from json_each(?))", w.id, now(), JSON.stringify(ns.map((n) => n.id)));
    }
  } else if (list.length) {
    const method = group === "method";
    const files = group === "data" || group === "file";
    const task = method ? await methodTask(app, space, list) : group === "data" ? await dataTask(app, space, list, userId) : group === "file" ? await fileTask(app, space, list) : await experienceTask(app, space, list);
    const tools = ["settle_nominations", "read_run", ...(method ? METHOD_TOOLS : files ? ["write_file"] : ["remember", "supersede", "recall", "list_memory_folders"])];
    const scope = method ? { investigationTools: [...tools, "search", "read_source"] } : { denyTools: NO_METHOD_TOOLS };
    const r = await runRole(app, { role: "wiki-writer", stageKey: "distill/write", spaceId: space, spaces: [space], alsoRead: readSpaces, readScope: readSpaces, task, runId: ctx.run.id, userId, signal: ctx.signal, onEvent: on, addTools: tools, ...scope });
    await readable(list);
    summary = r.text.trim();
  }
  // What the batch left without a word goes back to wait once more; pages past its share go first in the next.
  for (const n of (await rowsOf(app, ids)).filter((n) => n.status === "pending" && !n.write_run)) {
    const later = n.note.startsWith("later:");
    if (n.note.startsWith("page:")) await putOff(app, n.id, namedPage(n.note), n.note.split("\n").slice(1).join("\n"));
    else if (!later || n.batch_run) await goBack(app, n, "写作两次都没有给出结论", later ? n.note : ""); // without a batch it was put off just now
  }
  const after = await rowsOf(app, ids);
  const count = (s: NominationStatus) => after.filter((n) => n.status === s).length;
  if (skipped) summary = [`${skipped} 条因依据读不到没有写。`, summary].filter(Boolean).join("\n");
  return { quiet: true, nominations: ids.length, written: count("written"), merged: count("merged"), rejected: count("rejected"), insufficient: count("insufficient"), writing: after.filter((n) => n.status === "pending" && n.write_run).length, summary: truncate(summary, 1500) };
}

/** Another batch takes it; the second time it waits for what it cites to change, with why. */
async function goBack(app: App, n: NominationRow, why: string, note: string) {
  const tries = n.tries + 1, stop = tries >= MAX_TRIES;
  await run(app.db, "update distill_nominations set write_run = null, batch_run = null, tries = ?, status = ?, note = ?, updated_at = ? where id = ?",
    tries, stop ? "insufficient" : "pending", stop ? truncate(`${why}，引用的材料有更新时再写`, 300) : note, now(), n.id);
}

/**
 * A published page counts as written (a new page) or merged (the page was there), also when its check ended
 * with points still open: they are on the page (its check record and open questions), where the nightly audit
 * and later material take them up. A writer that stopped for lack of material leaves the nomination waiting
 * for that material; a failed run waits for another batch, and one that never got an AI does not count as tried.
 */
export async function settleWriteRun(app: App, r: Run) {
  if (!moduleEnabled("wiki")) return;
  const ids = (r.input as { distill?: string[] }).distill;
  if (!ids?.length || (r.status !== "done" && r.status !== "failed" && r.status !== "cancelled")) return;
  const { page, published, stayQuiet } = r.output, held = heldPage(r);
  const slug = (r.input as { brief?: { slug?: string } }).brief?.slug ?? "";
  const space = r.spaceId ?? "";
  const saved = r.status === "done" && published === true && page;
  const before = !!(r.input as { existed?: boolean }).existed;
  await tx(app.db, async () => {
    for (const n of await rowsOf(app, ids)) {
      if (n.status !== "pending" || n.write_run !== r.id) continue;
      if (r.status === "done" && stayQuiet) {
        await run(app.db, "update distill_nominations set status = 'insufficient', note = ?, updated_at = ? where id = ?", String(stayQuiet), now(), n.id);
      } else if (r.status === "done" && held) {
        // 判了不单独成页，不算没写成。要并进已有页的已经改由那次修改结算（outline/gate.ts）。
        await run(app.db, "update distill_nominations set status = 'rejected', note = ?, updated_at = ? where id = ?", truncate(`没有单独成页：${held.reason}`, 300), now(), n.id);
      } else if (saved) {
        await run(app.db, "update distill_nominations set status = ?, result = ?, written_at = ?, updated_at = ? where id = ?", before ? "merged" : "written", JSON.stringify([`page:${space}/${slug}`]), now(), now(), n.id);
      } else if (noAITook(r.error)) {
        await run(app.db, "update distill_nominations set write_run = null where id = ?", n.id);
        await putOff(app, n.id, slug, "上次没等到可用的 AI");
      } else await goBack(app, n, `页面 ${slug} 两次都没有写成`, "");
    }
  });
}

/** Writing runs that ended while nobody was listening (a restart): settled on the next tick. */
export async function settleWrites(app: App) {
  if (dataEnabled()) await reviewDataQueue(app);
  // Planned again only when a material the nomination names changed. One that names none stays as it is:
  // any new material in the space would send it round again, and the writer would stop for the same reason.
  for (const n of await all<NominationRow>(app.db, "select * from distill_nominations where status = 'insufficient'")) {
    const changed = await seqSome(refsIn([...json<string[]>(n.refs, []), n.detail].join("\n")), async ref => {
      const source = await resolveSourceRef(app, n.space_id, ref.slice(4).split("#")[0]);
      return source && await one(app.db, "select 1 from sources where id = ? and deleted_at is null and updated_at > ?", source.id, n.updated_at);
    });
    if (changed)
      await run(app.db, "update distill_nominations set status = 'pending', batch_run = null, write_run = null, tries = 0, updated_at = ? where id = ?", now(), n.id);
  }
  for (const w of await all<{ write_run: string }>(app.db, "select distinct write_run from distill_nominations where status = 'pending' and write_run is not null")) {
    try {
      const r = await getRun(app, w.write_run);
      if (r.status === "done" || r.status === "failed" || r.status === "cancelled") await settleWriteRun(app, r);
    } catch {
      await run(app.db, "update distill_nominations set write_run = null, batch_run = null where write_run = ?", w.write_run);
    }
  }
  // A batch run that is gone or ended without settling everything: its nominations wait again.
  await run(app.db, `update distill_nominations set batch_run = null where status = 'pending' and write_run is null and batch_run is not null
    and not exists(select 1 from runs r where r.id = batch_run and r.status in ('queued','running'))`);
}

// ---------------------------------------------------------------- what came of it (数据页)

/**
 * The numbers the data page shows: nominated, written by sort, merged, rejected, short of material, earlier
 * writes sent back after a correction, and how often what was written got used afterwards — pages read,
 * memories recalled and used, entries cited — plus the backfill's progress.
 */
export async function distillStats(app: App, o: { from: string; to: string; spaces: string[] | null; readable?: string[] | null; current?: boolean }) {
  const visible = (n: NominationRow) => (!o.spaces || o.spaces.includes(n.space_id)) &&
    (!o.readable || !n.origin_space || o.readable.includes(n.origin_space));
  const rows = (await all<NominationRow>(app.db, "select * from distill_nominations where created_at >= ? and created_at < ?", o.from, o.to)).filter(visible);
  const completed = (await all<NominationRow>(app.db, "select * from distill_nominations where written_at >= ? and written_at < ? and status in ('written','merged')", o.from, o.to)).filter(visible);
  const done = rows.filter((n) => n.status === "written" || n.status === "merged");
  const results = done.flatMap((n) => json<string[]>(n.result, []).map((r) => ({ n, r })));
  // We do not track the use of a specific skill edit.
  const used = await seqMap(results.filter(({ r }) => !r.startsWith("skill:")), async ({ n, r }) => {
    const after = n.written_at ?? n.updated_at;
    if (r.startsWith("page:")) {
      const [space, ...slug] = r.slice(5).split("/");
      return { n, r, uses: (await one<{ n: number }>(app.db, "select coalesce(sum(n), 0) n from page_reads where space_id = ? and slug = ? and day >= ?", space, slug.join("/"), after.slice(0, 10)))?.n ?? 0 };
    }
    if (r.startsWith("mem:")) return { n, r, uses: (await one<{ n: number }>(app.db, "select count(*) n from memory_recalls where memory_id = ? and used = 1 and at >= ?", r.slice(4), after))?.n ?? 0 };
    return { n, r, uses: (await one<{ n: number }>(app.db, "select count(*) n from source_cites where source_id = ? and at >= ?", r.slice(4).replace(/#.*$/, ""), after))?.n ?? 0 };
  });
  // Earlier writes sent back after a correction, and which of them the review changed: a memory rewritten
  // (superseded) or retracted, a page whose checked rewrite was saved.
  const rechecks = await seqMap(await seqFilter(await all<{ target: string; task_id: string; run_id: string | null; at: string }>(app.db, "select target, task_id, run_id, at from distill_rechecks where at >= ? and at < ?", o.from, o.to), async (x) => !o.spaces || o.spaces.includes(x.target.startsWith("mem:") ? (await one<{ space_id: string }>(app.db, "select space_id from memories where id = ?", x.target.slice(4)))?.space_id ?? "" : x.target.slice(5).split("/")[0])), async (x) => {
      const changed = x.target.startsWith("mem:")
        ? !!await one(app.db, "select 1 from memories where id = ? and reviewed_at >= ? and review_verdict in ('rewrite','retract')", x.target.slice(4), x.at)
        : !!x.run_id && !!await one(app.db, "select 1 from runs where id = ? and status = 'done' and json_extract(output, '$.page') is not null", x.run_id);
      const pending = x.target.startsWith("mem:") ? !!await one(app.db, "select 1 from memories where id = ? and reviewed_at is null", x.target.slice(4)) : !!x.run_id && !!await one(app.db, "select 1 from runs where id = ? and status in ('queued','running')", x.run_id);
      return { ...x, changed, pending };
    });
  const queue = o.current === false ? [] : await writingQueue(app, o);
  const waits = new Map(queue.filter(r => r.state === "outline" || r.state === "held").map(r => [r.n.id, r.why]));
  return { rows, done, used, rechecks, completed, queue, waits, backfill: await backfillProgress(app) };
}

// ---------------------------------------------------------------- tasks swept before nominating existed

/** Tasks one backfill run reads for nominations; runs a day (newest tasks first). */
export const BACKFILL_BATCH = 15;
export const BACKFILL_RUNS_PER_DAY = 6;

/**
 * Tasks the sweep handed in before it could nominate (or whose run ended before it did): newest first,
 * each read once. Only tasks someone actually did something for: a task nobody answered is not material.
 */
export async function backfillPending(app: App, limit = limits(app).backfill.batch) {
  return (await all<{ id: string }>(app.db, "select id from reply_tasks where nominated_at is null and rounds > 0 order by last_at desc limit ?", limit)).map((r) => r.id);
}

export async function backfillProgress(app: App) {
  return { ...(await one<{ all: number; done: number }>(app.db, "select count(*) \"all\", coalesce(sum(nominated_at is not null), 0) done from reply_tasks where rounds > 0"))!, started: await backlogStarted(app, "tasks") };
}

/**
 * When the sweep has no answers waiting: the next backfill run, under the sweep's own judge and hours,
 * a few a day. The caller (`scheduleOutcomeReview`) has checked the judge and that nothing else runs.
 */
export async function backfillRun(app: App, at = Date.now()) {
  if (!app.config.members.ownerSeesPersonal || !await backlogStarted(app, "tasks")) return null;
  const since = new Date(at - DAY).toISOString();
  if (((await one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'outcome-review' and json_extract(input, '$.nominate') is not null and created_at >= ?", since))?.n ?? 0) >= limits(app).backfill.runsPerDay) return null;
  const ids = await backfillPending(app);
  if (!ids.length) return null;
  const { userId, spaceId } = await hostAccount(app);
  return createRun(app, { kind: "outcome-review", userId, spaceId, title: `回扫提名（补以前的 ${ids.length} 件）`, input: { nominate: ids } });
}
