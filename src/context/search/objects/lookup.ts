import { seqMap } from "../../../core/seq.ts";
import { addressOf, hrefFor, withRange } from "../../shared/addresses/address.ts";
import { sourceAddress } from "../../shared/addresses/source.ts";
import { resolveAddress } from "../../shared/addresses/resolve.ts";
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
export const redactLinks = (s: string) => s.replace(/\[[^\]]*]\([^)]*\)|\[\[[^\]]*]]|(?:src|mem|msg|page|item|run|pf|sf|req|omem|chat|person|wiki|conv):[^\s）)]+|https?:\/\/[^\s]+/gi, "…");
const clean = (s: string) => redactLinks(s).replace(/[\r\n\t]+/g, " ").trim().slice(0, 140);
/** 只给最终入选的入口生成可读路径。日志、版本、游标和原件回读仍按编号核对。 */
async function visible<T extends Match>(audience: Audience, r: T): Promise<T> {
  const a = isPage(r) ? { space: r.space, kind: "wiki" as const, path: r.id.slice(r.space.length + 1) }
    : await sourceAddress(audience.app, r.id);
  const href = a ? hrefFor(withRange(a, r.from, r.to)) : undefined;
  return { ...r, ...(href && { href }), title: clean(r.title), ...(r.hint && { hint: clean(r.hint) }) };
}

/** 直接贴来一个链接时只按它找。链接失效、不可见或不是本类对象时，不改按同名标题猜。 */
async function lookupQuery(audience: Audience, query: string) {
  if (!query.startsWith("omem:")) return query.slice(0, 500);
  const address = addressOf(query);
  if (!address || address.kind === "lines" || address.kind === "profiles") return "";
  const target = await resolveAddress(audience.app, address, audience.readers, audience.spaces);
  if (target?.type === "page") return `page:${target.space}/${target.slug}`;
  if (target?.type === "source") return "src:" + target.id + (target.from ? `#L${target.from}-L${target.to}` : "");
  return "";
}

export function windowOf<T>(all: T[], limit: number, cursor: string | undefined, conditions: unknown[]) {
  const stamp = () => sha256(JSON.stringify([...conditions, all]));
  let start = 0;
  if (cursor !== undefined) {
    const [offset, signature, ...extra] = cursor.split(".");
    start = Number(offset);
    if (extra.length || !Number.isSafeInteger(start) || start < 1 || start >= all.length || signature !== sha256(offset + stamp()))
      throw new HttpError(409, "查询条件、结果或阅读范围已改变，请从第一页重新查");
  }
  const entries = all.slice(start, start + limit);
  const end = start + entries.length;
  const next = end < all.length ? end + "." + sha256(end + stamp()) : undefined;
  return { entries, next };
}

/** The continuation identifies this ordered set under these readers. Never resume by offset alone. */
export async function findObjects(audience: Audience, request: Request): Promise<ObjectResults> {
  return dbTurn(async () => {
    const { cursor, mode, scope = "all" } = request;
    const limit = Math.max(1, Math.min(12, request.limit ?? 3));
    const input = request.query.trim();
    const query = await lookupQuery(audience, input);
    const focus = mode === "definitions" || mode === "wiki" || mode === "products" ? mode : undefined;
    const useTerms = !!focus || mode === "usage" || mode === "linked";
    const expand = mode === "linked" || mode === "relations";
    const docs = query ? await catalog(audience, scope, focus) : [];
    // Do not promote a page or alias just because it mentions an inaccessible target id.
    for (const doc of docs) for (const key of doc.keywords) key.text = redactLinks(key.text);
    const candidates = rank(query, docs, useTerms && !input.startsWith("omem:"))
      .filter(c => !input.startsWith("omem:") || query === "page:" + c.match.id);
    if (scope !== "pages" && focus !== "wiki") {
      const referenced = await references(audience, query);
      if (!focus) candidates.push(...referenced);
      else for (const r of referenced) {
        const doc = docs.find(d => d.location.id === r.match.id);
        if (doc) candidates.push({ ...r, match: { ...r.match, type: doc.location.type } });
      }
    }
    const all = ordered(candidates);
    const { entries, next } = windowOf(all, limit, cursor, [input, mode, scope, audience.readers, audience.spaces]);
    // Do not follow all plausible pages. A named page, a unique literal title or an exact question can select one.
    const same = (text: string) => text.trim().replace(/[？?。]+$/, "") === query.replace(/[？?。]+$/, "");
    const named = entries.filter(e => isPage(e) && e.matched === "reference");
    const literal = all.filter(e => isPage(e) && (e.matched === "title" && same(e.title) ||
      e.matched === "question" && e.hint && same(e.hint)));
    const selected = named.length ? named : literal.length === 1 && entries.includes(literal[0]) ? literal : [];
    const related = expand && scope === "all" && selected.length ? await neighbors(audience, selected) : [];
    return { entries: await seqMap(entries, r => visible(audience, r)),
      related: await seqMap(related, r => visible(audience, r)), ...(next && { next }) };
  });
}
