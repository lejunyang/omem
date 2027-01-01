/** 栏目里现查的人物、群聊画像和一个目录下的材料（kernel/modules/content-lists.ts）。 */
import { all } from "../../core/db.ts";
import { hiddenSourceIdsFor, spacesWithCapabilityFor } from "../../kernel/identity/visibility/readers.ts";
import { closedClassOf } from "../../kernel/modules/context-classes.ts";
import { changedSince, registerContentList, titleMatcher, type ContentList } from "../../kernel/modules/content-lists.ts";
import { recordHref } from "../shared/addresses/record.ts";
import { catalog, sourcesUnder } from "./catalog.ts";
import { effectiveLevel } from "./intake/attention.ts";
import { spaceProfileRecords } from "./profiles.ts";

type Input = Parameters<ContentList["list"]>[0];
const blocked = async ({ app, readers, space }: Input) => {
  const allowed = await spacesWithCapabilityFor(app, readers, "sources.view");
  return !!allowed && !allowed.includes(space);
};
const latest = (a: { updatedAt: string }, b: { updatedAt: string }) => a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;

export function registerSourceContents() {
  registerContentList("people", {
    label: "人物和群聊", tools: ["read_profile"], tree: { folder: "~profiles", title: "实时画像" },
    async list(input) {
      if (await blocked(input)) return null;
      const { app, readers, space, where, limit } = input, matches = titleMatcher(where), since = changedSince(where);
      const rows = (await spaceProfileRecords(app, readers, [space]))
        .map(({ id, subject, type, title, facts }) => ({ ref: facts[0] ? "pf:" + facts[0].id : id, subject, title, note: type === "chat" ? "群聊" : "人物",
          updatedAt: facts.reduce((at, f) => f.updatedAt > at ? f.updatedAt : at, "") }))
        .filter(p => p.updatedAt >= since && matches(p.title)).sort(latest).slice(0, limit)
        .map(({ subject, ...p }) => ({ ...p, href: recordHref(space, "profiles", p.title, subject) }));
      return { rows };
    },
  });
  registerContentList("sources", {
    label: "材料", tools: ["list_sources", "read_source"],
    under: { help: "材料目录里的节点，用 list_sources 查，如 dir:制度/退款", needed: true },
    async list(input) {
      if (await blocked(input)) return null;
      const { app, readers, space, where, limit } = input, matches = titleMatcher(where), since = changedSince(where);
      const tree = await catalog(app, space), hidden = await hiddenSourceIdsFor(app, readers, space);
      const rows = sourcesUnder(tree, where.under!).flatMap(id => tree.rows.get(id) ?? []).filter(r => !hidden?.has(r.id) && !closedClassOf("sources", r)
        && effectiveLevel(r).level !== "ignore" && r.updated_at >= since && matches(r.title || r.uri)).map(r => ({ id: r.id, title: r.title || r.uri, updatedAt: r.updated_at })).sort(latest);
      const folder = tree.nodes.get(where.under!), own = folder?.sourceId;
      // 收回、擦除中的和注明不能用的，材料目录里还在。
      const open = new Set((await all<{ id: string }>(app.db, `select id from sources where id in (select value from json_each(?)) and deleted_at is null
        and not exists (select 1 from erasure_items e where e.kind='source' and e.ref=sources.id and e.state in ('rewrite','masked','hidden'))
        and not exists (select 1 from source_notes n where n.source_id=sources.id and n.line_start is null and n.kind in ('exclude','wrong')
          and n.stale_at is null and n.status != 'rejected' and (n.by = 'owner' or n.status = 'confirmed'))`, JSON.stringify([...rows.map(r => r.id), ...(own ? [own] : [])]))).map(r => r.id));
      // 目录本身是一篇看不到的文档时，名字也不说。
      const under = folder && (!own || open.has(own) && !hidden?.has(own)) ? folder.title : undefined;
      return { rows: rows.filter(r => open.has(r.id)).slice(0, limit).map(r => ({ ref: "src:" + r.id, title: r.title, updatedAt: r.updatedAt })), ...(under && { under }) };
    },
  });
}
