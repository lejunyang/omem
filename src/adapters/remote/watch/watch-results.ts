import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { OWNER } from "../../../core/users.ts";
import { now, truncate } from "../../../core/util.ts";
import type { RuleEvent } from "../../../loops/rules/types.ts";
import type { ActionResult } from "../../../loops/rules/actions.ts";

export type BrowserWatchResult = {
  eventId: string; changedAt: string; at: string;
  status: "processed" | "no_rule" | "skipped" | "error";
  matched: boolean | null; reason: string; notified: boolean; handedToAssistant: boolean;
};
/** Only the associated rule can report, and an older asynchronous result cannot replace a newer change. */
export async function recordBrowserWatchResult(app: App, e: RuleEvent, result: Pick<BrowserWatchResult, "status" | "matched" | "reason">,
  ruleId?: string, actions: ActionResult[] = []) {
  if (e.omem?.type !== "browser.watch.changed") return;
  const value: BrowserWatchResult = {
    ...result, reason: truncate(result.reason.replace(/\s+/g, " ").trim(), 300), eventId: e.key, changedAt: e.at, at: now(),
    notified: actions.some(a => a.action === "notify" && a.ok), handedToAssistant: actions.some(a => a.action === "agent" && a.ok),
  };
  const row = await one<{ space_id: string }>(app.db, `update browser_watches set last_result=json_set(?,
      '$.notified',json(case when ? or json_extract(last_result,'$.notified') then 'true' else 'false' end),
      '$.handedToAssistant',json(case when ? or json_extract(last_result,'$.handedToAssistant') then 'true' else 'false' end)),updated_at=?
    where user_id=? and id=? and last_event_id=? ${ruleId ? "and rule_id=?" : "and last_result is null"} returning space_id`,
    JSON.stringify(value), Number(value.notified), Number(value.handedToAssistant), value.at, OWNER, e.omem.watchId ?? e.omem.id, e.key,
    ...(ruleId ? [ruleId] : []));
  if (row) await app.emit({ type: "changed", entity: "browser-watch", id: e.omem.watchId ?? e.omem.id, spaceId: row.space_id, eventId: e.key });
}
