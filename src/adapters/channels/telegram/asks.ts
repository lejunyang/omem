// Ask cards on Telegram (docs/v2/restructure/channels.md §2.10): the ask's text with its options as inline
// buttons (`callback_data` = `a:<askId>:<option>`, `y` / `n` for an approval); a press answers it through the
// host (answerAsk), and once answered or closed the card is edited into its outcome without buttons.
// Replying with a number in the chat still answers it (asks.ts answerFromMessage). Not drawn here, so the
// host sends them where it does today: the host's own asks (`handler`: review plans, confirming a push; the
// Feishu bot's private chat when it is on, text with a link otherwise), asks put to someone else, forms
// (text with a link to the web page), and asks whose conversation is not on Telegram.
import type { App } from "../../../core/app.ts";
import { one, dbTurn } from "../../../core/db.ts";
import { resolveIdentity } from "../../../core/users.ts";
import { truncate } from "../../../core/util.ts";
import { findThread } from "../../../kernel/agent/session/threads.ts";
import { addressedAsk, answerAsk, askText, forOwner, type Ask } from "../../../kernel/asks/asks.ts";
import type { ChannelInstance, ChatAddress } from "../../../kernel/channels/contract.ts";
import { editText, topicParams, type TelegramApi, type TgCallback } from "./api.ts";
import { askRef, keepAskRef } from "./refs.ts";

/** A press is acknowledged by then even when the answer takes longer (a held approval runs its tool). */
const ACK_WAIT_MS = 2500;

const keyboard = (ask: Ask) => ({
  inline_keyboard: ask.kind === "approval"
    ? [[{ text: "批准", callback_data: `a:${ask.id}:y` }, { text: "拒绝", callback_data: `a:${ask.id}:n` }]]
    : ask.options.map((o, i) => [{ text: `${i + 1}. ${o.label}`, callback_data: `a:${ask.id}:${i}` }]),
});
const NO_BUTTONS = { inline_keyboard: [] };

/** What a settled card says under its question. */
function outcome(ask: Ask) {
  const result = ask.result ? `\n${truncate(forOwner(ask.result), 600)}` : "";
  if (ask.status === "cancelled") return `${ask.lapsedAs ?? "已失效"}${ask.lapsed ? `：${ask.lapsed}` : ""}${result}`;
  if (ask.kind === "approval") return `${ask.approved ? "已批准" : "已拒绝"}${ask.answer ? `（${ask.answer}）` : ""}${result}`;
  return `已回答：${ask.answer ?? "（空）"}${result}`;
}
const question = (ask: Ask) => `${ask.kind === "approval" ? "需要你批准：" : ask.kind === "question" ? "需要你回答：" : ""}${ask.question}`;

/** Where the card goes: an address on this instance the ask names (`context.deliverTo`), else its conversation when that is on this instance and the ask is the assistant's own question to the person in it. */
async function target(app: App, inst: ChannelInstance, ask: Ask): Promise<ChatAddress | null> {
  const context = JSON.parse((await one<{ context: string | null }>(app.db, "select context from asks where id = ?", ask.id))?.context ?? "{}") as { deliverTo?: ChatAddress };
  if (context.deliverTo?.channel === inst.id) return context.deliverTo;
  if (ask.handler || ask.askedBy || ask.ui?.fields?.length || !ask.conversationId) return null;
  const t = await findThread(app, ask.conversationId);
  if (t?.channel !== inst.id) return null;
  const [chatId, keyTopic] = (t.key ?? "").split("#");
  const topicId = t.settings.lastTopicId ?? keyTopic;
  return chatId ? { channel: inst.id, chatId, kind: t.settings.group ? "group" : "p2p", ...(topicId ? { topicId } : {}) } : null;
}

export function telegramAsks(app: App, inst: ChannelInstance, api: TelegramApi) {
  const closed = async (ask: Ask) => {
    const ref = await askRef(app, ask.id);
    if (ref) await editText(api, ref, `${question(ask)}\n\n${outcome(ask)}`, NO_BUTTONS);
  };
  const asks: NonNullable<ChannelInstance["asks"]> = {
    async show(ask) {
      const to = await target(app, inst, ask);
      if (!to) return false;
      const m = (await api("sendMessage", { chat_id: to.chatId, text: truncate(askText(ask, app), inst.maxLength), disable_web_page_preview: true, reply_markup: keyboard(ask), ...topicParams(to.topicId) })) as { message_id: number };
      await keepAskRef(app, ask.id, { channel: inst.id, chatId: to.chatId, messageId: String(m.message_id) });
      return true;
    },
    async revised(ask) {
      const ref = await askRef(app, ask.id);
      if (ref) await editText(api, ref, askText(ask, app), keyboard(ask));
    },
    closed,
  };

  /** A button press: answered through the host, and always acknowledged (Telegram keeps the button spinning otherwise). */
  async function onCallback(q: TgCallback) {
    let acked = false;
    const ack = (text?: string) => {
      if (acked) return;
      acked = true;
      void api("answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text: truncate(text, 190) } : {}) }).catch(() => {});
    };
    try {
      const m = /^a:([^:]+):(y|n|\d+)$/.exec(q.data ?? "");
      if (!m) return ack("这个按钮已经失效了");
      const by = await resolveIdentity(app, inst.id, q.from.id);
      if (!by) return ack("你不能回答这个提问");
      const ask = await addressedAsk(app, m[1], by);
      if (ask.status !== "pending") {
        ack("已经处理过了");
        return await closed(ask);
      }
      const input = ask.kind === "approval" ? { approved: m[2] === "y" } : { choice: Number(m[2]) };
      const answering = dbTurn(() => answerAsk(app, ask.id, { ...input, by, deferEffects: ask.kind === "approval" }));
      const done = await Promise.race([answering, new Promise<null>((ok) => setTimeout(() => ok(null), ACK_WAIT_MS))]);
      if (!done) {
        ack("收到，正在处理");
        await answering;
        return;
      }
      ack(ask.kind === "suggestion" ? "收到，接着做" : ask.kind === "approval" ? (done.approved ? "已批准" : "已拒绝") : "已回答");
    } catch (e) {
      // Refused (not theirs, already settled, a bad option) before the ack: the person sees why. After it: the log.
      if (acked) console.warn(`[omem] Telegram 按钮处理失败：${(e as Error).message}`);
      else ack((e as Error).message);
    }
  }
  return { asks, onCallback };
}
