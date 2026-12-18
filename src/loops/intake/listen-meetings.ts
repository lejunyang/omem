import { intakeEnabled, requireIntake } from "./enabled.ts";
import type { App } from "../../core/app.ts";
import { run } from "../../core/db.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { addMessage, findThread } from "../../kernel/agent/session/threads.ts";
import type { RuleAction } from "../rules/types.ts";
import { registerAskHandler, type createAsk, type Ask } from "../../kernel/asks/asks.ts";
import { requireAnswerer } from "../../kernel/asks/recipients.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { accessibleSpaces, userName } from "../../core/users.ts";
import { intakeCardBehaviors, watchChannels, type IntakeCardBehavior, type MeetingRow } from "./channel-points.ts";
import { caseInputsOn, caseSite } from "./injection.ts";
import { contextsOfChat, defaultContext, getContext, noteInContext, saveContext, type ListenContext } from "./listen.ts";
import { briefText } from "./watch-trial.ts";

/**
 * Meetings as part of 「关注」 (knob `meetings`). A place or item 关注 cares about meetings started in
 * one of its groups, the default one (“someone looks for you”) about meetings the owner joins. After the
 * rules have looked at a meeting (lark-meetings.ts) and none took it, the most specific 关注 that cares
 * (item, place, default) either asks the owner on a card only they see (`ask`: 进会旁听 / 这次不用 /
 * 这个会以后不用问) or goes in (`listen`). Going in is the same bot join and listening a meeting rule
 * plans, with the 关注's brief, lessons and conversation in the listening agent's task; what it notes and
 * the summary afterwards also go into the 关注's conversation. Each answer is a case (source `meeting`).
 * One 关注 per meeting (lark_meetings.context_id); a topic the owner said not to ask about is left alone.
 */

export type MeetingPlan = Omit<Extract<RuleAction, { type: "meeting-bot" }>, "confirm"> & { confirm: boolean; ruleId: string; ruleName: string; ruleDescription: string; contextId?: string };
export type ListenMeetingCard = { meetingId: string; contextId: string };
/** On a listening run's input: the 关注 whose conversation gets what it noted (agents/jobs.ts). */
export type ListenMeetingRun = { contextId: string; meetingId: string; topic: string; final?: boolean };

const log = (text: string) => console.log(`[omem] 关注 · 会议：${text}`);
const topicOf = (row: Pick<MeetingRow, "topic">) => row.topic.trim();
const KIND_LABEL: Record<ListenContext["kind"], string> = { place: "看着几个群", item: "跟着一件事项和它的群", situation: "持续跟进", default: "有人找你，以及本人加入的会议" };

/**
 * Whether the default 关注 looks at the owner's meetings: Feishu and its bot are set up, the owner's
 * Feishu is read (lark-cli), 有人找你 is on, and its meetings knob is not off. The meeting event stream
 * runs while this holds, rules or not (lark-meetings.ts tickMeetings).
 */
export function ownerMeetingsWanted(app: App) {
  if (!intakeEnabled()) return false;
  if (!meetingChannel()?.wanted(app)) return false;
  const c = defaultContext(app);
  return c.status === "active" && c.knobs.meetings !== "off";
}

/** Whether a 关注 on this group looks at meetings started there. */
export function groupMeetingWanted(app: App, chatId: string) {
  if (!intakeEnabled()) return false;
  return contextsOfChat(app, chatId).some((c) => c.knobs.meetings !== "off");
}

/** The 关注 a meeting belongs to: the most specific one that has not turned meetings off. */
function contextFor(app: App, row: MeetingRow): ListenContext | null {
  const mine = row.chat_id ? contextsOfChat(app, row.chat_id) : [];
  if (row.owner_in && ownerMeetingsWanted(app)) mine.push(defaultContext(app));
  return mine.find((c) => c.knobs.meetings !== "off") ?? null;
}

/**
 * After the rules looked at a meeting: the 关注 that cares asks the owner or goes in. Once per meeting,
 * never for one a rule took (it has a plan) or one that is over. Returns what happened, or null.
 */
export async function considerMeeting(app: App, meetingId: string): Promise<string | null> {
  if (!intakeEnabled()) return null;
  const lm = meetingChannel();
  if (!lm) return null;
  const row = lm.meetingRow(app, meetingId) as MeetingRow | undefined;
  if (!row || row.plan || row.context_id || row.ended_at || row.status !== "seen") return null;
  const c = contextFor(app, row);
  if (!c) return null;
  const topic = topicOf(row);
  if ((c.knobs.meetingSkip ?? []).includes(topic)) {
    log(`「${topic || "无标题"}」（${meetingId}）：关注「${c.name}」说过这个会不用问`);
    return null;
  }
  if (!row.meeting_no) return null;
  // One 关注 per meeting: the owner joining a group's meeting later finds it taken.
  if (run(app.db, "update lark_meetings set context_id = ? where meeting_id = ? and context_id is null and plan is null", c.id, meetingId).changes !== 1) return null;
  if (c.knobs.meetings === "listen") {
    const detail = await joinFor(app, c, row);
    if (detail === null) return null;
    meetingCase(app, c, row, "auto");
    noteInContext(app, c, `（直接进会旁听会议「${topic || "无标题"}」：${detail}）`);
    log(`关注「${c.name}」直接进会「${topic}」（${meetingId}）：${detail}`);
    return detail;
  }
  try {
    await postIntakeQuestion(app, listenMeetingQuestion(hostAccount(app).userId, c, row), row.chat_id);
  } catch (e) {
    run(app.db, "update lark_meetings set context_id = null where meeting_id = ? and context_id = ?", meetingId, c.id);
    throw e;
  }
  log(`关注「${c.name}」问你要不要进会「${topic}」（${meetingId}）`);
  return "已发卡片问本人";
}

/** The owner answered the card (lark-actions.ts). Returns the card to show instead. */
export async function decideListenMeeting(app: App, p: ListenMeetingCard, act: string, by: string) {
  requireIntake();
  const lm = meetingChannel();
  const row = lm?.findMeetingRow(app, p.meetingId) as MeetingRow | undefined;
  const c = getContext(app, p.contextId);
  if (!row || !c) return intakeCards()!.render("listen-meeting-result", { decided: { verdict: row ? "已经不关注了" : "没有这场会议的记录", by, at: now(), timeZone: app.config.timezone } });
  const shown = (verdict: string, color: string, result?: string) => intakeCards()!.render("listen-meeting-result", { c, row, color, decided: { verdict, by, at: now(), timeZone: app.config.timezone, result } });
  const topic = topicOf(row);
  const name = topic || "无标题";
  if (act === "never") {
    // Later meetings of this topic in this 关注 are left alone (contextFor still picks this 关注 first).
    saveContext(app, { id: c.id, kind: c.kind, knobs: { meetingSkip: [...new Set([...(c.knobs.meetingSkip ?? []), topic])].slice(-50) } });
    meetingCase(app, c, row, "dropped", "never");
    noteInContext(app, c, `（本人说会议「${name}」以后不用问）`);
    return shown("这个会以后不用问", "grey");
  }
  if (act !== "join") {
    meetingCase(app, c, row, "dropped", "not-this-time");
    noteInContext(app, c, `（本人说会议「${name}」这次不用进去听）`);
    return shown("这次不用", "grey");
  }
  if (row.status === "ended" || row.ended_at) return shown("会议已经结束", "grey");
  const taken = row.plan ? json<MeetingPlan | null>(row.plan, null) : null;
  if (taken) return shown(`这场会议已经由${taken.contextId ? taken.ruleName : `规则「${taken.ruleName}」`}处理`, "grey");
  const detail = await joinFor(app, c, row);
  if (detail === null) return shown("这场会议已经有别的处理", "grey");
  meetingCase(app, c, row, "sent");
  noteInContext(app, c, `（本人让我进会旁听会议「${name}」：${detail}）`);
  return shown("进会旁听", "green", detail);
}

/** Bring the main bot in and listen, the way a meeting rule's plan does, for this 关注. Null when something else took the meeting. */
async function joinFor(app: App, c: ListenContext, row: MeetingRow): Promise<string | null> {
  const { actionSchema } = await import("../rules/types.ts");
  const lm = meetingChannel();
  if (!lm) return null;
  const base = actionSchema.parse({ type: "meeting-bot", bots: ["main"], confirm: false, record: true, spec: c.spec || "assistant" }) as Extract<RuleAction, { type: "meeting-bot" }>;
  const space = c.spaceId ?? (c.conversationId ? findThread(app, c.conversationId)?.spaceId : undefined);
  const plan: MeetingPlan = {
    ...base,
    confirm: false,
    ...(space ? { space } : {}),
    // What the decision model's pre-screening of a stretch weighs it against (lark-meetings.ts prefilter).
    task: [c.note ?? "", c.brief?.handle.length ? `要处理：${c.brief.handle.join("；")}` : ""].filter(Boolean).join("\n"),
    ruleId: `listen:${c.id}`,
    ruleName: `关注「${c.name}」`,
    ruleDescription: `替本人关注「${c.name}」：会上和它有关的事记下来，会后写纪要`,
    contextId: c.id,
  };
  return lm.startListenPlan(app, row.meeting_id, plan);
}

/** A decision about a meeting, as a case of the 关注 (reply_samples, source `meeting`; settled at once, nothing to watch for). */
function meetingCase(app: App, c: ListenContext, row: MeetingRow, decision: "sent" | "auto" | "dropped", reason: "not-this-time" | "never" | null = null) {
  const at = now();
  const ask = `会议「${topicOf(row) || "无标题"}」${row.chat_name ? `，在群「${row.chat_name}」` : "，本人加入的"}`;
  run(
    app.db,
    `insert into reply_samples(id,channel,chat_id,chat_kind,chat_name,asker_name,ask,last_ms,decision,reason,decided_at,settled_at,created_at,context_id,source)
     values(?,'lark',?,'meeting',?,?,?,?,?,?,?,?,?,?,'meeting')`,
    newId("rs"), row.chat_id ?? row.meeting_id, row.chat_name ?? "", row.started_by ?? "", ask, Date.now(), decision, reason, at, at, at, c.id,
  );
}

/** The 关注's part of the listening agent's task (lark-meetings.ts startAgent): its name, what the owner wants, brief, lessons and conversation. */
export function listenMeetingHead(app: App, contextId: string, ownerAway: boolean): string[] {
  const c = getContext(app, contextId);
  if (!c) return [];
  const summary = c.conversationId ? (findThread(app, c.conversationId)?.summary ?? "").trim() : "";
  const playbook = caseInputsOn() ? caseSite(app, c.userId, c.spaceId, accessibleSpaces(app, c.userId)).taskBook("meeting", () => c) : "";
  const brief = briefText(c);
  return [
    `你在替本人关注「${c.name}」（${KIND_LABEL[c.kind]}）。这场会${c.kind === "default" ? "是本人加入的" : "是在这个关注的群里开的"}${ownerAway ? "，本人不在会上" : ""}。`,
    c.note ? `本人要这个关注做的：${c.note}` : "",
    brief ? `\n${brief}` : "",
    playbook ? `\n# 这个关注的经验\n\n${playbook}` : "",
    summary ? `\n# 关注的群最近在聊的（会话摘要）\n\n${truncate(summary, 4000)}` : "",
    "\n会上什么值得记，按关注说明里的“要处理”“不处理”来；和这个关注、和本人都无关的讨论不记。",
  ].filter(Boolean);
}

/** What a listening run for a 关注 noted (a window that did not stay quiet, or the summary): into the 关注's conversation. */
export function noteMeetingRun(app: App, x: ListenMeetingRun, runId: string, answer: string) {
  if (!intakeEnabled()) return;
  const text = answer.trim();
  if (!text || text === "（没有输出）") return false;
  const c = getContext(app, x.contextId);
  if (!c?.conversationId || !findThread(app, c.conversationId)) return false;
  const topic = x.topic || "无标题";
  addMessage(app, c.conversationId, "user", `${x.final ? `（会议「${topic}」结束后的纪要）` : `（旁听会议「${topic}」时记下的）`}\n${truncate(text, 6000)}`, null, {
    speaker: `会议「${topic}」`,
    meeting: x.meetingId,
    meetingRun: runId,
    ...(x.final ? { final: true } : {}),
  });
  return true;
}

/** Optional channel services disappear with the supplying module. */
export const meetingChannel = () => watchChannels().find(channel => channel.meetings)?.meetings;
export const intakeCards = () => watchChannels().find(channel => channel.intakeCards)?.intakeCards;
export type IntakeQuestion = Parameters<typeof createAsk>[1];
export function intakeQuestion(userId: string, handler: string, payload: Record<string, unknown>, face: Record<string, unknown>, question: string, actions: string[], labels: string[], conversationId: string | null, runId: string | null = null, ui?: Ask["ui"]): IntakeQuestion {
  return { userId, decision: { action: "resource.decide", ownerId: userId }, runId, conversationId, question, allowText: false, options: labels.map(label => ({ label })), ui,
    context: { handler, payload, face, actions, intakeKey: newId("intake"), notificationOnly: true } };
}
export function listenMeetingQuestion(userId: string, c: ListenContext, row: MeetingRow): IntakeQuestion {
  return intakeQuestion(userId, "listen-meeting", { meetingId: row.meeting_id, contextId: c.id }, { c, row }, `会议「${row.topic.trim() || "无标题"}」，要我进去旁听吗？`,
    ["join", "skip", "never"], ["进会旁听", "这次不用", "这个会以后不用问"], c.conversationId);
}
export async function postIntakeQuestion(app: App, input: IntakeQuestion, chatId: string | null) {
  const cards = intakeCards();
  if (!cards) return null;
  return cards.send(app, input, chatId);
}

/** Keep retryable domain effects and the recorded answer under the same per-question lock. */
const answering = new WeakMap<App, Map<string, Promise<unknown>>>();
export function registerIntakeHandler(name: string, decide: IntakeCardBehavior["decide"], restore: IntakeCardBehavior["restore"]) {
  intakeCardBehaviors.set(name, { decide, restore });
  const settle = async (app: App, ask: Ask, context: Record<string, unknown>) => {
    if (!intakeCards()) throw new HttpError(503, "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务");
    const actions = context.actions as string[];
    const action = ask.choice === null ? actions[0] : actions[ask.choice];
    const card = await decide(app, context.payload as Record<string, unknown>, action, ask.value, ask.answeredBy === hostAccount(app).userId ? "本人" : ask.answeredBy ? userName(app, ask.answeredBy) : "");
    run(app.db, "update asks set result=? where id=?", JSON.stringify(card), ask.id);
  };
  registerAskHandler(name, async (app, ask, context) => {
    // prepare receives the chosen option, but not the submitted form value. Forms run here;
    // notificationOnly closes their card only after this handler succeeds.
    if (!ask.ui?.fields?.length) return;
    try { await settle(app, ask, context); }
    catch (e) {
      run(app.db, "update asks set status='pending', answer=null, choice=null, value=null, approved=null, answered_at=null, answered_by=null, consumed=0 where id=?", ask.id);
      throw e;
    }
  }, undefined, async (app, context, answer) => {
    const key = String(context.legacyCard ?? context.intakeKey);
    const locks = answering.get(app) ?? new Map<string, Promise<unknown>>();
    answering.set(app, locks);
    const before = locks.get(key) ?? Promise.resolve();
    const work = before.catch(() => {}).then(answer);
    locks.set(key, work);
    try { return await work; }
    finally { if (locks.get(key) === work) locks.delete(key); }
  }, undefined, async (app, _ask, context, by, answer) => {
    requireAnswerer(app, context, by);
    if (!answer.ui?.fields?.length) await settle(app, answer, context);
  });
}
registerIntakeHandler("listen-meeting", (app, p, action, _form, by) => decideListenMeeting(app, p as ListenMeetingCard, action, by), (app, p, userId) => {
  if (typeof p.meetingId !== "string" || typeof p.contextId !== "string") return null;
  const row = meetingChannel()?.findMeetingRow(app, p.meetingId);
  const c = getContext(app, p.contextId);
  return row && c ? listenMeetingQuestion(userId, c, row) : null;
});
