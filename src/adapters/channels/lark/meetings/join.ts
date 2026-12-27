import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { hostCaptureSpace } from "../../../../kernel/identity/capture-space.ts";
import { all, one, run, dbEvent } from "../../../../core/db.ts";
import { notifyHost } from "../../../../kernel/asks/notify.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { HttpError, json, now } from "../../../../core/util.ts";
import { findAgentSpec } from "../../../../kernel/agent/prompt/specs.ts";
import { meetingConfirmation } from "../../../../loops/rules/listen/meeting.ts";
import type { RuleAction, RuleEvent } from "../../../../loops/rules/types.ts";
import { emitChannelEvents, type ChannelEvent } from "../../../../kernel/channels/events.ts";
import { larkCli } from "../lark-cli.ts";
import { decidedBlocks, larkBotInfo } from "../messages/lark-send.ts";
import { type Person, type Row, str, resolveMeetingId, botCall, type NormEvent, fetchEvents, person, sample, log, findKey } from "./api.ts";

export const JOINED = "vc.meeting.participant_meeting_joined_v1";
export const ENDED = "vc.meeting.participant_meeting_ended_v1";
/** How long after the owner joined a changed list of participants is shown to the rules again. */
export const REDISPATCH_MS = 10 * 60_000;

type MeetingRequest = Extract<RuleAction, { type: "meeting-bot" }> & { ruleId: string; ruleName: string; ruleDescription: string; ruleSpace?: string };
/** `contextId`: a 「关注」 went in (listen-meetings.ts); `ruleName` is then 关注「…」. */
export type MeetingPlan = Omit<MeetingRequest, "confirm"> & { confirm: boolean; confirmationReason?: string; contextId?: string };
export type MeetingInfo = { id: string; no?: string; topic?: string; calendarEventId?: string; startTime?: string };
export type Joined = { bot: string; ok: boolean; name?: string; error?: string; left?: boolean };

export const getRow = (app: App, id: string) => one<Row>(app.db, "select * from lark_meetings where meeting_id = ?", id);
/** Not followed to the end yet. */
export const LIVE = "('seen','asked','listening','joined')";
export const isLive = (status: string) => ["seen", "asked", "listening", "joined"].includes(status);
/** Keyed by its number until its id is known (groupMeetingStarted). */
export const PENDING = "no:";
/** A row by id, or by the number its placeholder id carried before the real id was learned (a card sent meanwhile still says `no:…`). */
async function findRow(app: App, id: string) {
  return await getRow(app, id) ?? (id.startsWith(PENDING) ? await one<Row>(app.db, "select * from lark_meetings where meeting_no = ? and chat_id is not null order by started_at desc limit 1", id.slice(PENDING.length)) : undefined);
}
/** The meeting's real id is known now: the row and its lines move over. Returns the id it goes by. */
export async function adoptMeetingId(app: App, from: string, to: string) {
  if (from === to || !from.startsWith(PENDING) || await getRow(app, to)) return from;
  await run(app.db, "update lark_meetings set meeting_id = ? where meeting_id = ?", to, from);
  await run(app.db, "update lark_meeting_lines set meeting_id = ? where meeting_id = ?", to, from);
  log(`会议号 ${from.slice(PENDING.length)} 的会议 id 是 ${to}`);
  return to;
}
/** For meeting-answers.ts and listen-meetings.ts. */
export const meetingRow = getRow;
export const findMeetingRow = findRow;
export const setMeetingAnswers = (app: App, id: string, answers: string) => run(app.db, "update lark_meetings set answers = ? where meeting_id = ?", answers, id);
export const peopleOf = (row: Pick<Row, "participants">) => json<Person[] | null>(row.participants, null) ?? [];
export async function update(app: App, id: string, set: Partial<Record<keyof Row, string | number | null>>) {
  const keys = Object.keys(set);
  await run(app.db, `update lark_meetings set ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? where meeting_id = ?`, ...keys.map((k) => set[k as keyof Row] ?? null), now(), id);
}

/** Enabled rules that watch for the owner's meetings (a group's meeting the owner joins counts as theirs too). */
export async function meetingRulesOn(app: App) {
  const { listRules } = await import("../../../../loops/rules/store.ts");
  return (await listRules(app, { enabledOnly: true })).some((r) => r.trigger.event === "meeting");
}
/** Enabled rules that look at meetings started in a group. */
export async function groupMeetingRulesOn(app: App) {
  const { listRules } = await import("../../../../loops/rules/store.ts");
  return (await listRules(app, { enabledOnly: true })).some((r) => r.trigger.event === "meeting" && (r.trigger.meetingFrom ?? "joined") !== "joined");
}

/** The participants as the owner sees them (joined minus left), from the meeting's events. */
export async function readParticipants(app: App, id: string): Promise<Person[] | null> {
  const r = await fetchEvents(app, (await getRow(app, id))!, "user", null);
  const people = foldPeople([], r.events);
  // The owner is in the meeting. No participant events means the count is unknown, not zero.
  return people.length ? people : null;
}

/** How many people are in the meeting: omem's and other bots do not count. */
export const countOf = (people: Person[]) => people.filter((p) => !p.bot).length;

/**
 * How many the meeting's calendar event invited, as the owner sees it: people, plus the members of
 * invited groups (each person once), without meeting rooms and those who declined. The event is
 * found by its meeting link (it ends in the meeting number), in the captured calendar or today's
 * agenda. Null when there is no event or it cannot be read.
 */
export async function invitedCount(app: App, meetingNo: string | null, eventId: string | null): Promise<number | null> {
  if (!eventId && meetingNo) {
    const src = await one<{ uri: string }>(app.db, "select uri from sources where uri like 'lark:calendar:%' and text like ? and deleted_at is null order by updated_at desc limit 1", `%/j/${meetingNo}%`);
    eventId = src?.uri.slice("lark:calendar:".length) ?? null;
  }
  if (!eventId && meetingNo) {
    const start = new Date(Date.now() - 12 * 3600_000).toISOString();
    const end = new Date(Date.now() + 12 * 3600_000).toISOString();
    const v = await larkCli(["calendar", "+agenda", "--start", start, "--end", end, "--as", "user", "--format", "json"], 30_000);
    await sample(app, "agenda", v);
    const events = (v?.data?.events ?? v?.data?.items ?? v?.data ?? []) as Record<string, any>[];
    const hit = (Array.isArray(events) ? events : []).find((e) => new RegExp(`/j/${meetingNo}(\\D|$)`).test(String(e.vchat?.meeting_url ?? "")));
    eventId = str(hit?.event_id ?? hit?.id) ?? null;
  }
  if (!eventId) return null;
  let calendar = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_primary_calendar'"))?.value;
  if (!calendar) {
    const v = await larkCli(["api", "POST", "/open-apis/calendar/v4/calendars/primary", "--data", "{}", "--as", "user"], 30_000);
    calendar = str(v?.data?.calendars?.[0]?.calendar?.calendar_id ?? v?.calendars?.[0]?.calendar?.calendar_id);
    if (!calendar) return null;
    await run(app.db, "insert into kv(key,value) values('lark_primary_calendar', ?) on conflict(key) do update set value = excluded.value", calendar);
  }
  const base = `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendar)}/events/${encodeURIComponent(eventId)}/attendees`;
  const pages = async (url: string, kind: string) => {
    const items: Record<string, any>[] = [];
    let token: string | undefined;
    for (let i = 0; i < 10; i++) {
      const v = await larkCli(["api", "GET", url, "--params", JSON.stringify({ page_size: 100, user_id_type: "open_id", ...(token ? { page_token: token } : {}) }), "--as", "user"], 30_000);
      if (i === 0) await sample(app, kind, v);
      const d = v?.data ?? v;
      items.push(...((d?.items ?? []) as Record<string, any>[]));
      token = d?.has_more ? str(d.page_token) : undefined;
      if (!token) break;
    }
    return items;
  };
  const who = new Set<string>();
  let others = 0;
  for (const a of await pages(base, "attendees")) {
    if (a.rsvp_status === "decline" || a.type === "resource") continue;
    if (a.type === "chat") {
      const members = await pages(`${base}/${encodeURIComponent(String(a.attendee_id))}/chat_members`, "chat-members").catch(() => null);
      if (!members) return null;
      for (const m of members) if (m.rsvp_status !== "decline") who.add(String(m.open_id ?? m.user_id ?? m.display_name));
    } else if (a.type === "user") who.add(String(a.user_id ?? a.attendee_id));
    else others++;
  }
  return who.size + others;
}

export function foldPeople(start: Person[], events: NormEvent[]) {
  const people = new Map(start.map((p) => [p.id ?? p.name, p]));
  for (const e of events) {
    if (e.type !== "participant_joined" && e.type !== "participant_left") continue;
    for (const it of e.items.length ? e.items : [{}]) {
      const p = person(it, e);
      if (!p) continue;
      if (e.type === "participant_joined") people.set(p.id ?? p.name, p);
      else people.delete(p.id ?? p.name);
    }
  }
  return [...people.values()];
}

/** A group meeting keeps its start time when its id changes. The number alone may be used again. */
const meetingKey = (row: Row) => row.chat_id && row.meeting_no
  ? `meeting:no:${row.meeting_no}:${row.started_at}` : `meeting:${row.meeting_id}`;

/** The rule event for a meeting as it stands. */
function eventOf(row: Row): ChannelEvent {
  const people = peopleOf(row);
  return {
    key: meetingKey(row),
    kind: "meeting",
    at: row.started_at,
    meeting: {
      id: row.meeting_id,
      no: row.meeting_no ?? undefined,
      title: row.topic,
      participants: people.map((p) => p.name).filter(Boolean),
      participantCount: people.length ? countOf(people) : null,
      invitedCount: row.invited ?? null,
      host: people.find((p) => p.host)?.name,
      calendarEventId: row.calendar_event_id ?? undefined,
      ...(row.chat_id ? { chat: { id: row.chat_id, name: row.chat_name ?? "" }, ...(row.started_by ? { startedBy: row.started_by } : {}) } : {}),
      ownerIn: row.owner_in !== 0,
    },
    via: "meeting",
  };
}

export async function dispatchMeeting(app: App, id: string) {
  await emitChannelEvents(app, [eventOf((await getRow(app, id))!)]);
}

/** Meetings omem saw (the owner joined, or started in a bot's group), newest first (for trying a rule). */
export async function recentMeetingEvents(app: App, limit = 30): Promise<ChannelEvent[]> {
  return (await all<Row>(app.db, "select * from lark_meetings order by started_at desc limit ?", limit)).map(eventOf);
}

// ---- the rule's action -----------------------------------------------------------------------

/** A meeting rule fired (rules/actions.ts): ask the owner first, or go ahead. */
export async function meetingAction(app: App, request: MeetingRequest, e: RuleEvent): Promise<string> {
  if (!e.meeting?.id) throw new HttpError(400, "这次触发没有会议");
  const row = await findRow(app, e.meeting.id);
  if (!row) throw new HttpError(404, "没有这场会议的记录");
  const id = row.meeting_id;
  if (row.plan) {
    const taken = json<MeetingPlan>(row.plan, null as never);
    return `这场会议已经由${taken?.contextId ? taken.ruleName : `规则「${taken?.ruleName ?? "?"}」`}处理`;
  }
  if (request.bots.length && !row.meeting_no) throw new HttpError(400, "事件里没有会议号，机器人没法入会");
  const decision = await meetingConfirmation(request, e);
  const plan: MeetingPlan = { ...request, confirm: decision.confirm, ...(typeof request.confirm === "object" ? { confirmationReason: decision.reason } : {}) };
  await update(app, id, { plan: JSON.stringify(plan) });
  // Recording as the owner shows nothing to anyone: no need to ask. Bots in the meeting are seen by all.
  if (plan.confirm && plan.bots.length) {
    try {
      await askOwner(app, (await getRow(app, id))!, plan);
    } catch (e) {
      await update(app, id, { plan: null });
      throw e;
    }
    await update(app, id, { status: "asked" });
    return `${plan.confirmationReason ? `${plan.confirmationReason}；` : ""}已发卡片问你要不要把 ${(await botNames(app, plan.bots)).join("、")} 拉进会议`;
  }
  const detail = await startPlan(app, id, plan);
  return `${plan.confirmationReason ? `${plan.confirmationReason}；` : ""}${detail}`;
}

async function botNames(app: App, refs: string[]) {
  return seqMap(refs, (r) => botName(app, r));
}
export async function botName(app: App, ref: string) {
  const v = (await one<{ value: string }>(app.db, "select value from kv where key = ?", ref === "main" ? "lark_bot_name" : `lark_bot_name:${ref}`))?.value;
  return v ?? larkBotInfo(ref)?.name ?? (ref === "main" ? "主机器人" : ref);
}

type CardPayload = { meetingId: string };
/** The card that asks the owner whether to bring the bots in. */
export async function meetingCard(app: App, row: Pick<Row, "meeting_id" | "topic" | "meeting_no" | "participants"> & { invited?: number | null; chat_name?: string | null; started_by?: string | null; owner_in?: number }, plan: MeetingPlan, state?: "approved" | "declined" | "gone", decided?: { at?: string; result?: string }) {
  const people = peopleOf(row);
  const away = row.owner_in === 0;
  const doing = [
    plan.record ? "保存会议记录（转写、会中聊天、进出）" : "",
    plan.spec ? `${plan.spec === "assistant" ? "主助手" : plan.spec} 旁听，需要你时提醒你` : "",
    plan.answer ? "在会中聊天里回答点名机器人的问题" : "",
    plan.importShared && (plan.record || plan.spec) ? "导入会上共享的文档" : "",
    plan.leaveWithOwner ? "你离会时机器人一起离开" : "",
  ].filter(Boolean);
  const blocks: import("../messages/lark-send.ts").CardBlock[] = [
    { fields: [{ label: "会议", value: row.topic || "（无标题）" }, { label: "会议号", value: row.meeting_no ?? "—" }, { label: "人数", value: `${people.length ? `在会 ${countOf(people)}` : "在会人数未知"} · ${row.invited !== null && row.invited !== undefined ? `会邀 ${row.invited}` : "会邀未知"}` }, { label: "规则", value: plan.ruleName }] },
    ...(row.chat_name ? [{ markdown: `在群「${row.chat_name}」里由${row.started_by ? ` ${row.started_by} ` : "有人"}发起${away ? "，**你不在会上**" : ""}` }] : []),
    { markdown: `**拉进会的机器人**：${(await botNames(app, plan.bots)).join("、")}${doing.length ? `\n**之后**：${doing.join("；")}` : ""}` },
    ...(plan.confirmationReason ? [{ markdown: `**确认方式**：${plan.confirmationReason}` }] : []),
  ];
  if (!state) {
    blocks.push({ buttons: [{ text: "拉进去", value: "approve", style: "primary" }, { text: "这次不用", value: "decline" }] });
    blocks.push({ note: `机器人入会后所有参会人都能看到它${away ? "，你不在会上时它代你听" : ""}。会议要打开「AI 纪要」并允许智能体加入。` });
  } else
    blocks.push(...decidedBlocks({
      verdict: state === "approved" ? "拉机器人入会" : state === "declined" ? "这场会议不拉机器人" : "会议已经结束",
      ...(state === "gone" ? {} : { by: "本人", at: decided?.at, timeZone: app.config.timezone }),
      result: decided?.result,
      plain: true,
    }));
  return { title: state ? `会议「${row.topic || "无标题"}」` : "要把机器人拉进会议吗？", color: state === "approved" ? "green" : state ? "grey" : "blue", blocks };
}

async function askOwner(app: App, row: Row, plan: MeetingPlan) {
  const { buildCard, recordInteraction, sendLark, larkOwnerOpenId } = await import("../messages/lark-send.ts");
  const owner = larkOwnerOpenId(app, "main");
  const dm = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'"))?.value;
  if (!owner && !dm) throw new HttpError(400, "主机器人还不知道你是谁，没法发确认卡片");
  const sent = await sendLark(dm ? { chatId: dm, bot: "main" } : { userId: owner!, bot: "main" }, { card: buildCard(await meetingCard(app, row, plan)) });
  await recordInteraction(app, { messageId: sent.messageId, chatId: dm ?? null, conversationId: null, runId: null, purpose: "meeting-join", allowed: owner ? [owner] : [], payload: { meetingId: row.meeting_id } satisfies CardPayload, bot: "main" });
}

/** The owner answered the card (lark-actions.ts). Returns the card to show instead. */
export async function decideMeetingJoin(app: App, payload: CardPayload, approve: boolean) {
  const row = await findRow(app, payload.meetingId);
  if (!row?.plan) throw new HttpError(404, "没有这场会议的记录");
  const plan = json<MeetingPlan>(row.plan, null as never);
  if (row.status === "ended") return meetingCard(app, row, plan, "gone");
  if (!approve) {
    await update(app, row.meeting_id, { status: "declined" });
    return meetingCard(app, row, plan, "declined", { at: new Date().toISOString() });
  }
  const at = new Date().toISOString();
  const detail = await startPlan(app, row.meeting_id, plan);
  return meetingCard(app, await findRow(app, row.meeting_id) ?? row, plan, "approved", { at, result: detail });
}

/**
 * A 「关注」 goes into a meeting no rule took (listen-meetings.ts): its plan is kept on the meeting like a
 * rule's, so a rule firing later leaves it alone. Null when a rule (or another path) took it meanwhile.
 */
export async function startListenPlan(app: App, id: string, plan: MeetingPlan): Promise<string | null> {
  const row = await findRow(app, id);
  if (!row) throw new HttpError(404, "没有这场会议的记录");
  if ((await run(app.db, "update lark_meetings set plan = ?, updated_at = ? where meeting_id = ? and plan is null", JSON.stringify(plan), now(), row.meeting_id)).changes !== 1) return null;
  return startPlan(app, row.meeting_id, plan);
}

/** Keep the failure card with its retries, even when the meeting id changes. */
type JoinRetry = { count: number; notificationId?: string };

/** Bring the bots in and start listening, as the plan says. Returns what happened. */
export async function startPlan(app: App, id: string, plan: MeetingPlan, retry?: JoinRetry): Promise<string> {
  const row = (await getRow(app, id))!;
  const joined: Joined[] = [];
  for (const ref of plan.bots) {
    try {
      const r = await botCall(ref, "POST", "/open-apis/vc/v1/bots/join", { data: { join_type: 1, join_identify: { meeting_no: row.meeting_no } } });
      await sample(app, "join", r);
      // Known by its number only (a group's meeting): the join may say which meeting it is.
      if (id.startsWith(PENDING)) {
        const real = findKey(r, "meeting_id") ?? (await resolveMeetingId(app, ref, row.meeting_no ?? "", Date.parse(row.started_at)).catch(() => undefined));
        if (real) id = await adoptMeetingId(app, id, real);
      }
      joined.push({ bot: ref, ok: true, name: await botName(app, ref) });
    } catch (e) {
      joined.push({ bot: ref, ok: false, name: await botName(app, ref), error: (e as Error).message });
    }
  }
  const anyIn = joined.some((j) => j.ok);
  const listen = plan.record || !!plan.spec || (plan.answer && anyIn) || (plan.leaveWithOwner && anyIn);
  const space = plan.space ?? (plan.spec && plan.spec !== "assistant" ? findAgentSpec(app, plan.spec)?.space : undefined) ?? plan.ruleSpace ?? await hostCaptureSpace(app, "lark");
  await update(app, id, { status: listen ? "listening" : "joined", bots: JSON.stringify(joined), space_id: await findSpace(app, space) ? space : "personal", error: null, ended_at: null, reader: null, page_token: null });
  const failed = joined.filter((j) => !j.ok);
  log(`会议「${row.topic}」（${id}）：${joined.map((j) => `${j.name} ${j.ok ? "已入会" : `入会失败：${j.error}`}`).join("；") || "不拉机器人"}；${listen ? "开始跟进" : "不跟进"}`);
  const parts = [
    joined.filter((j) => j.ok).length ? `已把 ${joined.filter((j) => j.ok).map((j) => j.name).join("、")} 拉进会议` : "",
    failed.length ? `${failed.map((j) => `${j.name} 没能入会：${j.error}`).join("；")}` : "",
    listen ? (plan.record ? "开始记录会议" : "开始旁听") : "",
  ].filter(Boolean);
  // AI Summary off is often only so far: the owner may turn it on once in. Try again quietly for a while.
  const waiting = !anyIn && failed.length > 0 && failed.every((j) => SUMMARY_OFF.test(j.error ?? ""));
  const next: JoinRetry = { count: (retry?.count ?? 0) + 1, notificationId: retry?.notificationId };
  if (waiting && next.count <= SUMMARY_RETRIES) {
    const t = setTimeout(() => dbEvent(() => retryJoin(app, row, plan, next)), SUMMARY_RETRY_MS);
    t.unref?.();
  }
  // Each meeting is told on its own: the owner can open AI Summary in this one and the bots come in.
  // The retries of one meeting say nothing more until a bot gets in.
  // The rule can keep this to its run log (notifyJoinFail: false); then nothing is said when a retry gets in either.
  const tell = plan.notifyJoinFail !== false;
  if (failed.length && !retry && tell) {
    const n = await notifyHost(app, { title: `会议「${row.topic || "无标题"}」：机器人没能入会`, body: `${failed.map((j) => `- ${j.name}：${j.error}`).join("\n")}\n\n${waiting ? `打开 AI 纪要后，${Math.round((SUMMARY_RETRIES * SUMMARY_RETRY_MS) / 60_000)} 分钟内 omem 会自动再拉一次，不用再操作。` : ""}${plan.ruleId === INVITED || plan.contextId ? plan.ruleName : `规则「${plan.ruleName}」`}。`, ...(plan.contextId ? {} : { link: plan.ruleId === INVITED ? "#/rules" : `#/rules?id=${plan.ruleId}` }) });
    next.notificationId = n.id;
  }
  if (retry && anyIn && tell) {
    // It got in after all: this meeting's card that said it could not now says so, instead of a second message.
    const told = retry.notificationId;
    await notifyHost(app, { title: `会议「${row.topic || "无标题"}」：机器人已入会`, body: `打开 AI 纪要后已经把 ${joined.filter((j) => j.ok).map((j) => j.name).join("、")} 拉进会议。`, link: "#/rules", ...(told ? { replaces: told, tone: "done" as const } : {}) });
  }
  return parts.join("；") || "没有要做的";
}

/** Join failures that only mean the meeting has AI Summary (AI 纪要) off: Feishu code 10022. */
const SUMMARY_OFF = /（10022）|\b10022\b/;
/** While the owner may still turn AI Summary on: every minute, for half an hour. */
const SUMMARY_RETRY_MS = 60_000;
const SUMMARY_RETRIES = 30;

/** Again after AI Summary was off, while the meeting goes on and nobody settled it another way. */
async function retryJoin(app: App, previous: Row, plan: MeetingPlan, retry: JoinRetry) {
  // Polling can replace no:<number> between attempts. A later meeting may reuse the number.
  const row = await findRow(app, previous.meeting_id);
  if (!row || meetingKey(row) !== meetingKey(previous) || row.plan !== previous.plan || !["listening", "joined"].includes(row.status)) return;
  if (json<Joined[]>(row.bots, []).some((b) => b.ok)) return;
  await startPlan(app, row.meeting_id, plan, retry).catch((e) => log(`会议「${row.topic}」（${row.meeting_id}）：再拉机器人失败：${(e as Error).message}`));
}

// ---- a bot invited from the meeting itself ----------------------------------------------------------
const INVITED = "invited";
/** Feishu sends ids as `{ open_id, union_id, user_id }` (checked on a real invitation); a bare string is taken as an open_id. */
type EventId = string | { open_id?: string; union_id?: string; user_id?: string };
type Invite = { meeting?: { id?: string; topic?: string; meeting_no?: string; start_time?: string }; inviter?: { id?: EventId; user_name?: string }; bot?: { id?: EventId } };
const openIdOf = (id: EventId | undefined) => (typeof id === "string" ? id : id?.open_id) || undefined;

/**
 * Someone put bot `ref` into a meeting from the meeting (`vc.bot.meeting_invited_v1`). It joins and
 * keeps the record the way the owner's meeting rule for this bot says (else: record, answer when
 * asked by name, import what is shared). The owner's invitation goes ahead; anyone else's is asked
 * on a card first.
 */
export async function botInvitedToMeeting(app: App, ref: string, data: Invite): Promise<string> {
  await sample(app, "invited", data);
  const id = str(data.meeting?.id);
  const no = str(data.meeting?.meeting_no);
  if (!id || !no) return "邀请里没有会议号";
  const { larkOwnerOpenId } = await import("../messages/lark-send.ts");
  const inviterId = openIdOf(data.inviter?.id);
  const byOwner = !!inviterId && inviterId === larkOwnerOpenId(app, ref);
  const inviter = byOwner ? "你" : (data.inviter?.user_name ?? "别人");
  let row = await getRow(app, id);
  if (row && json<Joined[]>(row.bots, []).some((b) => b.bot === ref && b.ok && !b.left) && ["listening", "joined"].includes(row.status)) return "机器人已经在会里";
  if (!row) {
    const at = now();
    await run(app.db, "insert into lark_meetings(meeting_id, meeting_no, topic, status, participants, started_at, updated_at) values(?,?,?,?,?,?,?)", id, no, str(data.meeting?.topic) ?? "", "passed", "null", at, at);
    row = (await getRow(app, id))!;
  }
  const { listRules } = await import("../../../../loops/rules/store.ts");
  const like = (await listRules(app, { enabledOnly: true })).filter((r) => r.trigger.event === "meeting").flatMap((r) => r.actions.filter((a) => a.type === "meeting-bot" && a.bots.includes(ref)).map((a) => ({ r, a: a as MeetingRequest })))[0];
  const base = like?.a ?? { type: "meeting-bot" as const, bots: [ref], confirm: true, record: true, spec: "", task: "", answer: true, answerFrom: "all" as const, answerMode: "draft" as const, answerMax: 5, answerSpoken: false, answerBy: "assistant" as const, answerNames: [], proactive: false, proactiveMax: 5, meetingKind: "auto" as const, importShared: true, leaveWithOwner: false, listen: "window" as const, listenEvery: 5, listenLines: 60, listenPrefilter: true, listenRollover: 8 };
  const plan: MeetingPlan = { ...base, bots: [ref], confirm: !byOwner, leaveWithOwner: false, ruleId: INVITED, ruleName: `${inviter}在会议里邀请了${await botName(app, ref)}`, ruleDescription: `${inviter}在会议里邀请机器人入会${like ? `（按规则「${like.r.name}」的设置）` : ""}`, ...(like?.r.spaceId ? { ruleSpace: like.r.spaceId } : {}) };
  await update(app, id, { plan: JSON.stringify(plan), meeting_no: no });
  log(`${inviter}把 ${await botName(app, ref)} 邀请进会议「${row.topic}」（${id}）${byOwner ? "，直接入会" : "，先问你"}`);
  if (plan.confirm) {
    await askOwner(app, (await getRow(app, id))!, plan);
    await update(app, id, { status: "asked" });
    return "已发卡片问你";
  }
  return startPlan(app, id, plan);
}

// ---- a meeting started in a group ------------------------------------------------------------------
export type GroupMeeting = { chatId: string; chatName: string; raw: string | undefined; senderName: string; byOwner: boolean; at?: number };
