import type { App } from "../../../../core/app.ts";
import { saveConfig, saveConfigSections } from "../../../../core/config.ts";
import { all, one, run, withinTx, dbBegun, dbTurn, dbAfter } from "../../../../core/db.ts";
import { HttpError, now, truncate } from "../../../../core/util.ts";
import { getRun, setRunOutput } from "../../../../kernel/agent/run/runs.ts";
import { notifyHost } from "../../../../kernel/asks/notify.ts";
import { audit, isOwner } from "../../../../kernel/identity/permissions.ts";
import { mentionSettings, setMemberMentions } from "../../../../kernel/runs/mention-settings.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { runUser } from "../../../../kernel/identity/run-subjects.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { createAsk, markAskSent, type Ask } from "../../../../kernel/asks/asks.ts";
import {
  atAsker, draftMentionReply, DRAFT_HANDLER, DROP, DROP_REASONS, mentionLinkList, mentionLinks, mentionOf, mentionStop, reasonChoice, restAsk, SEND, whereOf,
  type Decided, type DraftHead, type DraftPayload, type DropEffect, type MentionChannel, type MentionInfo, type MentionLinks, type OpenDraft, type Replied,
} from "../../../../loops/mentions/mention-reply.ts";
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
 * For a member (docs/v2/loops/mentions.md “每个人自己的”) only the bot answers, as itself, in a group it is
 * already in: never as the member, never with the owner's identity, never in a private chat.
 *
 * The draft form and 还是继续拟 are separate questions on the same message. bot/actions/ask.ts
 * translates each card's input to its question's answer.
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
async function replyGroup(app: App, to: ForwardTarget, person?: { id: string; name: string }) {
  return asLarkUser(app, (await hostAccount(app)).userId, () => forwardGroup(app, "有人找你", to, person));
}

/** A private chat answered as the owner through a Doubao session (doubao-send.ts), not lark-cli. */
const viaDoubao = (app: App, m: Pick<MentionInfo, "chatKind">) => m.chatKind === "p2p" && app.config.mentions.reply.lark.p2pVia === "signed" && app.config.mentions.reply.lark.signedVia === "doubao";

/** How a reply goes out, in a sentence (the handler's task, the draft card). `you`: “你” on the owner's card. */
async function replyHow(app: App, userId: string, m: Pick<MentionInfo, "chatKind" | "senderName">, you = "本人") {
  if (!await isOwner(app, userId)) return "机器人以自己的身份在对方那条消息的话题里回复";
  if (m.chatKind === "group") return "机器人在对方那条消息的话题里回复（机器人不在群里时先用本人身份把它拉进来）";
  const signature = larkConfig(app).commands.signature;
  if (app.config.mentions.reply.lark.p2pVia === "group") return `拉一个${you}、${m.senderName} 和机器人的群（只建一次），机器人在群里回复`;
  if (viaDoubao(app, m)) return `经豆包以${you}的身份在私聊里发，结尾带“${signature}”，发完读私聊核对`;
  return `以${you}的身份在私聊里发，结尾带“${signature}”`;
}

/** The person as lark-cli (the owner's identity) knows them: capture by the bot records the bot's ids. */
async function cliIdOf(app: App, id: string | null) {
  if (!id) return null;
  return (await one<{ cli_open_id: string | null }>(app.db, "select cli_open_id from lark_people where bot_open_id = ? or cli_open_id = ? limit 1", id, id))?.cli_open_id ?? id;
}
async function botIdOf(app: App, id: string | null) {
  if (!id) return null;
  return (await one<{ bot_open_id: string | null }>(app.db, "select bot_open_id from lark_people where cli_open_id = ? or bot_open_id = ? limit 1", id, id))?.bot_open_id ?? null;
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
async function draftBlocks(app: App, userId: string, m: MentionInfo, text: string, withHead: boolean): Promise<CardBlock[]> {
  const how = m.chatKind === "group" ? "机器人在对方那条消息的话题里回复" : await replyHow(app, userId, m, "你");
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
export async function draftCard(app: App, m: MentionInfo, draft: DraftPayload) {
  const { runId, text, head } = draft;
  const links = mentionLinkBlock(await mentionLinks(app, runId)), userId = await runUser(app, runId);
  return head
    ? buildCard({ title: head.title, color: "orange", blocks: [{ markdown: head.markdown || " " }, ...await draftBlocks(app, userId, m, text, true), ...links] })
    : buildCard({ title: `回复 ${m.senderName} 吗？`, color: "orange", blocks: [...await draftBlocks(app, userId, m, text, false), ...links] });
}

/** Whose card it is, in the main bot's ids: the owner's, or the member's the handling works for. */
const answerer = async (app: App, runId: string) => {
  const userId = await runUser(app, runId);
  return await isOwner(app, userId) ? larkOwnerOpenId(app, "main") : await larkOpenIdOf(app, userId);
};

/** Off while the Feishu module is: the same answer as without a bot. */
function ready() {
  if (!moduleEnabled("lark")) throw new HttpError(400, "没有配置飞书机器人，没法回复");
}

/**
 * The card the owner sends the reply from. With `head` (the handling's reminder) it is one card: the
 * reminder on top, the draft under it — not a draft card and a reminder card about the same message.
 * `to`: where the reminder goes (the notification sink's target); else their private chat with the bot.
 * Returns the interaction's id and the card's message id.
 */
async function present(app: App, askId: string, m: MentionInfo, draft: DraftPayload, to?: Record<string, unknown>) {
  ready();
  const person = await answerer(app, draft.runId), host = await isOwner(app, await runUser(app, draft.runId));
  const dm = host ? (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'"))?.value : undefined;
  if (host ? !to && !person && !dm : !person) throw new HttpError(400, "主机器人还不知道你是谁，没法发草稿卡片");
  const card = await draftCard(app, m, draft);
  if (draft.head) await (await import("../hooks/rules-cards.ts")).appendMentionContinue(app, draft.runId, card);
  const target = (to ?? (dm ? { chatId: dm, bot: "main" } : { userId: person!, bot: "main" })) as Parameters<typeof sendLark>[0];
  const sent = await sendLark({ ...target, runId: draft.runId, purpose: "card" } as Parameters<typeof sendLark>[0], { card });
  const chatId = (target as { chatId?: string }).chatId ?? dm ?? null;
  const id = await recordInteraction(app, { messageId: sent.messageId, chatId, conversationId: null, runId: draft.runId, purpose: "ask", allowed: person ? [person] : [], payload: { askId, runId: draft.runId, text: draft.text, ...(draft.head ? { head: draft.head } : {}) }, bot: "main" });
  await setContext(app, askId, { card: id });
  await markAskSent(app, askId);
  return { id, messageId: sent.messageId };
}

/** A draft's question context, and 还是继续拟's (`ended`: the card it was offered on, without its button). */
type DraftContext = { runId?: unknown; text?: unknown; head?: DraftHead; card?: string; shown?: Record<string, unknown>; ended?: CardSpec };
const contextOf = async (app: App, askId: string) => JSON.parse((await one<{ context: string | null }>(app.db, "select context from asks where id = ?", askId))?.context ?? "{}") as DraftContext;
async function setContext(app: App, askId: string, more: Partial<DraftContext>) {
  await run(app.db, "update asks set context = ? where id = ?", JSON.stringify({ ...await contextOf(app, askId), ...more }), askId);
}

async function cardOf(app: App, askId: string) {
  const id = (await contextOf(app, askId)).card;
  return id ? await one<{ id: string; message_id: string; bot: string | null }>(app.db,
    "select id, message_id, bot from card_interactions where id = ? and purpose = 'ask' and message_id is not null", id) : undefined;
}

/** Stop taking clicks while the answer is being processed. */
async function take(app: App, askId: string, by: string) {
  const c = await cardOf(app, askId);
  if (!c) return {};
  if (!(await run(app.db, "update card_interactions set status = 'done', handled_at = ?, handled_by = ? where id = ? and status = 'open'", now(), by, c.id)).changes) throw new HttpError(409, "已经处理过了");
  return { shown: { messageId: c.message_id, bot: c.bot } };
}

/** Not sent: the card stays usable for another try. */
async function giveBack(app: App, askId: string) {
  await withinTx(app.db, async () => {
    const c = await cardOf(app, askId);
    if (c) await run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", c.id);
  });
}

/** Kept with the question for when its card is drawn again (draftAskCard). */
const keepCard = (app: App, askId: string, card: Record<string, unknown>) => setContext(app, askId, { shown: card });

/**
 * What the decision left on the card, put on it now however it was answered: on the web; or a click,
 * whose callback stops waiting after a moment (lark-asks.ts handleAskAction) while a send may take longer.
 */
async function keep(app: App, askId: string, card: Record<string, unknown>) {
  await keepCard(app, askId, card);
  const c = await cardOf(app, askId);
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
async function withUndo(app: App, payload: DraftPayload, m: MentionInfo, shown: Shown | undefined, rested: boolean, card: CardSpec): Promise<CardSpec> {
  if (!rested || !shown?.messageId) return card;
  const person = await answerer(app, payload.runId);
  const rest = { runId: payload.runId, channel: m.channel ?? "lark", kind: m.chatKind, card };
  const ask = await createAsk(app, restAsk(rest, await runUser(app, payload.runId)));
  const id = await recordInteraction(app, { messageId: shown.messageId, chatId: null, conversationId: null, runId: payload.runId, purpose: "ask", allowed: person ? [person] : [], payload: { askId: ask.id, ...rest }, ...(shown.bot ? { bot: shown.bot } : {}) });
  await setContext(app, ask.id, { card: id });
  await markAskSent(app, ask.id);
  return withRestButton(card);
}

/** 还是继续拟's card (cards/renderers/mentions.ts): waiting, the card with its button; answered, what came of it; lapsed, the card with why. */
export async function restAskCard(app: App, ask: Ask): Promise<Record<string, unknown>> {
  const ctx = await contextOf(app, ask.id);
  if (ask.status !== "pending" && ctx.shown) return ctx.shown;
  // Every 还是继续拟 question carries it (mention-reply.ts restAsk).
  const base = ctx.ended as CardSpec;
  if (ask.status === "pending") return buildCard(withRestButton(base));
  return buildCard({ ...base, blocks: [...base.blocks, { note: `${ask.lapsedAs || "已失效"}${ask.lapsed ? `：${ask.lapsed}` : ""}` }] });
}

/** 还是继续拟 done (mention-reply.ts keepDrafting): the card as it was, with what changed. */
function restEnded(_app: App, payload: { kind: "p2p" | "group"; card?: unknown }, ended: boolean) {
  const base = (payload.card as CardSpec | undefined) ?? { title: "没有回复", color: "grey", blocks: [] };
  return buildCard({ ...base, blocks: [...base.blocks, { note: ended ? `已改回：${payload.kind === "p2p" ? "私聊" : "群"}里找你的消息照常拟回复` : "已经在照常拟回复" }] });
}

/** A draft turned down: the card says what was decided and what it does from now on. */
async function dropped(app: App, payload: DraftPayload, m: MentionInfo, decided: Decided & { verdict: string; words: string | null }, effect: DropEffect, shown?: Shown) {
  const spec = { title: "没有回复", color: "grey", blocks: [{ markdown: `${whereOf(m)}：${truncate(payload.text, 600)}` }, ...decidedBlocks(decided)] };
  return buildCard(await withUndo(app, payload, m, shown, effect.rested, withHead(payload, { ...spec, blocks: [...spec.blocks, ...effectBlocks(effect)] })));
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
    void dbTurn(() => sendMentionReply(app, payload.runId, text, "owner", true)).then(async (r) => dbAfter(async () => {
      const unchecked = (r as { outcome?: string }).outcome === "unverified";
      const onCard = await settle(card({ title: unchecked ? "已发出（未核对）" : "已回复", color: unchecked ? "orange" : "green", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送：${r.where}${r.note}` })] }));
      // The card could not be changed (it still says 正在发送): the result is said once, apart. An unchecked one was already said.
      if (!onCard && !unchecked) await notifyHost(app, { title: `已回复 ${m.senderName}`, body: `${r.where}${r.note}\n\n发出的内容：\n${truncate(text, 1500)}`, runId: payload.runId, link: `#/runs/${payload.runId}` });
    })).catch(async (e) => dbAfter(async () => {
      await settle(card({ title: "没有发出", color: "red", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送，但没有发出去：${truncate((e as Error).message.split("\n")[0], 200)}` })] }));
      if ((e as { told?: boolean }).told) return;
      await notifyHost(app, { title: `回复 ${m.senderName} 没有成功`, body: `${(e as Error).message}\n\n这条没有发出去，也不会自动再发。要回的话请你自己在和 ${m.senderName} 的私聊里回。\n\n要发的内容：\n${truncate(text, 1500)}`, runId: payload.runId, link: `#/runs/${payload.runId}` });
    })); await dbBegun();
    return card({ title: "正在经豆包发送", color: "blue", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: "确认发送：经豆包以你的身份在私聊里发，发完核对后结果会更新在这张卡片上" })] });
  }
  const r = await sendMentionReply(app, payload.runId, text, "owner", true);
  return card({ title: "已回复", color: "green", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送：${r.where}${r.note}` })] });
}

/** Pending draft questions with a card in the chat, oldest first. */
async function waiting(app: App, since: string): Promise<OpenDraft[]> {
  type Row = { id: string; run_id: string; payload: string; ask_id: string };
  return (await all<Row>(app.db, `with pending as (
      select id, created_at, context from asks where status = 'pending' and created_at > ? and context like ? order by created_at limit 50
    )
    select c.id, c.run_id, c.payload, a.id ask_id
    from pending a join card_interactions c on c.id = json_extract(a.context, '$.card')
    where c.purpose = 'ask' and c.status = 'open' and c.message_id is not null and c.run_id is not null
    order by a.created_at`, since, `%"handler":"${DRAFT_HANDLER}"%`))
    .map((c) => ({ id: c.id, runId: c.run_id, payload: JSON.parse(c.payload) as DraftPayload, askId: c.ask_id }));
}

/** Closes the draft's card before anyone clicks it; false when a click (or another pass) closed it first. */
async function close(app: App, d: OpenDraft) {
  return (await run(app.db, "update card_interactions set status = 'done', handled_at = ?, handled_by = 'owner-answered' where id = ? and status = 'open'", now(), d.id)).changes > 0;
}

/** The draft card once the owner answered there themselves: grey, what they wrote, what was found folded, the draft not sent, what it does from now on. */
export async function answeredSpec(app: App, m: MentionInfo, payload: DraftPayload, said: { text: string }, effect: { line: string }): Promise<CardSpec> {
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
      ...mentionLinkBlock(await mentionLinks(app, payload.runId)),
    ],
  };
}

/**
 * The owner answered there themselves while the card waited (mention-reply.ts settleAnsweredDrafts): the
 * card turns grey — “你已经自己回了” with the start of what they wrote. A card that cannot be changed
 * stays as it is; nothing else is sent.
 */
async function answered(app: App, d: OpenDraft, m: MentionInfo, said: { text: string }, effect: DropEffect) {
  const row = await one<{ message_id: string; bot: string | null }>(app.db, "select message_id, bot from card_interactions where id = ?", d.id);
  if (!row?.message_id) return;
  const card = buildCard(await withUndo(app, d.payload, m, { messageId: row.message_id, bot: row.bot }, effect.rested, await answeredSpec(app, m, d.payload, said, effect)));
  await keepCard(app, d.askId, card);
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
export async function draftAskCard(app: App, ask: Ask): Promise<Record<string, unknown>> {
  const ctx = await contextOf(app, ask.id);
  const draft: DraftPayload = { runId: String(ctx.runId ?? ""), text: String(ctx.text ?? ""), ...(ctx.head ? { head: ctx.head } : {}) };
  if (ask.status !== "pending" && ctx.shown) return ctx.shown;
  const m = await mentionOf(app, draft.runId);
  if (ask.status === "pending" && m) return draftCard(app, m, draft);
  const where = m ? `${whereOf(m)}：` : "";
  const verdict = ask.status === "pending" ? "找不到这次处理" : `${ask.lapsedAs || "已失效"}${ask.lapsed ? `：${ask.lapsed}` : ""}`;
  return buildCard(withHead(draft, { title: "没有回复", color: "grey", blocks: [{ markdown: `${where}${truncate(draft.text, 600)}` }, ...decidedBlocks({ verdict, at: ask.answeredAt, timeZone: app.config.timezone })] }));
}

/** 发送 uses the edited text. An empty reply is declined without a reason. */
export function draftCardClick(name: string | undefined, formValue: unknown) {
  const form = (formValue && typeof formValue === "object" ? formValue : {}) as { reply?: unknown; reason?: unknown; why?: unknown };
  const dropped = name === "drop";
  if (!dropped && typeof form.reply === "string" && form.reply.trim()) return { f_send: SEND, text: form.reply };
  const reason = dropped ? reasonChoice(typeof form.reason === "string" && form.reason ? form.reason : "no-need") : null;
  const words = dropped && typeof form.why === "string" ? form.why : null;
  return { f_send: DROP, ...(reason ? { f_reason: reason } : {}), ...(words ? { text: words } : {}) };
}

/**
 * Send the reply. `by`: auto (the handler, under the owner's standing permission: the handling's `reply`
 * is auto only when the settings and the triage both allow it) or owner (sent from a draft card).
 * The work's home follows the reply (agents/home.ts): what it says later goes where the talk now is.
 */
async function sendMentionReply(app: App, runId: string, text: string, by: "auto" | "owner", fromDraft = false): Promise<Replied & { note: string }> {
  const m = await mentionOf(app, runId);
  if (!m) throw new HttpError(404, "找不到这次处理");
  if (by === "auto" && m.reply !== "auto") throw new HttpError(403, "本人没有允许这次自动回复对方");
  const userId = await runUser(app, runId), host = await isOwner(app, userId);
  // Asked again right before it leaves: the member may have turned this off or left since.
  const stopped = await mentionStop(app, runId);
  if (stopped) throw new HttpError(409, stopped);
  if (!host && m.chatKind !== "group") throw new HttpError(403, "私聊里不能替成员回复");
  const prev = (await getRun(app, runId)).output.mentionReply as Partial<Replied> & { draft?: string } | undefined;
  if (prev?.via && !fromDraft) throw new HttpError(409, "这次已经回复过对方");
  const cfg = moduleEnabled("lark") ? larkConfig(app) : null;
  if (!cfg?.enabled || !cfg.appId) throw new HttpError(400, "没有配置飞书机器人，没法回复");
  let r: Replied;
  let note = "";
  if (m.chatKind === "group") {
    // A member's goes out only where the bot already is: the owner's identity is not used to bring it in.
    if (host) note = (await replyGroup(app, { chatId: m.chatId, name: m.chatName, kind: "group" })).note;
    const at = await botIdOf(app, m.senderId);
    const posted = await sendLark({ replyTo: m.lastMessageId, inThread: true, runId, purpose: "answer" }, { markdown: atAsker(text, m.senderName, at) });
    r = { via: "group", by, at: new Date().toISOString(), messageId: posted.messageId, chatId: m.chatId, where: `在${whereOf(m)}里 ${m.senderName} 那条消息的话题里` };
    if (host) follow(app, runId, m.chatId, posted.threadId ?? m.topicId, m.chatName, posted.messageId, atAsker(text, m.senderName, null));
  } else if (app.config.mentions.reply.lark.p2pVia === "group") {
    const person = await cliIdOf(app, m.senderId);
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
  await audit(app, by === "owner" ? await runUser(app, runId) : "agent", "lark.mention-reply", r.chatId, { runId, via: r.via, by, messageId: r.messageId, triggeredBy: m.messageIds, text: truncate(text, 1000) });
  await setRunOutput(app, runId, { mentionReply: r });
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
  const d = await sendViaDoubao(app, { body, to: await recipientOf(app, m.senderId, m.senderName, m.chatId), runId });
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
  await audit(app, by === "owner" ? await runUser(app, runId) : "agent", "lark.mention-reply", m.chatId, {
    runId, via: "doubao", by, ok: d.ok, outcome: d.outcome, report: d.report, problem: d.problem, raw: d.raw, doubaoSession: d.sessionId, doubaoApp: d.appId,
    messageId: d.messageId, triggeredBy: m.messageIds, text: truncate(text, 1000),
  });
  await setRunOutput(app, runId, { mentionReply: r });
  // Sent and checked needs no message of its own: the owner's click shows it on the card they clicked
  // (sent above), an automatic reply is told in the handling's reminder. Not sent, or sent but not
  // checked, the owner hears about however it was sent: what happened and what is theirs to do.
  if (d.outcome !== "verified") {
    const todo = d.outcome === "unverified"
      ? `豆包说已经发出，但没能读这个私聊来核对。请打开和 ${m.senderName} 的私聊看一眼：发出去了就不用管，没有的话请你自己回一句。`
      : d.outcome === "mismatch"
        ? `私聊里读到的和要发的不一样。请打开和 ${m.senderName} 的私聊看一眼实际发了什么，不对的话请你自己更正。不会自动再发。`
        : `这条没有发出去，也不会自动再发。要回的话请你自己在和 ${m.senderName} 的私聊里回。`;
    await notifyHost(app, {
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
  void dbTurn(async () => {
    const { resolveThread, addMessage } = await import("../../../../kernel/agent/session/threads.ts");
    const { moveHome } = await import("../../../../kernel/agent/host/home.ts");
    const { hostCaptureSpace } = await import("../../../../kernel/identity/capture-space.ts");
    const t = (await resolveThread(app, { channel: "lark", chatId, topicId: topicId ?? undefined, isGroup: true, title, spaceId: await hostCaptureSpace(app, "lark", chatId), userId: await runUser(app, runId) })).thread;
    // No run on the message: the reply's outcome is followed in the chat (lark_sent), not counted again here.
    await addMessage(app, t.id, "assistant", text, null, { mentionReply: runId, larkMessageId: messageId });
    await moveHome(app, runId, t.id, messageId);
  }).catch((e) => console.warn("[omem] 回复后记录这件事在哪里聊失败：", (e as Error).message));
}

/** Answering the asker on Feishu: MentionChannel.reply, registered by lark-mentions.ts. Off while the Feishu module is. */
export const larkReply: NonNullable<MentionChannel["reply"]> = {
  mode: async (app, userId, kind) => (moduleEnabled("lark") ? (await mentionSettings(app, userId)).reply.lark[kind] : "off"),
  setMode: async (app, userId, kind, mode) => {
    if (!await isOwner(app, userId)) return setMemberMentions(app, userId, kind === "group" ? { "reply.group": mode } : {});
    if (mode === "auto") {
      const mentions = structuredClone(app.config.mentions);
      mentions.reply.lark[kind] = mode;
      return saveConfigSections(app, { mentions });
    }
    // A step back to drafts still takes effect immediately, even if it cannot be saved.
    app.config.mentions.reply.lark[kind] = mode;
    await saveConfig(app.config, app.home);
  },
  how: replyHow,
  send: (app, runId, text, by) => sendMentionReply(app, runId, text, by),
  draft: async (app, runId, m, text) => (await draftMentionReply(app, runId, m, text)).id,
  drafts: { ready, present, take, giveBack, keep, sent, dropped, restEnded, waiting, close, answered },
};
