import type { App } from "../../core/app.ts";
import { audit, isOwner } from "../../kernel/identity/permissions.ts";
import { runUser } from "../../kernel/identity/run-subjects.ts";
import { mentionSettings } from "../../kernel/runs/mention-settings.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { now } from "../../core/util.ts";
import { registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
import { askToSendDirectly, countFrom, inARow, startOver } from "../../kernel/asks/send-ladder.ts";
import { mentionChannel, type MentionChannel, type MentionInfo } from "./channel.ts";
import { REFUSALS } from "./reply-learn.ts";

/**
 * Answering the people who look for the owner has three rungs per kind of chat (`mentions.reply`:
 * off, draft, auto). Like a tool's approval (agents/approval-ladder.ts) a rung goes up only on the
 * owner's word and comes down by itself:
 *
 * - up: once the owner has sent `mentions.reply.promoteAfter` drafts in a row for that kind of chat
 *   exactly as they were drafted, the host asks — once, and not again within a month — whether such
 *   replies may go out by themselves. Saying yes is the same standing permission as choosing 自动 in
 *   settings: it still applies only where the triage finds the reply needs no decision of the owner's.
 *   A draft the owner changed or did not send starts the count again.
 * - down: the owner dislikes the reminder that told them what was sent on their behalf. That kind of
 *   chat goes back to drafts at once, and the count starts again.
 * - a rest from drafts: on drafts, the owner turned down the last `REST_AFTER` drafts for that kind of
 *   chat in a row — answered there themselves (before the draft reached them, or while its card waited)
 *   or said no reply was needed. Then for `REST_DAYS` no draft is made there: someone looking for them
 *   gets only the reminder the triage calls for. The setting stays 草稿; the rest ends by itself, or at
 *   once when the owner says 还是继续拟 on the card that announced it. A draft the owner sent, changed,
 *   or turned down for another reason (结论不对, 内容不合适, …: a reply was wanted, a better one) breaks
 *   the count.
 *
 * The host only counts and asks (kernel/asks/send-ladder.ts, shared with the team's posts); what to reply stays the
 * handler's, whether to send stays the owner's.
 *
 * Each person has their own ladder: the counts, the question and the rest are of whoever was looked for.
 */
type Kind = "p2p" | "group";

/** The owner's keys are the ones kept before others had theirs. */
const whose = async (app: App, userId: string) => (await isOwner(app, userId) ? "" : `:${userId}`);
const keysOf = async (app: App, userId: string, channel: string, kind: Kind) => ({ asked: `reply_promote:${channel}:${kind}${await whose(app, userId)}`, reset: `reply_streak_reset:${channel}:${kind}${await whose(app, userId)}` });
const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;
const setKv = (app: App, key: string, value: string) => run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", key, value);
/** Where a person changes their own: the owner's page, or a member's account page. */
export const settingsPlace = async (app: App, userId: string) => (await isOwner(app, userId) ? "设置 → 代你回复 → 有人找你" : "我的账号 → 有人找你");
export const settingsLink = async (app: App, userId: string) => (await isOwner(app, userId) ? "#/settings?card=mentions" : "#/account?card=mentions");
const kindLabel = (kind: Kind) => (kind === "p2p" ? "私聊里找你的人" : "群里找你的人");

/**
 * Drafts turned down in a row before drafting rests for a kind of chat. From the samples of 2026-11-16 to
 * 12-02 (75 drafts; 7 sent, the rest answered by the owner themselves or not sent as not needed): runs of
 * ten and more refusals were common, a sent draft came about once in ten. Five in a row is then rare for a
 * kind of chat whose drafts the owner does use (one in two sent: 1 in 32), and quick for one where they do not.
 */
export const REST_AFTER = 5;
/** How long drafting rests; a rest that ends and is turned down again rests again. */
export const REST_DAYS = 7;
const restKey = async (app: App, userId: string, channel: string, kind: Kind) => `reply_rest:${channel}:${kind}${await whose(app, userId)}`;
export type ReplyRest = { since: string; until: string; why: string };

/** The rest from drafts for this kind of chat now in force, or null (an ended one is cleared). */
export async function replyRest(app: App, userId: string, channel: string | undefined, kind: Kind): Promise<ReplyRest | null> {
  const id = channel ?? "lark";
  return withinTx(app.db, async () => {
    const raw = await kv(app, await restKey(app, userId, id, kind));
    if (!raw) return null;
    let r: ReplyRest | null = null;
    try {
      r = JSON.parse(raw) as ReplyRest;
    } catch { /* cleared below */ }
    if (r && Date.parse(r.until) > Date.now()) return r;
    await run(app.db, "delete from kv where key = ?", await restKey(app, userId, id, kind));
    // The count starts again from the end of the rest.
    if (r) await startOver(app, await keysOf(app, userId, id, kind), r.until);
    return null;
  });
}

/** The drafts for this kind of chat turned down in a row lately (answered by the owner, or not needed), back to the first one that was not. */
export async function refusalStreak(app: App, userId: string, channel: string, kind: Kind): Promise<number> {
  const rows = await all<{ decision: string; reason: string | null }>(
    app.db,
    "select decision, reason from reply_samples where user_id = ? and channel = ? and chat_kind = ? and decision in ('sent', 'edited', 'dropped', 'preempted', 'auto') and decided_at > ? order by decided_at desc limit 100",
    userId, channel, kind, await countFrom(app, await keysOf(app, userId, channel, kind)),
  );
  // A plain 不发 from an old card (no reason) counts as not needed: the new card's default.
  return inARow(rows, (r) => r.decision === "preempted" || (r.decision === "dropped" && (!r.reason || REFUSALS.includes(r.reason))));
}

const kindPlace = (kind: Kind) => (kind === "p2p" ? "私聊里找你的消息" : "群里找你的消息");

/**
 * After a draft was turned down (by the owner on its card, or by their answering there themselves): what
 * this does from now on, in a sentence for the card; and when it makes the `REST_AFTER`th in a row on
 * drafts, the rest begins (`rested`, the first time it is said).
 */
export async function afterRefusal(app: App, userId: string, channelId: string | undefined, kind: Kind): Promise<{ line: string; rested: ReplyRest | null; left: number }> {
  let channel: MentionChannel;
  try {
    channel = mentionChannel(channelId);
  } catch {
    return { line: "", rested: null, left: 0 };
  }
  if (await channel.reply?.mode(app, userId, kind) !== "draft") return { line: "", rested: null, left: 0 };
  const already = await replyRest(app, userId, channel.id, kind);
  if (already) return { line: `${kindPlace(kind)}已经先不拟回复了，到 ${day(app, already.until)} 再试`, rested: null, left: 0 };
  const n = await refusalStreak(app, userId, channel.id, kind);
  if (n < REST_AFTER) {
    const left = REST_AFTER - n;
    return { line: `给${kindPlace(kind)}拟的回复${n > 1 ? `已经连续 ${n} 次` : "这次"}没用上，再有 ${left} 次就先停 ${REST_DAYS} 天不拟，只提醒你`, rested: null, left };
  }
  const rest: ReplyRest = { since: now(), until: new Date(Date.now() + REST_DAYS * 86400_000).toISOString(), why: `最近 ${n} 条给${kindPlace(kind)}拟的回复都没用上（你自己回了或说不用回）` };
  await setKv(app, await restKey(app, userId, channel.id, kind), JSON.stringify(rest));
  await audit(app, userId, "mention-reply.rest", `${channel.id}:${kind}`, { until: rest.until, streak: n });
  return { line: `${rest.why}：${REST_DAYS} 天内${kindPlace(kind)}不再拟回复，只提醒你，${day(app, rest.until)} 再试`, rested: rest, left: 0 };
}

/**
 * A draft the owner made moot by answering there before it reached them (no card to say it on): counts
 * like one they turned down; a rest that begins with it is said in the reminder that goes instead.
 * Returns that sentence, or "".
 */
export async function afterPreempted(app: App, userId: string, channelId: string | undefined, kind: Kind): Promise<string> {
  try {
    const r = await afterRefusal(app, userId, channelId, kind);
    return r.rested ? `${r.line}。要照常拟，在 ${await settingsPlace(app, userId)} 点“还是继续拟”` : "";
  } catch (e) {
    console.warn(`[omem] 回复阶梯：${(e as Error).message}`);
    return "";
  }
}

/** The owner wants drafts again for this kind of chat (还是继续拟): the rest ends and the count starts again. */
export async function endReplyRest(app: App, userId: string, channelId: string | undefined, kind: Kind): Promise<boolean> {
  const id = channelId ?? "lark";
  if (!await kv(app, await restKey(app, userId, id, kind))) return false;
  await run(app.db, "delete from kv where key = ?", await restKey(app, userId, id, kind));
  await startOver(app, await keysOf(app, userId, id, kind));
  await audit(app, userId, "mention-reply.rest-end", `${id}:${kind}`, {});
  return true;
}

/** The rests in force, for the settings page. */
export async function replyRests(app: App, userId: string, channel = "lark"): Promise<Partial<Record<Kind, ReplyRest>>> {
  const out: Partial<Record<Kind, ReplyRest>> = {};
  for (const kind of ["group", "p2p"] as const) {
    const r = await replyRest(app, userId, channel, kind);
    if (r) out[kind] = r;
  }
  return out;
}

function day(app: App, iso: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: app.config.timezone, month: "numeric", day: "numeric" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.month} 月 ${p.day} 日`;
}

/** How many of the latest drafts for this kind of chat the owner sent unchanged, back to the first one changed or not sent. */
export async function draftStreak(app: App, userId: string, channel: string, kind: Kind): Promise<number> {
  const rows = await all<{ decision: string }>(
    app.db,
    "select decision from reply_samples where user_id = ? and channel = ? and chat_kind = ? and decision in ('sent', 'edited', 'dropped', 'preempted') and decided_at > ? order by decided_at desc limit 100",
    userId, channel, kind, await countFrom(app, await keysOf(app, userId, channel, kind)),
  );
  return inARow(rows, (r) => r.decision === "sent");
}

/**
 * After the owner sent a draft as it was: when the streak has reached `promoteAfter` and this kind of
 * chat is on drafts, ask once whether such replies may go out by themselves. Returns the question, or null.
 */
export async function suggestReplyPromotion(app: App, userId: string, channelId: string | undefined, kind: Kind): Promise<Ask | null> {
  const after = (await mentionSettings(app, userId)).reply.promoteAfter ?? 10;
  let channel: MentionChannel;
  try {
    channel = mentionChannel(channelId);
  } catch {
    return null;
  }
  if (!channel.reply?.setMode || await channel.reply.mode(app, userId, kind) !== "draft") return null;
  return askToSendDirectly(app, await keysOf(app, userId, channel.id, kind), after, () => draftStreak(app, userId, channel.id, kind), () => ({
    decision: { action: "identity.use", ownerId: userId },
    runId: null,
    conversationId: null,
    question: `最近 ${after} 次给${kindLabel(kind)}拟的回复，你都原样发了。以后这类回复在不用你拍板时直接发、发完告诉你回了什么，还是继续每次先给你看？（涉及承诺、排期、审批和你的意见的，仍然先给你看。）`,
    options: [{ label: "直接发，发完告诉我" }, { label: "继续先给我看" }],
    allowText: false,
    context: { handler: "reply-promote", channel: channel.id, kind },
  }));
}

async function promoteReply(app: App, ask: Ask, context: Record<string, unknown>) {
  const kind = context.kind === "p2p" || context.kind === "group" ? context.kind : null;
  // Only their own answer gives a standing permission, and only for themselves.
  const { userId } = ask;
  if (!kind || ask.choice !== 0 || ask.answeredBy !== userId) return;
  let channel: MentionChannel;
  try {
    channel = mentionChannel(typeof context.channel === "string" ? context.channel : undefined);
  } catch {
    return;
  }
  if (!channel.reply?.setMode || await channel.reply.mode(app, userId, kind) !== "draft") return;
  await channel.reply.setMode(app, userId, kind, "auto");
  await audit(app, userId, "mention-reply.promote", `${channel.id}:${kind}`, { askId: ask.id });
  return `以后给${kindLabel(kind)}的回复，不用你拍板的直接发、发完告诉你；要改回在 ${await settingsPlace(app, userId)}`;
}

// The two callbacks share this answer's context. Keep the receipt out of the card until it closes,
// just as for members, whose promotion still runs entirely after the answer.
registerAskHandler("reply-promote", async (app, ask, context) => {
  const result = await isOwner(app, ask.userId) ? context.replyPromotionResult : await promoteReply(app, ask, context);
  if (typeof result === "string") await run(app.db, "update asks set result = ? where id = ?", result, ask.id);
}, undefined, undefined, async (app, ask, context) => {
  // The answerer and pending state have been rechecked. A failed save leaves this ask open for retry.
  if (await isOwner(app, ask.userId)) context.replyPromotionResult = await promoteReply(app, ask, context);
  return undefined;
});

/**
 * The owner disliked a reminder. When that reminder is a handling's that answered the asker by itself,
 * that kind of chat goes back to drafts. Returns what was changed (for the note to the owner), or null
 * when the reminder is not such a one or the setting is no longer 自动.
 */
export async function demoteReplyFor(app: App, runId: string | null | undefined): Promise<{ kind: Kind; who: string } | null> {
  if (!runId) return null;
  const r = await one<{ input: string; output: string | null }>(app.db, "select input, output from runs where id = ? and kind = 'agent'", runId);
  if (!r) return null;
  const m = (JSON.parse(r.input) as { mention?: MentionInfo }).mention;
  const replied = (JSON.parse(r.output ?? "{}") as { mentionReply?: { by?: string; via?: string; ok?: boolean } }).mentionReply;
  if (!m || replied?.by !== "auto" || !replied.via || replied.ok === false) return null;
  let channel: MentionChannel;
  try {
    channel = mentionChannel(m.channel);
  } catch {
    return null;
  }
  const userId = await runUser(app, runId);
  if (!channel.reply?.setMode || await channel.reply.mode(app, userId, m.chatKind) !== "auto") return null;
  await channel.reply.setMode(app, userId, m.chatKind, "draft");
  await startOver(app, await keysOf(app, userId, channel.id, m.chatKind));
  await audit(app, userId, "mention-reply.demote", `${channel.id}:${m.chatKind}`, { runId });
  return { kind: m.chatKind, who: m.senderName };
}

/** For the note to the owner after a demotion. */
export const demotedText = async (app: App, userId: string, d: { kind: Kind; who: string }) =>
  `你对替你回复 ${d.who} 的那条表示了不满意，以后给${kindLabel(d.kind)}的回复先给你看草稿，你点了才发。要改回直接发，在 ${await settingsPlace(app, userId)}。`;

