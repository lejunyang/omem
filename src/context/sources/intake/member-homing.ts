import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { all, run } from "../../../core/db.ts";
import { OWNER, findUser } from "../../../core/users.ts";
import { json, now } from "../../../core/util.ts";

/**
 * A member's documents becoming team knowledge (docs/v2/loops/archive-routing.md, “成员的文档”).
 *
 * What a member's own Feishu connection reads lands in their personal space. A document there that
 * belongs to a team's business is filed into that team's space the way the owner's material is: the
 * archivist judges, the host moves. On by itself once the member can capture into some team space
 * (`capture.route`, the 编辑 role) and automatic moves are on; the owner turns it off for everyone
 * (`archive.members`), a member for themselves (`settings.larkDocs.teamHoming`).
 *
 * What it is kept to:
 * - only Feishu documents (never chats, calendar, minutes, a hand-made import, or a copy that carries
 *   other files as its reader saw them), and chats, events and minutes the member said may be shared
 *   (`meta.captureScope`, kernel/identity/capture/rules.ts);
 * - only into a space the member may capture into.
 *
 * Once filed, everyone who reads that space reads the document: that is what filing it there is for.
 * A member who wants theirs read in full only by those Feishu lets view them says so
 * (`settings.larkDocs.teamHomingByAccess`, off unless they turn it on): the document then carries
 * that as its own property (`sources.visibility = 'lark-access'`, src/kernel/identity/visibility.ts), apart
 * from the space's setting, and a manager of the space may change it on the document.
 */

/** The member whose personal space this is; null for the owner's, or for a space that is not personal. */
export async function memberOfSpace(app: App, spaceId: string): Promise<string | null> {
  const owner = await personalSpaceOwner(app, spaceId);
  return owner === OWNER ? null : owner;
}

/** Team spaces this member may capture into: where their documents may be filed. */
export async function teamSpacesFor(app: App, userId: string): Promise<string[]> {
  return seqFilter((await all<{ id: string }>(app.db, "select id from spaces where kind not in ('personal', 'worktree') order by id")).map((s) => s.id), (id) => can(app, userId, "capture.route", id));
}

/** The member's own switch (their account page); on unless they turned it off. */
export const memberHomingWanted = async (app: App, userId: string) => (await findUser(app, userId))?.settings.larkDocs?.teamHoming !== false;

/** Whether anything of this member's may be filed into team spaces now, as the installation has it. */
async function homingOpen(app: App, userId: string) {
  const cfg = app.config.archive;
  return cfg.autoMove && cfg.members !== false && (await teamSpacesFor(app, userId)).length > 0;
}
/** Whether this member's documents are filed into team spaces now. */
export const memberHomingOn = async (app: App, userId: string) => await homingOpen(app, userId) && await memberHomingWanted(app, userId);

/** A Feishu document, as the reader's connection gave it and nothing more. */
export const promotable = (s: { kind: string; meta?: Record<string, unknown> | null }) =>
  s.kind === "doc" && typeof s.meta?.documentId === "string" && !!s.meta.documentId && !s.meta.perReader;

/** Whether this of a member's is judged for a team space now: what they said may be shared (kernel/identity/capture/rules.ts), and documents while that is on. */
export const judgedForTeam = async (app: App, userId: string, s: { kind: string; meta?: Record<string, unknown> | null }) =>
  s.meta?.captureScope === "shared" ? await homingOpen(app, userId) && (s.kind !== "doc" || promotable(s)) : promotable(s) && await memberHomingOn(app, userId);

/** Told with the materials rather than in the role: a one-to-one stays where it is unless its owner said it may be shared. */
export const shareableNote = (list: { shareable?: true }[]) => (list.some((c) => c.shareable) ? "；带 shareable 的，它的主人说了这份可以共享，一对一私聊也按内容判断归属，看不出属于哪个空间的照旧留下" : "");

/** The member asked for their filed documents to be read in full only by those Feishu lets view them. */
export const memberHomingByAccess = async (app: App, userId: string) => (await findUser(app, userId))?.settings.larkDocs?.teamHomingByAccess === true;

/** Kept in `settings.larkDocs` beside the switches above: ask me before filing, and knowledge-base places to leave alone. */
export type HomingPrefs = { teamHomingAsk?: boolean; teamHomingSkipDirs?: { token: string; label: string }[] };
export const homingPrefs = async (app: App, userId: string) => ((await findUser(app, userId))?.settings.larkDocs ?? {}) as HomingPrefs;

/** What goes with filing a member's document into a team space: their read restriction, and that they have seen it. */
export async function markFiled(app: App, id: string, member: string, byAccess: boolean) {
  if (byAccess) await run(app.db, "update sources set visibility = 'lark-access' where id = ? and visibility = 'space'", id);
  // Who brought it in keeps being counted among those who have seen it.
  await run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,?,'captured',?) on conflict(source_id,user_id) do nothing", id, member, now());
}

/**
 * Documents already in members' personal spaces from before this existed (or from while it was off):
 * up to `limit` a night go to the archivist once. A document judged before, pinned by hand, or
 * waiting already is left alone. A draft held back goes to be judged again once left alone for a
 * few days (intake/doc-homing.ts); one the model already judged only after its content changed.
 */
export async function sweepMemberHoming(app: App, limit = app.config.archive.nightly) {
  const { MEMBER_PENDING, queueArchive } = await import("./archive.ts");
  const { DRAFT_QUIET_DAYS, lastChanged } = await import("./doc-homing.ts");
  const quiet = new Date(Date.now() - DRAFT_QUIET_DAYS * 86400_000).toISOString();
  let queued = 0;
  const members = await all<{ id: string; owner_id: string }>(app.db, "select id, owner_id from spaces where kind = 'personal' and owner_id is not null and owner_id != ?", OWNER);
  for (const m of members) {
    if (queued >= limit || !await memberHomingOn(app, m.owner_id)) continue;
    const drafts = await all<{ id: string; meta: string; captured_at: string; updated_at: string }>(app.db,
      `select s.id, s.meta, s.captured_at, s.updated_at from sources s join source_routes r on r.source_id = s.id
        where s.space_id = ? and s.deleted_at is null and r.verdict = 'draft' and r.mode != 'manual' and r.pending = 0
          and (r.decision_hash is null or r.decision_hash != s.hash) and s.updated_at <= ? order by s.updated_at`, m.id, quiet);
    for (const d of drafts) {
      if (queued >= limit) break;
      if (lastChanged({ capturedAt: d.captured_at, updatedAt: d.updated_at, meta: json<Record<string, unknown>>(d.meta, {}) }) > Date.parse(quiet)) continue;
      await run(app.db, "update source_routes set reason = ?, pending = 1, verdict = null where source_id = ?", MEMBER_PENDING, d.id);
      await queueArchive(app, d.id, { soon: true });
      queued++;
    }
    const rows = await all<{ id: string; hash: string; meta: string }>(app.db,
      `select s.id, s.hash, s.meta from sources s left join source_routes r on r.source_id = s.id
        where s.space_id = ? and s.kind = 'doc' and s.deleted_at is null and s.visibility <> 'private' and coalesce(json_extract(s.meta, '$.documentId'), '') != ''
          and (r.source_id is null or (r.mode = 'binding' and r.reason = '采集入口指定空间' and r.pending = 0 and r.decision_hash is null))
        order by s.updated_at desc limit ?`, m.id, (limit - queued) * 2);
    for (const r of rows) {
      if (queued >= limit) break;
      if (!promotable({ kind: "doc", meta: json<Record<string, unknown>>(r.meta, {}) })) continue;
      await run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, pending) values(?, ?, 'fallback', ?, 1)
        on conflict(source_id) do update set mode = 'fallback', reason = excluded.reason, pending = 1`, r.id, m.id, MEMBER_PENDING);
      await queueArchive(app, r.id, { soon: true });
      queued++;
    }
  }
  if (queued) await run(app.db, "insert into kv(key, value) values('member_homing_last', ?) on conflict(key) do update set value = excluded.value", JSON.stringify({ at: now(), queued }));
  return queued;
}
