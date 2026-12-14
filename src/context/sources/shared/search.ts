import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import { hasAllSpaces, isOwner } from "../../../kernel/identity/permissions.ts";
import { restrictedSourceFilter } from "../../../kernel/identity/visibility.ts";

/** One original a search may read through a live entry, and the entry it is shown as (`spaceId`: the entry's target). */
export type EntrySource = { originalId: string; entryId: string; spaceId: string; originalSpaceId: string };

/** Entries read per search at most (by target space, then entry id); past this some are left out, nothing is widened. */
const MAX_ENTRIES = 2000;

/**
 * The share entries this person may search through now, computed inside search only (callers never
 * pass it): a live entry whose original (one alias step, as links/duplicates.ts leaves it) is not
 * deleted and not a per-reader copy, targeted at a space they have `sources.view` in and inside
 * `spaces` when given (spaces only narrow), and whose original's restricted list lets them in. The
 * Feishu check is left for after the hit (kernel/identity/visibility.ts `sourceVisibleViaEntry`):
 * a "check" one stays here and is shown by title. Ordered by target space and entry id, so the first
 * entry of an original is the stable pick.
 */
export function entrySourcesFor(app: App, userId: string, spaces?: readonly string[]): EntrySource[] {
  if (!userId || spaces?.length === 0) return [];
  const readers = hasAllSpaces(app, userId) ? null : spacesWithCapability(app, userId, "sources.view");
  const targets = readers === null ? (spaces ? [...spaces] : null) : spaces ? readers.filter(s => spaces.includes(s)) : readers;
  if (targets?.length === 0) return [];
  const where = ["e.revoked_at is null", "sources.deleted_at is null"];
  const params: (string | number)[] = [];
  if (targets) { where.push(`e.space_id in (${targets.map(() => "?").join(",")})`); params.push(...targets); }
  if (!hasAllSpaces(app, userId) && !isOwner(app, userId)) {
    const restricted = restrictedSourceFilter(app, userId);
    where.push(restricted.sql);
    params.push(...restricted.params);
  }
  // A per-reader copy (meta.perReader) is left out here, whoever asks: the outer hitFilter / visibleHits let
  // everything through for someone who sees every space.
  return all<{ original_id: string; id: string; space_id: string; original_space: string; meta: string }>(app.db, `select sources.id original_id, e.id, e.space_id, sources.space_id original_space, sources.meta from source_entries e
    join sources on sources.id=coalesce((select a.source_id from source_aliases a where a.alias_id=e.source_id),e.source_id)
    where ${where.join(" and ")} order by e.space_id, e.id limit ?`, ...params, MAX_ENTRIES)
    .filter(r => !json<{ perReader?: unknown }>(r.meta, {}).perReader)
    .map(r => ({ originalId: r.original_id, entryId: r.id, spaceId: r.space_id, originalSpaceId: r.original_space }));
}
