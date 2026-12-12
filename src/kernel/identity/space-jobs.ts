import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { activeUser, findUser, OWNER, personalSpaceId } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { runReadScope, runSpaceLimit, runUser } from "./run-subjects.ts";

/** Unattended maintenance uses the space's recorded owner. A missing space grants no fallback. */
export function spaceJobUser(app: App, spaceId: string) {
  return one<{ owner_id: string }>(app.db, "select owner_id from spaces where id=?", spaceId)?.owner_id ?? null;
}

/** A queued, unattended space job belongs to its original owner. Neither a
 * space transfer nor an old default account is permission to read that batch. */
export function requireSpaceJob(app: App, job: { id: string; spaceId: string | null }) {
  const { spaceId } = job;
  const row = one<{ user_id: string | null; space_id: string | null }>(app.db, "select user_id,space_id from runs where id=?", job.id);
  if (!spaceId || row?.space_id !== spaceId) throw new HttpError(403, "自动维护的空间已变化");
  const userId = row.user_id ?? runUser(app, job.id);
  if (spaceJobUser(app, spaceId) !== userId || !runReadScope(app, job.id, [spaceId]).length)
    throw new HttpError(403, "自动维护的账号或空间权限已变化");
  return { userId, spaceId };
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

export function isLibraryJob(app: App, job: { id: string }, account = hostAccount(app)) {
  return isHostJob(app, job, account) && runSpaceLimit(app, job.id) === null;
}

/** For instance-wide jobs that scan across spaces and advance a shared cursor. */
export function requireLibraryJob(app: App, job: { id: string }) {
  const account = hostAccount(app);
  if (!isLibraryJob(app, job, account)) throw new HttpError(403, "这项任务只允许本机账号在全库范围运行");
  return account;
}
