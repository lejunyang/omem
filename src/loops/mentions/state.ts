import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

const OFF_AT = "mentions-module:off";
const ACCEPT_AFTER = "mentions-module:accept-after";
export const mentionsEnabled = (app: App) => moduleEnabled("mentions") && app.config.mentions.enabled;
const cutoffs = new WeakMap<App, number>();
export function mentionCutoff(app: App): number {
  const seen = cutoffs.get(app);
  if (seen !== undefined) return seen;
  const at = Number(one<{ value: string }>(app.db, "select value from kv where key = ?", ACCEPT_AFTER)?.value ?? 0);
  cutoffs.set(app, at);
  return at;
}

/** A restart after switching back on must not pick up messages from the disabled interval. */
export function syncMentionStartup(app: App, at = Date.now()) {
  if (!moduleEnabled("mentions")) {
    run(app.db, "insert or ignore into kv(key,value) values(?,?)", OFF_AT, "1");
    // Older Feishu drafts are cards only, not the prompts expired by the shared ask sweep.
    run(app.db, "update card_interactions set status='expired' where status='open' and purpose in ('mention-reply','mention-reply-rest')");
    // Keep the historical notification on the web, but do not deliver its deferred draft or reminder.
    run(app.db, `update notifications set context=json_set(json_remove(context, '$.held', '$.deferred', '$.replyDraft'), '$.quiet', ?)
      where read_at is null and json_extract(context, '$.pushed') is null
      and (json_extract(context, '$.held')=1 or json_extract(context, '$.deferred')=1 or json_extract(context, '$.replyDraft') is not null)
      and exists(select 1 from runs r where r.id=json_extract(notifications.context, '$.runId')
        and (r.kind='mention' or json_extract(r.input, '$.mention') is not null or json_extract(r.input, '$.mentionLook') is not null))`, "有人找你已关闭，没有推送");
    return;
  }
  if (one(app.db, "select value from kv where key = ?", OFF_AT)) {
    run(app.db, "insert or replace into kv(key,value) values(?,?)", ACCEPT_AFTER, String(at));
    run(app.db, "delete from kv where key = ?", OFF_AT);
    cutoffs.set(app, at);
  }
}
