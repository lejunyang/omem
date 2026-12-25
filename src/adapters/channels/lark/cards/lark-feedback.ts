import { pairAnswerSent } from "../../../../loops/chat/pair/pair-scout.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, dbAfter } from "../../../../core/db.ts";
import { json, now, sha256, truncate } from "../../../../core/util.ts";
import { visibleRuns, type RunAudience } from "../../../../kernel/identity/run-scope.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { notificationForReaction, queueNegativeNotification } from "../../../../kernel/asks/notify-reactions.ts";
import { noteReply } from "../../../../loops/chat/reply-outcomes.ts";
import { aiLine } from "../../../../kernel/agent/ai/model-names.ts";
import { messageFeedback } from "../../../../kernel/channels/message-feedback.ts";
import { openIdsOf } from "../../../../kernel/identity/chat-readers.ts";
import { mentionSettings } from "../../../../kernel/runs/mention-settings.ts";
import { findUser } from "../../../../core/users.ts";
import { capturedUser } from "../auth/lark-readers-sync.ts";
import { channelOfBot } from "../bot-context.ts";
import { insertLarkSent } from "./sent-rows.ts";

/**
 * Reactions as feedback. Every message omem's bots post is recorded in `lark_sent` (which run and
 * conversation it belongs to, and what it was: an answer, a notification, a card, a progress card),
 * so an emoji someone puts on it later finds the run that wrote it. Reactions arrive as bot events
 * (`im.message.reaction.created_v1` / `deleted_v1`, lark-bot.ts) and are kept in `feedback` with the
 * raw emoji_type and a polarity from `feedback.emoji`; removing one only fills `removed_at`.
 *
 * Everyone's reactions are kept: the owner's, registered users' (member), guests' — the statistics
 * show the owner's by default and the others apart. Reactions by apps (omem's own OnIt/DONE, other
 * bots) are ignored. Besides reactions on bot messages, the owner's reactions on other messages in
 * a bot's chats are kept too (`on_bot = 0`), so the notification gate knows the owner already
 * answered a message with an emoji without asking lark-cli.
 */
export type SentPurpose = "answer" | "notification" | "card" | "ephemeral" | "progress";
export type Polarity = "positive" | "negative" | "ack" | "neutral";
export type ActorKind = "owner" | "member" | "guest" | "bot";

/** What a bot just posted. Run and conversation may be filled in later (`markLarkSent`). */
export type SentRecord = { messageId: string; chatId?: string | null; runId?: string | null; conversationId?: string | null; purpose: SentPurpose; bot: string };

export async function recordLarkSent(app: App, s: SentRecord) {
  if (!s.messageId) return;
  const conversationId = await insertLarkSent(app, s);
  if (s.purpose === "answer" && s.runId) {
    await noteReply(app, { runId: s.runId, channel: "lark", chatId: s.chatId, conversationId, messageId: s.messageId });
    pairAnswerSent(app, s.runId, conversationId, s.messageId);
  }
}

/** Later knowledge about a sent message: the progress card that became the answer, the run behind it. */
export async function markLarkSent(app: App, messageId: string | null | undefined, patch: { purpose?: SentPurpose; runId?: string | null; conversationId?: string | null; chatId?: string | null; bot?: string }) {
  if (!messageId) return;
  const cur = await one<{ purpose: SentPurpose; bot: string }>(app.db, "select purpose, bot from lark_sent where message_id = ?", messageId);
  await recordLarkSent(app, { messageId, chatId: patch.chatId, runId: patch.runId, conversationId: patch.conversationId, purpose: patch.purpose ?? cur?.purpose ?? "answer", bot: patch.bot ?? cur?.bot ?? "main" });
  // Reactions that came before the run was known.
  if (patch.runId) await run(app.db, "update feedback set run_id = ? where message_id = ? and run_id is null", patch.runId, messageId);
}

export function polarityOf(app: App, emoji: string): Polarity {
  const e = emoji.toLowerCase();
  const m = app.config.feedback.emoji;
  const has = (list: string[]) => list.some((x) => x.toLowerCase() === e);
  if (has(m.negative)) return "negative";
  if (has(m.positive)) return "positive";
  if (has(m.ack)) return "ack";
  return "neutral";
}

/**
 * What Feishu actually sends, kept for checking the field names (the first few events of each kind,
 * cut to 4 000 characters, in kv `lark_reaction_samples`). Read it with
 * `select value from kv where key = 'lark_reaction_samples'`.
 */
async function sample(app: App, kind: string, value: unknown) {
  try {
    const all_ = json<Record<string, { at: string; value: string }[]>>((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_reaction_samples'"))?.value, {});
    const list = all_[kind] ?? [];
    if (list.length >= 3) return;
    list.push({ at: now(), value: JSON.stringify(value).slice(0, 4000) });
    all_[kind] = list;
    await run(app.db, "insert into kv(key,value) values('lark_reaction_samples', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(all_));
  } catch {}
}

export type ReactionEvent = {
  message_id?: string;
  reaction_type?: { emoji_type?: string };
  operator_type?: string;
  user_id?: { open_id?: string; user_id?: string; union_id?: string };
  action_time?: string | number;
};

/** Who reacted, as the bot's app sees them (resolved by lark-bot.ts: owner, registered user, or nobody known). */
export type ReactionActor = (ids: { open_id?: string; user_id?: string }) => "owner" | "member" | "guest" | Promise<"owner" | "member" | "guest">;

function atOf(t: string | number | undefined) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return now();
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

export function feedbackId(channel: string, messageId: string, actor: string, emoji: string) {
  return `fb_${sha256(`${channel}|${messageId}|${actor}|${emoji}`).slice(0, 24)}`;
}

/** One reaction event for bot `bot`. Returns what was stored, or why not. */
export async function onLarkReaction(app: App, bot: string, d: ReactionEvent, kind: "created" | "deleted", actorOf: ReactionActor, postedByBot: (messageId: string) => boolean = () => false) {
  await sample(app, kind, d);
  const messageId = d.message_id;
  const emoji = d.reaction_type?.emoji_type;
  if (!messageId || !emoji) return { skipped: "no message or emoji" };
  if (d.operator_type && d.operator_type !== "user") return { skipped: "app" };
  const ids = d.user_id ?? {};
  const whoever = ids.user_id || ids.union_id || ids.open_id;
  if (!whoever) return { skipped: "no operator" };
  const sent = await one<{ run_id: string | null }>(app.db, "select run_id from lark_sent where message_id = ?", messageId);
  const onBot = !!sent || postedByBot(messageId);
  const actorKind = await actorOf({ open_id: ids.open_id, user_id: ids.user_id });
  // On other people's messages only the reactions of those who are told less for them matter: the owner's (the notification
  // gate reads them), and a member's with 有人找你 on, kept under the id they are known by here (memberReacted).
  const member = !onBot && actorKind === "member" ? await capturedUser(app, ids.open_id ?? null) : null;
  if (!onBot && actorKind !== "owner" && !(member && (await mentionSettings(app, member)).enabled)) return { skipped: "not a bot message" };
  const actor = member ? ids.open_id! : whoever;
  const id = feedbackId("lark", messageId, actor, emoji);
  if (kind === "deleted") {
    await run(app.db, "update feedback set removed_at = ? where id = ? and removed_at is null", atOf(d.action_time), id);
    return { id, removed: true };
  }
  const polarity = polarityOf(app, emoji);
  await run(
    app.db,
    `insert into feedback(id, channel, message_id, run_id, bot, on_bot, actor_id, actor_kind, emoji, polarity, at, removed_at) values(?,?,?,?,?,?,?,?,?,?,?,null)
     on conflict(id) do update set removed_at = null, at = excluded.at, polarity = excluded.polarity, run_id = coalesce(feedback.run_id, excluded.run_id)`,
    id,
    "lark",
    messageId,
    sent?.run_id ?? null,
    bot,
    onBot ? 1 : 0,
    actor,
    actorKind,
    emoji,
    polarity,
    atOf(d.action_time),
  );
  if (onBot && polarity === "negative") await messageFeedback(app, { channel: channelOfBot(bot), messageId, what: "disliked", by: actorKind === "owner" ? (await hostAccount(app)).userId : null });
  if (actorKind === "member" && onBot && polarity === "negative") {
    const by = await capturedUser(app, ids.open_id ?? null);
    const notificationId = by && await notificationForReaction(app, by, messageId);
    if (notificationId) await queueNegativeNotification(app, notificationId);
  }
  if (actorKind === "owner" && polarity === "negative") {
    const notificationId = await notificationForReaction(app, (await hostAccount(app)).userId, messageId);
    if (notificationId) await queueNegativeNotification(app, notificationId);
    // A reply a watched group's handler posted by itself: that group goes back to drafts.
    if (onBot) void import("../../../../loops/intake/watch-trial.ts").then((t) => dbAfter(() => t.dislikedWatchReply(app, messageId))).catch((e) => console.warn(`[omem] 盯群回复负反馈处理失败：${(e as Error).message}`));
  }
  return { id, polarity, actorKind, onBot };
}

/** The emoji types the owner has on a message right now, from the bot's events; null when none were seen. */
export async function ownerReactionsSeen(app: App, messageId: string): Promise<string[] | null> {
  const rows = await all<{ emoji: string }>(app.db, "select emoji from feedback where message_id = ? and actor_kind = 'owner' and removed_at is null", messageId);
  return rows.length ? rows.map((r) => r.emoji) : null;
}

/** Whether this member has an emoji on the message now (kept only while they have 有人找你 on). */
export async function memberReacted(app: App, userId: string, messageId: string) {
  const own = await openIdsOf(app, userId, (await findUser(app, userId))?.email);
  return (await all<{ actor_id: string }>(app.db, "select actor_id from feedback where message_id = ? and on_bot = 0 and actor_kind = 'member' and removed_at is null", messageId))
    .some((r) => own.includes(r.actor_id));
}

/** Reactions on what one run sent (for the coach's evidence). */
export async function runReactions(app: App, runId: string) {
  return all<{ emoji: string; polarity: Polarity; actor_kind: ActorKind; at: string; message_id: string }>(
    app.db,
    "select emoji, polarity, actor_kind, at, message_id from feedback where run_id = ? and on_bot = 1 and removed_at is null order by at",
    runId,
  );
}

export async function runReactionsText(app: App, runId: string) {
  const rows = await runReactions(app, runId);
  if (!rows.length) return "";
  const label: Record<Polarity, string> = { positive: "正面", negative: "负面", ack: "确认收到", neutral: "中性" };
  const who: Record<ActorKind, string> = { owner: "本人", member: "其他用户", guest: "访客", bot: "机器人" };
  return rows.map((r) => `${who[r.actor_kind]} ${r.emoji}（${label[r.polarity]}）`).join("、");
}

type Counts = { positive: number; negative: number; ack: number; neutral: number };
const zero = (): Counts => ({ positive: 0, negative: 0, ack: 0, neutral: 0 });
export type FeedbackRow = { key: string; owner: Counts; others: Counts; guests: Counts };

/** Which profile a run answers for: an agent spec, else its first built-in role, else its kind. */
export function runProfileName(r: { kind: string | null; roles: string | null; spec: string | null }) {
  if (r.spec) return r.spec;
  const role = (r.roles ?? "").split("|").find(Boolean);
  return role ?? r.kind ?? "（没有运行）";
}

export async function runModelLabel(ai: string | null) {
  const a = json<{ profile?: string; model?: string; effort?: string }>(ai, {});
  return await aiLine(a, " / ") || "未知";
}

/**
 * Reactions on bot messages in the last `days`, by profile (agent spec or built-in role) and by
 * model (`runs.ai`); the owner's, registered users' and guests' apart.
 */
export async function feedbackStats(app: App, days = 30, viewer?: RunAudience) {
  const visible = visibleRuns(viewer, "r");
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = await all<{ polarity: Polarity; actor_kind: ActorKind; kind: string | null; roles: string | null; spec: string | null; ai: string | null }>(
    app.db,
    `select f.polarity, f.actor_kind, r.kind, r.roles, json_extract(r.input, '$.spec') spec, r.ai
       from feedback f left join runs r on r.id = f.run_id
      where f.on_bot = 1 and f.removed_at is null and f.at > ? and f.actor_kind != 'bot' and ${visible.sql}`,
    since, ...visible.params,
  );
  const byProfile = new Map<string, FeedbackRow>();
  const byModel = new Map<string, FeedbackRow>();
  const total: FeedbackRow = { key: "全部", owner: zero(), others: zero(), guests: zero() };
  const add = (map: Map<string, FeedbackRow>, key: string, r: (typeof rows)[number]) => {
    const row = map.get(key) ?? { key, owner: zero(), others: zero(), guests: zero() };
    map.set(key, row);
    bump(row, r);
  };
  const bump = (row: FeedbackRow, r: (typeof rows)[number]) => {
    const bucket = r.actor_kind === "owner" ? row.owner : r.actor_kind === "member" ? row.others : row.guests;
    bucket[r.polarity]++;
  };
  for (const r of rows) {
    add(byProfile, runProfileName(r), r);
    if (r.kind) add(byModel, await runModelLabel(r.ai), r);
    bump(total, r);
  }
  const sort = (m: Map<string, FeedbackRow>) => [...m.values()].sort((a, b) => sum(b) - sum(a));
  const sum = (r: FeedbackRow) => Object.values(r.owner).reduce((a, b) => a + b, 0) + Object.values(r.others).reduce((a, b) => a + b, 0) + Object.values(r.guests).reduce((a, b) => a + b, 0);
  const lastEvent = (await one<{ at: string }>(app.db, "select max(at) at from feedback where on_bot = 1"))?.at ?? null;
  return { days, since, total, byProfile: sort(byProfile), byModel: sort(byModel), lastReactionAt: lastEvent, botMessages: (await one<{ n: number }>(app.db, "select count(*) n from lark_sent where at > ?", since))!.n };
}

/** Negative reactions since `since` (the dreamer's and the Memory page's shortcomings). */
export async function negativeReactions(app: App, since: string, limit = 12) {
  const { userId } = await hostAccount(app);
  return (await all<{ id: string; message_id: string; run_id: string | null; emoji: string; actor_kind: ActorKind; at: string; text: string | null; conversation_id: string | null }>(
    app.db,
    `select f.id, f.message_id, f.run_id, f.emoji, f.actor_kind, f.at,
            (select m.text from messages m where m.run_id = f.run_id and m.role = 'assistant' order by m.created_at desc limit 1) text,
            s.conversation_id
       from feedback f left join lark_sent s on s.message_id = f.message_id
       left join runs r on r.id=f.run_id
      where f.on_bot = 1 and f.removed_at is null and f.polarity = 'negative' and f.actor_kind != 'bot' and f.at > ? and coalesce(r.beneficiary_id,r.user_id,?)=?
      order by case f.actor_kind when 'owner' then 0 else 1 end, f.at desc limit ?`,
    since, userId, userId,
    limit,
  )).map((r) => ({ messageId: r.message_id, runId: r.run_id, emoji: r.emoji, actorKind: r.actor_kind, at: r.at, conversationId: r.conversation_id, answer: truncate((r.text ?? "").replace(/\s+/g, " "), 200) }));
}

export async function positiveReactionCount(app: App, since: string) {
  const { userId } = await hostAccount(app);
  return (await one<{ n: number }>(app.db,
    `select count(*) n from feedback f left join runs r on r.id=f.run_id
       where f.on_bot=1 and f.removed_at is null and f.polarity='positive' and f.actor_kind!='bot'
         and f.at>? and coalesce(r.beneficiary_id,r.user_id,?)=?`, since, userId, userId))!.n;
}

/**
 * Whether reaction events reach omem: bot messages exist but no reaction event (of anyone's, on
 * anything) arrived for `days`. A hint that the app does not subscribe to them, not proof.
 */
export async function reactionEventsQuiet(app: App, days = 7) {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const sent = (await one<{ n: number }>(app.db, "select count(*) n from lark_sent where at > ?", since))!.n;
  const seen = (await one<{ n: number }>(app.db, "select count(*) n from feedback where at > ? or removed_at > ?", since, since))!.n;
  const sampled = !!await one(app.db, "select 1 from kv where key = 'lark_reaction_samples'");
  return { days, botMessages: sent, reactions: seen, everReceived: sampled, quiet: sent >= 20 && seen === 0 };
}
