import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import type { Section } from "../../../../context/wiki/outline/schema.ts";
import { listSections, writeSections } from "../../../../context/wiki/outline/sections.ts";
import { listPages, pageBase, readPage, writePage, type PageMeta } from "../../../../context/wiki/store.ts";

/** Lines of a material; both null when the whole of it is meant. */
export type Cite = { source: string; from: number | null; to: number | null };
export type WikiPage = { slug: string; meta: PageMeta; body: string; /** Resolved: a page may cite by path, and the same material always has the same id. */ cites: Cite[] };
/**
 * A space's Wiki by itself. The data directory it was written in is thrown away after the replay, so this is what the
 * measures work from, and what is put into another copy to be examined there (docs/v2/loops/worlds.md 第 7 节).
 */
export type WikiCopy = { spaceId: string; sections: Section[]; pages: WikiPage[] };

export async function copyWiki(app: App, spaceId: string): Promise<WikiCopy> {
  const cites = new Map<string, Cite[]>();
  const rows = await all<{ page_id: string; source_id: string; line_start: number | null; line_end: number | null }>(app.db,
    "select c.page_id, c.source_id, c.line_start, c.line_end from page_cites c join pages p on p.id = c.page_id where p.space_id = ? order by c.page_id, c.source_id, c.line_start", spaceId);
  for (const r of rows) cites.set(r.page_id, [...cites.get(r.page_id) ?? [], { source: r.source_id, from: r.line_start, to: r.line_end }]);
  return { spaceId, sections: listSections(app, spaceId), pages: await seqMap(await listPages(app, spaceId), async ({ slug }) => {
    const { meta, body } = await readPage(app, spaceId, slug);
    return { slug, meta, body, cites: cites.get(`${spaceId}/${slug}`) ?? [] };
  }) };
}

/** Into a disposable copy, whose Git history nobody reads: written without a commit each. */
export async function placeWiki(app: App, { spaceId, sections, pages }: WikiCopy, userId: string) {
  if (sections.length) await writeSections(app, spaceId, sections, userId, "放进评测用的副本");
  for (const { slug, meta, body } of pages) await writePage(app, spaceId, slug, { meta, body }, { base: pageBase(app, spaceId, slug), actor: "user", commit: false });
}

export function grouped<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const by = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item), group = by.get(key);
    if (group) group.push(item);
    else by.set(key, [item]);
  }
  return [...by.values()];
}

/** `src:<id>#L3-L5`, as the points and the questions write it; null for anything else. */
export function parseCite(text: string): Cite & { from: number; to: number } | null {
  const m = /^src:([\w-]+)#L(\d+)(?:-L?(\d+))?$/.exec(text.trim());
  if (!m) return null;
  const from = Number(m[2]), to = Number(m[3] ?? m[2]);
  return from >= 1 && to >= from ? { source: m[1], from, to } : null;
}

export const overlaps = (a: Cite, b: Cite) => a.source === b.source && (a.from === null || b.from === null || (a.from <= b.to! && b.from <= a.to!));
