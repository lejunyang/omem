// Telegram bot channel (docs/v2/restructure/channels.md §2.10): one instance `telegram` on the channel
// contract. The configured owner (telegram.ownerChatId) and members bound to `telegram` in identities talk
// to the assistant; a Telegram user's id is also their private chat id, which is where notifications go.
import { dbBegun, dbTurn } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { identitiesOf } from "../../../core/users.ts";
import type { Notification } from "../../../kernel/asks/notify.ts";
import { chunkMessage } from "../../../kernel/channels/common.ts";
import type { ChannelInstance, ChatAddress, SentRef } from "../../../kernel/channels/contract.ts";
import { registerChannel } from "../../../kernel/channels/registry.ts";
import { editText, telegramApi, TG_MAX, topicParams, type TelegramApi } from "./api.ts";
import { telegramAsks } from "./asks.ts";
import { pollTelegram } from "./bot.ts";
import { keepNoticeRefs, noticeRefs } from "./refs.ts";

const ID = "telegram";
const MAX = TG_MAX;
/** What a message of an earlier state says when it is too old to delete. */
const STALE = "（这条通知已有新状态，这里是旧内容）";
/** The Bot API's answer for a message that is no longer there (deleted in the chat). */
const GONE = /message to (delete|edit) not found/i;

function telegramInstance(app: App, api: TelegramApi, stop: () => void) {
  const cfg = app.config.telegram;
  const send = async (to: ChatAddress, text: string): Promise<SentRef> => {
    const m = (await api("sendMessage", {
      chat_id: to.chatId, text, disable_web_page_preview: true, ...topicParams(to.topicId),
      ...(to.replyTo ? { reply_parameters: { message_id: Number(to.replyTo), allow_sending_without_reply: true } } : {}),
    })) as { message_id: number };
    return { channel: ID, chatId: to.chatId, messageId: String(m.message_id), ...(to.topicId ? { topicId: to.topicId } : {}) };
  };
  /**
   * Put a notification's new text over the messages its earlier state went out as: edit them part by part and
   * send the parts there are no messages for. The ids the new state now lives in, in order.
   */
  const replaceParts = async (to: ChatAddress, earlier: SentRef[], parts: string[]) => {
    const ids: string[] = [];
    for (const [i, part] of parts.entries()) {
      if (earlier[i]) {
        await editText(api, earlier[i], part);
        ids.push(earlier[i].messageId);
      } else ids.push((await send(to, part)).messageId);
    }
    return ids;
  };
  /**
   * Take messages a notification no longer lives in out of the chat: delete them, or (too old to delete) mark them
   * out of date. Messages already gone count as done. The ones neither worked for, to try again with the next state.
   */
  const retire = async (refs: SentRef[]) => {
    const left: SentRef[] = [];
    for (const old of refs) {
      try {
        await api("deleteMessage", { chat_id: old.chatId, message_id: Number(old.messageId) });
        continue;
      } catch (e) {
        if (GONE.test((e as Error).message)) continue;
      }
      try {
        await editText(api, old, STALE);
      } catch (e) {
        if (GONE.test((e as Error).message)) continue;
        console.warn(`[omem] Telegram 收起旧通知的消息失败，下次再试：${(e as Error).message}`);
        left.push(old);
      }
    }
    return left;
  };
  const inst: ChannelInstance = {
    id: ID,
    provider: "telegram",
    label: "Telegram",
    maxLength: MAX,
    caps: { asks: { forms: false, edit: true }, edit: true, topics: true },
    owner: () => cfg.ownerChatId,
    unboundHint: (senderId) => `这个机器人还没有绑定主人。请在 omem 配置中设置 telegram.ownerChatId 为 ${senderId}，然后重启服务。`,
    send,
    direct: async (userId) => {
      const chatId = userId === "owner" ? cfg.ownerChatId : (await identitiesOf(app, userId)).find((i) => i.channel === ID)?.external_id;
      return chatId ? { channel: ID, chatId, kind: "p2p" } : null;
    },
    edit: (ref, markdown) => editText(api, ref, markdown),
    // Like the text default, except that a newer state of a notification edits the messages the earlier one went out as.
    notice: async (n: Notification) => {
      const to = await inst.direct(n.userId);
      if (!to) return;
      const parts = chunkMessage(`${n.title}\n${n.body}`, MAX);
      const mine = (r: SentRef) => r.chatId === to.chatId;
      const earlier = n.replaces ? await noticeRefs(app, n.replaces) : { parts: [], stale: [] };
      const old = earlier.parts.filter(mine);
      // Out of date once this state is shown: what earlier states left behind, and the earlier messages it does not reuse.
      const outdated = earlier.stale.filter(mine);
      let ids: string[] | null = null;
      if (old.length) {
        try {
          ids = await replaceParts(to, old, parts);
          outdated.push(...old.slice(parts.length));
        } catch (e) {
          console.warn(`[omem] Telegram 改原通知失败，改发新消息：${(e as Error).message}`);
        }
      }
      if (!ids) {
        // In-app only: it reaches here only as the newer state of a message there is none of to edit.
        if (n.urgency === "silent") return;
        ids = [];
        for (const part of parts) ids.push((await send(to, part)).messageId);
        outdated.push(...old);
      }
      await keepNoticeRefs(app, n.id, to.chatId, ids, await retire(outdated));
    },
    stop,
  };
  const { asks, onCallback } = telegramAsks(app, inst, api);
  inst.asks = asks;
  return { inst, onCallback };
}

export async function startTelegram(app: App) {
  const cfg = app.config.telegram;
  const token = process.env[cfg.tokenEnv];
  if (!token) throw new Error(`需要环境变量 ${cfg.tokenEnv}`);
  const api = telegramApi(token);
  let stopped = false;
  let undo = () => {};
  const { inst, onCallback } = telegramInstance(app, api, () => { stopped = true; undo(); });
  undo = registerChannel(app, inst);
  void dbTurn(() => pollTelegram(app, inst, api, onCallback, () => stopped)); await dbBegun();
  console.log("[omem] Telegram 机器人已启动");
}
