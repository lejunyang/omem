import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { recordRunStart } from "../../../kernel/agent/run/run-scope.ts";
import { createRun, getRun, setRunOutput, updateQueuedRun } from "../../../kernel/agent/run/runs.ts";
import { runSpaceLimit } from "../../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { noteNotRead } from "../intake/ingest-result.ts";
import type { IngestInput } from "./ingest-schedule.ts";

/** How many sources one 整理 run reads; what is beyond waits for the next run of the space. */
export const INGEST_BATCH = 40;
export const ingestTitle = (input: Record<string, unknown>) => `整理新材料（${(input.sourceIds as string[]).length}）`;

/** Where a source in a batch came from (its own note once they differ, else the batch's). */
const noteOf = (input: Record<string, unknown>, id: string) => (input.sourceNotes as Record<string, string> | undefined)?.[id] ?? String(input.note ?? "");

/** A batch with one more source, or the same one again from an earlier line: the note is kept per source once they differ. */
export function addToBatch(input: Record<string, unknown>, id: string, start: number, note: string, replaceOrigin = false): IngestInput {
  const had = (input.sourceIds as string[] | undefined) ?? [];
  const starts = { ...(input.sourceStarts as Record<string, number> | undefined) };
  // Legacy runs have no captured range: read from the beginning rather than lose material.
  starts[id] = Math.min(had.includes(id) ? starts[id] ?? 1 : start, start);
  const out: IngestInput = { ...input, sourceIds: [...new Set([...had, id])], sourceStarts: starts };
  const notes = input.sourceNotes as Record<string, string> | undefined;
  if ((!had.includes(id) || replaceOrigin) && (notes || String(input.note ?? "") !== note)) {
    const earlier = String(input.note ?? "");
    out.sourceNotes = { ...(notes ?? (earlier ? Object.fromEntries(had.map(x => [x, earlier])) : {})), ...(note ? { [id]: note } : {}) };
    out.note = "";
  }
  return out;
}

/** `ids` of a batch as a batch of their own, with their lines and notes. */
export function partOf(input: IngestInput, ids: string[]): IngestInput {
  const pick = <T,>(m: Record<string, T> | undefined) => (m ? Object.fromEntries(ids.filter(id => id in m).map(id => [id, m[id]])) : undefined);
  const notes = pick(input.sourceNotes);
  const appendWindow = input.appendWindow && { ...input.appendWindow, ends: pick(input.appendWindow.ends)!, deadlines: pick(input.appendWindow.deadlines) ?? {}, held: pick(input.appendWindow.held) };
  return { ...input, sourceIds: ids, sourceStarts: pick(input.sourceStarts) ?? {}, readingTiers: pick(input.readingTiers), copyLines: pick(input.copyLines), copySkips: pick(input.copySkips), groupUsers: pick(input.groupUsers), appendWindow, ...(notes ? { sourceNotes: notes } : {}) };
}

function joinBatches(input: IngestInput, later: IngestInput) {
  if (later.spaceJob) input.spaceJob = true;
  const ends = { ...input.appendWindow?.ends, ...later.appendWindow?.ends };
  const deadlines = { ...input.appendWindow?.deadlines, ...later.appendWindow?.deadlines };
  const held = { ...later.appendWindow?.held, ...input.appendWindow?.held };
  for (const id of later.sourceIds) {
    // A specific request in either batch still takes precedence over automatic scheduling.
    if (!later.appendWindow?.ends[id] || (input.sourceIds.includes(id) && !input.appendWindow?.ends[id])) {
      delete ends[id];
      delete deadlines[id];
      delete held[id];
    }
    input = addToBatch(input, id, later.sourceStarts?.[id] ?? 1, noteOf(later, id));
  }
  input.appendWindow = Object.keys(ends).length ? { ends, deadlines, merged: true, ...(Object.keys(held).length ? { held } : {}) } : undefined;
  input.readingTiers = { ...input.readingTiers, ...later.readingTiers };
  if (later.copyLines) input.copyLines = { ...input.copyLines, ...later.copyLines };
  return input;
}

/** Folding batches cannot widen the snapshot of either one. A null scope is unrestricted. */
async function narrowQueuedBatch(app: App, id: string, limit: string[] | null) {
  if (limit === null) return;
  const scope = (await one<{ scope: string | null }>(app.db, "select scope from runs where id=?", id))?.scope;
  const previous = scope === null ? null : json<string[]>(scope, []);
  const merged = previous ? previous.filter(s => limit.includes(s)) : limit;
  await run(app.db, "update runs set scope=? where id=? and status='queued'", JSON.stringify(merged), id);
}

/** Cut off by a restart and not yet taken up again in its agent session (runs.ts markRestarted). */
const goesOn = (input: Record<string, unknown>) => {
  const mark = input.restarted as { sessionId?: string; used?: boolean } | undefined;
  return !!mark?.sessionId && !mark.used;
};

/**
 * Fold a restarted or delayed batch into the oldest waiting run for the same person and space. One that goes on in
 * its agent session keeps what it had, as while it ran: the agent is on that batch already and would never hear of more.
 */
export async function queuedIngest(app: App, space: string, userId: string) {
  const rows = (await seqMap(await all<{ id: string }>(app.db,
    "select id from runs where kind='ingest' and status='queued' and space_id=? and parent_id is null and coalesce(user_id, ?)=? order by created_at,rowid", space, await spaceJobUser(app, space), userId), r => getRun(app, r.id))).filter(r => !goesOn(r.input));
  if (!rows.length) return null;
  const target = rows[0];
  if (rows.length === 1) return target;
  let input = target.input as IngestInput;
  for (const later of rows.slice(1)) {
    const { id } = later;
    await narrowQueuedBatch(app, target.id, await runSpaceLimit(app, id));
    input = joinBatches(input, later.input as IngestInput);
    await noteNotRead(app, later, (later.input as IngestInput).sourceIds, "merged");
    if ((await run(app.db, "update runs set status='cancelled', quiet=1, finished_at=? where id=? and status='queued'", now(), id)).changes) {
      await setRunOutput(app, id, { mergedInto: target.id, summary: `并入 ${target.id} 一起整理` });
      await app.emit({ type: "run", runId: id, status: "cancelled" });
    }
  }
  // Its own time stays (a run put back to wait for its AI keeps waiting): the lane started it first anyway.
  await updateQueuedRun(app, target.id, { input, title: ingestTitle(input) });
  return getRun(app, target.id);
}

/** After a restart: a space whose cut-off run went back to the queue beside a waiting one keeps one, unless that run goes on in its session. */
export async function foldQueuedIngest(app: App) {
  const keys = await all<{ space_id: string; user_id: string | null }>(app.db,
    "select distinct space_id,user_id from runs where kind='ingest' and status='queued' and parent_id is null and space_id is not null");
  for (const { space_id, user_id } of keys) await tx(app.db, async () => {
    const userId = user_id ?? await spaceJobUser(app, space_id);
    if (userId) await queuedIngest(app, space_id, userId);
  });
}

/** 运行开始后只读其中一部分：输入、标题和范围都改成实际读的这些。 */
export async function narrowRun(app: App, id: string, input: IngestInput) {
  await run(app.db, "update runs set input = ?, title = ? where id = ?", JSON.stringify(input), ingestTitle(input), id);
  // What it works on is what it reads now (run-scope.ts).
  await run(app.db, "delete from run_scope where run_id = ? and via = 'input'", id);
  await recordRunStart(app, id);
}

/** 这次不读的放回这个人在这个空间等着的那一批，没有就新排一批。`now` 是等着的那批也要马上读。 */
export async function putBack(app: App, from: { id: string; spaceId: string; userId: string }, rest: IngestInput, notBefore: string, now = false) {
  const { spaceId, userId } = from;
  // The mark of a restart is the run's own: another batch must not go on in its session.
  delete rest.restarted;
  const limit = await runSpaceLimit(app, from.id);
  const waiting = await queuedIngest(app, spaceId, userId);
  if (waiting) {
    await narrowQueuedBatch(app, waiting.id, limit);
    const input = joinBatches(rest, waiting.input as IngestInput);
    const earlier = now || (!waiting.startedAt && notBefore < (await one<{ at: string }>(app.db, "select not_before as at from runs where id=?", waiting.id))!.at);
    await updateQueuedRun(app, waiting.id, { input, title: ingestTitle(input), ...(earlier && { notBefore }) });
  } else {
    if (limit !== null) rest.spaces = limit;
    await createRun(app, { kind: "ingest", spaceId, lane: `ingest:${spaceId}`, notBefore, userId, title: ingestTitle(rest), input: rest });
  }
}
