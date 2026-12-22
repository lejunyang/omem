import type { App } from "../../../../core/app.ts";
import { one, setKv, withinTx } from "../../../../core/db.ts";
import { setRunOutput } from "../../../../kernel/agent/run/runs.ts";

export type RecallMark = { bot: string; chatId: string; messageId: string };
// This is checked on every outbound post. Read the small indexed receipt, never a whole run transcript.
const key = (id: string) => "lark-recalled-run:" + id;
export function recalledRun(app: App, id: string): RecallMark | undefined {
  if (!app.db) return;
  const row = one<{value:string}>(app.db, "select value from kv where key=?", key(id));
  return row && JSON.parse(row.value);
}
export function markRunRecalled(app: App, id: string, recall: RecallMark) {
  withinTx(app.db, () => {
    setKv(app.db, key(id), JSON.stringify(recall));
    setRunOutput(app, id, { larkRecall: recall });
  });
}
