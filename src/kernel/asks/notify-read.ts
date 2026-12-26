import type { App } from "../../core/app.ts";
import { all, one, withinTx } from "../../core/db.ts";
import { markReadIds } from "./notify.ts";
import { ownerReadsOf } from "./channel-points.ts";
import { channelOf } from "../channels/registry.ts";

/**
 * The web's notifications follow Feishu (core/notify.ts countsAsUnread): what went out as a card is
 * not an unread reminder on the web, and becomes read once the owner has read, answered or acted on
 * that card in Feishu. Read state comes in batches (lark-read.ts, up to 50 messages a call) during
 * the heartbeat, never a request per notification.
 */

/** How far back read state is looked up: past it, an unread card is left as it is. */
const LOOKBACK_DAYS = 7;
const BATCH = 200;

/** The Feishu message each still-unread, pushed notification went out as (recent ones). */
async function pushedUnread(app: App, limit = BATCH) {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400_000).toISOString();
  return (await all<{ id: string; m: string | null }>(app.db, `select id, coalesce(json_extract(context, '$.pushed.messageId'), json_extract(context, '$.larkMessageId')) m
    from notifications where read_at is null and at > ? order by at desc limit ?`, since, limit)).filter((r): r is { id: string; m: string } => !!r.m);
}

/** The notifications that went out as this Feishu message (several when a night's list went as one). */
export async function notificationsOfCard(app: App, messageId: string) {
  return (await all<{ id: string }>(app.db, "select id from notifications where json_extract(context, '$.pushed.messageId') = ? or json_extract(context, '$.larkMessageId') = ?", messageId, messageId)).map((r) => r.id);
}

/** The owner replied to or clicked a notification's card: read. */
export async function markCardRead(app: App, messageId: string | null | undefined) {
  return messageId ? await withinTx(app.db, async () => markReadIds(app, await notificationsOfCard(app, messageId))) : 0;
}

/**
 * Heartbeat: pushed notifications the owner has dealt with in Feishu become read — a reaction on the
 * card, a reply quoting it, or the card read (when lark-cli can tell; unknown stays unread).
 */
export async function syncNotificationReads(app: App) {
  const rows = await pushedUnread(app);
  if (!rows.length) return 0;
  const reader = ownerReadsOf("lark");
  const done = new Set<string>();
  for (const r of rows) {
    if (await reader.reactionsSeen(app, r.m)) done.add(r.id);
    else if (await one(app.db, "select 1 from messages where role = 'user' and json_extract(meta, '$.quote.messageId') = ? limit 1", r.m)) done.add(r.id);
  }
  const rest = rows.filter((r) => !done.has(r.id));
  if (rest.length && channelOf(app, "lark")) {
    const read = await reader.readIds(app, [...new Set(rest.map((r) => r.m))]);
    for (const r of rest) if (read.has(r.m)) done.add(r.id);
  }
  return markReadIds(app, [...done]);
}
