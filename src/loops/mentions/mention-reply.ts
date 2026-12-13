import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { notifyHost } from "../../kernel/asks/notify.ts";
import { OWNER } from "../../core/users.ts";
import { HttpError, now, truncate } from "../../core/util.ts";
import { getRun, setRunOutput } from "../../kernel/agent/run/runs.ts";
import type { MentionInfo, Replied } from "./channel.ts";
import { mentionOf } from "./mentions.ts";
import { DROP_REASONS, noteDecision, noteOwnerAnswered, ownerAnswered, reasonLabel, REFUSALS } from "./reply-learn.ts";
import { afterRefusal, endReplyRest, suggestReplyPromotion } from "./reply-ladder.ts";
import type { CardBlock, CardSpec } from "../../adapters/channels/lark/messages/lark-send.ts";

/**
 * Answering the person who looked for the owner on Feishu (docs/v2/loops/mentions.md “回复对方”; the tool
 * and its checks are src/loops/mentions/mentions.ts replyToAsker), only through what omem already does in
 * Feishu: in a group the bot replies in a topic under their message (the owner's identity only brings
 * omem's own bot in when it is not there); a private chat is answered in a group of the owner, them and
 * the bot (made once, the one a rule's forward uses) or, when the owner chose so, as the owner in that
 * chat with the signature of /ai — through lark-cli, or through a one-off Doubao session where the
 * tenant keeps lark-cli from sending (`signedVia: doubao`, doubao-send.ts; checked by reading the chat
 * back). Draft: the owner sends it from a card. Auto: the owner's standing
 * permission in settings → 渠道 → 有人找你 (`mentions.reply.lark`), and only when the triage found it
 * can move on alone. Every reply goes to audit_events.
 */

const whereOf = (m: Pick<MentionInfo, "chatKind" | "senderName" | "chatName">) => (m.chatKind === "p2p" ? `和 ${m.senderName} 的私聊` : `群「${m.chatName}」`);

/** A private chat answered as the owner through a Doubao session (doubao-send.ts), not lark-cli. */
const viaDoubao = (app: App, m: Pick<MentionInfo, "chatKind">) => m.chatKind === "p2p" && app.config.mentions.reply.lark.p2pVia === "signed" && app.config.mentions.reply.lark.signedVia === "doubao";

/** How a reply goes out, in a sentence (the handler's task, the draft card). `you`: “你” on the owner's card. */
export function replyHow(app: App, m: Pick<MentionInfo, "chatKind" | "senderName">, you = "本人") {
  if (m.chatKind === "group") return "机器人在对方那条消息的话题里回复（机器人不在群里时先用本人身份把它拉进来）";
  const signature = app.config.lark.commands.signature;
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

/** What the reminder said, kept on a card that carries the draft too (the decided card keeps it). */
export type DraftHead = { title: string; markdown: string };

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
export async function draftCard(app: App, runId: string, m: MentionInfo, text: string, head?: DraftHead) {
  const { buildCard } = await import("../../adapters/channels/lark/messages/lark-send.ts");
  const { mentionLinkBlock, mentionLinks } = await import("./mention-card.ts");
  const links = mentionLinkBlock(mentionLinks(app, runId));
  return head
    ? buildCard({ title: head.title, color: "orange", blocks: [{ markdown: head.markdown || " " }, ...draftBlocks(app, m, text, true), ...links] })
    : buildCard({ title: `回复 ${m.senderName} 吗？`, color: "orange", blocks: [...draftBlocks(app, m, text, false), ...links] });
}

/**
 * The card the owner sends the reply from. With `head` (the handling's reminder) it is one card: the
 * reminder on top, the draft under it — not a draft card and a reminder card about the same message.
 * `to`: where the reminder goes (the notification sink's target); else the owner's private chat.
 * Returns the interaction's id and the card's message id.
 */
export async function draftMentionReply(app: App, runId: string, m: MentionInfo, text: string, head?: DraftHead, to?: Record<string, unknown>) {
  const { recordInteraction, sendLark, larkOwnerOpenId } = await import("../../adapters/channels/lark/messages/lark-send.ts");
  const owner = larkOwnerOpenId(app, "main");
  const dm = one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'")?.value;
  if (!to && !owner && !dm) throw new HttpError(400, "主机器人还不知道你是谁，没法发草稿卡片");
  const card = await draftCard(app, runId, m, text, head);
  const target = (to ?? (dm ? { chatId: dm, bot: "main" } : { userId: owner!, bot: "main" })) as Parameters<typeof sendLark>[0];
  const sent = await sendLark({ ...target, runId, purpose: "card" } as Parameters<typeof sendLark>[0], { card });
  const chatId = (target as { chatId?: string }).chatId ?? dm ?? null;
  const id = recordInteraction(app, { messageId: sent.messageId, chatId, conversationId: null, runId, purpose: "mention-reply", allowed: owner ? [owner] : [], payload: { runId, text, ...(head ? { head } : {}) }, bot: "main" });
  return { id, messageId: sent.messageId };
}

export type DraftPayload = { runId: string; text: string; head?: DraftHead };

/** The draft card's decided look: the reminder it carried on top (when it did), then what became of the draft. */
function withHead(payload: Pick<DraftPayload, "head">, spec: { title: string; color: string; blocks: CardBlock[] }): CardSpec {
  // A reminder carrying the draft keeps what it said; only the draft part becomes the decision.
  const head = payload.head;
  return head ? { ...spec, title: head.title, blocks: [{ markdown: head.markdown || " " }, { markdown: `**${spec.title}**` }, ...spec.blocks] } : spec;
}

/**
 * What a draft turned down does from now on, in a sentence for the card (“记下了：…”), and whether it
 * started a rest from drafts for that kind of chat (reply-ladder.ts) — said once, with 还是继续拟.
 */
function dropEffect(app: App, m: MentionInfo, reason: string | null, note: string | null): { line: string; rested: boolean } {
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

/** The card's line after a draft was turned down: what it does from now on. */
function effectBlocks(effect: { line: string }): CardBlock[] {
  return effect.line ? [{ markdown: `<font color='grey'>记下了：${effect.line}。</font>` }] : [];
}

/**
 * The card as it ends after a turned-down draft; when that began a rest from drafts and the card can be
 * changed later (`shown`), with 还是继续拟 — answered through a second interaction on the same card (the
 * draft's own is done), which keeps the card without the button.
 */
async function withUndo(app: App, payload: DraftPayload, m: MentionInfo, shown: { messageId: string; bot?: string | null } | undefined, rested: boolean, card: CardSpec): Promise<CardSpec> {
  if (!rested || !shown?.messageId) return card;
  const { recordInteraction, larkOwnerOpenId } = await import("../../adapters/channels/lark/messages/lark-send.ts");
  const owner = larkOwnerOpenId(app, "main");
  recordInteraction(app, { messageId: shown.messageId, chatId: null, conversationId: null, runId: payload.runId, purpose: "mention-reply-rest", allowed: owner ? [owner] : [], payload: { runId: payload.runId, channel: m.channel ?? "lark", kind: m.chatKind, card }, ...(shown.bot ? { bot: shown.bot } : {}) });
  return { ...card, blocks: [...card.blocks, { buttons: [{ text: "还是继续拟", value: "keep-drafting" }] }] };
}

/** 还是继续拟 on the card that said drafting rests (lark-actions.ts): drafts again for that kind of chat. Returns the card to show. */
export async function keepDrafting(app: App, payload: { channel?: string; kind?: string; card?: CardSpec }) {
  const kind = payload.kind === "p2p" ? "p2p" : "group";
  const ended = endReplyRest(app, payload.channel, kind);
  const { buildCard } = await import("../../adapters/channels/lark/messages/lark-send.ts");
  const base = payload.card ?? { title: "没有回复", color: "grey", blocks: [] };
  return buildCard({ ...base, blocks: [...base.blocks, { note: ended ? `已改回：${kind === "p2p" ? "私聊" : "群"}里找你的消息照常拟回复` : "已经在照常拟回复" }] });
}

/** The owner answered the draft card (lark-actions.ts). Returns the card to show instead. `note`: their sentence on what was wrong. */
export async function decideMentionReply(app: App, payload: DraftPayload, send: boolean, edited: string | null, by: string, reason: string | null = null, shown?: { messageId: string; bot?: string | null }, note: string | null = null) {
  const { buildCard: build, decidedBlocks } = await import("../../adapters/channels/lark/messages/lark-send.ts");
  const buildCard = (spec: { title: string; color: string; blocks: CardBlock[] }) => build(withHead(payload, spec));
  const m = mentionOf(app, payload.runId);
  const text = (edited ?? payload.text).trim();
  const decided = { by, at: new Date().toISOString(), timeZone: app.config.timezone };
  if (!m) throw new HttpError(404, "找不到这次处理");
  if (!send || !text) {
    const known = reason && reason in DROP_REASONS || reason === "verbose" ? reason : null;
    const words = known && !REFUSALS.includes(known) && note?.trim() ? note.trim() : null;
    audit(app, OWNER, "lark.mention-reply.drop", m.chatId, { runId: payload.runId, reason: known, ...(words ? { note: truncate(words, 300) } : {}) });
    noteDecision(app, payload.runId, "dropped", null, known, words);
    // The owner keeps this one: what the handling would have followed after the reply is not followed.
    (await import("../intake/listen-problems.ts")).dropProblemOf(app, payload.runId, `本人没有发这条回复${known ? `（${reasonLabel(known)}）` : ""}，不再跟`);
    const why = known ? reasonLabel(known) : "";
    const effect = dropEffect(app, m, known, words);
    const spec = { title: "没有回复", color: "grey", blocks: [{ markdown: `${whereOf(m)}：${truncate(payload.text, 600)}` }, ...decidedBlocks({ ...decided, verdict: why ? `决定不发（${why}）` : "决定不发", words })] };
    return build(await withUndo(app, payload, m, shown, effect.rested, withHead(payload, { ...spec, blocks: [...spec.blocks, ...effectBlocks(effect)] })));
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
  if (viaDoubao(app, m)) {
    // Doubao and the check after it take far longer than a card callback may. The result comes back onto
    // this card (the owner just clicked it): sent and checked needs no message of its own. Not sent, or
    // sent but not checked, the owner hears about apart (doubaoReply), with what there is for them to do.
    const settle = async (card: Record<string, unknown>) => {
      if (!shown?.messageId) return false;
      try {
        await (await import("../../adapters/channels/lark/messages/lark-send.ts")).updateLarkCard(shown.messageId, card, shown.bot);
        return true;
      } catch (e) {
        console.warn(`[omem] 回复结果没有写回卡片：${(e as Error).message}`);
        return false;
      }
    };
    void sendMentionReply(app, payload.runId, text, "owner", true).then(async (r) => {
      const unchecked = (r as { outcome?: string }).outcome === "unverified";
      const onCard = await settle(buildCard({ title: unchecked ? "已发出（未核对）" : "已回复", color: unchecked ? "orange" : "green", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送：${r.where}${r.note}` })] }));
      // The card could not be changed (it still says 正在发送): the result is said once, apart. An unchecked one was already said.
      if (!onCard && !unchecked) notifyHost(app, { title: `已回复 ${m.senderName}`, body: `${r.where}${r.note}\n\n发出的内容：\n${truncate(text, 1500)}`, runId: payload.runId, link: `#/runs/${payload.runId}` });
    }).catch(async (e) => {
      await settle(buildCard({ title: "没有发出", color: "red", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送，但没有发出去：${truncate((e as Error).message.split("\n")[0], 200)}` })] }));
      if ((e as { told?: boolean }).told) return;
      notifyHost(app, { title: `回复 ${m.senderName} 没有成功`, body: `${(e as Error).message}\n\n这条没有发出去，也不会自动再发。要回的话请你自己在和 ${m.senderName} 的私聊里回。\n\n要发的内容：\n${truncate(text, 1500)}`, runId: payload.runId, link: `#/runs/${payload.runId}` });
    });
    return buildCard({ title: "正在经豆包发送", color: "blue", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: "确认发送：经豆包以你的身份在私聊里发，发完核对后结果会更新在这张卡片上" })] });
  }
  const r = await sendMentionReply(app, payload.runId, text, "owner", true);
  return buildCard({ title: "已回复", color: "green", blocks: [{ markdown: truncate(text, 1500) }, ...decidedBlocks({ ...decided, verdict: `确认发送：${r.where}${r.note}` })] });
}

/** How far back draft cards still waiting are looked at for the owner's own answer (the pending list counts two days). */
const OPEN_DRAFT_MS = 2 * 86400_000;

/**
 * The owner answered there themselves while a draft card waited (capture read their message,
 * lark-mentions.ts): the card is settled — grey, “你已经自己回了” with the start of what they wrote, what
 * the assistant found folded, and the link to the message — and the sample says 我自己回 with their words.
 * Nobody is asked to click anything. A card that cannot be changed stays as it is; nothing else is sent.
 * `chatId`: only drafts about that chat. Returns how many were settled.
 */
export async function settleAnsweredDrafts(app: App, chatId?: string) {
  const since = new Date(Date.now() - OPEN_DRAFT_MS).toISOString();
  const open = all<{ id: string; message_id: string | null; run_id: string; payload: string; bot: string | null }>(app.db,
    "select id, message_id, run_id, payload, bot from card_interactions where purpose = 'mention-reply' and status = 'open' and created_at > ? and run_id is not null order by created_at limit 50", since);
  let settled = 0;
  for (const c of open) {
    let m: MentionInfo | null = null;
    try {
      m = mentionOf(app, c.run_id);
    } catch { /* the run is gone */ }
    if (!m || (chatId && m.chatId !== chatId)) continue;
    const said = ownerAnswered(app, m);
    if (!said) continue;
    // The owner's click and this may meet: whichever closes the card first decides.
    if (!run(app.db, "update card_interactions set status = 'done', handled_at = ?, handled_by = 'owner-answered' where id = ? and status = 'open'", now(), c.id).changes) continue;
    settled++;
    noteOwnerAnswered(app, c.run_id, said, false);
    (await import("../intake/listen-problems.ts")).dropProblemOf(app, c.run_id, "本人在那里自己回了，不再跟");
    if (!c.message_id) continue;
    const payload = JSON.parse(c.payload) as DraftPayload;
    const effect = dropEffect(app, m, "self", null);
    const { buildCard } = await import("../../adapters/channels/lark/messages/lark-send.ts");
    const card = buildCard(await withUndo(app, payload, m, { messageId: c.message_id, bot: c.bot }, effect.rested, await answeredSpec(app, c.run_id, m, payload, said, effect)));
    try {
      await (await import("../../adapters/channels/lark/messages/lark-send.ts")).updateLarkCard(c.message_id, card, c.bot);
    } catch (e) {
      console.warn(`[omem] 你已经自己回了，但草稿卡片没能改：${(e as Error).message}`);
    }
  }
  return settled;
}

/** The draft card once the owner answered there themselves: grey, what they wrote, what was found folded, the draft not sent, what it does from now on. */
export async function answeredSpec(app: App, runId: string, m: MentionInfo, payload: DraftPayload, said: { text: string }, effect: { line: string }): Promise<CardSpec> {
  const { mentionLinkBlock, mentionLinks } = await import("./mention-card.ts");
  const { cardText } = await import("../../adapters/channels/lark/messages/lark-send.ts");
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
      ...mentionLinkBlock(mentionLinks(app, runId)),
    ],
  };
}

/**
 * Send the reply. `by`: auto (the handler, under the owner's standing permission) or owner (clicked).
 * The work's home follows the reply (agents/home.ts): what it says later goes where the talk now is.
 */
export async function sendMentionReply(app: App, runId: string, text: string, by: "auto" | "owner", fromDraft = false): Promise<Replied & { note: string }> {
  const m = mentionOf(app, runId);
  if (!m) throw new HttpError(404, "找不到这次处理");
  const prev = getRun(app, runId).output.mentionReply as Partial<Replied> & { draft?: string } | undefined;
  if (prev?.via && !fromDraft) throw new HttpError(409, "这次已经回复过对方");
  const cfg = app.config.lark;
  if (!cfg.enabled || !cfg.appId) throw new HttpError(400, "没有配置飞书机器人，没法回复");
  const { sendLark } = await import("../../adapters/channels/lark/messages/lark-send.ts");
  let r: Replied;
  let note = "";
  if (m.chatKind === "group") {
    const { targetChat } = await import("../rules/forward.ts");
    note = (await targetChat(app, "有人找你", { chatId: m.chatId, name: m.chatName, kind: "group" })).note;
    const at = botIdOf(app, m.senderId);
    const sent = await sendLark({ replyTo: m.lastMessageId, inThread: true, runId, purpose: "answer" }, { markdown: atAsker(text, m.senderName, at) });
    r = { via: "group", by, at: new Date().toISOString(), messageId: sent.messageId, chatId: m.chatId, where: `在${whereOf(m)}里 ${m.senderName} 那条消息的话题里` };
    follow(app, runId, m.chatId, sent.threadId ?? m.topicId, m.chatName, sent.messageId, atAsker(text, m.senderName, null));
  } else if (app.config.mentions.reply.lark.p2pVia === "group") {
    const { targetChat } = await import("../rules/forward.ts");
    const person = cliIdOf(app, m.senderId);
    const t = await targetChat(app, "有人找你", { chatId: m.chatId, name: m.senderName, kind: "p2p" }, person ? { id: person, name: m.senderName } : undefined);
    note = t.note;
    const posted = `**${m.senderName} 在私聊里问${m.what ? `：${m.what}` : ""}**\n\n${text}`;
    const sent = await sendLark({ chatId: t.chatId, runId, purpose: "answer" }, { markdown: posted });
    r = { via: "p2p-group", by, at: new Date().toISOString(), messageId: sent.messageId, chatId: t.chatId, where: `在你、${m.senderName} 和机器人的群里` };
    follow(app, runId, t.chatId, null, `和${m.senderName}`, sent.messageId, posted);
  } else if (viaDoubao(app, m)) {
    return doubaoReply(app, runId, m, text, by);
  } else {
    const { larkCli } = await import("../../adapters/channels/lark/lark-cli.ts");
    const { larkMarkdown } = await import("../../adapters/channels/lark/cards/lark-markdown.ts");
    const body = larkMarkdown(`${text}\n\n${cfg.commands.signature}`.trim());
    const v = await larkCli(["im", "+messages-send", "--as", "user", "--chat-id", m.chatId, "--markdown", body, "--idempotency-key", `omem-m-${runId}`.slice(0, 50), "--format", "json"], 60_000);
    r = { via: "signed", by, at: new Date().toISOString(), messageId: String(v?.data?.message_id ?? v?.message_id ?? "") || null, chatId: m.chatId, where: `以你的身份在和 ${m.senderName} 的私聊里（带署名）` };
  }
  audit(app, by === "owner" ? OWNER : "agent", "lark.mention-reply", r.chatId, { runId, via: r.via, by, messageId: r.messageId, triggeredBy: m.messageIds, text: truncate(text, 1000) });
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
  const { sendViaDoubao, recipientOf, doubaoOutcomeLine } = await import("../../adapters/backends/doubao/doubao-send.ts");
  const body = `${text}\n\n${app.config.lark.commands.signature}`.trim();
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
  audit(app, by === "owner" ? OWNER : "agent", "lark.mention-reply", m.chatId, {
    runId, via: "doubao", by, ok: d.ok, outcome: d.outcome, report: d.report, problem: d.problem, raw: d.raw, doubaoSession: d.sessionId, doubaoApp: d.appId,
    messageId: d.messageId, triggeredBy: m.messageIds, text: truncate(text, 1000),
  });
  setRunOutput(app, runId, { mentionReply: r });
  // Sent and checked needs no message of its own: the owner's click shows it on the card they clicked
  // (decideMentionReply), an automatic reply is told in the handling's reminder. Not sent, or sent but
  // not checked, the owner hears about however it was sent: what happened and what is theirs to do.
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
    const { resolveThread, addMessage } = await import("../../kernel/agent/session/threads.ts");
    const { moveHome } = await import("../../kernel/agent/host/home.ts");
    const { hostCaptureSpace } = await import("../../kernel/identity/capture-space.ts");
    const t = resolveThread(app, { channel: "lark", chatId, topicId: topicId ?? undefined, isGroup: true, title, spaceId: hostCaptureSpace(app, chatId), userId: OWNER }).thread;
    // No run on the message: the reply's outcome is followed in the chat (lark_sent), not counted again here.
    addMessage(app, t.id, "assistant", text, null, { mentionReply: runId, larkMessageId: messageId });
    moveHome(app, runId, t.id, messageId);
  })().catch((e) => console.warn("[omem] 回复后记录这件事在哪里聊失败：", (e as Error).message));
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

