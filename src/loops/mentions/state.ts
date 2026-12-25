import type { App } from "../../core/app.ts";
import { one, run, withinTx } from "../../core/db.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { mentionSettings } from "../../kernel/runs/mention-settings.ts";

const OFF_AT = "mentions-module:off";
const ACCEPT_AFTER = "mentions-module:accept-after";
export const mentionsEnabled = async (app: App, userId: string) => moduleEnabled("mentions") && (await mentionSettings(app, userId)).enabled;
const cutoffs = new WeakMap<App, number>();
export async function mentionCutoff(app: App): Promise<number> {
  const seen = cutoffs.get(app);
  if (seen !== undefined) return seen;
  const at = Number((await one<{ value: string }>(app.db, "select value from kv where key = ?", ACCEPT_AFTER))?.value ?? 0);
  if (!cutoffs.has(app)) cutoffs.set(app, at);
  return cutoffs.get(app)!;
}

/** A restart after switching back on must not pick up messages from the disabled interval. */
export async function syncMentionStartup(app: App, at = Date.now()) {
  await withinTx(app.db, async () => {
    if (!moduleEnabled("mentions")) {
      await run(app.db, "insert or ignore into kv(key,value) values(?,?)", OFF_AT, "1");
      // Keep the historical notification on the web, but do not deliver its deferred draft or reminder.
      await run(app.db, `update notifications set context=json_set(json_remove(context, '$.held', '$.deferred', '$.replyDraft'), '$.quiet', ?)
      where read_at is null and json_extract(context, '$.pushed') is null
      and (json_extract(context, '$.held')=1 or json_extract(context, '$.deferred')=1 or json_extract(context, '$.replyDraft') is not null)
      and exists(select 1 from runs r where r.id=json_extract(notifications.context, '$.runId')
        and (r.kind='mention' or json_extract(r.input, '$.mention') is not null or json_extract(r.input, '$.mentionLook') is not null))`, "有人找你已关闭，没有推送");
      return;
    }
    if (await one(app.db, "select value from kv where key = ?", OFF_AT)) {
      await run(app.db, "insert or replace into kv(key,value) values(?,?)", ACCEPT_AFTER, String(at));
      await run(app.db, "delete from kv where key = ?", OFF_AT);
      cutoffs.set(app, at);
    }
  });
}
