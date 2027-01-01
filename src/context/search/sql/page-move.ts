import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { dropItems, renameItem } from "../rows/store.ts";

/** 只清理空目标路径残留的缓存。连续换址时，仍在使用的地址由调用方先暂存。 */
export async function clearPageSearchTarget(app: App, id: string) {
  await dropItems(app, "pages", [id]);
  await run(app.db, "delete from search_seen where ref=?", "page:" + id);
}

/** 页面换址，搜索用的几行和首次命中记录一起迁移。 */
export async function movePageSearchRecords(app: App, before: string, after: string) {
  await renameItem(app, "pages", before, after);
  await run(app.db, "update search_seen set ref=? where ref=?", "page:" + after, "page:" + before);
}
