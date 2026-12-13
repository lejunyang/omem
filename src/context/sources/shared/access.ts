import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { sourceReadable, sourcesVisibleViaEntries, sourceVisibleViaEntry, viaEntryVisibleSql, type EntryOf } from "../../../kernel/identity/visibility.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import type { Level, SqlValue } from "../../../kernel/proposals/types.ts";
import { aliasTargets, canonicalSourceId } from "../links/duplicates.ts";
import { getSource, readSource, type Source } from "../store.ts";
import { entriesByIds, getEntry, liveEntriesIn, revokeLive, type SourceEntry } from "./entries.ts";

/**
 * Reading through a share entry, always for a named caller. The entry only stands in for the
 * original's space: the original's restrictions, Feishu check and per-reader copies still decide
 * (kernel/identity/visibility.ts `sourceVisibleViaEntry`). Nothing here widens who reads the original
 * by its own id.
 */
export type EntryState = "active" | "revoked" | "gone";
export type EntryView = {
  id: string; spaceId: string; originalId: string; state: EntryState;
  /** Active entries only: true, or "check" while Feishu has not answered for this reader (no text yet). */
  access: true | "check" | null;
  title: string | null; kind: string | null;
  createdBy: string; createdAt: string; proposalId: string | null;
  revoked: { at: string; by: string | null; reason: string | null } | null;
};
export type EntryRead =
  | { entry: EntryView; state: "revoked" | "gone"; text: null }
  | { entry: EntryView; state: "active"; text: string; lineStart: number; lineEnd: number; lines: number; updatedAt: string };

export const SHARE_KIND = "source.share";
const DENIED = "这份材料只对部分人开放（受限，或要你在飞书里有阅读权限）";

/** The original as it is now; null when it was removed without a tombstone. */
function originalOf(app: App, id: string): Source | null {
  try { return getSource(app, canonicalSourceId(app, id)); } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** A copy carrying what one person's Feishu showed them (sources/intake/member-homing.ts `promotable`): never shared. */
export const perReaderCopy = (s: Pick<Source, "meta">) => !!s.meta.perReader;

const view = (e: SourceEntry, originalId: string, state: EntryState, access: EntryView["access"], s: Source | null): EntryView => ({
  id: e.id, spaceId: e.spaceId, originalId, state, access,
  title: state === "active" ? s?.title ?? null : null, kind: state === "active" ? s?.kind ?? null : null,
  createdBy: e.createdBy, createdAt: e.createdAt, proposalId: e.proposalId,
  revoked: e.revokedAt ? { at: e.revokedAt, by: e.revokedBy, reason: e.revokeReason } : null,
});

/**
 * The entry as this person may see it. Only readers of the target space see it at all (others get
 * "not found"); a revoked entry and a deleted original say so; an active one needs the original's
 * own limits to allow the reader, and carries no text.
 */
export function resolveEntry(app: App, userId: string, entryId: string): EntryView {
  const e = getEntry(app, entryId);
  if (!e) throw new HttpError(404, `条目不存在：${entryId}`);
  return resolveEntryRow(app, userId, e);
}

function resolveEntryRow(app: App, userId: string, e: SourceEntry): EntryView {
  if (!can(app, userId, "sources.view", e.spaceId)) throw new HttpError(404, `条目不存在：${e.id}`);
  const originalId = canonicalSourceId(app, e.sourceId);
  if (e.revokedAt) return view(e, originalId, "revoked", null, null);
  const s = originalOf(app, e.sourceId);
  if (!s || s.deletedAt) return view(e, originalId, "gone", null, null);
  const access = sourceVisibleViaEntry(app, userId, originalId, e.spaceId);
  if (access === false) throw new HttpError(403, DENIED);
  return view(e, originalId, "active", access, s);
}

/** The original's current text through the entry; Feishu is asked first when that is what decides. */
export async function readEntry(app: App, userId: string, entryId: string, range: { from?: number; to?: number } = {}): Promise<EntryRead> {
  const entry = resolveEntry(app, userId, entryId);
  if (entry.state !== "active") return { entry, state: entry.state, text: null };
  if (!(await sourceReadable(app, userId, entry.originalId, entry.spaceId))) throw new HttpError(403, DENIED);
  const r = readSource(app, entry.originalId, range.from, range.to);
  return { entry: { ...entry, access: true }, state: "active", text: r.text, lineStart: r.lineStart, lineEnd: r.lineEnd,
    lines: r.source.lines ?? 0, updatedAt: r.source.updatedAt };
}

/** Live entries of a space this person may read, newest first; ones the original's limits hide are left out. */
export function listEntries(app: App, userId: string, spaceId: string, limit: number): EntryView[] {
  if (!can(app, userId, "sources.view", spaceId)) throw new HttpError(403, "你不能读这个空间的材料");
  const out: EntryView[] = [];
  for (const e of liveEntriesIn(app, spaceId, limit)) {
    try { out.push(resolveEntryRow(app, userId, e)); } catch (error) {
      if (!(error instanceof HttpError && (error.status === 403 || error.status === 404))) throw error;
    }
  }
  return out;
}

/**
 * Of these entries, the ones this person may see in full now (the share proposal's `visibleTo`): live,
 * the original not deleted, and the original's limits answering true through the entry. "check" (Feishu
 * not asked yet) counts as not shown, and nothing asks Feishu here. Entries, merge targets, originals
 * and the reader's permissions on them are each read once for the batch.
 */
export function entriesShownTo(app: App, userId: string, entryIds: string[]): Set<string> {
  const entries = entriesByIds(app, entryIds).filter(e => !e.revokedAt);
  const merged = aliasTargets(app, entries.map(e => e.sourceId));
  const originalId = (e: SourceEntry) => merged.get(e.sourceId) ?? e.sourceId;
  const ids = [...new Set(entries.map(originalId))];
  const kept = new Set(ids.length ? all<{ id: string }>(app.db,
    `select id from sources where id in (${ids.map(() => "?").join(",")}) and deleted_at is null`, ...ids).map(r => r.id) : []);
  const live = entries.filter(e => kept.has(originalId(e)));
  const shown = sourcesVisibleViaEntries(app, userId, live.map(e => ({ originalId: originalId(e), entrySpaceId: e.spaceId })));
  return new Set(live.filter((_, i) => shown[i] === true).map(e => e.id));
}

/**
 * `entriesShownTo` as an SQL condition on an adopted share record (`proposals` row `p`, whose first
 * result is the entry), for leaving hidden records out before a LIMIT: the entry live, the original it
 * resolves to not deleted, and readable through the entry (kernel/identity/visibility.ts
 * `viaEntryVisibleSql`). Every lookup is by key from the record. A merge points the dropped copy's
 * alias straight at the kept one (links/duplicates.ts), so one alias step finds the original.
 */
export function shownEntryWhere(app: App, userId: string): { sql: string; params: SqlValue[] } {
  const readable = viaEntryVisibleSql(app, userId, "e.space_id");
  return { sql: `exists(select 1 from source_entries e
      join sources on sources.id=coalesce((select a.source_id from source_aliases a where a.alias_id=e.source_id),e.source_id)
      join spaces on spaces.id=sources.space_id
      where e.id=substr(json_extract(p.result_refs,'$[0]'),5) and e.revoked_at is null and sources.deleted_at is null and ${readable.sql})`,
  params: readable.params };
}

/**
 * Take a share back: the person who shared it (any time) or a manager of the target space. Every live
 * entry of that original in that space is closed, not only the one named (one left behind would keep
 * the space reading); reading through them says "revoked" afterwards. The original and its entries in
 * other spaces stay as they are. 409 when nothing was live.
 */
export function revokeEntry(app: App, userId: string, entryId: string, reason: string): EntryView {
  const e = getEntry(app, entryId);
  if (!e || (e.createdBy !== userId && !can(app, userId, "sources.view", e.spaceId))) throw new HttpError(404, `条目不存在：${entryId}`);
  if (e.createdBy !== userId && !can(app, userId, "space.manage", e.spaceId)) throw new HttpError(403, "只有分享这份材料的人或目标空间的管理者能撤销条目");
  const why = reason || (e.createdBy === userId ? "分享人收回了分享" : "目标空间管理者撤销了条目");
  if (!revokeLive(app, e.sourceId, canonicalSourceId(app, e.sourceId), e.spaceId, userId, why)) throw new HttpError(409, "这个条目已经撤销");
  const after = getEntry(app, entryId)!;
  return view(after, canonicalSourceId(app, after.sourceId), "revoked", null, null);
}

/**
 * Sharing an entry onward (space → library) is checked here; nothing calls it yet. The entry must be
 * live and its original still shareable, the caller must manage the entry's space, and the original's
 * owner must have allowed that range when sharing (the adopted proposal's `reshare`). A space manager
 * can never widen what the owner allowed.
 */
export function checkReshare(app: App, userId: string, entryId: string, to: Level): { originalId: string; entry: SourceEntry } {
  const e = getEntry(app, entryId);
  if (!e || !can(app, userId, "sources.view", e.spaceId)) throw new HttpError(404, `条目不存在：${entryId}`);
  if (e.revokedAt) throw new HttpError(409, "条目已撤销，不能再分享");
  const s = originalOf(app, e.sourceId);
  if (!s || s.deletedAt) throw new HttpError(409, "原件已删除，不能再分享");
  if (perReaderCopy(s)) throw new HttpError(422, "这份材料带着某个人在飞书里看到的内容，不能分享");
  if (to.level !== "library") throw new HttpError(400, "条目只能再分享到全库");
  if (!can(app, userId, "space.manage", e.spaceId)) throw new HttpError(403, "只有条目所在空间的管理者能提出再分享");
  const share = e.proposalId ? readProposal(app.db, { kind: SHARE_KIND, id: e.proposalId }) : undefined;
  const allowed = (share?.change as { reshare?: string } | undefined)?.reshare;
  if (share?.state !== "applied" || allowed !== "library") throw new HttpError(403, "原件的主人没有允许把它再分享到全库");
  return { originalId: canonicalSourceId(app, e.sourceId), entry: e };
}

/**
 * The trusted resolver search passes to `hitFilter` / `visibleHits` (P14a): a hit id that is a live
 * entry stands for its original, read through the entry's space.
 */
export const entryResolver = (app: App): EntryOf => id => {
  const e = getEntry(app, id);
  return e && !e.revokedAt ? { originalId: canonicalSourceId(app, e.sourceId), entrySpaceId: e.spaceId } : null;
};
