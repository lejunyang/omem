import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { activeUser, findUser, OWNER, personalSpaceId } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";

/** Unattended maintenance uses the space's recorded owner. A missing space grants no fallback. */
export function spaceJobUser(app: App, spaceId: string) {
  return one<{ owner_id: string }>(app.db, "select owner_id from spaces where id=?", spaceId)?.owner_id ?? null;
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
