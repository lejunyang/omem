import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { newId, now } from "../../../core/util.ts";

/**
 * Share entries (docs/v2/restructure/proposals.md §2.5): one row lets one target space read one
 * original in place, always its latest text. No text, chunk or vector is copied; the original keeps
 * its single row in sources. Authorization is in ./access.ts; this file only stores rows.
 */
export type SourceEntry = {
  id: string; spaceId: string; sourceId: string; proposalId: string | null;
  createdBy: string; createdAt: string;
  revokedAt: string | null; revokedBy: string | null; revokeReason: string | null;
};

type Row = { id: string; space_id: string; source_id: string; proposal_id: string | null; created_by: string; created_at: string;
  revoked_at: string | null; revoked_by: string | null; revoke_reason: string | null };
const toEntry = (r: Row): SourceEntry => ({ id: r.id, spaceId: r.space_id, sourceId: r.source_id, proposalId: r.proposal_id,
  createdBy: r.created_by, createdAt: r.created_at, revokedAt: r.revoked_at, revokedBy: r.revoked_by, revokeReason: r.revoke_reason });

export function getEntry(app: App, id: string): SourceEntry | null {
  const r = one<Row>(app.db, "select id,space_id,source_id,proposal_id,created_by,created_at,revoked_at,revoked_by,revoke_reason from source_entries where id=?", id);
  return r ? toEntry(r) : null;
}

/** The live entry of an original in a space, if any (insertEntry keeps it to one). */
export function liveEntry(app: App, sourceId: string, spaceId: string): SourceEntry | null {
  const r = one<Row>(app.db, "select id,space_id,source_id,proposal_id,created_by,created_at,revoked_at,revoked_by,revoke_reason from source_entries where source_id=? and space_id=? and revoked_at is null limit 1", sourceId, spaceId);
  return r ? toEntry(r) : null;
}

/**
 * Add an entry; an original already shared to that space keeps its live entry, which is returned.
 * The check and the insert run without yielding, so two adoptions cannot both add one.
 */
export function insertEntry(app: App, input: { spaceId: string; sourceId: string; proposalId: string | null; createdBy: string }): SourceEntry {
  const existing = liveEntry(app, input.sourceId, input.spaceId);
  if (existing) return existing;
  const id = newId("se");
  run(app.db, "insert into source_entries(id,space_id,source_id,proposal_id,created_by,created_at) values(?,?,?,?,?,?)",
    id, input.spaceId, input.sourceId, input.proposalId, input.createdBy, now());
  return getEntry(app, id)!;
}

/** Close one entry; false when it was already closed. The original and other entries are untouched. */
export function markRevoked(app: App, id: string, by: string, reason: string): boolean {
  return run(app.db, "update source_entries set revoked_at=?, revoked_by=?, revoke_reason=? where id=? and revoked_at is null",
    now(), by, reason, id).changes > 0;
}

/** Live entries of a space, newest first, bounded. */
export function liveEntriesIn(app: App, spaceId: string, limit: number): SourceEntry[] {
  return all<Row>(app.db, `select id,space_id,source_id,proposal_id,created_by,created_at,revoked_at,revoked_by,revoke_reason from source_entries
    where space_id=? and revoked_at is null order by created_at desc, id desc limit ?`, spaceId, limit).map(toEntry);
}
