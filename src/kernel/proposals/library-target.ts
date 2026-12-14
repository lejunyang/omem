import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import type { Decision } from "../identity/decisions.ts";

/**
 * "全库" for the kinds other than skills (docs/v2/restructure/proposals.md 2.6): an ordinary team space
 * named in `members.librarySpace`. Its readers are every active member, kept by `grantLibraryReaders`;
 * the kinds store and search there as in any space. Skills keep their own `_skills` library.
 *
 * Kept off `core/users.ts` on purpose: it calls in here when an account is made, and this file must load
 * on its own without that cycle.
 */

const watched = new WeakSet<App>();

function unusable(app: App, spaceId: string): string | null {
  const space = one<{ kind: string }>(app.db, "select kind from spaces where id=?", spaceId);
  if (!space) return `空间不存在：${spaceId}`;
  if (space.kind === "personal") return "全库不能指向个人空间，请选一个共享空间";
  if (space.kind === "worktree") return "全库不能指向交办的临时工作区，请选一个共享空间";
  return null;
}

/** The configured library space, or null when none is set or it is no longer a usable team space. */
export function libraryTarget(app: App): { spaceId: string } | null {
  const spaceId = app.config.members.librarySpace;
  return spaceId && !unusable(app, spaceId) ? { spaceId } : null;
}

/** For a proposal to the library: refused with 409 while there is no library space. */
export function requireLibraryTarget(app: App): { spaceId: string } {
  const target = libraryTarget(app);
  if (!target) throw new HttpError(409, "管理员还没指定全库对应的共享空间，暂时不能提到全库");
  return target;
}

/** Who adopts into the library: instance settings managers. A manager of the library space alone is not one. */
export function libraryDecision(): Decision {
  return { action: "settings.manage" };
}

/**
 * Before saving `members.librarySpace`: a team space that exists. A space with repositories under it is
 * refused too, since its readers would read those repositories as well.
 */
export function checkLibrarySpace(app: App, spaceId: string) {
  const problem = unusable(app, spaceId)
    ?? (one(app.db, "select id from spaces where parent_id=? limit 1", spaceId)
      ? "这个空间下挂着代码仓库，全库的读者会连带读到仓库，请选一个不带仓库的共享空间" : null);
  if (problem) throw new HttpError(400, problem);
}

/**
 * Make active members readers of the library space: all of them, or the one given. A member already
 * in the space keeps their role. Disabled and pending accounts are left as they are: `activeUser`
 * keeps them out, and they get the grant when they become active again. Returns how many were added.
 */
export function grantLibraryReaders(app: App, userId?: string): number {
  const target = libraryTarget(app);
  if (!target) return 0;
  const added = userId === undefined
    ? run(app.db, "insert into space_members(space_id,user_id,role) select ?, u.id, 'reader' from users u where u.kind='person' and u.status='active' and u.disabled_at is null and not exists (select 1 from space_members m where m.space_id=? and m.user_id=u.id)", target.spaceId, target.spaceId)
    : run(app.db, "insert into space_members(space_id,user_id,role) select ?, u.id, 'reader' from users u where u.id=? and u.kind='person' and u.status='active' and u.disabled_at is null and not exists (select 1 from space_members m where m.space_id=? and m.user_id=u.id)", target.spaceId, userId, target.spaceId);
  return Number(added.changes);
}

/** A member enabled again or approved (`member-access`) reads the library space. Once per app. */
export function watchLibraryReaders(app: App) {
  if (watched.has(app)) return;
  watched.add(app);
  app.events.on("member-access", (userId: string) => { grantLibraryReaders(app, userId); });
}
