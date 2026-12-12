import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { activeUser, findUser, OWNER, personalSpaceId } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { runReadScope, runUser } from "./run-subjects.ts";

/** Unattended maintenance uses the space's recorded owner. A missing space grants no fallback. */
export function spaceJobUser(app: App, spaceId: string) {
  return one<{ owner_id: string }>(app.db, "select owner_id from spaces where id=?", spaceId)?.owner_id ?? null;
}

/** Legacy captures without an account can still be assigned to the holder of a personal space. */
export function personalSpaceOwner(app: App, spaceId: string) {
  const row = one<{ kind: string; owner_id: string | null }>(app.db, "select kind, owner_id from spaces where id=?", spaceId);
  return row?.kind === "personal" ? row.owner_id : null;
}

/** Local folders and the instance's personal schedules belong to the account that installed omem.
 * Use only for those resources. An ordinary space or member job supplies its own user. */
export function hostAccount(app: App) {
  const user = findUser(app, OWNER);
  if (!activeUser(user)) throw new HttpError(403, "这台机器的主人已不可用");
  return { userId: user.id, spaceId: personalSpaceId(user.id) };
}

export function requireHostAccount(app: App, userId: string) {
  const account = hostAccount(app);
  if (account.userId !== userId) throw new HttpError(403, "只有这台机器的主人能操作");
  return account;
}

/** The installation's channel can put messages in project spaces. Check the persisted run,
 * including its space, before using the channel's own login or sending to its inbox. */
export function requireHostRun(app: App, runId: string) {
  const row = one<{ user_id: string | null; space_id: string | null }>(app.db, "select user_id, space_id from runs where id=?", runId);
  if (!row) throw new HttpError(404, "找不到原来的运行");
  const account = requireHostAccount(app, row.user_id ?? runUser(app, runId));
  if (row.space_id && !runReadScope(app, runId, [row.space_id]).length) throw new HttpError(403, "原来的运行已不能访问这个空间");
  return { ...account, runSpace: row.space_id };
}

/** Old personal schedules can have a null user or space. A retry in a member's name or in a
 * project must never consume the installation's private files, login or last-run cursors. */
export function isHostJob(app: App, job: { id: string }, account = hostAccount(app)) {
  const row = one<{ user_id: string | null; space_id: string | null }>(app.db, "select user_id, space_id from runs where id=?", job.id);
  return !!row && (row.space_id === null || row.space_id === account.spaceId)
    && (row.user_id ?? runUser(app, job.id)) === account.userId;
}

export function requireHostJob(app: App, job: { id: string }) {
  const account = hostAccount(app);
  if (!isHostJob(app, job, account)) throw new HttpError(403, "这项个人任务只供本机账号在自己的个人空间运行");
  return account;
}
