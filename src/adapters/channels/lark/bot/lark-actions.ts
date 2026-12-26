import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one, dbTurn, dbAfter } from "../../../../core/db.ts";
import { OWNER } from "../../../../core/users.ts";
import { markReadIds, notifyRecurring } from "../../../../kernel/asks/notify.ts";
import { currentBot } from "../bot-context.ts";
import { larkUser } from "./lark-bots.ts";
import { bindInteraction, type Interaction, getInteraction, interactionForMessage, updateEphemeralCard, updateLarkCard, withPersonAt } from "../messages/lark-send.ts";
import { isConversationModelCard } from "./actions/chat.ts";
import { purposeHandlers, fallbackAction } from "./actions/index.ts";
import { quickName, safeJson, type CardActionResult } from "./actions/shared.ts";

export { rawCard } from "./actions/shared.ts";

/**
 * A button press, select or form submit on one of the bot's cards
 * (`card.action.trigger`). The return value is the callback response (a toast).
 *
 * - Only the people a card names may act on it.
 * - Drafts: "发送" posts the prepared message, "不发" drops it.
 * - Other cards: the action becomes a new message in the conversation that
 *   posted the card, so the agent that asked continues.
 */
/** Feishu waits about 3 s for the callback; past this the click is acknowledged and the card patched later. */
export const CALLBACK_WAIT_MS = 1000;

export async function handleCardAction(app: App, data: any, nameOf: (openId: string) => Promise<string> = async (id) => id): Promise<CardActionResult> {
  const work = dbTurn(() => actOnCard(app, data, nameOf));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([work, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CALLBACK_WAIT_MS); })]);
    if (result) return await keepAt(app, data, result);
    // Slow remote actions continue once; the completed card is patched after the callback closes.
    void work.then(async (late) => dbAfter(async () => {
      const messageId = data.context?.open_message_id ?? data.open_message_id;
      const card = late.card as { type?: string; data?: Record<string, unknown> } | undefined;
      if (messageId && card?.type === "raw" && card.data) {
        const inter = await interactionForMessage(app, messageId);
        if (inter?.payload.ephemeral === true) {
          if (data.token && data.operator?.open_id) await updateEphemeralCard(data.token, data.operator.open_id, card.data, inter.bot);
        } else await updateLarkCard(messageId, card.data, inter?.bot);
      } else if (late.toast.type === "error") console.warn("[omem] 卡片操作失败", late.toast.content);
    })).catch((e) => console.warn("[omem] 卡片操作后续处理失败", e));
    return { toast: { type: "info", content: "已收到，正在处理" } };
  } finally {
    clearTimeout(timer);
  }
}

/** The new card for a click on a card only the clicker sees keeps its @ of them (lark-send.ts sendEphemeral). */
async function keepAt(app: App, data: any, result: CardActionResult): Promise<CardActionResult> {
  const card = result.card as { type?: string; data?: Record<string, unknown> } | undefined;
  const messageId = data.context?.open_message_id ?? data.open_message_id;
  const person = data.operator?.open_id;
  if (card?.type !== "raw" || !card.data || !messageId || !person || (await interactionForMessage(app, messageId))?.payload.ephemeral !== true) return result;
  return { ...result, card: { ...card, data: withPersonAt(card.data, person) } };
}

/**
 * Whether the person who clicked is one of the card's `allowed`. open_ids are per app: an id the
 * agent read through lark-cli (another app) names the same person as this bot's id for them, so
 * both are matched through lark_people, as is the user_id every app shares.
 */
export async function mayAct(app: App, allowed: string[], operator: string, userId?: string) {
  if (allowed.includes(operator) || (userId && allowed.includes(userId))) return true;
  const main = currentBot() === "main";
  if (!userId && !(main && operator)) return false;
  const p = await one<{ cli_open_id: string | null; bot_open_id: string | null; user_id: string | null }>(app.db,
    `select cli_open_id, bot_open_id, user_id from lark_people where ${main && operator ? "bot_open_id = ? or " : ""}user_id = ? limit 1`,
    ...(main && operator ? [operator, userId ?? ""] : [userId ?? ""]));
  return !!p && [p.cli_open_id, main ? p.bot_open_id : null, p.user_id].some((id) => !!id && allowed.includes(id));
}

/** "小王（wang@example.com）" for an id of anyone omem has seen, under whichever app's id the card holds. */
async function personLabel(app: App, id: string): Promise<string | null> {
  const p = await one<{ name: string; email: string | null }>(app.db, "select name, email from lark_people where (cli_open_id = ? or bot_open_id = ? or user_id = ?) and name != '' limit 1", id, id, id);
  return p ? (p.email ? `${p.name}（${p.email}）` : p.name) : null;
}

/** The option a click on an ask's card picked (`opt_<n>` or a value `ask:<n>`), as its label. */
/** A clicker's name only, from the people omem has seen. */
async function personName(app: App, openId: string, userId?: string): Promise<string | null> {
  return (await one<{ name: string }>(app.db, "select name from lark_people where (cli_open_id = ? or bot_open_id = ? or user_id = ?) and name != '' limit 1", openId, openId, userId ?? openId))?.name ?? null;
}

async function askChoice(app: App, inter: Interaction, name: string | undefined, value: any) {
  const askId = (inter.payload as { askId?: unknown }).askId;
  if (inter.purpose !== "ask" || typeof askId !== "string") return null;
  try {
    const { getAsk } = await import("../../../../kernel/asks/asks.ts");
    const ask = await getAsk(app, askId);
    const n = /^opt_(\d+)/.exec(name ?? "")?.[1] ?? /^ask:(\d+)$/.exec(String(value?.action ?? ""))?.[1];
    return (n !== undefined ? ask.options[Number(n)]?.label : null) ?? (ask.question || null);
  } catch { return null; }
}

/**
 * Someone the card does not wait on clicked it (a colleague on the owner's suggested step): the people
 * it waits on whom omem knows hear who wanted what, so the click is not lost on a toast. Clicks on the
 * same card fold into one notice. Whether anyone was told.
 */
async function tellDeciders(app: App, inter: Interaction, clicker: { id: string; user: string | null; name: string }, what: string | null) {
  const users = [...new Set(await seqMap(inter.allowed, async (id) => await larkUser(app, { open_id: id }) ?? await larkUser(app, { user_id: id })))]
    .filter((u): u is string => !!u && u !== clicker.user);
  let told = false;
  for (const userId of users) {
    try {
      await notifyRecurring(app, `card-click:${inter.id}`, {
        userId, runId: inter.runId,
        title: `${clicker.name} 想点你的卡片`,
        body: `${clicker.name}点了${what ? `「${what}」` : "卡片上的按钮"}，这张卡片只有你能点，没有执行。要照做就去卡片上点，不做也可以在会话里回他。`,
        link: inter.chatId ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(inter.chatId)}` : null,
      }, { hours: 6, again: ({ times }) => ({ title: `${clicker.name} 想点你的卡片（${times} 次）` }) });
      told = true;
    } catch (e) {
      console.warn(`[omem] 提醒卡片的处理人失败：${(e as Error).message}`);
    }
  }
  return told;
}

async function actOnCard(app: App, data: any, nameOf: (openId: string) => Promise<string>): Promise<CardActionResult> {
  const operator: string = data.operator?.open_id ?? data.open_id ?? "";
  // Who clicked, as this bot sees them (open_ids are per app; the other bots also know user_id).
  const operatorUser = () => larkUser(app, { open_id: operator, user_id: data.operator?.user_id });
  const messageId: string = data.context?.open_message_id ?? data.open_message_id ?? "";
  const action = data.action ?? {};
  const value = typeof action.value === "string" ? safeJson(action.value) : action.value;
  const named = /^(opt_\d+|answer|approve|reject)__(ci[a-z0-9]+)$/.exec(action.name ?? "");
  const earlyId = named?.[2] ?? (typeof value?.interactionId === "string" ? value.interactionId : null);
  let inter = messageId ? await interactionForMessage(app, messageId) : null;
  const pending = !inter && messageId && earlyId ? await getInteraction(app, earlyId) : null;
  const card = inter ?? pending;
  const ask = card?.purpose === "ask" ? await one<{ handler: string | null; legacyCard: string | null }>(app.db,
    "select json_extract(context,'$.handler') handler, json_extract(context,'$.legacyCard') legacyCard from asks where id=?", String(card.payload.askId)) : null;
  // Retired cards cannot bind a message, notify a decider or mark a notification read.
  if (card && (["mention-reply", "mention-reply-rest"].includes(card.purpose) || ask?.legacyCard != null))
    return { toast: { type: "warning", content: "这张卡已失效" } };
  if (pending) {
    const chatId = data.context?.open_chat_id;
    if (pending.purpose === "ask" && pending.status === "open" && !pending.messageId && pending.bot === currentBot() && (!pending.chatId || chatId === pending.chatId) &&
      pending.allowed.length && await mayAct(app, pending.allowed, operator, data.operator?.user_id)) {
      await bindInteraction(app, pending.id, messageId);
      inter = await getInteraction(app, pending.id);
    }
  }
  if (!inter) return { toast: { type: "warning", content: "这张卡片已经失效" } };
  if (earlyId && earlyId !== inter.id) return { toast: { type: "warning", content: "卡片与交互记录不匹配" } };
  if (inter.allowed.length && !await mayAct(app, inter.allowed, operator, data.operator?.user_id)) {
    const who = (await Promise.all(inter.allowed.slice(0, 3).map((id) => dbTurn(async () => await personLabel(app, id) ?? quickName(nameOf, id))))).join("、") + (inter.allowed.length > 3 ? ` 等 ${inter.allowed.length} 人` : "");
    const told = inter.status === "open" && await tellDeciders(app, inter,
      { id: operator, user: await operatorUser(), name: await personName(app, operator, data.operator?.user_id) ?? await quickName(nameOf, operator) },
      await askChoice(app, inter, named?.[1] ?? action.name, value));
    return { toast: { type: "error", content: `只有 ${who} 可以处理${told ? "，已提醒" : ""}` } };
  }
  if (inter.purpose === "draft" && inter.status === "expired") return { toast: { type: "warning", content: "这张草稿已经失效，请查看最新草稿" } };
  if (inter.status !== "open") return { toast: { type: "info", content: "已经处理过了" } };
  if (inter.purpose === "credential-login" && inter.payload.browserLogin && (inter.bot !== currentBot() || await operatorUser() !== inter.payload.userId))
    return { toast: { type: "error", content: "只有收到申请的成员可以决定" } };
  // A button on a notification's card (an item's 已处理 / 忽略, the digest): the notification has been read.
  const notificationId = (inter.payload as { notificationId?: unknown } | null)?.notificationId;
  if (typeof notificationId === "string") await markReadIds(app, [notificationId]);
  const opName = await operatorUser() === OWNER ? "本人" : await quickName(nameOf, operator);
  const context = { app, inter, askHandler: ask?.handler, operator, operatorUser, messageId, action, value, named, notificationId, opName, nameOf };
  let handler = purposeHandlers.get(inter.purpose) ?? fallbackAction;
  if (handler === fallbackAction || inter.purpose === "model") {
    handler = await isConversationModelCard(context) ? purposeHandlers.get("model")! : fallbackAction;
  }
  return handler(context);
}
