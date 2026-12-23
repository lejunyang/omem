import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { canonicalSourceId } from "../sources/links/duplicates.ts";
import { extractCites, indexPage, pageFile, parsePage, removeIndex, resolveSourceRef, savePageEdit } from "../wiki/pages/storage.ts";
import type { HeldPage, Hold } from "./held.ts";
import type { Passages } from "./passages.ts";

/**
 * What a page shows where a paragraph rested on something deleted, until it is written again. The mark after it (not
 * shown: a comment) says which deletion and which paragraph, for whoever writes it again and for taking it back.
 */
const COVERED = "这一段的依据已删除，正在重写";
const mark = (erasureId: string, n: number) => `<!--erased:${erasureId}:${n}-->`;

/** The stretches of a page that stand or go on their own: paragraphs, and the entries of a list one by one. */
function paragraphs(body: string): string[] {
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

const rests = (app: App, spaceId: string, p: string, gone: CiteGone, memories: ReadonlySet<string>) =>
  extractCites(p).some((c) => { const s = resolveSourceRef(app, spaceId, c.ref); return !!s && gone(canonicalSourceId(app, s.id), c.lineStart, c.lineEnd); })
  || [...p.matchAll(/\bmem:([A-Za-z0-9_-]+)/g)].some((m) => memories.has(m[1]));

const split = (id: string) => ({ spaceId: id.slice(0, id.indexOf("/")), slug: id.slice(id.indexOf("/") + 1) });

/** What a page says from what is deleted: all of it, or the paragraphs that cite it. */
export function pageTexts(app: App, id: string, only: boolean, gone: CiteGone, memories: ReadonlySet<string>): string[] {
  const { spaceId, slug } = split(id), file = pageFile(app, spaceId, slug);
  if (!existsSync(file)) return [];
  const { meta, body } = parsePage(readFileSync(file, "utf8"));
  return only ? [meta.title, meta.summary ?? "", ...(meta.asks ?? []), body] : paragraphs(body).filter((p) => rests(app, spaceId, p, gone, memories));
}

function cover(app: App, spaceId: string, body: string, erasureId: string, gone: CiteGone, memories: ReadonlySet<string>, passages: Passages) {
  const parts: [string, string][] = [];
  const next = paragraphs(body).map((p) => {
    if (!rests(app, spaceId, p, gone, memories) && !passages.find(p, true).length) return p;
    const at = mark(erasureId, parts.length);
    parts.push([at, p]);
    return `${/^\s*([-*+]|\d+[.)])\s/.exec(p)?.[0] ?? /^#{1,6}\s/.exec(p)?.[0] ?? ""}${COVERED}${at}`;
  });
  return { parts, body: next.join("\n") };
}

/** Inside the caller's transaction; the library is committed by the caller once that is through. */
export function hidePage(app: App, hold: Hold, erasureId: string, id: string, only: boolean, gone: CiteGone, memories: ReadonlySet<string>, passages: Passages) {
  const { spaceId, slug } = split(id), file = pageFile(app, spaceId, slug);
  if (!existsSync(file)) return false;
  const raw = readFileSync(file, "utf8");
  // How each citation stood when it was written comes back with the page.
  const createdAt = one<{ at: string | null }>(app.db, "select created_at at from pages where id = ?", id)?.at ?? null;
  hold.copy("page_cites", "page_id = ?", id);
  hold.copy("cite_anchors", "holder = ?", `page:${id}`);
  if (only) {
    hold.keep("page", id, { spaceId, slug, raw, createdAt } satisfies HeldPage);
    removeIndex(app, id);
    rmSync(file);
    return true;
  }
  const page = parsePage(raw), covered = cover(app, spaceId, page.body, erasureId, gone, memories, passages);
  // Its summary and the questions it answers cite nothing: only what repeats the deleted text word for word goes.
  const summary = page.meta.summary && passages.scrub(page.meta.summary, true);
  const asks = page.meta.asks?.filter((a) => !passages.find(a, true).length);
  hold.keep("page", id, { spaceId, slug, raw, createdAt, parts: covered.parts } satisfies HeldPage);
  savePageEdit(app, spaceId, slug, { ...page.meta, ...(summary ? { summary } : {}), ...(asks ? { asks } : {}) }, covered.body);
  return true;
}

/** Puts a page back; of one that stayed, the paragraphs still covered. One written anew or deleted since is left as it is now. */
export function restorePage(app: App, p: HeldPage) {
  const file = pageFile(app, p.spaceId, p.slug), held = parsePage(p.raw);
  if (!!p.parts !== existsSync(file)) return;
  if (!p.parts) {
    writeFileSync(file, p.raw);
    indexPage(app, p.spaceId, p.slug, held.meta, held.body, new Date().toISOString(), { fromId: `${p.spaceId}/${p.slug}` }, p.createdAt ?? undefined);
    return;
  }
  const now = parsePage(readFileSync(file, "utf8"));
  let body = now.body;
  for (const [at, was] of p.parts) body = body.replace(new RegExp(`^.*${at}`, "m"), () => was);
  savePageEdit(app, p.spaceId, p.slug, { ...now.meta, summary: held.meta.summary, asks: held.meta.asks }, body);
}
