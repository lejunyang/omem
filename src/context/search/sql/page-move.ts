import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { forgetPageVectors } from "../vectors/page-vectors.ts";

/** 只清理空目标路径残留的缓存。连续换址时，仍在使用的地址由调用方先暂存。 */
export async function clearPageSearchTarget(app: App, id: string) {
  await forgetPageVectors(app, id);
  await run(app.db, "delete from search_seen where ref=?", "page:" + id);
}

/** 同空间的页面换址，正文、问法和首次命中记录一起迁移。 */
export async function movePageSearchRecords(app: App, space: string, before: string, after: string) {
  await run(app.db, "update page_vectors set page_id=? where page_id=? and space_id=?", after, before, space);
  await run(app.db, "update ask_vectors set target_id=? where target_type='page' and target_id=?", after, before);
  await run(app.db, "update search_seen set ref=? where ref=?", "page:" + after, "page:" + before);
}
