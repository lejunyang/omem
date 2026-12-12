import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";

/** Unattended maintenance uses the space's recorded owner. A missing space grants no fallback. */
export function spaceJobUser(app: App, spaceId: string) {
  return one<{ owner_id: string }>(app.db, "select owner_id from spaces where id=?", spaceId)?.owner_id ?? null;
}
