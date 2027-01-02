import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../../core/app.ts";
import { all, type Db, iterate, one, run, tx } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { classExclusion, type ClassRule } from "../../../kernel/modules/context-classes.ts";
import { readProcess } from "../read-process.ts";
import type { Encode, Refused } from "./encode-refused.ts";
import { nearestPacked, pack } from "./vector-codec.ts";

/**
 * A Wiki page's own vectors (docs/v2/context/recall.md): one of its title and summary, one of every stretch
 * of its body. Questions (`asks`) find a page only when someone wrote the right one; the body is what
 * answers them, and is long enough that one vector of the whole page would be about nothing in particular.
 */
export type PageSection = { heading: string; from: number; to: number };
export type PageVectorHit = { id: string; score: number; section?: PageSection };

/** Characters of one stretch; a heading starts a new one once the last holds `SMALL`. */
const SECTION = 1400;
const SMALL = 300;
const MAX_SECTIONS = 24;

/** References and long addresses say nothing about what a passage is about. */
const plain = (text: string) => text
  .replace(/\]\((?:src|mem|msg):[^)\s]*\)/g, "]")
  .replace(/\b(?:src|mem|msg):[\w-]+(?:#L\d+(?:-L?\d+)?)?/g, "")
  .replace(/https?:\/\/\S{60,}/g, (u) => u.slice(0, 60))
  .replace(/[ \t]+/g, " ")
  .trim();

/** The page as it is embedded: title and summary first, then its body in stretches with their lines (1-based). */
export function pageSections(title: string, summary: string, body: string): (PageSection & { text: string })[] {
  const out = [{ heading: "", from: 0, to: 0, text: plain(`${title}\n${summary}`) }];
  const lines = body.split("\n");
  let from = 0, size = 0, heading = "", fence = false;
  const close = (end: number) => {
    const text = plain(lines.slice(from, end).join("\n"));
    if (text) out.push({ heading, from: from + 1, to: end, text: `${title}\n${text}` });
    from = end;
    size = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    const head = fence ? null : /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (size && ((head && size > SMALL) || size + lines[i].length > SECTION)) close(i);
    if (head) heading = !size || !heading ? head[1] : heading;
    size += lines[i].length + 1;
  }
  close(lines.length);
  return out.slice(0, MAX_SECTIONS + 1);
}

type Stored = PageSection & { key: string };
const keyOf = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 16);

function describeSections(sections: PageSection[], keys: string[]) {
  return JSON.stringify(sections.map(({ heading, from, to }, i): Stored => ({ heading, from, to, key: keys[i] })));
}

/** 移页后别名和栏目也会改变文件哈希。只在所有段落的内容、标题和行号仍一致时沿用版本。 */
export async function checkMovedPageVectors(app: App, id: string, hash: string) {
  const row = await one<{ sections: string; title: string; summary: string; body: string }>(app.db,
    `select v.sections, p.title, p.summary, p.body from page_vectors v join pages p on p.id=v.page_id and p.space_id=v.space_id
     where p.id=? and p.hash=? and v.hash<>p.hash`, id, hash);
  if (!row) return;
  const sections = pageSections(row.title, row.summary, row.body);
  if (describeSections(sections, sections.map(s => keyOf(s.text))) !== row.sections) return;
  await run(app.db, "update page_vectors set hash=? where page_id=?", hash, id);
}

/** Pages whose vectors are missing or were made of an earlier text. An id starts with the page's space: the index need not hold that too. */
export const pendingPages = async (app: App, spaces?: readonly string[]) =>
  (await all<{ id: string }>(app.db, "select p.id from pages p left join page_vectors v on v.page_id = p.id where v.hash is null or v.hash <> p.hash"))
    .filter(({ id }) => !spaces || spaces.includes(id.slice(0, id.indexOf("/")))).length;
type PendingPage = { id: string; space_id: string; title: string; summary: string; body: string; hash: string };
/** The latest of them. Which ones is told by the index, so that asking while there are none does not read every page for its date. */
const latestPending = (app: App, spaces: readonly string[] | undefined, limit: number) => all<PendingPage>(app.db, `select id, space_id, title, summary, body, hash from pages
  where id in (select p.id from pages p left join page_vectors v on v.page_id = p.id where v.hash is null or v.hash <> p.hash)${spaces ? ` and space_id in (${spaces.map(() => "?").join(",") || "null"})` : ""}
  order by updated_at desc limit ?`, ...(spaces ?? []), limit);

/**
 * Embed the latest pages with `encode` (embeddings.ts, which holds the provider and the model's gate), as many as have
 * about `size` new stretches between them. A stretch that reads as before keeps its vector: a page gains a question or a
 * paragraph far more often than it is rewritten.
 */
export async function embedPages(app: App, spaces: readonly string[] | undefined, size: number, refused: Refused, encode: Encode): Promise<number> {
  const said = (p: PendingPage) => `${p.id} ${p.hash}`;
  const batch: { page: PendingPage; sections: ReturnType<typeof pageSections>; keys: string[]; known: Map<string, Uint8Array> }[] = [], texts = new Map<string, string>();
  for (const page of refused.pick(await latestPending(app, spaces, size + refused.size), said, size)) {
    if (texts.size >= size) break;
    const sections = pageSections(page.title, page.summary, page.body), keys = sections.map((s) => keyOf(s.text));
    const old = await one<{ sections: string; embedding: Uint8Array }>(app.db, "select sections, embedding from page_vectors where page_id = ?", page.id);
    const known = new Map<string, Uint8Array>();
    if (old) {
      const was = json<Stored[]>(old.sections, []), bytes = was.length ? old.embedding.byteLength / was.length : 0;
      if (Number.isInteger(bytes)) was.forEach((s, i) => known.set(s.key, old.embedding.subarray(i * bytes, (i + 1) * bytes)));
    }
    keys.forEach((k, i) => { if (!known.has(k)) texts.set(k, sections[i].text); });
    batch.push({ page, sections, keys, known });
  }
  const vectors = texts.size ? await encode([...texts.values()]) : [];
  if (!vectors) return 0;
  const made = new Map([...texts.keys()].map((k, i) => [k, vectors[i]]));
  for (const { page, sections, keys, known } of batch) {
    const kept: { section: PageSection; key: string; row: Uint8Array }[] = [];
    let error: Error | undefined;
    keys.forEach((key, i) => {
      const v = known.get(key) ?? made.get(key)!;
      if (v instanceof Error) error = v; else kept.push({ section: sections[i], key, row: v instanceof Float32Array ? pack(v) : v });
    });
    await tx(app.db, async () => {
      // Changed or removed while it was being embedded: left for the next round.
      if (!kept.length || (await one<{ hash: string }>(app.db, "select hash from pages where id = ?", page.id))?.hash !== page.hash) return;
      await run(app.db, "delete from page_vectors where page_id = ?", page.id);
      // A stored vector of another length is from a model that is gone: the whole page is made again next time.
      if (kept.some((k) => k.row.byteLength !== kept[0].row.byteLength)) return;
      // Without the stretches the service would not take it is found by the others, and still waits for those.
      await run(app.db, "insert into page_vectors(page_id, space_id, hash, sections, embedding) values(?,?,?,?,?)", page.id, page.space_id, error ? "" : page.hash,
        describeSections(kept.map((k) => k.section), kept.map((k) => k.key)), Buffer.concat(kept.map((k) => k.row)));
    });
    refused.note(said(page), error ?? null);
  }
  return batch.length;
}

export const forgetPageVectors = async (app: App, id: string) => { await run(app.db, "delete from page_vectors where page_id = ?", id); };

export type PageVectorOptions = {
  spaces?: readonly string[]; limit: number;
  /** Pages of a closed subclass are not scored (search/context-off.ts). */
  excludePageClasses?: readonly ClassRule[];
};

/** In the read process: every page by its closest stretch. */
export async function scanPageVectors(db: Db, q: Float32Array, opts: PageVectorOptions): Promise<PageVectorHit[]> {
  if (opts.spaces?.length === 0) return [];
  const where = ["1 = 1"], params: SQLInputValue[] = [];
  if (opts.spaces) { where.push("v.space_id in (select value from json_each(?))"); params.push(JSON.stringify(opts.spaces)); }
  const closed = opts.excludePageClasses && classExclusion(opts.excludePageClasses, { kind: "p.kind", slug: "p.slug" });
  if (closed) { where.push(closed.sql); params.push(...closed.params); }
  const hits: { id: string; score: number; at: number; sections: string }[] = [];
  for await (const row of iterate<{ page_id: string; sections: string; embedding: Uint8Array }>(db,
    `select v.page_id, v.sections, v.embedding from page_vectors v join pages p on p.id = v.page_id where ${where.join(" and ")}`, ...params)) {
    const best = nearestPacked(q, row.embedding);
    if (best) hits.push({ id: row.page_id, ...best, sections: row.sections });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit).map(({ id, score, at, sections }) => {
    const s = json<Stored[]>(sections, [])[at];
    return { id, score, ...(s?.from ? { section: { heading: s.heading, from: s.from, to: s.to } } : {}) };
  });
}

export const pageVectorMatches = (app: App, q: Float32Array, opts: PageVectorOptions) =>
  readProcess(app, "vector").request<PageVectorHit[]>({ op: "page-vectors", vector: q, options: opts }, 30_000);
