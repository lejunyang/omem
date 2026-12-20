import type { App } from "../../../../core/app.ts";
import { saveConfig } from "../../../../core/config.ts";
import { all, one, run } from "../../../../core/db.ts";
import { HttpError, now, truncate } from "../../../../core/util.ts";
import { getRun, setRunOutput } from "../../../../kernel/agent/run/runs.ts";
import { notifyHost } from "../../../../kernel/asks/notify.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { runUser } from "../../../../kernel/identity/run-subjects.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { createAsk, markAskSent, type Ask } from "../../../../kernel/asks/asks.ts";
import {
  atAsker, draftAsk, draftMentionReply, DRAFT_HANDLER, DROP, DROP_REASONS, mentionLinkList, mentionLinks, mentionOf, reasonChoice, REST_HANDLER, restAsk, SEND, whereOf,
  type Decided, type DraftHead, type DraftPayload, type DropEffect, type MentionChannel, type MentionInfo, type MentionLinks, type OpenDraft, type Replied,
} from "../../../../loops/mentions/mention-reply.ts";
import type { LegacyCard, LegacyClick, LegacyRow } from "../cards/legacy-cards.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { forwardGroup, type ForwardTarget } from "../identity/forward-group.ts";
import { larkMarkdown } from "../cards/lark-markdown.ts";
import { larkCli } from "../lark-cli.ts";
import { larkConfig } from "../module/config.ts";
import { buildCard, cardText, decidedBlocks, larkOwnerOpenId, recordInteraction, sendLark, updateLarkCard, type CardBlock, type CardSpec } from "./lark-send.ts";

/**
 * Answering the person who looked for the owner on Feishu (docs/v2/loops/mentions.md “回复对方”; when to
 * answer, draft or auto, the ladder and what drafts learn are src/loops/mentions/mention-reply.ts), only
 * through what omem already does in Feishu: in a group the bot replies in a topic under their message
 * (the owner's identity only brings omem's own bot in when it is not there); a private chat is answered
 * in a group of the owner, them and the bot (made once, the one a rule's forward uses) or, when the owner
 * chose so, as the owner in that chat with the signature of /ai — through lark-cli, or through a one-off
 * Doubao session where the tenant keeps lark-cli from sending (`signedVia: doubao`, doubao-send.ts;
 * checked by reading the chat back). Draft: the owner sends it from a card. Auto: the owner's standing
 * permission in settings → 渠道 → 有人找你 (`mentions.reply.lark`), and only when the triage found it can
 * move on alone (the handling's `reply` is auto). Every reply goes to audit_events.
 *
 * The draft card is the draft's question (mention-reply.ts draftAsk), drawn as it always was: its record
 * is `purpose = 'ask'` with `legacyPurpose: 'mention-reply'`, so a click on its form (the same names as
 * on cards from before) is put as the question's answer by `draftCardClick`, for new and rebound cards
 * alike (bot/actions/ask.ts, cards/legacy-cards.ts). 还是继续拟, offered on the card of a draft that began a
 * rest from drafts, is a question too (`legacyPurpose: 'mention-reply-rest'`), drawn as its button always was.
 *
 * Only `larkReply` sends, and only lark-mentions.ts registers it (MentionChannel.reply): the sending
 * below is reached through the registered channel, nowhere else. What else leaves this file draws
 * cards or reads.
 */

export { settleAnsweredDrafts } from "../../../../loops/mentions/mention-reply.ts";

/**
 * The group the reply goes to, found or made as this installation's account (the one 有人找你 answers
 * for): omem's bot brought into the asker's group, or the group of the owner, the asker and the bot.
 */
function replyGroup(app: App, to: ForwardTarget, person?: { id: string; name: string }) {
  return asLarkUser(app, hostAccount(app).userId, () => forwardGroup(app, "有人找你", to, person));
}

/** A private chat answered as the owner through a Doubao session (doubao-send.ts), not lark-cli. */
const viaDoubao = (app: App, m: Pick<MentionInfo, "chatKind">) => m.chatKind === "p2p" && app.config.mentions.reply.lark.p2pVia === "signed" && app.config.mentions.reply.lark.signedVia === "doubao";

/** How a reply goes out, in a sentence (the handler's task, the draft card). `you`: “你” on the owner's card. */
function replyHow(app: App, m: Pick<MentionInfo, "chatKind" | "senderName">, you = "本人") {
  if (m.chatKind === "group") return "机器人在对方那条消息的话题里回复（机器人不在群里时先用本人身份把它拉进来）";
  const signature = larkConfig(app).commands.signature;
  if (app.config.mentions.reply.lark.p2pVia === "group") return `拉一个${you}、${m.senderName} 和机器人的群（只建一次），机器人在群里回复`;
  if (viaDoubao(app, m)) return `经豆包以${you}的身份在私聊里发，结尾带“${signature}”，发完读私聊核对`;
  return `以${you}的身份在私聊里发，结尾带“${signature}”`;
}

/** The person as lark-cli (the owner's identity) knows them: capture by the bot records the bot's ids. */
function cliIdOf(app: App, id: string | null) {
  if (!id) return null;
  return one<{ cli_open_id: string | null }>(app.db, "select cli_open_id from lark_people where bot_open_id = ? or cli_open_id = ? limit 1", id, id)?.cli_open_id ?? id;
}
function botIdOf(app: App, id: string | null) {
  if (!id) return null;
  return one<{ bot_open_id: string | null }>(app.db, "select bot_open_id from lark_people where cli_open_id = ? or bot_open_id = ? limit 1", id, id)?.bot_open_id ?? null;
}

/** The message itself and what the assistant looked up, as a line of links (apart from the buttons that answer); none when there is nothing to open. */
function mentionLinkBlock(l: MentionLinks | null): CardBlock[] {
  const links = mentionLinkList(l);
  return links.length ? [{ element: { tag: "markdown", content: links.map((x) => `[${x.text} →](${x.url})`).join("　　"), text_size: "notation" } }] : [];
}

/**
 * The draft as card blocks, one form: the text in an editable box; why not to send it, as a dropdown
 * (none picked is 不用回) and a sentence on what was wrong (可不填); 发送 and 不发. What the owner picks is
 * what the next drafts learn from (mentions/reply-learn.ts, reply-ladder.ts).
 */
function draftBlocks(app: App, m: MentionInfo, text: string, withHead: boolean): CardBlock[] {
  const how = m.chatKind === "group" ? "机器人在对方那条消息的话题里回复" : replyHow(app, m, "你");
  return [
    { markdown: withHead ? `**拟好的回复**（${how}；发之前可以改）` : `${whereOf(m)}${m.what ? `：${m.what}` : ""}
发送方式：${how}` },
    {
      form: {
        name: "mention_reply",
        fields: [
          { type: "input", name: "reply", label: "回复内容（可以直接改）", multiline: true, default: text.slice(0, 2000) },
          { type: "select", name: "reason", placeholder: "不发的话选个原因（不选就是不用回）", options: Object.entries(DROP_REASONS).map(([value, label]) => ({ text: label, value })) },
          { type: "input", name: "why", placeholder: "结论不对、内容不合适时可以写一句哪里不对" },
        ],
        submit: "发送",
        also: [{ text: "不发", name: "drop" }],
      },
    },
  ];
}

/** The draft card: the reminder on top when it carries one, the reply to send, then the message itself and what the assistant looked up as a line of links (apart from the buttons that send or drop). */
export function draftCard(app: App, m: MentionInfo, draft: DraftPayload) {
  const { runId, text, head } = draft;
  const links = mentionLinkBlock(mentionLinks(app, runId));
  return head
    ? buildCard({ title: head.title, color: "orange", blocks: [{ markdown: head.markdown || " " }, ...draftBlocks(app, m, text, true), ...links] })
    : buildCard({ title: `回复 ${m.senderName} 吗？`, color: "orange", blocks: [...draftBlocks(app, m, text, false), ...links] });
}

/** Off while the Feishu module is: the same answer as without a bot. */
function ready() {
  if (!moduleEnabled("lark")) throw new HttpError(400, "没有配置飞书机器人，没法回复");
}

/**
 * The card the owner sends the reply from. With `head` (the handling's reminder) it is one card: the
 * reminder on top, the draft under it — not a draft card and a reminder card about the same message.
 * `to`: where the reminder goes (the notification sink's target); else the owner's private chat.
 * Returns the interaction's id and the card's message id.
 */
async function present(app: App, askId: string, m: MentionInfo, draft: DraftPayload, to?: Record<string, unknown>) {
  ready();
  const owner = larkOwnerOpenId(app, "main");
  const dm = one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'")?.value;
  if (!to && !owner && !dm) throw new HttpError(400, "主机器人还不知道你是谁，没法发草稿卡片");
  const card = draftCard(app, m, draft);
  if (draft.head) (await import("../hooks/rules-cards.ts")).appendMentionContinue(app, draft.runId, card);
  const target = (to ?? (dm ? { chatId: dm, bot: "main" } : { userId: owner!, bot: "main" })) as Parameters<typeof sendLark>[0];
  const sent = await sendLark({ ...target, runId: draft.runId, purpose: "card" } as Parameters<typeof sendLark>[0], { card });
  const chatId = (target as { chatId?: string }).chatId ?? dm ?? null;
  // Only the owner clicks it, as before; the old card's fields stay on the record beside the question.
  const id = recordInteraction(app, { messageId: sent.messageId, chatId, conversationId: null, runId: draft.runId, purpose: "ask", allowed: owner ? [owner] : [], payload: { askId, legacyPurpose: DRAFT_HANDLER, runId: draft.runId, text: draft.text, ...(draft.head ? { head: draft.head } : {}) }, bot: "main" });
  setContext(app, askId, { card: id });
  markAskSent(app, askId);
  return { id, messageId: sent.messageId };
}

/** A draft's question context, and 还是继续拟's (`ended`: the card it was offered on, without its button). */
type DraftContext = { runId?: unknown; text?: unknown; head?: DraftHead; card?: string; legacyCard?: string; shown?: Record<string, unknown>; ended?: CardSpec };
const contextOf = (app: App, askId: string) => JSON.parse(one<{ context: string | null }>(app.db, "select context from asks where id = ?", askId)?.context ?? "{}") as DraftContext;
function setContext(app: App, askId: string, more: Partial<DraftContext>) {
  run(app.db, "update asks set context = ? where id = ?", JSON.stringify({ ...contextOf(app, askId), ...more }), askId);
}

/** The question's card record (a draft's, or 还是继续拟's): the one it was posted with, or the old card it was rebound to. */
function cardOf(app: App, askId: string) {
  const ctx = contextOf(app, askId);
  const id = ctx.card ?? ctx.legacyCard;
  return id ? one<{ id: string; message_id: string; bot: string | null }>(app.db,
    "select id, message_id, bot from card_interactions where id = ? and purpose = 'ask' and message_id is not null", id) : undefined;
}

/** Answering the question: its card stops taking clicks, as a click on the old card closed it first. */
function take(app: App, askId: string, by: string) {
  const c = cardOf(app, askId);
  if (!c) return {};
  if (!run(app.db, "update card_interactions set status = 'done', handled_at = ?, handled_by = ? where id = ? and status = 'open'", now(), by, c.id).changes) throw new HttpError(409, "已经处理过了");
  return { shown: { messageId: c.message_id, bot: c.bot } };
}

/** Not sent: the card stays usable for another try. */
function giveBack(app: App, askId: string) {
  const c = cardOf(app, askId);
  if (c) run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", c.id);
}

/** Kept with the question for when its card is drawn again (draftAskCard). */
const keepCard = (app: App, askId: string, card: Record<string, unknown>) => setContext(app, askId, { shown: card });

/**
 * What the decision left on the card, put on it now however it was answered: on the web; or a click,
 * whose callback stops waiting after a moment (lark-asks.ts handleAskAction) while a send may take longer.
 */
async function keep(app: App, askId: string, card: Record<string, unknown>) {
  keepCard(app, askId, card);
  const c = cardOf(app, askId);
  if (c) await updateLarkCard(c.message_id, card, c.bot).catch((e) => console.warn(`[omem] 回复草稿卡片没能改：${(e as Error).message}`));
}

type Shown = { messageId: string; bot?: string | null };

/** The draft card's decided look: the reminder it carried on top (when it did), then what became of the draft. */
function withHead(payload: Pick<DraftPayload, "head">, spec: { title: string; color: string; blocks: CardBlock[] }): CardSpec {
  // A reminder carrying the draft keeps what it said; only the draft part becomes the decision.
  const head = payload.head;
  return head ? { ...spec, title: head.title, blocks: [{ markdown: head.markdown || " " }, { markdown: `**${spec.title}**` }, ...spec.blocks] } : spec;
}

/** The card's line after a draft was turned down: what it does from now on. */
function effectBlocks(effect: { line: string }): CardBlock[] {
  return effect.line ? [{ markdown: `<font color='grey'>记下了：${effect.line}。</font>` }] : [];
}

/** The card with 还是继续拟 under it. */
const withRestButton = (card: CardSpec): CardSpec => ({ ...card, blocks: [...card.blocks, { buttons: [{ text: "还是继续拟", value: "keep-drafting" }] }] });

/**
 * The card as it ends after a turned-down draft; when that began a rest from drafts and the card can be
 * changed later (`shown`), with 还是继续拟 — a question of its own (mention-reply.ts restAsk), only the
 * owner, answered through a second interaction on the same card (the draft's own is done), which keeps
 * the card without the button.
 */
function withUndo(app: App, payload: DraftPayload, m: MentionInfo, shown: Shown | undefined, rested: boolean, card: CardSpec): CardSpec {
  if (!rested || !shown?.messageId) return card;
  const owner = larkOwnerOpenId(app, "main");
  const rest = { runId: payload.runId, channel: m.channel ?? "lark", kind: m.chatKind, card };
  const ask = createAsk(app, restAsk(rest, runUser(app, payload.runId)));
  const id = recordInteraction(app, { messageId: shown.messageId, chatId: null, conversationId: null, runId: payload.runId, purpose: "ask", allowed: owner ? [owner] : [], payload: { askId: ask.id, legacyPurpose: REST_HANDLER, ...rest }, ...(shown.bot ? { bot: shown.bot } : {}) });
  setContext(app, ask.id, { card: id });
  markAskSent(app, ask.id);
  return withRestButton(card);
}

/** 还是继续拟's card (cards/renderers/mentions.ts): waiting, the card with its button; answered, what came of it; lapsed, the card with why. */
export function restAskCard(app: App, ask: Ask): Record<string, unknown> {
  const ctx = contextOf(app, ask.id);
  if (ask.status !== "pending" && ctx.shown) return ctx.shown;
  // Every 还是继续拟 question carries it (mention-reply.ts restAsk).
  const base = ctx.ended as CardSpec;
  if (ask.status === "pending") return buildCard(withRestButton(base));
  return buildCard({ ...base, blocks: [...base.blocks, { note: `${ask.lapsedAs || "已失效"}${ask.lapsed ? `：${ask.lapsed}` : ""}` }] });
}

/** Any click on an old 还是继续拟 card (it has the one button) as the question's one option. */
export const restCardClick = (): LegacyClick => ({ name: "opt_0" });

/**
 * An old 还是继续拟 card (purpose `mention-reply-rest`) as the question a new one would have
 * (hooks/mentions.ts): the same message and face, still only the owner. Null leaves it on its own
 * callback: its record lacks what 还是继续拟 needs.
 */
export function legacyRestAsk(_app: App, row: LegacyRow): ReturnType<LegacyCard["convert"]> {
  const p = row.payload as { runId?: unknown; channel?: unknown; kind?: unknown; card?: { title?: unknown; color?: unknown; blocks?: unknown } };
  if (typeof p.runId !== "string" || row.runId !== p.runId || typeof p.channel !== "string") return null;
  if (p.kind !== "p2p" && p.kind !== "group") return null;
  if (typeof p.card?.title !== "string" || typeof p.card.color !== "string" || !Array.isArray(p.card.blocks)) return null;
  if (row.allowedUsers?.length !== 1) return null;
  return { create: restAsk({ runId: p.runId, channel: p.channel, kind: p.kind, card: p.card }, row.allowedUsers[0]) };
}

/** 还是继续拟 done (mention-reply.ts keepDrafting): the card as it was, with what changed. */
function restEnded(_app: App, payload: { kind: "p2p" | "group"; card?: unknown }, ended: boolean) {
  const base = (payload.card as CardSpec | undefined) ?? { title: "没有回复", color: "grey", blocks: [] };
  return buildCard({ ...base, blocks: [...base.blocks, { note: ended ? `已改回：${payload.kind === "p2p" ? "私聊" : "群"}里找你的消息照常拟回复` : "已经在照常拟回复" }] });
}

/** A draft turned down: the card says what was decided and what it does from now on. */
async function dropped(app: App, payload: DraftPayload, m: MentionInfo, decided: Decided & { verdict: string; words: string | null }, effect: DropEffect, shown?: Shown) {
  const spec = { title: "没有回复", color: "grey", blocks: [{ markdown: `${whereOf(m)}：${truncate(payload.text, 600)}` }, ...decidedBlocks(decided)] };
  return buildCard(withUndo(app, payload, m, shown, effect.rested, withHead(payload, { ...spec, blocks: [...spec.blocks, ...effectBlocks(effect)] })));
}

/**
 * The owner sent the draft from its card (mention-reply.ts decideMentionReply): it goes out now, and the
 * card says how. Through Doubao the card says it is on its way and the result comes back onto it.
 */
async function sent(app: App, payload: DraftPayload, m: MentionInfo, text: string, decided: Decided, shown?: Shown) {
  const card = (spec: { title: string; color: string; blocks: CardBlock[] }) => buildCard(withHead(payload, spec));
  if (viaDoubao(app, m)) {
    // Doubao and the check after it take far longer than a card callback may. The result comes back onto
    // this card (the owner just clicked it): sent and checked needs no message of its own. Not sent, or
    // sent but not checked, the owner hears about apart (doubaoReply), with what there is for them to do.
    const settle = async (next: Record<string, unknown>) => {
      if (!shown?.messageId) return false;
      try {
        await updateLarkCard(shown.messageId, next, shown.bot);
        return true;
      } catch (e) {
        console.warn(`[omem] 回复结果没有写回卡片：${(e as Error).message}`);
        return false;
      }
    };
    void sendMentionReply(app, payload.runId, text, "owner", true).then(async (r) => {
      const unchecked = (r as { outcome?: string }).outcome === "unverified";
      const onCard = await settle(card({ title: unchecked ? "已发出（未核对）" : "已回复", color: unchecked ? "orange" : "green", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送：${r.where}${r.note}` })] }));
      // The card could not be changed (it still says 正在发送): the result is said once, apart. An unchecked one was already said.
      if (!onCard && !unchecked) notifyHost(app, { title: `已回复 ${m.senderName}`, body: `${r.where}${r.note}\n\n发出的内容：\n${truncate(text, 1500)}`, runId: payload.runId, link: `#/runs/${payload.runId}` });
    }).catch(async (e) => {
      await settle(card({ title: "没有发出", color: "red", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送，但没有发出去：${truncate((e as Error).message.split("\n")[0], 200)}` })] }));
      if ((e as { told?: boolean }).told) return;
      notifyHost(app, { title: `回复 ${m.senderName} 没有成功`, body: `${(e as Error).message}\n\n这条没有发出去，也不会自动再发。要回的话请你自己在和 ${m.senderName} 的私聊里回。\n\n要发的内容：\n${truncate(text, 1500)}`, runId: payload.runId, link: `#/runs/${payload.runId}` });
    });
    return card({ title: "正在经豆包发送", color: "blue", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: "确认发送：经豆包以你的身份在私聊里发，发完核对后结果会更新在这张卡片上" })] });
  }
  const r = await sendMentionReply(app, payload.runId, text, "owner", true);
  return card({ title: "已回复", color: "green", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送：${r.where}${r.note}` })] });
}

/**
 * Draft cards still waiting since `since` (oldest first, at most 50): the questions not answered yet with
 * their cards (new ones, and old cards rebound to one), and old cards left on their own callback.
 */
function waiting(app: App, since: string): OpenDraft[] {
  type Row = { id: string; message_id: string | null; run_id: string; payload: string; ask_id: string | null; at: string };
  // Waiting questions of the last days (asks_pending), the drafts among them by their handler, each with
  // its card still open: the one it was posted with, or the old card it was rebound to (as cardOf).
  const asked = all<Row>(app.db, `with pending as (
      select id, created_at, context from asks where status = 'pending' and created_at > ? and context like ? order by created_at limit 50
    )
    select c.id, c.message_id, c.run_id, c.payload, a.id ask_id, a.created_at at
    from pending a join card_interactions c on c.id = coalesce(json_extract(a.context, '$.card'), json_extract(a.context, '$.legacyCard'))
    where c.purpose = 'ask' and c.status = 'open' and c.message_id is not null and c.run_id is not null
    order by a.created_at`, since, `%"handler":"${DRAFT_HANDLER}"%`);
  const old = all<Row>(app.db,
    "select id, message_id, run_id, payload, null ask_id, created_at at from card_interactions where purpose = 'mention-reply' and status = 'open' and created_at > ? and run_id is not null order by created_at limit 50", since);
  return [...asked, ...old].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(0, 50)
    .map((c) => ({ id: c.id, runId: c.run_id, payload: JSON.parse(c.payload) as DraftPayload, shown: !!c.message_id, ...(c.ask_id ? { askId: c.ask_id } : {}) }));
}

/** Closes the draft's card before anyone clicks it; false when a click (or another pass) closed it first. */
function close(app: App, d: OpenDraft) {
  return run(app.db, "update card_interactions set status = 'done', handled_at = ?, handled_by = 'owner-answered' where id = ? and status = 'open'", now(), d.id).changes > 0;
}

/** The draft card once the owner answered there themselves: grey, what they wrote, what was found folded, the draft not sent, what it does from now on. */
export function answeredSpec(app: App, m: MentionInfo, payload: DraftPayload, said: { text: string }, effect: { line: string }): CardSpec {
  const cardQuote = (text: string) => `「${cardText(truncate(text.replace(/\s+/g, " ").trim(), 80))}」`;
  return {
    title: payload.head?.title || "你已经自己回了",
    color: "grey",
    ...(payload.head?.title ? { tag: { text: "你已经自己回了", tone: "neutral" as const } } : {}),
    blocks: [
      { markdown: `你在${whereOf(m)}回了：${cardQuote(said.text)}` },
      ...(payload.head?.markdown?.trim() ? [{ fold: { title: "助手查到的", markdown: payload.head.markdown } }] : []),
      { note: `拟好的回复没有发：${cardText(truncate(payload.text.replace(/\s+/g, " "), 120))}` },
      ...effectBlocks(effect),
      ...mentionLinkBlock(mentionLinks(app, payload.runId)),
    ],
  };
}

/**
 * The owner answered there themselves while the card waited (mention-reply.ts settleAnsweredDrafts): the
 * card turns grey — “你已经自己回了” with the start of what they wrote. A card that cannot be changed
 * stays as it is; nothing else is sent.
 */
async function answered(app: App, d: OpenDraft, m: MentionInfo, said: { text: string }, effect: DropEffect) {
  const row = one<{ message_id: string; bot: string | null }>(app.db, "select message_id, bot from card_interactions where id = ?", d.id);
  if (!row?.message_id) return;
  const card = buildCard(withUndo(app, d.payload, m, { messageId: row.message_id, bot: row.bot }, effect.rested, answeredSpec(app, m, d.payload, said, effect)));
  if (d.askId) keepCard(app, d.askId, card);
  try {
    await updateLarkCard(row.message_id, card, row.bot);
  } catch (e) {
    console.warn(`[omem] 你已经自己回了，但草稿卡片没能改：${(e as Error).message}`);
  }
}

/**
 * The draft question's card (cards/renderers/mentions.ts): waiting, the draft card; decided, what the
 * decision left on it; closed some other way (lapsed), the draft in grey with why.
 */
export function draftAskCard(app: App, ask: Ask): Record<string, unknown> {
  const ctx = contextOf(app, ask.id);
  const draft: DraftPayload = { runId: String(ctx.runId ?? ""), text: String(ctx.text ?? ""), ...(ctx.head ? { head: ctx.head } : {}) };
  if (ask.status !== "pending" && ctx.shown) return ctx.shown;
  const m = mentionOf(app, draft.runId);
  if (ask.status === "pending" && m) return draftCard(app, m, draft);
  const where = m ? `${whereOf(m)}：` : "";
  const verdict = ask.status === "pending" ? "找不到这次处理" : `${ask.lapsedAs || "已失效"}${ask.lapsed ? `：${ask.lapsed}` : ""}`;
  return buildCard(withHead(draft, { title: "没有回复", color: "grey", blocks: [{ markdown: `${where}${truncate(draft.text, 600)}` }, ...decidedBlocks({ verdict, at: ask.answeredAt, timeZone: app.config.timezone })] }));
}

/**
 * A click on the draft card's form or buttons (the names cards always had) as the question's answer:
 * 发送 with the text as edited; 不发 with the reason picked (none: 不用回) and the sentence; older cards'
 * `drop:<reason>` and `send` buttons. 发送 with the text emptied is 不发 without a reason, as before.
 */
export function draftCardClick(action: LegacyClick): LegacyClick {
  const form = (action.formValue && typeof action.formValue === "object" ? action.formValue : {}) as { reply?: unknown; reason?: unknown; why?: unknown };
  const edited = typeof form.reply === "string" ? form.reply : null;
  const act = String((action.value as { action?: unknown } | undefined)?.action ?? "");
  const oldDrop = act === "drop" || act.startsWith("drop:");
  const dropped = oldDrop || action.name === "drop";
  const reason = !dropped ? null : oldDrop ? act.slice(5) || null : typeof form.reason === "string" && form.reason ? form.reason : "no-need";
  const words = dropped && typeof form.why === "string" ? form.why : null;
  const send = !dropped && (edited !== null || act === "send");
  // The words go as the answer's text: the reply as edited, or what was wrong.
  if (send && edited?.trim() !== "") return { formValue: { f_send: SEND, ...(edited !== null ? { text: edited } : {}) } };
  const choice = reasonChoice(reason);
  return { formValue: { f_send: DROP, ...(choice ? { f_reason: choice } : {}), ...(words ? { text: words } : {}) } };
}

/**
 * An old draft card (purpose `mention-reply`, from before drafts were questions) as the question a new
 * one would have (hooks/mentions.ts): the same message and face, still only the owner. Null leaves it on
 * its own callback: its record lacks what the decision needs, or the handling is gone.
 */
export function legacyDraftAsk(app: App, row: LegacyRow): ReturnType<LegacyCard["convert"]> {
  const p = row.payload as { runId?: unknown; text?: unknown; head?: { title?: unknown; markdown?: unknown } };
  if (typeof p.runId !== "string" || typeof p.text !== "string" || row.runId !== p.runId) return null;
  if (p.head !== undefined && (typeof p.head?.title !== "string" || typeof p.head?.markdown !== "string")) return null;
  if (row.allowedUsers?.length !== 1) return null;
  const m = mentionOf(app, p.runId);
  if (!m) return null;
  return { create: draftAsk(m, { runId: p.runId, text: p.text, ...(p.head ? { head: p.head as DraftHead } : {}) }, row.allowedUsers[0]) };
}

/**
 * Send the reply. `by`: auto (the handler, under the owner's standing permission: the handling's `reply`
 * is auto only when the settings and the triage both allow it) or owner (sent from a draft card).
 * The work's home follows the reply (agents/home.ts): what it says later goes where the talk now is.
 */
async function sendMentionReply(app: App, runId: string, text: string, by: "auto" | "owner", fromDraft = false): Promise<Replied & { note: string }> {
  const m = mentionOf(app, runId);
  if (!m) throw new HttpError(404, "找不到这次处理");
  if (by === "auto" && m.reply !== "auto") throw new HttpError(403, "本人没有允许这次自动回复对方");
  const prev = getRun(app, runId).output.mentionReply as Partial<Replied> & { draft?: string } | undefined;
  if (prev?.via && !fromDraft) throw new HttpError(409, "这次已经回复过对方");
  const cfg = moduleEnabled("lark") ? larkConfig(app) : null;
  if (!cfg?.enabled || !cfg.appId) throw new HttpError(400, "没有配置飞书机器人，没法回复");
  let r: Replied;
  let note = "";
  if (m.chatKind === "group") {
    note = (await replyGroup(app, { chatId: m.chatId, name: m.chatName, kind: "group" })).note;
    const at = botIdOf(app, m.senderId);
    const posted = await sendLark({ replyTo: m.lastMessageId, inThread: true, runId, purpose: "answer" }, { markdown: atAsker(text, m.senderName, at) });
    r = { via: "group", by, at: new Date().toISOString(), messageId: posted.messageId, chatId: m.chatId, where: `在${whereOf(m)}里 ${m.senderName} 那条消息的话题里` };
    follow(app, runId, m.chatId, posted.threadId ?? m.topicId, m.chatName, posted.messageId, atAsker(text, m.senderName, null));
  } else if (app.config.mentions.reply.lark.p2pVia === "group") {
    const person = cliIdOf(app, m.senderId);
    const t = await replyGroup(app, { chatId: m.chatId, name: m.senderName, kind: "p2p" }, person ? { id: person, name: m.senderName } : undefined);
    note = t.note;
    const posted = `**${m.senderName} 在私聊里问${m.what ? `：${m.what}` : ""}**\n\n${text}`;
    const out = await sendLark({ chatId: t.chatId, runId, purpose: "answer" }, { markdown: posted });
    r = { via: "p2p-group", by, at: new Date().toISOString(), messageId: out.messageId, chatId: t.chatId, where: `在你、${m.senderName} 和机器人的群里` };
    follow(app, runId, t.chatId, null, `和${m.senderName}`, out.messageId, posted);
  } else if (viaDoubao(app, m)) {
    return doubaoReply(app, runId, m, text, by);
  } else {
    const body = larkMarkdown(`${text}\n\n${cfg.commands.signature}`.trim());
    const v = await larkCli(["im", "+messages-send", "--as", "user", "--chat-id", m.chatId, "--markdown", body, "--idempotency-key", `omem-m-${runId}`.slice(0, 50), "--format", "json"], 60_000);
    r = { via: "signed", by, at: new Date().toISOString(), messageId: String(v?.data?.message_id ?? v?.message_id ?? "") || null, chatId: m.chatId, where: `以你的身份在和 ${m.senderName} 的私聊里（带署名）` };
  }
  audit(app, by === "owner" ? runUser(app, runId) : "agent", "lark.mention-reply", r.chatId, { runId, via: r.via, by, messageId: r.messageId, triggeredBy: m.messageIds, text: truncate(text, 1000) });
  setRunOutput(app, runId, { mentionReply: r });
  return { ...r, note };
}

/**
 * A private chat answered as the owner by a one-off Doubao session (doubao-send.ts). Once Doubao was
 * asked, the attempt is recorded (no second try: it may have gone out). Anything but a message found
 * as written, or Doubao's word with the chat unreadable (said as 未核对), is a failure the owner hears
 * about directly; the error carries `told` so callers do not tell them twice.
 */
async function doubaoReply(app: App, runId: string, m: MentionInfo, text: string, by: "auto" | "owner"): Promise<Replied & { note: string }> {
  const { sendViaDoubao, recipientOf, doubaoOutcomeLine } = await import("./doubao-send.ts");
  const body = `${text}\n\n${larkConfig(app).commands.signature}`.trim();
  const d = await sendViaDoubao(app, { body, to: recipientOf(app, m.senderId, m.senderName, m.chatId), runId });
  const line = doubaoOutcomeLine(d);
  const r: Replied & { ok: boolean; outcome: string; problem?: string } = {
    via: "doubao",
    by,
    at: new Date().toISOString(),
    messageId: d.messageId,
    chatId: m.chatId,
    where: `经豆包以你的身份在和 ${m.senderName} 的私聊里（带署名，${d.outcome === "verified" ? "已核对" : d.outcome === "unverified" ? "未核对" : "没有成功"}）`,
    ok: d.ok,
    outcome: d.outcome,
    ...(d.problem ? { problem: d.problem } : {}),
  };
  audit(app, by === "owner" ? runUser(app, runId) : "agent", "lark.mention-reply", m.chatId, {
    runId, via: "doubao", by, ok: d.ok, outcome: d.outcome, report: d.report, problem: d.problem, raw: d.raw, doubaoSession: d.sessionId, doubaoApp: d.appId,
    messageId: d.messageId, triggeredBy: m.messageIds, text: truncate(text, 1000),
  });
  setRunOutput(app, runId, { mentionReply: r });
  // Sent and checked needs no message of its own: the owner's click shows it on the card they clicked
  // (sent above), an automatic reply is told in the handling's reminder. Not sent, or sent but not
  // checked, the owner hears about however it was sent: what happened and what is theirs to do.
  if (d.outcome !== "verified") {
    const todo = d.outcome === "unverified"
      ? `豆包说已经发出，但没能读这个私聊来核对。请打开和 ${m.senderName} 的私聊看一眼：发出去了就不用管，没有的话请你自己回一句。`
      : d.outcome === "mismatch"
        ? `私聊里读到的和要发的不一样。请打开和 ${m.senderName} 的私聊看一眼实际发了什么，不对的话请你自己更正。不会自动再发。`
        : `这条没有发出去，也不会自动再发。要回的话请你自己在和 ${m.senderName} 的私聊里回。`;
    notifyHost(app, {
      title: d.ok ? `回复 ${m.senderName} 已发出，但没能核对` : `回复 ${m.senderName} 没有成功`,
      body: `${todo}\n\n${line}\n\n${d.ok ? "发出的内容" : "要发的内容"}：\n${truncate(body, 1500)}`,
      runId,
      link: `#/runs/${runId}`,
    });
  }
  if (!d.ok) throw Object.assign(new HttpError(502, `${line}。已告诉本人，不要再发一次；在提醒里写清没有回复成功。`), { told: true });
  return { ...r, note: d.outcome === "unverified" ? "（豆包说已发出，没能读私聊核对，请你打开私聊看一眼）" : "（已在私聊里核对）" };
}

/**
 * The work is now followed where the reply went, and the reply is kept in that chat's conversation:
 * whoever carries on there (the asker or the owner, often in a fresh session) sees what was said.
 */
function follow(app: App, runId: string, chatId: string, topicId: string | null, title: string, messageId: string, text: string) {
  void (async () => {
    const { resolveThread, addMessage } = await import("../../../../kernel/agent/session/threads.ts");
    const { moveHome } = await import("../../../../kernel/agent/host/home.ts");
    const { hostCaptureSpace } = await import("../../../../kernel/identity/capture-space.ts");
    const t = resolveThread(app, { channel: "lark", chatId, topicId: topicId ?? undefined, isGroup: true, title, spaceId: hostCaptureSpace(app, "lark", chatId), userId: runUser(app, runId) }).thread;
    // No run on the message: the reply's outcome is followed in the chat (lark_sent), not counted again here.
    addMessage(app, t.id, "assistant", text, null, { mentionReply: runId, larkMessageId: messageId });
    moveHome(app, runId, t.id, messageId);
  })().catch((e) => console.warn("[omem] 回复后记录这件事在哪里聊失败：", (e as Error).message));
}

/** Answering the asker on Feishu: MentionChannel.reply, registered by lark-mentions.ts. Off while the Feishu module is. */
export const larkReply: NonNullable<MentionChannel["reply"]> = {
  mode: (app, kind) => (moduleEnabled("lark") ? app.config.mentions.reply.lark[kind] : "off"),
  setMode: (app, kind, mode) => {
    app.config.mentions.reply.lark[kind] = mode;
    saveConfig(app.config, app.home);
  },
  how: replyHow,
  send: (app, runId, text, by) => sendMentionReply(app, runId, text, by),
  draft: async (app, runId, m, text) => (await draftMentionReply(app, runId, m, text)).id,
  drafts: { ready, present, take, giveBack, keep, sent, dropped, restEnded, waiting, close, answered },
};
