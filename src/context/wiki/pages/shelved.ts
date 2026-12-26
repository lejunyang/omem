import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { App } from "../../../core/app.ts";
import { dbRead, dbTurn, one, run } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { spaceDir } from "../../../core/spaces.ts";
import { HttpError, now } from "../../../core/util.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { seesPrivateIn } from "../../../kernel/identity/visibility/private.ts";
import { isWikiKnowledgePage } from "./kind.ts";
import { checkSlug, indexPage, openPage, pageBacklinks, pageFile, parsePage, readShelved, removeIndex, resolveSlug, shelvedFile, type Page, type Stamp } from "./storage.ts";

// 在原文上插入三行。手写的注释、空行、引号和换行符都随文件保留。
function stampPage(raw: string, { at, by, why }: Stamp) {
  const header = /^---\r?\n(?=[\s\S]*?\r?\n---\r?\n?)/.exec(raw)?.[0];
  const lines = `shelved: ${at}\nshelvedBy: ${JSON.stringify(by)}\nshelvedWhy: ${JSON.stringify(why)}\n`;
  return header ? header + lines + raw.slice(header.length) : `---\n${lines}---\n${raw}`;
}

function unstampPage(raw: string) {
  return raw.replace(/^(---\r?\n)shelved: .*\r?\nshelvedBy: .*\r?\nshelvedWhy: .*\r?\n(---\r?\n)?/,
    (_, header, empty) => empty ? "" : header);
}

export async function openWikiPage(app: App, user: string, space: string, path: string): Promise<Page & { shelved?: Stamp }> {
  const slug = checkSlug(path);
  if (existsSync(shelvedFile(app, space, slug)) && !await resolveSlug(app, space, slug)) {
    const page = await readShelved(app, user, space, slug);
    if (page) return { id: `${space}/${slug}`, spaceId: space, slug, meta: page.meta, body: page.body,
      updatedAt: statSync(shelvedFile(app, space, slug)).mtime.toISOString(), shelved: page.shelved };
  }
  return openPage(app, user, space, slug);
}

export async function requireEditable(app: App, user: string, space: string, path: string) {
  const slug = checkSlug(path);
  if (!existsSync(pageFile(app, space, slug)) && await readShelved(app, user, space, slug))
    throw new HttpError(409, "这页收起了，先恢复再改");
}

export async function listShelved(app: App, user: string, space: string) {
  const dir = join(spaceDir(app, space), "shelved");
  const pages = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".md")) continue;
      const slug = name.slice(0, -3).split(sep).join("/");
      const page = await readShelved(app, user, space, slug);
      if (page) pages.push({ slug, title: page.meta.title, summary: page.meta.summary ?? "", ...page.shelved });
    }
  }
  return pages;
}

// 先按整批移动前的链接统计，批内互相引用的页面也算在内。
async function linkers(app: App, user: string, ids: string[]) {
  const rows = await pageBacklinks(app, ids, user);
  const visible = new Set<string>();
  for (const space of new Set(rows.map(r => r.space_id))) if (await can(app, user, "wiki.view", space)) visible.add(space);
  const titles = new Map(ids.map(id => [id, [] as string[]]));
  for (const r of rows) if (r.id !== r.to_id && visible.has(r.space_id)) titles.get(r.to_id)!.push(r.title);
  return titles;
}

/**
 * 恢复不算重新核对。建索引时引用都按材料现在的内容记，写完这页以后变过的材料要改回“已变化”，巡检才会再看。
 * 没有写作记录的页从收起那天算。
 */
async function staleSinceWritten(app: App, space: string, slug: string, shelvedAt: string) {
  const id = `${space}/${slug}`;
  const at = (await one<{ at: string | null }>(app.db, "select max(at) at from page_writes where space_id = ? and slug = ?", space, slug))?.at ?? shelvedAt;
  const changed = "source_id in (select s.id from page_cites c join sources s on s.id = c.source_id where c.page_id = ? and s.updated_at > ?)";
  await run(app.db, `update cite_anchors set state = 'changed' where holder = ? and state in ('same', 'moved') and ${changed}`, `page:${id}`, id, at);
  await run(app.db, `update page_cites set hash = '' where page_id = ? and ${changed}`, id, id, at);
}

type Change = { slugs: string[]; why: string; dryRun?: boolean } | { slugs: string[] };
export async function changeShelf(app: App, user: string, space: string, input: Change) {
  const stamp = "why" in input ? { at: now(), by: user, why: input.why } : null;
  const preview = "dryRun" in input && input.dryRun;
  return (preview ? dbRead : dbTurn)(async () => {
    const slugs = [...new Set(input.slugs.map(checkSlug))];
    const links = stamp && await linkers(app, user, slugs.map(slug => `${space}/${slug}`));
    const results = [], changed: string[] = [];
    for (const slug of slugs) {
      const id = `${space}/${slug}`, active = pageFile(app, space, slug), stored = shelvedFile(app, space, slug);
      const [from, to] = stamp ? [active, stored] : [stored, active];
      let raw: string, since = "";
      if (stamp) {
        if (!existsSync(active)) { results.push({ slug, ok: false, error: "页面不存在" }); continue; }
        raw = readFileSync(active, "utf8");
        const { meta } = parsePage(raw);
        if (meta.visibility === "private" && !await seesPrivateIn(app, user, space)) { results.push({ slug, ok: false, error: "页面不存在" }); continue; }
        if (!isWikiKnowledgePage(space, slug, meta.kind)) { results.push({ slug, ok: false, error: "只能收起 Wiki 知识页" }); continue; }
      } else {
        const page = await readShelved(app, user, space, slug);
        if (!page) { results.push({ slug, ok: false, error: "找不到收起的页面" }); continue; }
        raw = page.raw;
        since = page.shelved.at;
      }
      if (existsSync(to)) { results.push({ slug, ok: false, error: stamp ? "已有同路径的收起页" : "原路径已被新页占用" }); continue; }
      const titles = links?.get(id);
      results.push({ slug, ok: true, ...(titles && { backlinks: { count: titles.length, titles: titles.slice(0, 5) } }) });
      if (preview) continue;
      const text = stamp ? stampPage(raw, stamp) : unstampPage(raw);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, text);
      rmSync(from);
      if (stamp) {
        await removeIndex(app, id);
        await app.emit({ type: "changed", entity: "page", id, spaceId: space });
      } else {
        const { meta, body } = parsePage(text);
        await indexPage(app, space, slug, meta, body, statSync(to).mtime.toISOString());
        await staleSinceWritten(app, space, slug, since);
      }
      changed.push(slug);
    }
    if (changed.length) {
      const why = stamp ? stamp.why : "恢复检索和更新";
      commitLibrary(app.libraryDir, `user: ${space} ${stamp ? "收起" : "恢复"} ${changed.length} 页 Wiki，${why}`);
      await audit(app, user, stamp ? "wiki.shelve" : "wiki.unshelve", space, { slugs: changed, why });
    }
    return { results };
  });
}
