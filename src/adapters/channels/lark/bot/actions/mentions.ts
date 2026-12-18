import { moduleEnabled } from "../../../../../kernel/modules/switch.ts";
import { run } from "../../../../../core/db.ts";
import { rawCard, safeJson, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { closeInteraction } from "../../messages/lark-send.ts";

export const actionHandlers = {
  "mention-reply": handleMentionReply,
  "mention-reply-rest": handleMentionReplyRest,
} satisfies CardActionHandlers;

async function handleMentionReply(context: CardActionContext) {
  if (!moduleEnabled("mentions")) return { toast: { type: "info", content: "有人找你已关闭，卡片已失效" } };
  const { app, inter, operator, messageId, action, value, opName } = context;
  // A draft card from before drafts were questions that could not be rebound (cards/legacy-cards.ts):
  // decided as the question is (mention-reply.ts decideMentionReply); the owner sends it (maybe edited) or not.
  const { decideMentionReply } = await import("../../../../../loops/mentions/mention-reply.ts");
  const formValue = typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value;
  const form = (formValue && typeof formValue === "object" ? formValue : {}) as { reply?: unknown; reason?: unknown; why?: unknown };
  const edited = typeof form.reply === "string" ? form.reply : null;
  // 不发 says why: the form's dropdown (none picked is 不用回) and a sentence; older cards carry drop:<reason> on their buttons. What later drafts learn from.
  const act = String((value as { action?: string } | undefined)?.action ?? "");
  const oldDrop = act === "drop" || act.startsWith("drop:");
  const dropped = oldDrop || action.name === "drop";
  const reason = !dropped ? null : oldDrop ? act.slice(5) || null : typeof form.reason === "string" && form.reason ? form.reason : "no-need";
  const words = dropped && typeof form.why === "string" ? form.why : null;
  const send = !dropped && (edited !== null || act === "send");
  closeInteraction(app, inter.id, operator);
  try {
    // A send that takes longer than this callback may (through Doubao) writes its result back onto this card.
    const card = await decideMentionReply(app, inter.payload as { runId: string; text: string }, send, edited, opName, reason, messageId ? { messageId, bot: inter.bot } : undefined, words);
    return { toast: { type: "success", content: send ? "已回复" : "不回复" }, card: rawCard(card) };
  } catch (e) {
    // Not sent: the card stays usable for another try.
    run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
    return { toast: { type: "error", content: `没有发出去：${(e as Error).message}`.slice(0, 80) } };
  }
}

async function handleMentionReplyRest(context: CardActionContext) {
  if (!moduleEnabled("mentions")) return { toast: { type: "info", content: "有人找你已关闭，卡片已失效" } };
  const { app, inter, operator } = context;
  // 还是继续拟 from before it was a question that could not be rebound (cards/legacy-cards.ts): drafts
  // again for that kind of chat, as the question does (mention-reply.ts keepDrafting).
  const { keepDrafting } = await import("../../../../../loops/mentions/mention-reply.ts");
  closeInteraction(app, inter.id, operator);
  const card = await keepDrafting(app, inter.payload as never);
  return { toast: { type: "success", content: "照常拟回复" }, card: rawCard(card) };
}
