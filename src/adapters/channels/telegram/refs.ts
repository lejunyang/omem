// The Telegram message a notification or an ask went out as, kept in that row's `context`
// (`telegramChat`, `telegramMessage`), so a newer state of it edits that message, also after a restart.
// A notification longer than one message went out as several: its `telegramMessage` lists their ids in order, comma-separated.
// `telegramStale` lists the messages of earlier states that could be neither deleted nor marked out of date yet.
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import type { SentRef } from "../../../kernel/channels/contract.ts";

type Kept = { telegramChat?: string; telegramMessage?: string; telegramStale?: string | null };
const read = (context: string | null | undefined): SentRef | null => {
  const c = JSON.parse(context ?? "{}") as Kept;
  return c.telegramChat && c.telegramMessage ? { channel: "telegram", chatId: c.telegramChat, messageId: c.telegramMessage } : null;
};

/** The messages a notification lives in, in order, and the out-of-date ones still to take out of the chat. */
export async function noticeRefs(app: App, id: string): Promise<{ parts: SentRef[]; stale: SentRef[] }> {
  const c = JSON.parse((await one<{ context: string | null }>(app.db, "select context from notifications where id = ?", id))?.context ?? "{}") as Kept;
  const refs = (ids: string | null | undefined): SentRef[] =>
    c.telegramChat && ids ? ids.split(",").map((messageId) => ({ channel: "telegram", chatId: c.telegramChat!, messageId })) : [];
  return { parts: refs(c.telegramMessage), stale: refs(c.telegramStale) };
}
export const keepNoticeRefs = (app: App, id: string, chatId: string, messageIds: string[], stale: SentRef[] = []) =>
  run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.telegramChat', ?, '$.telegramMessage', ?, '$.telegramStale', ?) where id = ?",
    chatId, messageIds.join(","), stale.map((r) => r.messageId).join(",") || null, id);

export const askRef = async (app: App, id: string) => read((await one<{ context: string | null }>(app.db, "select context from asks where id = ?", id))?.context);
export const keepAskRef = (app: App, id: string, ref: SentRef) =>
  run(app.db, "update asks set context = json_set(coalesce(context, '{}'), '$.telegramChat', ?, '$.telegramMessage', ?) where id = ?", ref.chatId, ref.messageId, id);
