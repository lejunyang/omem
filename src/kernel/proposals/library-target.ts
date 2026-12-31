import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import type { Decision } from "../identity/decisions.ts";
import type { Level } from "./types.ts";

/**
 * "全库" for the kinds other than skills (docs/v2/restructure/proposals.md 2.6): an ordinary team space
 * named in `members.librarySpace`. Its readers are every active member, kept by `grantLibraryReaders`;
 * the kinds store and search there as in any space. Skills keep their own `_skills` library.
 *
 * Kept off `core/users.ts` on purpose: it calls in here when an account is made or becomes active, and this file must load
 * on its own without that cycle.
 */

async function unusable(app: App, spaceId: string): Promise<string | null> {
  const space = await one<{ kind: string }>(app.db, "select kind from spaces where id=?", spaceId);
  if (!space) return `空间不存在：${spaceId}`;
  if (space.kind === "personal") return "全库不能指向个人空间，请选一个共享空间";
  if (space.kind === "worktree") return "全库不能指向交办的临时工作区，请选一个共享空间";
  return null;
}

/** The configured library space, or null when none is set or it is no longer a usable team space. */
export async function libraryTarget(app: App): Promise<{ spaceId: string } | null> {
  const spaceId = app.config.members.librarySpace;
  return spaceId && !await unusable(app, spaceId) ? { spaceId } : null;
}

/** For a proposal to the library: refused with 409 while there is no library space. */
export async function requireLibraryTarget(app: App): Promise<{ spaceId: string }> {
  const target = await libraryTarget(app);
  if (!target) throw new HttpError(409, "管理员还没指定全库对应的共享空间，暂时不能提到全库");
  return target;
}

/** Who adopts into the library: instance settings managers. A manager of the library space alone is not one. */
export function libraryDecision(): Decision {
  return { action: "settings.manage" };
}

/** Who decides a promotion of the kinds other than skills: the target space's managers, or for the library `libraryDecision()`. */
export function promotionDecision(to: Level | null): Decision | null {
  if (to?.level === "space") return { action: "space.manage", spaceId: to.spaceId };
  if (to?.level === "library") return libraryDecision();
  return null;
}

/**
 * Space → library (docs/v2/restructure/proposals.md 2.6): the real space content from `fromSpaceId`
 * lands in, 409 while none is configured. Only team-space content goes there; what is already in the
 * library space is not proposed to it again.
 */
export async function libraryLanding(app: App, fromSpaceId: string): Promise<string> {
  const { spaceId } = await requireLibraryTarget(app);
  if (fromSpaceId === spaceId) throw new HttpError(400, "这已经在全库对应的空间里了，不用再提到全库");
  return spaceId;
}

/** A library record is decided against the library it was proposed to: once the setting points elsewhere it is proposed again. */
export async function checkLibraryLanding(app: App, spaceId: string) {
  if ((await requireLibraryTarget(app)).spaceId !== spaceId) throw new HttpError(409, "全库已经换成别的共享空间，请重新提出");
}

const spaceName = async (app: App, spaceId: string) => (await one<{ name: string }>(app.db, "select name from spaces where id=?", spaceId))?.name ?? spaceId;

/** What a page may know about the library (`GET /api/proposals/library`): whether one is set, and which shared space. Nothing in it. */
export async function libraryView(app: App): Promise<{ configured: false } | { configured: true; spaceId: string; name: string }> {
  const target = await libraryTarget(app);
  return target ? { configured: true, spaceId: target.spaceId, name: await spaceName(app, target.spaceId) } : { configured: false };
}

/**
 * A space that stopped being the library keeps the readers it was given: the settings page says how many
 * (role `reader`, the role `grantLibraryReaders` gives), and nothing is taken back.
 */
export async function formerLibrary(app: App, spaceId: string): Promise<{ spaceId: string; name: string; readers: number }> {
  const readers = Number((await one<{ n: number }>(app.db, "select count(*) n from space_members where space_id=? and role='reader'", spaceId))?.n ?? 0);
  return { spaceId, name: await spaceName(app, spaceId), readers };
}

/**
 * Before saving `members.librarySpace`: a team space that exists. A space with repositories under it is
 * refused too, since its readers would read those repositories as well.
 */
export async function checkLibrarySpace(app: App, spaceId: string) {
  const problem = await unusable(app, spaceId)
    ?? (await one(app.db, "select id from spaces where parent_id=? limit 1", spaceId)
      ? "这个空间下挂着代码仓库，能查看全库的用户也会获得仓库的阅读权限，请选一个不带仓库的共享空间" : null);
  if (problem) throw new HttpError(400, problem);
}

/**
 * Make active members readers of the library space: all of them, or the one given. A member already
 * in the space keeps their role. Disabled and pending accounts are left as they are: `activeUser`
 * keeps them out, and `updateUser` grants it when they become active again (approved, or enabled),
 * whichever entry did it. Returns how many were added.
 */
export async function grantLibraryReaders(app: App, userId?: string): Promise<number> {
  const target = await libraryTarget(app);
  if (!target) return 0;
  const added = userId === undefined
    ? await run(app.db, "insert into space_members(space_id,user_id,role) select ?, u.id, 'reader' from users u where u.kind='person' and u.status='active' and u.disabled_at is null and not exists (select 1 from space_members m where m.space_id=? and m.user_id=u.id)", target.spaceId, target.spaceId)
    : await run(app.db, "insert into space_members(space_id,user_id,role) select ?, u.id, 'reader' from users u where u.id=? and u.kind='person' and u.status='active' and u.disabled_at is null and not exists (select 1 from space_members m where m.space_id=? and m.user_id=u.id)", target.spaceId, userId, target.spaceId);
  return Number(added.changes);
}

