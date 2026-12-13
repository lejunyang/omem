import type { App } from "../../core/app.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { all, one, run } from "../../core/db.ts";
import { OWNER } from "../../core/users.ts";
import { now } from "../../core/util.ts";
import { createAsk, registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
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
 * The host only counts and asks; what to reply stays the handler's, whether to send stays the owner's.
 */
type Kind = "p2p" | "group";

const STREAK_DAYS = 60;
const ASK_AGAIN_DAYS = 30;
const askedKey = (channel: string, kind: Kind) => `reply_promote:${channel}:${kind}`;
const resetKey = (channel: string, kind: Kind) => `reply_streak_reset:${channel}:${kind}`;
const kv = (app: App, key: string) => one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value;
const setKv = (app: App, key: string, value: string) => run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", key, value);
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
const restKey = (channel: string, kind: Kind) => `reply_rest:${channel}:${kind}`;
export type ReplyRest = { since: string; until: string; why: string };

/** The rest from drafts for this kind of chat now in force, or null (an ended one is cleared). */
export function replyRest(app: App, channel: string | undefined, kind: Kind): ReplyRest | null {
  const id = channel ?? "lark";
  const raw = kv(app, restKey(id, kind));
  if (!raw) return null;
  let r: ReplyRest | null = null;
  try {
    r = JSON.parse(raw) as ReplyRest;
  } catch { /* cleared below */ }
  if (r && Date.parse(r.until) > Date.now()) return r;
  run(app.db, "delete from kv where key = ?", restKey(id, kind));
  // The count starts again from the end of the rest.
  if (r) setKv(app, resetKey(id, kind), r.until);
  return null;
}

/** The drafts for this kind of chat turned down in a row lately (answered by the owner, or not needed), back to the first one that was not. */
export function refusalStreak(app: App, channel: string, kind: Kind): number {
  const window = new Date(Date.now() - STREAK_DAYS * 86400_000).toISOString();
  const reset = kv(app, resetKey(channel, kind));
  const since = reset && reset > window ? reset : window;
  const rows = all<{ decision: string; reason: string | null }>(
    app.db,
    "select decision, reason from reply_samples where channel = ? and chat_kind = ? and decision in ('sent', 'edited', 'dropped', 'preempted', 'auto') and decided_at > ? order by decided_at desc limit 100",
    channel, kind, since,
  );
  let n = 0;
  for (const r of rows) {
    // A plain 不发 from an old card (no reason) counts as not needed: the new card's default.
    if (!(r.decision === "preempted" || (r.decision === "dropped" && (!r.reason || REFUSALS.includes(r.reason))))) break;
    n++;
  }
  return n;
}

const kindPlace = (kind: Kind) => (kind === "p2p" ? "私聊里找你的消息" : "群里找你的消息");

/**
 * After a draft was turned down (by the owner on its card, or by their answering there themselves): what
 * this does from now on, in a sentence for the card; and when it makes the `REST_AFTER`th in a row on
 * drafts, the rest begins (`rested`, the first time it is said).
 */
export function afterRefusal(app: App, channelId: string | undefined, kind: Kind): { line: string; rested: ReplyRest | null; left: number } {
  let channel: MentionChannel;
  try {
    channel = mentionChannel(channelId);
  } catch {
    return { line: "", rested: null, left: 0 };
  }
  if (channel.reply?.mode(app, kind) !== "draft") return { line: "", rested: null, left: 0 };
  const already = replyRest(app, channel.id, kind);
  if (already) return { line: `${kindPlace(kind)}已经先不拟回复了，到 ${day(app, already.until)} 再试`, rested: null, left: 0 };
  const n = refusalStreak(app, channel.id, kind);
  if (n < REST_AFTER) {
    const left = REST_AFTER - n;
    return { line: `给${kindPlace(kind)}拟的回复${n > 1 ? `已经连续 ${n} 次` : "这次"}没用上，再有 ${left} 次就先停 ${REST_DAYS} 天不拟，只提醒你`, rested: null, left };
  }
  const rest: ReplyRest = { since: now(), until: new Date(Date.now() + REST_DAYS * 86400_000).toISOString(), why: `最近 ${n} 条给${kindPlace(kind)}拟的回复都没用上（你自己回了或说不用回）` };
  setKv(app, restKey(channel.id, kind), JSON.stringify(rest));
  audit(app, OWNER, "mention-reply.rest", `${channel.id}:${kind}`, { until: rest.until, streak: n });
  return { line: `${rest.why}：${REST_DAYS} 天内${kindPlace(kind)}不再拟回复，只提醒你，${day(app, rest.until)} 再试`, rested: rest, left: 0 };
}

/**
 * A draft the owner made moot by answering there before it reached them (no card to say it on): counts
 * like one they turned down; a rest that begins with it is said in the reminder that goes instead.
 * Returns that sentence, or "".
 */
export function afterPreempted(app: App, channelId: string | undefined, kind: Kind): string {
  try {
    const r = afterRefusal(app, channelId, kind);
    return r.rested ? `${r.line}。要照常拟，在 设置 → 代你回复 → 有人找你 点“还是继续拟”` : "";
  } catch (e) {
    console.warn(`[omem] 回复阶梯：${(e as Error).message}`);
    return "";
  }
}

/** The owner wants drafts again for this kind of chat (还是继续拟): the rest ends and the count starts again. */
export function endReplyRest(app: App, channelId: string | undefined, kind: Kind): boolean {
  const id = channelId ?? "lark";
  if (!kv(app, restKey(id, kind))) return false;
  run(app.db, "delete from kv where key = ?", restKey(id, kind));
  setKv(app, resetKey(id, kind), now());
  audit(app, OWNER, "mention-reply.rest-end", `${id}:${kind}`, {});
  return true;
}

/** The rests in force, for the settings page. */
export function replyRests(app: App, channel = "lark"): Partial<Record<Kind, ReplyRest>> {
  const out: Partial<Record<Kind, ReplyRest>> = {};
  for (const kind of ["group", "p2p"] as const) {
    const r = replyRest(app, channel, kind);
    if (r) out[kind] = r;
  }
  return out;
}

function day(app: App, iso: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: app.config.timezone, month: "numeric", day: "numeric" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.month} 月 ${p.day} 日`;
}

/** How many of the latest drafts for this kind of chat the owner sent unchanged, back to the first one changed or not sent. */
export function draftStreak(app: App, channel: string, kind: Kind): number {
  const window = new Date(Date.now() - STREAK_DAYS * 86400_000).toISOString();
  const reset = kv(app, resetKey(channel, kind));
  const since = reset && reset > window ? reset : window;
  const rows = all<{ decision: string }>(
    app.db,
    "select decision from reply_samples where channel = ? and chat_kind = ? and decision in ('sent', 'edited', 'dropped', 'preempted') and decided_at > ? order by decided_at desc limit 100",
    channel, kind, since,
  );
  let n = 0;
  for (const r of rows) {
    if (r.decision !== "sent") break;
    n++;
  }
  return n;
}

/**
 * After the owner sent a draft as it was: when the streak has reached `promoteAfter` and this kind of
 * chat is on drafts, ask once whether such replies may go out by themselves. Returns the question, or null.
 */
export function suggestReplyPromotion(app: App, channelId: string | undefined, kind: Kind): Ask | null {
  const after = app.config.mentions.reply.promoteAfter ?? 10;
  if (!after) return null;
  let channel: MentionChannel;
  try {
    channel = mentionChannel(channelId);
  } catch {
    return null;
  }
  if (!channel.reply?.setMode || channel.reply.mode(app, kind) !== "draft") return null;
  if (draftStreak(app, channel.id, kind) < after) return null;
  const last = Date.parse(kv(app, askedKey(channel.id, kind)) ?? "");
  if (Number.isFinite(last) && Date.now() - last < ASK_AGAIN_DAYS * 86400_000) return null;
  setKv(app, askedKey(channel.id, kind), now());
  return createAsk(app, {
    decision: { action: "identity.use", ownerId: OWNER },
    runId: null,
    conversationId: null,
    question: `最近 ${after} 次给${kindLabel(kind)}拟的回复，你都原样发了。以后这类回复在不用你拍板时直接发、发完告诉你回了什么，还是继续每次先给你看？（涉及承诺、排期、审批和你的意见的，仍然先给你看。）`,
    options: [{ label: "直接发，发完告诉我" }, { label: "继续先给我看" }],
    allowText: false,
    context: { handler: "reply-promote", channel: channel.id, kind },
  });
}

registerAskHandler("reply-promote", async (app, ask, context) => {
  const kind = context.kind === "p2p" || context.kind === "group" ? context.kind : null;
  // Only the owner's own answer gives a standing permission.
  if (!kind || ask.choice !== 0 || ask.userId !== OWNER || ask.answeredBy !== OWNER) return;
  let channel: MentionChannel;
  try {
    channel = mentionChannel(typeof context.channel === "string" ? context.channel : undefined);
  } catch {
    return;
  }
  if (!channel.reply?.setMode || channel.reply.mode(app, kind) !== "draft") return;
  channel.reply.setMode(app, kind, "auto");
  audit(app, OWNER, "mention-reply.promote", `${channel.id}:${kind}`, { askId: ask.id });
  run(app.db, "update asks set result = ? where id = ?", `以后给${kindLabel(kind)}的回复，不用你拍板的直接发、发完告诉你；要改回在 设置 → 代你回复 → 有人找你`, ask.id);
});

/**
 * The owner disliked a reminder. When that reminder is a handling's that answered the asker by itself,
 * that kind of chat goes back to drafts. Returns what was changed (for the note to the owner), or null
 * when the reminder is not such a one or the setting is no longer 自动.
 */
export function demoteReplyFor(app: App, runId: string | null | undefined): { kind: Kind; who: string } | null {
  if (!runId) return null;
  const r = one<{ input: string; output: string | null }>(app.db, "select input, output from runs where id = ? and kind = 'agent'", runId);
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
  if (!channel.reply?.setMode || channel.reply.mode(app, m.chatKind) !== "auto") return null;
  channel.reply.setMode(app, m.chatKind, "draft");
  setKv(app, resetKey(channel.id, m.chatKind), now());
  audit(app, OWNER, "mention-reply.demote", `${channel.id}:${m.chatKind}`, { runId });
  return { kind: m.chatKind, who: m.senderName };
}

/** For the note to the owner after a demotion. */
export const demotedText = (d: { kind: Kind; who: string }) =>
  `你对替你回复 ${d.who} 的那条表示了不满意，以后给${kindLabel(d.kind)}的回复先给你看草稿，你点了才发。要改回直接发，在 设置 → 代你回复 → 有人找你。`;

