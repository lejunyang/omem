import { seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { sha256, sliceLines } from "../../../../core/util.ts";
import type { Hit } from "../../../../context/search/search.ts";
import { snippet } from "../../../../context/search/snippet.ts";
import { sourceText } from "../../../../context/sources/store.ts";
import type { EntryOf } from "../../../../kernel/identity/visibility.ts";

export type Kind = "material" | "page" | "memory" | "requirement" | "item";
export const KINDS: Record<Kind, string> = { material: "材料", page: "页面", memory: "记忆", requirement: "需求点", item: "事项" };

/**
 * What is judged: lines of a text, named by the text's hash, so that a judgement outlives chunk ids and the rules
 * that cut chunks. A page, a memory, a requirement point or an item is judged whole (lines 0–0).
 */
export type Passage = { kind: Kind; hash: string; from: number; to: number };
export type Found = Passage & {
  /** The row its text is read from: a source (the original, for a share entry), a page, a memory, a requirement point. */
  id: string;
  title: string;
  via: string[];
  rerank?: number;
  /** Text hashes of the other copies of the same chat or document this hit stands for (search.ts `elsewhere`). */
  copies: string[];
};

type Parts = Record<string, string>;
const ROW: Record<Exclude<Kind, "material">, (app: App, id: string) => Parts | undefined | Promise<Parts | undefined>> = {
  page: (app, id) => one<Parts>(app.db, "select title, summary, body from pages where id = ?", id),
  memory: (app, id) => one<Parts>(app.db, "select subject, content from memories where id = ?", id),
  requirement: (app, id) => one<Parts>(app.db, "select title, body, acceptance from req_nodes where id = ?", id),
  item: (app, id) => one<Parts>(app.db, "select title, detail from items where id = ?", id),
};
const whole = async (app: App, kind: Exclude<Kind, "material">, id: string) => Object.values(await ROW[kind](app, id) ?? {}).filter(Boolean).join("\n");

/** Hits as passages; hashes are looked up once per reader. A hit whose row is gone is left out, and a profile: what it says depends on who reads it. */
export function passageReader(app: App) {
  const hashes = new Map<string, string | null>();
  const hashOf = async (id: string) => {
    if (!hashes.has(id)) hashes.set(id, (await one<{ hash: string }>(app.db, "select hash from sources where id = ?", id))?.hash ?? null);
    return hashes.get(id)!;
  };
  return async (hit: Hit, entryOf: EntryOf): Promise<Found[]> => {
    if (hit.type === "profile") return [];
    const kind: Kind = hit.type === "chunk" || hit.type === "symbol" ? "material" : hit.type;
    const id = kind === "material" ? ((await entryOf(hit.sourceId!))?.originalId ?? hit.sourceId!) : hit.id;
    const text = kind === "material" ? null : await whole(app, kind, id);
    const hash = kind === "material" ? await hashOf(id) : text && sha256(text);
    if (!hash) return [];
    return [{
      kind, hash, from: hit.lineStart ?? 0, to: hit.lineEnd ?? 0, id, via: hit.via,
      title: kind === "material" && hit.path && hit.path !== hit.title ? `${hit.title} › ${hit.path}` : hit.title,
      ...(hit.rerank === undefined ? {} : { rerank: hit.rerank }),
      copies: await seqFlatMap(hit.elsewhere ?? [], async (c) => await hashOf(c.sourceId) ?? []),
    }];
  };
}

/** What a judge reads: the lines themselves, or the part of a long text closest to the query. */
export async function passageText(app: App, p: Found, query: string, size: number) {
  return snippet(p.kind === "material" ? sliceLines(await sourceText(app, p.id), p.from, p.to) : await whole(app, p.kind, p.id), query, size);
}

export const linesOf = (p: Passage) => p.to - p.from + 1;
/** Lines two passages of one text share; a whole page or memory shares itself. */
export const shared = (a: Passage, b: Passage) => (a.kind === b.kind && a.hash === b.hash ? Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from) + 1) : 0);
/** The same evidence: half of the shorter one lies in the other (a symbol and the chunk around it, two ways of cutting). */
export const sameEvidence = (a: Passage, b: Passage) => shared(a, b) * 2 >= Math.min(linesOf(a), linesOf(b));
