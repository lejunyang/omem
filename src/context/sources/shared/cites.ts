import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { sourceVisibleViaEntry } from "../../../kernel/identity/visibility.ts";
import { canonicalSourceId } from "../links/cite-anchors.ts";
import type { EntryState } from "./access.ts";
import { getEntry, liveEntry, type SourceEntry } from "./entries.ts";

/**
 * Citing a share entry (`src:<entryId>`, docs/v2/restructure/proposals.md §2.5) in a page, a memory, an
 * item or a shared line. The citation keeps two ids: the entry's, for who may read it and whether it
 * still stands, and the original's, for its text, hash and line numbers. Readers are judged through the
 * entry (./access.ts, kernel/identity/visibility.ts `sourceVisibleViaEntry`), never through the
 * original's own space; two entries of one original are judged apart. Nothing here changes those rules.
 *
 * Items, memories and asks import this (items/work/evidence.ts is reached from kernel/asks): it keeps to
 * light modules. Not ./access.ts, nor links/duplicates.ts, which pull in search and runs and close an
 * import cycle through kernel/asks; the entry view below makes the same calls as `resolveEntry` there.
 */
export const ENTRY_REVOKED = "分享条目已撤销";
export const ORIGINAL_GONE = "原材料已删除";

type Original = { id: string; space_id: string; hash: string; title: string; uri: string; kind: string; visibility: string; meta: string; deleted_at: string | null };
export type EntryCite = { entry: SourceEntry; originalId: string; state: EntryState; original: Original | null };

/** What `src:<id>` stands for when `id` names a share entry (null when it does not). Nobody is judged here. */
export async function entryCite(app: App, id: string): Promise<EntryCite | null> {
  const entry = await getEntry(app, id);
  if (!entry) return null;
  const originalId = await canonicalSourceId(app, entry.sourceId);
  const original = await one<Original>(app.db, "select id, space_id, hash, title, uri, kind, visibility, meta, deleted_at from sources where id = ?", originalId) ?? null;
  return { entry, originalId, original, state: entry.revokedAt ? "revoked" : !original || original.deleted_at ? "gone" : "active" };
}

/** Why the citation no longer stands, the same for every reader: revoked, or the original deleted. Null while it stands. */
export const entryCiteClosed = (c: EntryCite) => (c.state === "revoked" ? ENTRY_REVOKED : c.state === "gone" ? ORIGINAL_GONE : null);

/** The original's text now (only for an entry that stands; the caller has judged the reader). */
export const entryCiteText = async (app: App, c: EntryCite) =>
  c.state === "active" ? (await one<{ text: string }>(app.db, "select text from sources where id = ?", c.originalId))?.text ?? "" : "";

/** Whether this person may read the cited text through the entry now; "check" while Feishu decides (nothing is asked here). */
export async function entryCiteOpen(app: App, userId: string, c: EntryCite): Promise<boolean | "check"> {
  return c.state === "active" ? await sourceVisibleViaEntry(app, userId, c.originalId, c.entry.spaceId) : false;
}

export type EntryCiteView = { state: EntryState | "hidden"; title: string; uri: string; note?: string };
const HIDDEN: EntryCiteView = { state: "hidden", title: "", uri: "" };

/**
 * A cited entry as this person is shown it, as ./access.ts `resolveEntry` decides (its 404 and 403 are
 * "hidden" here): hidden from whoever may not read the entry's space or, while it stands, the original
 * through it; the original's title and path only while it stands and they may; otherwise its state and
 * why. No viewer: hidden.
 */
export async function entryCiteView(app: App, viewer: string | undefined, c: EntryCite): Promise<EntryCiteView> {
  if (!viewer || !await can(app, viewer, "sources.view", c.entry.spaceId)) return HIDDEN;
  if (c.state !== "active") return { state: c.state, title: "", uri: "", note: c.state === "revoked" ? ENTRY_REVOKED : ORIGINAL_GONE };
  if (await entryCiteOpen(app, viewer, c) === false) return HIDDEN;
  return { state: "active", title: c.original!.title, uri: c.original!.uri };
}

/**
 * Whether the readers of the entry's space read the original through it as they read the space's own
 * materials: it stands, and the original is neither restricted by hand (only its viewers would) nor a
 * copy of one person's Feishu (never read through an entry).
 */
function openToSpace(c: EntryCite) {
  return c.state === "active" && c.original!.visibility !== "restricted" && !json<{ perReader?: unknown }>(c.original!.meta, {}).perReader;
}

/**
 * The entry a citation of `id` (an original, or an entry) can use in this space: one that stands there
 * for the same original and that the space's readers read as their own materials. Null when there is none.
 */
export async function entryIn(app: App, id: string, spaceId: string): Promise<string | null> {
  const cited = await entryCite(app, id);
  if (cited && cited.entry.spaceId === spaceId) return openToSpace(cited) ? cited.entry.id : null;
  const original = cited ? cited.originalId : await canonicalSourceId(app, id);
  const live = await liveEntry(app, original, spaceId);
  const c = live && await entryCite(app, live.id);
  return c && openToSpace(c) ? c.entry.id : null;
}
