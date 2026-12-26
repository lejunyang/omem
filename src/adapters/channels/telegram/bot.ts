// The Telegram bot's long polling (getUpdates: no public URL needed) and what it does with an incoming
// message: the host's receiving path (registry.ts receiveMessage) with the space and topic picked here.
import { dbBegun, dbTurn, dbStart } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { resolveIdentity } from "../../../core/users.ts";
import type { ChannelInstance, InboundMessage } from "../../../kernel/channels/contract.ts";
import { receiveMessage } from "../../../kernel/channels/registry.ts";
import { topicParams, type TelegramApi, type TgCallback, type TgMessage, type TgUpdate } from "./api.ts";

/**
 * An incoming text as the host reads it, or null when it is not for the bot. In a group only messages
 * that mention the bot, reply to it or are a command count. Topics: only a message in a forum topic (or a
 * private chat in topic mode) carries `is_topic_message`; a plain reply thread in a group is not a topic.
 */
export async function inbound(app: App, inst: ChannelInstance, m: TgMessage, botName: string): Promise<InboundMessage | null> {
  if (!m.text) return null;
  const group = m.chat.type !== "private";
  const sender = m.from ? String(m.from.id) : "";
  const addressed = !group || (!!botName && m.text.includes(`@${botName}`)) || (!!botName && m.reply_to_message?.from?.username === botName) || m.text.startsWith("/");
  const topic = m.is_topic_message && m.message_thread_id ? String(m.message_thread_id) : undefined;
  return {
    address: { channel: inst.id, chatId: String(m.chat.id), kind: group ? "group" : "p2p", ...(topic ? { topicId: topic } : {}) },
    messageId: String(m.message_id),
    senderId: sender,
    ...(m.from?.first_name ? { senderName: m.from.first_name } : {}),
    text: botName ? m.text.replace(`@${botName}`, "").trim() : m.text,
    addressed,
    // The owner's chats and every group start in telegram.defaultSpace; a member's private chat in theirs.
    ...(group || (!!sender && sender === await inst.owner?.()) ? { spaceId: app.config.telegram.defaultSpace } : {}),
  };
}

/** Poll until `stopped()`; messages go to the host, button presses to `onCallback`. */
export async function pollTelegram(app: App, inst: ChannelInstance, api: TelegramApi, onCallback: (q: TgCallback) => Promise<void>, stopped: () => boolean) {
  let botName = "";
  try {
    botName = ((await api("getMe")) as { username: string }).username;
  } catch {}
  let offset = 0;
  while (!stopped()) {
    try {
      const updates = (await api("getUpdates", { offset, timeout: 50, allowed_updates: ["message", "callback_query"] })) as TgUpdate[];
      for (const u of updates) {
        offset = u.update_id + 1;
        if (stopped()) return;
        if (u.callback_query) {
          await dbStart(() => onCallback(u.callback_query!));
          continue;
        }
        const m = u.message && await inbound(app, inst, u.message, botName);
        if (!m) continue;
        if (m.addressed && await resolveIdentity(app, inst.id, m.senderId))
          void api("sendChatAction", { chat_id: m.address.chatId, action: "typing", ...topicParams(m.address.topicId) }).catch(() => {});
        // Not awaited: the next update is read while this turn runs.
        void dbTurn(() => receiveMessage(app, inst, m)).catch((e) => console.warn("[omem] Telegram 消息处理失败：", (e as Error).message)); await dbBegun();
      }
    } catch (e) {
      if (stopped()) return;
      console.warn("[omem] Telegram 轮询失败：", (e as Error).message);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}
