import { all } from "../../../core/db.ts";
import { searchRows } from "../../search/read-process.ts";
import { registerSearchKind } from "../../search/rows/kinds.ts";
import { snippet } from "../../search/snippet.ts";

type ReqRow = { id: string; space_id: string; body: string; acceptance: string; updated_at: string; title: string };

/** 标题是它在需求树里的路径；测试点不收。 */
registerSearchKind({
  kind: "requirements",
  versions: "select id, '1:' || updated_at version from req_nodes where status = 'active' and kind <> 'test'",
  type: "requirement", label: "需求点", meaning: "需求点语义", lead: true,
  open: async (app, found, { query, keepWholeRefs }) => new Map((await searchRows<{ id: string; space_id: string; kind: string; title: string; body: string; acceptance: string }>(app, "requirements.open",
    "select id,space_id,kind,title,body,acceptance from req_nodes where status = 'active' and id in (select value from json_each(?))", JSON.stringify([...found.keys()])))
    .map(q => [q.id, { type: "requirement", id: q.id, spaceId: q.space_id, title: q.title, path: q.kind, snippet: snippet(`${q.body}\n${q.acceptance}`.trim() || q.title, query, 360, keepWholeRefs) }])),
  items: async (app, ids) => {
    const rows = await all<ReqRow>(app.db, `with recursive up(root,title,parent_id,depth) as (
        select id,title,parent_id,0 from req_nodes where status = 'active' and kind <> 'test' and id in (select value from json_each(?)) union all
        select up.root,n.title,n.parent_id,up.depth+1 from up join req_nodes n on n.id = up.parent_id where up.depth < 20
      ) select q.id,q.space_id,q.body,q.acceptance,q.updated_at,up.title from up join req_nodes q on q.id = up.root order by up.root, up.depth desc`, JSON.stringify(ids));
    const paths = new Map<string, ReqRow[]>();
    for (const r of rows) paths.set(r.id, [...(paths.get(r.id) ?? []), r]);
    return [...paths.values()].map(path => ({
      id: path[0].id, kind: "requirements", spaceId: path[0].space_id, at: path[0].updated_at, title: path.map(r => r.title).join(" / "),
      rows: [{ part: "body" as const, text: `${path[0].body}\n${path[0].acceptance}`.trim() }],
    }));
  },
});
