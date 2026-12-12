// The Telegram message a notification or an ask went out as, kept in that row's `context`
// (`telegramChat`, `telegramMessage`), so a newer state of it edits that message, also after a restart.
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import type { SentRef } from "../../../kernel/channels/contract.ts";

type Kept = { telegramChat?: string; telegramMessage?: string };
const read = (context: string | null | undefined): SentRef | null => {
  const c = JSON.parse(context ?? "{}") as Kept;
  return c.telegramChat && c.telegramMessage ? { channel: "telegram", chatId: c.telegramChat, messageId: c.telegramMessage } : null;
};

export const noticeRef = (app: App, id: string) => read(one<{ context: string | null }>(app.db, "select context from notifications where id = ?", id)?.context);
export const keepNoticeRef = (app: App, id: string, ref: SentRef) =>
  run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.telegramChat', ?, '$.telegramMessage', ?) where id = ?", ref.chatId, ref.messageId, id);

export const askRef = (app: App, id: string) => read(one<{ context: string | null }>(app.db, "select context from asks where id = ?", id)?.context);
export const keepAskRef = (app: App, id: string, ref: SentRef) =>
  run(app.db, "update asks set context = json_set(coalesce(context, '{}'), '$.telegramChat', ?, '$.telegramMessage', ?) where id = ?", ref.chatId, ref.messageId, id);
