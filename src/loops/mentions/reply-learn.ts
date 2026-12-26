import { seqFilter } from "../../core/seq.ts";
import { NOT_MEETING } from "../../context/cases/records.ts";
import { extensions, registeredExtensions } from "../../kernel/modules/extension-points.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { now, truncate } from "../../core/util.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { mentionChannel, type MentionChannel, type MentionInfo, type MentionMessage } from "./channel.ts";

/**
 * What the owner does when someone looks for them (docs/v2/loops/mentions.md “学本人怎么回”). Each message
 * that reached this flow is one sample (`reply_samples`): what was asked, what the handler drafted,
 * what the owner did with the draft (sent, changed, not sent and why), and what the owner wrote there
 * themselves afterwards — or that they wrote nothing. The host only keeps these facts and shows the
 * nearest ones to the triage and the handler; how to answer stays the model's call.
 *
 * A sample is of the person who was looked for (`user_id`): “the owner” below is that person, and each
 * learns only from their own.
 */

/**
 * Why the owner did not send a draft (the dropdown on the draft card), each its own thing: no reply was
 * needed; the owner answers this themselves; what the handler found was wrong; the finding was right but
 * the wording was not (tone, length, not what the owner would say); nothing in it the asker could use; else.
 * With 结论不对, 内容不合适 and 其他 the owner may add a sentence (`note`).
 */
export const DROP_REASONS = { "no-need": "不用回", self: "我自己回", wrong: "结论不对", unfit: "内容不合适", "no-conclusion": "没有结论", other: "其他" } as const;
export type DropReason = keyof typeof DROP_REASONS;
/** Reasons cards sent before the dropdown still carry (`drop:<reason>` buttons) and old samples keep. */
const OLD_REASONS: Record<string, string> = { verbose: "太啰嗦" };
/** A reason as the owner reads it; unknown ones as they are. */
export const reasonLabel = (r: string) => (DROP_REASONS as Record<string, string>)[r] ?? OLD_REASONS[r] ?? r;
/** The reasons that say no reply was wanted from the assistant here (what a rest of the drafts counts, reply-ladder.ts). */
export const REFUSALS: readonly string[] = ["no-need", "self"];

/** How long the owner's own reply is looked for after the message; after that the sample says they did not reply. */
const WATCH_MS = 24 * 3600_000;
/** How far back samples count. */
const RECENT_MS = 60 * 86400_000;

type Row = {
  id: string; user_id: string; handle_run: string | null; channel: string; chat_id: string; chat_kind: string; chat_name: string; topic_id: string | null;
  asker_id: string | null; asker_name: string; ask: string; what: string; message_ids: string; last_ms: number;
  draft: string | null; decision: string | null; final: string | null; reason: string | null;
  owner_reply: string | null; settled_at: string | null; created_at: string; note?: string | null;
};

const flat = (s: string, n: number) => truncate(s.replace(/\s+/g, " ").trim(), n);
/** Cases about messages: not meetings, and not the owner's choices about items the assistant made (items/auto-cases.ts). */
const MESSAGES = `${NOT_MEETING} and source != 'item'`;

/** 关注关着时，“有人找你”仍读写样本、接续和关闭旧问题。提示里的案例和经验由 extensions 按开关提供。 */
export const mentionRecords = () => registeredExtensions("mentionCases")[0].handler;

/**
 * A message looking for the owner reached the flow (whether or not the owner had seen it by then). Once per mention run.
 * A member's is in no 关注: the default one, whose lessons its context feeds, is the owner's.
 */
export async function noteAsk(app: App, userId: string, runId: string, channel: MentionChannel, chat: { chatId: string; chatName: string; chatKind: string; topicId: string | null }, messages: MentionMessage[], what = "") {
  if (!messages.length) return;
  const last = messages[messages.length - 1];
  await run(app.db,
    `insert into reply_samples(id, channel, chat_id, chat_kind, chat_name, topic_id, asker_id, asker_name, ask, what, message_ids, last_ms, created_at, context_id, user_id)
     values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) on conflict(id) do update set what = case when excluded.what != '' then excluded.what else reply_samples.what end`,
    runId, channel.id, chat.chatId, chat.chatKind, chat.chatName, chat.topicId, last.senderId, last.sender,
    truncate(messages.map((m) => m.text).join("\n"), 800), what, JSON.stringify(messages.map((m) => m.id)), Math.max(...messages.map((m) => m.atMs)), now(), await isOwner(app, userId) ? (await mentionRecords().defaultContext(app)).id : null, userId);
}
/** The handling that took the sample's messages. */
export async function noteHandling(app: App, mentionRun: string, handleRun: string, what: string) {
  await run(app.db, "update reply_samples set handle_run = ?, what = case when ? != '' then ? else what end where id = ?", handleRun, what, what, mentionRun);
}
/** The handler drafted (or, under the owner's standing permission, sent) a reply. */
export async function noteDraft(app: App, handleRun: string, draft: string, sent = false) {
  await run(app.db, "update reply_samples set draft = ?, decision = ?, final = ?, decided_at = ? where handle_run = ?", draft, sent ? "auto" : null, sent ? draft : null, sent ? now() : null, handleRun);
}
/** What the owner did with the draft; `note`: their sentence on why it was not sent (可不填). */
export async function noteDecision(app: App, handleRun: string, decision: "sent" | "edited" | "dropped", final: string | null, reason: string | null, note: string | null = null) {
  const known = reason && (reason in DROP_REASONS || reason in OLD_REASONS) ? reason : null;
  await run(app.db, "update reply_samples set decision = ?, final = ?, reason = ?, note = ?, decided_at = ? where handle_run = ?", decision, final, known, note?.trim() ? truncate(note.trim(), 300) : null, now(), handleRun);
}
/**
 * The owner answered there themselves: before the draft reached them (`preempted`: the draft never went
 * out), or while its card waited (dropped, 我自己回). Their words are kept as their own reply.
 */
export async function noteOwnerAnswered(app: App, handleRun: string, said: { text: string; atMs: number }, before: boolean) {
  await run(app.db,
    `update reply_samples set decision = ?, reason = ?, decided_at = ?, owner_reply = coalesce(owner_reply, ?), owner_reply_at = coalesce(owner_reply_at, ?)
      where handle_run = ? and (decision is null or decision = 'preempted')`,
    before ? "preempted" : "dropped", before ? null : "self", now(), truncate(said.text, 800), new Date(said.atMs).toISOString(), handleRun);
}

/**
 * What the owner wrote where they were looked for, after the asker's last message and before now (the
 * channel's `ownerSaid`: the topic, a reply to the message, the private chat): their own answer, if any.
 */
export async function ownerAnswered(app: App, userId: string, m: Pick<MentionInfo, "channel" | "chatId" | "chatKind" | "topicId" | "messageIds">): Promise<{ text: string; atMs: number } | null> {
  let channel: MentionChannel;
  try {
    channel = mentionChannel(m.channel);
  } catch {
    return null;
  }
  if (!channel.ownerSaid) return null;
  const asked = await channel.messages(app, userId, m.messageIds);
  if (!asked.length) return null;
  const after = Math.max(...asked.map((x) => x.atMs));
  // Up to a minute ahead: the chat's clock and this one's do not quite agree.
  return (await channel.ownerSaid(app, userId, { chatId: m.chatId, chatKind: m.chatKind, topicId: m.topicId, messageIds: m.messageIds }, after, Date.now() + 60_000))[0] ?? null;
}

/**
 * Fill in what the owner wrote themselves after the messages of open samples (a channel that can tell),
 * and close samples past the watch: no reply by then is “did not reply”. Cheap; called when a mention
 * run starts and before samples are read.
 */
export async function settleSamples(app: App) {
  const open = await all<Row>(app.db, "select * from reply_samples where settled_at is null order by created_at limit 200");
  for (const s of open) {
    let channel: MentionChannel;
    try {
      channel = mentionChannel(s.channel);
    } catch {
      continue;
    }
    const until = s.last_ms + WATCH_MS;
    const said = await channel.ownerSaid?.(app, s.user_id, { chatId: s.chat_id, chatKind: s.chat_kind as "p2p" | "group", topicId: s.topic_id, messageIds: JSON.parse(s.message_ids) as string[] }, s.last_ms, until) ?? [];
    // What omem sent for the owner (the draft they sent) is not their own wording.
    const own = said.filter((m) => !s.final || flat(m.text, 400) !== flat(s.final, 400));
    const done = Date.now() > until;
    if (own.length) await run(app.db, "update reply_samples set owner_reply = ?, owner_reply_at = ?, settled_at = case when ? then ? else settled_at end where id = ?", truncate(own.map((m) => m.text).join("\n"), 800), new Date(own[0].atMs).toISOString(), done ? 1 : 0, now(), s.id);
    else if (done) await run(app.db, "update reply_samples set settled_at = ? where id = ?", now(), s.id);
  }
}

/** The samples a person learns from: their own, and for a member only those of chats they are still in. */
async function mine(app: App, userId: string): Promise<{ sql: string; args: string[]; has: (chatId: string) => boolean }> {
  if (await isOwner(app, userId)) return { sql: "user_id = ?", args: [userId], has: () => true };
  const chats = (await seqFilter(await all<{ channel: string; chat_id: string }>(app.db, "select distinct channel, chat_id from reply_samples where user_id = ? and created_at > ?", userId, new Date(Date.now() - RECENT_MS).toISOString()), async (c) => await mentionChannel(c.channel).inChat(app, userId, c.chat_id))).map((c) => c.chat_id);
  return { sql: `user_id = ? and ${chats.length ? `chat_id in (${chats.map(() => "?").join(",")})` : "1 = 0"}`, args: [userId, ...chats], has: (id) => chats.includes(id) };
}

/** Whether this run may read what the person did with earlier messages: the owner's go across every space, a member's are their own. */
export const readsHistory = async (app: App, userId: string, readable: string[] | null) => {
  const cases = extensions("mentionCases")[0];
  return !!cases && (await isOwner(app, userId) ? await cases.globalCaseHistory(app, userId, readable) : cases.caseInputsOn());
};

const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);

/** How long the owner's replies usually are (their own wording, and drafts they changed before sending); 0 with fewer than five. */
export async function typicalReplyLength(app: App, userId: string) {
  const own = await mine(app, userId);
  const rows = await all<{ t: string }>(app.db,
    `select coalesce(owner_reply, final) t from reply_samples where ${own.sql} and created_at > ? and (owner_reply is not null or decision = 'edited') order by created_at desc limit 60`,
    ...own.args, new Date(Date.now() - RECENT_MS).toISOString());
  return rows.length < 5 ? 0 : median(rows.map((r) => r.t.length));
}

function outcome(s: Row) {
  const ask = `${s.asker_name || "对方"}${s.chat_kind === "p2p" ? "（私聊）" : `（${s.chat_name}）`}：「${flat(s.ask, 110)}」`;
  const own = s.owner_reply ? `本人自己回：「${flat(s.owner_reply, 140)}」` : "";
  if (s.decision === "sent") return `${ask} → 你拟的「${flat(s.final ?? s.draft ?? "", 140)}」本人照发了`;
  if (s.decision === "edited") return `${ask} → 你拟的「${flat(s.draft ?? "", 100)}」本人改成「${flat(s.final ?? "", 140)}」才发`;
  if (s.decision === "dropped") return `${ask} → 你拟的「${flat(s.draft ?? "", 100)}」本人没发${s.reason ? `（${reasonLabel(s.reason)}${s.note ? `：${flat(s.note, 120)}` : ""}）` : ""}${own ? `，${own}` : ""}`;
  if (s.decision === "preempted") return `${ask} → 你还在拟「${flat(s.draft ?? "", 100)}」时${own || "本人已经自己回了"}`;
  if (own) return `${ask} → ${own}`;
  return s.settled_at ? `${ask} → 本人没回` : "";
}

/** The samples that say something (a decision, the owner's own reply, or a settled silence), nearest first: this person, this chat, then the rest. */
async function nearest(app: App, userId: string, to: { askerId: string | null; chatId: string; text?: string }, limit: number) {
  // With the new message: the cases closest to it (same person, same chat, alike in words; channels/listen-cases.ts).
  const own = await mine(app, userId);
  if (to.text) return (await mentionRecords().nearCases(app, { userId, askerId: to.askerId, chatId: to.chatId, text: to.text }, await isOwner(app, userId) ? limit * 2 : 400)).filter((c) => c.chat_kind !== "item" && own.has(c.chat_id)).slice(0, limit) as unknown as Row[];
  const since = new Date(Date.now() - RECENT_MS).toISOString();
  const said = `(decision is not null or owner_reply is not null or settled_at is not null) and ${MESSAGES}`;
  const pick = (where: string, n: number, ...params: (string | number)[]) => all<Row>(app.db, `select * from reply_samples where ${own.sql} and created_at > ? and ${said} and ${where} order by created_at desc limit ?`, ...own.args, since, ...params, n);
  const seen = new Set<string>();
  const out: Row[] = [];
  const add = (rows: Row[]) => {
    for (const r of rows) if (!seen.has(r.id) && out.length < limit) (seen.add(r.id), out.push(r));
  };
  if (to.askerId) add(await pick("asker_id = ?", 3, to.askerId));
  add(await pick("chat_id = ?", 2, to.chatId));
  // The rest: what teaches most first — drafts the owner changed or refused, then their own replies.
  add(await pick("decision in ('edited', 'dropped', 'preempted')", 3));
  add(await pick("owner_reply is not null", 3));
  // And what they left unanswered: when not to reply at all.
  add(await pick("owner_reply is null and decision is null and settled_at is not null", 2));
  return out;
}

/** How long a draft the owner called wrong (结论不对) stays in front of the handlings of its kind of chat. */
const WRONG_MS = 30 * 86400_000;

/**
 * Drafts the owner lately called wrong for this kind of chat (结论不对): what was asked, what was drafted,
 * the owner's sentence on what was wrong and what they replied themselves — counter-examples the handler
 * reads first. Empty when there are none.
 */
export async function wrongDrafts(app: App, userId: string, to: { channel: string; chatKind: string }, limit = 3) {
  const own = await mine(app, userId);
  const rows = await all<Row>(app.db,
    `select * from reply_samples where ${own.sql} and channel = ? and chat_kind = ? and decision = 'dropped' and reason = 'wrong' and decided_at > ? and ${MESSAGES} order by decided_at desc limit ?`,
    ...own.args, to.channel, to.chatKind, new Date(Date.now() - WRONG_MS).toISOString(), limit);
  return rows.map((s) => `- ${s.asker_name || "对方"}${s.chat_kind === "p2p" ? "（私聊）" : `（${s.chat_name}）`}问「${flat(s.ask, 110)}」→ 你拟的「${flat(s.draft ?? "", 140)}」，本人说结论不对${s.note ? `：「${flat(s.note, 140)}」` : ""}${s.owner_reply ? `；本人自己回的是「${flat(s.owner_reply, 160)}」` : ""}`).join("\n");
}

/** For the triage: what the owner did with this person's and this chat's earlier messages, in a line or two. */
export async function habitLine(app: App, userId: string, to: { askerId: string | null; askerName: string; chatId: string; chatKind: string }) {
  await settleSamples(app);
  const since = new Date(Date.now() - RECENT_MS).toISOString();
  const own = await mine(app, userId);
  const count = async (where: string, ...p: string[]) => (await one<{ n: number; own: number; silent: number; sent: number; dropped: number; no_need: number; self: number }>(app.db,
    `select count(*) n, sum(owner_reply is not null) own, sum(owner_reply is null and settled_at is not null and coalesce(decision, '') not in ('sent', 'edited', 'auto')) silent,
            sum(decision in ('sent', 'edited', 'auto')) sent, sum(decision in ('dropped', 'preempted')) dropped, sum(reason = 'no-need') no_need, sum(reason = 'self' or decision = 'preempted') self
       from reply_samples where ${own.sql} and created_at > ? and ${MESSAGES} and ${where}`, ...own.args, since, ...p))!;
  const why = (c: Awaited<ReturnType<typeof count>>) => [c.no_need ? `${c.no_need} 次本人说不用回` : "", c.self ? `${c.self} 次本人自己回了` : ""].filter(Boolean).join("、");
  const line = (label: string, c: Awaited<ReturnType<typeof count>>) =>
    c.n ? `${label}近 60 天找过本人 ${c.n} 次：本人自己回了 ${c.own ?? 0} 次，没回 ${c.silent ?? 0} 次${(c.sent ?? 0) + (c.dropped ?? 0) ? `；拟好的回复发了 ${c.sent ?? 0} 次、没发 ${c.dropped ?? 0} 次${why(c) ? `（其中 ${why(c)}）` : ""}` : ""}。` : "";
  return [to.askerId ? line(`${to.askerName} `, await count("asker_id = ?", to.askerId)) : "", to.chatKind === "group" ? line("这个群里", await count("chat_id = ?", to.chatId)) : ""].filter(Boolean).join("\n");
}

/** For the handler: how the owner answers, from their own replies and what they did with earlier drafts. Empty when there is nothing yet. */
export async function replyHabits(app: App, userId: string, to: { askerId: string | null; chatId: string; text?: string }) {
  await settleSamples(app);
  const lines = (await nearest(app, userId, to, 10)).map(outcome).filter(Boolean);
  if (!lines.length) return "";
  const since = new Date(Date.now() - RECENT_MS).toISOString();
  const d = (await one<{ n: number; sent: number; edited: number; dropped: number; preempted: number }>(app.db,
    `select count(*) n, sum(decision = 'sent') sent, sum(decision = 'edited') edited, sum(decision = 'dropped') dropped, sum(decision = 'preempted') preempted
       from reply_samples where user_id = ? and created_at > ? and ${MESSAGES} and decision in ('sent', 'edited', 'dropped', 'preempted')`, userId, since))!;
  const why = (await all<{ reason: string; n: number }>(app.db, `select reason, count(*) n from reply_samples where user_id = ? and created_at > ? and ${MESSAGES} and decision = 'dropped' and reason is not null group by reason order by n desc`, userId, since))
    .map((r) => `${reasonLabel(r.reason)} ${r.n}`).join("、");
  const len = await typicalReplyLength(app, userId);
  return [
    ...(len ? [`本人自己的回复通常 ${len} 字左右。`] : []),
    ...(d.n ? [`近 60 天你拟的回复 ${d.n} 条：照发 ${d.sent ?? 0}、改后发 ${d.edited ?? 0}、没发 ${d.dropped ?? 0}${why ? `（${why}）` : ""}${d.preempted ? `，还有 ${d.preempted} 条没等草稿到本人就自己回了` : ""}。`] : []),
    ...lines.map((l) => `- ${l}`),
  ].join("\n");
}

/** Counts for the settings page: what happened to the drafts lately. */
export async function replyStats(app: App, userId: string) {
  await settleSamples(app);
  const since = new Date(Date.now() - RECENT_MS).toISOString();
  const d = (await one<{ n: number; drafts: number; sent: number; edited: number; dropped: number; preempted: number; own: number; silent: number }>(app.db,
    `select count(*) n, sum(draft is not null) drafts, sum(decision = 'sent') sent, sum(decision = 'edited') edited, sum(decision = 'dropped') dropped, sum(decision = 'preempted') preempted,
            sum(owner_reply is not null) own, sum(owner_reply is null and settled_at is not null and coalesce(decision, '') not in ('sent', 'edited', 'auto')) silent
       from reply_samples where user_id = ? and created_at > ? and ${MESSAGES}`, userId, since))!;
  const reasons = Object.fromEntries((await all<{ reason: string; n: number }>(app.db, `select reason, count(*) n from reply_samples where user_id = ? and created_at > ? and ${MESSAGES} and decision = 'dropped' and reason is not null group by reason`, userId, since)).map((r) => [r.reason, r.n]));
  return { days: 60, samples: d.n, drafts: d.drafts ?? 0, sent: d.sent ?? 0, edited: d.edited ?? 0, dropped: d.dropped ?? 0, preempted: d.preempted ?? 0, ownReplies: d.own ?? 0, noReply: d.silent ?? 0, reasons, typicalLength: await typicalReplyLength(app, userId) };
}
