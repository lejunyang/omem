import { run } from "../../../../../core/db.ts";
import { rawCard, safeJson, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { buildCard, closeInteraction } from "../../messages/lark-send.ts";

export const actionHandlers = {
  "watch-brief": handleWatchTrial,
  "watch-draft": handleWatchTrial,
  "watch-promote": handleWatchTrial,
  "meeting-join": handleMeetingJoin,
  "listen-meeting": handleListenMeeting,
  "meeting-answer": handleMeetingAnswer,
} satisfies CardActionHandlers;

async function handleMeetingJoin(context: CardActionContext) {
  const { app, inter, operator, value } = context;
  // A meeting rule asking whether to bring the bots in (lark-meetings.ts).
  const { decideMeetingJoin } = await import("../../lark-meetings.ts");
  const approve = (value as { action?: string } | undefined)?.action === "approve";
  closeInteraction(app, inter.id, operator);
  try {
    const card = await decideMeetingJoin(app, inter.payload as { meetingId: string }, approve);
    return { toast: { type: "success", content: approve ? "已处理" : "这次不拉" }, card: rawCard(buildCard(card as import("../../messages/lark-send.ts").CardSpec)) };
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
}

async function handleListenMeeting(context: CardActionContext) {
  const { app, inter, operator, value, opName } = context;
  // A 「关注」 asking whether to listen to a meeting in its groups, or one the owner joined (listen-meetings.ts).
  const { decideListenMeeting } = await import("../../../../../loops/intake/listen-meetings.ts");
  const act = String((value as { action?: string } | undefined)?.action ?? "");
  closeInteraction(app, inter.id, operator);
  try {
    const card = await decideListenMeeting(app, inter.payload as import("../../../../../loops/intake/listen-meetings.ts").ListenMeetingCard, act, opName);
    return { toast: { type: "success", content: act === "join" ? "已处理" : act === "never" ? "这个会以后不问" : "这次不进会" }, card: rawCard(card) };
  } catch (e) {
    // Not done: the card stays usable for another try.
    run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
    return { toast: { type: "error", content: `没有办成：${(e as Error).message}`.slice(0, 80) } };
  }
}

async function handleMeetingAnswer(context: CardActionContext) {
  const { app, inter, operator, action, value } = context;
  // A drafted answer to a question put to a bot in a meeting (meeting-answers.ts).
  const { decideMeetingAnswer } = await import("../../../../../loops/intake/meeting-answers.ts");
  const choice = String((value as { action?: string } | undefined)?.action ?? "");
  closeInteraction(app, inter.id, operator);
  try {
    const card = await decideMeetingAnswer(app, inter.payload as import("../../../../../loops/intake/meeting-answers.ts").DraftPayload, choice);
    return { toast: { type: "success", content: choice === "send" ? "已发到会里" : choice === "pause" ? "这场会不再回答" : "不发" }, card: rawCard(buildCard(card as import("../../messages/lark-send.ts").CardSpec)) };
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
}

async function handleWatchTrial(context: CardActionContext) {
  const { app, inter, operator, action, value, opName } = context;
  // A watched group's cards that only the owner sees (watch-trial.ts): the brief, a reply draft, going direct.
  const trial = await import("../../../../../loops/intake/watch-trial.ts");
  const formValue = typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value;
  const form = formValue && typeof formValue === "object" ? (formValue as Record<string, unknown>) : null;
  const act = String((value as { action?: string } | undefined)?.action ?? "");
  closeInteraction(app, inter.id, operator);
  try {
    const card =
      inter.purpose === "watch-brief" ? await trial.decideBrief(app, inter.payload as { contextId: string; at: string }, act, form, opName)
      : inter.purpose === "watch-promote" ? await trial.decidePromotion(app, inter.payload as { contextId: string }, act, opName)
      : await trial.decideWatchDraft(app, inter.payload as never, act, form && typeof form.reply === "string" ? form.reply : null, opName);
    return { toast: { type: "success", content: "已处理" }, card: rawCard(card) };
  } catch (e) {
    // Not done: the card stays usable for another try.
    run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
    return { toast: { type: "error", content: `没有办成：${(e as Error).message}`.slice(0, 80) } };
  }
}
