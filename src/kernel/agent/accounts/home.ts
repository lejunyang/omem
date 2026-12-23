import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";

/** Where each member's own account folder is. Nothing else in here: state.ts reads and makes what is in it. */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;
export function accountRoot(app: Pick<App, "home">, userId: string) {
  if (!SAFE_ID.test(userId) || userId === OWNER) throw new HttpError(400, "这个用户没有账号目录");
  return join(app.home, "accounts", userId);
}
export function accountHome(app: Pick<App, "home">, userId: string) {
  return join(accountRoot(app, userId), "home");
}
