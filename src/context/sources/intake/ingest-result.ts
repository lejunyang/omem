import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { getRun } from "../../../kernel/agent/runs/read.ts";
import { runNotices } from "../../../kernel/asks/notify-outcome.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";

function recordedFacts(app: App, runId: string) {
  return !!one(app.db, `select 1 from memories where run_id=?
    union all select 1 from source_findings where run_id=?
    union all select 1 from distill_nominations where run_id=? limit 1`, runId, runId, runId);
}

function changedItems(app: App, runId: string) {
  return all<{ kind: string }>(app.db, `select kind from items where id in (
    select item_id from item_events where run_id=?
    union all select item_id from item_changes where run_id=?
    union all select item_id from item_update_proposals where run_id=? and status='apply')`, runId, runId, runId)
    .some(item => !classify("items", item).length);
}

const sentAlert = (app: App, runId: string) => runNotices(app, { by: "id", runId }).length > 0;

/** 只补画像的批次仍按原来的规则计入连续读空。 */
export function ingestKept(app: App, runId: string): boolean {
  return recordedFacts(app, runId) || changedItems(app, runId) || sentAlert(app, runId);
}

/** 抽查逐题看结果。同一条提醒既涉及本人，也算发了提醒。 */
export function ingestResult(app: App, runId: string) {
  const facts = recordedFacts(app, runId);
  const alert = sentAlert(app, runId);
  const item = changedItems(app, runId);
  // 同一来源的变化可能并进旧记录。跟进收尾把本批交来的变化 id 记在运行里。
  const mine = alert || item || !!(getRun(app, runId).output.followChanges as string[] | undefined)?.length;
  // 合并引用时画像保留最初的 run_id，这次更新记在成功写入的工具事件里。
  const profile = !!one(app.db, "select 1 from profile_facts where run_id=? limit 1", runId)
    || all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='tool-write'", runId)
      .some(e => JSON.parse(e.data).name === "update_profile");
  return { mine, facts, alert, profile, kept: facts || item || alert };
}
