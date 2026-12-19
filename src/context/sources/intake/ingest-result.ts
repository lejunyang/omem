import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { runNotices } from "../../../kernel/asks/notify-outcome.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";

/** 预判抽查和连续读空都看这一批实际留下的结果。 */
export function ingestKept(app: App, runId: string): boolean {
  return !!one(app.db, `select 1 from memories where run_id=?
    union all select 1 from source_findings where run_id=?
    union all select 1 from distill_nominations where run_id=? limit 1`, runId, runId, runId)
    || all<{ kind: string }>(app.db, `select kind from items where id in (
      select item_id from item_events where run_id=?
      union all select item_id from item_changes where run_id=?
      union all select item_id from item_update_proposals where run_id=? and status='apply')`, runId, runId, runId)
      .some(item => !classify("items", item).length)
    || runNotices(app, { by: "id", runId }).length > 0;
}
