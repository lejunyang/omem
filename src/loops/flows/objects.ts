import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, now } from "../../core/util.ts";
import { codeWork, type CodeWorkDetail } from "../coding/tasks/code-works.ts";
import { addItemEvent, type Item } from "../../context/items/store.ts";
import { pluginObjectKind } from "../../kernel/modules/plugins/catalog/objects.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import { producedObjects } from "./ports/object-ports.ts";
import { findPluginObject } from "./plugins/objects.ts";
import { codeRework } from "./code-rework.ts";

/** `updated`: a plugin object whose revision moved after the time asked about (a stage done on `status: "updated"`). */
export type FlowObject = { ref: string; title: string; status: string; done: boolean; link: string; statusLabel?: string; fields?: { label: string; value: string }[]; changedAt?: string; disabled?: boolean; updated?: boolean; dropped?: string; reworkRound?: number; reworkBlocked?: string };
export type ObjectKind = { kind: string; label: string; find: (app: App, item: Item) => FlowObject | null | Promise<FlowObject | null> };

/** Per-item run materials bound the lookup; codeWork uses the existing continuation indexes. */
export async function latestCodeWork(app: App, item: Item, after?: string): Promise<CodeWorkDetail | null> {
  const runs = await all<{ id: string; joined: number | null }>(app.db, `select r.id, json_extract(m.meta, '$.joined') joined from item_materials m join runs r on r.id=m.ref
    where m.item_id=? and m.kind='run' and r.kind='code' and coalesce(r.user_id,'owner')=? order by r.created_at desc, m.id desc`, item.id, item.userId);
  for (const r of runs) {
    const w = await codeWork(app, r.id);
    // Its own delegation, or one of another item on the same branch this item's change went into (joinCodeWork).
    if (!w || (w.item?.id !== item.id && !r.joined)) continue;
    if (after && !await codeRework(app, item, w, after)) continue;
    const ids = w.roundList.map((x) => x.id);
    if ((await all<{ id: string }>(app.db, `select id from runs where id in (${ids.map(() => "?").join(",")}) and (json_extract(output,'$.discardedAt') is not null or json_extract(output,'$.supersededBy') is not null)`, ...ids)).length) continue;
    return w;
  }
  return null;
}

/**
 * The delegation this item follows, when it moved since `since`: started then, or given a new round
 * (continue_code_run, a change joined into it). A stage's run that handed its work over leaves this.
 */
export async function codeWorkSince(app: App, item: Item, since: string, newRoundOnly = false): Promise<FlowObject | null> {
  const w = await latestCodeWork(app, item, newRoundOnly ? since : undefined);
  if (!w) return null;
  if (newRoundOnly) {
    const rework = (await codeRework(app, item, w, since))!;
    const obj = await codeWorkObject(app, item, w);
    return { ...obj, done: rework.verified || obj.done && !rework.blocked, dropped: rework.verified ? undefined : obj.dropped, reworkRound: rework.round, reworkBlocked: rework.blocked };
  }
  const at = (await one<{ c: string }>(app.db, "select created_at c from runs where id = ?", w.latestId))?.c;
  const joined = (await one<{ c: string }>(app.db, "select created_at c from item_materials where item_id = ? and kind = 'run' and ref = ?", item.id, w.rootId))?.c;
  return at && at >= since || joined && joined >= since ? await codeWorkObject(app, item, w) : null;
}

async function codeWorkObject(app: App, item: Item, work: CodeWorkDetail): Promise<FlowObject> {
  const last = work.roundList.at(-1);
  // Pushed or applied by the owner counts as done even when the last round's review had not passed (code-rework.ts).
  const shipped = work.stage.key === "ended" && work.stage.cls === "ok" && !work.branchReview;
  const done = shipped || last?.status === "done" && last.verdict === "approved" && ["done", "review-ok", "ended"].includes(work.stage.key);
  const dropped = done ? await droppedFor(app, item, work.rootId) : null;
  return { ref: `code-work:${work.rootId}`, title: work.title, status: work.stage.key, done: done && !dropped, link: `#/runs/${work.latestId}`, ...(dropped ? { dropped } : {}) };
}

/**
 * When the delegation this item follows last finished something: a round, or a review of one (a branch
 * review's conclusion comes from its review runs). A stage stuck before that is behind the object.
 */
export async function codeWorkSettledAt(app: App, item: Item, after?: string): Promise<string | null> {
  const w = await latestCodeWork(app, item, after);
  if (!w) return null;
  const ids = w.roundList.map((x) => x.id);
  const marks = ids.map(() => "?").join(",");
  return (await one<{ at: string | null }>(app.db, `select max(finished_at) at from runs where finished_at is not null and (id in (${marks}) or parent_id in (${marks}))`, ...ids, ...ids))?.at ?? null;
}

/**
 * This item's change went into another item's delegation on the same branch (continue_code_run when=now with
 * item_id): the delegation is listed on this item too, and its flow follows it like its own.
 */
export async function joinCodeWork(app: App, item: Item, rootId: string) {
  const title = (await one<{ title: string }>(app.db, "select title from runs where id = ?", rootId))?.title ?? rootId;
  await run(app.db, `insert into item_materials(item_id, kind, ref, label, meta, added_by, created_at) values(?, 'run', ?, ?, ?, 'agent', ?)
    on conflict(item_id, kind, ref) do update set meta = json_set(coalesce(item_materials.meta, '{}'), '$.joined', 1)`, item.id, rootId, title, JSON.stringify({ joined: 1, note: "这件的修改并在同一分支的这次交办里" }), now());
  await addItemEvent(app, item.id, "updated", `修改并进同一分支的交办「${title}」`, "agent");
  await app.emit({ type: "changed", entity: "item", id: item.id });
}

/**
 * A change this item put into another item's delegation (continue_code_run with item_id and new_item,
 * its tasks carry `origin.item`) that was all declined or put off: the delegation finishing is not this
 * item fixed. Returns why, from the tasks' answers; null when any of them was done, or none is known.
 */
export async function droppedFor(app: App, item: Item, rootId: string): Promise<string | null> {
  const rows = await all<{ seq: number; state: string; answer: string | null }>(app.db,
    "select seq, state, answer from code_tasks where work_id = ? and json_extract(origin, '$.item') = ?", rootId, item.id);
  if (!rows.length || rows.some((t) => t.state !== "wontdo")) return null;
  return rows.map((t) => `T${t.seq}${t.answer ? `：${t.answer}` : ""}`).join("；");
}

/** Built-in object lifecycles stay in their own stores: the flow's own kinds here, the rest registered by their modules (ports/object-ports.ts). */
const coreObjects: readonly (ObjectKind & { order: number })[] = [
  { order: 10, kind: "fixes", label: "改", find: () => null },
  { order: 30, kind: "code-work", label: "编码交办", find: async (app, item) => {
    const w = await latestCodeWork(app, item);
    return w ? await codeWorkObject(app, item, w) : null;
  } },
];
/** Every kind of object a stage may follow, in `order`; a kind registered twice keeps its first registration (the flow's own first). */
export function flowObjects(): ObjectKind[] {
  const registered = extensions("flowObjectKinds").map((k): ObjectKind & { order: number } => ({ order: k.order, kind: k.kind, label: k.label,
    find: async (app, item) => await k.find(app, item, { latestCodeWorkRoot: async () => (await latestCodeWork(app, item))?.rootId ?? null }) }));
  const kinds = [...coreObjects, ...registered];
  return kinds.filter((k, i) => kinds.findIndex((x) => x.kind === k.kind) === i).sort((a, b) => a.order - b.order).map(({ kind, label, find }) => ({ kind, label, find }));
}
/**
 * How a stage makes and writes an object of a kind it produces (registered by the kind's module); null for
 * the flow's own kinds, which an ordinary stage Agent works on. A kind no module provides cannot start.
 */
export function objectStage(kind: string) {
  if (coreObjects.some((k) => k.kind === kind)) return null;
  const stage = extensions("flowObjectStages").find((x) => x.kind === kind);
  if (!stage) throw new HttpError(409, `${producedObjects[kind]?.label ?? objectKind(kind)?.label ?? kind}功能不可用`);
  return stage;
}
/** The stage that writes the object a stage run was made for (by the id its input keeps); a run made for a kind no module provides now cannot run. */
export function stageOfRun(input: Record<string, unknown>) {
  const stage = extensions("flowObjectStages").find((x) => typeof input[x.inputKey] === "string");
  if (stage) return { stage, id: input[stage.inputKey] as string };
  const lost = Object.values(producedObjects).find((x) => typeof input[x.inputKey] === "string");
  if (lost) throw new HttpError(409, `${lost.label}功能不可用`);
  return null;
}
export const objectKind = (kind: string): ObjectKind | undefined => {
  const def = pluginObjectKind(kind);
  return kind.includes(":") ? def ? { kind, label: def.label, find: (app, item) => findPluginObject(app, item, kind) } : undefined : flowObjects().find((x) => x.kind === kind);
};
export const findObject = async (app: App, item: Item, kind: string, opts?: Parameters<typeof findPluginObject>[3]): Promise<FlowObject | null> => kind.includes(":") ? await findPluginObject(app, item, kind, opts) : await objectKind(kind)?.find(app, item) ?? null;
