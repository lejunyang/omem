import { dayOf, workdaysFrom } from "../../../context/items/tracking/days.ts";
import { keptFacts } from "../../../context/items/tracking/signals/facts.ts";
import type { Assessed } from "../../../context/items/tracking/signals/round.ts";
import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import { parseSignals } from "../../../kernel/modules/plugins/catalog/object-facts.ts";
import { pluginObjectKind, type RegisteredObject } from "../../../kernel/modules/plugins/catalog/objects.ts";
import type { PluginAssessFacts, PluginContext, PluginObjectFacts, PluginObjectState } from "../../../kernel/modules/plugins/types.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { contextFor, objectId, objectRow, timed, workflowOf, type ObjectRow, type Reader } from "./object-read.ts";

/**
 * 让插件看看一张单子要不要提醒（docs/v2/loops/team-tracking.md 2.3）。事实是单子自己的，加上同一件事项上挂着和记着的；
 * 那件就是这次为它读的（`reader.item`），所以给出来的提醒也只算在它身上，别人挂了同一张单子看不到凭他的事实说的话。
 */
const ASSESS_MS = 5_000;
type Item = PluginAssessFacts["item"];

const stateOf = (r: ObjectRow): PluginObjectState & { facts: PluginObjectFacts } => ({
  title: r.title, status: r.status, link: r.link, fields: json(r.fields, []), ...(r.revision ? { revision: r.revision } : {}), facts: json<PluginObjectFacts>(r.facts, {}),
});
function attached(app: App, itemId: string, except: string): Item["objects"] {
  return all<ObjectRow>(app.db, "select o.* from item_materials m join flow_objects o on o.id=m.ref where m.item_id=? and m.kind='object' and o.id<>? and o.status<>'' order by m.id", itemId, except).map((r) => {
    const def = pluginObjectKind(r.kind);
    return { ...stateOf(r), kind: r.kind, label: def?.label ?? r.kind, key: r.key, statusLabel: def?.statuses[r.status] ?? r.status, final: !!def?.final.includes(r.status) };
  });
}

/** 刚读完时调用：事实和上次不一样，或者过了一天才问。结束了的不再有提醒。超时、报错只记原因，上次给的留着，下次读完再问。 */
export async function assessObject(app: App, def: RegisteredObject, key: string, reader: Reader, at: Date): Promise<void> {
  if (!def.assess || !moduleEnabled("tracking")) return;
  const id = objectId(def.kind, key), r = objectRow(app, id);
  if (!r?.status) return;
  const old = json<Assessed>(r.signals, {}), save = (next: Assessed) => run(app.db, "update flow_objects set signals=?,updated_at=? where id=?", JSON.stringify(next), at.toISOString(), id);
  const kept = keptFacts(app, reader.item.spaceId, at, reader.item.id).get(reader.item.id);
  if (!kept || def.final.includes(r.status)) return void (r.signals !== "{}" && save({}));
  const { lastProgressAt, quietDays, ...rest } = kept, state = stateOf(r), workflow = workflowOf(r), objects = attached(app, reader.item.id, id);
  const same = { ...state, key, workflow, statusSince: r.changed_at }, day = dayOf(app, at);
  const facts = sha256(JSON.stringify([same, objects, rest, lastProgressAt.slice(0, 10)]));
  if (old.item === reader.item.id && old.facts === facts && old.day === day) return;
  try {
    const ctx: PluginContext = await contextFor(app, def, reader);
    const given = await timed(() => def.assess!(ctx, {
      ...same, today: day, item: { ...rest, quietDays, objects },
      stayedDays: Object.fromEntries((state.facts.stages ?? []).flatMap((s) => (s.since ? [[s.id, workdaysFrom(app, s.since, at)]] : []))),
    }), ASSESS_MS, "给提醒");
    save({ item: reader.item.id, facts, day, list: parseSignals(given, def.signals!) });
  } catch (e) {
    save({ ...(old.item === reader.item.id ? old : { item: reader.item.id, list: [] }), facts: undefined, error: (e as Error).message });
  }
}
