import type { App } from "../../../core/app.ts";
import { one, run, dbAfter } from "../../../core/db.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { cancelAsk } from "../../../kernel/asks/asks.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import type { Item } from "../../../context/items/store.ts";
import type { FlowStage } from "../definitions.ts";
import { codeWorkSettledAt, codeWorkSince, findObject } from "../objects.ts";
import { changeStage, flushProgress, itemFlow, itemStages, type FlowActor, type ItemFlow, type StageRow, type StageControl } from "../store.ts";

export const host: FlowActor = { actor: "host" };
// This is an execution lock, not a projection/cache: each pass reads the item's own rows.
const queues = new WeakMap<App, Map<string, Promise<unknown>>>();
export function serial<T>(app: App, id: string, fn: () => Promise<T>): Promise<T> {
  let map = queues.get(app);
  if (!map) queues.set(app, map = new Map());
  const prev = map.get(id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => dbAfter(() => fn())).finally(() => dbAfter(async () => {
    // The card shows where the flow stands after the whole operation, once.
    try { await flushProgress(app, id); } catch (e) { console.warn(`[omem] 流程进度没有发出：${(e as Error).message}`); }
  }));
  map.set(id, next);
  void next.finally(() => { if (map!.get(id) === next) map!.delete(id); }).catch(() => {});
  return next;
}
export const flowOperation = serial;
export async function running(app: App, id: string) {
  const f = await itemFlow(app, id);
  if (!f || f.endedAt) throw new HttpError(409, "事项没有进行中的流程");
  return f;
}

export function definition(f: ItemFlow, id: string) {
  const s = f.definition.stages.find((x) => x.id === id);
  if (!s) throw new HttpError(404, `没有阶段 ${id}`);
  return s;
}
export async function resetStreak(app: App, id: string) { await run(app.db, "update item_flows set auto_streak=0,updated_at=? where item_id=?", now(), id); }
export async function withdraw(app: App, s: StageRow) { if (s.askId) await cancelAsk(app, s.askId, "阶段已有新的状态"); }

export const ownerSignal = (d: FlowStage) => d.by === "owner" && typeof d.done === "object" && "signal" in d.done;

/** Current round approval lives on its first stage. Older versions also asked between individual stages. */
export const roundGate = (f: ItemFlow, s: StageRow) => s.state === "gated" && !!s.control.gateLimit
  && f.round > 1 && f.definition.repeat?.from === s.id && s.attempt === 0;

export async function withdrawStartGate(app: App, s: StageRow, upstream: string, by = host, refs: string[] = []) {
  await withdraw(app, s);
  return changeStage(app, s.itemId, s.id, "pending", { askId: null, waitingOn: null, control: { ...s.control, question: undefined, gateLimit: undefined, confirmed: undefined, admitted: undefined } }, by, `上游「${upstream}」重开，收回了开始确认`, refs);
}

export const codeHandoffNote = (round: number) => `这次的修改已交给第 ${round} 轮，做完、评审通过后这一段自动完成`;
/** Take back the card asking whether to stop this stage after an upstream reopen (it is not the stage's own question). */
export async function dropUpstream(app: App, s: StageRow, why: string): Promise<StageRow> {
  if (!s.control.upstream) return s;
  await cancelAsk(app, s.control.upstream.askId, why);
  const control = { ...s.control, upstream: undefined };
  await run(app.db, "update item_stages set control=?,updated_at=? where item_id=? and stage_id=?", JSON.stringify(control), now(), s.itemId, s.id);
  return { ...s, control };
}
export const stageName = (f: ItemFlow, id: string) => f.definition.stages.find((d) => d.id === id)?.name ?? id;

/**
 * A stage asked about leaves doing without an answer: the card goes. One that got done was done against
 * the upstream as it was before the reopen, so it waits to be checked again like any done stage would.
 */
export async function settleUpstream(app: App, itemId: string) {
  const f = (await itemFlow(app, itemId))!;
  let changed = false;
  for (const s of await itemStages(app, itemId)) {
    if (!s.control.upstream || s.state === "doing") continue;
    const up = stageName(f, s.control.upstream.stage);
    if (s.state !== "done" && !s.control.gateReview) { await dropUpstream(app, s, "这一段已有新的状态"); continue; }
    if (s.control.gateReview) await withdraw(app, s);
    await cancelAsk(app, s.control.upstream.askId, "这一段已经做完");
    await changeStage(app, itemId, s.id, "stale", { askId: null, waitingOn: null, control: { ...s.control, upstream: undefined, gateReview: undefined, gateReviewResult: undefined } }, host, `做完时上游「${up}」还在重做、本人没答要不要停：它是按重开前的「${up}」做的，等「${up}」做完再复核`, [], "upstream-done");
    changed = true;
  }
  return changed;
}

export async function stageRunActive(app: App, s: StageRow) {
  return !!s.control.runId && ["queued", "running"].includes((await getRun(app, s.control.runId)).status);
}

export async function roundComplete(app: App, f: ItemFlow) {
  // By the definition: a stage taken out of this item may still have its row on another device.
  const rows = await itemStages(app, f.itemId);
  return f.definition.stages.every((d) => ["done", "skipped"].includes(rows.find((r) => r.id === d.id)?.state ?? "pending"));
}

export function objectDone(d: FlowStage, obj: NonNullable<Awaited<ReturnType<typeof findObject>>>) {
  if (obj.reworkBlocked) return false;
  if (typeof d.done === "object" && "object" in d.done) { const want = [d.done.status].flat(); return (want.includes(obj.status) || want.includes("updated") && !!obj.updated) && (d.done.object !== "design" || obj.done); }
  return d.done === "confirm" ? false : obj.done;
}

/** 这一段要这种单子到哪几个状态；没写是走完。 */
export const goalOf = (d: FlowStage, kind: string) => (typeof d.done === "object" && "object" in d.done && d.done.object === kind ? { goal: [d.done.status].flat() } : undefined);
export async function stageObject(app: App, item: Item, s: StageRow, kind: string, opts?: Parameters<typeof findObject>[3]) {
  return kind === "code-work" && s.control.objectAfter ? await codeWorkSince(app, item, s.control.objectAfter, true) : await findObject(app, item, kind, opts);
}

/**
 * A stage carried by a delegation or review, stuck (its run ended without a result, it reported a wait)
 * and the object then reached what the stage waits for: that result is the stage's answer, not the
 * stale "stuck". The owner's own block (three refusals) and a spent budget stay with the owner.
 */
export async function behindObject(app: App, item: Item, d: FlowStage, s: StageRow) {
  if (s.state !== "blocked" || s.control.budgetExceeded || typeof d.by !== "object" || !("object" in d.by) || d.by.object.includes(":")) return false;
  const kind = typeof d.done === "object" && "object" in d.done ? d.done.object : d.by.object;
  if (kind !== "code-work") return false;
  const obj = await stageObject(app, item, s, kind);
  if (!obj || obj.dropped || !objectDone(d, obj)) return false;
  const settled = await codeWorkSettledAt(app, item, s.control.objectAfter);
  if (!settled || settled <= s.since) return false;
  const blockedBy = (await one<{ actor: string }>(app.db, "select actor from item_stage_log where item_id=? and stage_id=? and to_state='blocked' order by id desc limit 1", item.id, d.id))?.actor;
  return blockedBy !== "owner";
}
export async function usedMinutes(app: App, s: StageRow, at: Date) {
  const r = s.control.runId ? await one<{ status: string; started_at: string | null; finished_at: string | null }>(app.db, "select status,started_at,finished_at from runs where id=?", s.control.runId) : null;
  const start = r?.status === "queued" ? undefined : s.control.budgetStartedAt;
  const end = r?.finished_at ? Math.min(Date.parse(r.finished_at), at.getTime()) : at.getTime();
  return (s.control.usedMinutes ?? 0) + (start ? Math.max(0, end - Math.max(Date.parse(start), r?.started_at ? Date.parse(r.started_at) : 0)) / 60000 : 0);
}
export async function actualStageAI(app: App, s: StageRow) {
  const row = s.control.runId ? await one<{ ai: string | null }>(app.db, "select ai from runs where id=?", s.control.runId) : null;
  return json<{ profile: string; model?: string; effort?: string } | null>(row?.ai, null);
}
export async function finishUsage(app: App, s: StageRow, at: Date): Promise<StageControl> {
  return { ...s.control, usedMinutes: await usedMinutes(app, s, at), budgetStartedAt: undefined };
}

export async function validEvidence(app: App, ref: string) {
  if (ref.startsWith("msg:")) return !!await one(app.db, "select 1 from messages where id=?", ref.slice(4));
  if (/^src:[\w-]+(?:#L\d+(?:-L?\d+)?)?$/.test(ref)) return !!await one(app.db, "select 1 from sources where id=? and deleted_at is null", ref.slice(4).split("#")[0]);
  if (/^design:/.test(ref)) return !!await one(app.db, "select 1 from designs where id=?", ref.slice(7));
  // A plugin object linked to the item (a merge request), as its material brief names it.
  if (/^object:fo_/.test(ref)) return !!await one(app.db, "select 1 from flow_objects where id=?", ref.slice(7));
  const id = ref.replace(/^(?:run:|code-work:)/, "");
  return !!await one(app.db, "select 1 from runs where id=?", id);
}
