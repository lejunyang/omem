// Telegram bot channel (docs/v2/restructure/channels.md §2.10): one instance `telegram` on the channel
// contract. The configured owner (telegram.ownerChatId) and members bound to `telegram` in identities talk
// to the assistant; a Telegram user's id is also their private chat id, which is where notifications go.
import type { App } from "../../../core/app.ts";
import { identitiesOf } from "../../../core/users.ts";
import { truncate } from "../../../core/util.ts";
import type { Notification } from "../../../kernel/asks/notify.ts";
import { chunkMessage } from "../../../kernel/channels/common.ts";
import type { ChannelInstance, ChatAddress, SentRef } from "../../../kernel/channels/contract.ts";
import { registerChannel } from "../../../kernel/channels/registry.ts";
import { telegramApi, topicParams, type TelegramApi } from "./api.ts";
import { pollTelegram } from "./bot.ts";
import { keepNoticeRef, noticeRef } from "./refs.ts";

const ID = "telegram";
/** Under the Bot API's 4,096 characters per message. */
const MAX = 3900;

/** Change a message's text (and its buttons: none unless given). Unchanged text is not an error. */
export async function editText(api: TelegramApi, ref: SentRef, text: string, markup?: unknown) {
  try {
    await api("editMessageText", { chat_id: ref.chatId, message_id: Number(ref.messageId), text: truncate(text, MAX), disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) });
  } catch (e) {
    if (!/message is not modified/i.test((e as Error).message)) throw e;
  }
}

function telegramInstance(app: App, api: TelegramApi, stop: () => void): ChannelInstance {
  const cfg = app.config.telegram;
  const send = async (to: ChatAddress, text: string): Promise<SentRef> => {
    const m = (await api("sendMessage", {
      chat_id: to.chatId, text, disable_web_page_preview: true, ...topicParams(to.topicId),
      ...(to.replyTo ? { reply_parameters: { message_id: Number(to.replyTo), allow_sending_without_reply: true } } : {}),
    })) as { message_id: number };
    return { channel: ID, chatId: to.chatId, messageId: String(m.message_id), ...(to.topicId ? { topicId: to.topicId } : {}) };
  };
  const inst: ChannelInstance = {
    id: ID,
    provider: "telegram",
    label: "Telegram",
    maxLength: MAX,
    caps: { edit: true, topics: true },
    owner: () => cfg.ownerChatId,
    unboundHint: (senderId) => `这个机器人还没有绑定主人。请在 omem 配置中设置 telegram.ownerChatId 为 ${senderId}，然后重启服务。`,
    send,
    direct: (userId) => {
      const chatId = userId === "owner" ? cfg.ownerChatId : identitiesOf(app, userId).find((i) => i.channel === ID)?.external_id;
      return chatId ? { channel: ID, chatId, kind: "p2p" } : null;
    },
    edit: (ref, markdown) => editText(api, ref, markdown),
    // Like the text default, except that a newer state of a notification edits the message the earlier one went out as.
    notice: async (n: Notification) => {
      const to = inst.direct(n.userId);
      if (!to) return;
      const text = `${n.title}\n${n.body}`;
      const earlier = n.replaces ? noticeRef(app, n.replaces) : null;
      if (earlier?.chatId === to.chatId) {
        try {
          await editText(api, earlier, text);
          keepNoticeRef(app, n.id, earlier);
          return;
        } catch (e) {
          console.warn(`[omem] Telegram 改原通知失败，改发新消息：${(e as Error).message}`);
        }
      }
      // In-app only: it reaches here only as the newer state of a message there is none of to edit.
      if (n.urgency === "silent") return;
      let first: SentRef | null = null;
      for (const part of chunkMessage(text, MAX)) {
        const ref = await send(to, part);
        first ??= ref;
      }
      if (first) keepNoticeRef(app, n.id, first);
    },
    stop,
  };
  return inst;
}

export async function startTelegram(app: App) {
  const cfg = app.config.telegram;
  const token = process.env[cfg.tokenEnv];
  if (!token) throw new Error(`需要环境变量 ${cfg.tokenEnv}`);
  const api = telegramApi(token);
  let stopped = false;
  let undo = () => {};
  const inst = telegramInstance(app, api, () => { stopped = true; undo(); });
  undo = registerChannel(app, inst);
  void pollTelegram(app, inst, api, async () => {}, () => stopped);
  console.log("[omem] Telegram 机器人已启动");
}
