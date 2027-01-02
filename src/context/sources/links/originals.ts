import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import type { Capability } from "../../../kernel/identity/capabilities.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { spacesWithCapabilityFor } from "../../../kernel/identity/visibility/readers.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { suppressed } from "../guard.ts";
import { notesOf } from "../intake/attention.ts";
import { expired } from "../products/links.ts";
import { getSource, sourceText } from "../store.ts";
import { hashOf } from "./anchor.ts";

export type Audience = { app: App; readers: readonly string[]; spaces?: readonly string[] };

/** 这几位读者在哪些空间里都有这项能力，又都能检索。 */
export async function permitted({ app, readers, spaces }: Audience, cap: Capability) {
  if (!readers.length || !contextActive("search") || !contextActive("sources")) return [];
  const allowed = await spacesWithCapabilityFor(app, readers, cap);
  const readable = await spacesWithCapabilityFor(app, readers, "search.use");
  const scope = spaces ?? allowed ?? readable ?? (await all<{ id: string }>(app.db, "select id from spaces")).map(s => s.id);
  return [...new Set(scope)].filter(s => (!allowed || allowed.includes(s)) && (!readable || readable.includes(s))).sort();
}

type Address = { id: string; version?: string; historical?: { at: string | null }; from?: number; to?: number; hash?: string; passage?: string };

/**
 * The passage as it stands, if these readers may have it and it still says what it did; its revision is the one a reading
 * of it was stamped with. No reauthorization, alias substitution, personal rows, entry expansion, or historical fallbacks here.
 */
export async function original({ app, readers }: Audience, spaces: readonly string[], r: Address): Promise<{ revision: string } | undefined> {
  if (!spaces.length) return;
  const source = await getSource(app, r.id).catch(e => { if (!(e instanceof HttpError && e.status === 404)) throw e; });
  if (!source || source.id !== r.id || r.version && r.version !== source.updatedAt || !spaces.includes(source.spaceId) || source.deletedAt || source.visibility === "private" ||
      r.historical?.at && source.updatedAt > r.historical.at ||
      source.kind === "conversation" || source.kind === "code" && !r.historical || source.level?.level === "ignore" || closedClassOf("sources", source)) return;
  if (source.kind === "work" && source.meta.expiresAt && await expired(app, source)) return;
  for (const reader of readers) if (await sourceVisible(app, reader, source.id) !== true) return;
  if (suppressed({ meta: JSON.stringify(source.meta) }, (await notesOf(app, [r.id])).get(r.id))(r.from, r.to)) return;
  if (r.hash && source.hash !== r.hash && !r.passage) return;
  if (r.from !== undefined) {
    if (r.from < 1 || !r.to || r.to < r.from) return;
    const lines = (await sourceText(app, source.id)).split("\n");
    if (r.to > lines.length || r.passage && hashOf(lines.slice(r.from - 1, r.to).join("\n")) !== r.passage) return;
  }
  return { revision: sha256(JSON.stringify([r.id, source.hash])) };
}

type Link = { source_id: string; line_start: number; line_end: number; hash: string | null;
  state: string | null; cur_start: number | null; cur_end: number | null; quote_hash: string | null };
/** What a page cites of originals, with where those lines are now. A share entry is not a direct citation. */
export function pageAnchors(app: App, id: string) {
  return all<Link>(app.db, `select c.source_id,c.line_start,c.line_end,c.hash,
        a.state,a.cur_start,a.cur_end,a.quote_hash from page_cites c left join cite_anchors a
        on a.holder=? and c.source_id=a.source_id and c.line_start=a.line_start and c.line_end=a.line_end
        where c.page_id=? and c.entry_id is null and c.line_start>0 and c.line_end>=c.line_start
        order by c.source_id,c.line_start,c.line_end`, "page:" + id, id);
}
export function anchoredAddress(r: Link) {
  if (r.state && r.state !== "same" && r.state !== "moved" || !r.quote_hash && !r.hash) return;
  return { id: r.source_id, from: r.cur_start ?? r.line_start, to: r.cur_end ?? r.line_end,
    hash: r.hash ?? undefined, passage: r.quote_hash ?? undefined };
}
