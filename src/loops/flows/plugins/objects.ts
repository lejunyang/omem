import { seqFilter, seqMap } from "../../../core/seq.ts";
import { itemAccess, requireItem } from "../../../context/items/access.ts";
import type { App } from "../../../core/app.ts";
import { all, run, dbTurn, dbStart, dbAfter } from "../../../core/db.ts";
import { accessibleSpaces, OWNER } from "../../../core/users.ts";
import { HttpError, json, localStamp, now } from "../../../core/util.ts";
import { addItemEvent, getItem, isClosed, type Item } from "../../../context/items/store.ts";
import { leftOut, LINK_LEVELS, objectsOn } from "../../../context/items/tracking/linked.ts";
import { pluginObjectKind, pluginObjectKinds, type RegisteredObject } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { toolAllowed } from "../../../kernel/identity/tools.ts";
import type { PluginObjectAction } from "../../../kernel/modules/plugins/types.ts";
import type { FlowObject } from "../objects.ts";
import { assessObject } from "./object-assess.ts";
import { followLinks, objectRemoved } from "./object-links.ts";
import { linkedItems, objectId, objectRow, readBatch, readerOf, readObject, retry, timed, type Change, type ObjectRow, type Reader, type ReadResult } from "./object-read.ts";

export { linkedItems, objectId, objectRemoved, objectRow, timed, type ObjectRow };
type Row = ObjectRow;
/** `readAt`: the last read that worked; `unreadable`: it cannot be read now, what is shown is from then. `actions`: the buttons for its current status that this person can press (acting on the item, and allowed the tool; empty otherwise). */
export type ObjectView = { id: string; kind: string; label: string; title: string; status: string; statusLabel: string; final: boolean; link: string; fields: { label: string; value: string }[]; checkedAt: string | null; readAt: string | null; unreadable: boolean; changedAt: string; error: string | null; disabled: boolean; actions: { id: string; label: string; confirm?: string }[] };
const row = objectRow;
/** The actions a kind offers for this status. */
export const actionsFor = (def: RegisteredObject | undefined, status: string): PluginObjectAction[] => (def?.actions ?? []).filter((a) => !a.statuses || a.statuses.includes(status));
/** `presser`: whom the buttons are for, someone who may act on the item. */
const view = async (app: App, r: Row, presser?: string): Promise<ObjectView> => {
  const def = pluginObjectKind(r.kind);
  return {
    id: r.id, kind: r.kind, label: def?.label ?? r.kind, title: r.title, status: r.status, statusLabel: r.status ? def?.statuses[r.status] ?? r.status : "还没读到", final: def?.final.includes(r.status) ?? false, link: r.link, fields: json(r.fields, []), checkedAt: r.checked_at, readAt: r.read_at, unreadable: !!r.unreadable_at, changedAt: r.changed_at, error: r.error, disabled: !def,
    actions: presser ? (await seqFilter(actionsFor(def, r.status), (a) => toolAllowed(app, presser, a.tool))).map((a) => ({ id: a.id, label: a.label, ...(a.confirm ? { confirm: a.confirm } : {}) })) : [],
  };
};
export const objectView = async (app: App, id: string, presser?: string) => { const r = await row(app, id); return r ? await view(app, r, presser) : null; };
export async function assertObjectItem(app: App, itemId: string, userId: string, write = false) {
  return requireItem(app, itemId, userId, write ? "write" : "read");
}
/** `follows`: the ticket it came along with, by itself; none when someone put it here. `leftOut`: how many of its related tickets are not followed, when the item has as many as it may. */
export type ItemObjectView = ObjectView & { follows?: { id: string; label: string; title: string }; leftOut?: number };
export async function itemObjects(app: App, itemId: string, userId: string): Promise<ItemObjectView[]> {
  const item = await assertObjectItem(app, itemId, userId);
  const presser = await itemAccess(app, userId, item, "write") ? userId : undefined, on = await objectsOn(app, itemId), out = await leftOut(app, itemId, on);
  // 有人挂的在前，后挂的在前；自动跟上的接在后面。
  return seqMap([...on.filter((o) => !o.via).reverse(), ...on.filter((o) => o.via)], async (o) => {
    const from = on.find((x) => x.id === o.via), more = out.get(o.id);
    return { ...await view(app, (await row(app, o.id))!, presser), ...(from ? { follows: { id: from.id, label: pluginObjectKind(from.kind)?.label ?? "单子", title: from.title } } : {}), ...(more ? { leftOut: more } : {}) };
  });
}
/**
 * 事项上这一种单子，后挂的在前。有人挂上的（含订阅带来的、替人建的）就只看它们；都是自动跟上来的，几张要一起看（`together`）。
 */
export async function objectsOfKind(app: App, itemId: string, kind: string) {
  const rows = await all<Row & { via: string | null }>(app.db, "select o.*,m.via from item_materials m join flow_objects o on o.id=m.ref where m.item_id=? and m.kind='object' and o.kind=? order by m.id desc", itemId, kind);
  const picked = rows.filter((r) => !r.via);
  return { rows: picked.length ? picked : rows, together: !picked.length };
}
/**
 * The item's object of this kind: with `statuses`, one in them changed after `after`; `updated` among
 * them also takes one whose revision moved after `updatedAfter` (marked `updated`). Without `statuses` the
 * latest linked. Several that omem followed by itself count together: all of them have to get there (`statuses`,
 * else `goal`, else ended), except those that ended elsewhere; until then it is the one still behind.
 */
export async function findPluginObject(app: App, item: Item, kind: string, opts?: { statuses?: string[]; after?: string; updatedAfter?: string; goal?: string[] }): Promise<FlowObject | null> {
  const revised = (r: Row) => !!opts?.statuses?.includes("updated") && !!opts.updatedAfter && !!r.revised_at && r.revised_at > opts.updatedAfter;
  const { rows, together } = await objectsOfKind(app, item.id, kind);
  let r: Row | undefined;
  if (!together) r = rows.find((r) => (!opts?.statuses || opts.statuses.includes(r.status)) && (!opts?.after || r.changed_at > opts.after) || revised(r));
  else {
    const goal = opts?.statuses ?? opts?.goal, ended = (r: Row) => !!pluginObjectKind(kind)?.final.includes(r.status), there = (r: Row) => (goal ? goal.includes(r.status) : ended(r));
    const behind = rows.findLast((r) => !there(r) && !ended(r)), last = rows.filter(there).sort((a, b) => b.changed_at.localeCompare(a.changed_at))[0];
    r = opts?.statuses ? rows.find(revised) ?? (!behind && (!opts.after || last?.changed_at > opts.after) ? last : undefined) : behind ?? last ?? rows[0];
  }
  if (!r) return null;
  const v = await view(app, r);
  return { ref: `object:${r.id}`, title: v.title, status: v.status, statusLabel: v.statusLabel, fields: v.fields, link: v.link, done: !v.disabled && v.final, disabled: v.disabled, changedAt: v.changedAt, ...(revised(r) ? { updated: true } : {}) };
}
export async function objectMaterialBrief(app: App, id: string) {
  const r = await row(app, id);
  if (!r) return "对象不存在";
  const v = await view(app, r);
  // What can be done to it now, as the tool an agent would call (the same one as the button).
  const can = v.disabled ? [] : actionsFor(pluginObjectKind(r.kind), r.status).map((a) => `${a.label}（工具 ${a.tool}，${a.arg ?? "key"}=${r.key}）`);
  const fields = v.fields.map((f) => `${f.label} ${f.value}`).join("、");
  return `${v.label}：${v.title}（${v.statusLabel}）${v.link}${v.disabled ? "（来源已停用）" : v.unreadable && v.readAt ? `（现在读不到，这是 ${localStamp(v.readAt, app.config.timezone)} 读到的）` : ""}${fields ? `；${fields}` : ""}${can.length ? `；可做：${can.join("、")}` : ""}；依据写 object:${r.id}`;
}

/** State changes and attachments share a per-object lock, including explicit concurrent requests. */
const locks = new WeakMap<App, Map<string, Promise<unknown>>>();
function serial<T>(app: App, id: string, fn: () => Promise<T>) {
  let map = locks.get(app); if (!map) locks.set(app, map = new Map());
  const next = (map.get(id) ?? Promise.resolve()).catch(() => {}).then(() => dbAfter(() => fn()));
  map.set(id, next);
  void next.finally(() => { if (map!.get(id) === next) map!.delete(id); }).catch(() => {});
  return next;
}
async function wake(app: App, ids: string[]) {
  const { advance } = await import("../engine.ts");
  for (const id of new Set(ids)) await advance(app, id, "关联对象变化");
}
/** After a read outside the object lock: the linked items' flows move on, and the rules hear of a change. */
async function settle(app: App, r: ReadResult, extra: string[] = []) {
  await wake(app, [...r.changedItems, ...extra]);
  if (r.change) {
    if (!r.change.updated) await (await import("../requests/finish.ts")).noteShipped(app, r.id, r.change.to);
    await objectRuleEvent(app, r.id, r.change);
    await (await import("../../coding/review/review-sync.ts")).refreshThreads(app, { object: r.id });
  }
}

/**
 * The rule event of a state change (docs/v2/loops/rules.md, “对象状态变化”): only for the items linked to it
 * in spaces the rules' owner can read. A change no such item sees reaches no rule.
 */
async function objectRuleEvent(app: App, id: string, change: Change) {
  try {
    const r = await row(app, id), def = r ? pluginObjectKind(r.kind) : undefined;
    if (!r || !def) return;
    const readable = await accessibleSpaces(app, OWNER);
    // 自动跟上的第一次读到，不是有新单子进来。
    const news = change.first ? (await all<{ item_id: string }>(app.db, "select item_id from item_materials where kind='object' and ref=? and via is null", id)).map((x) => x.item_id) : await linkedItems(app, id);
    const linked = await seqMap(news, (x) => getItem(app, x)), items = linked.filter((i) => !readable || readable.includes(i.spaceId));
    const { dispatchOwnRules, dispatchRuleEvent } = await import("../../rules/engine.ts");
    const event = (items: Item[]): Parameters<typeof dispatchRuleEvent>[1] => ({
      key: `object:${id}:${change.updated ? "updated" : change.first ? "new" : change.to}:${change.at}`,
      kind: "object",
      at: change.at,
      object: { id, kind: r.kind, label: def.label, title: r.title, change: change.updated ? "updated" : change.first ? "new" : "status", ...(change.note ? { note: change.note } : {}), from: change.from, fromLabel: change.first ? "" : def.statuses[change.from] ?? change.from, to: change.to, toLabel: def.statuses[change.to] ?? change.to, link: r.link, items: items.map((i) => ({ id: i.id, title: i.title, space: i.spaceId })), space: items[0].spaceId },
      via: "object",
    });
    if (items.length) await dispatchRuleEvent(app, event(items));
    // 每个人自己的规则另按各人看得到的事项裁（rules/members/sight.ts）。
    if (linked.length) await dbStart(() => dispatchOwnRules(app, [event(linked)]));
  } catch (e) {
    console.warn(`[omem] 对象状态变化没有交给规则：${(e as Error).message}`);
  }
}

/** 提醒总按轮询会用的那件事项的事实给：别人临时读一次、另挂到一件上，不会换成凭他那件给的。 */
async function assessNow(app: App, def: RegisteredObject, key: string) {
  const reader = await readerOf(app, def, key, (await seqMap(await linkedItems(app, objectId(def.kind, key)), (id) => getItem(app, id))).filter((i) => !isClosed(i.status)));
  if (reader) await assessObject(app, def, key, reader, new Date());
}

export async function attachObject(app: App, itemId: string, url: string, userId: string, by: "user" | "agent" = "user") {
  await assertObjectItem(app, itemId, userId, true);
  if (typeof url !== "string" || !url.trim() || url.length > 4000) throw new HttpError(400, "请给对象的链接");
  for (const def of pluginObjectKinds()) {
    const key = await timed(() => def.match(url.trim()));
    if (!key) continue;
    if (typeof key !== "string" || key.length > 4000) throw new HttpError(400, "对象的键格式不对");
    const result = await serial(app, `${def.kind}:${key}`, async () => {
      const reader = await readerOf(app, def, key, [await assertObjectItem(app, itemId, userId, true)]);
      if (!reader) throw new HttpError(409, "带来这件事项的来源已经暂停，现在读不了");
      const r = await readObject(app, def, key, reader, new Date());
      await assertObjectItem(app, itemId, userId, true);
      const o = (await row(app, r.id))!;
      // 本来是自动跟上的，有人自己挂了就算他挂的。
      const added = (await run(app.db, "insert or ignore into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'object',?,?,'{}',?,?)", itemId, r.id, o.title, by, now())).changes
        || (await run(app.db, "update item_materials set via=null,added_by=? where item_id=? and kind='object' and ref=? and via is not null", by, itemId, r.id)).changes;
      if (added) await followLinks(app, itemId);
      if (added) await addItemEvent(app, itemId, "updated", `关联${def.label}《${o.title}》 ${o.link}`, by);
      await assessNow(app, def, key);
      return r;
    });
    await settle(app, result, [itemId]);
    return view(app, (await row(app, result.id))!, userId);
  }
  throw new HttpError(400, "没有哪种对象认识这个链接；请先启用对应的插件");
}
/** 刚替他建好、已经挂上的单子，用他自己的登录回读一次。读不到记在对象上，以后照常轮询。 */
export async function readMade(app: App, itemId: string, id: string) {
  const r = (await row(app, id))!, def = pluginObjectKind(r.kind);
  try {
    if (!def) throw new Error("来源已停用");
    const result = await serial(app, lockOf(r), async () => {
      const read = await readObject(app, def, r.key, (await readerOf(app, def, r.key, [await getItem(app, itemId)]))!, new Date());
      await assessNow(app, def, r.key);
      return read;
    });
    await settle(app, result, [itemId]);
    return true;
  } catch {
    await wake(app, [itemId]);
    return false;
  }
}
export async function detachObject(app: App, itemId: string, id: string, userId: string) {
  await assertObjectItem(app, itemId, userId, true);
  const removed = (await run(app.db, "delete from item_materials where item_id=? and kind='object' and ref=?", itemId, id)).changes > 0;
  if (removed) {
    await addItemEvent(app, itemId, "updated", `解除对象关联：${(await row(app, id))?.title ?? id}`, "user");
    await objectRemoved(app, itemId, id);
  }
  return { removed };
}

/**
 * Read an object again now (after an action on it), as its linked open item in a writable space —
 * `prefer` first (the item whose button was pressed). False when there is none to read it as, or the
 * read failed (kept on the object as its error, the way polling keeps it).
 */
export async function refreshObject(app: App, id: string, prefer?: string, opts?: { linkedItemOnly?: boolean }): Promise<boolean> {
  const r = await row(app, id), def = r ? pluginObjectKind(r.kind) : undefined;
  if (!r || !def) return false;
  const items = (await seqMap(await linkedItems(app, id), (x) => getItem(app, x))).filter((i) => !isClosed(i.status));
  const asked = items.filter((i) => i.id === prefer);
  const reader = await readerOf(app, def, r.key, asked) ?? (opts?.linkedItemOnly ? null : await readerOf(app, def, r.key, items));
  if (!reader) return false;
  try {
    const result = await serial(app, `${r.kind}:${r.key}`, async () => {
      if (pluginObjectKind(r.kind) !== def) return null;
      const read = await readObject(app, def, r.key, reader, new Date());
      await assessNow(app, def, r.key);
      return read;
    });
    if (!result) return false;
    await settle(app, result);
    if (!result.change) await (await import("../../coding/review/review-sync.ts")).refreshThreads(app, { object: id });
    return true;
  } catch {
    return false;
  }
}

/**
 * A callback said this object changed (plugins/hooks.ts): read it now, if omem follows it (a row an
 * open item links to). False when it is unknown or there is no item to read it as.
 */
export const objectKnown = async (app: App, kind: string, key: string) => !!await row(app, objectId(kind, key));
export async function refreshObjectByKey(app: App, kind: string, key: string) {
  const id = objectId(kind, key);
  return !!await row(app, id) && refreshObject(app, id);
}

/**
 * 一个空间一轮最多读这么多个，别的空间不用等它；读不完的下一轮接着，最久没读的在前。有人挂的先读，自动跟上的至少留 `LINKED_SHARE`
 * 个名额，不会一直轮不到。
 */
const PER_SPACE = 200, LINKED_SHARE = 50, BATCH = 50;
/** 事项刚结束时对象可能还差最后一步（上线、合并）：结束后再读到一次为止，最多补这几天。 */
const AFTER_CLOSED_MS = 7 * 86_400_000;

const lockOf = (r: Row) => `${r.kind}:${r.key}`;
const due = (def: RegisteredObject | undefined, r: Row, at: Date): def is RegisteredObject =>
  !!def && !def.final.includes(r.status) && !(r.checked_at && at.getTime() - Date.parse(r.checked_at) < def.poll!.minutes * 60000);

type Job = { row: Row; def: RegisteredObject; reader: Reader };
async function readJobs(app: App, jobs: Job[], at: Date) {
  const batches = new Map<string, Job[]>();
  for (const j of jobs) {
    // 能成批读的，同一种对象、同一个身份放一起；其余一个一批。
    const key = j.def.readMany ? JSON.stringify([j.def.kind, j.reader.userId, j.reader.team?.id ?? ""]) : j.row.id;
    batches.set(key, [...(batches.get(key) ?? []), j]);
  }
  // 提醒边读边问，最后一起等：插件一直不回时只耽误这一轮的末尾，不挡后面的单子读。
  const asked: Promise<void>[] = [];
  for (const list of batches.values()) for (let n = 0; n < list.length; n += BATCH) {
    const { def, reader, row: r } = list[n];
    // 一批读的登录是同一个，各自为哪件事项读不一样。
    const assess = (j: Job) => asked.push(dbTurn(() => assessObject(app, def, j.row.key, j.reader, at)).catch((e) => console.warn(`[omem] ${def.label}的提醒没有问成`, e)));
    try {
      if (def.readMany) {
        const rows = list.slice(n, n + BATCH).map((j) => j.row);
        for (const result of await readBatch(app, def, rows, reader, at, (x, fn) => serial(app, lockOf(x), fn))) {
          assess(list.find((j) => j.row.id === result.id)!);
          await settle(app, result);
        }
        continue;
      }
      const result = await serial(app, lockOf(r), async () => {
        const fresh = await row(app, r.id);
        return fresh && pluginObjectKind(r.kind) === def && due(def, fresh, at) ? readObject(app, def, r.key, reader, at) : null;
      });
      if (result) assess(list[n]), await settle(app, result);
    } catch { /* Each object's error is retained; the next one still gets checked. */ }
  }
  await Promise.all(asked);
}

const polling = new WeakMap<App, Promise<void>>();
/** 读一遍到期的；`used` 是这一轮各空间已经读了几个。返回读没读。 */
async function pollDue(app: App, at: Date, used: Map<string, number>) {
  const since = new Date(at.getTime() - AFTER_CLOSED_MS).toISOString();
  const candidates = await all<Row & { placed: number }>(app.db, `select o.*,exists(select 1 from item_materials p where p.kind='object' and p.ref=o.id and p.via is null) placed from flow_objects o where exists(select 1 from item_materials m join items i on i.id=m.item_id
    where m.kind='object' and m.ref=o.id and (i.status not in ('done','cancelled','expired') or i.closed_at>coalesce(o.read_at,'') and i.closed_at>?)) order by coalesce(o.checked_at,''),o.id`, since);
  const spaces = new Map<string, { placed: Job[]; linked: Job[] }>();
  for (const { placed, ...r } of candidates) {
    const def = pluginObjectKind(r.kind);
    if (!due(def, r, at) || (await retry(app, r.id)).next > at.getTime()) continue;
    const items = (await seqMap(await linkedItems(app, r.id), (id) => getItem(app, id))).filter((i) => !isClosed(i.status) || !!i.closedAt && i.closedAt > since);
    const reader = await readerOf(app, def, r.key, items);
    if (!reader) continue;
    const jobs = spaces.get(reader.spaceId) ?? { placed: [], linked: [] };
    spaces.set(reader.spaceId, jobs);
    (placed ? jobs.placed : jobs.linked).push({ row: r, def, reader });
  }
  const rounds = [...spaces].map(([space, { placed, linked }]) => {
    const left = PER_SPACE - (used.get(space) ?? 0), first = placed.slice(0, Math.max(0, left - Math.min(linked.length, LINKED_SHARE)));
    const jobs = [...first, ...linked.slice(0, left - first.length)];
    used.set(space, PER_SPACE - left + jobs.length);
    return jobs;
  });
  await Promise.all(rounds.map((jobs) => dbTurn(() => readJobs(app, jobs, at))));
  return rounds.some((jobs) => jobs.length);
}
/**
 * 定时 object-poll（module.ts）：读到期的对象，各种对象按自己的间隔；到终态、没有事项在跟的不读。读完需求单才知道它关联了哪几张，
 * 刚挂上的同一轮接着读。
 */
export function pollObjects(app: App, at = new Date()): Promise<void> {
  const active = polling.get(app); if (active) return active;
  const p = dbTurn(async () => {
    const used = new Map<string, number>();
    for (let n = 0; n <= LINK_LEVELS; n++) if (!await pollDue(app, at, used)) break;
  }).finally(() => { if (polling.get(app) === p) polling.delete(app); });
  polling.set(app, p);
  return p;
}
