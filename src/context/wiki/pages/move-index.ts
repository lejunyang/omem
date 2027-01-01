import type { App } from "../../../core/app.ts";
import { all, run, stmt } from "../../../core/db.ts";
import { HttpError, newId, now, sha256 } from "../../../core/util.ts";
import { textIndex } from "../../search/text-index.ts";
import { forgetPageVectors } from "../../search/vectors/page-vectors.ts";
import { aliasesOf, indexPageLinks, indexPageText, parsePage, serializePage } from "./storage.ts";
import { pageConflict } from "./revision.ts";
import { followPendingMerges } from "./merge-paths.ts";

type Move = { from: string; to: string };
export type EditedPage = Move & { space: string; hash: string; text: string };

/** 引用已经核对过，保留当时的材料编号、分享入口、行段、哈希和锚。记录正文、运行和评测快照不动。 */
async function rename(app: App, space: string, from: string, to: string) {
  const db = app.db, before = space + "/" + from, after = space + "/" + to;
  const refs = ["page:" + after, "page:" + before];
  await run(db, "update pages set id=?, slug=? where id=?", after, to, before);
  await run(db, "update page_cites set page_id=? where page_id=?", after, before);
  await run(db, "update cite_anchors set holder=? where holder=?", ...refs);
  await run(db, "update ask_vectors set target_id=? where target_type='page' and target_id=?", after, before);
  await run(db, "update erasure_items set ref=? where kind='page' and ref=?", after, before);
  await run(db, "update search_seen set ref=? where ref=?", ...refs);
  await run(db, "update distill_nominations set target=? where target=?", ...refs);
  await run(db, "update distill_rechecks set target=? where target=?", ...refs);
  await run(db, "update wiki_questions set page=? where space_id=? and page=?", to, space, from);
  await run(db, "update quality_audits set target=? where category='page' and space_id=? and target=?", to, space, from);
  await run(db, "update page_writes set slug=? where space_id=? and slug=?", to, space, from);
  await run(db, "update page_corrections set slug=? where space_id=? and slug=?", to, space, from);
  await run(db, "update page_reads set slug=? where space_id=? and slug=?", to, space, from);
  await run(db, "update page_helps set slug=? where space_id=? and slug=?", to, space, from);
}

export async function moveIndex(app: App, space: string, edits: EditedPage[], unchanged: { id: string; space_id: string; body: string }[]) {
  const moves = edits.filter(m => m.from !== m.to);
  const targets = new Set(moves.map(m => m.to)), sources = new Set(moves.map(m => m.from));
  if (moves.length) {
    const ids = moves.map(m => space + "/" + m.from);
    // 目标有旧页面遗留的记录时，不能把别人的核对、阅读和纠错记录接到这页。
    const occupied = stmt(app.db, `select 1 where
      exists(select 1 from page_writes where space_id=? and slug=?) or
      exists(select 1 from page_corrections where space_id=? and slug=?) or
      exists(select 1 from quality_audits where category='page' and space_id=? and target=?) or
      exists(select 1 from page_reads where space_id=? and slug=?) or
      exists(select 1 from page_helps where space_id=? and slug=?) or
      exists(select 1 from wiki_questions where space_id=? and page=?) or
      exists(select 1 from page_cites where page_id=?) or
      exists(select 1 from erasure_items where kind='page' and ref=?) or
      exists(select 1 from cite_anchors where holder=?) or
      exists(select 1 from distill_rechecks where target=?)`);
    for (const slug of targets) {
      if (sources.has(slug)) continue;
      const id = space + "/" + slug, ref = "page:" + id;
      if (await occupied.get(space, slug, space, slug, space, slug, space, slug, space, slug, space, slug, id, id, ref, ref))
        throw new HttpError(409, `目标路径仍有原页面的记录，请换一个位置：${slug}`);
    }
    const moved = new Map(moves.map(m => [m.from, m.to]));
    await followPendingMerges(app, space, moved);
    await (await textIndex(app)).remove("page", ids);
    // A→B、B→C 先把 B 寄存到事务内的临时编号，避免第二步再次带走 A 的问答或引用。
    const parked = new Map<string, string>();
    for (const { from, to } of moves) {
      await run(app.db, "delete from page_links where from_id=?", space + "/" + from);
      // 同名的真实页一直优先。它搬走后不能让原来被它遮住的别名接管旧地址。
      await run(app.db, "delete from page_aliases where space_id=? and (slug=? or alias=?)", space, from, from);
      await forgetPageVectors(app, space + "/" + from);
      if (!sources.has(to)) await run(app.db, "delete from search_seen where ref=?", "page:" + space + "/" + to);
      if (targets.has(from)) {
        const temp = newId("~move");
        parked.set(from, temp);
        await rename(app, space, from, temp);
      }
    }
    for (const { from, to } of moves) await rename(app, space, parked.get(from) ?? from, to);
    for (const row of await all<{ id: string; result: string }>(app.db,
      "select id,result from distill_nominations where space_id = ? and result like '%page:%'", space)) {
      let changed = false;
      const refs = (JSON.parse(row.result) as string[]).map(ref => {
        if (!ref.startsWith("page:")) return ref;
        const prefix = ref.startsWith("page:" + space + "/") ? "page:" + space + "/" : "page:";
        const to = moved.get(ref.slice(prefix.length));
        if (!to) return ref;
        changed = true;
        return prefix + to;
      });
      if (changed) await run(app.db, "update distill_nominations set result=? where id=?", JSON.stringify(refs), row.id);
    }
  }
  const links = [...unchanged];
  for (const edit of edits) {
    const { meta, body } = parsePage(edit.text), id = edit.space + "/" + edit.to;
    const hash = sha256(serializePage(meta, body));
    // 原地换栏目和修链接不是重写知识。保留原先的复查时间。
    const saved = edit.from === edit.to
      ? await run(app.db, "update pages set body=?,hash=? where id=? and hash=?", body, hash, id, edit.hash)
      : await run(app.db, "update pages set body=?,hash=?,updated_at=? where id=? and hash=?", body, hash, now(), id, edit.hash);
    if (!saved.changes) throw pageConflict();
    if (edit.from !== edit.to) {
      for (const alias of aliasesOf(meta))
        await run(app.db, "insert into page_aliases(space_id,alias,slug) values(?,?,?)", space, alias, edit.to);
    }
    await indexPageText(app, id, edit.to, meta, body);
    links.push({ id, space_id: edit.space, body });
  }
  // 所有新位置及别名生效后重算，不能依赖批次顺序。
  for (const p of links) await indexPageLinks(app, p.id, p.space_id, p.body);
}
