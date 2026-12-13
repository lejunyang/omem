import { addMessage, findThread } from "../../../../../kernel/agent/session/threads.ts";
import { run } from "../../../../../core/db.ts";
import { OWNER } from "../../../../../core/users.ts";
import { rawCard, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { buildCard, closeInteraction, decidedBlocks, deliverLark, type Content, type Delivery, type Target } from "../../messages/lark-send.ts";

export const actionHandlers = {
  "draft": handleDraft,
} satisfies CardActionHandlers;

async function handleDraft(context: CardActionContext) {
  const { app, inter, operator, messageId, action, value, opName } = context;
  const choice = (value as { action?: string } | undefined)?.action;
  closeInteraction(app, inter.id, operator);
  const p = inter.payload as { target: Target; content: Content; delivery?: Delivery; situationChat?: string };
  if (choice === "send") {
    try {
      if (p.situationChat) {
        const { situationOfRun, situationChatScope, situationSendError } = await import("../../../../../loops/situations/chat.ts");
        const situation = situationOfRun(app, inter.runId, OWNER);
        if (!situation || !situationChatScope(app, situation, true).chats.includes(p.situationChat) ||
            (await import("../../../../../loops/intake/listen.ts")).getContext(app, situation.contextId)?.knobs.reply === "shadow")
          throw new Error("这一次的群或回复档已改，请不要发这条草稿");
        const sent = await deliverLark(p.target, p.content, p.delivery).catch(error => { throw situationSendError(error); });
        (await import("../../../../../loops/situations/marks.ts")).recordSituationMark(app, situation, "first-response", { by: "bot", messageId: sent.messageId, elapsedMs: Date.now() - Date.parse(situation.startedAt) }, inter.runId);
      } else await deliverLark(p.target, p.content, p.delivery);
    } catch (e) {
      // Not sent: the buttons stay usable for another try.
      run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
      return { toast: { type: "error", content: `没有发出去：${(e as Error).message}`.slice(0, 80) } };
    }
  }
  if (inter.conversationId && findThread(app, inter.conversationId))
  {
    // A rule working for a member sends its drafts to that member (tools.ts larkPost): say who decided.
    const who = opName || "本人";
    addMessage(app, inter.conversationId, "assistant", choice === "send" ? `（${who}确认，草稿已发出）` : `（${who}决定不发这条草稿）`, null, { command: true });
  }
  // The new card goes back in the callback response, like the other cards here: an API update made
  // while the callback is still open does not reliably replace what the clicker sees.
  const sent = choice === "send";
  const decided = { by: opName, at: new Date().toISOString(), timeZone: app.config.timezone, verdict: sent ? "确认发送" : "决定不发" };
  const card = buildCard({ title: sent ? "已发送" : "没有发送", color: sent ? "green" : "grey", blocks: [{ markdown: previewOf(p.content) }, ...decidedBlocks(decided)] });
  return { toast: { type: "success", content: choice === "send" ? "已发送" : "已放弃" }, card: rawCard(card) };
}

function previewOf(c: Content) {
  return "markdown" in c ? c.markdown.slice(0, 3000) : "text" in c ? c.text.slice(0, 3000) : "post" in c ? c.post.markdown.slice(0, 3000) : "card" in c ? "（交互卡片）" : "（图片或文件）";
}
