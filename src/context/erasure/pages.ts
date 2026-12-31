import { maybe, seqFilter, seqMap } from "../../core/seq.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import type { Citation } from "../shared/addresses/markdown.ts";
import { canonicalSourceId } from "../sources/links/duplicates.ts";
import { forgetPageVectors } from "../search/vectors/page-vectors.ts";
import { incomingFiles, incomingPath, pageText } from "./incoming-files.ts";
import { extractCites, indexPage, pageFile, parsePage, removeIndex, resolveSourceRef, savePageEdit } from "../wiki/pages/storage.ts";
import type { HeldPage, Hold } from "./held.ts";
import type { Gone } from "./gone.ts";

/**
 * What a page shows where a paragraph rested on something deleted, until it is written again. The mark after it (not
 * shown: a comment) says which deletion and which paragraph, for whoever writes it again and for taking it back.
 */
const COVERED = "这一段的依据已删除，正在重写";
const mark = (erasureId: string, n: number) => `<!--erased:${erasureId}:${n}-->`;
/** The marks in a page, each with its deletion. */
export const marksIn = (body: string) => [...body.matchAll(/<!--erased:([\w-]+):\d+-->/g)].map((m) => ({ mark: m[0], erasure: m[1] }));

/** The stretches of a page that stand or go on their own: paragraphs, and the entries of a list one by one. */
export function paragraphs(body: string): string[] {
  const out: string[] = [];
  let fence = false, open = false;
  for (const line of body.split("\n")) {
    const edge = /^\s*(```|~~~)/.test(line);
    const starts = !fence && (/^\s*([-*+]|\d+[.)])\s/.test(line) || /^#{1,6}\s/.test(line));
    if (!line.trim() && !fence) { out.push(line); open = false; }
    else if (open && !starts) out[out.length - 1] += `\n${line}`;
    else { out.push(line); open = !/^#{1,6}\s/.test(line); }
    if (edge) fence = !fence;
  }
  return out;
}

export type CiteGone = (sourceId: string, from: number | null, to: number | null) => boolean;

export function evidenceRef({ ref, lineStart, lineEnd }: Citation) {
  const target = ref.startsWith("omem:") ? ref : "src:" + ref;
  if (!lineStart) return target;
  return target + "#L" + lineStart + (lineEnd && lineEnd !== lineStart ? "-L" + lineEnd : "");
}

/** What a paragraph cites, split into what is deleted and what is left. */
async function cites(app: App, spaceId: string, p: string, gone: CiteGone, memories: ReadonlySet<string>) {
  const out = { gone: false, left: new Set<string>() };
  const put = (deleted: boolean, ref: string) => { if (deleted) out.gone = true; else out.left.add(ref); };
  for (const c of extractCites(p)) {
    const s = await resolveSourceRef(app, spaceId, c.ref);
    if (s) put(gone(await canonicalSourceId(app, s.id), c.lineStart, c.lineEnd), evidenceRef({ ...c, ref: s.entryId ?? s.id }));
  }
  for (const m of p.matchAll(/\bmem:([A-Za-z0-9_-]+)/g)) put(memories.has(m[1]), m[0]);
  return out;
}
const rests = async (...at: Parameters<typeof cites>) => (await cites(...at)).gone;

export const split = (id: string) => ({ spaceId: id.slice(0, id.indexOf("/")), slug: id.slice(id.indexOf("/") + 1) });

/** What a page says from what is deleted: all of it, or the paragraphs that cite it. */
export async function pageTexts(app: App, id: string, only: boolean, gone: CiteGone, memories: ReadonlySet<string>): Promise<string[]> {
  const { spaceId, slug } = split(id), file = pageFile(app, spaceId, slug);
  const raw = await pageText(app, file);
  if (raw === undefined) return [];
  const { meta, body } = parsePage(raw);
  return only ? [meta.title, meta.summary ?? "", ...(meta.asks ?? []), body] : await seqFilter(paragraphs(body), (p) => rests(app, spaceId, p, gone, memories));
}

/** `left`: what each covered paragraph still has to stand on, by its mark. `from`: a page covered again (another device's copy) goes on counting. */
async function cover(app: App, spaceId: string, body: string, erasureId: string, gone: CiteGone, memories: ReadonlySet<string>, text: Gone) {
  const parts: [string, string][] = [], left: Record<string, string[]> = {};
  const from = marksIn(body).filter((m) => m.erasure === erasureId).length;
  const next = await seqMap(paragraphs(body), async (p) => {
    const has = await cites(app, spaceId, p, gone, memories);
    if (!has.gone && !await text.in(p, spaceId)) return p;
    const at = mark(erasureId, from + parts.length);
    parts.push([at, p]);
    left[at] = [...has.left];
    return `${/^\s*([-*+]|\d+[.)])\s/.exec(p)?.[0] ?? /^#{1,6}\s/.exec(p)?.[0] ?? ""}${COVERED}${at}`;
  });
  return { parts, left, body: next.join("\n") };
}

/** Inside the caller's transaction; the library is committed by the caller once that is through. Returns what each covered paragraph still stands on; null when there is no such page. */
export async function hidePage(app: App, hold: Hold, erasureId: string, id: string, only: boolean, gone: CiteGone, memories: ReadonlySet<string>, text: Gone): Promise<Record<string, string[]> | null> {
  const { spaceId, slug } = split(id), file = pageFile(app, spaceId, slug);
  const raw = await pageText(app, file), assets = incomingFiles.get(app);
  if (raw === undefined) return null;
  // How each citation stood when it was written comes back with the page.
  const createdAt = (await one<{ at: string | null }>(app.db, "select created_at at from pages where id = ?", id))?.at ?? null;
  await hold.copy("page_cites", "page_id = ?", id);
  await hold.copy("cite_anchors", "holder = ?", `page:${id}`);
  if (only) {
    await hold.keep("page", id, { spaceId, slug, raw, createdAt } satisfies HeldPage);
    await removeIndex(app, id);
    if (assets) await assets.remove(incomingPath(app.home, file));
    else rmSync(file);
    return {};
  }
  const page = parsePage(raw), covered = await cover(app, spaceId, page.body, erasureId, gone, memories, text);
  // Its title, its summary and the questions it answers cite nothing: only what repeats the deleted text goes.
  const title = await text.take(page.meta.title, spaceId), summary = page.meta.summary && await text.take(page.meta.summary, spaceId);
  const asks = await maybe(page.meta.asks, (xs) => seqFilter(xs, async (a) => !await text.in(a, spaceId)));
  await hold.keep("page", id, { spaceId, slug, raw, createdAt, parts: covered.parts } satisfies HeldPage);
  const meta = { ...page.meta, ...(title ? { title } : {}), ...(summary ? { summary } : {}), ...(asks ? { asks } : {}) };
  await savePageEdit(app, spaceId, slug, meta, covered.body, undefined, assets && (async (path, contents) => {
    const target = await assets.get(incomingPath(app.home, path));
    if (!target) throw new Error("加密导入区缺少待清理的页面");
    await assets.replace(target, contents);
  }));
  // Of the text as it was, its headings among them: made again from what is left.
  await forgetPageVectors(app, id);
  return covered.left;
}

/** Puts a page back; of one that stayed, the paragraphs still covered. One written anew or deleted since is left as it is now. */
export async function restorePage(app: App, p: HeldPage) {
  const file = pageFile(app, p.spaceId, p.slug), held = parsePage(p.raw);
  if (!!p.parts !== existsSync(file)) return;
  if (!p.parts) {
    writeFileSync(file, p.raw);
    await indexPage(app, p.spaceId, p.slug, held.meta, held.body, new Date().toISOString(), { fromId: `${p.spaceId}/${p.slug}` }, p.createdAt ?? undefined);
    return;
  }
  const now = parsePage(readFileSync(file, "utf8"));
  let body = now.body;
  for (const [at, was] of p.parts) body = body.replace(new RegExp(`^.*${at}`, "m"), () => was);
  await savePageEdit(app, p.spaceId, p.slug, { ...now.meta, title: held.meta.title, summary: held.meta.summary, asks: held.meta.asks }, body);
}
