import { seqFilter, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, stmt, withinTx, dbTurn } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { HttpError, json, now } from "../../../../core/util.ts";
import { cliUser } from "../identity/lark-auth.ts";
import { knowledgeOrigin } from "../bot/lark-host.ts";
import { CRAWL_HALT, continueCrawl, crawlBusy, crawlLoop, crawlPage, forgetCrawl, getCrawl, startSpaceCrawl, type WikiCrawl } from "../docs/lark-wiki.ts";
import { type Priority, type Row, type KnowledgeBase, toKb, WEIGHT, RANK, REWALK_MS, ROW, getKb } from "./bases.ts";
import { larkConfig } from "../module/config.ts";

/** The crawl the nightly reading continues: the open one, a new one when there is none, or again a week after the last finished. */
export async function ensureCrawl(app: App, kb: KnowledgeBase) {
  if (!kb.targetSpace) throw new HttpError(409, "这个知识库还没有归入空间");
  let c: WikiCrawl | null = null;
  if (kb.crawlId) {
    try {
      c = await getCrawl(app, kb.crawlId);
    } catch {}
  }
  if (c && c.spaceId === kb.targetSpace && (c.status === "running" || c.status === "paused")) return c;
  if (c && c.spaceId === kb.targetSpace && c.status === "done" && Date.now() - Date.parse(c.updatedAt) < REWALK_MS) return c;
  // A finished or stopped crawl of this knowledge base gives way to the new one (its queue is not kept).
  if (c && (c.status === "done" || c.status === "stopped")) await forgetCrawl(app, c.id);
  const s = await startSpaceCrawl(app, { spaceId: kb.targetSpace, wikiSpaceId: kb.id, title: kb.name, origin: await knowledgeOrigin(app), batch: Math.max(1, kb.dailyShare ?? 1), by: "lark-knowledge" });
  await run(app.db, "update wiki_spaces set crawl_id = ?, updated_at = ? where id = ?", s.id, now(), kb.id);
  return getCrawl(app, s.id);
}

// ---- reading -----------------------------------------------------------------------------------

/**
 * The day's budget split across knowledge bases: a fixed `dailyShare` first (in priority order),
 * the rest by priority weight (high 3, normal 2, low 1), the remainder one by one from the top.
 */
export function splitBudget(kbs: Pick<KnowledgeBase, "id" | "priority" | "dailyShare">[], budget: number): Map<string, number> {
  const out = new Map<string, number>();
  const ordered = [...kbs].sort((a, b) => RANK[a.priority] - RANK[b.priority]);
  let left = Math.max(0, Math.floor(budget));
  for (const k of ordered)
    if (k.dailyShare !== null && k.dailyShare !== undefined) {
      const n = Math.min(k.dailyShare, left);
      out.set(k.id, n);
      left -= n;
    }
  const rest = ordered.filter((k) => k.dailyShare === null || k.dailyShare === undefined);
  const total = rest.reduce((n, k) => n + WEIGHT[k.priority], 0);
  let given = 0;
  for (const k of rest) {
    const n = total ? Math.floor((left * WEIGHT[k.priority]) / total) : 0;
    out.set(k.id, n);
    given += n;
  }
  for (let i = 0; given < left && rest.length; i = (i + 1) % rest.length, given++) out.set(rest[i].id, out.get(rest[i].id)! + 1);
  return out;
}

/**
 * A few docs at a time, all day (`readMode: steady`): each goes to the knowledge base that has had
 * the least of the last day's reading for its priority weight, so a small budget is not all spent on
 * the first one. A fixed `dailyShare` is that knowledge base's most for a day.
 */
export function pickForPace(kbs: Pick<KnowledgeBase, "id" | "priority" | "dailyShare">[], recent: Map<string, number>, docs: number): Map<string, number> {
  const out = new Map<string, number>();
  const had = (id: string) => (recent.get(id) ?? 0) + (out.get(id) ?? 0);
  const ordered = [...kbs].sort((a, b) => RANK[a.priority] - RANK[b.priority]);
  for (let i = 0; i < Math.max(0, Math.floor(docs)); i++) {
    let best: (typeof ordered)[number] | null = null;
    for (const k of ordered) {
      if (k.dailyShare !== null && k.dailyShare !== undefined && had(k.id) >= k.dailyShare) continue;
      if (!best || had(k.id) / WEIGHT[k.priority] < had(best.id) / WEIGHT[best.priority]) best = k;
    }
    if (!best) break;
    out.set(best.id, (out.get(best.id) ?? 0) + 1);
  }
  return out;
}

export const readable = async (app: App) =>
  seqFilter((await all<Row>(app.db, `${ROW} where discovered_at is not null and gone_at is null and status = 'mapped' and target_space is not null`)).map(toKb), async (k) => !!await findSpace(app, k.targetSpace!));

/** One knowledge base's share of today's budget (a manual “read now”). */
export async function shareOf(app: App, kb: KnowledgeBase) {
  const active = (await readable(app)).filter((k) => !k.paused || k.id === kb.id);
  return Math.max(1, splitBudget(active, larkConfig(app).knowledge?.dailyDocs ?? 30).get(kb.id) ?? 1);
}

export type KbReadResult = { kb: string; name: string; space: string; share: number; read: number; known: number; skipped: number; failed: number; done?: boolean; skippedBecause?: string; error?: string };

async function readOne(app: App, kb: KnowledgeBase, share: number): Promise<KbReadResult> {
  const out: KbReadResult = { kb: kb.id, name: kb.name, space: kb.targetSpace!, share, read: 0, known: 0, skipped: 0, failed: 0 };
  let c: WikiCrawl;
  try {
    c = await ensureCrawl(app, kb);
  } catch (e) {
    return { ...out, error: (e as Error).message.slice(0, 300) };
  }
  if (c.status === "done") return { ...out, done: true };
  if (crawlBusy(c.id)) return { ...out, skippedBecause: "正在读" };
  const before = { read: c.read, known: c.known ?? 0, skipped: c.skipped, failed: c.failed };
  await continueCrawl(app, c.id, { batch: share, background: false });
  readingOn.set(app, { kb: kb.id, name: kb.name, crawl: c.id, since: Date.now() });
  const after = await crawlLoop(app, c.id).finally(() => readingOn.delete(app));
  Object.assign(out, { read: after.read - before.read, known: (after.known ?? 0) - before.known, skipped: after.skipped - before.skipped, failed: after.failed - before.failed, done: after.status === "done" });
  // Paused on a lost login, a missing permission or a broken network: said, and the reading stops there.
  if (after.status === "paused" && after.halted) out.error = after.halted;
  if (out.read || out.known || out.skipped || out.failed)
    await run(app.db, "insert into lark_kb_reads(at, kb_id, space_id, read, known, skipped, failed) values(?,?,?,?,?,?,?)", now(), kb.id, kb.targetSpace!, out.read, out.known, out.skipped, out.failed);
  return out;
}

/** The knowledge base the reading is on now (one at a time), for the overview. */
const readingOn = new WeakMap<App, { kb: string; name: string; crawl: string; since: number }>();
/** What the reading is on now: the knowledge base, since when, and the page it is reading (a slow page shows here). */
export function readingNow(app: App) {
  const r = readingOn.get(app);
  if (!r) return null;
  const page = crawlPage(r.crawl);
  const sec = (t: number) => Math.round((Date.now() - t) / 1000);
  return { kb: r.kb, name: r.name, seconds: sec(r.since), page: page ? { title: page.title, url: page.url, seconds: sec(page.since) } : null };
}

export type DailyReport = { at: string; budget: number; read: number; results: KbReadResult[]; skipped?: string };

const reading = new WeakMap<App, Promise<unknown>>();
/** One reading at a time (a nightly batch, a manual one, a steady step): the next waits for the one running. */
async function exclusive<T>(app: App, fn: () => Promise<T>): Promise<T> {
  const running = reading.get(app);
  if (running) await running.catch(() => {});
  const p = fn();
  reading.set(app, p);
  try {
    return await p;
  } finally {
    if (reading.get(app) === p) reading.delete(app);
  }
}

/**
 * One batch: `limit` docs (default `dailyDocs`) across the mapped knowledge bases that are not paused
 * (or only `kb`). A knowledge base that runs out of pages leaves its share to the others. What is read
 * waits for the digest (`digestPending`): reading does not wait for understanding to catch up.
 */
export async function readKnowledgeDaily(app: App, opts: { limit?: number; kb?: string; scheduled?: boolean } = {}): Promise<DailyReport> {
  return exclusive(app, () => readDaily(app, opts));
}

async function readDaily(app: App, opts: { limit?: number; kb?: string; scheduled?: boolean }): Promise<DailyReport> {
  const budget = Math.max(0, opts.limit ?? larkConfig(app).knowledge?.dailyDocs ?? 30);
  const report: DailyReport = { at: now(), budget, read: 0, results: [] };
  let kbs = (await readable(app)).filter((k) => (opts.kb ? k.id === opts.kb : !k.paused));
  if (opts.kb && !kbs.length) throw new HttpError(409, "这个知识库还没有归入空间，或归入的空间已删除");
  if (!budget || !kbs.length) return { ...report, skipped: !budget ? "每天读的篇数是 0" : "没有归入空间的知识库" };
  if (opts.scheduled && !(await cliUser())) return finishDaily(app, { ...report, skipped: "lark-cli 没有本人登录" });
  kbs = kbs.sort((a, b) => RANK[a.priority] - RANK[b.priority]);
  const shares = splitBudget(kbs, budget);
  const exhausted = new Set<string>();
  for (const kb of kbs) {
    const share = shares.get(kb.id) ?? 0;
    if (!share) continue;
    const r = await readOne(app, kb, share);
    report.results.push(r);
    report.read += r.read;
    // The others would stop on the same thing, one call each.
    if (r.error && CRAWL_HALT.test(r.error)) return finishDaily(app, { ...report, skipped: r.error.slice(0, 300) });
    if (r.done || r.error || r.skippedBecause || r.read < share) exhausted.add(kb.id);
  }
  // What a finished knowledge base did not use goes to the others, highest priority first.
  for (const kb of kbs) {
    const left = budget - report.read;
    if (left <= 0) break;
    if (exhausted.has(kb.id) || opts.kb) continue;
    const r = await readOne(app, kb, left);
    report.results.push(r);
    report.read += r.read;
  }
  return finishDaily(app, report);
}

async function finishDaily(app: App, report: DailyReport) {
  await run(app.db, "insert into kv(key,value) values('lark_kb_last_read', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(report));
  return report;
}
export const lastReading = async (app: App) => json<DailyReport | null>((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_kb_last_read'"))?.value, null);
export const readingRunning = (app: App) => reading.has(app);

/** Reading in the background (a manual “read now”, a peer). */
export function startReading(app: App, opts: { limit?: number; kb?: string } = {}) {
  if (reading.has(app)) return { started: false, running: true };
  void dbTurn(() => readKnowledgeDaily(app, opts)).catch((e) => console.warn(`[omem] 读飞书知识库失败：${(e as Error).message}`));
  return { started: true, running: true };
}

// ---- reading all day ---------------------------------------------------------------------------

/** After a lost login or a broken network, the steady reading waits this long before the next try. */
const HOLD_MS = 30 * 60_000;
/** A knowledge base read to the end is looked at again after this long (a new walk starts a week after the last). */
const DONE_MS = 60 * 60_000;
type Pace = { last: number; holdUntil: number; hold: string; skip: Map<string, number> };
const paces = new WeakMap<App, Pace>();
const pace = (app: App) => {
  let p = paces.get(app);
  if (!p) paces.set(app, (p = { last: 0, holdUntil: 0, hold: "", skip: new Map() }));
  return p;
};
/** Why the steady reading is waiting (a lost login, a broken network) and until when; null while it reads. */
export function paceHold(app: App) {
  const p = paces.get(app);
  return p && p.holdUntil > Date.now() ? { until: new Date(p.holdUntil).toISOString(), reason: p.hold } : null;
}

/**
 * Called every minute: with `readMode: steady`, `steady.docs` docs every `steady.minutes`, whatever
 * the hour. Nothing while another reading runs; after an error no page gets past, the next try is in
 * half an hour.
 */
export async function tickKnowledgePace(app: App, at = Date.now()): Promise<DailyReport | null> {
  const cfg = larkConfig(app).knowledge;
  if (cfg?.readMode !== "steady") return null;
  const p = pace(app);
  if (at < p.holdUntil || at - p.last < cfg.steady.minutes * 60_000 - 5_000 || reading.has(app)) return null;
  p.last = at;
  return exclusive(app, () => readSteady(app, cfg.steady.docs, p, at));
}

async function readSteady(app: App, docs: number, p: Pace, at: number): Promise<DailyReport> {
  const report: DailyReport = { at: now(), budget: docs, read: 0, results: [] };
  const kbs = (await readable(app)).filter((k) => !k.paused && (p.skip.get(k.id) ?? 0) <= at);
  if (!kbs.length) return report;
  const hold = (reason: string) => {
    p.holdUntil = at + HOLD_MS;
    p.hold = reason.slice(0, 300);
    return { ...report, skipped: p.hold };
  };
  if (!(await cliUser())) return hold("lark-cli 没有本人登录");
  const recent = new Map((await all<{ id: string; n: number }>(app.db, "select kb_id id, sum(read) n from lark_kb_reads where at > ? group by 1", new Date(at - 86400_000).toISOString())).map((r) => [r.id, r.n]));
  const out = new Set<string>();
  for (let left = docs; left > 0; ) {
    const shares = pickForPace(kbs.filter((k) => !out.has(k.id)), recent, left);
    if (!shares.size) break;
    for (const [id, share] of shares) {
      const r = await readOne(app, kbs.find((k) => k.id === id)!, share);
      report.results.push(r);
      report.read += r.read;
      left -= r.read;
      recent.set(id, (recent.get(id) ?? 0) + r.read);
      if (r.error && CRAWL_HALT.test(r.error)) return hold(r.error);
      if (r.error) p.skip.set(id, at + HOLD_MS);
      else if (r.done && !r.read) p.skip.set(id, at + DONE_MS);
      if (r.read < share) out.add(id);
    }
  }
  return report;
}

// ---- digesting what was read -------------------------------------------------------------------

/** How many docs the nightly task hands to understanding: `digestDocs`, or as many as a night reads. */
export function digestBudget(app: App) {
  const cfg = larkConfig(app).knowledge;
  return cfg?.digestDocs ?? cfg?.dailyDocs ?? 30;
}

/** Docs a crawl read wait here (searchable at once) until the digest hands them to understanding. */
export async function deferDigest(app: App, kbId: string, spaceId: string, sourceIds: string[]) {
  const at = now();
  await withinTx(app.db, async () => {
    const ins = stmt(app.db, "insert or ignore into lark_kb_pending(source_id, kb_id, space_id, read_at) values(?,?,?,?)");
    for (const id of sourceIds) await ins.run(id, kbId, spaceId, at);
  });
}

/** Material handed over earlier is still waiting to be understood: the nightly digest gives this space no more. */
async function backlog(app: App, spaceId: string) {
  return !!await one(app.db, "select 1 from runs where kind = 'ingest' and space_id = ? and status = 'queued' and coalesce(json_extract(input, '$.note'), '') like '飞书知识库%' limit 1", spaceId);
}

export type DigestReport = { at: string; by: "nightly" | "owner"; handed: number; left: number; spaces: { space: string; handed: number }[]; waiting: string[] };

/**
 * Hand docs that were read to understanding (the usual ingest of new material, by space). Nightly:
 * `limit` docs split across the knowledge bases by priority, and a space whose earlier hand-over is
 * still queued gets no more. Asked for by the owner: everything waiting (or `limit`, or one `kb`),
 * whatever is queued.
 */
export async function digestPending(app: App, opts: { limit?: number; kb?: string; scheduled?: boolean } = {}): Promise<DigestReport> {
  const report: DigestReport = { at: now(), by: opts.scheduled ? "nightly" : "owner", handed: 0, left: 0, spaces: [], waiting: [] };
  // Docs deleted since they were read are owed nothing.
  await run(app.db, "delete from lark_kb_pending where not exists (select 1 from sources s where s.id = lark_kb_pending.source_id and s.deleted_at is null)");
  const rows = await all<{ source_id: string; kb_id: string; space_id: string }>(app.db,
    `select p.source_id, p.kb_id, s.space_id from lark_kb_pending p join sources s on s.id = p.source_id ${opts.kb ? "where p.kb_id = ?" : ""} order by p.read_at, p.rowid`, ...(opts.kb ? [opts.kb] : []));
  const total = (await one<{ n: number }>(app.db, "select count(*) n from lark_kb_pending"))!.n;
  const byKb = new Map<string, typeof rows>();
  for (const r of rows) byKb.set(r.kb_id, [...(byKb.get(r.kb_id) ?? []), r]);
  const busy = new Set<string>();
  if (opts.scheduled) for (const space of new Set(rows.map((r) => r.space_id))) if (await backlog(app, space)) busy.add(space);
  report.waiting = [...busy];
  const kbs = await seqMap([...byKb.keys()], async (id) => ({ id, priority: (await getKb(app, id))?.priority ?? ("normal" as Priority), dailyShare: null }));
  const limit = opts.limit ?? (opts.scheduled ? digestBudget(app) : rows.length);
  // A row of a space that waits is not offered; the share it would have had goes to the others.
  const open = (id: string) => byKb.get(id)!.filter((r) => !busy.has(r.space_id));
  const shares = splitBudget(kbs.filter((k) => open(k.id).length), limit);
  const take = new Map<string, number>();
  let left = Math.max(0, Math.floor(limit));
  for (const [id, n] of shares) {
    const got = Math.min(n, open(id).length);
    take.set(id, got);
    left -= got;
  }
  for (const [id] of shares) {
    if (left <= 0) break;
    const more = Math.min(left, open(id).length - take.get(id)!);
    take.set(id, take.get(id)! + more);
    left -= more;
  }
  const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
  const handed = new Map<string, number>();
  for (const [id, n] of take) {
    if (!n) continue;
    const batch = open(id).slice(0, n);
    const name = (await getKb(app, id))?.name ?? id;
    const bySpace = new Map<string, string[]>();
    for (const r of batch) bySpace.set(r.space_id, [...(bySpace.get(r.space_id) ?? []), r.source_id]);
    for (const [space, ids] of bySpace) {
      await scheduleIngest(app, space, ids, `飞书知识库《${name}》`);
      handed.set(space, (handed.get(space) ?? 0) + ids.length);
    }
    const del = stmt(app.db, "delete from lark_kb_pending where source_id = ?");
    for (const r of batch) await del.run(r.source_id);
    report.handed += batch.length;
  }
  report.spaces = [...handed].map(([space, n]) => ({ space, handed: n }));
  report.left = total - report.handed;
  await run(app.db, "insert into kv(key,value) values('lark_kb_last_digest', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(report));
  return report;
}
export const lastDigest = async (app: App) => json<DigestReport | null>((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_kb_last_digest'"))?.value, null);

/** The nightly task: a batch is read (unless reading goes on all day), then the night's share of what waits goes to understanding. */
export async function knowledgeNightly(app: App) {
  const read = larkConfig(app).knowledge?.readMode === "steady" ? null : await readKnowledgeDaily(app, { scheduled: true });
  const digest = await digestPending(app, { scheduled: true });
  return { read, digest };
}
