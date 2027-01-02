import { seqEvery, seqFilter, seqFind, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { accessibleSpaces, OWNER, personalSpaceId, scopeFor } from "../../../core/users.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { can, canReadRun } from "../../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { addRunEvent } from "../../../kernel/agent/runs/events.ts";
import { HttpError, json, newId, now, truncate } from "../../../core/util.ts";
import { findSkill } from "../../../kernel/agent/prompt/specs.ts";
import { sourceForReaders } from "../../shared/addresses/resolve.ts";
import { tableName } from "../../metrics/identity.ts";
import { findDefinition, readableDefinitions } from "../../metrics/definitions.ts";
import { readShelved, SLUG_RULE, validSlug } from "../pages/storage.ts";
import { pageExists } from "../store.ts";
import { acceptsDefinitions } from "../../metrics/accepts.ts";
import { routeData } from "./data-route.ts";
import { DATA_REVIEW, FROM_EVIDENCE, dataWritable, privateChat, sharedEvidence } from "./data.ts";
import { evidenceIn } from "./move.ts";
import { listShelved } from "../pages/shelved.ts";
import { matchesShelved } from "../pages/near.ts";
import { requestedPage } from "../pages/kind.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

/**
 * What is worth keeping from the day's work, and who writes it.
 *
 * Whoever has the context nominates: the sweep (agents/outcome-review.ts) for the tasks it judged, the
 * item role when an item is settled, and any everyday run (an answer, 整理) that used a page, an entry, a
 * work file, a memory or a skill and found it missing something or out of date (`nominate_distill`). A
 * nomination says what it is — an investigation case, a piece of knowledge, an experience, a data
 * definition, a query method or a work file — which existing thing it changes (`target`: the host checks it
 * exists, and refuses a "new" data entry for an object that has one) and the draft of the change
 * (`detail`), with its evidence. The nominator never writes the thing itself.
 *
 * Leads nobody with the context has looked into — data lookups the sweep recorded before nominations
 * carried a draft, and definitions 整理 found in documents — are not nominated as they are: they queue
 * for the lead check (`distill-scout`, an AI that may be cheaper than the writer's), which looks at what
 * the entries already say, digs into the run or the document, and nominates with a draft or says the lead
 * is covered or not a definition.
 *
 * The writing is the Wiki roles' (whatever AI the owner gives them; they check and edit the draft rather than
 * investigate from scratch): the host gathers nominations of one
 * space and one sort into a batch and runs it (`distill`): pages are planned by `wiki-planner` (merge into
 * which page, a new case page, or not at all) and written by `wiki-writer` through the usual checked
 * writing run; experiences become memories, methods go into skills, and data definitions become entries
 * under `数据/口径/`, all by `wiki-writer`. Each nomination ends written, merged into what was there, rejected
 * (with a reason) or short of material, and points at what it became. Data without a verified destination waits for review. Other material that would
 * reach more people than its material stays where they can already read it (`keptWithin`), and what two
 * sources disagree on is written with both sides (口径条目's 待确认, a page's open question) until later
 * evidence settles it.
 *
 * Where a run that answered had already written a memory or a page, and the task was later corrected,
 * those go back to their usual reviewers with what came of it (`reviewCorrected`): memories to the
 * memory review, pages to a checked rewrite.
 */

export const NOMINATION_KINDS = ["case", "knowledge", "experience", "data", "method", "file"] as const;
export type NominationKind = (typeof NOMINATION_KINDS)[number];
export const KIND_LABELS: Record<NominationKind, string> = { case: "排查案例", knowledge: "知识点", experience: "经验", data: "数据口径", method: "查法", file: "工作文件" };

/** `owner`: set aside, no batch takes it. Evaluations and data candidates awaiting review use it; the owner may send one back (`decideNomination`). */
export type NominationStatus = "pending" | "written" | "merged" | "rejected" | "owner" | "insufficient";
export const STATUS_LABELS: Record<NominationStatus, string> = { pending: "待写", written: "已写", merged: "并进了已有的", rejected: "否了", owner: "搁着", insufficient: "材料不足" };
type Origin = "sweep" | "backfill" | "item" | "queries" | "ingest" | "review" | "run" | "scout";
export type Existing = { readers?: string[]; memories?: string[]; pages?: string[]; files?: string[] };

export type NominationRow = {
  id: string; kind: NominationKind; conclusion: string; why: string; space_id: string; origin_space: string | null;
  task_id: string | null; item_id: string | null; finding_id: string | null; query_id: string | null; topic: string; object: string | null;
  corrected: number; wrong: string | null; refs: string; existing: string; status: NominationStatus; note: string; result: string;
  target: string | null; detail: string;
  batch_run: string | null; write_run: string | null; origin: Origin; by: string | null; run_id: string | null; tries: number;
  created_at: string; updated_at: string; written_at: string | null; ready_since?: string | null;
};

const runsOf = async (app: App, taskId: string) => (await all<{ run_id: string }>(app.db, "select run_id from reply_outcomes indexed by reply_outcomes_task where task_id = ? order by at", taskId)).map((r) => r.run_id);

/** What the runs behind a task (or an item) wrote at the time: memories, pages, work files. */
export async function existingWrites(app: App, o: { runs?: string[]; item?: string | null }): Promise<Existing> {
  const runs = JSON.stringify(o.runs ?? []);
  const memories = (await all<{ id: string }>(app.db, "select id from memories where status = 'active' and run_id in (select value from json_each(?))", runs)).map((r) => r.id);
  const pages = (await all<{ p: string }>(app.db, "select distinct space_id || '/' || slug p from page_writes where run_id in (select value from json_each(?))", runs)).map((r) => r.p);
  const files = (await all<{ id: string }>(app.db, `select id from sources where kind = 'work' and deleted_at is null and (json_extract(meta, '$.runId') in (select value from json_each(?))
    ${o.item ? "or json_extract(meta, '$.links.item') = ?" : ""}) order by updated_at desc limit 12`, runs, ...(o.item ? [o.item] : []))).map((r) => r.id);
  return { ...(memories.length ? { memories } : {}), ...(pages.length ? { pages } : {}), ...(files.length ? { files } : {}) };
}

/** The space a task's answers were given in (the space most of its runs were in). */
async function taskSpace(app: App, runs: string[]) {
  const rows = await all<{ space_id: string | null; n: number }>(app.db, "select space_id, count(*) n from runs where id in (select value from json_each(?)) group by 1 order by 2 desc", JSON.stringify(runs));
  return rows.find((r) => r.space_id)?.space_id ?? "personal";
}

/**
 * Whether writing what came from `origin` into `target` lets more people read it than could read the
 * material: anything from a personal space or a one-to-one chat going elsewhere. Such a nomination is
 * written where they can already read it instead.
 */
async function widens(app: App, origin: string, target: string, chatId: string | null) {
  if (origin === target) return false;
  const o = await findSpace(app, origin);
  if (!o || o.kind === "personal") return true;
  if (await privateChat(app, chatId)) return true;
  // A business space's material may go to a space every reader of it can read too: the same people at least.
  const readers = async (space: string) => new Set(await seqFilter((await all<{ user_id: string }>(app.db, "select id user_id from users where disabled_at is null")).map((u) => u.user_id), async (u) => { const s = await accessibleSpaces(app, u); return s === null || s.includes(space); }));
  const from = await readers(origin), to = await readers(target);
  return [...to].some((u) => !from.has(u));
}

type Place = { space: string; chat: string | null };
/** Where to write what must not reach more people than its material does: a space the material is in, else the person's own. */
async function keptWithin(app: App, from: Place[], person: string) {
  const readable = await accessibleSpaces(app, person);
  return await seqFind([...new Set(from.map((p) => p.space))], async (space) => (!readable || readable.includes(space)) && await seqEvery(from, async (p) => !await widens(app, p.space, space, p.chat)))
    ?? personalSpaceId(person);
}
/** The target is left behind with the space it is in: the draft says what it was meant for. */
const apartFrom = (detail: string, target: string) => [detail, `（原来要改 ${target}。材料只能留在这个空间：在这里单独写，需要时链接过去，不改那一份）`].filter(Boolean).join("\n\n");

/**
 * Who may nominate what: a sweep run, the tasks it handed in; a backfill run, the tasks it was given; a
 * settling item run, the items it was given; the lead check, for its leads; any other run, what it found
 * missing or out of date while working (origin `run`). Returns the origin to record.
 */
export async function nominatorOf(app: App, runId: string, o: { task?: string; item?: string }): Promise<Origin> {
  const me = await one<{ kind: string; input: string }>(app.db, "select kind, input from runs where id = ?", runId);
  const input = json<{ nominate?: string[]; checks?: { id: string }[] }>(me?.input, {});
  if (!o.task && !o.item && await reviewOrigin(app, runId)) return "review";
  if (o.task) {
    if (me?.kind !== "outcome-review") throw new HttpError(400, "task 只在回扫里填；别的运行不填 task，直接提名");
    if (input.nominate?.includes(o.task)) return "backfill";
    if (await one(app.db, "select 1 from reply_tasks where id = ? and run_id = ?", o.task, runId)) return "sweep";
    throw new HttpError(403, `件 ${o.task} 不是这次回扫交的：先用 review_reply_outcomes 交这件，再提名`);
  }
  if (o.item) {
    if (me?.kind !== "item-settle") throw new HttpError(400, "item 只在事项收尾里填；别的运行不填 item，直接提名");
    if ((input.checks ?? []).some((c) => c.id === o.item)) return "item";
    throw new HttpError(403, `事项 ${o.item} 不在这次收尾的事项里`);
  }
  if (!me) throw new HttpError(404, `没有运行 ${runId}`);
  return me.kind === "distill-scout" || me.kind === "file-scout" || me.kind === "miss-scout" ? "scout" : "run";
}

/** Nominations one run may make: an everyday run mentions a few things it ran into; the lead check, and 整理 for the data objects a batch defines, one per object. */
const PER_RUN: Partial<Record<Origin, number>> = { run: 5, scout: 30 };

/**
 * What a nomination changes, checked: a work file (`src:`, for data and work files), a page (`page:`, for
 * cases and knowledge), a memory (`mem:`, for experience) or a skill (`skill:`, for a method). Returns the
 * reference as stored and the space it lives in (a skill has none).
 */
async function checkTarget(app: App, kind: NominationKind, raw: string, space: string, scope: string[] | null, user: string): Promise<{ ref: string; space: string | null; shelved?: boolean }> {
  const ref = raw.trim().replace(/^\[\[|\]\]$/g, "").replace(/#.*$/, "");
  const want: Record<NominationKind, string> = { data: "src", file: "src", case: "page", knowledge: "page", experience: "mem", method: "skill" };
  const [scheme] = ref.split(":", 1);
  const allowed = kind === "experience" ? ["mem", "page"] : [want[kind]];
  if (!allowed.includes(scheme)) throw new HttpError(400, `${KIND_LABELS[kind]}的 target 写 ${allowed.map((x) => `${x}:<${x === "src" ? "工作文件 id" : x === "page" ? "页面路径" : x === "mem" ? "记忆 id" : "技能名"}>`).join(" 或 ")}；是新的就不填 target`);
  const id = ref.slice(scheme.length + 1).trim();
  const readable = (sp: string) => !scope || scope.includes(sp);
  if (scheme === "src") {
    const s = await one<{ id: string; space_id: string; kind: string; uri: string }>(app.db, "select id, space_id, kind, uri from sources where id = ? and deleted_at is null", id);
    if (!s || !readable(s.space_id)) throw new HttpError(404, `没有工作文件 ${ref}，或这次运行读不到它`);
    if (s.kind !== "work") throw new HttpError(400, `${ref} 是采集来的材料，不能改；要改的是工作文件、页面、记忆或技能`);
    return { ref: `src:${s.id}`, space: s.space_id };
  }
  if (scheme === "mem") {
    const m = await one<{ id: string; space_id: string }>(app.db, "select id, space_id from memories where id = ? and status = 'active'", id);
    if (!m || !readable(m.space_id)) throw new HttpError(404, `没有有效的记忆 ${ref}，或这次运行读不到它`);
    return { ref: `mem:${m.id}`, space: m.space_id };
  }
  if (scheme === "page") {
    const slash = id.indexOf("/");
    const stored = async (sp: string, path: string) => kind === "knowledge" && readable(sp) && validSlug(path) === path &&
      await can(app, user, "wiki.view", sp) && await readShelved(app, user, sp, path);
    const prefix = id.slice(0, slash), tail = id.slice(slash + 1);
    const named = slash > 0 && await findSpace(app, prefix) && (pageExists(app, prefix, tail) || await stored(prefix, tail)) ? prefix : null;
    const sp = named ?? space;
    const slug = named ? id.slice(slash + 1) : id;
    if (!pageExists(app, sp, slug) && await stored(sp, slug)) return { ref: `page:${sp}/${slug}`, space: sp, shelved: true };
    if (!readable(sp) || !pageExists(app, sp, slug)) throw new HttpError(404, `空间 ${sp} 没有页面 ${slug}：先 list_pages 或 search 找到它；是新页就不填 target`);
    return { ref: `page:${sp}/${slug}`, space: sp };
  }
  if (!findSkill(app, id)) throw new HttpError(404, `没有技能 ${id}：先 list_skills 找到它；是新技能就不填 target`);
  return { ref: `skill:${id}`, space: null };
}

async function reviewOrigin(app: App, runId: string | null | undefined) {
  if (!runId) return null;
  const row = await one<{ id: string; space_id: string; settings: string }>(app.db, `select c.id, c.space_id, c.settings from runs r join conversations c on c.id = json_extract(r.input,'$.conversationId')
    where r.id = ? and r.kind = 'ask' and coalesce(r.user_id,'owner') = 'owner' and c.user_id = 'owner' and c.channel = 'web'`, runId);
  const review = json<import("../../../kernel/agent/session/threads.ts").ThreadSettings>(row?.settings, {}).conversationReview;
  return row && review ? { id: row.id, space: row.space_id, review } : null;
}

export type NominateInput = {
  /** 工具宿主在调用时固定的共同读者，不接受模型传入。 */
  readers?: readonly string[];
  kind: NominationKind; conclusion: string; why?: string; space?: string; refs?: string[]; wrong?: string; object?: string; topic?: string;
  /** What it changes (see checkTarget); none for something new. */
  target?: string;
  /** The draft of the change: what the writer checks and edits. */
  detail?: string;
  /** The lead check: the leads this nomination answers. */
  leads?: string[];
  taskId?: string; itemId?: string; findingId?: string; queryId?: string; origin: Origin; by?: string; runId?: string | null; userId: string; readScope?: string[] | null;
};

export const evidenceRunId = (ref: string) => ref.startsWith("run:") ? ref.slice(4) : null;
export const runLocation = (app: App, id: string) => one<{ space_id: string | null; chat_id: string | null }>(app.db,
  "select r.space_id, o.chat_id from runs r left join reply_outcomes o on o.run_id = r.id where r.id = ?", id);

export const UNREADABLE_NOTE = "依据所在的空间这个账号读不到";

/** 回扫能看全库，写作只能用目标空间的账号。运行本身和它所在的空间都要能读。 */
export async function readableRefs(app: App, userId: string, scope: string[] | null, refs: string[]) {
  if (scope === null) return refs;
  return seqFilter(refs, async ref => {
    const id = evidenceRunId(ref);
    if (!id) return true;
    const location = await runLocation(app, id);
    if (!location) return true; // 旧查数记录可以早于现存的运行。
    return (!location.space_id || scope.includes(location.space_id)) && await canReadRun(app, userId, id);
  });
}

/** 旧提名的 wrong 也可能是提名人自己写的。只替换宿主从各轮纠错备注拼出的原文。 */
export async function taskCorrection(app: App, taskId: string, refs: Set<string>, recorded: string | null) {
  const rows = await all<{ run_id: string; missing: string }>(app.db,
    "select run_id, missing from reply_outcomes where task_id = ? and missing is not null", taskId);
  const joined = (notes: typeof rows) => truncate(notes.map(r => r.missing).join("；"), 240) || null;
  if (recorded && recorded !== joined(rows)) return recorded;
  return joined(rows.filter(r => refs.has(`run:${r.run_id}`)));
}

/**
 * Record a nomination. One per task (or item) and kind while it waits: a second one for the same replaces
 * the first. Its space is where the material is, unless the nominator names another that the person it
 * came from may read; one that would let more people read it than could read the material is written where
 * the material is (`keptWithin`), apart from what it was to change. What the runs wrote back then is kept with it, to be checked rather than written twice.
 */
export async function nominate(app: App, input: NominateInput): Promise<{ id: string; status: NominationStatus; note: string }> {
  if (!NOMINATION_KINDS.includes(input.kind)) throw new HttpError(400, `kind 只能是 ${NOMINATION_KINDS.join(" / ")}`);
  const conclusion = input.conclusion.replace(/\s+/g, " ").trim();
  if (conclusion.length < 4) throw new HttpError(400, "conclusion 写一句结论");
  const task = input.taskId ? await one<{ id: string; chat_id: string | null; title: string; type_id: string | null; topics: string; corrections: number; asker: string | null }>(app.db, "select id, chat_id, title, type_id, topics, corrections, asker from reply_tasks where id = ?", input.taskId) : null;
  if (input.taskId && !task) throw new HttpError(404, `没有件 ${input.taskId}`);
  // A task read again by the backfill (after a new kind such as 查法 was added) only adds kinds it never had.
  if (task && input.origin === "backfill" && await one(app.db, "select 1 from distill_nominations where task_id = ? and kind = ? and coalesce(run_id, '') != ? limit 1", task.id, input.kind, input.runId ?? ""))
    throw new HttpError(409, `件 ${task.id} 以前已经提名过「${KIND_LABELS[input.kind]}」，这次只补以前没有的类别`);
  const item = input.itemId ? await one<{ id: string; space_id: string; user_id: string | null }>(app.db, "select id, space_id, user_id from items where id = ?", input.itemId) : null;
  if (input.itemId && !item) throw new HttpError(404, `没有事项 ${input.itemId}`);
  const review = input.origin === "review" ? await reviewOrigin(app, input.runId) : null;
  if (input.origin === "review" && !review) throw new HttpError(403, "没有本人的复盘会话");
  // An everyday run or the lead check: the material is where the run was, the person is whom it worked for.
  const self = (input.origin === "run" || input.origin === "scout") && input.runId
    ? await one<{ space_id: string | null; user_id: string | null; kind: string }>(app.db, "select space_id, user_id, kind from runs where id = ?", input.runId) : null;
  if ((input.origin === "run" || input.origin === "scout") && !self) throw new HttpError(400, "提名要在一次运行里做");
  const leads = [...new Set(input.leads ?? [])];
  if (leads.length && input.origin !== "scout") throw new HttpError(400, "leads 只在核查线索的运行里填");
  for (const l of leads) if (!await one(app.db, "select 1 from distill_leads where id = ? and run_id = ? and (outcome is null or outcome = 'nominated')", l, input.runId ?? "")) throw new HttpError(404, `线索 ${l} 不在这次核查里，或已经交了别的结论`);
  if (input.origin === "scout" && !leads.length) throw new HttpError(400, "核查线索时 leads 写这条提名来自哪几条线索");
  const runs = task ? await runsOf(app, task.id) : review?.review.runIds.slice(-20) ?? [];
  const explicit = [...new Set((input.refs ?? []).map((r) => r.trim()).filter(Boolean))];
  const explicitRuns = explicit.map(evidenceRunId).filter((id): id is string => id !== null);
  if (input.kind === "method" && !explicitRuns.length) throw new HttpError(400, "查法的 refs 要写明实际执行查询的 run:<id>");
  const user = input.userId;
  const data = input.kind === "data";
  const readers = [...new Set([user, ...(data ? input.readers ?? [] : [])])];
  const joint = readers.length > 1;
  let scope = await scopeFor(app, user, input.readScope ?? null);
  for (const reader of readers.slice(1)) scope = await scopeFor(app, reader, scope);
  if (joint) {
    for (const ref of explicit) if (ref.startsWith("src:") && !await sourceForReaders(app, ref.slice(4).split("#")[0], readers, scope))
      throw new HttpError(404, "口径依据不存在或本次运行读不到");
  }
  const locations = new Map<string, NonNullable<Awaited<ReturnType<typeof runLocation>>>>();
  const mayRead = async (id: string) => {
    const r = await runLocation(app, id);
    if (!r || (r.space_id && scope && !scope.includes(r.space_id)) || !await seqEvery(readers, reader => canReadRun(app, reader, id))) return false;
    locations.set(id, r);
    return true;
  };
  // Legacy host-generated data rows may outlive the run they recorded. Agent-supplied refs must resolve.
  if (input.origin !== "queries" && input.origin !== "ingest") {
    for (const id of explicitRuns) if (!await mayRead(id)) throw new HttpError(404, `运行不存在或本次任务不能读取：run:${id}`);
  }
  const citedRuns = await seqFilter(runs, mayRead);
  const origin = review?.space ?? (input.origin === "queries" || input.origin === "ingest" ? input.space! : task ? await taskSpace(app, runs) : item ? item.space_id : self ? (self.space_id ?? "personal") : (input.space ?? "personal"));
  // Whose material it is: a member's conversation or item stays in what they may read.
  const person = task?.asker?.startsWith("user:") ? task.asker.slice(5) : item?.user_id ?? self?.user_id ?? OWNER;
  let space = input.space?.trim() || origin;
  let note = "";
  if (!await findSpace(app, space)) { note = `没有空间 ${space}，留在原空间`; space = origin; }
  const readable = await accessibleSpaces(app, person);
  if (readable && !readable.includes(space)) { note = `${space} 不是这份材料的人能读的空间，留在原空间`; space = origin; }
  // What it changes is where it is written.
  let target = input.target?.trim() ? await checkTarget(app, input.kind, input.target, space, scope, user) : null;
  if (joint && target && !await sourceForReaders(app, target.ref.slice(4), readers, scope))
    throw new HttpError(404, "口径目标不存在或本次运行读不到");
  if (target?.space && target.space !== space) {
    if (readable && !readable.includes(target.space)) throw new HttpError(403, `${target.ref} 在这份材料的人读不到的空间 ${target.space}`);
    space = target.space;
    note = "";
  }
  // A method goes into a skill as entry points and signals, never the material itself (src/context/wiki/roles/wiki-writer.md
  // 查法写进技能), so where the conversation happened does not hold it back.
  let draft = input.detail?.trim() ?? "";
  const from: Place[] = [{ space: origin, chat: task?.chat_id ?? null },
    ...[...locations.values()].flatMap((r) => r.space_id ? [{ space: r.space_id, chat: r.chat_id }] : [])];
  const requestedSpace = space, requestedTarget = target;
  const wide = input.kind !== "method" && await seqSome(from, (p) => widens(app, p.space, space, p.chat)) ? space : null;
  if (wide) {
    space = await keptWithin(app, from, person);
    note = [note, `写进 ${wide} 会让更多人读到材料中的内容，改写在 ${space}`].filter(Boolean).join("；");
    if (target) { draft = apartFrom(draft, target.ref); target = null; }
  }
  if (input.kind === "knowledge" && (!scope || scope.includes(space)) && await can(app, user, "wiki.view", space)) {
    const same = target ? target.shelved : matchesShelved(await listShelved(app, user, space), conclusion, input.topic || conclusion);
    if (same) {
      if (!await requestedPage(app, input.runId)) throw new HttpError(409, "这页已经收起");
      note = [note, "有一页收起了，恢复它可能更快"].filter(Boolean).join("；");
    }
  }
  // A data object that has an entry is changed there, not started again.
  const submitted = input.object?.trim() || null;
  const object = input.kind === "data" && submitted ? tableName(submitted) ?? submitted : submitted;
  if (input.kind === "data" && !input.target?.trim() && (input.origin === "run" || input.origin === "scout") && !object) throw new HttpError(400, "数据口径要写 object（事件、表、指标……的名字）");
  if (input.kind === "data" && target && object && tableName(object)) {
    const current = (await readableDefinitions(app, [space], user)).find(d => target?.ref === `src:${d.id}`);
    if (current?.table?.name && current.table.name !== tableName(object))
      throw new HttpError(409, "指定的表与原引用的完整表名不同，请先核实目标");
  }
  if (input.kind === "data" && !target && object && acceptsDefinitions(app, space) && !wide && input.origin !== "queries" && input.origin !== "ingest") {
    const had = await findDefinition(app, [space], object, user);
    if (had && await sourceForReaders(app, had.id, readers, scope)) throw new HttpError(409, `「${object}」已有口径条目 src:${had.id}（${had.path}）：读出来对照，target 填 src:${had.id}，detail 写要改哪里、改成什么`);
  }
  // 私人会话可以指出业务材料，但其草稿、问法、纠错和会话记录不能跟过去。
  // 找不到唯一的业务归属时保留来处，等人核查。不能按表名猜一个空间。
  const invalidDestination = !!(input.space?.trim() && requestedSpace !== input.space.trim() && !requestedTarget);
  const local = data && acceptsDefinitions(app, origin);
  const personal = data && (await findSpace(app, origin))?.kind === "personal";
  const isolated = data && (wide || !local || !personal && (await privateChat(app, task?.chat_id ?? null)
    || await seqSome([...locations.values()], r => privateChat(app, r.chat_id))) || runs.length !== citedRuns.length);
  const cited = explicit.filter(ref => ref.startsWith("src:"));
  const named = requestedTarget || (input.space?.trim() && requestedSpace !== origin) ? requestedSpace : null;
  const routed = isolated && !invalidDestination && !input.queryId && !input.findingId
    ? await routeData(app, { user, person, readers, scope, runId: input.runId, refs: cited, named, target: requestedTarget?.ref }) : undefined;
  if (routed) {
    space = routed.space;
    target = requestedTarget;
    note = "只按目标空间可读的原材料重新核实";
  }
  const rebuild = !!routed;
  const writer = (await spaceJobUser(app, space))!;
  const writerScope = await scopeFor(app, writer, null);
  const evidence = routed?.refs ?? [
    ...(review ? [`conv:${review.id}`] : []),
    ...(input.origin === "run" && input.runId ? [`run:${input.runId}`] : []),
    ...explicit, ...citedRuns.map(id => `run:${id}`),
    ...(item ? [`item:${item.id}`] : []),
  ];
  const refs = new Set(await readableRefs(app, writer, writerScope, evidence));
  if (!data && evidence.length && !refs.size) {
    const text = `未提名，${UNREADABLE_NOTE}`;
    if (input.runId) await addRunEvent(app, input.runId, "status", { text });
    throw new HttpError(403, text);
  }
  const taskRuns = citedRuns.filter(id => refs.has(`run:${id}`));
  const existing = task ? await existingWrites(app, { runs: taskRuns }) : item ? await existingWrites(app, { item: item.id }) : {};
  const corrected = (task?.corrections ?? 0) > 0 || !!input.wrong?.trim();
  const wrong = input.wrong?.trim() || (corrected && task ? await taskCorrection(app, task.id, refs, null) : null);
  const typeName = task?.type_id ? (await one<{ name: string }>(app.db, "select name from task_types where id = ?", task.type_id))?.name : null;
  const topic = input.topic?.trim() || (input.kind === "data" ? input.object?.trim() : null) || typeName || json<string[]>(task?.topics ?? "[]", [])[0] || "";
  const held = data && !rebuild && (isolated || invalidDestination || !!(scope && !scope.includes(space))
    || joint && !await seqEvery(readers, reader => can(app, reader, "memory.write", space))
    || !!(cited.length && !await sharedEvidence(app, cited, user, scope, space, readers))
    || evidence.some(ref => !refs.has(ref)) || !await dataWritable(app, {
      run_id: input.runId, space_id: space, origin_space: origin, refs: JSON.stringify([...refs]), target: target?.ref ?? null,
      task_id: task?.id ?? null, item_id: item?.id ?? null, query_id: input.queryId ?? null,
    }));
  const status: NominationStatus = held ? "owner" : "pending";
  if (held) note = DATA_REVIEW;
  const hide = held || rebuild;
  if (hide) draft = "";
  const at = now();
  // One waiting nomination per thing changed: a second from another run adds its draft and evidence to it.
  type Same = { id: string; detail: string; existing: string; refs: string; run_id: string | null; by: string | null };
  let same = input.queryId ? await one<Same>(app.db, "select id, detail, existing, refs, run_id, \"by\" from distill_nominations where query_id = ?", input.queryId)
    : input.findingId ? await one<Same>(app.db, "select id, detail, existing, refs, run_id, \"by\" from distill_nominations where finding_id = ?", input.findingId)
    : hide || joint ? undefined
    : target ? await one<Same>(app.db, `select id,detail,existing,refs,run_id,"by" from distill_nominations
        where target=? and kind=? and batch_run is null and (status='pending' or (kind<>'data' and status='owner'))`, target.ref, input.kind)
    : data && object ? await one<Same>(app.db, `select id,detail,existing,refs,run_id,"by" from distill_nominations
        where kind='data' and status='pending' and batch_run is null and target is null and space_id=? and lower(object)=lower(?)`, space, object)
    : await one<Same>(app.db, `select id,detail,existing,refs,run_id,"by" from distill_nominations
        where kind=? and batch_run is null and (status='pending' or (kind<>'data' and status='owner')) and (task_id=? or item_id=?)`,
        input.kind, task?.id ?? null, item?.id ?? null);
  // 不把有额外读者限制的旧提名合进另一次单人提交。
  if (same && data && !input.queryId && !input.findingId && json<Existing>(same.existing, {}).readers) same = undefined;
  // 整理 counts the data objects apart, so a document full of definitions leaves room for the rest.
  const reading = input.origin === "run" && self!.kind === "ingest";
  const cap = reading && data ? PER_RUN.scout : PER_RUN[input.origin];
  const made = input.runId ? (await one<{ n: number; data: number }>(app.db, "select count(*) n, coalesce(sum(case when kind = 'data' then 1 else 0 end), 0) data from distill_nominations where run_id = ?", input.runId))! : null;
  if (!same && cap && made && (!reading ? made.n : data ? made.data : made.n - made.data) >= cap)
    throw new HttpError(429, `这次运行已经提名了 ${cap} 条：只提最要紧的`);
  if (!hide && same && same.run_id !== (input.runId ?? null)) {
    const previous = json<string[]>(same.refs, []);
    const kept = await readableRefs(app, writer, writerScope, previous);
    for (const ref of kept) refs.add(ref);
    if (same.detail && (!previous.length || kept.length))
      draft += `\n\n另一次提名${same.by ? `（${same.by}）` : ""}写的：${same.detail}`;
  }
  const detail = truncate(draft, 2000);
  const allRefs = [...refs].filter(ref => !held || /^(src|item|run|conv|mem):[\w-]+(?:#L\d+(?:-L?\d+)?)?$/.test(ref)).slice(0, 30);
  const id = same?.id ?? newId("dn");
  await run(app.db, `insert into distill_nominations(id, kind, conclusion, why, space_id, origin_space, task_id, item_id, finding_id, query_id, topic, object, corrected, wrong, refs, existing, status, note, origin, "by", run_id, target, detail, created_at, updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    on conflict(id) do update set conclusion = excluded.conclusion, why = excluded.why, space_id = excluded.space_id, topic = excluded.topic, object = excluded.object, corrected = excluded.corrected,
      wrong = excluded.wrong, refs = excluded.refs, existing = excluded.existing, status = excluded.status, note = excluded.note, "by" = excluded."by", run_id = excluded.run_id,
      target = excluded.target, detail = excluded.detail, updated_at = excluded.updated_at`,
    id, input.kind, hide ? held ? "待核实的数据口径" : FROM_EVIDENCE : truncate(conclusion, 240), hide ? "" : truncate(input.why?.trim() ?? "", 300),
    space, rebuild ? space : origin, rebuild ? null : task?.id ?? null, rebuild ? null : item?.id ?? null, input.findingId ?? null, input.queryId ?? null,
    hide ? "" : truncate(topic, 60), hide ? null : object, !hide && corrected ? 1 : 0, !hide && wrong ? truncate(wrong, 240) : null,
    JSON.stringify(allRefs), JSON.stringify({ ...(!hide && existing), ...(joint && { readers }) }), status, note,
    input.origin, input.by ?? null, input.runId ?? null, target?.ref ?? null, detail, at, at);
  if (leads.length) await run(app.db, "update distill_leads set outcome = 'nominated', nomination = coalesce(nomination, ?), settled_at = ? where id in (select value from json_each(?))", id, at, JSON.stringify(leads));
  return { id, status, note };
}

/**
 * A task someone corrected after the fact: what its runs wrote at the time goes back to its reviewer with
 * what came of it. Memories are reviewed again by the memory review (a rewrite supersedes the old one);
 * pages are rewritten through the checked writing run with the correction as the brief. Each only once.
 */
export async function reviewCorrected(app: App, taskId: string, userId: string) {
  const t = await one<{ id: string; title: string; corrections: number; outcome: string; note: string }>(app.db, "select id, title, corrections, outcome, note from reply_tasks where id = ?", taskId);
  if (!t || !t.corrections) return { memories: 0, pages: 0 };
  const missing = (await all<{ missing: string | null }>(app.db, "select missing from reply_outcomes where task_id = ? and missing is not null", taskId)).map((r) => r.missing).filter(Boolean).join("；");
  const said = `回扫 ${t.id}：「${truncate(t.title, 60)}」后来被纠正${missing ? `（${truncate(missing, 120)}）` : ""}，这条是当时写的：对照最后的结论看还对不对，不对就改写`;
  const w = await existingWrites(app, { runs: await runsOf(app, taskId) });
  let memories = 0;
  const once = async (target: string, runId: string | null = null) => Number((await run(app.db, "insert or ignore into distill_rechecks(target, task_id, run_id, at) values(?,?,?,?)", target, t.id, runId, now())).changes) > 0;
  for (const id of w.memories ?? []) {
    if (!await one(app.db, "select 1 from memories where id = ? and status = 'active'", id) || !await once(`mem:${id}`)) continue;
    await run(app.db, "update memories set reviewed_at = null, review_note = ? where id = ?", said, id);
    memories++;
  }
  let pages = 0;
  if (w.pages?.length) {
    const { generateWiki } = await import("../generate.ts");
    const bySpace = new Map<string, string[]>();
    for (const p of w.pages) { const [space, ...slug] = p.split("/"); bySpace.set(space, [...(bySpace.get(space) ?? []), slug.join("/")]); }
    for (const [space, slugs] of bySpace) {
      const live = await seqFilter(slugs, async (s) => pageExists(app, space, s) && !await one(app.db, "select 1 from distill_rechecks where target = ?", `page:${space}/${s}`));
      if (!live.length) continue;
      try {
        const r = await generateWiki(app, { userId, spaceId: space, pages: live, focus: `这页有内容来自一次后来被纠正的回答（${truncate(t.title, 60)}${missing ? `：${truncate(missing, 120)}` : ""}）。对照那次对话最后的结论和材料核对相关段落，错的改掉，其余不动。` }) as { writeRuns?: string[] };
        for (const [i, id] of (r.writeRuns ?? []).entries()) await once(`page:${space}/${live[i]}`, id);
        pages += live.length;
      } catch (e) {
        console.warn(`[omem] 被纠正的页面没能安排复核（${space}）：${(e as Error).message}`);
      }
    }
  }
  return { memories, pages };
}

/** A path as a role writes it (`[[空间:路径]]`), bare. */
const pagePath = (raw?: string) => validSlug(raw?.trim().replace(/^\[\[|\]\]$/g, "").replace(/^[^:]+:/, "") ?? "");
/** The page a nomination was settled into (`page:<path>`) or is to go into next (`later:<path>`), from its note. */
export const namedPage = (note: string) => note.replace(/^(page|later):/, "").split("\n")[0].trim();
/** Back to the queue, checked but not written: the next batch of its space takes it first, with what this one found. */
export const putOff = (app: App, id: string, slug: string, note: string) =>
  run(app.db, "update distill_nominations set batch_run = null, note = ?, updated_at = ? where id = ?", `later:${slug}\n${note}`, now(), id);

export type Settlement = { id: string; decision: "page" | "written" | "merged" | "rejected" | "later"; page?: string; result?: string[]; note: string };

/**
 * A writing role's word on the nominations of its batch (`settle_nominations`): the planner names the page
 * one goes into (`page`), or says it is already covered (`merged`, with the page), not worth it
 * (`rejected`) or, once the batch has all the pages it may write, for the next one (`later`); the writer of experiences, methods and data says what it wrote (`written` /
 * `merged`, with the memory or entry). What it points at must exist in the batch's space, or be a skill
 * for a method batch.
 */
export async function settleNominations(app: App, runId: string, items: Settlement[]) {
  return withinTx(app.db, async () => {
    const me = await one<{ kind: string; input: string; space_id: string | null }>(app.db, "select kind, input, space_id from runs where id = ?", runId);
    if (me?.kind !== "distill") throw new HttpError(400, "settle_nominations 只在处理知识更新建议时用");
    const mine = new Set(json<{ ids?: string[] }>(me.input, {}).ids ?? []);
    const group = json<{ group?: string }>(me.input, {}).group;
    const space = me.space_id ?? "";
    const out: string[] = [];
    const most = app.config.wiki.distill.writing.pagesPerBatch;
    const planned = async () => new Set((await all<{ note: string }>(app.db, "select note from distill_nominations where id in (select value from json_each(?)) and status = 'pending' and note like 'page:%'", JSON.stringify([...mine]))).map((n) => namedPage(n.note)));
    // Pages first, so that `later` is weighed against all of them whatever the order.
    for (const s of [...items].sort((a, b) => Number(a.decision === "later") - Number(b.decision === "later"))) {
      const n = await one<NominationRow>(app.db, "select * from distill_nominations where id = ?", s.id);
      if (!n || !mine.has(s.id)) { out.push(`${s.id}：不在这一批里`); continue; }
      if (n.status !== "pending") { out.push(`${s.id}：已经是「${STATUS_LABELS[n.status]}」`); continue; }
      const note = s.note.trim();
      if (group === "page" && s.decision === "written") {
        out.push(`${s.id}：要写的页面用 page 交路径，页面发布后由宿主记为已写`);
        continue;
      }
      if (s.decision === "page") {
        if (group !== "page") { out.push(`${s.id}：这一批不写页面，用 written / merged`); continue; }
        const slug = pagePath(s.page);
        if (!slug) { out.push(`${s.id}：page 要写页面路径，${SLUG_RULE}`); continue; }
        await run(app.db, "update distill_nominations set note = ?, updated_at = ? where id = ?", `page:${slug}\n${note}`, now(), s.id);
        out.push(`${s.id}：写进 ${slug}${pageExists(app, space, slug) ? "（已有的页）" : "（新页）"}：交 submit_plan 时把这一页列进去`);
        continue;
      }
      if (s.decision === "later") {
        const pages = await planned(), slug = pagePath(s.page);
        if (group !== "page" || !slug) { out.push(`${s.id}：later 只用在页面批次，page 写建议的页面路径，${SLUG_RULE}`); continue; }
        if (pages.has(slug)) { out.push(`${s.id}：${slug} 这批就写，用 page 并进去`); continue; }
        if (pages.size < most) { out.push(`${s.id}：这批还能写 ${most - pages.size} 页，用 page`); continue; }
        await putOff(app, s.id, slug, truncate(note, 300));
        out.push(`${s.id}：下一批先写，建议写进 ${slug}`);
        continue;
      }
      if (s.decision === "rejected") {
        if (note.length < 2) { out.push(`${s.id}：否掉要写一句原因`); continue; }
        await run(app.db, "update distill_nominations set status = 'rejected', note = ?, updated_at = ? where id = ?", truncate(note, 300), now(), s.id);
        out.push(`${s.id}：${STATUS_LABELS.rejected}`);
        continue;
      }
      const result = (s.result ?? []).map((x) => x.trim()).filter(Boolean);
      if (group === "method" && (result.length !== 1 || !/^skill:[a-z0-9][a-z0-9-]{0,47}$/.test(result[0]) || !findSkill(app, result[0].slice(6)))) {
        out.push(`${s.id}：result 要写一个已存在的技能 skill:<名称>`);
        continue;
      }
      const bad = group === "method" ? undefined : await seqFind(result, async (x) => !await pointsInto(app, x, space));
      if (!result.length || bad) { out.push(`${s.id}：result 要写这次写成或改进的 ${group === "page" ? "page:<路径>" : group === "data" ? "口径条目 src:<id>" : group === "file" ? "工作文件 src:<id>" : "记忆 mem:<id>"}${bad ? `（${bad} 不在空间 ${space} 里或不存在）` : ""}`); continue; }
      await run(app.db, "update distill_nominations set status = ?, result = ?, note = ?, written_at = ?, updated_at = ? where id = ?", s.decision, JSON.stringify(result), truncate(note, 300), now(), now(), s.id);
      out.push(`${s.id}：${STATUS_LABELS[s.decision]}`);
    }
    const left = await seqFilter([...mine], (id) => one(app.db, "select 1 from distill_nominations where id = ? and status = 'pending' and write_run is null and batch_run is not null and note not like 'page:%'", id));
    out.push(left.length ? `还没有结论的：${left.join("、")}` : "这一批都有结论了");
    return out.join("\n");
  });
}

async function pointsInto(app: App, ref: string, space: string) {
  const id = ref.replace(/^(mem|src|page):/, "").replace(/#.*$/, "");
  if (ref.startsWith("mem:")) return !!await one(app.db, "select 1 from memories where id = ? and space_id = ?", id, space);
  if (ref.startsWith("src:")) return !!await one(app.db, "select 1 from sources where id = ? and space_id = ? and deleted_at is null", id, space);
  if (ref.startsWith("page:")) return pageExists(app, space, id.replace(new RegExp(`^${space}/`), ""));
  return false;
}

/** After a sweep or backfill run: its tasks are read for nominations, and corrected ones send earlier writes back to review. */
export async function afterSweep(app: App, runId: string, ids?: string[]) {
  // The sweep is the core's (outcome-review.ts): with the wiki module off its tasks stay unread for nominations.
  if (!moduleEnabled("wiki")) return { tasks: 0, memories: 0, pages: 0 };
  const tasks = ids ?? (await all<{ id: string }>(app.db, "select id from reply_tasks where run_id = ?", runId)).map((r) => r.id);
  await run(app.db, "update reply_tasks set nominated_at = ? where id in (select value from json_each(?)) and nominated_at is null", now(), JSON.stringify(tasks));
  const userId = await runUser(app, runId);
  let memories = 0, pages = 0;
  for (const id of tasks) {
    if (!await one(app.db, "select 1 from reply_tasks where id = ? and corrections > 0", id)) continue;
    const r = await reviewCorrected(app, id, userId);
    memories += r.memories;
    pages += r.pages;
  }
  return { tasks: tasks.length, memories, pages };
}

const RELEASED = "本人让写";
/** 本人点了写的，设置里的“先等着”不拦（held.ts）。 */
export const released = (note: string) => note.startsWith(RELEASED);

/**
 * The owner's word on one that is not settled yet: write it (in another space, or into a page there, if they say so),
 * turn it down, or it is in a page already. `wait`: only sent to another space, written when its turn comes as before.
 * The HTTP endpoint and the provider share it.
 */
export async function decideNomination(app: App, id: string, b: { status: "pending" | "rejected" | "merged"; space?: string; note?: string; page?: string; wait?: boolean }) {
  const n = await one<NominationRow>(app.db, "select * from distill_nominations where id = ?", id);
  if (!n) throw new HttpError(404, "没有这条提名");
  if (n.status !== "owner" && n.status !== "pending") throw new HttpError(409, "这条提名已经有结论了");
  if (b.space && !await one(app.db, "select 1 from spaces where id = ?", b.space)) throw new HttpError(404, `没有空间 ${b.space}`);
  const space = b.space ?? n.space_id, page = pagePath(b.page), at = now();
  if ((b.status === "merged" || (b.status === "pending" && b.page)) && !(page && pageExists(app, space, page))) throw new HttpError(404, `空间 ${space} 没有页面 ${b.page?.trim() || "（没写 page）"}`);
  if (b.status === "pending" && page && n.kind !== "case" && n.kind !== "knowledge") throw new HttpError(400, `${KIND_LABELS[n.kind]}不写成页面，不用填 page`);
  const moved = b.status === "pending" && space !== n.space_id ? await evidenceIn(app, n, space) : n;
  // What it was to change stays in its own space.
  const apart = n.target && !n.target.startsWith("skill:") && space !== n.space_id;
  const target = b.status === "pending" && page ? `page:${space}/${page}` : apart ? null : n.target;
  const rebuild = n.kind === "data" && moved !== n;
  if (n.kind === "data" && b.status === "pending") {
    // 只移交已核实的公开材料，保留原始运行供本人追溯，不把原草稿交给写作。
    if (rebuild) {
      moved.detail = "";
      const readers = json<Existing>(n.existing, {}).readers;
      if (readers) moved.existing = JSON.stringify({ readers });
      moved.refs = JSON.stringify(json<string[]>(moved.refs, []).filter(ref => ref.startsWith("src:")));
    }
    if (!await dataWritable(app, { ...n, ...moved, space_id: space, target, ...(rebuild && { task_id: null, item_id: null }) }))
      throw new HttpError(409, DATA_REVIEW);
  }
  const note = b.status === "pending" ? b.wait ? b.note ?? "" : [RELEASED, b.note].filter(Boolean).join("：") : b.note ?? { rejected: "本人否了", merged: "本人说已经在这页了" }[b.status];
  const record = rebuild ? { conclusion: FROM_EVIDENCE, why: "", wrong: null, topic: "", object: null, task_id: null, item_id: null, corrected: 0 } : n;
  await run(app.db, `update distill_nominations set conclusion=?,why=?,wrong=?,topic=?,object=?,task_id=?,item_id=?,corrected=?,
    status=?,space_id=?,origin_space=?,note=?,target=?,refs=?,existing=?,detail=?,result=?,written_at=?,
    batch_run=null,write_run=null,ready_since=null,tries=0,updated_at=? where id=?`,
    record.conclusion, record.why, record.wrong, record.topic, record.object, record.task_id, record.item_id, record.corrected,
    b.status, space, moved.origin_space, note, target, moved.refs, moved.existing, moved === n ? apart ? truncate(apartFrom(n.detail, n.target!), 2000) : n.detail : truncate(moved.detail, 4000),
    b.status === "merged" ? JSON.stringify([`page:${space}/${page}`]) : "[]", b.status === "merged" ? at : null, at, id);
  return one<NominationRow>(app.db, "select * from distill_nominations where id = ?", id);
}
