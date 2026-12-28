import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";

export const activeRecheck = async (app: App, root: string) => (await one<{ id: string }>(app.db,
  "select id from runs where parent_id=? and kind='coding-check' and status in ('queued','running') limit 1", root))?.id;

export async function requireRecheckIdle(app: App, root: string) {
  if (await activeRecheck(app, root)) throw new HttpError(409, "交办正在重新检查，等检查结束再操作。");
}
