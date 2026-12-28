import type { App } from "../../../../core/app.ts";
import { one, run, dbTurn } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { findUser, userName } from "../../../../core/users.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { hostAccount, requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { type MeetingChannel, type IntakeQuestion } from "../../../../loops/intake/channel-points.ts";
import { renderIntakeCard } from "../cards/renderers/intake-meetings.ts";
import * as meetings from "../lark-meetings.ts";
import { peopleOf } from "../meetings/join.ts";
import { askAsGuest, waitGuest } from "../bot/lark-guest.ts";
import "./intake-chats.ts";
import { registeredExtensions } from "../../../../kernel/modules/extension-points.ts";
import { sendLark, recordInteraction, deliverLark, type Interaction } from "../messages/lark-send.ts";
import { createAsk } from "../../../../kernel/asks/asks.ts";
import { larkConfig } from "../module/config.ts";

export async function ownerCard(app: App, userId: string, chatId: string | null, card: Record<string, unknown>, purpose: string, payload: Record<string, unknown>, conversationId: string | null, runId: string | null) {
  const send = await import("../messages/lark-send.ts");
  await requireHostAccount(app, userId);
  const owner = send.larkOwnerOpenId(app, "main");
  let messageId: string | undefined;
  const { ownerInChat } = await import("../bot/lark-guest.ts");
  if (owner && chatId && (await ownerInChat(app, chatId).catch(() => false))) messageId = (await send.sendEphemeral(chatId, owner, card, null).catch(() => null))?.messageId;
  const inGroup = !!messageId;
  if (!messageId) {
    const dm = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'"))?.value;
    if (!dm && !owner) throw new HttpError(400, "主机器人还不知道你是谁，没法发只给你看的卡片");
    messageId = (await send.sendLark(dm ? { chatId: dm, bot: "main", runId, purpose: "card" } : { userId: owner!, bot: "main", runId, purpose: "card" }, { card })).messageId;
  }
  await send.recordInteraction(app, { messageId, chatId: inGroup ? chatId : null, conversationId, runId, purpose: purpose as Interaction["purpose"], allowed: owner ? [owner] : [], payload, bot: "main" });
  return { messageId, inGroup };
}

/**
 * The same card for the person whose 关注 it is: the owner as above; a member (listen-member.ts) in his
 * private chat with omem's main bot, and only he can press it. Never anyone else's card, never as him.
 */
export async function personCard(app: App, userId: string, chatId: string | null, card: Record<string, unknown>, purpose: string, payload: Record<string, unknown>, conversationId: string | null, runId: string | null) {
  if (userId === (await hostAccount(app)).userId) return ownerCard(app, userId, chatId, card, purpose, payload, conversationId, runId);
  const send = await import("../messages/lark-send.ts");
  const openId = await larkOpenIdOf(app, userId);
  if (!openId) throw new HttpError(400, `主机器人还不知道${await userName(app, userId)}是谁（他还没在飞书里和机器人说过话），没法发只给他看的卡片`);
  const { messageId } = await send.sendLark({ userId: openId, bot: "main", runId, purpose: "card" }, { card });
  await send.recordInteraction(app, { messageId, chatId: null, conversationId, runId, purpose: purpose as Interaction["purpose"], allowed: [openId], payload, bot: "main" });
  return { messageId, inGroup: false };
}


const meetingChannel: MeetingChannel = {
  wanted(app) {
    const l = larkConfig(app);
    return !!(l.enabled && l.appId && l.capture.mode !== "off" && app.config.mentions.enabled);
  },
  async attendedMeeting(app, userId, sourceId) {
    // Only use the existing attendance record. A display name or a room invitation is insufficient.
    const openId = await larkOpenIdOf(app, userId);
    if (!openId) return null;
    const link = await one<{ meeting_id: string }>(app.db, "select meeting_id from lark_meetings where source_id=? and status='listening' and ended_at is null", sourceId);
    const row = link && await meetings.meetingRow(app, link.meeting_id);
    return row && row.source_id === sourceId && peopleOf(row).some(p => !p.bot && p.id === openId) ? row : null;
  },
  meetingRow: (app, id) => meetings.meetingRow(app, id),
  findMeetingRow: (app, id) => meetings.findMeetingRow(app, id),
  startListenPlan: (app, id, plan) => meetings.startListenPlan(app, id, plan),
  setMeetingAnswers: (app, id, answers) => meetings.setMeetingAnswers(app, id, answers),
  meetingLine: (app, id, key) => meetings.meetingLine(app, id, key),
  meetingLinesText: (app, id, limit) => meetings.meetingLinesText(app, id, limit),
  sendMeetingMessage: (app, id, bot, text) => meetings.sendMeetingMessage(app, id, bot, text),
  sendMeetingReaction: (app, id, bot, reaction) => meetings.sendMeetingReaction(app, id, bot, reaction),
  async guest(app, input) {
    const r = await askAsGuest(app, input as Parameters<typeof askAsGuest>[1]);
    if (!r) return { why: "这个人一小时内问得太多" };
    return { runId: r.id, result: dbTurn(() => waitGuest(app, r.id)).catch(() => null).then(v => v?.verdict === "answer" && v.answer
      ? { answer: v.answer, why: "" }
      : { why: v ? `门卫：${v.verdict === "refuse" ? "拒绝" : "不理"}${v.reason ? `（${v.reason}）` : ""}` : "没有查出答案" }) };
  },
};

async function sendQuestion(app: App, input: IntakeQuestion, chatId: string | null) {
  const userId = input.userId!;
  const context = input.context as { handler: string; payload: Record<string, unknown>; face: Record<string, unknown> };
  const card = renderIntakeCard(context.handler, context.face);
  const owner = userId === (await hostAccount(app)).userId;
  const openId = owner ? (await import("../messages/lark-send.ts")).larkOwnerOpenId(app, "main") : await larkOpenIdOf(app, userId);
  const actionable = context.handler !== "meeting-answer" || !!context.payload.bot;
  // Observers use their own card directly because resource.decide excludes them.
  const ask = openId && actionable && (await findUser(app, userId))!.role !== "observer" ? await createAsk(app, input) : null;
  const payload = ask ? { ...context.payload, askId: ask.id } : context.payload;
  const purpose = ask ? "ask" : context.handler;
  try {
    if (context.handler !== "meeting-answer") {
      const sent = await personCard(app, userId, chatId, card, purpose, payload, input.conversationId ?? null, input.runId ?? null);
      if (sent.inGroup) await run(app.db, "update card_interactions set payload=json_set(payload,'$.ephemeral',1) where message_id=?", sent.messageId);
      return sent;
    }
    const dm = (await one<{ value: string }>(app.db, "select value from kv where key='lark_owner_chat'"))?.value;
    if (!openId && !dm) throw new HttpError(400, "主机器人还不知道你是谁，没法发卡片");
    const sent = await sendLark(dm ? { chatId: dm, bot: "main" } : { userId: openId!, bot: "main" }, { card });
    if (actionable) await recordInteraction(app, { messageId: sent.messageId, chatId: dm ?? null, conversationId: null, runId: input.runId ?? null, purpose: purpose as Interaction["purpose"], allowed: openId ? [openId] : [], payload, bot: "main" });
    return { messageId: sent.messageId, inGroup: false };
  } catch (e) {
    if (ask) await run(app.db, "delete from asks where id=? and status='pending'", ask.id);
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
export function intakeCardClick(purpose: string, action: { name?: string; value?: unknown; formValue?: unknown }) {
  if (!Object.hasOwn(actions, purpose)) return action;
  const form = action.formValue as Record<string, unknown> | undefined;
  const act = String((action.value as { action?: string } | undefined)?.action ?? "");
  if (form && (action.name === "submit" || !act || act === "confirm" || act === "send") && (purpose === "watch-brief" || purpose === "watch-draft")) {
    const value = Object.fromEntries(Object.entries(form).map(([key, value]) => [`f_${key}`, value]));
    return { ...action, formValue: value };
  }
  return { ...action, name: `opt_${actions[purpose].indexOf(act)}` };
}
