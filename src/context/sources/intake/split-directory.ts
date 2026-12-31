import type { App } from "../../../core/app.ts";
import { all, dbTurn, one } from "../../../core/db.ts";
import { seqFilter } from "../../../core/seq.ts";
import { businessSpace, createSpace, findSpace, getSpace } from "../../../core/spaces.ts";
import { HttpError, sha256, slugify } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { catalogChanged } from "../catalog.ts";
import { moveSource } from "./archive.ts";
import { kbDocuments, kbHome, pinned, setDirHome } from "./kb-home.ts";

type Input = { parent: string; token: string; name: string; preview?: string };

/** Only this branch, up to (but excluding) any separately assigned descendants. */
async function plan(app: App, { parent, token, name }: Input) {
  const space = await getSpace(app, parent);
  if (!businessSpace(space)) throw new HttpError(400, "请从业务空间的知识库目录拆分");
  const id = slugify(name);
  if (!name.trim() || id.startsWith("_") || id === "." || id === "..") throw new HttpError(400, "请换一个子空间名称");
  if (await findSpace(app, id)) throw new HttpError(409, "空间已存在，请换个名称，或在目录的“放在”里选择已有空间");
  const root = await one<{ wiki_space_id: string; title: string; has_child: number }>(app.db,
    "select wiki_space_id,title,has_child from wiki_nodes where token = ?", token);
  if (!root?.wiki_space_id) throw new HttpError(404, "没有找到这个知识库目录");
  const kb = root.wiki_space_id;
  const home = await kbHome(app, { wikiSpaceId: kb, wikiNodeToken: token });
  if (home && home.space !== parent) throw new HttpError(409, "目录已归到其他空间，请在所属空间拆分");
  // Walk indexed child links. Stop at an assignment even when it names the same space.
  const nodes = await all<{ token: string; assigned: string | null }>(app.db,
    `with recursive branch(token,assigned) as (
       select n.token,h.space_id from wiki_nodes n left join wiki_node_homes h on h.token=n.token
        where n.parent_token=? and n.wiki_space_id=?
       union
       select n.token,h.space_id from branch b join wiki_nodes n on n.parent_token=b.token
         left join wiki_node_homes h on h.token=n.token where b.assigned is null and n.wiki_space_id=?
     ) select token,assigned from branch`, token, kb, kb);
  if (!root.has_child && !nodes.length) throw new HttpError(400, "请选择有子页面的目录");
  const assigned = nodes.filter(n => n.assigned).length;
  const branch = new Set([token, ...nodes.filter(n => !n.assigned).map(n => n.token)]);
  const docs = await seqFilter(await kbDocuments(app, kb, parent), async d => {
    if (d.node && branch.has(d.node)) return true;
    // A linked page can arrive before the directory listing. A known node wins over stale metadata.
    if (!d.parent || !branch.has(d.parent)) return false;
    return !d.node || !await one(app.db, "select 1 from wiki_nodes where token=?", d.node);
  });
  if (!home && !docs.length) throw new HttpError(409, "当前空间没有这个目录的材料");
  const move = docs.filter(d => d.visibility !== "private" && !pinned(d.mode ? { mode: d.mode, reason: d.reason ?? "" } : null))
    .sort((a, b) => a.id.localeCompare(b.id));
  const refs = JSON.stringify(move.map(d => d.id));
  const cites = move.length ? await one<{ pages: number; answers: number; memories: number }>(app.db,
    `select (select count(distinct page_id) from page_cites where source_id in (select value from json_each(?))) pages,
            (select count(distinct ref) from source_cites where kind='answer' and source_id in (select value from json_each(?))) answers,
            (select count(distinct a.holder) from cite_anchors a join memories m on m.id=substr(a.holder,5)
              where a.source_id in (select value from json_each(?)) and a.holder like 'mem:%' and m.status='active') memories`, refs, refs, refs) : null;
  const report = { id, name, parent, folder: root.title, move: move.length, keep: docs.length - move.length, assigned,
    pages: cites?.pages ?? 0, answers: cites?.answers ?? 0, memories: cites?.memories ?? 0, sample: move.slice(0, 8).map(d => d.title) };
  const preview = sha256(JSON.stringify([kb, token, home?.dir, report, [...branch].sort(), move.map(d => [d.id, d.hash])]));
  return { move, report: { ...report, preview } };
}

/** A preview never writes. Check the exact selection again before creating the space and filing the directory. */
export async function splitDirectory(app: App, input: Input, actor: string) {
  await requireHostAccount(app, actor);
  if (!input.preview) return { ...(await plan(app, input)).report, applied: false };
  return dbTurn(async () => {
    const { move, report } = await plan(app, input);
    if (input.preview !== report.preview) throw new HttpError(409, "目录或材料发生了变化，请重新预览");
    const { parent, token, name } = input;
    await createSpace(app, { name, kind: "project", parentId: parent }, async id => {
      await setDirHome(app, token, id, actor);
      for (const d of move) await moveSource(app, d.id, id, "从知识库目录拆出子空间", "binding", undefined, d.hash);
      await audit(app, actor, "space.split", id, { parent, token, moved: move.length, kept: report.keep });
    });
    for (const space of [parent, report.id]) await catalogChanged(app, space);
    return { ...report, applied: true };
  });
}
