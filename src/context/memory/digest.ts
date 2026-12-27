import { seqFilter, seqMap } from "../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { findSpace, getSpace } from "../../core/spaces.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { effectiveLevel, filterSql, LEVEL_LABELS, LEVELS, nodeLevels, sourceFilter, sourceNotes, noteText, type SourceFilter } from "../sources/intake/attention.ts";
import { levelSql } from "../sources/intake/level-sql.ts";
import { catalog, nodePath, sourcesUnder } from "../sources/catalog.ts";
import { chatFacts, factLine, type Reader } from "../sources/intake/chat-brief.ts";
import { executionSchema, validateExecution, type Execution } from "../../kernel/agent/execution.ts";
import { quietReason } from "../../loops/chat/quiet.ts";
import { runRole } from "../../kernel/agent/run/runner.ts";
import { recordSourceBatch, type SourcePassage } from "../../kernel/agent/runs/events.ts";
import { createRun, getRun, registerHandler, ResumeAfterSendBudget, runUser, type Run, type RunContext } from "../../kernel/agent/run/runs.ts";
import { can, isOwner, othersPersonal } from "../../kernel/identity/permissions.ts";
import { runReadScope } from "../../kernel/identity/run-subjects.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { readableSourceIds, readableSourceQuery, sourceVisible } from "../../kernel/identity/visibility.ts";
import { hiddenPrivate, privateFilter } from "../../kernel/identity/visibility/private.ts";
import { readAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { finish, offer, record, RETRY_AFTER, RETRY_BATCH } from "../shared/batch-results.ts";
import { classExclusion, closedClassRules } from "../../kernel/modules/context-classes.ts";

/**
 * Working through material already stored, in batches, on behalf of the person who started the
 * job. New material is digested as it arrives (ingest); the backlog — months of
 * backfilled chats, a whole Feishu wiki imported at once — needs its own pace and order:
 *
 * - triage: an Agent (triager) reads titles, paths and the head of each source, and gives it a level
 *   (focus / normal / reference / ignore) so search and later digestion know what matters.
 * - digest: an Agent (distiller) reads the sources in full, most important first, and turns them into
 *   knowledge: topic and case pages, notes on outdated / key parts of the source, memories (for one
 *   Agent profile when the job names it, e.g. an on-call investigator's experience).
 *
 * A job runs `parallel` batches at a time (each on whichever of the role's models has room, see
 * capacity.ts); the `digest` schedule (every 10 minutes) and each finished batch queue the next.
 * A digest batch carries the sources' text in the task, so the Agent reads a large batch in one go.
 * Sources done are remembered with their hash, so a changed source is read again. The distiller says per source what
 * came of it (recordDigestResults); one it did not get to stays for the next batch.
 */

export const digestInput = z.object({
  mode: z.enum(["triage", "digest"]),
  space: z.string(),
  filter: sourceFilter.omit({ space: true }).default({}),
  /** What the owner wants out of it, in the owner's words. */
  goal: z.string().max(4000).default(""),
  /** Agent profile (or built-in role) whose experience the digest writes. */
  agent: z.string().optional(),
  execution: executionSchema.optional(),
  /** Most sources per batch. */
  batch: z.number().int().min(1).max(300).optional(),
  /** Characters of source text per digest batch (the text goes into the task). */
  chars: z.number().int().min(10_000).max(600_000).optional(),
  /** Batches at a time. */
  parallel: z.number().int().min(1).max(16).optional(),
  /** Start only once this job is no longer active or paused (e.g. digest after the triage of the same material). */
  after: z.string().optional(),
  title: z.string().max(80).optional(),
});
export type DigestInput = z.infer<typeof digestInput>;
type JobRow = { id: string; space_id: string; mode: "triage" | "digest"; body: string; status: string; total: number; done: number; run_id: string | null; created_at: string; updated_at: string };
export type DigestJob = Omit<JobRow, "body" | "space_id" | "run_id" | "created_at" | "updated_at"> & { spaceId: string; runId: string | null; createdAt: string; updatedAt: string; body: DigestInput & { failures?: number; userId?: string } };

const toJob = (r: JobRow): DigestJob => ({ id: r.id, spaceId: r.space_id, mode: r.mode, status: r.status, total: r.total, done: r.done, runId: r.run_id, createdAt: r.created_at, updatedAt: r.updated_at, body: json(r.body, {} as DigestInput) });

const TRIAGE_BATCH = 150;
const DIGEST_CHARS = 150_000;
const DIGEST_MAX = 40;
const MAX_FAILURES = 3;

// Legacy jobs always ran on the installation account. New jobs take the user from the authenticated
// caller, never the submitted body. Pausing, restarting or changing pace cannot replace this user.
export const digestUser = async (app: App, job: Pick<DigestJob, "body">) => job.body.userId ?? (await hostAccount(app)).userId;

export async function mayDigest(app: App, userId: string, space: string, mode: DigestInput["mode"]) {
  const target = await findSpace(app, space);
  return !!target && target.kind !== "worktree" && await can(app, userId, "sources.digest", space) && await can(app, userId, "space.read", space) &&
    await can(app, userId, "sources.view", space) && await can(app, userId, "memory.write", space) &&
    (mode !== "triage" || await can(app, userId, "sources.edit", space));
}

async function ownsJob(app: App, job: DigestJob, userId: string, spaces?: string[] | null) {
  return (!spaces || spaces.includes(job.spaceId)) && await digestUser(app, job) === userId && await mayDigest(app, userId, job.spaceId, job.mode);
}

/** Another member's job the owner may see and pause or stop (never resume or re-pace: it runs on that member's account). */
async function overseesJob(app: App, job: DigestJob, userId: string) {
  return await digestUser(app, job) !== userId && await isOwner(app, userId) && await can(app, userId, "space.read", job.spaceId);
}

export async function digestFor(app: App, userId: string, id: string, spaces?: string[] | null) {
  const job = await getDigestJob(app, id);
  if (!await ownsJob(app, job, userId, spaces)) throw new HttpError(404, `没有整理任务 ${id}`);
  return job;
}

export async function digestsFor(app: App, userId: string, opts: { all?: boolean; spaces?: string[] | null; oversee?: boolean } = {}) {
  // Apply the history limit to this person's jobs. Another person's recent activity cannot hide them.
  const mine: DigestJob[] = [];
  for (let offset = 0; mine.length < 100; offset += 100) {
    const page = await listDigestJobs(app, { all: opts.all, offset });
    mine.push(...await seqFilter(page, async job => await ownsJob(app, job, userId, opts.spaces) || (opts.oversee && await overseesJob(app, job, userId))));
    if (page.length < 100) break;
  }
  return mine.slice(0, 100);
}

/**
 * A level 整理 (an ingest run) set after reading the source in full. Grading reads titles and the first
 * lines only, so it leaves these alone, unless the owner wrote what the job is for: 整理 did not know that.
 */
const BY_INGEST = "(s.attention_by = 'agent' and exists (select 1 from runs ar where ar.id = s.attention_run and ar.kind = 'ingest'))";

type DigestSelection = Pick<DigestJob, "spaceId" | "mode" | "body"> & { id: string | null };

/** Which sources a job covers: its filter in its space; a digest skips reference and ignore. */
async function pendingSql(app: App, job: DigestSelection, keepDone = false) {
  const f: SourceFilter = { ...job.body.filter, space: job.spaceId };
  const w = await filterSql(f, null, app);
  const userId = await digestUser(app, job);
  if (!await isOwner(app, userId)) {
    const visible = await readableSourceQuery(app, userId, job.spaceId);
    w.sql += ` and s.id in (${visible.sql})`;
    w.params.push(...visible.params);
  } else {
    const own = await privateFilter(app, userId, "s");
    w.sql += ` and ${own.sql}`;
    w.params.push(...own.params);
  }
  // Not the sources of a closed subclass (chats, data definitions, cases: kernel/modules/context-classes.ts): counted and taken only while it is on.
  const off = classExclusion(closedClassRules("sources"), { kind: "s.kind", uri: "s.uri" });
  if (off) { w.sql += ` and ${off.sql}`; w.params.push(...off.params); }
  const skip = job.mode === "digest" ? `(${levelSql()} is null or ${levelSql()} in ('focus'))`
    : `((s.attention_by is null or s.attention_by != 'owner')${(job.body.goal ?? "").trim() ? "" : ` and not ${BY_INGEST}`})`;
  return {
    from: `from sources s left join digest_done d on d.job_id = ? and d.source_id = s.id where ${w.sql} and (${skip}${keepDone ? " or d.source_id is not null" : ""})`,
    params: [job.id, ...w.params],
    skip,
  };
}

/** Progress: sources this job already did count even when the batch then lowered their level. */
export async function countDigest(app: App, job: DigestSelection) {
  const q = await pendingSql(app, job, job.id !== null);
  // A preview has no completed versions yet, so every match is pending.
  const pending = job.id === null ? "count(*)" : `sum((d.source_id is null or d.hash != s.hash) and ${q.skip})`;
  const r = (await one<{ total: number; pending: number | null }>(app.db, `select count(*) total, ${pending} pending ${q.from}`, ...q.params))!;
  return { total: r.total, left: r.pending ?? 0 };
}

/** Count the caller's pending material before creating a job. No row, worker or model call. */
export async function previewDigestJob(app: App, userId: string, input: unknown) {
  const body = { ...digestInput.parse(input), userId };
  if (!await mayDigest(app, userId, body.space, body.mode)) throw new HttpError(403, "无权整理这个空间的存量材料");
  const { total } = await countDigest(app, { id: null, spaceId: body.space, mode: body.mode, body });
  return { matched: total };
}

export async function createDigestJob(app: App, userId: string, input: unknown) {
  const body = { ...digestInput.parse(input), userId };
  if (!await mayDigest(app, userId, body.space, body.mode)) throw new HttpError(403, "无权整理这个空间的存量材料");
  if (body.after) await digestFor(app, userId, body.after);
  await getSpace(app, body.space);
  if (body.agent) readAgentSpec(app, body.agent);
  if (body.execution) body.execution = await validateExecution(app, body.execution, userId);
  const id = newId("dj");
  const at = now();
  await run(app.db, "insert into digest_jobs(id, space_id, mode, body, created_at, updated_at) values(?,?,?,?,?,?)", id, body.space, body.mode, JSON.stringify(body), at, at);
  const job = await getDigestJob(app, id);
  const c = await countDigest(app, job);
  await run(app.db, "update digest_jobs set total = ?, done = ? where id = ?", c.total, c.total - c.left, id);
  await queueNextBatch(app, id);
  return getDigestJob(app, id);
}

export async function getDigestJob(app: App, id: string) {
  const r = await one<JobRow>(app.db, "select * from digest_jobs where id = ?", id);
  if (!r) throw new HttpError(404, `没有整理任务 ${id}`);
  return toJob(r);
}

/** Batches queued or running now, for the web list. */
export async function inflightCount(app: App, jobId: string) {
  return (await inflight(app, jobId)).length;
}

export async function listDigestJobs(app: App, opts: { space?: string; all?: boolean; offset?: number } = {}) {
  return (await all<JobRow>(app.db, `select * from digest_jobs where 1=1 ${opts.space ? "and space_id = ?" : ""} ${opts.all ? "" : "and status in ('active','paused')"} order by created_at desc, id desc limit 100 offset ?`, ...(opts.space ? [opts.space] : []), opts.offset ?? 0)).map(toJob);
}

export async function setDigestStatus(app: App, userId: string, id: string, status: "active" | "paused" | "stopped", opts: { oversee?: boolean } = {}) {
  const other = opts.oversee && status !== "active" ? await getDigestJob(app, id) : null;
  const job = other && await overseesJob(app, other, userId) ? other : await digestFor(app, userId, id);
  const body = status === "active" ? { ...job.body, failures: 0 } : job.body;
  await run(app.db, "update digest_jobs set status = ?, body = ?, updated_at = ? where id = ?", status, JSON.stringify(body), now(), id);
  if (status === "active") await queueNextBatch(app, id);
  return getDigestJob(app, id);
}

/** Batches of a job that are queued or running, with the sources each one took. */
async function inflight(app: App, jobId: string) {
  return (await all<{ id: string; input: string }>(app.db, "select id, input from runs where kind in ('triage', 'digest') and status in ('queued', 'running') and json_extract(input, '$.jobId') = ?", jobId))
    .map((r) => ({ id: r.id, sourceIds: json<{ sourceIds?: string[] }>(r.input, {}).sourceIds ?? [] }));
}

/**
 * The next sources of a job, leaving out those other batches took: what the last batch did not get through, then focus,
 * then the most recently updated.
 * A normal level is null, so the focus test is a case rather than a bare comparison (null sorts differently per database).
 */
async function nextBatch(app: App, job: DigestJob, taken: Set<string>) {
  const q = await pendingSql(app, job);
  const waiting = (await all<{ id: string; size: number; misses: number }>(
    app.db,
    `select s.id, length(s.text) size, coalesce((select b.misses from batch_results b where b.task = ? and b.target = s.id), 0) misses ${q.from} and (d.source_id is null or d.hash != s.hash) order by misses desc, case when ${levelSql()} = 'focus' then 0 else 1 end, s.updated_at desc, s.id limit ?`,
    resultsTask(job.id),
    ...q.params,
    400 + taken.size,
  )).filter((r) => !taken.has(r.id));
  if (job.mode === "triage") return waiting.slice(0, job.body.batch ?? TRIAGE_BATCH).map((r) => r.id);
  // Two batches in a row did not get through these: a few on their own.
  const stuck = waiting.filter((r) => r.misses >= RETRY_AFTER);
  const rows = stuck.length ? stuck.slice(0, RETRY_BATCH) : waiting;
  const max = job.body.batch ?? DIGEST_MAX;
  const budget = job.body.chars ?? DIGEST_CHARS;
  const out: string[] = [];
  let chars = 0;
  for (const r of rows) {
    if (out.length && (chars + r.size > budget || out.length >= max)) break;
    out.push(r.id);
    chars += r.size;
  }
  return out;
}

/** A queued batch may have acquired a prerequisite after it was queued. */
async function waitingForJob(app: App, job: DigestJob) {
  return !!job.body.after && !!await one(app.db, "select 1 from digest_jobs where id = ? and status in ('active','paused')", job.body.after);
}

/**
 * Queue batches until the job has `parallel` in flight, or nothing is left. Returns the new runs.
 * `finishing` is the batch calling this as it ends (still marked running).
 */
export async function queueNextBatch(app: App, id: string, finishing?: string) {
  const job = await getDigestJob(app, id);
  if (job.status !== "active") return [];
  const userId = await digestUser(app, job);
  if (!await mayDigest(app, userId, job.spaceId, job.mode)) {
    await pauseForAccess(app, id);
    return [];
  }
  if (await waitingForJob(app, job)) return [];
  const running = (await inflight(app, id)).filter((r) => r.id !== finishing);
  const taken = new Set(running.flatMap((r) => r.sourceIds));
  const c = await countDigest(app, job);
  const queued = [];
  let done = c.total - c.left;
  while (running.length + queued.length < (job.body.parallel ?? 1)) {
    const ids = await nextBatch(app, job, taken);
    if (!ids.length) break;
    for (const s of ids) taken.add(s);
    const r = await createRun(app, {
      kind: job.mode === "triage" ? "triage" : "digest",
      userId,
      spaceId: job.spaceId,
      title: `${job.mode === "triage" ? "分级" : "整理存量"}：${truncate(job.body.title ?? describeJob(job), 50)}（${done + 1}–${done + ids.length} / ${c.total}）`,
      input: { jobId: id, sourceIds: ids },
    });
    done += ids.length;
    queued.push(r);
  }
  if (!running.length && !queued.length) {
    await run(app.db, "update digest_jobs set status = 'done', run_id = null, total = ?, done = ?, updated_at = ? where id = ?", c.total, c.total, now(), id);
    await notify(app, { userId, title: `整理任务完成：${job.body.title ?? describeJob(job)}`, body: `共 ${c.total} 份材料`, link: "#/sources", urgency: "later" });
    // Jobs waiting for this one start now rather than at the next schedule tick.
    for (const j of await listDigestJobs(app)) if (j.body.after === id) await queueNextBatch(app, j.id);
    return [];
  }
  const latest = queued.at(-1)?.id ?? running.at(-1)?.id ?? null;
  await run(app.db, "update digest_jobs set run_id = ?, total = ?, done = ?, updated_at = ? where id = ?", latest, c.total, c.total - c.left, now(), id);
  return queued;
}

/** Change a running job's pace: batches at a time, sources and characters per batch. */
export async function updateDigestJob(app: App, userId: string, id: string, patch: unknown) {
  const p = Object.fromEntries(Object.entries(digestInput.pick({ parallel: true, batch: true, chars: true, after: true }).partial().parse(patch)).filter(([, v]) => v !== undefined));
  const job = await digestFor(app, userId, id);
  if (typeof p.after === "string" && p.after) {
    const seen = new Set([id]);
    for (let after: string | undefined = p.after; after;) {
      if (seen.has(after)) throw new HttpError(400, "整理任务不能直接或间接等待自己");
      seen.add(after);
      after = (await digestFor(app, userId, after)).body.after;
    }
  }
  await run(app.db, "update digest_jobs set body = ?, updated_at = ? where id = ?", JSON.stringify({ ...job.body, ...p }), now(), id);
  await queueNextBatch(app, id);
  return getDigestJob(app, id);
}

/** Every active job gets its next batch (the schedule; restarts and failed batches resume here). */
export async function tickDigestJobs(app: App) {
  // A user's history page has a limit. Paused or newer jobs must not crowd older users out of scheduling.
  const active = await all<{ id: string }>(app.db, "select id from digest_jobs where status='active' order by created_at, id");
  for (const j of active) await queueNextBatch(app, j.id);
}

export function describeJob(job: DigestJob) {
  const f = job.body.filter;
  const what = [f.title_contains && `标题含“${f.title_contains}”`, f.wiki_path_contains && `知识库目录含“${f.wiki_path_contains}”`, f.chat_id && `会话 ${f.chat_id}`, f.kind, f.level && LEVEL_LABELS[f.level]].filter(Boolean).join("、");
  return `${job.spaceId}${what ? ` · ${what}` : ""}`;
}

// ---- the batch runs ----------------------------------------------------------------------------

/**
 * The catalog folders this batch sits in (sources/catalog.ts), largest share first: a triager sets a
 * whole folder at once (`set_source_attention(under=…)`) and then only the exceptions.
 */
async function folderLines(app: App, spaceId: string, ids: string[]) {
  const cat = await catalog(app, spaceId);
  const count = new Map<string, number>();
  for (const id of ids) {
    const own = cat.nodeOf.get(id);
    const parent = own ? cat.nodes.get(own)?.parent : undefined;
    if (parent) count.set(parent, (count.get(parent) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, 30)
    .map(([k, n]) => `- ${k}「${nodePath(cat, k)}」：本批 ${n} 份，目录里共 ${sourcesUnder(cat, k).length} 份`).join("\n");
}

/**
 * How a Feishu doc got in when nobody gave it directly: the doc whose link the capture followed.
 * A fact for whoever judges how much it matters — what the owner opened or pasted says more about
 * the owner than what a link in someone's page dragged along.
 */
export async function broughtBy(app: App, meta: Record<string, unknown>, reader: Reader) {
  const url = typeof meta.parentUrl === "string" ? meta.parentUrl : "";
  if (!url) return "";
  // The same URI can have copies in several spaces, each with its own title and permissions.
  for (const spaceId of reader.scope ?? []) {
    const p = await one<{ id: string; title: string }>(app.db,
      "select id, title from sources where space_id = ? and uri = ? and deleted_at is null", spaceId, url);
    if (p?.title && await sourceVisible(app, reader.userId, p.id) === true) return `跟着《${truncate(p.title, 40)}》里的链接带进来的`;
  }
  return "跟着别的文档里的链接带进来的";
}

/**
 * What the owner decided by hand in this space, as examples for a grading batch: the latest sources
 * of each level, the folders the owner set, and the folder levels of an Agent the owner turned down.
 * What a space is for is rarely written down in full; the owner's own choices say it.
 */
export async function ownerChoices(app: App, spaceId: string) {
  const PER_LEVEL = 8;
  const lines: string[] = [];
  for (const level of LEVELS) {
    const rows = await all<{ title: string; kind: string }>(app.db,
      `select title, kind from sources where space_id = ? and deleted_at is null and attention_by = 'owner' and ${level === "normal" ? "attention is null" : "attention = ?"} order by attention_at desc limit ?`,
      ...(level === "normal" ? [spaceId] : [spaceId, level]), PER_LEVEL);
    if (rows.length) lines.push(`- ${LEVEL_LABELS[level]}：${rows.map((r) => `《${truncate(r.title, 36)}》`).join("、")}`);
  }
  const cat = await catalog(app, spaceId);
  for (const l of (await nodeLevels(app, spaceId, { all: true })).filter((l) => (l.by === "owner" || l.status === "rejected") && cat.nodes.has(l.key)).sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 12))
    lines.push(l.status === "rejected" ? `- 目录「${nodePath(cat, l.key)}」：有 Agent 定成${LEVEL_LABELS[l.level]}，本人否定了` : `- 目录「${nodePath(cat, l.key)}」：${LEVEL_LABELS[l.level]}`);
  return lines.join("\n");
}

/**
 * For grading a chat: what 整理 wrote about it (purpose, kind, lately) and the level 整理 gave it or
 * another month of it after reading the lines, with the reason. The triager weighs these; nothing is decided here.
 */
async function chatNotes(app: App, s: { id: string; kind: string; uri: string; meta: string }, reader: Reader) {
  const { facts, ingestLevel } = await chatFacts(app, { ...s, meta: json<Record<string, unknown>>(s.meta, {}) }, reader);
  const lines: string[] = [];
  if (facts.length) lines.push(`  群画像：${facts.map((f) => `${factLine(f)}`).join("；")}`);
  if (ingestLevel) lines.push(`  整理读过${ingestLevel.sourceId === s.id ? "后" : `同一个群的 ${ingestLevel.sourceId} 后`}定的档：${LEVEL_LABELS[ingestLevel.level]}${ingestLevel.reason ? `（${truncate(ingestLevel.reason, 80)}）` : ""}`);
  return lines.length ? `\n${lines.join("\n")}` : "";
}

async function sourceLines(app: App, ids: string[], head: number, reader: Reader | null, reads: SourcePassage[], spaceId?: string) {
  const cat = spaceId ? await catalog(app, spaceId) : null;
  return (await seqMap(ids, async (id) => {
    const s = await one<{ id: string; kind: string; title: string; uri: string; meta: string; attention: string | null; attention_by: string | null; node_level: string | null; node_level_by: string | null; updated_at: string; text: string }>(
      app.db, "select id, kind, title, uri, meta, attention, attention_by, node_level, node_level_by, updated_at, text from sources where id = ?", id);
    if (!s) return "";
    const meta = json<Record<string, unknown>>(s.meta, {});
    const own = cat?.nodeOf.get(id);
    const folder = own ? cat!.nodes.get(own)?.parent : undefined;
    const where = folder ? `目录 ${folder}` : [meta.wikiSpaceName, meta.wikiPath].filter(Boolean).join(" / ");
    const lines = s.text.split("\n").length;
    const lv = effectiveLevel(s);
    const level = lv.level !== "normal" ? `，现在：${LEVEL_LABELS[lv.level]}${lv.by === "owner" ? "（本人定的）" : ""}${lv.inherited ? "（随目录）" : ""}` : "";
    const notes = await sourceNotes(app, id);
    const came = reader ? await broughtBy(app, meta, reader) : "";
    const top = head ? `\n  开头：${truncate(s.text.slice(0, head).replace(/\s+/g, " "), head)}` : "";
    if (head && s.text) reads.push({ source: id, from: 1, to: s.text.slice(0, head).trimEnd().split("\n").length, version: s.updated_at });
    const chat = reader && head && s.kind === "chat" ? await chatNotes(app, s, reader) : "";
    return `- ${s.id} 〔${s.kind}〕${s.title}${where ? `（${where}）` : ""} · ${lines} 行 · 更新于 ${s.updated_at.slice(0, 10)}${came ? ` · ${came}` : ""}${level}${notes.length ? `\n  已有标注：${notes.map(noteText).join(" ")}` : ""}${chat}${top}`;
  })).filter(Boolean).join("\n");
}

/**
 * The sources' text for the task, numbered by line, within the budget; what does not fit says how
 * many lines are left to read with read_source.
 */
async function sourceBodies(app: App, ids: string[], budget: number, reads: SourcePassage[]) {
  let left = budget;
  return (await seqMap(ids, async (id) => {
    const s = await one<{ id: string; title: string; text: string; updated_at: string }>(app.db, "select id, title, text, updated_at from sources where id = ?", id);
    if (!s) return "";
    const lines = s.text.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length && left > 0; i++) {
      out.push(`${i + 1}│${lines[i]}`);
      left -= lines[i].length + 1;
    }
    if (out.length && s.text) reads.push({ source: id, from: 1, to: out.length, version: s.updated_at });
    const rest = lines.length - out.length;
    const more = rest ? `\n…（还有 ${rest} 行没附上，需要时 read_source(${s.id}) 从第 ${out.length + 1} 行读）` : "";
    return `### ${s.id} ${s.title}\n\n${out.join("\n")}${more}`;
  })).filter(Boolean).join("\n\n");
}

async function pauseForAccess(app: App, id: string) {
  await run(app.db, "update digest_jobs set status='paused', run_id=null, updated_at=? where id=? and status='active'", now(), id);
}

/** The job's rows in the shared record of batch results (context/shared/batch-results.ts). */
const resultsTask = (jobId: string) => `digest:${jobId}`;

const markDone = (app: App, jobId: string, sourceId: string, hash: string) =>
  run(app.db, "insert into digest_done(job_id, source_id, hash, at) values(?,?,?,?) on conflict(job_id, source_id) do update set hash = excluded.hash, at = excluded.at", jobId, sourceId, hash, now());

/**
 * What the distiller says about each source of its batch (tool `digest_results`): written down or looked at and nothing
 * worth keeping counts as read, at once; not finished waits for the next batch, like a source it says nothing about.
 */
export async function recordDigestResults(app: App, runId: string, results: { source_id: string; result: "wrote" | "nothing" | "unread" }[]) {
  const batch = await getRun(app, runId);
  if (batch.kind !== "digest") throw new HttpError(403, "只有整理存量材料的批次能交逐份结果");
  const job = await getDigestJob(app, (batch.input as { jobId: string }).jobId);
  const userId = await requireBatchUser(app, batch, job);
  const offered = new Map((await all<{ target: string; version: string }>(app.db, "select target, version from batch_results where task = ? and run_id = ?", resultsTask(job.id), runId)).map((r) => [r.target, r.version]));
  const hashes = await batchSources(app, userId, job.spaceId, results.map((r) => r.source_id));
  return (await seqMap(results, async ({ source_id: id, result }) => {
    if (!offered.has(id)) return `${id} 不在这一批里，跳过`;
    if (result === "unread") return `${id} 留到下一批`;
    if (hashes.get(id) !== offered.get(id)) return `${id} 开始整理后内容变了或已经读不到，跳过`;
    await record(app, runId, id, result);
    await markDone(app, job.id, id, offered.get(id)!);
    return `${id} ${result === "wrote" ? "记下了" : "看过，没什么可记"}`;
  })).join("\n");
}

async function requireBatchUser(app: App, run: Run, job: DigestJob) {
  const userId = await digestUser(app, job);
  if (run.kind !== job.mode || run.spaceId !== job.spaceId || await runUser(app, run.id) !== userId)
    throw new HttpError(403, "整理批次和任务归属不一致");
  if (!await mayDigest(app, userId, job.spaceId, job.mode) || !(await runReadScope(app, run.id, [job.spaceId])).length) {
    await pauseForAccess(app, job.id);
    throw new HttpError(403, "整理权限已变化，任务已暂停");
  }
  return userId;
}

/** An id saved in a queued batch is not permission to send its body to a model. */
async function batchSources(app: App, userId: string, spaceId: string, ids: string[]) {
  const allowed = await isOwner(app, userId) ? null : await readableSourceIds(app, userId, ids, spaceId);
  const hidden = await hiddenPrivate(app, userId, "source", ids);
  const hashes = new Map<string, string>();
  for (const id of ids) {
    if (allowed && !allowed.has(id) || hidden.has(id)) continue;
    const source = await one<{ hash: string }>(app.db, "select hash from sources where id=? and space_id=? and deleted_at is null", id, spaceId);
    if (source) hashes.set(id, source.hash);
  }
  return hashes;
}

async function runBatch(ctx: RunContext, mode: "triage" | "digest") {
  const { jobId, sourceIds: requested } = ctx.run.input as { jobId: string; sourceIds: string[] };
  const job = await getDigestJob(ctx.app, jobId);
  const userId = await requireBatchUser(ctx.app, ctx.run, job);
  if (job.status !== "active" || await waitingForJob(ctx.app, job)) {
    await run(ctx.app.db, "update digest_jobs set run_id = null where id = ? and run_id = ?", jobId, ctx.run.id);
    return { quiet: true, summary: "整理任务已暂停、停止或在等前置任务，本批未开始" };
  }
  // Recheck the selection, permissions and completed versions together, keeping the original batch order.
  const q = await pendingSql(ctx.app, job);
  const rows = requested.length ? await all<{ id: string; hash: string }>(ctx.app.db,
    `select s.id, s.hash ${q.from} and s.id in (${requested.map(() => "?").join(",")}) and (d.source_id is null or d.hash != s.hash)`,
    ...q.params, ...requested) : [];
  const hashes = new Map(rows.map(r => [r.id, r.hash]));
  const sourceIds = [...new Set(requested)].filter(id => hashes.has(id));
  // A member's personal space can hold private titles and folders even when the instance owner can work there.
  const reader = await isOwner(ctx.app, userId) && !await othersPersonal(ctx.app, job.spaceId, userId) ? { userId, scope: [job.spaceId] } : null;
  const b = job.body;
  const goal = b.goal ? `\n\n## 本人要的\n\n${b.goal}` : "";
  const forAgent = b.agent ? `\n\n## 经验写给谁\n\n这批材料的经验（遇到 X 先看 Y、某类问题的判断方法）写成 \`${b.agent}\` 的专属记忆：\`remember(kind="experience", agent="${b.agent}", …)\`；案例写成页面（\`cases/<主题>\`），记忆里链接到它。` : "";
  // Hand-picked examples, full folders, other documents and chat history may include private sources.
  const choices = mode === "triage" && reader ? await ownerChoices(ctx.app, job.spaceId) : "";
  const folders = mode === "triage" && reader ? await folderLines(ctx.app, job.spaceId, sourceIds) : "";
  const reads: SourcePassage[] = [];
  const task = mode === "triage"
    ? `给下面 ${sourceIds.length} 份材料分级（空间 ${job.spaceId}）。${goal}${choices ? `\n\n## 本人在这个空间定过的档\n\n${choices}` : ""}${folders ? `\n\n## 所在目录\n\n${folders}` : ""}\n\n## 材料\n\n${await sourceLines(ctx.app, sourceIds, 300, reader, reads, reader ? job.spaceId : undefined)}`
    : `整理下面 ${sourceIds.length} 份已经入库的材料（空间 ${job.spaceId}）。每份看完用 \`digest_results\` 交一个结果，没什么可记的也要交；没交的下一批会再读一遍。${goal}${forAgent}\n\n## 材料（重点关注的在前）\n\n${await sourceLines(ctx.app, sourceIds, 0, reader, reads)}\n\n## 正文（带行号，标注时用这些行号）\n\n${await sourceBodies(ctx.app, sourceIds, b.chars ?? DIGEST_CHARS, reads)}`;
  let ok = false, deferred = false;
  try {
    if (!sourceIds.length) {
      ok = true;
      return { quiet: true, summary: "本批没有仍可读取的材料" };
    }
    await recordSourceBatch(ctx.app, ctx.run.id, reads);
    if (mode === "digest") await offer(ctx.app, { kind: resultsTask(jobId), spaceId: job.spaceId, runId: ctx.run.id }, [...hashes].map(([id, version]) => ({ id, version })));
    const r = await runRole(ctx.app, {
      role: mode === "triage" ? "triager" : "distiller",
      userId,
      readScope: [job.spaceId],
      stageKey: "digest/batch",
      execution: b.execution as Execution | undefined,
      spaceId: job.spaceId,
      spaces: [job.spaceId],
      task,
      runId: ctx.run.id,
      signal: ctx.signal,
      onEvent: (e) => ctx.event(e.type, e),
    });
    await requireBatchUser(ctx.app, ctx.run, job);
    await run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
    ok = true;
    const reason = await quietReason(ctx.app, ctx.run.id);
    return { summary: r.text.trim() || reason || "", quiet: !!reason };
  } catch (e) {
    deferred = e instanceof ResumeAfterSendBudget;
    throw e;
  } finally {
    if (!deferred) await finishBatch();
  }

  async function finishBatch() {
    // Grading does the whole batch in one go. A digest batch has its results already; what three batches did not get through is left at that.
    if (ok) {
      const done = mode === "triage" ? sourceIds : await finish(ctx.app, ctx.run.id), still = await batchSources(ctx.app, userId, job.spaceId, done);
      for (const [id, hash] of still) if (hash === hashes.get(id)) await markDone(ctx.app, jobId, id, hash);
    }
    // Too many failures in a row pause the job (the model is out of quota, the backend is down…).
    const latest = await getDigestJob(ctx.app, jobId);
    const failures = ok ? 0 : (latest.body.failures ?? 0) + 1;
    const paused = failures >= MAX_FAILURES && latest.status === "active";
    await run(ctx.app.db, "update digest_jobs set body = ?, status = ?, run_id = case when run_id = ? then null else run_id end, updated_at = ? where id = ?", JSON.stringify({ ...latest.body, failures }), paused ? "paused" : latest.status, ctx.run.id, now(), jobId);
    if (paused) await notify(ctx.app, { userId, title: `整理任务暂停：连续 ${failures} 批失败`, body: `${latest.body.title ?? describeJob(latest)}。看运行记录里的错误，处理后在材料页继续。`, link: `#/runs/${ctx.run.id}` });
    if (!ctx.signal.aborted) await queueNextBatch(ctx.app, jobId, ctx.run.id);
  }
}

registerHandler("triage", (ctx) => runBatch(ctx, "triage"));
registerHandler("digest", (ctx) => runBatch(ctx, "digest"));

/** A short status of the jobs, for tools and the CLI. */
export async function digestStatusText(app: App, jobs: DigestJob[]) {
  if (!jobs.length) return "没有进行中的整理任务。";
  return (await seqMap(jobs, async (j) => {
    const c = await countDigest(app, j);
    const batches = await seqMap(await inflight(app, j.id), async (b) => `${b.id}（${(await getRun(app, b.id)).status}）`);
    const pace = `${j.body.after ? `等 ${j.body.after} 做完后开始，` : ""}同时 ${j.body.parallel ?? 1} 批${j.body.batch ? `、每批最多 ${j.body.batch} 份` : ""}${j.body.chars ? `、每批 ${j.body.chars} 字` : ""}`;
    return `- ${j.id} ${j.mode === "triage" ? "分级" : "整理"} · ${j.body.title ?? describeJob(j)} · ${j.status} · ${c.total - c.left}/${c.total} · ${pace}${batches.length ? ` · 进行中 ${batches.join("、")}` : ""}${j.body.agent ? ` · 经验写给 ${j.body.agent}` : ""}`;
  })).join("\n");
}
