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

/** Keep a joined emoji or a literal character reference such as &amp; together. */
const graphemes = new Intl.Segmenter();
function cutAt(text: string, limit: number) {
  const end = graphemes.segment(text).containing(limit)!.index;
  const partial = /&(?:#x?[0-9a-f]*|[a-z][a-z0-9]*)?$/i.exec(text.slice(Math.max(0, end - 34), end));
  return partial && /^[a-z0-9#]*;/i.test(text.slice(end, end + 34)) ? end - partial[0].length : end;
}

/** Keep normal line breaks when they fit. Leave any overflow in the last part until we edit it. */
function silentParts(text: string, slots: number) {
  const parts: string[] = [];
  while (parts.length < slots - 1 && text.length > MAX) {
    const line = text.lastIndexOf("\n", MAX);
    const useLine = line >= MAX / 2 && text.length - line - 1 <= (slots - parts.length - 1) * MAX;
    const end = useLine ? line : cutAt(text, MAX);
    if (!end) break;
    parts.push(text.slice(0, end));
    text = text.slice(useLine ? end + 1 : end);
  }
  if (text) parts.push(text);
  return parts;
}

/** The recipient's access or the visible state may have changed while earlier edits were in flight. */
async function preview(app: App, n: Notification, text: string): Promise<{ text: string; link?: TextLink }> {
  // Web lists only the latest states, and a bundle shows its items in place of its body.
  const visible = await can(app, n.userId, "notifications.view") && (await listNotifications(app, n.userId))
    .some((row) => row.id === n.id && row.title === n.title && row.body === n.body && !row.bundle?.length);
  const hint = visible ? "到 omem 网页的「通知」查看全文" : "内容过长，只显示了前一部分";
  const url = visible ? inboxUrl(app) : undefined;
  const end = cutAt(text, MAX - hint.length - "…\n\n".length);
  const prefix = `${text.slice(0, end)}…\n\n`;
  return { text: prefix + hint, link: url ? { offset: prefix.length, length: hint.length, url } : undefined };
}

function telegramInstance(app: App, api: TelegramApi, stop: () => void) {
  const cfg = app.config.telegram;
  const chatFor = async (userId: string, config: typeof cfg) =>
    userId === "owner" ? config.ownerChatId : (await identitiesOf(app, userId)).find((i) => i.channel === ID)?.external_id;
  const send = async (to: ChatAddress, text: string): Promise<SentRef> => {
    const m = (await api("sendMessage", {
      chat_id: to.chatId, text, disable_web_page_preview: true, ...topicParams(to.topicId),
      ...(to.replyTo ? { reply_parameters: { message_id: Number(to.replyTo), allow_sending_without_reply: true } } : {}),
    })) as { message_id: number };
    return { channel: ID, chatId: to.chatId, messageId: String(m.message_id), ...(to.topicId ? { topicId: to.topicId } : {}) };
  };
  /**
   * Take messages a notification no longer lives in out of the chat: delete them, or (too old to delete) mark them
   * out of date. Messages already gone count as done. The ones neither worked for, to try again with the next state.
   */
  const retire = async (refs: SentRef[], sameChat: () => Promise<boolean>) => {
    const left: SentRef[] = [];
    for (const old of refs) {
      if (!await sameChat()) return null;
      try {
        await api("deleteMessage", { chat_id: old.chatId, message_id: Number(old.messageId) });
        continue;
      } catch (e) {
        if (GONE.test((e as Error).message)) continue;
      }
      if (!await sameChat()) return null;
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
  // From the first send through the last edit and its saved IDs, only one state of each notice is in flight.
  const pending = new Map<string, Promise<string | undefined>>();
  async function deliverNotice(n: Notification, silent: boolean, prior?: Promise<string | undefined>) {
    // Pin the recipient on arrival, then wait for the previous state to finish updating its message IDs.
    const [address, previous] = await Promise.allSettled([inst.direct(n.userId), prior]);
    if (address.status === "rejected") throw address.reason;
    const to = address.value;
    if (!to) return;
    const sameChat = async () => await chatFor(n.userId, app.config.telegram) === to.chatId;
    const mine = (r: SentRef) => r.chatId === to.chatId;
    // Two overlapping updates can both name the same predecessor, whose tail may just have been retired.
    const replaces = previous.status === "fulfilled" ? previous.value ?? n.replaces : n.replaces;
    const earlier = replaces ? await noticeRefs(app, replaces) : { parts: [], stale: [] };
    const old = earlier.parts.filter(mine);
    const outdated = earlier.stale.filter(mine);
    const text = `${n.title}\n${n.body}`;
    for (;;) {
      if (silent && !old.length) return;
      const parts = silent ? silentParts(text, old.length) : chunkMessage(text, MAX);
      const ids: string[] = [];
      try {
        for (const [i, part] of parts.entries()) {
          const tail = part.length > MAX ? await preview(app, n, part) : undefined;
          if (!await sameChat()) return;
          if (old[i]) {
            await editText(api, old[i], tail?.text ?? part, undefined, tail?.link);
            ids.push(old[i].messageId);
          } else if (!silent) ids.push((await send(to, part)).messageId);
        }
      } catch (e) {
        if (!old.length) throw e;
        if (silent) {
          // A message actually deleted from the chat no longer counts towards the available space.
          if (GONE.test((e as Error).message)) {
            old.splice(ids.length, 1);
            continue;
          }
          if (!await sameChat()) return;
          console.warn(`[omem] Telegram 静默更新失败，保留原消息：${(e as Error).message}`);
          await keepNoticeRefs(app, n.id, to.chatId, old.map((r) => r.messageId), outdated);
          return n.id;
        }
        console.warn(`[omem] Telegram 改原通知失败，改发新消息：${(e as Error).message}`);
        outdated.push(...old);
        old.length = 0;
        continue;
      }
      outdated.push(...old.slice(parts.length));
      const left = await retire(outdated, sameChat);
      if (!left || !await sameChat()) return;
      await keepNoticeRefs(app, n.id, to.chatId, ids, left);
      return n.id;
    }
  }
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
      const chatId = await chatFor(userId, cfg);
      return chatId ? { channel: ID, chatId, kind: "p2p" } : null;
    },
    edit: (ref, markdown) => editText(api, ref, markdown),
    notice: async (n, originalUrgency) => {
      const key = `${n.userId}:${n.dedupKey ?? n.replaces ?? n.id}`;
      const job = deliverNotice(n, n.urgency === "silent" || originalUrgency === "silent", pending.get(key));
      pending.set(key, job);
      try { await job; }
      finally { if (pending.get(key) === job) pending.delete(key); }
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
