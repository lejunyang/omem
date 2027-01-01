import { textIndex } from "../../search/text-index.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { vectorIndex } from "../../search/vectors/vectors.ts";
import { hashOf, locate, passageOf, quoteOf } from "./anchor.ts";
import { catalogChanged, catalogSourceChanged } from "../catalog.ts";
import { ownLevelRank } from "../intake/attention.ts";
import { moveAnchors } from "./cite-anchors.ts";
import { convergeEntriesOnMerge } from "../shared/entries.ts";

/**
 * The same Feishu document captured twice: once by its /docx/ link and once as a knowledge-base page
 * (/wiki/). The wiki copy stays; the docx copy becomes an alias of it (`source_aliases`), so old ids in
 * citations (`src:<old>` in memories, pages, messages, notes, share snapshots) keep resolving
 * (`aliasTarget`, used by `getSource` and the tools). Captures resolve a docx link to the wiki copy
 * first (lark-docs.ts), so new pairs do not appear.
 *
 * Merging is an explicit job (`mergeDuplicateDocs`, remote `sources-merge-duplicates`), dry run by
 * default. Each pair is merged in its own transaction and is idempotent (a merged copy is a tombstone
 * and no longer pairs). What moved is written in the alias row's `detail`: the notes moved (with their
 * old lines), the docx copy's level, and the rows of other tables that pointed at it. The docx copy is
 * kept as a tombstone with its text (only its index is dropped), so a merge can be inspected or undone
 * by hand. Docs with identical text that are different documents are not merged: search shows one of
 * them and says how many others have the same content (search.ts).
 */

export type DuplicatePair = { spaceId: string; docx: { id: string; title: string; uri: string }; wiki: { id: string; title: string; uri: string } };

const TOKEN = /\/(docx|wiki|docs)\/([A-Za-z0-9_-]+)/;

/** Resolve merged references together, following the last of up to five indexed merge steps. */
export async function aliasTargets(app: App, ids: string[]) {
  const rows = await all<{ original: string; target: string }>(app.db, `with recursive chain(original,target,depth) as (
    select alias_id,source_id,1 from source_aliases where alias_id in (select value from json_each(?))
    union all select c.original,a.source_id,c.depth+1 from chain c
      join source_aliases a on a.alias_id=c.target where c.depth<5
  ) select original,target from chain order by depth`, JSON.stringify(ids));
  return new Map(rows.map(row => [row.original, row.target]));
}

/** Where an old source id now lives, or null when it is not an alias. */
export async function aliasTarget(app: App, id: string): Promise<string | null> {
  return (await aliasTargets(app, [id])).get(id) ?? null;
}

/** The id to use for a source reference: its merge target when it was merged, else itself. */
export const canonicalSourceId = async (app: App, id: string) => await aliasTarget(app, id) ?? id;

/** /docx/ copies of docs that also have a /wiki/ copy in the same space (same document id or knowledge-base node). */
export async function findDuplicateDocs(app: App, space?: string): Promise<DuplicatePair[]> {
  const rows = await all<{ id: string; space_id: string; uri: string; title: string; document_id: string | null; token: string | null; node: string | null }>(
    app.db,
    `select id, space_id, uri, title, json_extract(meta, '$.documentId') document_id, json_extract(meta, '$.token') token, json_extract(meta, '$.wikiNodeToken') node
     from sources where kind = 'doc' and deleted_at is null and (uri like '%/docx/%' or uri like '%/wiki/%') ${space ? "and space_id = ?" : ""}`,
    ...(space ? [space] : []),
  );
  const objOf = new Map((await all<{ token: string; obj_token: string }>(app.db, "select token, obj_token from wiki_nodes where obj_token is not null")).map((r) => [r.token, r.obj_token]));
  const wikiBy = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const m = TOKEN.exec(r.uri);
    if (m?.[1] !== "wiki") continue;
    const node = r.node || m[2];
    for (const k of [r.document_id, objOf.get(node)].filter(Boolean)) wikiBy.set(`${r.space_id}|obj:${k}`, r);
    wikiBy.set(`${r.space_id}|node:${node}`, r);
  }
  const out: DuplicatePair[] = [];
  for (const d of rows) {
    const m = TOKEN.exec(d.uri);
    if (m?.[1] !== "docx") continue;
    const w = wikiBy.get(`${d.space_id}|obj:${d.document_id || d.token || m[2]}`) ?? (d.node ? wikiBy.get(`${d.space_id}|node:${d.node}`) : undefined);
    if (w && w.id !== d.id) out.push({ spaceId: d.space_id, docx: { id: d.id, title: d.title, uri: d.uri }, wiki: { id: w.id, title: w.title, uri: w.uri } });
  }
  return out;
}

/** Tables whose rows point at a source by `source_id` and are moved to the kept copy (the index is dropped instead). A definition's file is its own: the kept one has another. */
export async function refTables(app: Pick<App, "db">) {
  const skip = new Set(["sources", "chunks", "symbols", "code_refs", "source_notes", "source_aliases", "source_routes", "cite_anchors", "definition_files"]);
  return (await all<{ name: string }>(app.db, "select m.name from sqlite_master m join pragma_table_info(m.name) p on p.name = 'source_id' where m.type = 'table'"))
    .map((r) => r.name).filter((n) => !skip.has(n) && !n.includes("_fts"));
}

/** Merge one pair: the docx copy's notes, level and references move to the wiki copy; it becomes an alias. */
async function mergePair(app: App, p: Pick<DuplicatePair, "docx" | "wiki">, reason: string, tables?: string[]) {
  const d = await one<{ text: string; attention: string | null; attention_by: string | null; deleted_at: string | null }>(app.db, "select text, attention, attention_by, deleted_at from sources where id = ?", p.docx.id);
  const w = await one<{ text: string; attention: string | null; attention_by: string | null; deleted_at: string | null }>(app.db, "select text, attention, attention_by, deleted_at from sources where id = ?", p.wiki.id);
  if (!d || !w || d.deleted_at || w.deleted_at) return null;
  const detail: Record<string, unknown> = { docx: p.docx, at: now() };
  const notes: unknown[] = [];
  for (const n of await all<{ id: number; kind: string; line_start: number | null; line_end: number | null; quote: string | null; quote_hash: string | null }>(
    app.db, "select id, kind, line_start, line_end, quote, quote_hash from source_notes where source_id = ?", p.docx.id)) {
    let lines: { lineStart: number; lineEnd: number } | null = null;
    let quote = n.quote, hash = n.quote_hash;
    if (n.line_start !== null) {
      const passage = passageOf(d.text, n.line_start, n.line_end ?? n.line_start);
      quote ??= quoteOf(passage);
      hash ??= hashOf(passage);
      lines = locate(w.text, { hash, quote, len: (n.line_end ?? n.line_start) - n.line_start + 1, near: n.line_start });
    }
    const same = await one<{ id: number }>(app.db, "select id from source_notes where source_id = ? and kind = ? and coalesce(line_start, 0) = ? and coalesce(line_end, 0) = ?",
      p.wiki.id, n.kind, lines?.lineStart ?? n.line_start ?? 0, lines?.lineEnd ?? n.line_end ?? 0);
    if (same) {
      notes.push({ id: n.id, dropped: "同一段已有同类标注", lines: [n.line_start, n.line_end] });
      await run(app.db, "delete from source_notes where id = ?", n.id);
      continue;
    }
    const stale = n.line_start !== null && !lines;
    await run(app.db, "update source_notes set source_id = ?, line_start = ?, line_end = ?, quote = ?, quote_hash = ?, stale_at = case when ? <> 0 then ? else stale_at end where id = ?",
      p.wiki.id, lines?.lineStart ?? n.line_start, lines?.lineEnd ?? n.line_end, quote, hash, stale ? 1 : 0, now(), n.id);
    notes.push({ id: n.id, from: [n.line_start, n.line_end], to: lines ? [lines.lineStart, lines.lineEnd] : null, ...(stale ? { stale: true } : {}) });
  }
  detail.notes = notes;
  // Citations of the copy look for their passage in the one kept (sources/cite-anchors.ts).
  const anchors = await moveAnchors(app, p.docx.id, p.wiki.id, w.text);
  if (anchors) detail.anchors = anchors;
  // The docx copy's level counts when the wiki copy has none from someone as high.
  if (ownLevelRank(d) > ownLevelRank(w)) {
    detail.level = { from: { level: w.attention, by: w.attention_by }, to: { level: d.attention, by: d.attention_by } };
    await run(app.db, "update sources set attention = ?, attention_by = ? where id = ?", d.attention, d.attention_by, p.wiki.id);
  }
  // Both copies shared to one space: one live entry stays, the other is closed with its reason.
  const entries = await convergeEntriesOnMerge(app, p.docx.id, p.wiki.id);
  if (entries.length) detail.entries = entries;
  const moved: Record<string, number> = {};
  for (const t of tables ?? await refTables(app)) {
    const n = Number((await run(app.db, `update or ignore ${t} set source_id = ? where source_id = ?`, p.wiki.id, p.docx.id)).changes);
    const left = Number((await run(app.db, `delete from ${t} where source_id = ?`, p.docx.id)).changes);
    if (n || left) moved[t] = n;
  }
  const materials = Number((await run(app.db, "update item_materials set ref = ? where kind = 'source' and ref = ? and not exists (select 1 from item_materials kept where kept.item_id = item_materials.item_id and kept.kind = item_materials.kind and kept.ref = ? and kept.id != item_materials.id)", p.wiki.id, p.docx.id, p.wiki.id)).changes);
  if (materials) moved.item_materials = materials;
  await run(app.db, "delete from source_routes where source_id = ?", p.docx.id);
  detail.moved = moved;
  // A tombstone that keeps its text: out of search and listings, there to inspect or undo the merge.
  const chunks = await all<{ id: number }>(app.db, "select id from chunks where source_id = ?", p.docx.id);
  vectorIndex().forget(chunks.map((c) => c.id));
  await (await textIndex(app)).remove("chunk", chunks.map(c => String(c.id)));
  for (const t of ["chunks", "symbols", "code_refs"]) await run(app.db, `delete from ${t} where source_id = ?`, p.docx.id);
  await run(app.db, "update sources set deleted_at = ?, updated_at = ? where id = ?", now(), now(), p.docx.id);
  await run(app.db, "update source_aliases set source_id = ? where source_id = ?", p.wiki.id, p.docx.id);
  await run(app.db, "insert or replace into source_aliases(alias_id, source_id, reason, detail, created_at) values(?, ?, ?, ?, ?)", p.docx.id, p.wiki.id, reason, JSON.stringify(detail), now());
  return detail;
}

/**
 * One copy absorbs another of the same document (the caller holds the transaction): the dropped copy's
 * notes, level and references move to the kept one, whichever space each is in; its id becomes an alias.
 */
export async function mergeSources(app: App, dropId: string, keepId: string, reason: string) {
  const row = (id: string) => one<{ id: string; title: string; uri: string; space_id: string }>(app.db, "select id, title, uri, space_id from sources where id = ?", id);
  const drop = await row(dropId);
  const keep = await row(keepId);
  if (!drop || !keep || dropId === keepId) return null;
  const detail = await mergePair(app, { docx: drop, wiki: keep }, reason);
  if (detail) {
    vectorIndex().evict([drop.space_id]);
    await app.emit({ type: "changed", entity: "source", id: keepId, spaceId: keep.space_id });
    // The dropped copy is deleted without an event of its own: the trees let it go.
    await catalogSourceChanged(app, dropId);
  }
  return detail;
}

/**
 * Merge every docx/wiki pair (of one space, or all). `dryRun` (the default) only lists them.
 * Returns what was (or would be) merged; each merge is also logged.
 */
export async function mergeDuplicateDocs(app: App, opts: { space?: string; dryRun?: boolean; limit?: number } = {}) {
  const pairs = (await findDuplicateDocs(app, opts.space)).slice(0, opts.limit ?? 10_000);
  if (opts.dryRun !== false) return { dryRun: true, pairs: pairs.length, sample: pairs.slice(0, 50) };
  const merged: { docx: string; wiki: string; title: string; notes: number; moved: Record<string, number> }[] = [];
  const tables = pairs.length ? await refTables(app) : [];
  for (const p of pairs) {
    const detail = await tx(app.db, () => mergePair(app, p, "docx-wiki", tables));
    if (!detail) continue;
    merged.push({ docx: p.docx.id, wiki: p.wiki.id, title: p.wiki.title, notes: (detail.notes as unknown[]).length, moved: detail.moved as Record<string, number> });
    console.log(`[omem] 合并重复文档：${p.docx.id}（docx）→ ${p.wiki.id}（知识库）《${p.wiki.title}》`);
    await app.emit({ type: "changed", entity: "source", id: p.wiki.id, spaceId: p.spaceId });
  }
  if (merged.length) await catalogChanged(app, undefined, undefined, "合并重复文档");
  return { dryRun: false, pairs: pairs.length, merged: merged.length, items: merged.slice(0, 200) };
}

/** Merges done so far (newest first), for the owner to look at. */
export async function listAliases(app: App, limit = 200) {
  return (await all<{ alias_id: string; source_id: string; reason: string; detail: string; created_at: string }>(app.db, "select * from source_aliases order by created_at desc limit ?", limit))
    .map((r) => ({ alias: r.alias_id, source: r.source_id, reason: r.reason, at: r.created_at, detail: json(r.detail, {}) }));
}
