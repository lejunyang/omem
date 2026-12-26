import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { memberIn, privateChatOnList } from "../identity/chat-access.ts";
import { audit, can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { messageFeedback } from "../../../../kernel/channels/message-feedback.ts";
import { larkConfig } from "../module/config.ts";
import { larkClientFor, larkErrorText } from "./lark-send.ts";

type Message = {
  message_id: string;
  chat_id: string;
  deleted?: boolean;
  parent_id?: string;
  sender?: { sender_type?: string; id_type?: string; id?: string };
};

/** The browser and the agent can name a message, but neither can vouch for its chat or sender. */
export async function liveMessage(bot: string, chatId: string, id: string): Promise<Message | null> {
  if (!/^om_[\w-]+$/.test(id)) return null;
  const r = await larkClientFor(bot).im.message.get({ path: { message_id: id } });
  if (r?.code !== 0) return null;
  return r.data?.items?.find((m: Message) => m.message_id === id && m.chat_id === chatId && !m.deleted) ?? null;
}

/** Whether Feishu says the message was recalled, asked as the main bot. */
export async function isRecalled(id: string) {
  const r = await larkClientFor("main").im.message.get({ path: { message_id: id } });
  return !!r?.data?.items?.find((m: Message) => m.message_id === id)?.deleted;
}

function sentByMain(app: App, message: Message) {
  const sender = message.sender;
  const id = larkConfig(app).appId;
  return !!id && sender?.sender_type === "app" && sender.id_type === "app_id" && sender.id === id;
}

/** Selecting a reply can also expose its immediate parent. Never follow a quote into another chat. */
export async function recallTargets(app: App, userId: string, chatId: string, ids: string[]) {
  if (!ids.length || !larkConfig(app).enabled || !await can(app, userId, "lark.recall")) return [];
  if (!await isOwner(app, userId)) {
    // A group roster or the submitter’s own private chat list proves access. The live sender check
    // below still has to match the main app in that exact chat, including for private messages.
    const inGroup = await memberIn(chatId, await larkOpenIdOf(app, userId));
    if (!inGroup && !(await privateChatOnList(app, userId, chatId))) return [];
  }
  const found: { selected: string; messageId: string }[] = [];
  const selected = new Set(ids);
  const reads = new Map<string, Promise<Message | null>>();
  const read = (id: string) => {
    if (!reads.has(id)) reads.set(id, liveMessage("main", chatId, id).catch(() => null));
    return reads.get(id)!;
  };
  // Bound concurrent requests on a multi-selection and read a shared parent just once.
  const queue = [...selected];
  while (queue.length) {
    const batch = await Promise.all(queue.splice(0, 4).map(async id => {
      const m = await read(id);
      const parent = m?.parent_id && !selected.has(m.parent_id) ? await read(m.parent_id) : null;
      return { id, m, parent };
    }));
    for (const { id, m, parent } of batch) {
      if (m && sentByMain(app, m)) found.push({ selected: id, messageId: id });
      if (parent && sentByMain(app, parent) && !found.some(t => t.messageId === parent.message_id))
        found.push({ selected: id, messageId: parent.message_id });
    }
  }
  return found;
}

export async function recallBotMessage(app: App, userId: string, chatId: string, selected: string, messageId: string) {
  if (!await can(app, userId, "lark.recall")) throw new HttpError(403, "没有撤回机器人消息的权限");
  try {
    const targets = await recallTargets(app, userId, chatId, [selected]);
    if (!targets.some(t => t.messageId === messageId)) throw new HttpError(403, "无法确认这是当前会话里主机器人发出的有效消息");
    const r = await larkClientFor("main").im.message.delete({ path: { message_id: messageId } });
    if (r?.code !== 0) throw new Error(r?.msg || "飞书没有确认撤回");
    await audit(app, userId, "lark.recall", messageId, { chatId, selected });
    await messageFeedback(app, { channel: "lark", messageId, what: "recalled", by: userId });
    return { recalled: true };
  } catch (e) {
    const error = larkErrorText(e);
    await audit(app, userId, "lark.recall", messageId, { chatId, selected, error });
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, `撤回失败，请检查撤回时限和机器人权限。\n${error}`);
  }
}
