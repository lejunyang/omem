import type { App } from "../core/app.ts";
import { all, one, run, tx } from "../core/db.ts";
import { findSpace } from "../core/spaces.ts";
import { accessibleSpaces, OWNER, scopeFor } from "../core/users.ts";
import { can, canReadRun } from "../auth/permissions.ts";
import { HttpError, json, localStamp, newId, now, truncate } from "../core/util.ts";
import { createRun, getRun, registerHandler, type Run, type RunContext } from "../agents/runs.ts";
import { findSkill } from "../agents/specs.ts";
import { CATALOG_PATH, catalogOf, DEF_DIR, datedSections, listDefinitions } from "../data/definitions.ts";
import { listPages, pageExists } from "./store.ts";

/**
 * What is worth keeping from the day's work, and who writes it.
 *
 * The sweep (agents/outcome-review.ts) reads every answered task with a model chosen to be cheap and
 * steady, not strong. It may say a task is worth keeping and as what — an investigation case, a piece of
 * knowledge for a page, an experience for next time, a data definition or a query method — with a one-line conclusion,
 * where it belongs and on what grounds (`nominate_distill`). The item role does the same when an item is
 * settled. It never writes the thing itself. Data lookups the sweep recorded (`data_queries`) and
 * documents 整理 found defining a data object (findings of kind `definition`) become data nominations
 * on their own.
 *
 * The writing is the Wiki roles' (whatever AI the owner gives them): the host gathers nominations of one
 * space and one sort into a batch and runs it (`distill`): pages are planned by `wiki-planner` (merge into
 * which page, a new case page, or not at all) and written by `wiki-writer` through the usual checked
 * writing run; experiences become memories, methods go into skills, and data definitions become entries
 * under `数据/口径/`, all by `wiki-writer`. Each nomination ends written, merged into what was there, rejected
 * (with a reason) or left for the owner, and points at what it became.
 *
 * Where a run that answered had already written a memory or a page, and the task was later corrected,
 * those go back to their usual reviewers with what came of it (`reviewCorrected`): memories to the
 * memory review, pages to a checked rewrite.
 */

export const NOMINATION_KINDS = ["case", "knowledge", "experience", "data", "method"] as const;
export type NominationKind = (typeof NOMINATION_KINDS)[number];
export const KIND_LABELS: Record<NominationKind, string> = { case: "排查案例", knowledge: "知识点", experience: "经验", data: "数据口径", method: "查法" };
const METHOD_TOOLS = ["list_skills", "read_skill", "save_skill"];
const NO_METHOD_TOOLS = ["list_skills", "save_skill"];
export type NominationStatus = "pending" | "written" | "merged" | "rejected" | "owner";
export const STATUS_LABELS: Record<NominationStatus, string> = { pending: "待写", written: "已写", merged: "并进了已有的", rejected: "否了", owner: "要主人看" };
type Origin = "sweep" | "backfill" | "item" | "queries" | "ingest" | "review";
type Existing = { memories?: string[]; pages?: string[]; files?: string[] };

export type NominationRow = {
  id: string; kind: NominationKind; conclusion: string; why: string; space_id: string; origin_space: string | null;
  task_id: string | null; item_id: string | null; finding_id: string | null; query_id: string | null; topic: string; object: string | null;
  corrected: number; wrong: string | null; refs: string; existing: string; status: NominationStatus; note: string; result: string;
  batch_run: string | null; write_run: string | null; origin: Origin; by: string | null; run_id: string | null; tries: number;
  created_at: string; updated_at: string; written_at: string | null;
};

const DAY = 86400_000;
/** One batch: so many nominations of one space and one sort (pages and experiences), or data lookups. */
export const BATCH = 10;
export const DATA_BATCH = 25;
/** A sort of a space is written once it has this many waiting, or its oldest has waited this long. */
const READY = 3;
const WAIT_MS = 2 * DAY;
/** Writing runs a day (each batch is one; a page batch also queues its checked page writes). */
export const RUNS_PER_DAY = 8;
/** Pages one batch may write: a planner that wants more leaves the rest for the next batch. */
const PAGES_PER_BATCH = 4;
/** A nomination a batch left without a word goes back once, then to the owner. */
const MAX_TRIES = 2;

const groupOf = (kind: NominationKind) => (kind === "case" || kind === "knowledge" ? "page" : kind);
const runsOf = (app: App, taskId: string) => all<{ run_id: string }>(app.db, "select run_id from reply_outcomes indexed by reply_outcomes_task where task_id = ? order by at", taskId).map((r) => r.run_id);

/** What the runs behind a task (or an item) wrote at the time: memories, pages, work files. */
export function existingWrites(app: App, o: { runs?: string[]; item?: string | null }): Existing {
  const runs = JSON.stringify(o.runs ?? []);
  const memories = all<{ id: string }>(app.db, "select id from memories where status = 'active' and run_id in (select value from json_each(?))", runs).map((r) => r.id);
  const pages = all<{ p: string }>(app.db, "select distinct space_id || '/' || slug p from page_writes where run_id in (select value from json_each(?))", runs).map((r) => r.p);
  const files = all<{ id: string }>(app.db, `select id from sources where kind = 'work' and deleted_at is null and (json_extract(meta, '$.runId') in (select value from json_each(?))
    ${o.item ? "or json_extract(meta, '$.links.item') = ?" : ""}) order by updated_at desc limit 12`, runs, ...(o.item ? [o.item] : [])).map((r) => r.id);
  return { ...(memories.length ? { memories } : {}), ...(pages.length ? { pages } : {}), ...(files.length ? { files } : {}) };
}

/** The space a task's answers were given in (the space most of its runs were in). */
function taskSpace(app: App, runs: string[]) {
  const rows = all<{ space_id: string | null; n: number }>(app.db, "select space_id, count(*) n from runs where id in (select value from json_each(?)) group by 1 order by 2 desc", JSON.stringify(runs));
  return rows.find((r) => r.space_id)?.space_id ?? "personal";
}

/**
 * Whether writing what came from `origin` into `target` lets more people read it than could read the
 * material: anything from a personal space or a one-to-one chat going elsewhere. Such a nomination waits
 * for the owner instead of being written.
 */
function widens(app: App, origin: string, target: string, chatId: string | null) {
  if (origin === target) return false;
  const o = findSpace(app, origin);
  if (!o || o.kind === "personal") return true;
  if (chatId && one(app.db, "select 1 from lark_cursors where chat_id = ? and kind = 'p2p' limit 1", chatId)) return true;
  // A business space's material may go to a space every reader of it can read too: the same people at least.
  const readers = (space: string) => new Set(all<{ user_id: string }>(app.db, "select id user_id from users where disabled_at is null").map((u) => u.user_id).filter((u) => { const s = accessibleSpaces(app, u); return s === null || s.includes(space); }));
  const from = readers(origin), to = readers(target);
  return [...to].some((u) => !from.has(u));
}

/**
 * Who may nominate what: a sweep run, the tasks it handed in; a backfill run, the tasks it was given; a
 * settling item run, the items it was given. Returns the origin to record.
 */
export function nominatorOf(app: App, runId: string, o: { task?: string; item?: string }): Origin {
  const me = one<{ kind: string; input: string }>(app.db, "select kind, input from runs where id = ?", runId);
  const input = json<{ nominate?: string[]; checks?: { id: string }[] }>(me?.input, {});
  if (!o.task && !o.item && reviewOrigin(app, runId)) return "review";
  if (me?.kind === "outcome-review" && o.task) {
    if (input.nominate?.includes(o.task)) return "backfill";
    if (one(app.db, "select 1 from reply_tasks where id = ? and run_id = ?", o.task, runId)) return "sweep";
    throw new HttpError(403, `件 ${o.task} 不是这次回扫交的：先用 review_reply_outcomes 交这件，再提名`);
  }
  if (me?.kind === "item-settle" && o.item) {
    if ((input.checks ?? []).some((c) => c.id === o.item)) return "item";
    throw new HttpError(403, `事项 ${o.item} 不在这次收尾的事项里`);
  }
  throw new HttpError(403, "nominate_distill 只在回扫（task）、事项收尾（item）或本人复盘的运行里用");
}

function reviewOrigin(app: App, runId: string | null | undefined) {
  if (!runId) return null;
  const row = one<{ id: string; space_id: string; settings: string }>(app.db, `select c.id, c.space_id, c.settings from runs r join conversations c on c.id = json_extract(r.input,'$.conversationId')
    where r.id = ? and r.kind = 'ask' and coalesce(r.user_id,'owner') = 'owner' and c.user_id = 'owner' and c.channel = 'web'`, runId);
  const review = json<import("../agents/threads.ts").ThreadSettings>(row?.settings, {}).conversationReview;
  return row && review ? { id: row.id, space: row.space_id, review } : null;
}

export type NominateInput = {
  kind: NominationKind; conclusion: string; why?: string; space?: string; refs?: string[]; wrong?: string; object?: string; topic?: string;
  taskId?: string; itemId?: string; findingId?: string; queryId?: string; origin: Origin; by?: string; runId?: string | null; userId?: string; readScope?: string[] | null;
};

const evidenceRunId = (ref: string) => ref.startsWith("run:") ? ref.slice(4) : null;
const runLocation = (app: App, id: string) => one<{ space_id: string | null; chat_id: string | null }>(app.db,
  "select r.space_id, o.chat_id from runs r left join reply_outcomes o on o.run_id = r.id where r.id = ?", id);

/**
 * Record a nomination. One per task (or item) and kind while it waits: a second one for the same replaces
 * the first. Its space is where the material is, unless the nominator names another that the person it
 * came from may read; one that would let more people read it than could read the material waits for the
 * owner. What the runs wrote back then is kept with it, to be checked rather than written twice.
 */
export function nominate(app: App, input: NominateInput): { id: string; status: NominationStatus; note: string } {
  if (!NOMINATION_KINDS.includes(input.kind)) throw new HttpError(400, `kind 只能是 ${NOMINATION_KINDS.join(" / ")}`);
  const conclusion = input.conclusion.replace(/\s+/g, " ").trim();
  if (conclusion.length < 4) throw new HttpError(400, "conclusion 写一句结论");
  const task = input.taskId ? one<{ id: string; chat_id: string | null; title: string; type_id: string | null; topics: string; corrections: number; asker: string | null }>(app.db, "select id, chat_id, title, type_id, topics, corrections, asker from reply_tasks where id = ?", input.taskId) : null;
  if (input.taskId && !task) throw new HttpError(404, `没有件 ${input.taskId}`);
  // A task read again by the backfill (after a new kind such as 查法 was added) only adds kinds it never had.
  if (task && input.origin === "backfill" && one(app.db, "select 1 from distill_nominations where task_id = ? and kind = ? and coalesce(run_id, '') != ? limit 1", task.id, input.kind, input.runId ?? ""))
    throw new HttpError(409, `件 ${task.id} 以前已经提名过「${KIND_LABELS[input.kind]}」，这次只补以前没有的类别`);
  const item = input.itemId ? one<{ id: string; space_id: string; user_id: string | null }>(app.db, "select id, space_id, user_id from items where id = ?", input.itemId) : null;
  if (input.itemId && !item) throw new HttpError(404, `没有事项 ${input.itemId}`);
  const review = input.origin === "review" ? reviewOrigin(app, input.runId) : null;
  if (input.origin === "review" && !review) throw new HttpError(403, "没有本人的复盘会话");
  const runs = task ? runsOf(app, task.id) : review?.review.runIds.slice(-20) ?? [];
  const explicit = [...new Set((input.refs ?? []).map((r) => r.trim()).filter(Boolean))];
  const explicitRuns = explicit.map(evidenceRunId).filter((id): id is string => id !== null);
  if (input.kind === "method" && !explicitRuns.length) throw new HttpError(400, "查法的 refs 要写明实际执行查询的 run:<id>");
  const user = input.userId ?? OWNER;
  const scope = scopeFor(app, user, input.readScope ?? null);
  const locations = new Map<string, NonNullable<ReturnType<typeof runLocation>>>();
  const mayRead = (id: string) => {
    const r = runLocation(app, id);
    if (!r || (r.space_id && scope && !scope.includes(r.space_id)) || !canReadRun(app, user, id)) return false;
    locations.set(id, r);
    return true;
  };
  // Legacy host-generated data rows may outlive the run they recorded. Agent-supplied refs must resolve.
  if (input.origin !== "queries" && input.origin !== "ingest") {
    for (const id of explicitRuns) if (!mayRead(id)) throw new HttpError(404, `运行不存在或本次任务不能读取：run:${id}`);
  }
  const citedRuns = runs.filter(mayRead);
  const origin = review?.space ?? (input.origin === "queries" || input.origin === "ingest" ? input.space! : task ? taskSpace(app, runs) : item ? item.space_id : (input.space ?? "personal"));
  // Whose material it is: a member's conversation or item stays in what they may read.
  const person = task?.asker?.startsWith("user:") ? task.asker.slice(5) : item?.user_id ?? OWNER;
  let space = input.space?.trim() || origin;
  let note = "";
  if (!findSpace(app, space)) { note = `没有空间 ${space}，留在原空间`; space = origin; }
  const readable = accessibleSpaces(app, person);
  if (readable && !readable.includes(space)) { note = `${space} 不是这份材料的人能读的空间，留在原空间`; space = origin; }
  // A method goes into a skill as entry points and signals, never the material itself (roles/wiki-writer.md
  // 查法写进技能), so where the conversation happened does not hold it back for the owner.
  const owner = input.kind !== "method" && (widens(app, origin, space, task?.chat_id ?? null)
    || [...locations.values()].some((r) => r.space_id && widens(app, r.space_id, space, r.chat_id)));
  const existing = task ? existingWrites(app, { runs: citedRuns }) : item ? existingWrites(app, { item: item.id }) : {};
  const corrected = (task?.corrections ?? 0) > 0 || !!input.wrong?.trim();
  const wrong = input.wrong?.trim() || (corrected && task ? all<{ missing: string | null }>(app.db, "select missing from reply_outcomes where task_id = ? and missing is not null", task.id).map((r) => r.missing).join("；") : "") || null;
  const typeName = task?.type_id ? one<{ name: string }>(app.db, "select name from task_types where id = ?", task.type_id)?.name : null;
  const topic = input.topic?.trim() || (input.kind === "data" ? input.object?.trim() : null) || typeName || json<string[]>(task?.topics ?? "[]", [])[0] || "";
  const refs = [...new Set([...(review ? [`conv:${review.id}`] : []), ...explicit, ...citedRuns.map((r) => `run:${r}`), ...(item ? [`item:${item.id}`] : [])])].slice(0, 30);
  const status: NominationStatus = owner ? "owner" : "pending";
  if (owner) note = [note, `写进 ${space} 会让更多人读到材料中的内容，留给主人看`].filter(Boolean).join("；");
  const at = now();
  const same = input.queryId ? one<{ id: string }>(app.db, "select id from distill_nominations where query_id = ?", input.queryId)
    : input.findingId ? one<{ id: string }>(app.db, "select id from distill_nominations where finding_id = ?", input.findingId)
    : one<{ id: string }>(app.db, "select id from distill_nominations where status in ('pending','owner') and batch_run is null and kind = ? and ((? is not null and task_id = ?) or (? is not null and item_id = ?))", input.kind, task?.id ?? null, task?.id ?? null, item?.id ?? null, item?.id ?? null);
  const id = same?.id ?? newId("dn");
  run(app.db, `insert into distill_nominations(id, kind, conclusion, why, space_id, origin_space, task_id, item_id, finding_id, query_id, topic, object, corrected, wrong, refs, existing, status, note, origin, "by", run_id, created_at, updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    on conflict(id) do update set conclusion = excluded.conclusion, why = excluded.why, space_id = excluded.space_id, topic = excluded.topic, object = excluded.object, corrected = excluded.corrected,
      wrong = excluded.wrong, refs = excluded.refs, existing = excluded.existing, status = excluded.status, note = excluded.note, "by" = excluded."by", run_id = excluded.run_id, updated_at = excluded.updated_at`,
    id, input.kind, truncate(conclusion, 240), truncate(input.why?.trim() ?? "", 300), space, origin, task?.id ?? null, item?.id ?? null, input.findingId ?? null, input.queryId ?? null,
    truncate(topic, 60), input.object?.trim() || null, corrected ? 1 : 0, wrong ? truncate(wrong, 240) : null, JSON.stringify(refs), JSON.stringify(existing), status, note,
    input.origin, input.by ?? null, input.runId ?? null, at, at);
  return { id, status, note };
}

/**
 * A task someone corrected after the fact: what its runs wrote at the time goes back to its reviewer with
 * what came of it. Memories are reviewed again by the memory review (a rewrite supersedes the old one);
 * pages are rewritten through the checked writing run with the correction as the brief. Each only once.
 */
export async function reviewCorrected(app: App, taskId: string) {
  const t = one<{ id: string; title: string; corrections: number; outcome: string; note: string }>(app.db, "select id, title, corrections, outcome, note from reply_tasks where id = ?", taskId);
  if (!t || !t.corrections) return { memories: 0, pages: 0 };
  const missing = all<{ missing: string | null }>(app.db, "select missing from reply_outcomes where task_id = ? and missing is not null", taskId).map((r) => r.missing).filter(Boolean).join("；");
  const said = `回扫 ${t.id}：「${truncate(t.title, 60)}」后来被纠正${missing ? `（${truncate(missing, 120)}）` : ""}，这条是当时写的：对照最后的结论看还对不对，不对就改写`;
  const w = existingWrites(app, { runs: runsOf(app, taskId) });
  let memories = 0;
  const once = (target: string, runId: string | null = null) => Number(run(app.db, "insert or ignore into distill_rechecks(target, task_id, run_id, at) values(?,?,?,?)", target, t.id, runId, now()).changes) > 0;
  for (const id of w.memories ?? []) {
    if (!one(app.db, "select 1 from memories where id = ? and status = 'active'", id) || !once(`mem:${id}`)) continue;
    run(app.db, "update memories set reviewed_at = null, review_note = ? where id = ?", said, id);
    memories++;
  }
  let pages = 0;
  if (w.pages?.length) {
    const { generateWiki } = await import("./generate.ts");
    const bySpace = new Map<string, string[]>();
    for (const p of w.pages) { const [space, ...slug] = p.split("/"); bySpace.set(space, [...(bySpace.get(space) ?? []), slug.join("/")]); }
    for (const [space, slugs] of bySpace) {
      const live = slugs.filter((s) => pageExists(app, space, s) && !one(app.db, "select 1 from distill_rechecks where target = ?", `page:${space}/${s}`));
      if (!live.length) continue;
      try {
        const r = generateWiki(app, { spaceId: space, pages: live, focus: `这页有内容来自一次后来被纠正的回答（${truncate(t.title, 60)}${missing ? `：${truncate(missing, 120)}` : ""}）。对照那次对话最后的结论和原件核对相关段落，错的改掉，其余不动。` }) as { writeRuns?: string[] };
        for (const [i, id] of (r.writeRuns ?? []).entries()) once(`page:${space}/${live[i]}`, id);
        pages += live.length;
      } catch (e) {
        console.warn(`[omem] 被纠正的页面没能安排复核（${space}）：${(e as Error).message}`);
      }
    }
  }
  return { memories, pages };
}

// ---------------------------------------------------------------- what was there before this existed

/**
 * What was there before nominating existed is a one-time job of its own size (hundreds of recorded
 * lookups and judged tasks, days of writing runs, work files leaving search): it starts when the owner
 * says so, part by part, having seen what it comes to (`backlogEstimate`). Until then only what is new
 * since this first ran is nominated. `lookups`: recorded data lookups and definition findings; `tasks`:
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
export const backlogStarted = (app: App, part: BacklogPart) => !!backlogParts(app)[part];
export function startBacklog(app: App, parts: BacklogPart[]) {
  const at = now();
  const next = { ...Object.fromEntries(parts.map((p) => [p, at])), ...backlogParts(app) };
  run(app.db, "insert or replace into kv(key, value) values(?, ?)", BACKLOG_KEY, JSON.stringify(next));
  return next;
}
/** What each part of the backlog comes to, for the owner to see before starting it. */
export async function backlogEstimate(app: App) {
  const since = distillSince(app);
  const n = (sql: string, ...args: (string | number)[]) => one<{ n: number }>(app.db, sql, ...args)?.n ?? 0;
  const lookups = n("select count(*) n from data_queries q where q.at < ? and not exists(select 1 from distill_nominations d where d.query_id = q.id)", since)
    + n("select count(*) n from source_findings f where f.kind = 'definition' and f.created_at < ? and not exists(select 1 from distill_nominations d where d.finding_id = f.id)", since);
  const tasks = n("select count(*) n from reply_tasks where nominated_at is null and rounds > 0");
  const { fileWorkRecords } = await import("../sources/work.ts");
  return {
    since, started: backlogParts(app),
    lookups: { waiting: lookups, batches: Math.ceil(lookups / DATA_BATCH) },
    tasks: { waiting: tasks, runs: Math.ceil(tasks / BACKFILL_BATCH), days: Math.ceil(tasks / BACKFILL_BATCH / BACKFILL_RUNS_PER_DAY) },
    files: fileWorkRecords(app),
    writingRunsPerDay: RUNS_PER_DAY,
  };
}

// ---------------------------------------------------------------- nominations the host makes itself

/** Data lookups the sweep recorded become data nominations (one each: the writer merges them by object). */
export function nominateQueries(app: App, limit = 500) {
  const rows = all<{ id: string; task_id: string | null; run_id: string; space_id: string | null; question: string; definition: string; sources: string }>(app.db,
    "select q.id, q.task_id, q.run_id, q.space_id, q.question, q.definition, q.sources from data_queries q where q.at >= ? and not exists(select 1 from distill_nominations n where n.query_id = q.id) order by q.at desc limit ?", backlogStarted(app, "lookups") ? "" : distillSince(app), limit);
  for (const q of rows) {
    const sources = json<string[]>(q.sources, []);
    nominate(app, {
      kind: "data", origin: "queries", queryId: q.id, space: q.space_id ?? "personal", taskId: undefined, object: truncate(sources[0] ?? "", 120) || undefined,
      conclusion: truncate(`${q.question}${q.definition ? `；口径：${q.definition}` : ""}`, 240), why: `查数记录 ${q.id}`,
      refs: [`dq:${q.id}`, `run:${q.run_id}`, ...(q.task_id ? [`task:${q.task_id}`] : [])], topic: truncate(sources[0] ?? "", 60),
    });
  }
  return rows.length;
}

/** Findings of kind `definition` (a document or a message defining a data object, found by 整理) become data nominations. */
export function nominateDefinitionFindings(app: App, limit = 200) {
  const rows = all<{ id: string; source_id: string; summary: string; topic: string | null; refs: string }>(app.db,
    `select f.id, f.source_id, f.summary, f.topic, f.refs from source_findings f where f.kind = 'definition' and f.superseded_at is null and f.retracted = 0 and f.created_at >= ?
       and not exists(select 1 from distill_nominations n where n.finding_id = f.id) order by f.created_at desc limit ?`, backlogStarted(app, "lookups") ? "" : distillSince(app), limit);
  let n = 0;
  for (const f of rows) {
    const space = one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", f.source_id)?.space_id;
    if (!space) continue;
    nominate(app, { kind: "data", origin: "ingest", findingId: f.id, space, object: f.topic ?? undefined, topic: f.topic ?? "", conclusion: f.summary, why: `整理结果 ${f.id}`, refs: json<string[]>(f.refs, []) });
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- batches

/** Whether the Wiki writer's AI can take a batch now (quota, breakdown, room): it is not swapped for another. */
export async function writerBlocked(app: App): Promise<string | null> {
  try {
    const { resolveRunProfile } = await import("../agents/runner.ts");
    const { accountFor } = await import("../agents/accounts.ts");
    const { quotaAvoid } = await import("../agents/quota.ts");
    const { downReason, excludedReason, hasRoom } = await import("../agents/capacity.ts");
    const p = accountFor(app, OWNER, resolveRunProfile(app, { actor: { role: "wiki-writer" } }));
    const quota = quotaAvoid(app, p);
    return excludedReason(app, p) ?? downReason(app, p) ?? (quota ? `额度快用完了（${quota}）` : hasRoom(app, p) ? null : "并行的名额满了");
  } catch (e) {
    return (e as Error).message;
  }
}

/** The group to write next: one space and one sort, the fullest first, ready by count or by age. */
export function nextBatch(app: App, at = Date.now()): { space: string; group: string; ids: string[] } | null {
  const rows = all<NominationRow>(app.db, "select * from distill_nominations indexed by distill_nominations_status where status = 'pending' and batch_run is null order by created_at");
  const groups = new Map<string, NominationRow[]>();
  for (const r of rows) {
    const key = `${r.space_id}\u0000${groupOf(r.kind)}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  // Take turns: the group written longest ago goes first, then the larger. By size alone the data
  // definitions, which come by the hundred, took every batch of the day and cases, experience and methods waited.
  const lastRun = (key: string) => {
    const [space, group] = key.split("\u0000");
    return one<{ at: string | null }>(app.db, "select max(created_at) at from runs where kind = 'distill' and space_id = ? and json_extract(input, '$.group') = ?", space, group)?.at ?? "";
  };
  const ready = [...groups].filter(([, rs]) => rs.length >= READY || at - Date.parse(rs[0].created_at) >= WAIT_MS)
    .map(([key, rs]) => ({ key, rs, last: lastRun(key) }))
    .sort((a, b) => a.last.localeCompare(b.last) || b.rs.length - a.rs.length || a.rs[0].created_at.localeCompare(b.rs[0].created_at))
    .map(({ key, rs }) => [key, rs] as const);
  if (!ready.length) return null;
  const [key, rs] = ready[0];
  const [space, group] = key.split("\u0000");
  // Same topic together, the corrected first in each topic: they are what most needs keeping.
  const sorted = [...rs].sort((a, b) => a.topic.localeCompare(b.topic) || b.corrected - a.corrected || a.created_at.localeCompare(b.created_at));
  return { space, group, ids: sorted.slice(0, group === "data" ? DATA_BATCH : BATCH).map((r) => r.id) };
}

/**
 * Called on the patrol's tick: settle what writing runs finished, turn new data lookups and definition
 * findings into nominations, and queue the next batch when nothing of this is running, the day's share is
 * left and the Wiki writer's AI can take it.
 */
export async function scheduleDistill(app: App, at = Date.now()): Promise<Run[]> {
  settleWrites(app);
  nominateQueries(app);
  nominateDefinitionFindings(app);
  if (one(app.db, "select 1 from runs where kind = 'distill' and status in ('queued','running') limit 1")) return [];
  const since = new Date(at - DAY).toISOString();
  if ((one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'distill' and created_at >= ?", since)?.n ?? 0) >= RUNS_PER_DAY) return [];
  const next = nextBatch(app, at);
  if (!next) return [];
  if (await writerBlocked(app)) return [];
  const label = next.group === "page" ? "案例和知识页" : next.group === "method" ? "查法" : next.group === "experience" ? "经验" : "数据口径";
  const r = createRun(app, { kind: "distill", spaceId: next.space, userId: OWNER, title: `沉淀${label}（${next.ids.length} 条提名）`, input: { ids: next.ids, group: next.group } });
  run(app.db, "update distill_nominations set batch_run = ?, updated_at = ? where id in (select value from json_each(?))", r.id, now(), JSON.stringify(next.ids));
  return [r];
}

/** For a batch's task: each nomination with where it came from and what was there already. */
export function nominationText(app: App, n: NominationRow) {
  const tz = app.config.timezone;
  const refs = json<string[]>(n.refs, []);
  const ex = json<Existing>(n.existing, {});
  const task = n.task_id ? one<{ title: string; outcome: string; note: string; last_at: string }>(app.db, "select title, outcome, note, last_at from reply_tasks where id = ?", n.task_id) : null;
  const query = n.query_id ? one<{ question: string; definition: string; sources: string; result: string; at: string }>(app.db, "select question, definition, sources, result, at from data_queries where id = ?", n.query_id) : null;
  return [
    `- ${n.id} [${KIND_LABELS[n.kind]}]${n.corrected ? "（被纠正过）" : ""} ${n.conclusion}`,
    n.why ? `  为什么留：${n.why}` : "",
    n.wrong ? `  当时错在：${n.wrong}` : "",
    task ? `  来自件 ${n.task_id}「${task.title}」（${localStamp(task.last_at, tz, { short: true })}，${task.outcome}${task.note ? `：${task.note}` : ""}）` : "",
    n.item_id ? `  来自事项 ${n.item_id}` : "",
    query ? `  查数记录：问 ${query.question}；口径 ${query.definition || "（没记）"}；来源 ${json<string[]>(query.sources, []).join("、") || "（没记）"}；结果 ${truncate(query.result, 160)}（${localStamp(query.at, tz, { short: true })}）` : "",
    n.object && !query ? `  对象：${n.object}` : "",
    refs.length ? `  依据：${refs.join(" ")}` : "",
    ex.memories?.length ? `  当时已写的记忆（已有，待复核）：${ex.memories.map((m) => `mem:${m}`).join(" ")}` : "",
    ex.pages?.length ? `  当时已写的页面（已有，待复核）：${ex.pages.join("、")}` : "",
    ex.files?.length ? `  相关工作文件（过程记录也在这里，结论要从里面提炼）：${ex.files.map((f) => `src:${f}`).join(" ")}` : "",
    n.origin_space && n.origin_space !== n.space_id ? `  材料在空间 ${n.origin_space}` : "",
  ].filter(Boolean).join("\n");
}

const rowsOf = (app: App, ids: string[]) => all<NominationRow>(app.db, "select * from distill_nominations where id in (select value from json_each(?)) order by topic, created_at", JSON.stringify(ids));

function pageTask(app: App, space: string, list: NominationRow[]) {
  const pages = listPages(app, space);
  const cases = pages.filter((p) => p.kind === "case" || p.slug.startsWith("cases/"));
  return [
    `回扫和事项收尾提名了 ${list.length} 件值得留下的事（排查案例或知识点），都在空间 ${space}。提名的一方只判断了值不值得、大概是什么结论，没有写正文；它看的是对话，结论要你回到对话和原件核实。`,
    "按角色说明的“沉淀提名”一节：先读每件的依据（read_run 看那次回答做了什么、引用了什么；read_source 读原件），决定并进哪一页、新开哪一页，或不写；用 settle_nominations 给每一件一个结论，要写的页面用 submit_plan 交计划（最多 4 页，同主题的并进一页）。正文由写作角色按计划写，你不写正文。",
    "",
    "## 提名",
    ...list.map((n) => nominationText(app, n)),
    "",
    cases.length ? `## 这个空间已有的案例页\n${cases.slice(0, 80).map((p) => `- [[${p.slug}]] ${p.title}`).join("\n")}` : "这个空间还没有案例页。",
    pages.length ? `\n这个空间共有 ${pages.length} 页，用 list_pages 看目录，用 search 找同主题的页。` : "",
  ].filter((s) => s !== undefined).join("\n");
}

function experienceTask(app: App, space: string, list: NominationRow[]) {
  return [
    `回扫和事项收尾提名了 ${list.length} 条以后同类事可以照做的经验，都在空间 ${space}。提名的一方只说了大概的结论，没有写；它看的是对话，你要回到对话和原件核实。`,
    "按角色说明的“沉淀提名”一节：读依据（read_run、read_source），站得住的按“怎么写记忆”记成 experience（remember；已有相近的用 supersede 改那一条），站不住、只对当时有效或已经有人记过的不记；用 settle_nominations 给每一件一个结论，written / merged 时 result 写记忆的 mem:<id>。",
    "",
    "## 提名",
    ...list.map((n) => nominationText(app, n)),
  ].join("\n");
}

function methodTask(app: App, space: string, list: NominationRow[]) {
  return [`空间 ${space} 有 ${list.length} 条查法提名。按角色说明的“查法写进技能”核实和处理。`, "", "## 提名", ...list.map((n) => nominationText(app, n))].join("\n");
}

/** Keep writes to this space; only the evidence spaces are added for reads. */
function readSpacesFor(app: App, space: string, list: NominationRow[]) {
  const spaces = new Set([space]);
  for (const n of list) {
    if (n.origin_space) spaces.add(n.origin_space);
    for (const ref of json<string[]>(n.refs, [])) {
      const id = evidenceRunId(ref);
      const r = id && runLocation(app, id);
      if (r && r.space_id) spaces.add(r.space_id);
    }
  }
  return [...spaces];
}

function dataTask(app: App, space: string, list: NominationRow[]) {
  const defs = listDefinitions(app, [space]);
  const catalog = catalogOf(app, space);
  const dated = catalog ? datedSections(catalog.text) : [];
  return [
    `空间 ${space} 这段时间助手查过的数（回扫从以前的回答里记下的查数记录）和整理读到的数据定义，共 ${list.length} 条；它们是线索，不是本人给的口径，能用 read_run、read_source 核实的先核实。按角色说明的“沉淀提名”和“口径条目”两节：把它们按数据对象（事件、表、数据集、看板、指标、接口）归并成口径条目 ${DEF_DIR}/<系统>/<对象>.md，一个对象一份；已有的条目读出来改写（不追加），写清这次确认了什么，更新“最近确认”。条目头几行照技能 data-sources 的样子写“- 系统：”“- 种类：”“- 别名：”“- 最近确认：”。`,
    "查日志、看构建记录、查某个用户某一单这类不是定义数据对象的，settle 成 rejected，note 写一句。同一个数两次口径不一样的，在条目里分别写清各自适用什么问题；判断不了哪个对的，条目里只写站得住的，settle 成 owner 并写清两边各是什么。",
    "用 settle_nominations 给每一条一个结论：written（新建了条目）/ merged（改进了已有条目），result 写条目的 src:<id>。",
    "",
    defs.length ? `## 已有的口径条目\n${defs.map((d) => `- src:${d.id} ${d.path}「${d.object}」${d.system ? `（${d.system}）` : ""}${d.lastConfirmed ? `，最近确认 ${d.lastConfirmed}` : ""}`).join("\n")}` : "这个空间还没有口径条目。",
    catalog ? `\n数据源目录 src:${catalog.id}（${CATALOG_PATH}）：读它找系统怎么查；它是系统一级的总览，每个系统下列出这个系统的条目。${dated.length ? `目录里还有 ${dated.length} 节按日期追加的补充（${dated.slice(0, 6).map((h) => `「${truncate(h, 30)}」`).join("、")}${dated.length > 6 ? "等" : ""}）：内容并进对应的条目后，把这几节从目录里删掉，目录整份 replace 写回，不留两份。` : "条目建好后在目录对应系统下补上指向它的一行。"}` : `\n这个空间还没有数据源目录：条目建好后写一份 ${CATALOG_PATH}，按系统列出条目。`,
    "",
    "## 查数记录和数据定义",
    ...list.map((n) => nominationText(app, n)),
  ].join("\n");
}

/** A page the planner settled a nomination into that it did not put in its plan: a brief from the nomination. */
const briefFor = (n: NominationRow, slug: string) => ({ slug, title: slug.split("/").pop()!, kind: n.kind === "case" ? "case" : "guide", question: n.conclusion, outline: "按提名的结论和依据写；已有页面就并进去", entry_points: json<string[]>(n.refs, []).filter((r) => r.startsWith("src:")) });

registerHandler("distill", async (ctx: RunContext) => {
  const app = ctx.app;
  const space = ctx.run.spaceId!;
  const { ids = [], group } = ctx.run.input as { ids?: string[]; group?: string };
  const list = rowsOf(app, ids).filter((n) => n.status === "pending");
  if (!list.length) return { quiet: true, summary: "这批提名都已经有结论了" };
  const { runRole } = await import("../agents/runner.ts");
  const readSpaces = readSpacesFor(app, space, list);
  const on = (e: { type: string }) => ctx.event(e.type, e);
  let summary = "";
  if (group === "page") {
    const r = await runRole(app, { role: "wiki-planner", spaceId: space, spaces: [space], alsoRead: readSpaces, readScope: readSpaces, task: pageTask(app, space, list), runId: ctx.run.id, userId: OWNER, signal: ctx.signal, onEvent: on, addTools: ["settle_nominations", "read_run"], denyTools: NO_METHOD_TOOLS });
    summary = r.text.trim();
    // Pages the plan names, each written and checked by the usual writing run, with the nominations settled into it.
    const plan = (json<{ plan?: { slug: string; title: string; kind: string; question: string; outline: string; entry_points: string[]; section?: string }[] }>(one<{ output: string }>(app.db, "select output from runs where id = ?", ctx.run.id)?.output ?? "{}", {}).plan ?? []);
    const into = new Map<string, NominationRow[]>();
    for (const n of rowsOf(app, ids).filter((x) => x.status === "pending" && x.write_run === null && x.note.startsWith("page:"))) {
      const slug = n.note.slice(5).split("\n")[0].trim();
      into.set(slug, [...(into.get(slug) ?? []), n]);
    }
    const briefs = [...plan, ...[...into].filter(([slug]) => !plan.some((p) => p.slug === slug)).map(([slug, ns]) => briefFor(ns[0], slug))].slice(0, PAGES_PER_BATCH);
    for (const b of briefs) {
      const ns = into.get(b.slug) ?? [];
      const material = ns.length ? ns : list;
      const w = createRun(app, { kind: "wiki-write", spaceId: space, title: `沉淀：${b.title}`, parentId: ctx.run.id, userId: OWNER,
        input: { brief: b, readSpaces: readSpacesFor(app, space, material), distillEvidence: true, distill: ns.map((n) => n.id), existed: pageExists(app, space, b.slug), instructions: `这页来自回扫和事项收尾的提名。用 read_run 核对排查时实际执行的查询和结果，再回到原件核实、引用。\n${material.map((n) => nominationText(app, n)).join("\n")}` } });
      run(app.db, "update distill_nominations set write_run = ?, updated_at = ? where id in (select value from json_each(?))", w.id, now(), JSON.stringify(ns.map((n) => n.id)));
    }
  } else {
    const method = group === "method";
    const task = method ? methodTask(app, space, list) : group === "data" ? dataTask(app, space, list) : experienceTask(app, space, list);
    const tools = ["settle_nominations", "read_run", ...(method ? METHOD_TOOLS : group === "data" ? ["write_file"] : ["remember", "supersede", "recall", "list_memory_folders"])];
    const scope = method ? { investigationTools: [...tools, "search", "read_source"] } : { denyTools: NO_METHOD_TOOLS };
    const r = await runRole(app, { role: "wiki-writer", spaceId: space, spaces: [space], alsoRead: readSpaces, readScope: readSpaces, task, runId: ctx.run.id, userId: OWNER, signal: ctx.signal, onEvent: on, addTools: tools, ...scope });
    summary = r.text.trim();
  }
  // What the batch left without a word goes back to wait once more, then to the owner.
  const left = rowsOf(app, ids).filter((n) => n.status === "pending" && !n.write_run);
  for (const n of left) {
    const tries = n.tries + 1;
    run(app.db, "update distill_nominations set batch_run = null, tries = ?, status = ?, note = ?, updated_at = ? where id = ?", tries, tries >= MAX_TRIES ? "owner" : "pending",
      tries >= MAX_TRIES ? "写作两次都没有给出结论，留给主人看" : n.note.startsWith("page:") ? n.note : "", now(), n.id);
  }
  const after = rowsOf(app, ids);
  const count = (s: NominationStatus) => after.filter((n) => n.status === s).length;
  return { quiet: true, nominations: ids.length, written: count("written"), merged: count("merged"), rejected: count("rejected"), owner: count("owner"), writing: after.filter((n) => n.status === "pending" && n.write_run).length, summary: truncate(summary, 1500) };
});

/**
 * The writing run of a page a batch planned ended: its nominations are written (a new page) or merged (the
 * page was there), pointing at it; one that failed waits for another batch, twice failed goes to the owner.
 */
export function settleWriteRun(app: App, r: Run) {
  const ids = (r.input as { distill?: string[] }).distill;
  if (!ids?.length || (r.status !== "done" && r.status !== "failed" && r.status !== "cancelled")) return;
  const page = (r.output as { page?: string }).page;
  const slug = (r.input as { brief?: { slug?: string } }).brief?.slug ?? "";
  const space = r.spaceId ?? "";
  const ok = r.status === "done" && !!page;
  const before = !!(r.input as { existed?: boolean }).existed;
  tx(app.db, () => {
    for (const n of rowsOf(app, ids)) {
      if (n.status !== "pending" || n.write_run !== r.id) continue;
      if (ok) run(app.db, "update distill_nominations set status = ?, result = ?, written_at = ?, updated_at = ? where id = ?", before ? "merged" : "written", JSON.stringify([`page:${space}/${slug}`]), now(), now(), n.id);
      else {
        const tries = n.tries + 1;
        run(app.db, "update distill_nominations set write_run = null, batch_run = null, tries = ?, status = ?, note = ?, updated_at = ? where id = ?", tries, tries >= MAX_TRIES ? "owner" : "pending", tries >= MAX_TRIES ? `页面 ${slug} 两次都没有写成，留给主人看` : "", now(), n.id);
      }
    }
  });
}

/** Writing runs that ended while nobody was listening (a restart): settled on the next tick. */
export function settleWrites(app: App) {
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

export type Settlement = { id: string; decision: "page" | "written" | "merged" | "rejected" | "owner"; page?: string; result?: string[]; note: string };

/**
 * A writing role's word on the nominations of its batch (`settle_nominations`): the planner names the page
 * one goes into (`page`), or says it is already covered (`merged`, with the page), not worth it
 * (`rejected`) or for the owner; the writer of experiences, methods and data says what it wrote (`written` /
 * `merged`, with the memory or entry). What it points at must exist in the batch's space, or be a skill
 * for a method batch.
 */
export function settleNominations(app: App, runId: string, items: Settlement[]) {
  const me = one<{ kind: string; input: string; space_id: string | null }>(app.db, "select kind, input, space_id from runs where id = ?", runId);
  if (me?.kind !== "distill") throw new HttpError(400, "settle_nominations 只在沉淀提名的运行里用");
  const mine = new Set(json<{ ids?: string[] }>(me.input, {}).ids ?? []);
  const group = json<{ group?: string }>(me.input, {}).group;
  const space = me.space_id ?? "";
  const out: string[] = [];
  for (const s of items) {
    const n = one<NominationRow>(app.db, "select * from distill_nominations where id = ?", s.id);
    if (!n || !mine.has(s.id)) { out.push(`${s.id}：不在这一批里`); continue; }
    if (n.status !== "pending") { out.push(`${s.id}：已经是「${STATUS_LABELS[n.status]}」`); continue; }
    const note = s.note.trim();
    if (s.decision === "page") {
      if (group !== "page") { out.push(`${s.id}：这一批不写页面，用 written / merged`); continue; }
      const slug = s.page?.trim().replace(/^\[\[|\]\]$/g, "").replace(/^[^:]+:/, "");
      if (!slug) { out.push(`${s.id}：page 要写页面路径`); continue; }
      run(app.db, "update distill_nominations set note = ?, updated_at = ? where id = ?", `page:${slug}\n${note}`, now(), s.id);
      out.push(`${s.id}：写进 ${slug}${pageExists(app, space, slug) ? "（已有的页）" : "（新页）"}：交 submit_plan 时把这一页列进去`);
      continue;
    }
    if (s.decision === "rejected" || s.decision === "owner") {
      if (note.length < 2) { out.push(`${s.id}：${s.decision === "rejected" ? "否掉" : "留给主人"}要写一句原因`); continue; }
      run(app.db, "update distill_nominations set status = ?, note = ?, updated_at = ? where id = ?", s.decision, truncate(note, 300), now(), s.id);
      out.push(`${s.id}：${STATUS_LABELS[s.decision]}`);
      continue;
    }
    const result = (s.result ?? []).map((x) => x.trim()).filter(Boolean);
    if (group === "method" && (result.length !== 1 || !/^skill:[a-z0-9][a-z0-9-]{0,47}$/.test(result[0]) || !findSkill(app, result[0].slice(6)))) {
      out.push(`${s.id}：result 要写一个已存在的技能 skill:<名称>`);
      continue;
    }
    const bad = group === "method" ? undefined : result.find((x) => !pointsInto(app, x, space));
    if (!result.length || bad) { out.push(`${s.id}：result 要写这次写成或改进的 ${group === "page" ? "page:<路径>" : group === "data" ? "口径条目 src:<id>" : "记忆 mem:<id>"}${bad ? `（${bad} 不在空间 ${space} 里或不存在）` : ""}`); continue; }
    run(app.db, "update distill_nominations set status = ?, result = ?, note = ?, written_at = ?, updated_at = ? where id = ?", s.decision, JSON.stringify(result), truncate(note, 300), now(), now(), s.id);
    out.push(`${s.id}：${STATUS_LABELS[s.decision]}`);
  }
  const left = [...mine].filter((id) => one(app.db, "select 1 from distill_nominations where id = ? and status = 'pending' and write_run is null and note not like 'page:%'", id));
  out.push(left.length ? `还没有结论的：${left.join("、")}` : "这一批都有结论了");
  return out.join("\n");
}

function pointsInto(app: App, ref: string, space: string) {
  const id = ref.replace(/^(mem|src|page):/, "").replace(/#.*$/, "");
  if (ref.startsWith("mem:")) return !!one(app.db, "select 1 from memories where id = ? and space_id = ?", id, space);
  if (ref.startsWith("src:")) return !!one(app.db, "select 1 from sources where id = ? and space_id = ? and deleted_at is null", id, space);
  if (ref.startsWith("page:")) return pageExists(app, space, id.replace(new RegExp(`^${space}/`), ""));
  return false;
}

// ---------------------------------------------------------------- what came of it (数据页)

/**
 * The numbers the data page shows: nominated, written by sort, merged, rejected, for the owner, earlier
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
  return { rows, done, used, rechecks, backfill: backfillProgress(app) };
}

// ---------------------------------------------------------------- tasks swept before nominating existed

/** Tasks one backfill run reads for nominations; runs a day (newest tasks first). */
export const BACKFILL_BATCH = 15;
export const BACKFILL_RUNS_PER_DAY = 6;

/**
 * Tasks the sweep handed in before it could nominate (or whose run ended before it did): newest first,
 * each read once. Only tasks someone actually did something for: a task nobody answered is not material.
 */
export function backfillPending(app: App, limit = BACKFILL_BATCH) {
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
  if (!backlogStarted(app, "tasks")) return null;
  const since = new Date(at - DAY).toISOString();
  if ((one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'outcome-review' and json_extract(input, '$.nominate') is not null and created_at >= ?", since)?.n ?? 0) >= BACKFILL_RUNS_PER_DAY) return null;
  const ids = backfillPending(app);
  if (!ids.length) return null;
  return createRun(app, { kind: "outcome-review", spaceId: "personal", userId: OWNER, title: `回扫提名（补以前的 ${ids.length} 件）`, input: { nominate: ids } });
}

/** A backfill run's task: the tasks as the sweep judged them, to nominate from. */
export function backfillTask(app: App, ids: string[]) {
  const tz = app.config.timezone;
  const blocks = ids.map((id) => {
    const t = one<{ id: string; title: string; type_id: string | null; topics: string; outcome: string; note: string; corrections: number; asker_name: string; first_at: string; last_at: string }>(app.db,
      "select id, title, type_id, topics, outcome, note, corrections, asker_name, first_at, last_at from reply_tasks where id = ?", id);
    if (!t) return "";
    const type = t.type_id ? one<{ name: string }>(app.db, "select name from task_types where id = ?", t.type_id)?.name : null;
    const answers = all<{ run_id: string; label: string | null; revised_label: string | null; missing: string | null }>(app.db,
      "select run_id, label, revised_label, missing from reply_outcomes indexed by reply_outcomes_task where task_id = ? order by at", id);
    const queries = one<{ n: number }>(app.db, "select count(*) n from data_queries where task_id = ?", id)?.n ?? 0;
    const had = all<{ kind: NominationKind }>(app.db, "select distinct kind from distill_nominations where task_id = ?", id).map((r) => KIND_LABELS[r.kind]);
    const ex = existingWrites(app, { runs: answers.map((a) => a.run_id) });
    return [
      `### 件 ${t.id}「${t.title}」`,
      `${t.asker_name || "有人"}问的，${localStamp(t.first_at, tz, { short: true })}–${localStamp(t.last_at, tz, { short: true })}；类型 ${type ?? "（没定）"}；主题 ${json<string[]>(t.topics, []).join("、") || "（没写）"}；结论 ${t.outcome}${t.note ? `：${t.note}` : ""}${t.corrections ? `；被纠正 ${t.corrections} 次` : ""}${queries ? `；已有 ${queries} 条查数记录（会自动进口径整理）` : ""}`,
      `回答：${answers.map((a) => `${a.run_id}（${a.revised_label ?? a.label ?? "没判"}${a.missing ? `：缺 ${a.missing}` : ""}）`).join("、")}`,
      had.length ? `以前已提名过：${had.join("、")}（这几类不用再提，只看别的，比如查法）` : "",
      ex.memories?.length ? `当时写过的记忆：${ex.memories.map((m) => `mem:${m}`).join(" ")}` : "",
      ex.pages?.length ? `当时写过的页面：${ex.pages.join("、")}` : "",
      ex.files?.length ? `当时写过的工作文件：${ex.files.map((f) => `src:${f}`).join(" ")}` : "",
    ].filter(Boolean).join("\n");
  }).filter(Boolean);
  return [
    `这次只提名：下面 ${blocks.length} 件是以前回扫过的，结果和结论已经判了，不用再交 review_reply_outcomes。按角色说明的“提名值得留下的”，逐件看值不值得留，值得的用 nominate_distill 提名（task 写件的 id）。要细节时用 read_run 看那次回答。`,
    "当时写过记忆或页面的，提名时照常提：写作角色会对照已有的，不会写两份。",
    "",
    ...blocks.flatMap((b) => [b, ""]),
  ].join("\n").trim();
}

/** After a sweep or backfill run: its tasks are read for nominations, and corrected ones send earlier writes back to review. */
export async function afterSweep(app: App, runId: string, ids?: string[]) {
  const tasks = ids ?? all<{ id: string }>(app.db, "select id from reply_tasks where run_id = ?", runId).map((r) => r.id);
  run(app.db, "update reply_tasks set nominated_at = ? where id in (select value from json_each(?)) and nominated_at is null", now(), JSON.stringify(tasks));
  let memories = 0, pages = 0;
  for (const id of tasks) {
    if (!one(app.db, "select 1 from reply_tasks where id = ? and corrections > 0", id)) continue;
    const r = await reviewCorrected(app, id);
    memories += r.memories;
    pages += r.pages;
  }
  return { tasks: tasks.length, memories, pages };
}
