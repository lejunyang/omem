// Telegram bot channel (docs/v2/restructure/channels.md §2.10): one instance `telegram` on the channel
// contract. The configured owner (telegram.ownerChatId) and members bound to `telegram` in identities talk
// to the assistant; a Telegram user's id is also their private chat id, which is where notifications go.
import { dbStart } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { identitiesOf } from "../../../core/users.ts";
import { webBase, webLink } from "../../../core/util.ts";
import { listNotifications, type Notification } from "../../../kernel/asks/notify.ts";
import { LOCAL_HOST } from "../../../kernel/asks/ui-blocks.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { chunkMessage } from "../../../kernel/channels/common.ts";
import type { ChannelInstance, ChatAddress, SentRef } from "../../../kernel/channels/contract.ts";
import { registerChannel } from "../../../kernel/channels/registry.ts";
import { editText, telegramApi, TG_MAX, topicParams, type TelegramApi, type TextLink } from "./api.ts";
import { telegramAsks } from "./asks.ts";
import { pollTelegram } from "./bot.ts";
import { keepNoticeRefs, noticeRefs } from "./refs.ts";

const ID = "telegram";
const MAX = TG_MAX;
/** What a message of an earlier state says when it is too old to delete. */
const STALE = "（这条通知已有新状态，这里是旧内容）";
/** The Bot API's answer for a message that is no longer there (deleted in the chat). */
const GONE = /message to (delete|edit) not found/i;

/** Always the signed-in user's inbox. The notification's own link can point somewhere else. */
function inboxUrl(app: App) {
  const base = webBase(app);
  if (!base || !/^https?:\/\/[^/]/i.test(base) || /[?#\\\s]/.test(base)) return;
  const url = URL.parse(webLink(app, "#/notifications"));
  if (!url || url.username || url.password || LOCAL_HOST.test(url.hostname.replace(/\.$/, ""))) return;
  return url.href;
}

type NoticeText = { parts: string[]; link?: TextLink };

/** Fit a silent update into the messages we have. Only the last one may need a link to the full body. */
async function silentText(app: App, n: Notification, text: string, slots: number): Promise<NoticeText> {
  // Keep normal line breaks when they fit. Otherwise use all available space before clipping.
  if (text.length <= slots * MAX) {
    const parts = chunkMessage(text, MAX);
    if (parts.length <= slots) return { parts };
  }
  const segments = new Intl.Segmenter().segment(text);
  const cut = (limit: number) => {
    // Keep a joined emoji or a literal character reference such as &amp; together.
    const end = segments.containing(limit)!.index;
    const partial = /&(?:#x?[0-9a-f]*|[a-z][a-z0-9]*)?$/i.exec(text.slice(Math.max(0, end - 34), end));
    return partial && /^[a-z0-9#]*;/i.test(text.slice(end, end + 34)) ? end - partial[0].length : end;
  };
  const parts: string[] = [];
  let start = 0;
  while (parts.length < slots - 1 && text.length - start > MAX) {
    const end = cut(start + MAX);
    if (end <= start) break;
    parts.push(text.slice(start, end));
    start = end;
  }
  if (text.length - start <= MAX) return { parts: [...parts, text.slice(start)] };

  // Web lists only the latest states, and a bundle shows its items in place of its body.
  const visible = await can(app, n.userId, "notifications.view") && (await listNotifications(app, n.userId))
    .some((row) => row.id === n.id && row.title === n.title && row.body === n.body && !row.bundle?.length);
  const hint = visible ? "到 omem 网页的「通知」查看全文" : "内容过长，只显示了前一部分";
  const url = visible ? inboxUrl(app) : undefined;
  const end = cut(start + MAX - hint.length - "…\n\n".length);
  const prefix = `${text.slice(start, end)}…\n\n`;
  parts.push(prefix + hint);
  return { parts, link: url ? { offset: prefix.length, length: hint.length, url } : undefined };
}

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
   * only give it a destination for extra messages when the update may ping the person.
   */
  const replaceParts = async (to: ChatAddress | null, earlier: SentRef[], { parts, link }: NoticeText) => {
    const ids: string[] = [];
    for (const [i, part] of parts.entries()) {
      if (earlier[i]) {
        await editText(api, earlier[i], part, undefined, i === parts.length - 1 ? link : undefined);
        ids.push(earlier[i].messageId);
      } else if (to) ids.push((await send(to, part)).messageId);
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
    notice: async (n, originalUrgency) => {
      const to = await inst.direct(n.userId);
      if (!to) return;
      const silent = n.urgency === "silent" || originalUrgency === "silent";
      const mine = (r: SentRef) => r.chatId === to.chatId;
      const earlier = n.replaces ? await noticeRefs(app, n.replaces) : { parts: [], stale: [] };
      const old = earlier.parts.filter(mine);
      if (silent && !old.length) return;
      const text = `${n.title}\n${n.body}`;
      const content = silent ? await silentText(app, n, text, old.length) : { parts: chunkMessage(text, MAX) };
      // Out of date once this state is shown: what earlier states left behind, and the earlier messages it does not reuse.
      const outdated = earlier.stale.filter(mine);
      let ids: string[] | null = null;
      if (old.length) {
        try {
          ids = await replaceParts(silent ? null : to, old, content);
          outdated.push(...old.slice(content.parts.length));
        } catch (e) {
          if (silent) {
            console.warn(`[omem] Telegram 静默更新失败，保留原消息：${(e as Error).message}`);
            await keepNoticeRefs(app, n.id, to.chatId, old.map((r) => r.messageId), outdated);
            return;
          }
          console.warn(`[omem] Telegram 改原通知失败，改发新消息：${(e as Error).message}`);
        }
      }
      if (!ids) {
        ids = [];
        for (const part of content.parts) ids.push((await send(to, part)).messageId);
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
  await dbStart(() => pollTelegram(app, inst, api, onCallback, () => stopped));
  console.log("[omem] Telegram 机器人已启动");
}
