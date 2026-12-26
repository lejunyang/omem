import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, json, now } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { isHiddenPrivate } from "../../kernel/identity/visibility/private.ts";
import { canonicalSourceId } from "../sources/links/duplicates.ts";

/**
 * Whose a material is to delete (docs/v2/context/capture-privacy.md 4.1), decided here for every way of deleting one:
 *
 * - `own`: in their personal space, or they alone brought it into a team's space: they delete it;
 * - `manage`: they manage the space it is in: they delete it and say why;
 * - `shared`: they brought it in and so did someone else: only their part is withdrawn, the copy stays;
 * - `apply`: someone else's (or the bot's): the space's managers decide, of a personal space whoever it belongs to alone;
 * - `none`: they may not know it is there.
 */
export type EraseRight = "own" | "manage" | "shared" | "apply" | "none";
type Row = { id: string; space_id: string; meta: string; kind: string | null; owner_id: string | null };

export async function eraseRight(app: App, userId: string, sourceId: string): Promise<EraseRight> {
  const s = await one<Row>(app.db, "select s.id, s.space_id, s.meta, p.kind, p.owner_id from sources s left join spaces p on p.id = s.space_id where s.id = ?", sourceId);
  if (!s) return "none";
  if (s.kind === "personal" && s.owner_id === userId) return "own";
  if (!await can(app, userId, "space.read", s.space_id) || await isHiddenPrivate(app, userId, "source", s.id)) return "none";
  if (s.kind === "personal") return "apply";
  const by = await broughtBy(app, s);
  if (by.size === 1 && by.has(userId)) return "own";
  if (await can(app, userId, "space.manage", s.space_id)) return "manage";
  return by.has(userId) ? "shared" : "apply";
}

/** Who collected it: read with their connection, taken from their space, or filed or put here by them. */
async function broughtBy(app: App, s: Row): Promise<Set<string>> {
  const out = new Set<string>();
  const { capturedBy } = json<{ capturedBy?: unknown }>(s.meta, {});
  if (typeof capturedBy === "string") out.add(capturedBy);
  for (const m of await all<{ detail: string }>(app.db, "select detail from source_moves where source_id = ?", s.id)) {
    const { member } = json<{ member?: string }>(m.detail, {});
    if (member) out.add(member);
  }
  const from = await one<{ owner: string }>(app.db, "select p.owner_id owner from source_routes r join spaces p on p.id = r.origin_space and p.kind = 'personal' where r.source_id = ? and p.owner_id is not null", s.id);
  if (from) out.add(from.owner);
  // `member-capture`, `doc-import`: they would have collected it themselves, had this copy not been here.
  for (const v of await all<{ user_id: string }>(app.db, "select user_id from source_viewers where source_id = ? and evidence in ('captured', 'member-capture', 'doc-import')", s.id)) out.add(v.user_id);
  return out;
}

/** Someone put this in a space by hand: a team's copy is then theirs to take back. */
export async function noteBrought(app: App, sourceId: string, userId: string) {
  await run(app.db, "insert into source_viewers(source_id, user_id, evidence, at) select ?, ?, 'captured', ? where not exists (select 1 from source_viewers where source_id = ? and user_id = ?)", sourceId, userId, now(), sourceId, userId);
}

/** For the single delete of a material: refused, saying what they can do instead. */
export async function requireErasable(app: App, userId: string, id: string): Promise<"own" | "manage"> {
  const source = await canonicalSourceId(app, id), right = await eraseRight(app, userId, source);
  if (right === "own" || right === "manage") return right;
  if (right === "none") throw new HttpError(404, "要找的内容不存在");
  if (await one(app.db, "select 1 from sources s join spaces p on p.id = s.space_id where s.id = ? and p.kind = 'personal'", source)) throw new HttpError(403, "这是别人个人空间里的内容，只有他自己能删");
  throw new HttpError(403, right === "shared" ? "别人也采了这一份，只能撤掉你自己的那一份" : "这份是别人采进来的，要由空间的管理者删，你可以申请");
}

