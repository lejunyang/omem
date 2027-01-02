import { all } from "../../../core/db.ts";
import { type OpenHit, registerSearchKind } from "../../search/rows/kinds.ts";
import { asksSaid } from "../../search/rows/words.ts";
import { pointable } from "./links.ts";
import { productTerms } from "./store.ts";

const inJson = "in (select value from json_each(?))";

/** 产出写明要回答的问题和范围，当作那份材料的问法。正文照材料找，这里只多一条找到它的路。 */
registerSearchKind({
  kind: "sources", names: ["work", "sources"],
  // 从产出连到材料：反过来 SQLite 会把所有材料过一遍。
  versions: `select p.source_id id, '1:' || s.space_id || ':' || p.writes || ':' || p.last_at version from work_products p cross join sources s
    where s.id = p.source_id and s.hash = p.source_hash and p.manifest is not null and s.kind = 'work' and s.deleted_at is null`,
  type: "chunk", label: "产出用途", meaning: "产出用途",
  open: async (app, found, ctx) => {
    const ids = await pointable(app, await all(app.db, `select id,meta,visibility from sources where deleted_at is null and id ${inJson}`, JSON.stringify([...found.keys()])));
    const fresh = [...ids].filter(id => !ctx.shown(id));
    const first = fresh.length ? await all<{ id: number; source_id: string }>(app.db, `select id,source_id from chunks where ord = 0 and source_id ${inJson}`, JSON.stringify(fresh)) : [];
    const passages = await ctx.passages(first.map(c => c.id)), said = await asksSaid(app, "sources", found, ctx.query), out = new Map<string, OpenHit>();
    const give = (id: string, hit?: OpenHit) => { if (hit) out.set(id, { ...hit, ...(said.has(id) ? { matchedAsk: said.get(id) } : {}) }); };
    for (const id of ids) give(id, ctx.shown(id));
    for (const c of first) give(c.source_id, passages.get(c.id));
    return out;
  },
  // 标题不写：标题里的字已经随片段收过一次。
  items: async (app, ids) => (await productTerms(app, ids)).map(({ asks, ...p }) => ({ ...p, kind: "sources", title: "", rows: asks.map(text => ({ part: "ask", text })) })),
});
