import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { truncate } from "../../core/util.ts";
import { entryCite, entryCiteOpen, entryCiteText, entryCiteView, type EntryCite } from "../sources/shared/cites.ts";

/**
 * Lines of share entries (sources/shared/cites.ts) quoted for a writer or a checker who reads them
 * through the entry (wiki/verify.ts): under the entry's id, never the original's.
 */

/** A citation as written: the id or path after `src:`, and its lines. */
export type Cited = { ref: string; lineStart: number | null; lineEnd: number | null };

/** The cited lines of a text, numbered: a whole-source citation gives its first 40. */
export function quoted(text: string, c: Cited) {
  const lines = text.split("\n");
  const a = Math.max(1, c.lineStart ?? 1);
  const b = Math.min(lines.length, c.lineEnd ?? (c.lineStart ? c.lineStart : Math.min(lines.length, 40)));
  return { a, b, quote: lines.slice(a - 1, b).map((l, i) => `${a + i}: ${truncate(l, 300)}`).join("\n") };
}

/**
 * A cited share entry (sources/shared/cites.ts) quoted for a reader who reads it through the entry, in
 * `readSpaces`: the original's lines under the entry's id. One revoked or whose original was deleted says
 * so to whoever may know; anything else (not their entry, the original's limits) is left out (null).
 * The original's own space is never added to what they read.
 */
export async function entryExcerpt(app: App, e: EntryCite, c: Cited, userId: string, readSpaces: string[]): Promise<string | null> {
  if (!readSpaces.includes(e.entry.spaceId)) return null;
  const v = await entryCiteView(app, userId, e);
  if (v.note) return `### src:${e.entry.id}：${v.note}`;
  if (v.state !== "active" || await entryCiteOpen(app, userId, e) !== true) return null;
  const { a, b, quote } = quoted(await entryCiteText(app, e), c);
  return `### src:${e.entry.id}#L${a}-L${b}（${v.title}）\n${quote}`;
}

/**
 * What a writer reads only through share entries (sources/shared/cites.ts): the lines the page already
 * cites through an entry, and entries named in the plan or the owner's words, quoted under the entries'
 * ids. Through the entry only: the original's space is not added to what the writer reads, and a chat's
 * profile and findings are not given (chat-brief.ts keeps to the writer's own spaces). "" when none.
 */
export async function entryLines(app: App, spaceId: string, slug: string | null, texts: (string | null | undefined)[], userId: string, readSpaces: string[], budget = 8000) {
  const cites: Cited[] = !slug ? [] : (await all<{ entry_id: string; line_start: number | null; line_end: number | null }>(app.db,
    "select distinct c.entry_id, c.line_start, c.line_end from page_cites c join pages p on p.id = c.page_id where p.space_id = ? and p.slug = ? and c.entry_id is not null order by c.entry_id, c.line_start",
    spaceId, slug)).map((r) => ({ ref: r.entry_id, lineStart: r.line_start, lineEnd: r.line_end }));
  for (const t of texts) for (const m of (t ?? "").matchAll(/\bsrc:([A-Za-z0-9_-]+)(?:#L(\d+)(?:-L?(\d+))?)?/g))
    cites.push({ ref: m[1], lineStart: m[2] ? Number(m[2]) : null, lineEnd: m[3] ? Number(m[3]) : m[2] ? Number(m[2]) : null });
  const parts: string[] = [];
  const seen = new Set<string>();
  let used = 0;
  for (const c of cites) {
    const key = `${c.ref}#${c.lineStart}-${c.lineEnd}`;
    const e = seen.has(key) ? null : await entryCite(app, c.ref);
    seen.add(key);
    const part = e && await entryExcerpt(app, e, c, userId, readSpaces);
    if (!part) continue;
    if (used + part.length > budget) {
      parts.push("（还有条目没有列出）");
      break;
    }
    used += part.length;
    parts.push(part);
  }
  return parts.length ? `## 经分享条目读到的材料行（宿主按引用摘出）\n\n这些材料你只能经分享条目读：引用时写 src:<条目 id>，行号就是这里的行号，不要换成别的 id。\n\n${parts.join("\n\n")}` : "";
}
