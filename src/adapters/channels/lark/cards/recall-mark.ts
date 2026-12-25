import type { App } from "../../../../core/app.ts";
import { one, setKv, withinTx } from "../../../../core/db.ts";
import { setRunOutput } from "../../../../kernel/agent/run/runs.ts";

export type RecallMark = { bot: string; chatId: string; messageId: string };
// This is checked on every outbound post. Read the small indexed receipt, never a whole run transcript.
const key = (id: string) => "lark-recalled-run:" + id;
export async function recalledRun(app: App, id: string): Promise<RecallMark | undefined> {
  if (!app.db) return;
  const row = await one<{value:string}>(app.db, "select value from kv where key=?", key(id));
  return row && JSON.parse(row.value);
}
export async function markRunRecalled(app: App, id: string, recall: RecallMark) {
  await withinTx(app.db, async () => {
    await setKv(app.db, key(id), JSON.stringify(recall));
    await setRunOutput(app, id, { larkRecall: recall });
  });
}
