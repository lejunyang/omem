import { renameSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, run, tx } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { HttpError } from "../../../core/util.ts";
import { aliasesOf, archivePageIndex, indexPage, indexPageLinks, pageExists, pageFile, readPage, savePageEdit, type Page } from "./storage.ts";

/** 只改别名，保留正文、问法和引用核对状态。 */
async function saveAliases(app: App, page: Page, aliases: string[], createdAt?: string) {
  const meta = { ...page.meta };
  if (aliases.length) meta.aliases = aliases;
  else delete meta.aliases;
  await savePageEdit(app, page.spaceId, page.slug, meta, page.body, createdAt);
}

/** 指向两页的链接可能出现在同一篇文章里。按原文重算反向链接，撤销时仍能分开。 */
export async function relink(app: App, targetId: string) {
  for (const p of await all<{ id: string; space_id: string; body: string }>(app.db,
    "select p.id, p.space_id, p.body from pages p join page_links l on l.from_id = p.id where l.to_id = ?", targetId))
    await indexPageLinks(app, p.id, p.space_id, p.body);
}

export async function mergePage(app: App, spaceId: string, keep: string, merge: string, proposalId: string) {
  const source = await readPage(app, spaceId, merge);
  const target = await readPage(app, spaceId, keep);
  const file = pageFile(app, spaceId, merge);
  // 原件随知识库进 Git。syncWiki 只收录 .md，旧路径交给 page_aliases。
  renameSync(file, `${file}.${proposalId}.merged`);
  await tx(app.db, async () => {
    // 只允许接过归档页的别名，不抢其他页仍在用的旧地址。
    await run(app.db, "delete from page_aliases where space_id=? and slug=?", spaceId, merge);
    await saveAliases(app, target, [...new Set([...aliasesOf(target.meta), merge, ...aliasesOf(source.meta)])]);
    await archivePageIndex(app, source.id);
    await relink(app, source.id);
  });
  commitLibrary(app.libraryDir, `user: 将 Wiki 页 ${source.id} 合并到 ${target.id}`);
  await app.emit({ type: "changed", entity: "page", id: source.id, spaceId });
}

export async function restoreMergedPage(app: App, spaceId: string, keep: string, merge: string, proposalId: string, createdAt: string) {
  if (pageExists(app, spaceId, merge)) throw new HttpError(409, "原路径已有页面，不能覆盖");
  const target = await readPage(app, spaceId, keep);
  const file = pageFile(app, spaceId, merge);
  renameSync(`${file}.${proposalId}.merged`, file);
  const source = await readPage(app, spaceId, merge);
  const current = new Set(aliasesOf(target.meta));
  const previous = aliasesOf(source.meta);
  // 连续合并后可以分开撤销。已随其他原件恢复的别名仍归那一页。
  const returning = previous.filter(a => current.has(a));
  for (const alias of [merge, ...returning]) current.delete(alias);
  await tx(app.db, async () => {
    await saveAliases(app, target, [...current]);
    if (returning.length !== previous.length) await saveAliases(app, source, returning, createdAt);
    else await indexPage(app, spaceId, merge, source.meta, source.body, source.updatedAt, { fromId: source.id }, createdAt);
    await relink(app, target.id);
  });
  commitLibrary(app.libraryDir, `user: 撤销 Wiki 页合并，恢复 ${spaceId}/${merge}`);
}
