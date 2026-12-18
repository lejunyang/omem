import { moduleEnabled } from "../../kernel/modules/switch.ts";
import type { App } from "../../core/app.ts";
import { cancelAsk, createAsk, lapseAsk, registerAskAction, registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
import { summarizeAnswers, type UiField } from "../../kernel/asks/ui-blocks.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { runUser } from "../../kernel/identity/run-subjects.ts";
import { mentionChannel, mentionChannels, type MentionInfo } from "./channel.ts";
import { mentionOf } from "./mentions.ts";
import { DROP_REASONS, noteDecision, noteOwnerAnswered, ownerAnswered, reasonLabel, REFUSALS } from "./reply-learn.ts";
import { afterRefusal, endReplyRest, suggestReplyPromotion } from "./reply-ladder.ts";

// What a channel's reply (MentionChannel.reply) reads from this loop, in one place.
export { mentionOf } from "./mentions.ts";
export { mentionLinkList, mentionLinks, type MentionLinks } from "./mention-card.ts";
export { DROP_REASONS } from "./reply-learn.ts";
export type { MentionChannel, MentionInfo, Replied } from "./channel.ts";

/**
 * Answering the person who looked for the owner (docs/v2/loops/mentions.md “回复对方”; the tool and its
 * checks are mentions.ts replyToAsker): what does not depend on the channel. A draft is put before the
 * owner as a question only they can answer (handler `mention-reply`, kept off the web's list), who sends it or not; what they decide is what later drafts learn from (reply-learn.ts) and moves
 * the ladder (reply-ladder.ts); a draft turned down is audited here. How a reply goes out and what the
 * draft card looks like are the channel's (MentionChannel.reply; Feishu's is
 * src/adapters/channels/lark/messages/mention-reply.ts), and so is the audit of each reply sent.
 */

export const whereOf = (m: Pick<MentionInfo, "chatKind" | "senderName" | "chatName">) => (m.chatKind === "p2p" ? `和 ${m.senderName} 的私聊` : `群「${m.chatName}」`);

/** What the reminder said, kept on a card that carries the draft too (the decided card keeps it). */
export type DraftHead = { title: string; markdown: string };
export type DraftPayload = { runId: string; text: string; head?: DraftHead };
/** Who decided on a draft and when, as its card says it. */
export type Decided = { by: string; at: string; timeZone: string };
/** What a draft turned down does from now on, in a sentence (“记下了：…”), and whether it began a rest from drafts. */
export type DropEffect = { line: string; rested: boolean };
/** A draft card still waiting (MentionChannel.reply.drafts.waiting); `shown`: it reached the chat; `askId`: the question it answers (cards from before drafts were questions have none). */
export type OpenDraft = { id: string; runId: string; payload: DraftPayload; shown: boolean; askId?: string };

/** The handler of a draft's question; a card from before kept this as its purpose. */
export const DRAFT_HANDLER = "mention-reply";
/** The draft question's first field: 发送, or 不发 with why. */
export const SEND = "发送";
export const DROP = "不发";
/** Reasons as the question's choice says them: the card's dropdown, and 太啰嗦 that older cards carry. */
const REASON_CHOICES = [...Object.keys(DROP_REASONS), "verbose"];
/** A reason as the question's choice, or null when it is none the question knows. */
export const reasonChoice = (reason: string | null) => (reason && REASON_CHOICES.includes(reason) ? reasonLabel(reason) : null);
const reasonOf = (label: unknown) => REASON_CHOICES.find((r) => reasonLabel(r) === label) ?? null;

/**
 * The draft question's form (the channel's card says the same in its own way): 发送 or 不发, and why not.
 * The words go with it as the answer's text: the reply as edited (none: as drafted), or what was wrong.
 */
const DRAFT_FIELDS: UiField[] = [
  { id: "send", type: "choice", label: "发不发", options: [SEND, DROP], default: SEND, required: true, help: "发送：补充里写的话代替拟好的回复，不写就发拟好的；不发：补充里可以写一句哪里不对" },
  { id: "reason", type: "choice", label: "不发的原因", options: REASON_CHOICES.map(reasonLabel), required: false, show_if: { field: "send", equals: DROP } },
];
const ANSWERS = [{ send: SEND }, { send: DROP }, ...REASON_CHOICES.map((r) => ({ send: DROP, reason: reasonLabel(r) }))];
const WORDS = "\n补充：";

/**
 * The answer read back as the host wrote it (asks.ts recordAnswer: summarizeAnswers, then the text after
 * 补充：): 发送 or not, the reason, and the words. Null when it is none of the answers the form allows.
 */
function readDraftAnswer(answer: string | null) {
  for (const v of ANSWERS) {
    const said = summarizeAnswers(DRAFT_FIELDS, v);
    const words = answer === said ? null : answer?.startsWith(said + WORDS) ? answer.slice(said.length + WORDS.length) : undefined;
    if (words !== undefined) return { send: v.send === SEND, reason: "reason" in v ? reasonOf(v.reason) : null, words };
  }
  return null;
}

/**
 * The draft as a question: asked of `userId` alone (the person the handling works for, the one its card
 * lets click), not listed on the web (its card is where it is answered), carrying what the decision
 * needs. Also what an old draft card is rebound to (the channel's legacy converter).
 */
export function draftAsk(m: Pick<MentionInfo, "chatKind" | "senderName" | "chatName" | "what">, draft: DraftPayload, userId: string): Parameters<typeof createAsk>[1] {
  const about = draft.head ? `${draft.head.title}\n\n${draft.head.markdown}` : `回复 ${m.senderName} 吗？\n\n${whereOf(m)}${m.what ? `：${m.what}` : ""}`;
  return {
    userId,
    runId: draft.runId,
    conversationId: null,
    kind: "question",
    allowText: false,
    question: `${about}\n\n拟好的回复：\n${draft.text}`,
    ui: { fields: DRAFT_FIELDS, submitLabel: "提交" },
    context: { handler: DRAFT_HANDLER, notificationOnly: true, runId: draft.runId, text: draft.text, ...(draft.head ? { head: draft.head } : {}) },
  };
}

function draftsOf(m: Pick<MentionInfo, "channel">) {
  const c = mentionChannel(m.channel);
  if (!c.reply?.drafts) throw new HttpError(400, `${c.label}没有回复草稿`);
  return c.reply.drafts;
}

/**
 * What a draft turned down does from now on, in a sentence for the card (“记下了：…”), and whether it
 * started a rest from drafts for that kind of chat (reply-ladder.ts) — said once, with 还是继续拟.
 */
export function dropEffect(app: App, m: MentionInfo, reason: string | null, note: string | null): DropEffect {
  const place = m.chatKind === "p2p" ? "私聊里找你的消息" : "群里找你的消息";
  // The owner's own words, shown as written (card Markdown's special characters as entities, as lark-send.ts cardText).
  const words = note?.trim() ? truncate(note.trim().replace(/\s+/g, " "), 60).replace(/[&<>*_~`#:[\]()|]/g, (c) => `&#${c.codePointAt(0)};`) : "";
  if (!reason || REFUSALS.includes(reason)) {
    try {
      const r = afterRefusal(app, m.channel, m.chatKind);
      return { line: r.line, rested: !!r.rested };
    } catch (e) {
      console.warn(`[omem] 回复阶梯：${(e as Error).message}`);
      return { line: "", rested: false };
    }
  }
  if (reason === "wrong") return { line: words ? `之后处理${place}时先核对“${words}”再下结论，这条放在材料最前面当反例` : `之后处理${place}时，这条放在材料最前面当反例，先核对再下结论`, rested: false };
  if (reason === "unfit") return { line: `这条作为写法的反例，之后拟回复时照着改${words ? `（${words}）` : ""}`, rested: false };
  if (reason === "no-conclusion") return { line: "这条作为例子：查不到能直接给对方的结论时，之后不拟回复，只在提醒里说清情况", rested: false };
  return { line: `这条${words ? "和你写的话" : ""}作为例子，之后拟回复时参照${words ? `（${words}）` : ""}`, rested: false };
}

/**
 * Put the draft before the owner (the channel's card). With `head` (the handling's reminder) it is one
 * card: the reminder on top, the draft under it. `to`: the channel's own address for the reminder.
 * Returns the draft card's id and message id.
 */
export async function draftMentionReply(app: App, runId: string, m: MentionInfo, text: string, head?: DraftHead, to?: Record<string, unknown>) {
  if (!moduleEnabled("mentions")) throw new HttpError(409, "有人找你已关闭，草稿已失效");
  const drafts = draftsOf(m);
  const draft = { runId, text, ...(head ? { head } : {}) };
  const ask = createAsk(app, draftAsk(m, draft, runUser(app, runId)));
  try {
    return await drafts.present(app, ask.id, m, draft, to);
  } catch (e) {
    // Not shown: nobody can answer it.
    cancelAsk(app, ask.id);
    throw e;
  }
}

/**
 * The owner answered the draft's question (its card, or the web): sent or not, decided as a click on the
 * old card was (decideMentionReply), before the answer is kept. A send that fails leaves the question
 * open and its card usable for another try; the card shows what came of it.
 */
async function answerDraft(app: App, ask: Ask, context: Record<string, unknown>, by: string, answer: Ask) {
  const draft = { runId: String(context.runId), text: String(context.text ?? ""), ...(context.head ? { head: context.head as DraftHead } : {}) };
  const m = mentionOf(app, draft.runId);
  if (!m) throw new HttpError(404, "找不到这次处理");
  const drafts = draftsOf(m);
  const a = readDraftAnswer(answer.answer);
  if (!a) throw new HttpError(400, "选发送或不发");
  // Whoever its card and the web let answer: the one it was asked of, by name on the card as before.
  const who = by === ask.userId ? "本人" : by;
  const taken = drafts.take(app, ask.id, by);
  let card: Record<string, unknown>;
  try {
    card = await decideMentionReply(app, draft, a.send, a.send ? a.words : null, who, a.reason, taken.shown, a.send ? null : a.words);
  } catch (e) {
    drafts.giveBack(app, ask.id);
    throw new HttpError(e instanceof HttpError ? e.status : 500, `没有发出去：${(e as Error).message}`);
  }
  await drafts.keep(app, ask.id, card);
}
// The work is done before the answer is kept (a failed send keeps the question open); the action only words the outcome.
registerAskHandler(DRAFT_HANDLER, async () => {}, undefined, undefined, undefined, answerDraft);
registerAskAction(DRAFT_HANDLER, (_app, ask) => (ask.value?.send === SEND ? "已回复" : "不回复"));

/** The handler of 还是继续拟's question; a card from before kept this as its purpose. */
export const REST_HANDLER = "mention-reply-rest";
/** What 还是继续拟 carries: the channel and kind of chat whose drafts rest, and the card it ended as (the channel's own). */
export type RestPayload = { runId: string; channel: string; kind: "p2p" | "group"; card: unknown };

/**
 * 还是继续拟 as a question, offered on the card of the draft that began a rest from drafts: asked of
 * `userId` alone (the one its card lets click), not listed on the web. Also what an old such card is
 * rebound to (the channel's legacy converter).
 */
export function restAsk(p: RestPayload, userId: string): Parameters<typeof createAsk>[1] {
  return {
    userId,
    runId: p.runId,
    conversationId: null,
    kind: "question",
    allowText: false,
    question: `${p.kind === "p2p" ? "私聊" : "群"}里找你的消息先不拟回复了。还是继续拟吗？`,
    options: [{ label: "还是继续拟" }],
    context: { handler: REST_HANDLER, notificationOnly: true, runId: p.runId, channel: p.channel, kind: p.kind, ended: p.card },
  };
}

/** The owner answered 还是继续拟 (its card, or the web): drafts again, as a click on the old card did. A failure leaves the card usable. */
async function answerRest(app: App, ask: Ask, context: Record<string, unknown>, by: string) {
  const payload = { channel: String(context.channel), kind: String(context.kind), card: context.ended };
  const drafts = draftsOf(payload);
  // Before the card is taken and the rest ended: with the channel off, nothing changes and the question stays open.
  drafts.ready?.(app);
  drafts.take(app, ask.id, by);
  let card: Record<string, unknown>;
  try {
    card = await keepDrafting(app, payload);
  } catch (e) {
    drafts.giveBack(app, ask.id);
    throw e;
  }
  await drafts.keep(app, ask.id, card);
}
registerAskHandler(REST_HANDLER, async () => {}, undefined, undefined, undefined, answerRest);
registerAskAction(REST_HANDLER, () => "照常拟回复");

/** 还是继续拟 on the card that said drafting rests: drafts again for that kind of chat. Returns the card to show. */
export async function keepDrafting(app: App, payload: { channel?: string; kind?: string; card?: unknown }) {
  if (!moduleEnabled("mentions")) throw new HttpError(409, "有人找你已关闭，卡片已失效");
  const kind = payload.kind === "p2p" ? "p2p" : "group";
  const ended = endReplyRest(app, payload.channel, kind);
  return draftsOf(payload).restEnded(app, { kind, card: payload.card }, ended);
}

/**
 * The owner answered the draft: send it (maybe edited) or not, and why not. Returns the card to show
 * instead. `by`: who decided, as the card names them; `note`: their sentence on what was wrong;
 * `shown`: where the draft's card is (a result that comes later goes onto it).
 */
export async function decideMentionReply(app: App, payload: DraftPayload, send: boolean, edited: string | null, by: string, reason: string | null = null, shown?: { messageId: string; bot?: string | null }, note: string | null = null) {
  if (!moduleEnabled("mentions")) throw new HttpError(409, "有人找你已关闭，草稿已失效");
  const m = mentionOf(app, payload.runId);
  const text = (edited ?? payload.text).trim();
  const decided: Decided = { by, at: new Date().toISOString(), timeZone: app.config.timezone };
  if (!m) throw new HttpError(404, "找不到这次处理");
  const drafts = draftsOf(m);
  if (!send || !text) {
    const known = reason && reason in DROP_REASONS || reason === "verbose" ? reason : null;
    const words = known && !REFUSALS.includes(known) && note?.trim() ? note.trim() : null;
    audit(app, runUser(app, payload.runId), "lark.mention-reply.drop", m.chatId, { runId: payload.runId, reason: known, ...(words ? { note: truncate(words, 300) } : {}) });
    noteDecision(app, payload.runId, "dropped", null, known, words);
    // The owner keeps this one: what the handling would have followed after the reply is not followed.
    (await import("../intake/listen-problems.ts")).dropProblemOf(app, payload.runId, `本人没有发这条回复${known ? `（${reasonLabel(known)}）` : ""}，不再跟`);
    const why = known ? reasonLabel(known) : "";
    const effect = dropEffect(app, m, known, words);
    return drafts.dropped(app, payload, m, { ...decided, verdict: why ? `决定不发（${why}）` : "决定不发", words }, effect, shown);
  }
  const unchanged = text === payload.text.trim();
  noteDecision(app, payload.runId, unchanged ? "sent" : "edited", text, null);
  // Enough drafts in a row sent as they were: ask (once) whether such replies may go out by themselves.
  if (unchanged) {
    try {
      suggestReplyPromotion(app, m.channel, m.chatKind);
    } catch (e) {
      console.warn(`[omem] 回复阶梯：${(e as Error).message}`);
    }
  }
  return drafts.sent(app, payload, m, text, decided, shown);
}

/** How far back draft cards still waiting are looked at for the owner's own answer (the pending list counts two days). */
const OPEN_DRAFT_MS = 2 * 86400_000;

/**
 * The owner answered there themselves while a draft card waited (capture read their message, the
 * channel calls this): the card is settled — “你已经自己回了” with the start of what they wrote — and the
 * sample says 我自己回 with their words. Nobody is asked to click anything. `chatId`: only drafts about
 * that chat. Returns how many were settled.
 */
export async function settleAnsweredDrafts(app: App, chatId?: string) {
  if (!moduleEnabled("mentions")) return 0;
  const since = new Date(Date.now() - OPEN_DRAFT_MS).toISOString();
  let settled = 0;
  for (const channel of mentionChannels()) {
    const drafts = channel.reply?.drafts;
    if (!drafts) continue;
    for (const d of drafts.waiting(app, since)) {
      let m: MentionInfo | null = null;
      try {
        m = mentionOf(app, d.runId);
      } catch { /* the run is gone */ }
      if (!m || (chatId && m.chatId !== chatId)) continue;
      const said = ownerAnswered(app, m);
      if (!said) continue;
      // The owner's click and this may meet: whichever closes the card first decides.
      if (!drafts.close(app, d)) continue;
      settled++;
      noteOwnerAnswered(app, d.runId, said, false);
      (await import("../intake/listen-problems.ts")).dropProblemOf(app, d.runId, "本人在那里自己回了，不再跟");
      if (d.shown) await drafts.answered(app, d, m, said, dropEffect(app, m, "self", null));
      // Its question closes too: no answer from the web afterwards. The card shows what it says above.
      if (d.askId) lapseAsk(app, d.askId, "本人在那里自己回了", "你已经自己回了");
    }
  }
  return settled;
}

/**
 * The reply @s the asker once: where the text already names them (“@小王 …”, written by the handler)
 * that becomes the real mention; otherwise one goes in front. Both at once showed one working @ and
 * one plain “@小王”.
 */
export function atAsker(text: string, name: string, at: string | null | undefined) {
  if (!at) return text;
  const tag = `<at id=${at}></at>`;
  if (text.includes(tag)) return text;
  const i = name ? text.indexOf(`@${name}`) : -1;
  if (i < 0) return `${tag} ${text}`;
  return `${text.slice(0, i)}${tag}${text.slice(i + name.length + 1)}`;
}
