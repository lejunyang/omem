import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { fullKind, objectId, pluginObjectKind } from "../../../kernel/modules/plugins/catalog/objects.ts";
import type { PluginObjectFacts } from "../../../kernel/modules/plugins/types.ts";

/**
 * 单子关联的单子跟着挂到同一件事项上（docs/v2/loops/team-tracking.md 2.7）：从有人挂的那几张起，顺着插件声明的 `follows` 往下
 * 走两层（需求单 → 开发单 → 发布单）。没声明的方向不走，走过的种类不回头，所以发布单里的别的需求单不会跟进来。
 * 挂和撤在 loops/flows/plugins/object-links.ts。
 */
export const MAX_LINKED = 20, LINK_LEVELS = 2;
export type OnItem = {
  id: string; kind: string; title: string; links: NonNullable<PluginObjectFacts["links"]>;
  /** 跟着哪张来的；有人挂的、订阅带来的、替人建的是空的。 */
  via: string | null;
};
export type Linked = { id: string; kind: string; key: string; title: string; url: string; via: string };

/** 一件事项上挂着的单子，先挂的在前。 */
export const objectsOn = async (app: App, itemId: string) => (await all<Omit<OnItem, "links"> & { facts: string }>(app.db,
  "select o.id,o.kind,o.title,o.facts,m.via from item_materials m join flow_objects o on o.id=m.ref where m.item_id=? and m.kind='object' order by m.id", itemId))
  .map(({ facts, ...o }): OnItem => ({ ...o, links: json<PluginObjectFacts>(facts, {}).links ?? [] }));

/** 该跟着挂上的全部，近的在前；还没读过的那张，它下面的要等读到才知道。有人摘掉过的不算。 */
export async function linkedTo(app: App, itemId: string, on: OnItem[]): Promise<Linked[]> {
  const skipped = new Set((await all<{ object_id: string }>(app.db, "select object_id from item_object_skips where item_id=?", itemId)).map(r => r.object_id));
  const there = new Map(on.map(o => [o.id, o])), found = new Map<string, Linked>();
  let level = on.filter(o => !o.via).map(o => ({ o, path: [o.kind] }));
  for (let n = 0; n < LINK_LEVELS; n++) {
    const next: typeof level = [];
    for (const { o, path } of level) for (const l of o.links) {
      const kind = fullKind(o.kind, l.kind), id = objectId(kind, l.key), had = there.get(id), def = pluginObjectKind(o.kind);
      if (path.includes(kind) || skipped.has(id) || found.has(id) || had && !had.via) continue;
      // 插件停用着的时候不增不减：原来跟着它来的留着，新的等启用以后再说。
      if (def ? !def.follows!.includes(kind) : had?.via !== o.id) continue;
      if (!had && !pluginObjectKind(kind)) continue;
      found.set(id, { id, kind, key: l.key, title: l.title ?? l.key, url: l.url ?? "", via: o.id });
      if (had) next.push({ o: had, path: [...path, kind] });
    }
    level = next;
  }
  return [...found.values()];
}

/** 到了上限还没跟的，算在它是跟着的那张单子上：编号 → 几张。 */
export async function leftOut(app: App, itemId: string, on: OnItem[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (on.filter(o => o.via).length < MAX_LINKED) return out;
  for (const l of await linkedTo(app, itemId, on)) if (!on.some(o => o.id === l.id)) out.set(l.via, (out.get(l.via) ?? 0) + 1);
  return out;
}
