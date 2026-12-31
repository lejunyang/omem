import type { App } from "../../../core/app.ts";
import { all, dbTurn, one, run, withinTx } from "../../../core/db.ts";
import { HttpError, now, stableJson } from "../../../core/util.ts";
import { backupOnly, relayOnly } from "../../../kernel/base/node-mode.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { check, signedIn, type View } from "../access.ts";
import { candidates, inspect, type Cache, type Prepared, type Row } from "../read.ts";
import { digest } from "../schema.ts";
import { delta, observation } from "./changes.ts";
import { plan, points, watchOf, watchSettings, type Point, type Policy, type Watch } from "./policy.ts";

const batchSize = 12, watchLimit = 10;
const pointId = (watch: Watch, ref: string) => digest([watch.id, ref]);
const plus = (at: string, minutes: number) => new Date(Date.parse(at) + minutes * 60_000).toISOString();
type Selected = Watch & { space_id: string };
type Entry = { watch: Selected; ctx: View; prepared: Prepared; policy: Policy };
type Snapshot = ReturnType<typeof observation>;
type Counters = ReturnType<typeof empty>;
const empty = () => ({ watches: 0, roots: 0, reads: 0, reused: 0, observed: 0, committed: 0, unchanged: 0, notices: 0,
  retried: 0, failed: 0, stopped: 0, modelCalls: 0, notifications: 0 });
function enabled(app: App) {
  return contextActive("topics") && !backupOnly(app) && !relayOnly(app);
}
async function eligible(app: App, at: string) {
  if (!enabled(app)) return [];
  return all<Selected>(app.db, `select w.*,h.space_id from topic_watches w join topic_heads h on h.id=w.topic_id
    where w.enabled=1 and h.enabled=1 and w.topic_revision=h.revision and (w.next_scan is null or w.next_scan<=? or w.issue is null and exists
       (select 1 from topic_checks c where c.watch_id=w.id and (c.due_at<=? or c.retry_at<=? or
         (c.issue is null and c.seen is not null and (c.done is null or c.seen<>c.done)))))
    order by w.next_scan,w.id limit ?`, at, at, at, watchLimit);
}

async function open(app: App, w: Selected): Promise<Entry | undefined> {
  if (!enabled(app)) return;
  const ctx = signedIn(app, w.space_id, w.user_id);
  const { head, watch } = await watchOf(ctx, w.topic_id);
  if (!watch?.enabled || watch.version !== w.version || watch.topic_revision !== head.revision || head.revision !== w.topic_revision) return;
  await check(ctx, head.scope, true);
  const policy = watchSettings.parse(JSON.parse(w.settings));
  return { ctx, policy, watch: w, prepared: plan(ctx, head, policy) };
}

async function live(e: Entry) {
  const { app, space } = e.ctx, w = e.watch;
  return enabled(app) && !!await one(app.db, `select w.id from topic_watches w join topic_heads h on h.id=w.topic_id
    where w.id=? and w.version=? and w.enabled=1 and h.enabled=1 and w.topic_revision=? and h.revision=w.topic_revision and h.space_id=?`,
    w.id, w.version, w.topic_revision, space);
}

async function failed(e: Entry, slot: Point, at: string) {
  const delay = Math.min(360, 5 * 2 ** Math.min(slot.attempts, 7));
  await run(e.ctx.app.db, `update topic_checks set issue='read',attempts=attempts+1,retry_at=?,due_at=null,due_key=null
    where id=? and watch_id=?`, plus(at, delay), slot.id, e.watch.id);
}

async function ensure(e: Entry, ref: string) {
  const id = pointId(e.watch, ref), db = e.ctx.app.db;
  await run(db, "insert into topic_checks(id,watch_id,object_ref,initial) values(?,?,?,?)", id, e.watch.id, ref, e.watch.scanned_at ? 0 : 1);
  return (await one<Point>(db, "select * from topic_checks where id=?", id))!;
}

/** Commit just the derived field digests. A separate observation survives if this step is interrupted. */
async function commit(e: Entry, slot: Point, row: Row, o: Snapshot, at: string, stats: Counters) {
  const { app } = e.ctx;
  const later = row.origins.some(r => r.updatedAt && r.updatedAt > e.watch.started_at);
  const { fields, notice } = delta(slot, o, later);
  const same = slot.digest === stableJson(o.shape);
  const changed = await run(app.db, `update topic_checks set done=?,done_at=?,digest=?,changes=?,notice=?,notice_at=?,due_key=?,due_at=?,
    attempts=0,retry_at=null,issue=null,initial=0
    where id=? and watch_id=? and seen=? and (done is null or done<>? or issue is not null)`,
    o.stamp, at, stableJson(o.shape), same ? slot.changes : stableJson(fields), same ? slot.notice : notice,
    same ? slot.notice_at : notice ? at : null, o.active[0]?.key ?? null, o.dueAt, slot.id, e.watch.id, o.stamp, o.stamp);
  if (changed.changes) {
    stats.committed++;
    if (notice && !same) stats.notices++;
  }
}

type Tick = { at: string; cache: Cache; stats: Counters; capture: boolean };

async function visit(e: Entry, slot: Point, round: Tick) {
  const { at, cache, stats, capture } = round, { ctx, prepared, policy, watch } = e;
  stats.roots++;
  if (slot.issue || slot.seen && slot.seen !== slot.done) stats.retried++;
  const start = cache.size;
  const row = await inspect(prepared, slot.object_ref, {}, Date.parse(at), cache);
  const reads = cache.size - start;
  stats.reads += reads;
  if (!reads) stats.reused++;
  if (!row) throw new HttpError(409, "需要重新核对原记录");
  const o = observation(prepared, policy, row, Date.parse(at));
  if (o.stamp === slot.done && slot.seen === slot.done && !slot.issue) { stats.unchanged++; return; }
  if (!await live(e)) return;
  if (o.stamp !== slot.seen || slot.issue) {
    await run(ctx.app.db, "update topic_checks set seen=?,seen_at=?,retry_at=null where id=? and watch_id=?", o.stamp, at, slot.id, watch.id);
    stats.observed++;
  }
  if (capture) return;
  if (o.stamp === slot.done && !slot.issue) {
    stats.unchanged++;
    return;
  }
  await commit(e, slot, row, o, at, stats);
}

function select(allRefs: string[], prior: Point[], cursor: string | null, at: string) {
  const waiting = new Set(prior.filter(r => r.retry_at && r.retry_at > at).map(r => r.object_ref));
  const ready = prior.filter(r => !waiting.has(r.object_ref) && (r.seen && r.seen !== r.done ||
    r.retry_at && r.retry_at <= at || r.due_at && r.due_at <= at)).map(r => r.object_ref);
  const todo = allRefs.filter(r => (!cursor || r > cursor) && !waiting.has(r));
  const active = new Set(ready.slice(0, batchSize));
  // A newly added id can sort behind the first full page or before the cursor. Preserve room for the normal pass too.
  const known = new Set(prior.map(s => s.object_ref));
  if (prior.length) for (const ref of allRefs) {
    if (active.size >= batchSize / 2) break;
    if (!known.has(ref)) active.add(ref);
  }
  let next = cursor, i = 0;
  for (; i < todo.length && active.size < batchSize; i++) { active.add(todo[i]); next = todo[i]; }
  const more = i < todo.length || ready.length > batchSize ||
    allRefs.some(ref => !known.has(ref) && !active.has(ref));
  return { active, next: more ? next : null, more };
}

/** A cursor advances only after each selected object is done, durably observed, or individually queued for retry. */
async function checkWatch(e: Entry, round: Tick, lists: Map<string, string[]>) {
  const { ctx, prepared, policy, watch: w } = e, { app } = ctx, { at, stats } = round;
  const key = digest([ctx.viewer, ctx.space, prepared.level, prepared.d.root, prepared.d.model, policy.refs]);
  let refs = lists.get(key);
  if (!refs) {
    const available = await candidates(ctx, prepared.d, prepared.level, policy.refs);
    if (available.partial) throw new HttpError(409, "当前目录过大，需缩小范围");
    refs = available.refs.sort();
    lists.set(key, refs);
  }
  const previous = await points(ctx, w.id);
  if (!await live(e)) return;
  const visible = new Set(refs);
  // Only a successfully reconciled, complete permitted roster permits removing old pointers.
  for (const old of previous) if (!visible.has(old.object_ref))
    await run(app.db, "delete from topic_checks where id=? and watch_id=?", old.id, w.id);
  const actual = previous.filter(r => visible.has(r.object_ref));
  const byId = new Map(actual.map(r => [r.object_ref, r]));
  const batch = select(refs, actual, w.cursor_ref, at);
  for (const ref of batch.active) {
    if (!await live(e)) return;
    const slot = byId.get(ref) ?? await ensure(e, ref);
    try { await visit(e, slot, round); }
    catch {
      stats.failed++;
      await failed(e, slot, at);
    }
  }
  const scan = batch.more ? w.scanned_at : at;
  await run(app.db, `update topic_watches set scanned_at=?,cursor_ref=?,next_scan=?,issue=null
    where id=? and version=? and enabled=1 and topic_revision=?`, scan, batch.next, batch.more ? at : plus(at, 5), w.id, w.version, w.topic_revision);
}

async function execute(app: App, stoppedAfterDiscovery: boolean) {
  const at = now(), stats = empty();
  const due = await eligible(app, at);
  const groups = new Map<string, Selected[]>();
  for (const w of due) {
    const key = digest([w.space_id, w.user_id]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(w);
  }
  for (const batch of groups.values()) {
    if (!enabled(app)) break;
    await dbTurn(async () => {
      const round: Tick = { at, stats, cache: new Map(), capture: stoppedAfterDiscovery };
      const lists = new Map<string, string[]>();
      for (const w of batch) {
        try {
          const e = await open(app, w);
          if (!e) continue;
          stats.watches++;
          await checkWatch(e, round, lists);
        } catch (error) {
          const denied = error instanceof HttpError && (error.status === 403 || error.status === 404);
          if (denied) stats.stopped++; else stats.failed++;
          await withinTx(app.db, async () => {
            await run(app.db, `update topic_watches set enabled=?,issue=?,next_scan=? where id=? and version=? and enabled=1`,
              denied ? 0 : 1, denied ? "access" : "dependency", denied ? null : plus(at, 15), w.id, w.version);
            if (denied) await run(app.db, "delete from topic_checks where watch_id=?", w.id);
          });
        }
      }
    });
  }
  return stats;
}

/** Discovery and processing can be separated across restarts. A normal tick reuses reads in its own turn. */
export const discover = (app: App) => execute(app, true);
export const tick = (app: App) => execute(app, false);

const running = new WeakSet<App>();
/** Keep a large backfill from blocking the scheduler or a user's next read. */
export async function sweep(app: App) {
  if (running.has(app)) return;
  running.add(app);
  const start = performance.now();
  try {
    for (let i = 0; i < 8 && performance.now() - start < 4000; i++) {
      const result = await tick(app);
      if (!result.watches || result.roots < batchSize && result.watches < watchLimit) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  } finally { running.delete(app); }
}
