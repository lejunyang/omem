// The Telegram message a notification or an ask went out as, kept in that row's `context`
// (`telegramChat`, `telegramMessage`), so a newer state of it edits that message, also after a restart.
// A notification longer than one message went out as several: its `telegramMessage` lists their ids in order, comma-separated.
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import type { SentRef } from "../../../kernel/channels/contract.ts";

type Kept = { telegramChat?: string; telegramMessage?: string };
const read = (context: string | null | undefined): SentRef | null => {
  const c = JSON.parse(context ?? "{}") as Kept;
  return c.telegramChat && c.telegramMessage ? { channel: "telegram", chatId: c.telegramChat, messageId: c.telegramMessage } : null;
};

/** Every message the notification went out as, in order (none when it did not go to Telegram). */
export function noticeRefs(app: App, id: string): SentRef[] {
  const ref = read(one<{ context: string | null }>(app.db, "select context from notifications where id = ?", id)?.context);
  return ref ? ref.messageId.split(",").map((messageId) => ({ ...ref, messageId })) : [];
}
export const keepNoticeRefs = (app: App, id: string, chatId: string, messageIds: string[]) =>
  run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.telegramChat', ?, '$.telegramMessage', ?) where id = ?", chatId, messageIds.join(","), id);

export const askRef = (app: App, id: string) => read(one<{ context: string | null }>(app.db, "select context from asks where id = ?", id)?.context);
export const keepAskRef = (app: App, id: string, ref: SentRef) =>
  run(app.db, "update asks set context = json_set(coalesce(context, '{}'), '$.telegramChat', ?, '$.telegramMessage', ?) where id = ?", ref.chatId, ref.messageId, id);
