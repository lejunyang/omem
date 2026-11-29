import type { App } from "../core/app.ts";
import { can } from "../auth/permissions.ts";
import { feishuMayView } from "../auth/visibility.ts";
import { all, one, run } from "../core/db.ts";
import { findSpace } from "../core/spaces.ts";
import { OWNER, activeUser, findUser, listUsers, userName } from "../core/users.ts";
import { json, now } from "../core/util.ts";

/**
 * A member's documents becoming team knowledge (docs/v2/archive-routing.md, “成员的文档”).
 *
 * What a member's own Feishu connection reads lands in their personal space. A document there that
 * belongs to a team's business is filed into that team's space the way the owner's material is: the
 * archivist judges, the host moves. On by itself once the member can capture into some team space
 * (`capture.route`, the 编辑 role) and automatic moves are on; the owner turns it off for everyone
 * (`archive.members`), a member for themselves (`settings.larkDocs.teamHoming`).
 *
 * What keeps it from showing a team more than Feishu would:
 * - only Feishu documents (never chats, calendar, minutes, a hand-made import, or a copy that carries
 *   other files as its reader saw them);
 * - only into a space the member may capture into;
 * - only when Feishu's own permission is respected there: the space filters by source permission
 *   (`settings.larkAccess`), or every person who reads the space was asked, with their own
 *   connection, and may view the document. One who may not, or cannot be asked, keeps it where it is.
 */

/** The member whose personal space this is; null for the owner's, or for a space that is not personal. */
export function memberOfSpace(app: App, spaceId: string): string | null {
  const s = one<{ kind: string; owner_id: string | null }>(app.db, "select kind, owner_id from spaces where id = ?", spaceId);
  return s?.kind === "personal" && s.owner_id && s.owner_id !== OWNER ? s.owner_id : null;
}

/** Team spaces this member may capture into: where their documents may be filed. */
export function teamSpacesFor(app: App, userId: string): string[] {
  return all<{ id: string }>(app.db, "select id from spaces where kind not in ('personal', 'worktree') order by id").map((s) => s.id).filter((id) => can(app, userId, "capture.route", id));
}

/** The member's own switch (their account page); on unless they turned it off. */
export const memberHomingWanted = (app: App, userId: string) => findUser(app, userId)?.settings.larkDocs?.teamHoming !== false;

/** Whether this member's documents are filed into team spaces now. */
export function memberHomingOn(app: App, userId: string) {
  const cfg = app.config.archive;
  return cfg.autoMove && cfg.members !== false && memberHomingWanted(app, userId) && teamSpacesFor(app, userId).length > 0;
}

/** A Feishu document, as the reader's connection gave it and nothing more. */
export const promotable = (s: { kind: string; meta?: Record<string, unknown> | null }) =>
  s.kind === "doc" && typeof s.meta?.documentId === "string" && !!s.meta.documentId && !s.meta.perReader;

/**
 * Whether everyone who reads `target` may see this document in Feishu too. A space that filters by
 * source permission needs no asking (each reader is asked when they open it). Otherwise each reader
 * other than the owner and the member is asked with their own connection; the answer is kept a day.
 */
export async function teamMayView(app: App, sourceId: string, target: string, member: string): Promise<{ ok: true } | { ok: false; why: string }> {
  if (findSpace(app, target)?.settings.larkAccess) return { ok: true };
  const readers = listUsers(app).filter(activeUser).map((u) => u.id).filter((u) => u !== OWNER && u !== member && can(app, u, "space.read", target));
  for (const u of readers) {
    const v = await feishuMayView(app, u, sourceId);
    if (v === false) return { ok: false, why: `${userName(app, u)} 在飞书里看不了这篇文档` };
    if (v === null) return { ok: false, why: `核对不了 ${userName(app, u)} 在飞书里能不能看这篇文档（没连飞书、缺文档权限或一时连不上）` };
  }
  return { ok: true };
}


/**
 * Documents already in members' personal spaces from before this existed (or from while it was off):
 * up to `limit` a night go to the archivist once. A document judged before, pinned by hand, or
 * waiting already is left alone.
 */
export async function sweepMemberHoming(app: App, limit = app.config.archive.nightly) {
  const { MEMBER_PENDING, queueArchive } = await import("./archive.ts");
  let queued = 0;
  const members = all<{ id: string; owner_id: string }>(app.db, "select id, owner_id from spaces where kind = 'personal' and owner_id is not null and owner_id != ?", OWNER);
  for (const m of members) {
    if (queued >= limit || !memberHomingOn(app, m.owner_id)) continue;
    const rows = all<{ id: string; hash: string; meta: string }>(app.db,
      `select s.id, s.hash, s.meta from sources s left join source_routes r on r.source_id = s.id
        where s.space_id = ? and s.kind = 'doc' and s.deleted_at is null and coalesce(json_extract(s.meta, '$.documentId'), '') != ''
          and (r.source_id is null or (r.mode = 'binding' and r.reason = '采集入口指定空间' and r.pending = 0 and r.decision_hash is null))
        order by s.updated_at desc limit ?`, m.id, (limit - queued) * 2);
    for (const r of rows) {
      if (queued >= limit) break;
      if (!promotable({ kind: "doc", meta: json<Record<string, unknown>>(r.meta, {}) })) continue;
      run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, pending) values(?, ?, 'fallback', ?, 1)
        on conflict(source_id) do update set mode = 'fallback', reason = excluded.reason, pending = 1`, r.id, m.id, MEMBER_PENDING);
      queueArchive(app, r.id);
      queued++;
    }
  }
  if (queued) run(app.db, "insert into kv(key, value) values('member_homing_last', ?) on conflict(key) do update set value = excluded.value", JSON.stringify({ at: now(), queued }));
  return queued;
}
