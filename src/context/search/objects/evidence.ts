import { all, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { getSource, sourceText } from "../../sources/store.ts";
import { hashOf } from "../../sources/links/anchor.ts";
import { notesOf } from "../../sources/intake/attention.ts";
import { permitted, revision, suppressed, type Audience } from "./catalog.ts";
import type { Candidate, Match } from "./rank.ts";

type Address = { id: string; version?: string; historical?: { at: string | null }; from?: number; to?: number; hash?: string; passage?: string };

/** No reauthorization, alias substitution, personal rows, entry expansion, or historical fallbacks here. */
export async function original(audience: Audience, spaces: string[], r: Address): Promise<Match | undefined> {
  const { app, readers } = audience;
  if (!spaces.length) return;
  const source = await getSource(app, r.id).catch(e => { if (!(e instanceof HttpError && e.status === 404)) throw e; });
  if (!source || source.id !== r.id || r.version && r.version !== source.updatedAt || !spaces.includes(source.spaceId) || source.deletedAt || source.visibility === "private" ||
      r.historical?.at && source.updatedAt > r.historical.at ||
      source.kind === "conversation" || source.kind === "code" && !r.historical || source.level?.level === "ignore" || closedClassOf("sources", source)) return;
  if (source.kind === "work" && source.meta.expiresAt &&
      await (await import("../../sources/products/links.ts")).expired(app, source)) return;
  for (const reader of readers) if (await sourceVisible(app, reader, source.id) !== true) return;
  const flags = suppressed({ meta: JSON.stringify(source.meta) }, (await notesOf(app, [r.id])).get(r.id));
  if (flags(r.from, r.to)) return;
  if (r.hash && source.hash !== r.hash && !r.passage) return;
  if (r.from !== undefined) {
    if (r.from < 1 || !r.to || r.to < r.from) return;
    const lines = (await sourceText(app, source.id)).split("\n");
    if (r.to > lines.length || r.passage && hashOf(lines.slice(r.from - 1, r.to).join("\n")) !== r.passage) return;
  }
  return { id: r.id, revision: revision(r.id, source.hash), type: "source", title: source.title,
    space: source.spaceId, matched: "reference", from: r.from, to: r.to };
}

export async function references(audience: Audience, query: string) {
  const refs = [...query.matchAll(/(?<![\w/])src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?(?![\w#-])/g)];
  const picked: Candidate[] = [];
  if (!refs.length) return picked;
  const spaces = await permitted(audience, "sources.view");
  for (const [, id, a, b] of refs.slice(0, 20)) {
    const found = await original(audience, spaces, { id, ...(a && { from: Number(a), to: Number(b ?? a) }) });
    if (found) picked.push({ match: found, score: 120, group: id });
  }
  return picked;
}

type Link = { source_id: string; line_start: number; line_end: number; hash: string | null;
  state: string | null; cur_start: number | null; cur_end: number | null; quote_hash: string | null };
/** Shared by evidence search and the Wiki field reader. A share entry is not a direct citation. */
export function pageAnchors(app: Audience["app"], id: string) {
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

export type EvidenceLink = Match & { via: string };

/** Only live, direct Wiki citations. A mention, an unverified link, or another page never adds a second hop. */
export async function neighbors(audience: Audience, choices: Match[]) {
  const { app } = audience;
  const links: EvidenceLink[] = [];
  const spaces = await permitted(audience, "sources.view");
  if (!spaces.length) return links;
  const keys = new Set<string>();
  for (const m of choices) {
    if (m.type !== "page" && m.type !== "case") continue;
    const page = await one<{ hash: string }>(app.db, "select hash from pages where id=? and space_id=?", m.id, m.space);
    if (!page || revision(m.id, page.hash) !== m.revision) throw new HttpError(409, "页面已更新，请重新查询");
    let n = 0;
    for (const r of await pageAnchors(app, m.id)) {
      const address = anchoredAddress(r);
      if (!address) continue;
      const distinct = [address.id, address.from, address.to].join(":");
      if (keys.has(distinct)) continue;
      const found = await original(audience, spaces, address);
      if (!found) continue;
      keys.add(distinct);
      links.push({ ...found, matched: "related", via: m.id });
      if (++n >= 2) break;
    }
  }
  return links;
}
