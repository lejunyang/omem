import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { App } from "../../core/app.ts";
import { all, run, setKv } from "../../core/db.ts";
import { shelvedSlugs } from "../../core/spaces.ts";
import { sha256 } from "../../core/util.ts";
import { textIndex } from "../../context/search/text-index.ts";
import { fileChanges, rewriteLinks } from "../../context/wiki/store.ts";
import { indexPageLinks, indexPageText, pageFile, parsePage, serializePage, shelvedFile } from "../../context/wiki/pages/storage.ts";
import type { Pair } from "./rows.ts";

const destination = (dir: string, slug: string) => dir ? `${dir}/${slug}` : slug;

export async function pageConflicts(app: App, { from, into, dir }: Pair) {
  const slugs = async (space: string) => (await all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", space)).map(r => r.slug);
  const live = await slugs(into);
  return [...(await slugs(from)).map(s => destination(dir, s)).filter(s =>
    existsSync(pageFile(app, into, s)) || live.some(t => t === s || t.startsWith(s + "/") || s.startsWith(t + "/"))),
  ...shelvedSlugs(app, from).map(s => destination(dir, s)).filter(s => existsSync(shelvedFile(app, into, s))).map(s => `${s}（收起的）`)];
}

/** Pages put away go along as they are, only their links follow; they stay put away. */
function moveShelved(app: App, { from, into, dir }: Pair, map: Map<string, string>, files: ReturnType<typeof fileChanges>) {
  for (const slug of shelvedSlugs(app, from)) {
    const old = shelvedFile(app, from, slug), to = shelvedFile(app, into, destination(dir, slug));
    files.before(old);
    files.before(to);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, rewriteLinks(readFileSync(old, "utf8"), from, { space: from, into, map }));
    rmSync(old);
  }
}

/** Keep citation hashes, visibility and vectors. Only paths, links and searchable text change. */
export async function moveWiki(app: App, { from, into, dir }: Pair, files: ReturnType<typeof fileChanges>) {
  const pages = await all<{ space_id: string; slug: string; id: string }>(app.db,
    `select space_id,slug,id from pages where space_id = ? or id in
      (select from_id from page_links where to_id like ?)`, from, from + "/%");
  const moved = pages.filter(p => p.space_id === from);
  const map = new Map(moved.map(p => [p.slug, destination(dir, p.slug)]));
  const aliases = await all<{ alias: string; slug: string }>(app.db, "select alias,slug from page_aliases where space_id = ?", from);
  const occupied = new Set((await all<{ alias: string }>(app.db, "select alias from page_aliases where space_id = ?", into)).map(r => r.alias));
  for (const slug of shelvedSlugs(app, from)) if (!map.has(slug)) map.set(slug, destination(dir, slug));
  for (const { alias, slug } of aliases) if (!map.has(alias) && map.has(slug)) map.set(alias, map.get(slug)!);
  for (const [old, slug] of map) {
    await setKv(app.db, `merged-page/${from}/${old}`, JSON.stringify({ space: into, slug }));
    const checks = `wiki-checks:${into}/${slug}`;
    await run(app.db, "update kv set key = ? where key = ? and not exists (select 1 from kv where key = ?)",
      checks, `wiki-checks:${from}/${old}`, checks);
  }
  moveShelved(app, { from, into, dir }, map, files);
  if (moved.length) await (await textIndex(app)).remove("page", moved.map(p => p.id));
  const links = [];
  for (const p of pages) {
    const moving = p.space_id === from;
    const space = moving ? into : p.space_id;
    const slug = moving ? map.get(p.slug)! : p.slug;
    const id = `${space}/${slug}`;
    const { meta, body } = parsePage(readFileSync(pageFile(app, p.space_id, p.slug), "utf8"));
    const next = rewriteLinks(body, p.space_id, { space: from, into, map });
    if (!moving && next === body) continue;
    if (moving) {
      if (meta.aliases) meta.aliases = meta.aliases.filter(a => !occupied.has(a));
      await run(app.db, "delete from page_links where from_id = ?", p.id);
      await run(app.db, "update page_vectors set page_id = ? where page_id = ?", id, p.id);
      await run(app.db, "update page_cites set page_id = ? where page_id = ?", id, p.id);
      await run(app.db, "update ask_vectors set target_id = ? where target_type = 'page' and target_id = ?", id, p.id);
      await run(app.db, "update erasure_items set ref = ? where kind = 'page' and ref = ?", id, p.id);
      const refs = ["page:" + id, "page:" + p.id];
      await run(app.db, "update cite_anchors set holder = ? where holder = ?", ...refs);
      await run(app.db, "update search_seen set ref = ? where ref = ?", ...refs);
      await run(app.db, "update distill_nominations set target = ? where target = ?", ...refs);
      await run(app.db, "update distill_rechecks set target = ? where target = ?", ...refs);
      await run(app.db, "update quality_audits set target = ? where category = 'page' and space_id = ? and target = ?", slug, from, p.slug);
    }
    const file = pageFile(app, space, slug);
    files.before(file);
    mkdirSync(dirname(file), { recursive: true });
    const text = serializePage(meta, next);
    writeFileSync(file, text);
    await run(app.db, "update pages set id = ?,space_id = ?,slug = ?,body = ?,hash = ? where id = ?", id, space, slug, next.trim() + "\n", sha256(text), p.id);
    await indexPageText(app, id, slug, meta, next);
    links.push({ id, space, next });
  }
  for (const { id, space, next } of links) await indexPageLinks(app, id, space, next);
  for (const row of await all<{ id: string; result: string }>(app.db,
    "select id,result from distill_nominations where space_id = ? and result like '%page:%'", from)) {
    const result = (JSON.parse(row.result) as string[]).map(ref => {
      if (!ref.startsWith("page:")) return ref;
      const full = ref.startsWith(`page:${from}/`);
      const slug = map.get(ref.slice(full ? 6 + from.length : 5));
      return slug ? `page:${full ? into + "/" : ""}${slug}` : ref;
    });
    await run(app.db, "update distill_nominations set result = ? where id = ?", JSON.stringify(result), row.id);
  }
}
