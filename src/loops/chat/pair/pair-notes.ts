import { prunePairDoubles } from "./pair-doubles.ts";
import { prunePairLooks, pairLooks, type PairLookInput } from "./pair-looks.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { requireReadable } from "../../../kernel/identity/visibility.ts";
import { openPage } from "../../../context/wiki/store.ts";
import { observeSearchRun } from "../../../context/search/search-log.ts";
import { trackLiveProgress } from "../live-progress.ts";
import { queueRunSteering } from "../../../kernel/agent/run/run-notes.ts";
import { prunePairChecks } from "./pair-checks.ts";
import { PAIR_LABELS } from "./pair-labels.ts";
import { isHiddenPrivate } from "../../../kernel/identity/visibility/private.ts";

export type PairNote = { id: string; at: string; run_id: string; scout_run_id: string; conversation_id: string; ref: string; why: string;
  state: "delivered" | "late" | "seen" | "dropped"; delivered_at: string | null; opened: number; cited: number; changed: number };
export type PairBinding = { runId: string; scoutRunId: string; conversationId: string; userId: string; spaceId: string; spaces: string[] | null; maxNotes: number; watchSignals?: boolean; clock?: () => number };
export type PairRecord = PairBinding & { active: boolean; closed: boolean; queries: string[]; opened: Set<string>; cited: Set<string>;
  progress: ReturnType<typeof trackLiveProgress>; unsubscribe: () => void; pending: (() => void)[]; look?: (runId: string, input: PairLookInput) => Promise<string> };
const records = new WeakMap<App, Map<string, PairRecord>>();

export function openPairRecord(app: App, binding: PairBinding): PairRecord {
  let map = records.get(app);
  if (!map) records.set(app, map = new Map());
  const rec: PairRecord = { ...binding, active: true, closed: false, queries: [], opened: new Set(), cited: new Set(),
    progress: trackLiveProgress(app, binding.runId, { signals: binding.watchSignals, now: binding.clock }), unsubscribe: () => {}, pending: [] };
  rec.unsubscribe = observeSearchRun(app, binding.runId, {
    search(query) { rec.queries.push(query.slice(0, 500)); if (rec.queries.length > 10) rec.queries.shift(); },
    async open(refs) {
      for (const ref of refs) rec.opened.add(ref);
      rec.progress.opened(refs);
      if (rec.maxNotes) await run(app.db, "update pair_notes set opened=1 where run_id=? and delivered_at is not null and ref in (select value from json_each(?))", binding.runId, JSON.stringify(refs));
    },
    async cite(refs) {
      for (const ref of refs) rec.cited.add(ref);
      if (rec.maxNotes) await run(app.db, "update pair_notes set cited=1 where run_id=? and delivered_at is not null and ref in (select value from json_each(?))", binding.runId, JSON.stringify(refs));
    },
  });
  map.set(binding.scoutRunId, rec);
  return rec;
}

export function observePairRevision(app: App, rec: PairRecord, runId: string) {
  return observeSearchRun(app, runId, {
    search() {},
    async open(refs) { await run(app.db, "update pair_notes set opened=1 where run_id=? and delivered_at is not null and ref in (select value from json_each(?))", rec.runId, JSON.stringify(refs)); },
    async cite(refs) { await run(app.db, "update pair_notes set cited=1 where run_id=? and delivered_at is not null and ref in (select value from json_each(?))", rec.runId, JSON.stringify(refs)); },
  });
}

export function finishPairWork(rec: PairRecord) {
  rec.active = false;
  for (const cancel of rec.pending.splice(0)) cancel();
}
export function closePairRecord(app: App, rec: PairRecord) {
  finishPairWork(rec);
  rec.closed = true;
  rec.unsubscribe();
  rec.progress.close();
  for (const [id, r] of records.get(app) ?? []) if (r === rec) records.get(app)!.delete(id);
}
export function bindPairReader(app: App, rec: PairRecord, runId: string) { records.get(app)!.set(runId, rec); }
export function pairToolRecord(ctx: { app: App; runId: string | null; userId: string; role?: string }, role?: "pair-scout" | "pair-checker" | "pair-watcher") {
  const rec = ctx.runId && records.get(ctx.app)?.get(ctx.runId);
  if (!(role ? ctx.role === role : ctx.role === "pair-scout" || ctx.role === "pair-checker" || ctx.role === "pair-watcher") || !rec || rec.closed || rec.userId !== ctx.userId) throw new HttpError(403, `只有本轮 ${PAIR_LABELS.name} 可以交结果或读进展`);
  return rec;
}
export const pairNotes = (app: App, runId: string) => all<PairNote>(app.db, "select * from pair_notes where run_id=? order by at limit 64", runId);
export async function pairProgress(app: App, rec: PairRecord) {
  return { queries: [...rec.queries], opened: [...rec.opened], cited: [...rec.cited], ...rec.progress.read(), notes: rec.maxNotes ? await pairNotes(app, rec.runId) : [], ...(rec.watchSignals ? { looks: await pairLooks(app, rec.runId) } : {}) };
}

async function checkedRef(app: App, rec: PairRecord, raw: string) {
  const ref = raw.replace(/#.*$/, "");
  const match = /^(page|mem|src):(.+)$/.exec(ref);
  if (!match) throw new HttpError(400, "ref 填 page:<空间>/<路径>、mem:<id> 或 src:<id>");
  const [, kind, id] = match;
  let spaceId: string;
  let canonical = ref;
  if (kind === "page") {
    const slash = id.indexOf("/");
    if (slash < 1) throw new HttpError(400, "页面 ref 必须带空间：page:<空间>/<路径>");
    spaceId = id.slice(0, slash);
    if ((rec.spaces && !rec.spaces.includes(spaceId)) || !await can(app, rec.userId, "wiki.view", spaceId)) throw new HttpError(403, "提醒的出处不在本轮可读范围内");
    const page = await openPage(app, rec.userId, spaceId, id.slice(slash + 1));
    canonical = `page:${spaceId}/${page.slug}`;
  } else {
    const row = await one<{ space_id: string }>(app.db, kind === "mem" ? "select space_id from memories where id=?" : "select space_id from sources where id=? and deleted_at is null", id);
    if (!row) throw new HttpError(404, "提醒的出处不存在");
    spaceId = row.space_id;
    if ((rec.spaces && !rec.spaces.includes(spaceId)) || !await can(app, rec.userId, kind === "mem" ? "memories.view" : "sources.view", spaceId)) throw new HttpError(403, "提醒的出处不在本轮可读范围内");
    if (kind === "src") await requireReadable(app, rec.userId, id);
    else if (await isHiddenPrivate(app, rec.userId, "memory", id)) throw new HttpError(404, "提醒的出处不存在");
  }
  return canonical;
}

export async function addPairNote(app: App, rec: PairRecord, input: { ref: string; why: string; quote?: string }) {
  const ref = await checkedRef(app, rec, input.ref);
  if (rec.closed) throw new HttpError(409, "这一轮帮查已结束");
  const previous = await one<PairNote>(app.db, "select * from pair_notes where run_id=? and ref=?", rec.runId, ref);
  if (previous) return previous.state === "seen" ? "干活的已经看过。" : "这条出处已经交过。";
  const accepted = (await one<{ n: number }>(app.db, "select count(*) n from pair_notes where run_id=? and state in ('delivered','late')", rec.runId))!.n;
  const state = rec.opened.has(ref) || rec.cited.has(ref) ? "seen" : accepted >= rec.maxNotes ? "dropped" : "late";
  const id = newId("pn");
  await run(app.db, "insert into pair_notes(id,at,run_id,scout_run_id,conversation_id,ref,why,state) values(?,?,?,?,?,?,?,?)",
    id, now(), rec.runId, rec.scoutRunId, rec.conversationId, ref, input.why, state);
  if (state === "seen") return "干活的已经看过。";
  if (state === "dropped") throw new HttpError(409, "本轮提醒已满，不再接收。" );
  if (rec.active) {
    const text = `${PAIR_LABELS.name} 查到可能相关的：${input.why}（${ref}）。供参考，用不上就不用。${input.quote ? `\n原文摘句：${input.quote}` : ""}`;
    rec.pending.push(queueRunSteering(app, rec.runId, text, async () => {
      await run(app.db, "update pair_notes set state='delivered',delivered_at=? where id=?", now(), id);
    }));
    const { steerLiveTurn } = await import("../../../kernel/agent/session/sessions.ts");
    await steerLiveTurn(app, rec.conversationId);
  }
  return "已记下提醒；送达后会记送达时间，答完才到的留给补查。";
}

export async function deliverLateNotes(app: App, rec: PairRecord) {
  const notes = (await pairNotes(app, rec.runId)).filter(n => n.state === "late");
  await run(app.db, "update pair_notes set delivered_at=? where run_id=? and state='late'", now(), rec.runId);
  return notes;
}
export async function pairSummary(app: App, rec: PairRecord) {
  const notes = await pairNotes(app, rec.runId);
  return { notes: notes.filter(n => n.state === "delivered" || n.state === "late").length,
    beforeAnswer: notes.filter(n => n.state === "delivered").length,
    states: Object.fromEntries(["delivered", "late", "seen", "dropped"].map(s => [s, notes.filter(n => n.state === s).length])) };
}
export async function prunePairNotes(app: App, at = Date.now()) {
  return withinTx(app.db, async () => {
    await prunePairDoubles(app, at);
    await prunePairChecks(app, at);
    await prunePairLooks(app, at);
    return Number((await run(app.db, "delete from pair_notes where id in (select id from pair_notes where at<? order by at limit 2000)", new Date(at - 90 * 86400_000).toISOString())).changes);
  });
}
