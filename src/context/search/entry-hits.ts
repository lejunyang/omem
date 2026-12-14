import type { App } from "../../core/app.ts";
import { sourceVisibleViaEntry } from "../../kernel/identity/visibility.ts";
import { entrySourcesFor, type EntrySource } from "../sources/shared/search.ts";
import type { Hit } from "./search.ts";

/**
 * Share entries inside search (docs/v2/restructure/proposals.md §2.5, P14a): the originals this
 * person may read through a live entry are searched besides the requested spaces, and a hit on one
 * is shown as the entry. Only search() builds this; callers ask for it with `SearchOptions.entries`.
 */
export type EntryScope = {
  /** Distinct originals, for the text and vector queries (the original's space only for a plugin embedder's grant). */
  sources: { originalId: string; entryId: string; originalSpaceId: string }[];
  originals: Set<string>;
  /** The entry each original is shown as: the first by target space and entry id. */
  pick: Map<string, EntrySource>;
};

/** What a hit on an original that is not readable on its own shows instead of its text. */
const CHECK_HINT = "（要先核对你在飞书里对这篇文档的阅读权限，读它时会核对）";

/** Null when entries are not asked for, for a federated search (`shared`), or when there is none. */
export function entryScope(app: App, opts: { userId: string; entries?: boolean; shared?: unknown }, spaces: string[] | undefined): EntryScope | null {
  if (!opts.entries || opts.shared) return null;
  const pick = new Map<string, EntrySource>();
  for (const e of entrySourcesFor(app, opts.userId, spaces)) if (!pick.has(e.originalId)) pick.set(e.originalId, e);
  if (!pick.size) return null;
  return { sources: [...pick.values()].map(e => ({ originalId: e.originalId, entryId: e.entryId, originalSpaceId: e.originalSpaceId })), originals: new Set(pick.keys()), pick };
}

/**
 * Hits on an original with an entry here shown as that entry, also when the person may read the
 * original itself (its own chunk counted once already, in the fusion): one shared original keeps one
 * identity whatever spaces are searched. The entry's hit carries the entry id and target space only,
 * keeps the original's lines, and is checked through the entry (`sourceVisibleViaEntry`, not the
 * original's space): not readable, dropped; Feishu not asked yet, the title with a hint and no text
 * (`access: "check"`), and no path either (a heading is body text). Nothing of the original's place is
 * kept: a link outside http(s) becomes `src:<entry>`, a file's folders leave its title and path, and
 * the owner's notes and level go. Returns the hits, and the projected ones with their original's id:
 * the caller no longer checks them by source id, and folds the same chat or document by the original.
 */
export function projectEntryHits(app: App, userId: string, hits: Hit[], scope: EntryScope): { hits: Hit[]; projected: Map<Hit, string> } {
  const projected = new Map<Hit, string>();
  const access = new Map<string, boolean | "check">();
  const out: Hit[] = [];
  for (const h of hits) {
    const entry = h.type === "chunk" && h.sourceId ? scope.pick.get(h.sourceId) : undefined;
    if (!entry) { out.push(h); continue; }
    if (!access.has(entry.originalId)) access.set(entry.originalId, sourceVisibleViaEntry(app, userId, entry.originalId, entry.spaceId));
    const v = access.get(entry.originalId)!;
    if (v === false) continue;
    const { notes: _notes, attention: _attention, ...rest } = h;
    const p: Hit = { ...rest, sourceId: entry.entryId, spaceId: entry.spaceId, uri: h.uri && HTTP.test(h.uri) ? h.uri : `src:${entry.entryId}`,
      title: withoutFolder(h.title, h.uri), path: v === "check" ? "" : withoutFolder(h.path, h.uri),
      ...(v === "check" ? { snippet: CHECK_HINT, access: "check" as const } : {}) };
    projected.set(p, entry.originalId);
    out.push(p);
  }
  return { hits: out, projected };
}

const HTTP = /^https?:\/\//i;

/**
 * A title or chunk path with the original's folder taken off when it names the original's file (a
 * code or config chunk's path is its uri, `uri#symbol` for a symbol; an imported file's title may be
 * the uri or its tail): the file name and the symbol stay. Matched on the whole uri, so a `#` in a file
 * name stays part of the name. Headings and other text are left as they are.
 */
function withoutFolder(s: string, uri: string | undefined): string {
  if (!s || !uri || HTTP.test(uri)) return s;
  const name = uri.slice(Math.max(uri.lastIndexOf("/"), uri.lastIndexOf("\\")) + 1);
  if (name === uri) return s;
  if (s === uri || s.startsWith(`${uri}#`)) return name + s.slice(uri.length);
  return /[\\/]/.test(s) && (uri.endsWith(`/${s}`) || uri.endsWith(`\\${s}`)) ? name : s;
}
