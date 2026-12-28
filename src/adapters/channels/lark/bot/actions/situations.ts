import { addMessage, findThread } from "../../../../../kernel/agent/session/threads.ts";
import { run, dbBegun, dbTurn } from "../../../../../core/db.ts";
import { canWrite } from "../../../../../core/users.ts";
import { isToolOwner } from "../../../../../kernel/identity/tools.ts";
import { runUser } from "../../../../../kernel/identity/run-subjects.ts";
import { extensions } from "../../../../../kernel/modules/extension-points.ts";
import { ownReplyStop } from "../../../../../kernel/runs/handling.ts";
import { getRun } from "../../../../../kernel/agent/run/runs.ts";
import { inDraftOrder, takeDraft, type DraftPayload } from "../../cards/situation-drafts.ts";
import { larkOpenIdOf } from "../../identity/open-id.ts";
import { rawCard, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { buildCard, decidedBlocks, deliverLark, larkOwnerOpenId, type Content } from "../../messages/lark-send.ts";

export const actionHandlers = {
  "draft": handleDraft,
} satisfies CardActionHandlers;

async function handleDraft(context: CardActionContext) {
  const { app, inter } = context;
  return inter.payload.situationChat && inter.conversationId
    ? inDraftOrder(app, inter.conversationId, () => decideDraft(context)) : decideDraft(context);
}

async function decideDraft(context: CardActionContext) {
  const { app, inter, operator, value, opName } = context;
  const choice = await takeDraft(app, inter, value?.action, operator);
  if (!choice) return { toast: { type: "warning", content: "草稿已更新或已处理，请查看最新内容" } };
  const p = inter.payload as DraftPayload;
  if (choice === "send") {
    let retry = !p.situationChat;
    try {
      if (p.situationChat) {
        const { situationOfRun, situationOfGuestRun, situationChatScope, situationSendError, situationQuestionOfRun } = await import("../../../../../loops/situations/chat.ts");
        const { getContext } = await import("../../../../../loops/intake/listen.ts");
        const { recordSituationMark } = await import("../../../../../loops/situations/marks.ts");
        if (!inter.runId) throw new Error("找不到原来的草稿任务");
        const author = await runUser(app, inter.runId);
        const situation = await situationOfRun(app, inter.runId, author) ?? await situationOfGuestRun(app, inter.runId);
        if (!situation || !(await situationChatScope(app, situation, true)).chats.includes(p.situationChat) ||
            (await getContext(app, situation.contextId))?.knobs.reply !== "draft" || p.target.userId ||
            (p.target.chatId && p.target.chatId !== p.situationChat))
          throw new Error("这一次的群或回复档已改，请不要发这条草稿");
        const route = extensions("situationReply")[0];
        if (p.target.replyTo && !await situationQuestionOfRun(app, inter.runId, p.target.replyTo) && await route?.otherTarget(app, situation.contextId, p.situationChat, p.target.replyTo))
          throw new Error("原消息在找别人，这张草稿已失效");
        const member = await route?.member(app, situation.contextId) ?? (isToolOwner(situation.userId) ? null : situation.userId);
        const expected = member ? await larkOpenIdOf(app, member) : larkOwnerOpenId(app, inter.bot);
        if (!expected || inter.allowed.length !== 1 || inter.allowed[0] !== expected ||
            (p.reviewerId && p.reviewerId !== (member ?? situation.userId)) ||
            (member && (await context.operatorUser() !== member || !await canWrite(app, member, situation.spaceId))))
          throw new Error("确认人或授权已变，这张草稿已失效");
        retry = true;
        const sent = await deliverLark({ ...p.target, onReplyGone: "fail" }, p.content, p.delivery).catch(error => { throw situationSendError(error); });
        retry = false;
        void dbTurn(() => extensions("groupStepsRelease")[0]?.(app, situation.id)).catch((e: Error) => console.warn(`[omem] 下一步按钮没有发到群里：${e.message}`)); await dbBegun();
        try {
          await recordSituationMark(app, situation, "first-response", { by: "bot", messageId: sent.messageId, elapsedMs: Date.now() - Date.parse(situation.startedAt) }, inter.runId);
        } catch (e) { console.warn("[omem] 草稿已发出，记录首次回应失败", e); }
      } else {
        const stop = inter.runId && await ownReplyStop(app, await getRun(app, inter.runId));
        if (stop) throw new Error(stop);
        await deliverLark(p.target, p.content, p.delivery);
      }
    } catch (e) {
      // A failed delivery may be retried. A stale target or revoked permission may not.
      if (retry) await run(app.db, "update card_interactions set status='open',handled_at=null,handled_by=null where id=? and status='done'", inter.id);
      else await run(app.db, "update card_interactions set status='expired' where id=? and status='done'", inter.id);
      return { toast: { type: "error", content: `没有发出去：${(e as Error).message}`.slice(0, 80) } };
    }
  }
  if (inter.conversationId && await findThread(app, inter.conversationId))
  {
    // A rule working for a member sends its drafts to that member (tools.ts larkPost): say who decided.
    const who = opName || "本人";
    await addMessage(app, inter.conversationId, "assistant", choice === "send" ? `（${who}确认，草稿已发出）` : `（${who}决定不发这条草稿）`, null, { command: true });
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
