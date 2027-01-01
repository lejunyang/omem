import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { App } from "../../core/app.ts";
import { all, run, setKv } from "../../core/db.ts";
import { shelvedSlugs } from "../../core/spaces.ts";
import { sha256 } from "../../core/util.ts";
import { textIndex } from "../../context/search/text-index.ts";
import { fileChanges, rewriteLinks } from "../../context/wiki/store.ts";
import { indexPageLinks, indexPageText, pageFile, parsePage, serializePage, shelvedFile } from "../../context/wiki/pages/storage.ts";
import { moveEvidence } from "./evidence.ts";
import type { Pair } from "./rows.ts";

const destination = (dir: string, slug: string) => dir ? `${dir}/${slug}` : slug;

export async function pageConflicts(app: App, { from, into, dir }: Pair) {
  const slugs = async (space: string) => (await all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", space)).map(r => r.slug);
  const live = [...await slugs(into), ...shelvedSlugs(app, into)];
  const conflicts = (s: string) => existsSync(pageFile(app, into, s)) || existsSync(shelvedFile(app, into, s))
    || live.some(t => t === s || t.startsWith(s + "/") || s.startsWith(t + "/"));
  return [...(await slugs(from)).map(s => destination(dir, s)).filter(conflicts),
    ...shelvedSlugs(app, from).map(s => destination(dir, s)).filter(conflicts).map(s => `${s}（收起的）`)];
}

/** 收起页没有反链或引用索引，其他空间收起的页面也可能引用这里的证据。原样保留文件头和收起记录。 */
async function moveShelved(app: App, { from, into, dir }: Pair, map: Map<string, string>,
  files: ReturnType<typeof fileChanges>, evidence: Awaited<ReturnType<typeof moveEvidence>>) {
  for (const { id: space } of await all<{ id: string }>(app.db, "select id from spaces order by case when id=? then 1 else 0 end", from)) {
    const moving = space === from;
    for (const slug of shelvedSlugs(app, space)) {
      const old = shelvedFile(app, space, slug);
      const raw = readFileSync(old, "utf8"), { body } = parsePage(raw);
      const target = moving ? destination(dir, slug) : slug;
      const next = await evidence(rewriteLinks(body, space, { space: from, into, map, from: slug, to: target }));
      if (!moving && next === body) continue;
      const to = moving ? shelvedFile(app, into, target) : old;
      files.before(old);
      files.before(to);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, raw.slice(0, raw.length - body.length) + next);
      if (moving) rmSync(old);
    }
  }
}

/** Keep citation hashes, visibility and vectors. Only paths, links and searchable text change. Returns the same rewriting for bodies kept elsewhere. */
export async function moveWiki(app: App, { from, into, dir }: Pair, files: ReturnType<typeof fileChanges>) {
  const pages = await all<{ space_id: string; slug: string; id: string }>(app.db,
    `select space_id,slug,id from pages where space_id = ? or id in
      (select from_id from page_links where to_id like ?) or body like ? or id in
      (select c.page_id from page_cites c where c.entry_id in (select id from source_entries where space_id=?)
        or c.source_id in (select coalesce(s.source_id,a.source_ref) from source_addresses a
          left join source_aliases s on s.alias_id=a.source_ref where a.space_id=?))`,
    from, from + "/%", "%omem://spaces/" + from + "/%", from, from);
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
  const evidence = await moveEvidence(app, { from, into, dir });
  await moveShelved(app, { from, into, dir }, map, files, evidence);
  if (moved.length) await (await textIndex(app)).remove("page", moved.map(p => p.id));
  const links = [];
  for (const p of pages) {
    const moving = p.space_id === from;
    const space = moving ? into : p.space_id;
    const slug = moving ? map.get(p.slug)! : p.slug;
    const id = `${space}/${slug}`;
    const { meta, body } = parsePage(readFileSync(pageFile(app, p.space_id, p.slug), "utf8"));
    const next = await evidence(rewriteLinks(body, p.space_id, { space: from, into, map, from: p.slug, to: slug }));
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
  return (body: string) => evidence(rewriteLinks(body, "", { space: from, into, map }));
}
