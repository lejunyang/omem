import { seqFlatMap } from "../../../core/seq.ts";
import { getItem } from "../../../context/items/store.ts";
import { dayOf, workdaysFrom } from "../../../context/items/tracking/days.ts";
import { keptFacts } from "../../../context/items/tracking/signals/facts.ts";
import { assessedIn, type Assessed } from "../../../context/items/tracking/signals/round.ts";
import type { App } from "../../../core/app.ts";
import { all, run, dbTurn } from "../../../core/db.ts";
import { json, sha256, stableJson } from "../../../core/util.ts";
import { parseSignals } from "../../../kernel/modules/plugins/catalog/object-facts.ts";
import { pluginObjectKind, type RegisteredObject } from "../../../kernel/modules/plugins/catalog/objects.ts";
import type { PluginAssessFacts, PluginContext, PluginObjectFacts, PluginObjectState } from "../../../kernel/modules/plugins/types.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { contextFor, objectId, objectRow, readerOf, timed, workflowOf, type ObjectRow, type Reader } from "./object-read.ts";

/**
 * 让插件看看一张单子要不要提醒（docs/v2/loops/team-tracking.md 2.3）。事实是单子自己的，加上同一件事项上挂着和记着的；
 * 凭哪件事项的事实给出来的提醒就只算在那件上，别人挂了同一张单子看不到凭他的事实说的话。
 */
const ASSESS_MS = 5_000;
type Item = PluginAssessFacts["item"];

const stateOf = (r: ObjectRow): PluginObjectState & { facts: PluginObjectFacts } => ({
  title: r.title, status: r.status, link: r.link, fields: json(r.fields, []), ...(r.revision ? { revision: r.revision } : {}), facts: json<PluginObjectFacts>(r.facts, {}),
});
async function attached(app: App, itemId: string, except: string): Promise<Item["objects"]> {
  return (await all<ObjectRow>(app.db, "select o.* from item_materials m join flow_objects o on o.id=m.ref where m.item_id=? and m.kind='object' and o.id<>? and o.status<>'' order by m.id", itemId, except)).map((r) => {
    const def = pluginObjectKind(r.kind);
    return { ...stateOf(r), kind: r.kind, label: def?.label ?? r.kind, key: r.key, statusLabel: def?.statuses[r.status] ?? r.status, final: !!def?.final.includes(r.status) };
  });
}

/**
 * 为哪几件事项问：读它的那件；它在别的事项上是自动跟上来的、又是同一个人的登录读的，也各按各的事实问一遍，一张发布单常带着好几件需求。
 */
async function readersFor(app: App, def: RegisteredObject, key: string, reader: Reader): Promise<Reader[]> {
  const others = await all<{ item_id: string }>(app.db, "select item_id from item_materials where kind='object' and ref=? and via is not null and item_id<>? order by id", objectId(def.kind, key), reader.item.id);
  return [reader, ...await seqFlatMap(others, async (o) => {
    const own = await readerOf(app, def, key, [await getItem(app, o.item_id)]);
    return own && own.userId === reader.userId && own.team?.read_by === reader.team?.read_by ? [own] : [];
  })];
}
/** 凭一件事项的事实问一次；结束了的事项没有提醒。事实和上次不一样，或者过了一天才问；超时、报错只记原因，上次给的留着，下次读完再问。 */
async function ask(app: App, def: RegisteredObject, r: ObjectRow, reader: Reader, old: Assessed | undefined, at: Date): Promise<Assessed | null> {
  const { item } = reader, kept = (await keptFacts(app, item.spaceId, at, item.id)).get(item.id);
  if (!kept) return null;
  const { lastProgressAt, quietDays, ...rest } = kept, state = stateOf(r), workflow = workflowOf(r), objects = await attached(app, item.id, r.id);
  const same = { ...state, key: r.key, workflow, statusSince: r.changed_at }, day = dayOf(app, at);
  const facts = sha256(stableJson([same, objects, rest, lastProgressAt.slice(0, 10)]));
  if (old?.facts === facts && old.day === day) return old;
  try {
    const ctx: PluginContext = await contextFor(app, def, reader);
    const given = await timed(async () => def.assess!(ctx, {
      ...same, today: day, item: { ...rest, quietDays, objects },
      stayedDays: Object.fromEntries(await seqFlatMap(state.facts.stages ?? [], async (s) => (s.since ? [[s.id, await workdaysFrom(app, s.since, at)]] : []))),
    }), ASSESS_MS, "给提醒");
    return { item: item.id, facts, day, list: parseSignals(given, def.signals!) };
  } catch (e) {
    return { ...(old ?? { item: item.id, list: [] }), facts: undefined, error: (e as Error).message };
  }
}

/** 刚读完时调用。单子结束了就不再有提醒。 */
export async function assessObject(app: App, def: RegisteredObject, key: string, reader: Reader, at: Date): Promise<void> {
  if (!def.assess || !moduleEnabled("tracking")) return;
  const id = objectId(def.kind, key), r = await objectRow(app, id);
  if (!r?.status) return;
  const old = assessedIn(r.signals), readers = def.final.includes(r.status) ? [] : await readersFor(app, def, key, reader);
  const [first, ...others] = (await Promise.all(readers.map((x) => dbTurn(() => ask(app, def, r, x, old.find((a) => a.item === x.item.id), at))))).filter((a) => a !== null);
  const next = JSON.stringify(first ? { ...first, ...(others.length ? { others } : {}) } : {});
  if (next !== r.signals) await run(app.db, "update flow_objects set signals=?,updated_at=? where id=?", next, at.toISOString(), id);
}
