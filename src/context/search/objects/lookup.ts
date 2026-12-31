import { dbTurn } from "../../../core/db.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { catalog, type Audience } from "./catalog.ts";
import { neighbors, references, type EvidenceLink } from "./evidence.ts";
import { ordered, rank, type Match } from "./rank.ts";

export const modes = ["exact", "usage", "linked", "relations", "definitions", "wiki", "products"] as const;
export type Mode = typeof modes[number];
export type Request = { query: string; mode: Mode; scope?: "all" | "sources" | "pages"; cursor?: string; limit?: number };
export type ObjectResults = { entries: Match[]; related: EvidenceLink[]; next?: string };
export const isPage = (entry: Match) => entry.type === "page" || entry.type === "case";
export const address = (entry: Match) => (isPage(entry) ? "page:" : "src:") + entry.id +
  (entry.from ? `#L${entry.from}-L${entry.to}` : "");

// A lead can contain a Markdown citation to a different object. Do not send its address before validating it.
const redactLinks = (s: string) => s.replace(/\[[^\]]*]\([^)]*\)|\[\[[^\]]*]]|(?:src|mem|page|item|run):[^\s）)]+|https?:\/\/[^\s]+/gi, "…");
const clean = (s: string) => redactLinks(s).replace(/[\r\n\t]+/g, " ").trim().slice(0, 140);
const visible = <T extends Match>(r: T): T => ({ ...r, title: clean(r.title), ...(r.hint && { hint: clean(r.hint) }) });

/** The continuation identifies this ordered set under these readers. Never resume by offset alone. */
export async function findObjects(audience: Audience, request: Request): Promise<ObjectResults> {
  return dbTurn(async () => {
    const { cursor, mode, scope = "all" } = request;
    const limit = Math.max(1, Math.min(12, request.limit ?? 3));
    const query = request.query.trim().slice(0, 500);
    const focus = mode === "definitions" || mode === "wiki" || mode === "products" ? mode : undefined;
    const useTerms = !!focus || mode === "usage" || mode === "linked";
    const expand = mode === "linked" || mode === "relations";
    const docs = query ? await catalog(audience, scope, focus) : [];
    // Do not promote a page or alias just because it mentions an inaccessible target id.
    for (const doc of docs) for (const key of doc.keywords) key.text = redactLinks(key.text);
    const candidates = rank(query, docs, useTerms);
    if (scope !== "pages" && focus !== "wiki") {
      const referenced = await references(audience, query);
      if (!focus) candidates.push(...referenced);
      else for (const r of referenced) {
        const doc = docs.find(d => d.location.id === r.match.id);
        if (doc) candidates.push({ ...r, match: { ...r.match, type: doc.location.type } });
      }
    }
    const all = ordered(candidates);
    const stamp = () => sha256(JSON.stringify([query, mode, scope, audience.readers, audience.spaces, all]));
    let start = 0;
    if (cursor !== undefined) {
      const [offset, signature, ...extra] = cursor.split(".");
      start = Number(offset);
      if (extra.length || !Number.isSafeInteger(start) || start < 1 || start >= all.length || signature !== sha256(offset + stamp()))
        throw new HttpError(409, "查询条件、结果或阅读范围已改变，请从第一页重新查");
    }
    const entries = all.slice(start, start + limit);
    // Do not follow all plausible pages. A named page, a unique literal title or an exact question can select one.
    const same = (text: string) => text.trim().replace(/[？?。]+$/, "") === query.replace(/[？?。]+$/, "");
    const named = entries.filter(e => isPage(e) && e.matched === "reference");
    const literal = all.filter(e => isPage(e) && (e.matched === "title" && same(e.title) ||
      e.matched === "question" && e.hint && same(e.hint)));
    const selected = named.length ? named : literal.length === 1 && entries.includes(literal[0]) ? literal : [];
    const related = expand && scope === "all" && selected.length ? await neighbors(audience, selected) : [];
    const end = start + entries.length;
    const next = end < all.length ? end + "." + sha256(end + stamp()) : undefined;
    return { entries: entries.map(visible), related: related.map(visible), ...(next && { next }) };
  });
}
