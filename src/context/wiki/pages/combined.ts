import { existsSync, lstatSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { now, sha256 } from "../../../core/util.ts";
import { holderAnchors, inheritAnchors } from "../../sources/links/cite-anchors.ts";
import { checkRestored, mergeAccess, type prepareCombined } from "../proposals/combined.ts";
import type { Merge } from "../proposals/merge.ts";
import { relink } from "./merge.ts";
import { checkedPage, installMoves } from "./move-files.ts";
import { pageConflict, snapshot } from "./revision.ts";
import { aliasesOf, archivePageIndex, checkSlug, indexPage, pageFile, parsePage, serializePage, shelvedFile, wikiDir } from "./storage.ts";

type Prepared = Awaited<ReturnType<typeof prepareCombined>>;

async function moveQuestions(app: App, space: string, from: string, to: string, ids: string[]) {
  for (const id of ids) {
    const moved = await run(app.db, "update wiki_questions set page=? where space_id=? and id=? and page=?", to, space, id, from);
    if (moved.changes !== 1) throw pageConflict();
  }
}

async function requirePage(app: App, id: string, hash: string) {
  if (!await one(app.db, "select 1 from pages where id=? and hash=? and visibility='space'", id, hash)) throw pageConflict();
}

function archive(file: string, id: string) {
  if (!/^[\w-]+$/.test(id)) throw pageConflict();
  return file + "." + id + ".merged";
}

function original(file: string, id: string, hash: string) {
  const path = archive(file, id);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw pageConflict();
  const before = snapshot(path, path);
  if (!before || sha256(before.text) !== hash) throw pageConflict();
  return { file: path, before, ...parsePage(before.text) };
}

// 整合没有重新核对原文。相同行段保留原页的锚，不能把材料改动前的旧引用置为已核实。
type Cite = { source_id: string; entry_id: string | null; line_start: number; line_end: number; hash: string };
const key = (c: Pick<Cite, "source_id" | "line_start" | "line_end">) => JSON.stringify([c.source_id, c.line_start, c.line_end]);

async function combineIndex(app: App, space: string, { keep, merge, combined, meta }: Prepared) {
  const holder = "page:" + keep.id;
  const cites = (id: string) => all<Cite>(app.db, "select source_id,entry_id,line_start,line_end,hash from page_cites where page_id=?", id);
  const retained = new Set((await cites(keep.id)).map(key));
  const anchors = new Set((await holderAnchors(app, holder)).map(key));
  await run(app.db, "delete from page_aliases where space_id=? and slug=?", space, merge.slug);
  await indexPage(app, space, keep.slug, meta, combined.body, now(), { fromId: keep.id });
  for (const c of await cites(merge.id)) {
    if (!retained.has(key(c))) await run(app.db, `update page_cites set hash=? where page_id=? and source_id=?
      and coalesce(line_start,0)=? and coalesce(line_end,0)=? and coalesce(entry_id,'')=?`,
      c.hash, keep.id, c.source_id, c.line_start ?? 0, c.line_end ?? 0, c.entry_id ?? "");
  }
  await inheritAnchors(app, holder, (await holderAnchors(app, "page:" + merge.id)).filter(a => !anchors.has(key(a))));
  await archivePageIndex(app, merge.id);
  await relink(app, merge.id);
}

export async function applyCombination(app: App, space: string, prepared: Prepared, id: string) {
  const { keep, merge, combined, meta } = prepared;
  const root = wikiDir(app, space);
  await tx(app.db, async () => {
    await requirePage(app, keep.id, combined.keepHash);
    await requirePage(app, merge.id, combined.mergeHash);
    const verify = installMoves(app, [
      { root, file: archive(keep.file, id), before: null, text: keep.before.text },
      { root, file: archive(merge.file, id), before: null, text: merge.before.text },
      { root, file: keep.file, before: keep.before, text: serializePage(meta, combined.body) },
      { root, file: merge.file, before: merge.before, text: null },
    ], `user: 将 Wiki 页 ${merge.id} 的正文并入 ${keep.id}`);
    await combineIndex(app, space, prepared);
    await moveQuestions(app, space, merge.slug, keep.slug, combined.questions);
    await run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id) values(?,?,?,'user',?)", space, keep.slug, now(), combined.runId);
    verify();
  });
  await app.emit({ type: "changed", entity: "page", id: merge.id, spaceId: space });
}

export async function undoCombination(app: App, change: Merge, id: string, user: string) {
  const { spaceId: space, keep, merge, combined: c } = change;
  if (!c || checkSlug(keep) !== keep || checkSlug(merge) !== merge) throw pageConflict();
  const root = wikiDir(app, space);
  await tx(app.db, async () => {
    await mergeAccess(app, space, user);
    await requirePage(app, space + "/" + keep, c.afterHash);
    const target = checkedPage(app, space, keep, c.afterHash);
    const last = await one<{ run_id: string }>(app.db, "select run_id from page_writes where space_id=? and slug=? order by id desc limit 1", space, keep);
    if (sha256(target.before.text) !== c.afterHash || last?.run_id !== c.runId) throw pageConflict();
    for (const alias of aliasesOf(target.meta)) {
      if (existsSync(pageFile(app, space, alias)) || existsSync(shelvedFile(app, space, alias))
        || await one(app.db, "select 1 from pages where space_id=? and slug=?", space, alias)
        || !await one(app.db, "select 1 from page_aliases where space_id=? and alias=? and slug=?", space, alias, keep)) throw pageConflict();
    }
    const file = pageFile(app, space, merge);
    const left = original(target.file, id, c.keepRaw), right = original(file, id, c.mergeRaw);
    await checkRestored(app, space, [{ ...left, slug: keep }, { ...right, slug: merge }]);
    const verify = installMoves(app, [
      { root, file: target.file, before: target.before, text: left.before.text },
      { root, file, before: null, text: right.before.text },
      { root, file: left.file, before: left.before, text: null },
      { root, file: right.file, before: right.before, text: null },
    ], `user: 撤销 Wiki 正文合并，恢复 ${space}/${merge}`);
    await indexPage(app, space, keep, left.meta, left.body, now(), { fromId: space + "/" + keep });
    await indexPage(app, space, merge, right.meta, right.body, now(), { fromId: space + "/" + merge }, change.mergeCreatedAt);
    await relink(app, space + "/" + keep);
    await moveQuestions(app, space, keep, merge, c.questions);
    await run(app.db, "insert into page_writes(space_id,slug,at,actor) values(?,?,?,'user')", space, keep, now());
    verify();
  });
}
