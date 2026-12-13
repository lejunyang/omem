import { getContext } from "../../../../loops/intake/listen.ts";
import type { App } from "../../../../core/app.ts";
import { one, run } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { findUser, larkOpenIdOf, userName } from "../../../../core/users.ts";
import { hostAccount, requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import type { MeetingChannel } from "../../../../loops/intake/channel-points.ts";
import { listenMeetingQuestion, type IntakeQuestion } from "../../../../loops/intake/listen-meetings.ts";
import { meetingAnswerQuestion, type DraftPayload } from "../../../../loops/intake/meeting-answers.ts";
import { registerLegacyCard } from "../cards/legacy-cards.ts";
import { renderIntakeCard } from "../cards/renderers/intake-meetings.ts";
import * as meetings from "../lark-meetings.ts";
import { askAsGuest, waitGuest } from "../bot/lark-guest.ts";
import "./intake-chats.ts";
import { registeredExtensions } from "../../../../kernel/modules/extension-points.ts";
import { sendLark, recordInteraction, deliverLark, type Interaction } from "../messages/lark-send.ts";
import { createAsk } from "../../../../kernel/asks/asks.ts";

export async function ownerCard(app: App, userId: string, chatId: string | null, card: Record<string, unknown>, purpose: string, payload: Record<string, unknown>, conversationId: string | null, runId: string | null) {
  const send = await import("../messages/lark-send.ts");
  requireHostAccount(app, userId);
  const owner = send.larkOwnerOpenId(app, "main");
  let messageId: string | undefined;
  const { ownerInChat } = await import("../bot/lark-guest.ts");
  if (owner && chatId && (await ownerInChat(app, chatId).catch(() => false))) messageId = (await send.sendEphemeral(chatId, owner, card, null).catch(() => null))?.messageId;
  const inGroup = !!messageId;
  if (!messageId) {
    const dm = one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'")?.value;
    if (!dm && !owner) throw new HttpError(400, "主机器人还不知道你是谁，没法发只给你看的卡片");
    messageId = (await send.sendLark(dm ? { chatId: dm, bot: "main", runId, purpose: "card" } : { userId: owner!, bot: "main", runId, purpose: "card" }, { card })).messageId;
  }
  send.recordInteraction(app, { messageId, chatId: inGroup ? chatId : null, conversationId, runId, purpose: purpose as Interaction["purpose"], allowed: owner ? [owner] : [], payload, bot: "main" });
  return { messageId, inGroup };
}

/**
 * The same card for the person whose 关注 it is: the owner as above; a member (listen-member.ts) in his
 * private chat with omem's main bot, and only he can press it. Never anyone else's card, never as him.
 */
export async function personCard(app: App, userId: string, chatId: string | null, card: Record<string, unknown>, purpose: string, payload: Record<string, unknown>, conversationId: string | null, runId: string | null) {
  if (userId === hostAccount(app).userId) return ownerCard(app, userId, chatId, card, purpose, payload, conversationId, runId);
  const send = await import("../messages/lark-send.ts");
  const openId = larkOpenIdOf(app, userId);
  if (!openId) throw new HttpError(400, `主机器人还不知道${userName(app, userId)}是谁（他还没在飞书里和机器人说过话），没法发只给他看的卡片`);
  const { messageId } = await send.sendLark({ userId: openId, bot: "main", runId, purpose: "card" }, { card });
  send.recordInteraction(app, { messageId, chatId: null, conversationId, runId, purpose: purpose as Interaction["purpose"], allowed: [openId], payload, bot: "main" });
  return { messageId, inGroup: false };
}


const meetingChannel: MeetingChannel = {
  wanted(app) {
    const l = app.config.lark;
    return !!(l.enabled && l.appId && l.capture.mode !== "off" && app.config.mentions.enabled);
  },
  meetingRow: (app, id) => meetings.meetingRow(app, id),
  findMeetingRow: (app, id) => meetings.findMeetingRow(app, id),
  startListenPlan: (app, id, plan) => meetings.startListenPlan(app, id, plan),
  setMeetingAnswers: (app, id, answers) => meetings.setMeetingAnswers(app, id, answers),
  meetingLine: (app, id, key) => meetings.meetingLine(app, id, key),
  meetingLinesText: (app, id, limit) => meetings.meetingLinesText(app, id, limit),
  sendMeetingMessage: (app, id, bot, text) => meetings.sendMeetingMessage(app, id, bot, text),
  sendMeetingReaction: (app, id, bot, reaction) => meetings.sendMeetingReaction(app, id, bot, reaction),
  guest(app, input) {
    const r = askAsGuest(app, input as Parameters<typeof askAsGuest>[1]);
    if (!r) return { why: "这个人一小时内问得太多" };
    return { runId: r.id, result: waitGuest(app, r.id).catch(() => null).then(v => v?.verdict === "answer" && v.answer
      ? { answer: v.answer, why: "" }
      : { why: v ? `门卫：${v.verdict === "refuse" ? "拒绝" : "不理"}${v.reason ? `（${v.reason}）` : ""}` : "没有查出答案" }) };
  },
};

async function sendQuestion(app: App, input: IntakeQuestion, chatId: string | null) {
  const userId = input.userId!;
  const context = input.context as { handler: string; payload: Record<string, unknown>; face: Record<string, unknown> };
  const card = renderIntakeCard(context.handler, context.face);
  const owner = userId === hostAccount(app).userId;
  const openId = owner ? (await import("../messages/lark-send.ts")).larkOwnerOpenId(app, "main") : larkOpenIdOf(app, userId);
  const actionable = context.handler !== "meeting-answer" || !!context.payload.bot;
  // Observers can still answer their own legacy cards. resource.decide deliberately excludes them.
  const ask = openId && actionable && findUser(app, userId)!.role !== "observer" ? createAsk(app, input) : null;
  const payload = ask ? { ...context.payload, askId: ask.id, legacyPurpose: context.handler } : context.payload;
  const purpose = ask ? "ask" : context.handler;
  try {
    if (context.handler !== "meeting-answer") {
      const sent = await personCard(app, userId, chatId, card, purpose, payload, input.conversationId ?? null, input.runId ?? null);
      if (sent.inGroup) run(app.db, "update card_interactions set payload=json_set(payload,'$.ephemeral',1) where message_id=?", sent.messageId);
      return sent;
    }
    const dm = one<{ value: string }>(app.db, "select value from kv where key='lark_owner_chat'")?.value;
    if (!openId && !dm) throw new HttpError(400, "主机器人还不知道你是谁，没法发卡片");
    const sent = await sendLark(dm ? { chatId: dm, bot: "main" } : { userId: openId!, bot: "main" }, { card });
    if (actionable) recordInteraction(app, { messageId: sent.messageId, chatId: dm ?? null, conversationId: null, runId: input.runId ?? null, purpose: purpose as Interaction["purpose"], allowed: openId ? [openId] : [], payload, bot: "main" });
    return { messageId: sent.messageId, inGroup: false };
  } catch (e) {
    if (ask) run(app.db, "delete from asks where id=? and status='pending'", ask.id);
    throw e;
  }
}

// The group channel owns one registration; this hook supplies its optional meeting services.
const channel = registeredExtensions("watchChannels").find(entry => entry.module === "lark" && entry.handler.id === "lark")!.handler;
channel.meetings = meetingChannel;
channel.intakeCards = { render: renderIntakeCard, send: sendQuestion, ownerCard, deliver: (target, content, delivery) => deliverLark(target, content, delivery) };

const actions: Record<string, string[]> = {
  "listen-meeting": ["join", "skip", "never"], "meeting-answer": ["send", "skip", "pause"],
  "watch-brief": ["confirm", "stop"], "watch-draft": ["send", "drop:not-ours", "drop:owner-decides", "drop:wrong", "drop:useless", "drop:self"], "watch-promote": ["auto", "draft"],
};
function click(purpose: string, action: { name?: string; value?: unknown; formValue?: unknown }) {
  const form = action.formValue as Record<string, unknown> | undefined;
  const act = String((action.value as { action?: string } | undefined)?.action ?? "");
  if (form && (action.name === "submit" || !act || act === "confirm" || act === "send") && (purpose === "watch-brief" || purpose === "watch-draft")) {
    const value = Object.fromEntries(Object.entries(form).map(([key, value]) => [`f_${key}`, value]));
    return { ...action, formValue: value };
  }
  return { ...action, name: `opt_${actions[purpose].indexOf(act)}` };
}
for (const purpose of ["listen-meeting", "meeting-answer", "watch-brief", "watch-draft", "watch-promote"] as const) registerLegacyCard({
  purpose,
  convert(app, row) {
    if (row.allowedUsers?.length !== 1 || findUser(app, row.allowedUsers[0])!.role === "observer") return null;
    const p = row.payload;
    if (purpose.startsWith("watch-")) {
      if (typeof p.contextId !== "string") return null;
      const c = getContext(app, p.contextId);
      if (!c || c.userId !== row.allowedUsers[0]) return null;
      if (purpose === "watch-promote") return { create: watchPromotionQuestion(c) };
      if (purpose === "watch-brief") {
        if (typeof p.at !== "string" || c.brief?.at !== p.at) return null;
        return { create: watchBriefQuestion(c, false) };
      }
      if (!["caseId", "chatId", "draft"].every(key => typeof p[key] === "string") || !p.target || !p.content || typeof p.target !== "object" || typeof p.content !== "object") return null;
      const name = one<{ title: string }>(app.db, "select title from sources where uri=? and deleted_at is null limit 1", `lark:${p.chatId}`)?.title
        ?? one<{ name: string }>(app.db, "select name from lark_cursors where chat_id=?", String(p.chatId))?.name ?? String(p.chatId);
      return { create: watchDraftQuestion(c, p as WatchDraft, name, 0) };
    }
    if (typeof p.meetingId !== "string") return null;
    if (purpose === "listen-meeting") {
      if (typeof p.contextId !== "string") return null;
      const m = meetings.findMeetingRow(app, p.meetingId);
      const c = getContext(app, p.contextId);
      if (!m || !c) return null;
      return { create: listenMeetingQuestion(row.allowedUsers[0], c, m) };
    }
    if (!["topic", "botName", "runId", "asker", "question", "answer"].every(key => typeof p[key] === "string") || typeof p.bot !== "string") return null;
    return { create: meetingAnswerQuestion(row.allowedUsers[0], p as DraftPayload) };
  },
  click: (_row, action) => click(purpose, action),
});
import { watchBriefQuestion, watchDraftQuestion, watchPromotionQuestion, type WatchDraft } from "../../../../loops/intake/watch-trial.ts";
