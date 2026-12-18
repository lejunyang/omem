import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { getSpace } from "../../core/spaces.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { effectiveLevel, filterSql, LEVEL_LABELS, LEVELS, levelSql, nodeLevels, sourceFilter, sourceNotes, noteText, type SourceFilter } from "../sources/intake/attention.ts";
import { catalog, nodePath, sourcesUnder } from "../sources/catalog.ts";
import { chatFacts, factLine, type Reader } from "../sources/intake/chat-brief.ts";
import { executionSchema, type Execution } from "../../kernel/agent/execution.ts";
import { quietReason } from "../../loops/chat/quiet.ts";
import { runRole } from "../../kernel/agent/run/runner.ts";
import { createRun, getRun, registerHandler, ResumeRunAt, runUser, stopRun, type RunContext } from "../../kernel/agent/run/runs.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { runReadScope } from "../../kernel/identity/run-subjects.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { readableSourceIds, readableSourceQuery } from "../../kernel/identity/visibility.ts";
import { readAgentSpec } from "../../kernel/agent/prompt/specs.ts";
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
 * Sources done are remembered with their hash, so a changed source is read again.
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
export type DigestJob = Omit<JobRow, "body" | "space_id" | "run_id" | "created_at" | "updated_at"> & { spaceId: string; runId: string | null; createdAt: string; updatedAt: string; body: DigestInput & { failures?: number; userId?: string; batchEpoch?: string } };

const toJob = (r: JobRow): DigestJob => ({ id: r.id, spaceId: r.space_id, mode: r.mode, status: r.status, total: r.total, done: r.done, runId: r.run_id, createdAt: r.created_at, updatedAt: r.updated_at, body: json(r.body, {} as DigestInput) });

const TRIAGE_BATCH = 150;
const DIGEST_CHARS = 150_000;
const DIGEST_MAX = 40;
const MAX_FAILURES = 3;
const MAX_BATCH_INPUT = 300;
/** Fixed, parameterized windows use ordinary IN in both stores; no extra JSON table functions. */
const ID_WINDOW = 64;
function idWindows(ids: readonly string[]) {
  const result: (string | null)[][] = [];
  for (let i = 0; i < ids.length; i += ID_WINDOW) {
    const chunk: (string | null)[] = ids.slice(i, i + ID_WINDOW);
    while (chunk.length < ID_WINDOW) chunk.push(null);
    result.push(chunk);
  }
  return result;
}
type SourceVersion = [id: string, hash: string, updatedAt: string];
type SourceStamp = { hash: string; updated_at: string };
const matchesVersion = (a: SourceStamp | undefined, b: SourceStamp | undefined) => !!a && !!b && a.hash === b.hash && a.updated_at === b.updated_at;

const epochOf = (job: DigestJob) => job.body.batchEpoch ?? null;
function pins(input: Record<string, unknown>): Map<string, SourceStamp> {
  if (!Array.isArray(input.sourceVersions) || !Array.isArray(input.sourceIds) || input.sourceVersions.length !== input.sourceIds.length
    || input.sourceVersions.length > MAX_BATCH_INPUT) return new Map();
  const out = new Map<string, SourceStamp>();
  for (const [i, parts] of input.sourceVersions.entries()) {
    if (!Array.isArray(parts) || parts.length !== 3 || typeof parts[0] !== "string" || !parts[0] || parts[0] !== input.sourceIds[i]
      || typeof parts[1] !== "string" || !parts[1] || typeof parts[2] !== "string" || !parts[2] || out.has(parts[0])) return new Map();
    out.set(parts[0], { hash: parts[1], updated_at: parts[2] });
  }
  return out;
}

// Legacy jobs always ran on the installation account. New jobs take the user from the authenticated
// caller, never the submitted body. Pausing, restarting or changing pace cannot replace this user.
const digestUser = (app: App, job: DigestJob) => job.body.userId ?? hostAccount(app).userId;

function mayDigest(app: App, userId: string, space: string, mode: DigestInput["mode"]) {
  return can(app, userId, "agents.manage") && can(app, userId, "space.read", space) &&
    can(app, userId, "sources.view", space) && can(app, userId, "memory.write", space) &&
    (mode !== "triage" || can(app, userId, "sources.edit", space));
}

function ownsJob(app: App, job: DigestJob, userId: string, spaces?: string[] | null) {
  return (!spaces || spaces.includes(job.spaceId)) && digestUser(app, job) === userId && mayDigest(app, userId, job.spaceId, job.mode);
}

export function digestFor(app: App, userId: string, id: string, spaces?: string[] | null) {
  const job = getDigestJob(app, id);
  if (!ownsJob(app, job, userId, spaces)) throw new HttpError(404, `没有整理任务 ${id}`);
  return job;
}

export function digestsFor(app: App, userId: string, opts: { all?: boolean; spaces?: string[] | null } = {}) {
  // Apply the history limit to this person's jobs. Another person's recent activity cannot hide them.
  const mine: DigestJob[] = [];
  for (let offset = 0; mine.length < 100; offset += 100) {
    const page = listDigestJobs(app, { all: opts.all, offset });
    mine.push(...page.filter(job => ownsJob(app, job, userId, opts.spaces)));
    if (page.length < 100) break;
  }
  return mine.slice(0, 100);
}

/**
 * A level 整理 (an ingest run) set after reading the source in full. Grading reads titles and the first
 * lines only, so it leaves these alone, unless the owner wrote what the job is for: 整理 did not know that.
 */
const BY_INGEST = "(s.attention_by = 'agent' and exists (select 1 from runs ar where ar.id = s.attention_run and ar.kind = 'ingest'))";

/** Which sources a job covers: its filter in its space; a digest skips reference and ignore. */
function pendingSql(app: App, job: DigestJob, keepDone = false) {
  const f: SourceFilter = { ...job.body.filter, space: job.spaceId };
  const w = filterSql(f, null, app);
  const userId = digestUser(app, job);
  if (!isOwner(app, userId)) {
    const visible = readableSourceQuery(app, userId, job.spaceId);
    w.sql += ` and s.id in (${visible.sql})`;
    w.params.push(...visible.params);
  }
  // Not the sources of a closed subclass (chats, data definitions, cases: kernel/modules/context-classes.ts): counted and taken only while it is on.
  const off = classExclusion(closedClassRules("sources"), { kind: "s.kind", uri: "s.uri" });
  if (off) { w.sql += ` and ${off.sql}`; w.params.push(...off.params); }
  const skip = job.mode === "digest" ? `(${levelSql()} is null or ${levelSql()} in ('focus'))`
    : `((s.attention_by is null or s.attention_by != 'owner')${(job.body.goal ?? "").trim() ? "" : ` and not ${BY_INGEST}`})`;
  return {
    from: `from sources s left join digest_done d on d.job_id = ? and d.source_id = s.id where ${w.sql} and (${skip}${keepDone ? " or d.hash = s.hash" : ""})`,
    params: [job.id, ...w.params],
    skip,
  };
}

/** Progress: sources this job already did count even when the batch then lowered their level. */
export function countDigest(app: App, job: DigestJob) {
  const q = pendingSql(app, job, true);
  const r = one<{ total: number; completed: number }>(app.db,
    `select count(*) total, count(case when d.hash = s.hash then 1 end) completed ${q.from}`, ...q.params)!;
  return { total: r.total, left: r.total - r.completed };
}

export function createDigestJob(app: App, userId: string, input: unknown) {
  const body = { ...digestInput.parse(input), userId };
  if (!mayDigest(app, userId, body.space, body.mode)) throw new HttpError(403, "无权整理这个空间的存量材料");
  if (body.after) digestFor(app, userId, body.after);
  getSpace(app, body.space);
  if (body.agent) readAgentSpec(app, body.agent);
  const id = newId("dj");
  const at = now();
  run(app.db, "insert into digest_jobs(id, space_id, mode, body, created_at, updated_at) values(?,?,?,?,?,?)", id, body.space, body.mode, JSON.stringify(body), at, at);
  const job = getDigestJob(app, id);
  const c = countDigest(app, job);
  run(app.db, "update digest_jobs set total = ?, done = ? where id = ?", c.total, c.total - c.left, id);
  queueNextBatch(app, id);
  return getDigestJob(app, id);
}

export function getDigestJob(app: App, id: string) {
  const r = one<JobRow>(app.db, "select * from digest_jobs where id = ?", id);
  if (!r) throw new HttpError(404, `没有整理任务 ${id}`);
  return toJob(r);
}

/** Batches queued or running now, for the web list. */
export function inflightCount(app: App, jobId: string) {
  const job = getDigestJob(app, jobId);
  return currentBatches(app, job).length;
}

export function listDigestJobs(app: App, opts: { space?: string; all?: boolean; offset?: number } = {}) {
  return all<JobRow>(app.db, `select * from digest_jobs where 1=1 ${opts.space ? "and space_id = ?" : ""} ${opts.all ? "" : "and status in ('active','paused')"} order by created_at desc, id desc limit 100 offset ?`, ...(opts.space ? [opts.space] : []), opts.offset ?? 0).map(toJob);
}

export function setDigestStatus(app: App, userId: string, id: string, status: "active" | "paused" | "stopped") {
  const stale = withinTx(app.db, () => {
    const job = digestFor(app, userId, id);
    const changed = job.status !== status;
    const body = { ...job.body, ...(changed ? { batchEpoch: newId("db") } : {}),
      ...(status === "active" ? { failures: 0 } : {}) };
    run(app.db, "update digest_jobs set status = ?, body = ?, run_id = case when ? = 1 then null else run_id end, updated_at = ? where id = ?",
      status, JSON.stringify(body), Number(changed), now(), id);
    return changed ? inflight(app, id).map(r => r.id) : [];
  });
  for (const id of stale) void stopRun(app, id);
  if (status === "active") queueNextBatch(app, id);
  return getDigestJob(app, id);
}

/** Batches of a job that are queued or running, with the sources each one took. */
function inflight(app: App, jobId: string) {
  return all<{ id: string; input: string }>(app.db, "select id, input from runs where kind in ('triage', 'digest') and status in ('queued', 'running') and json_extract(input, '$.jobId') = ?", jobId)
    .map((r) => ({ id: r.id, input: json<Record<string, unknown>>(r.input, {}) }));
}

function currentBatches(app: App, job: DigestJob) {
  if (job.status !== "active") return [];
  return inflight(app, job.id).flatMap(({ id, input }) => {
    const versions = pins(input);
    return input.digestEpoch === epochOf(job) && versions.size ? [{ id, sourceIds: [...versions.keys()] }] : [];
  });
}

/**
 * The next sources of a job, leaving out those other batches took: focus first, then the most recently updated.
 * A normal level is null, so the focus test is a case rather than a bare comparison (null sorts differently per database).
 */
function pendingRows<T>(app: App, job: DigestJob, limit: number, scopedIds?: readonly string[]) {
  if (scopedIds && !scopedIds.length) return [];
  const q = pendingSql(app, job);
  const cols = scopedIds
    ? "s.id,s.hash,s.kind,s.title,s.uri,s.meta,s.attention,s.attention_by,s.attention_run,s.node_level,s.node_level_by,s.updated_at,s.text"
    : "s.id,s.hash,s.updated_at,length(s.text) size";
  const windows = scopedIds ? idWindows(scopedIds) : [[]];
  const scope = scopedIds ? "s.id in (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)" : "1=1";
  return windows.flatMap(ids => all<T>(app.db,
    `select ${cols} ${q.from} and (d.source_id is null or d.hash!=s.hash)
       and ${scope}
       order by case when ${levelSql()} = 'focus' then 0 else 1 end, s.updated_at desc, s.id limit ?`,
    ...q.params, ...ids, limit));
}

function nextBatch(app: App, job: DigestJob, taken: Set<string>) {
  const rows = pendingRows<{ id: string; size: number } & SourceStamp>(app, job, 400 + taken.size)
    .filter(row => !taken.has(row.id));
  if (job.mode === "triage") return rows.slice(0, job.body.batch ?? TRIAGE_BATCH).map((r): SourceVersion => [r.id, r.hash, r.updated_at]);
  const max = job.body.batch ?? DIGEST_MAX;
  const budget = job.body.chars ?? DIGEST_CHARS;
  const out: SourceVersion[] = [];
  let chars = 0;
  for (const r of rows) {
    if (out.length && (chars + r.size > budget || out.length >= max)) break;
    out.push([r.id, r.hash, r.updated_at]);
    chars += r.size;
  }
  return out;
}

/**
 * Queue batches until the job has `parallel` in flight, or nothing is left. Returns the new runs.
 * `finishing` is the batch calling this as it ends (still marked running).
 */
export function queueNextBatch(app: App, id: string, finishing?: string) {
  // A tick, a manual resume and another batch's settlement can queue the same job concurrently.
  const { queued, completed } = withinTx(app.db, () => queueBatches(app, id, finishing));
  if (completed) {
    const { job, userId, total, done } = completed;
    const title = job.body.title ?? describeJob(job);
    if (done && getDigestJob(app, id).status === "done" && mayDigest(app, userId, job.spaceId, job.mode))
      notify(app, { userId, title: `整理任务完成：${title}`, body: `已核实 ${done} / ${total} 份当前范围内的材料`, link: "#/sources", urgency: "later" });
    for (const j of listDigestJobs(app)) if (j.body.after === id) queueNextBatch(app, j.id);
  }
  return queued;
}

function queueBatches(app: App, id: string, finishing?: string): {
  queued: ReturnType<typeof createRun>[]; completed?: { job: DigestJob; userId: string; total: number; done: number };
} {
  const job = getDigestJob(app, id);
  if (job.status !== "active") return { queued: [] };
  const userId = digestUser(app, job);
  if (!mayDigest(app, userId, job.spaceId, job.mode)) {
    pauseForAccess(app, job);
    return { queued: [] };
  }
  if (job.body.after) {
    const before = one<{ status: string }>(app.db, "select status from digest_jobs where id = ?", job.body.after);
    if (before && ["active", "paused"].includes(before.status)) return { queued: [] };
  }
  const running = currentBatches(app, job).filter((r) => r.id !== finishing);
  const taken = new Set(running.flatMap((r) => r.sourceIds));
  const c = countDigest(app, job);
  const queued: ReturnType<typeof createRun>[] = [];
  let position = c.total - c.left;
  while (running.length + queued.length < (job.body.parallel ?? 1)) {
    const versions = nextBatch(app, job, taken);
    if (!versions.length) break;
    const ids = versions.map(([sourceId]) => sourceId);
    for (const sourceId of ids) taken.add(sourceId);
    queued.push(createRun(app, {
      kind: job.mode,
      userId,
      spaceId: job.spaceId,
      title: `${job.mode === "triage" ? "分级" : "整理存量"}：${truncate(job.body.title ?? describeJob(job), 50)}（${position + 1}–${position + ids.length} / ${c.total}）`,
      input: { jobId: id, digestEpoch: epochOf(job), sourceIds: ids, sourceVersions: versions },
    }));
    position += ids.length;
  }
  const done = c.total - c.left;
  if (!running.length && !queued.length && !c.left) {
    run(app.db, "update digest_jobs set status = 'done', run_id = null, total = ?, done = ?, updated_at = ? where id = ?", c.total, done, now(), id);
    // Nothing in scope (e.g. all documents were revoked) is not a completed delivery.
    return { queued, completed: { job, userId, total: c.total, done } };
  }
  const latest = queued.at(-1)?.id ?? running.at(-1)?.id ?? null;
  run(app.db, "update digest_jobs set run_id = ?, total = ?, done = ?, updated_at = ? where id = ?", latest, c.total, done, now(), id);
  return { queued };
}

/** Change a running job's pace: batches at a time, sources and characters per batch. */
export function updateDigestJob(app: App, userId: string, id: string, patch: unknown) {
  const p = Object.fromEntries(Object.entries(digestInput.pick({ parallel: true, batch: true, chars: true, after: true }).partial().parse(patch)).filter(([, v]) => v !== undefined));
  withinTx(app.db, () => {
    const job = digestFor(app, userId, id);
    if (typeof p.after === "string" && p.after) {
      if (p.after === id) throw new HttpError(400, "整理任务不能等待自己");
      digestFor(app, userId, p.after);
    }
    run(app.db, "update digest_jobs set body = ?, updated_at = ? where id = ?", JSON.stringify({ ...job.body, ...p }), now(), id);
  });
  queueNextBatch(app, id);
  return getDigestJob(app, id);
}

/** Every active job gets its next batch (the schedule; restarts and failed batches resume here). */
export function tickDigestJobs(app: App) {
  // A user's history page has a limit. Paused or newer jobs must not crowd older users out of scheduling.
  const active = all<{ id: string }>(app.db, "select id from digest_jobs where status='active' order by created_at, id");
  for (const j of active) queueNextBatch(app, j.id);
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
function folderLines(app: App, spaceId: string, ids: string[]) {
  const cat = catalog(app, spaceId);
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
export function broughtBy(app: App, meta: Record<string, unknown>) {
  const url = typeof meta.parentUrl === "string" ? meta.parentUrl : "";
  if (!url) return "";
  const from = one<{ title: string }>(app.db, "select title from sources where uri = ? and deleted_at is null limit 1", url);
  return from?.title ? `跟着《${truncate(from.title, 40)}》里的链接带进来的` : "跟着别的文档里的链接带进来的";
}

/**
 * What the owner decided by hand in this space, as examples for a grading batch: the latest sources
 * of each level, the folders the owner set, and the folder levels of an Agent the owner turned down.
 * What a space is for is rarely written down in full; the owner's own choices say it.
 */
export function ownerChoices(app: App, spaceId: string) {
  const PER_LEVEL = 8;
  const lines: string[] = [];
  for (const level of LEVELS) {
    const rows = all<{ title: string; kind: string }>(app.db,
      `select title, kind from sources where space_id = ? and deleted_at is null and attention_by = 'owner' and ${level === "normal" ? "attention is null" : "attention = ?"} order by attention_at desc limit ?`,
      ...(level === "normal" ? [spaceId] : [spaceId, level]), PER_LEVEL);
    if (rows.length) lines.push(`- ${LEVEL_LABELS[level]}：${rows.map((r) => `《${truncate(r.title, 36)}》`).join("、")}`);
  }
  const cat = catalog(app, spaceId);
  for (const l of nodeLevels(app, spaceId, { all: true }).filter((l) => (l.by === "owner" || l.status === "rejected") && cat.nodes.has(l.key)).sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 12))
    lines.push(l.status === "rejected" ? `- 目录「${nodePath(cat, l.key)}」：有 Agent 定成${LEVEL_LABELS[l.level]}，本人否定了` : `- 目录「${nodePath(cat, l.key)}」：${LEVEL_LABELS[l.level]}`);
  return lines.join("\n");
}

/**
 * For grading a chat: what 整理 wrote about it (purpose, kind, lately) and the level 整理 gave it or
 * another month of it after reading the lines, with the reason. The triager weighs these; nothing is decided here.
 */
function chatNotes(app: App, s: { id: string; kind: string; uri: string; meta: string }, reader: Reader) {
  const { facts, ingestLevel } = chatFacts(app, { ...s, meta: json<Record<string, unknown>>(s.meta, {}) }, reader);
  const lines: string[] = [];
  if (facts.length) lines.push(`  群画像：${facts.map((f) => `${factLine(f)}`).join("；")}`);
  if (ingestLevel) lines.push(`  整理读过${ingestLevel.sourceId === s.id ? "后" : `同一个群的 ${ingestLevel.sourceId} 后`}定的档：${LEVEL_LABELS[ingestLevel.level]}${ingestLevel.reason ? `（${truncate(ingestLevel.reason, 80)}）` : ""}`);
  return lines.length ? `\n${lines.join("\n")}` : "";
}

type BatchSource = SourceStamp & { id: string; attention_by: string | null; attention_run: string | null };
type BatchMaterial = BatchSource & { kind: string; title: string; uri: string; meta: string; attention: string | null;
  node_level: string | null; node_level_by: string | null; text: string };

function sourceLines(app: App, materials: BatchMaterial[], head: number, reader: Reader | null, spaceId?: string) {
  const cat = spaceId ? catalog(app, spaceId) : null;
  return materials.map((s) => {
    const id = s.id;
    const meta = json<Record<string, unknown>>(s.meta, {});
    const own = cat?.nodeOf.get(id);
    const folder = own ? cat!.nodes.get(own)?.parent : undefined;
    const where = folder ? `目录 ${folder}` : [meta.wikiSpaceName, meta.wikiPath].filter(Boolean).join(" / ");
    const lines = s.text.split("\n").length;
    const lv = effectiveLevel(s);
    const level = lv.level !== "normal" ? `，现在：${LEVEL_LABELS[lv.level]}${lv.by === "owner" ? "（本人定的）" : ""}${lv.inherited ? "（随目录）" : ""}` : "";
    const notes = sourceNotes(app, id);
    const came = reader ? broughtBy(app, meta) : "";
    const top = head ? `\n  开头：${truncate(s.text.slice(0, head).replace(/\s+/g, " "), head)}` : "";
    const chat = reader && head && s.kind === "chat" ? chatNotes(app, s, reader) : "";
    return `- ${s.id} 〔${s.kind}〕${s.title}${where ? `（${where}）` : ""} · ${lines} 行 · 更新于 ${s.updated_at.slice(0, 10)}${came ? ` · ${came}` : ""}${level}${notes.length ? `\n  已有标注：${notes.map(noteText).join(" ")}` : ""}${chat}${top}`;
  }).filter(Boolean).join("\n");
}

/**
 * The sources' text for the task, numbered by line, within the budget; what does not fit says how
 * many lines are left to read with read_source.
 */
function sourceBodies(materials: BatchMaterial[], budget: number) {
  let left = budget;
  return materials.map((s) => {
    const lines = s.text.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length && left > 0; i++) {
      out.push(`${i + 1}│${lines[i]}`);
      left -= lines[i].length + 1;
    }
    const rest = lines.length - out.length;
    const more = rest ? `\n…（还有 ${rest} 行没附上，需要时 read_source(${s.id}) 从第 ${out.length + 1} 行读）` : "";
    return `### ${s.id} ${s.title}\n\n${out.join("\n")}${more}`;
  }).filter(Boolean).join("\n\n");
}

function pauseForAccess(app: App, job: DigestJob) {
  run(app.db, "update digest_jobs set status='paused', body=?, run_id=null, updated_at=? where id=? and status='active'",
    JSON.stringify({ ...job.body, batchEpoch: newId("db") }), now(), job.id);
}

function requireBatchUser(ctx: RunContext, job: DigestJob, live = true) {
  const { app, run } = ctx;
  const userId = digestUser(app, job);
  if (run.kind !== job.mode || run.spaceId !== job.spaceId || runUser(app, run.id) !== userId)
    throw new HttpError(403, "整理批次和任务归属不一致");
  if (live && (!mayDigest(app, userId, job.spaceId, job.mode) || !runReadScope(app, run.id, [job.spaceId]).length)) {
    pauseForAccess(app, job);
    return null;
  }
  return userId;
}

/** An id saved in a queued batch is not permission to send its body to a model. */
function batchSources(app: App, userId: string, spaceId: string, ids: string[]) {
  const allowed = isOwner(app, userId) ? null : readableSourceIds(app, userId, ids, spaceId);
  const rows = idWindows(allowed ? [...allowed] : ids).flatMap(window => all<BatchSource>(app.db,
    `select id,hash,updated_at,attention_by,attention_run from sources where space_id=? and deleted_at is null
       and id in (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spaceId, ...window));
  return new Map(rows.map(row => [row.id, row]));
}

// These are committed domain effects from this run, not an Agent answer or a batch status.
function receiptIds(app: App, mode: DigestJob["mode"], spaceId: string, runId: string, sources: Iterable<BatchSource>) {
  const candidates = [...sources];
  if (mode === "triage")
    return new Set(candidates.filter(r => r.attention_run === runId && r.attention_by === "agent").map(r => r.id));
  if (!candidates.length) return new Set<string>();

  const ids = new Set(idWindows(candidates.map(row => row.id)).flatMap(window => all<{ source_id: string }>(app.db,
    `select source_id from source_notes where run_id=? and status in ('pending','confirmed')
       and source_id in (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, runId, ...window)).map(r => r.source_id));
  for (const { source_refs } of all<{ source_refs: string }>(app.db,
    "select source_refs from memories where space_id=? and run_id=? and status='active'", spaceId, runId)) {
    const refs = json<unknown>(source_refs, []);
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      const id = typeof ref === "string" ? /^src:([A-Za-z0-9_-]+)(?:#L[1-9][0-9]*(?:-L?[1-9][0-9]*)?)?$/.exec(ref)?.[1] : undefined;
      if (id) ids.add(id);
    }
  }
  // A page's write attempt is logged before its file commits. Wiki-only outputs aren't a proof
  // here until the Wiki path can supply an exact source/version receipt after a durable change.
  return ids;
}

function currentPinnedSources(app: App, job: DigestJob, requested: Map<string, SourceStamp>) {
  const eligible = pendingRows<BatchMaterial>(app, job, ID_WINDOW, [...requested.keys()]);
  const rows = new Map(eligible.filter(row => matchesVersion(requested.get(row.id), row)).map(row => [row.id, row]));
  // Both the header and body are built from this one checked snapshot, not a later unscoped read.
  return [...requested.keys()].flatMap(id => { const row = rows.get(id); return row ? [row] : []; });
}

type BatchCounts = { selected: number; admitted: number; dispatched: number; verified: number; unverified: number; filtered: number };
const countsFor = (selected: number, admitted: number, dispatched = 0, verified = 0): BatchCounts => ({
  selected, admitted, dispatched, verified, unverified: admitted - verified, filtered: selected - admitted,
});

function settleBatch(ctx: RunContext, jobId: string, userId: string, selected: number, admitted: Map<string, SourceStamp>, dispatched: number, deferred: boolean) {
  const { app, run: batch } = ctx;
  return withinTx(app.db, () => {
    const latest = getDigestJob(app, jobId);
    const counts = countsFor(selected, admitted.size, dispatched);
    if (ctx.signal.aborted || latest.status !== "active" || batch.input.digestEpoch !== epochOf(latest))
      return { counts, cancelled: true, reconcile: false };
    // Re-read the latest role, scope and job state: a returning model result has no authority.
    if (!requireBatchUser(ctx, latest)) return { counts, cancelled: true, accessLost: true, reconcile: false };
    if (!admitted.size) return { counts, cancelled: false, reconcile: true };
    const stillReadable = batchSources(app, userId, latest.spaceId, [...admitted.keys()]);
    const receipts = receiptIds(app, latest.mode, latest.spaceId, batch.id, stillReadable.values());
    const at = now();
    let verified = 0;
    for (const [id, stamp] of stillReadable) {
      if (!matchesVersion(admitted.get(id), stamp) || !receipts.has(id)) continue;
      const result = run(app.db,
        `insert into digest_done(job_id, source_id, hash, at)
         select ?,id,hash,? from sources where id=? and space_id=? and hash=? and updated_at=? and deleted_at is null
         on conflict(job_id, source_id) do update set hash = excluded.hash, at = excluded.at where digest_done.hash != excluded.hash`,
        jobId, at, id, latest.spaceId, stamp.hash, stamp.updated_at);
      verified += Number(result.changes);
    }
    const remaining = [...stillReadable].some(([id, stamp]) => matchesVersion(admitted.get(id), stamp) && !receipts.has(id));
    // No verified progress on an unchanged eligible input is not success. Let a future scheduled
    // tick retry, at most three such batches. A normal reply or stay_quiet cannot finish the job.
    const stalled = !verified && remaining && !deferred;
    const failures = deferred ? (latest.body.failures ?? 0) : stalled ? (latest.body.failures ?? 0) + 1 : 0;
    const paused = failures >= MAX_FAILURES;
    const body = { ...latest.body, failures, ...(paused ? { batchEpoch: newId("db") } : {}) };
    const c = countDigest(app, latest);
    run(app.db, `update digest_jobs set body=?,status=?,run_id=case when run_id=? or ?=1 then null else run_id end,
      total=?,done=?,updated_at=? where id=?`, JSON.stringify(body), paused ? "paused" : "active", batch.id, Number(paused),
      c.total, c.total - c.left, at, jobId);
    return { counts: countsFor(selected, admitted.size, dispatched, verified), cancelled: false, reconcile: !stalled && !deferred,
      ...(paused ? { pause: { failures, title: latest.body.title ?? describeJob(latest) } } : {}) };
  });
}

async function runBatch(ctx: RunContext, mode: "triage" | "digest") {
  const { jobId } = ctx.run.input as { jobId: string };
  const requested = pins(ctx.run.input);
  const { job, userId, materials, work } = withinTx(ctx.app.db, () => {
    const job = getDigestJob(ctx.app, jobId);
    const live = !ctx.signal.aborted && job.status === "active" && ctx.run.input.digestEpoch === epochOf(job) && !!requested.size;
    const userId = requireBatchUser(ctx, job, live);
    const materials = userId && live ? currentPinnedSources(ctx.app, job, requested) : [];
    // A recovered run can already have committed some domain effects before its last process stopped.
    // Those exact source versions can settle without sending them again.
    const previous = userId && live ? receiptIds(ctx.app, mode, job.spaceId, ctx.run.id, materials) : new Set<string>();
    return { job, userId, materials, work: materials.filter(row => !previous.has(row.id)) };
  });
  if (!userId) throw new HttpError(403, "整理权限已变化，任务已暂停");
  if (ctx.signal.aborted || job.status !== "active" || ctx.run.input.digestEpoch !== epochOf(job) || !requested.size) {
    if (!ctx.signal.aborted && job.status === "active") queueNextBatch(ctx.app, jobId, ctx.run.id);
    return { quiet: true, summary: "这批已暂停或材料版本需要重新排队，未发送",
      digestBatch: countsFor(Array.isArray(ctx.run.input.sourceIds) ? ctx.run.input.sourceIds.length : 0, 0) };
  }
  const hashes = new Map(materials.map(row => [row.id, row]));
  const sourceIds = work.map(row => row.id);
  const reader = isOwner(ctx.app, userId) ? { userId, scope: [job.spaceId] } : null;
  const b = job.body;
  const goal = b.goal ? `\n\n## 本人要的\n\n${b.goal}` : "";
  const forAgent = b.agent ? `\n\n## 经验写给谁\n\n这批材料的经验（遇到 X 先看 Y、某类问题的判断方法）写成 \`${b.agent}\` 的专属记忆：\`remember(kind="experience", agent="${b.agent}", …)\`；案例写成页面（\`cases/<主题>\`），记忆里链接到它。` : "";
  // Hand-picked examples, full folders, other documents and chat history may include private sources.
  const choices = sourceIds.length && mode === "triage" && reader ? ownerChoices(ctx.app, job.spaceId) : "";
  const folders = sourceIds.length && mode === "triage" && reader ? folderLines(ctx.app, job.spaceId, sourceIds) : "";
  const task = !sourceIds.length ? "" : mode === "triage"
    ? `给下面 ${sourceIds.length} 份材料分级（空间 ${job.spaceId}）。${goal}${choices ? `\n\n## 本人在这个空间定过的档\n\n${choices}` : ""}${folders ? `\n\n## 所在目录\n\n${folders}` : ""}\n\n这批只记实际按材料 ID 写入的分级，包括明确的 normal。不要靠总数或目录继承声称逐项完成。\n\n## 材料\n\n${sourceLines(ctx.app, work, 300, reader, reader ? job.spaceId : undefined)}`
    : `整理下面 ${sourceIds.length} 份已经入库的材料（空间 ${job.spaceId}）。${goal}${forAgent}\n\n说明：只记录真实落地的标注及带原材料引用的记忆。不确定或没产出的材料保留为待处理，不要为了凑数制造标注或记忆。\n\n## 材料（重点关注的在前）\n\n${sourceLines(ctx.app, work, 0, reader)}\n\n## 正文（带行号，标注时用这些行号）\n\n${sourceBodies(work, b.chars ?? DIGEST_CHARS)}`;
  let settlement: ReturnType<typeof settleBatch>;
  let deferred = false;
  try {
    if (task) {
      const r = await runRole(ctx.app, {
        role: mode === "triage" ? "triager" : "distiller",
        userId, readScope: [job.spaceId], stageKey: "digest/batch", execution: b.execution as Execution | undefined,
        spaceId: job.spaceId, spaces: [job.spaceId], task, runId: ctx.run.id, signal: ctx.signal,
        onEvent: (e) => ctx.event(e.type, e),
      });
      run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
    }
  } catch (error) {
    // A runner may put this same attempt back in its wait queue, e.g. awaiting the member's login.
    // That is not evidence of a stalled model batch and doesn't immediately queue a second attempt.
    deferred = error instanceof ResumeRunAt;
    throw error;
  } finally {
    settlement = settleBatch(ctx, jobId, userId, requested.size, hashes, work.length, deferred);
    ctx.output({ digestBatch: settlement.counts });
    if ("accessLost" in settlement) throw new HttpError(403, "整理权限已变化，任务已暂停");
    if (settlement.pause) notify(ctx.app, { userId, title: `整理任务暂停：连续 ${settlement.pause.failures} 批没有逐项回执`,
      body: `${settlement.pause.title}。未核实材料没有计入完成，处理后可在材料页继续。`, link: `#/runs/${ctx.run.id}` });
    if (settlement.reconcile) queueNextBatch(ctx.app, jobId, ctx.run.id);
  }
  const { counts, cancelled } = settlement;
  const summary = cancelled ? "任务已暂停或换批，本次不记完成" : !counts.admitted ? "本批没有仍可处理的同版本材料"
    : `本批确认 ${counts.verified} / ${counts.admitted} 份，${counts.unverified} 份未核实${counts.filtered ? `；另外跳过 ${counts.filtered} 份` : ""}`;
  return { summary, quiet: cancelled || !counts.admitted || (!counts.unverified && !!quietReason(ctx.app, ctx.run.id)), digestBatch: counts };
}

registerHandler("triage", (ctx) => runBatch(ctx, "triage"));
registerHandler("digest", (ctx) => runBatch(ctx, "digest"));

/** A short status of the jobs, for tools and the CLI. */
export function digestStatusText(app: App, jobs: DigestJob[]) {
  if (!jobs.length) return "没有进行中的整理任务。";
  return jobs.map((j) => {
    const c = countDigest(app, j);
    const batches = currentBatches(app, j).map((b) => `${b.id}（${getRun(app, b.id).status}）`);
    const pace = `${j.body.after ? `等 ${j.body.after} 做完后开始，` : ""}同时 ${j.body.parallel ?? 1} 批${j.body.batch ? `、每批最多 ${j.body.batch} 份` : ""}${j.body.chars ? `、每批 ${j.body.chars} 字` : ""}`;
    return `- ${j.id} ${j.mode === "triage" ? "分级" : "整理"} · ${j.body.title ?? describeJob(j)} · ${j.status} · ${c.total - c.left}/${c.total} · ${pace}${batches.length ? ` · 进行中 ${batches.join("、")}` : ""}${j.body.agent ? ` · 经验写给 ${j.body.agent}` : ""}`;
  }).join("\n");
}
