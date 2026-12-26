import { deliverAnswer } from "../messages/answer.ts";
import { maskPhones, pastAudit } from "../messages/audit.ts";
import { updateThread, type Thread } from "../../../../kernel/agent/session/threads.ts";
import { homeOf, noteAnchor, replyAnchor } from "../../../../kernel/agent/host/home.ts";
import { registerThreadSender } from "../../../../kernel/agent/session/inbox.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, dbTurn } from "../../../../core/db.ts";
import { withBot } from "../bot-context.ts";
import { resolveCitations } from "../../../../kernel/channels/common.ts";
import { showSuggestions } from "../../../../kernel/asks/asks.ts";
import { sayCard, setTurnCard, turnCard } from "../cards/lark-progress.ts";
import { buildCard, sendLark, updateLarkCard } from "../messages/lark-send.ts";
import type { BotRef } from "./lark-bots.ts";
import { larkSenderNames } from "../identity/lark-sender.ts";
import { markLarkSent } from "../cards/lark-feedback.ts";
import { rewriteChoice, rewriteLine } from "../cards/pair-rewrite.ts";
import { CHAT_GONE, larkErrorText } from "../messages/lark-send.ts";
import { endTurnCard, answerNote, type ContentLookups, type Inbound, kv } from "./messages.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { larkUiLink } from "../ui-link.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { OWNER } from "../../../../core/users.ts";

export function registerBotReplies(app: App, ref: BotRef, client: any, channel: string, cfg: { ownerOpenId?: string }) {
  const nameOf = larkSenderNames(app, client);

  /** `rec`: the run and conversation the message answers for (lark-feedback.ts). */
  type Rec = { runId?: string | null; conversationId?: string | null; uuid?: string };
  const reply = (chatId: string, markdown: string, replyTo?: string, inThread = false, note?: string, rec: Rec = {}) =>
    sendLark(replyTo ? { replyTo, inThread, chatId, ...rec } : { chatId, ...rec }, { markdown, ...(note ? { note } : {}) });

  /**
   * Group names for shared group cards: the bot can only read groups it is in, so fall back to
   * what personal capture already knows, then to the owner's lark-cli (read-only).
   */
  const sharedChatNames = new Map<string, string | null>();
  const lookups: ContentLookups = {
    chatName: async (chatId) => {
      if (sharedChatNames.has(chatId)) return sharedChatNames.get(chatId)!;
      let name: string | null = (await one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ? and name != ''", chatId))?.name ?? null;
      if (!name) {
        const r = await client.im.chat.get({ path: { chat_id: chatId } }).catch(() => null);
        name = r?.data?.name || null;
      }
      if (!name) {
        const { larkCli } = await import("../lark-cli.ts");
        const v = await larkCli(["api", "GET", `/open-apis/im/v1/chats/${chatId}`, "--as", "user"], 20_000).catch(() => null);
        name = (v?.data?.name as string | undefined) || null;
      }
      sharedChatNames.set(chatId, name);
      return name;
    },
    userName: (openId) => nameOf(openId),
    children: async (messageId) => {
      const r = (await client.request({ method: "GET", url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, params: { user_id_type: "open_id" } })) as {
        data?: { items?: { message_id?: string; msg_type?: string; body?: { content?: string }; sender?: { id?: string } }[] };
      };
      const items = (r.data?.items ?? []).filter((i) => i.message_id !== messageId);
      return Promise.all(items.map(async (i) => dbTurn(async () => ({ sender: i.sender?.id ? await nameOf(i.sender.id) : "?", type: i.msg_type ?? "text", content: i.body?.content ?? "" }))));
    },
  };


  // Later results for a thread (delegated agents…) go back to the same chat, inside the topic when there is one.
  registerThreadSender(channel, (thread, raw, meta, omemId) => withBot(ref, async () => {
    const [chatId, keyTopic] = (thread.key ?? "").split("#");
    if (!chatId) return;
    const runId = typeof meta.runId === "string" ? meta.runId : null;
    const text = uiReplyText(app, raw, meta);
    const at = { runId, conversationId: thread.id };
    try {
      // Words said on the way are replaced by the answer: a refused one is only skipped.
      if (meta.interim === true) await postToThread(thread, chatId, keyTopic, text, meta, omemId, runId);
      else {
        const folded = typeof meta.details === "string" ? meta.details : "";
        await pastAudit(app, { ...at, folded }, text, (body, stage) => postToThread(thread, chatId, keyTopic, body,
          stage && folded ? { ...meta, details: stage === "masked" ? maskPhones(folded) : "" } : meta, omemId, runId));
      }
    } catch (e) {
      // The topic or chat is gone for the bot (deleted, bot removed): the private chat of the person the
      // conversation belongs to (the owner's chat with the bot, a member's own), saying what it follows up.
      if (meta.interim === true || !CHAT_GONE.test(larkErrorText(e)) || await ownerPrivateChat(chatId)) throw e;
      const own = thread.userId === OWNER;
      const person = own ? cfg.ownerOpenId : await larkOpenIdOf(app, thread.userId);
      const to = own && await kv(app, "lark_owner_chat") ? { chatId: (await kv(app, "lark_owner_chat"))! } : person ? { userId: person } : null;
      if (!to) throw e;
      const line = await homeOf(app, runId);
      const lead = `（${line ? `「${truncateTitle(line.title)}」的后续` : "后续消息"}：原来的${keyTopic || thread.settings.lastTopicId ? "话题" : "群"}发不进去了，改发在这里）\n\n`;
      const markdown = await resolveCitations(app, text, { ...citationScope(meta, runId), chatId: "chatId" in to ? to.chatId : undefined });
      const posted = await pastAudit(app, at, markdown, body => sendLark({ ...to, bot: "main", purpose: "answer", runId, conversationId: thread.id }, { markdown: lead + body }));
      await run(app.db, "update messages set meta = json_set(meta, '$.larkMessageId', ?, '$.fallback', 'owner-chat') where id = ?", posted.messageId, omemId);
    }
  }));

  // Only the chat or topic itself being gone (CHAT_GONE) moves a result to the owner's private chat: a
  // recalled message it replied to is handled by sendLark, which posts in the same chat instead.
  const ownerPrivateChat = async (chatId: string) => chatId === await kv(app, "lark_owner_chat");
  const truncateTitle = (t: string) => (t.length > 40 ? `${t.slice(0, 40)}…` : t);

  async function interimMessages(threadId: string, runId: string) {
    return all<{ id: string; text: string; created_at: string; meta: string }>(app.db, `select id, text, created_at, meta from messages
        where conversation_id = ? and role = 'assistant' and json_extract(meta, '$.interim') = 1 and json_extract(meta, '$.runId') = ?
        order by created_at, rowid`, threadId, runId);
  }

  async function postToThread(thread: Thread, chatId: string, keyTopic: string | undefined, raw: string, meta: Record<string, unknown>, omemId: string, runId: string | null) {
    const topic = thread.settings.lastTopicId ?? keyTopic;
    // What it became in Feishu: a later citation of it (`msg:`) opens the chat at it; in the work's
    // home it is what the work's next post replies to (agents/home.ts).
    const sent = async (id: string | undefined) => {
      if (!id) return;
      await run(app.db, "update messages set meta = json_set(meta, '$.larkMessageId', ?) where id = ?", id, omemId);
      if (meta.interim === true) return;
      await noteAnchor(app, runId, thread.id, id);
      if (runId) await showSuggestions(app, runId).catch((e) => console.warn("[omem] 回答后的确认卡片发送失败：", (e as Error).message));
    };
    // It asked the owner on a card here and the answer only says that again: into the card, not a second message.
    if (runId && meta.interim !== true) {
      const { foldIntoAsk } = await import("../cards/lark-asks.ts");
      const folded = await foldIntoAsk(app, runId, chatId, raw).catch((e) => void console.warn(`[omem] 回答并进提问卡片失败，照常发出：${(e as Error).message}`));
      if (folded) return sent(folded);
    }
    // Internal citations and paths on this machine mean nothing in Feishu.
    const cite = { ...citationScope(meta, runId), chatId };
    const markdown = await resolveCitations(app, raw, cite);
    if (meta.interim === true) {
      // Everything the turn said on the way sits on one card, appended in place: only the first
      // line posts a message. The turn's answer replaces the card (below, and where the bot replies).
      const said = runId ? await interimMessages(thread.id, runId) : [];
      const lines = await Promise.all(said.filter((m) => m.id !== omemId).map(async (m) => dbTurn(async () => ({ at: m.created_at, markdown: await resolveCitations(app, m.text, cite) }))));
      const card = sayCard([...lines, { at: said.find((m) => m.id === omemId)?.created_at ?? new Date().toISOString(), markdown }], app.config.timezone);
      const open = runId ? await turnCard(app, runId) : null;
      if (open && await updateLarkCard(open, card).then(() => true, () => false)) return sent(open);
      // A turn no Feishu message started (an option picked on a card) still speaks inside its topic, like its answer does.
      const to = typeof meta.larkReplyTo === "string" ? { replyTo: meta.larkReplyTo, inThread: meta.larkInThread === true, chatId }
        : topic && thread.settings.lastMessageId ? { replyTo: thread.settings.lastMessageId, inThread: true, chatId } : { chatId };
      const posted = await sendLark({ ...to, purpose: "progress", conversationId: thread.id }, { card });
      if (runId) await setTurnCard(app, runId, posted.messageId);
      return sent(posted.messageId);
    }
    const note = await answerNote(app, runId);
    const { checkId } = (meta.pairRewrite ?? {}) as { checkId?: string };
    const extras = checkId ? rewriteChoice(app, { chatId, conversationId: thread.id, runId }, checkId, note) : rewriteLine(app, runId, note);
    if (runId && meta.failed === true) await endTurnCard(app, runId, chatId);
    const finalAnswer = meta.failed !== true && (meta.recoverReply || Array.isArray(meta.replyTo));
    if (runId && finalAnswer) {
      let card = typeof meta.progressMessageId === "string" ? meta.progressMessageId : await turnCard(app, runId);
      // Older retries cleared the card id before sending. The interim message still names that card.
      if (!card && meta.recoverReply) {
        const interim = (await interimMessages(thread.id, runId)).at(-1);
        const id = interim && JSON.parse(interim.meta).larkMessageId;
        if (typeof id === "string") card = id;
      }
      if (card) {
        const anchor = typeof meta.larkReplyTo === "string" ? meta.larkReplyTo : card;
        const holder = await deliverAnswer(app, { chatId, replyTo: anchor,
          inThread: typeof meta.larkInThread === "boolean" ? meta.larkInThread : !!topic,
          runId, conversationId: thread.id, uuid: `reply-${runId}` }, card, markdown, note, extras);
        await setTurnCard(app, runId, null);
        await markLarkSent(app, holder, { purpose: "answer", runId, chatId, bot: ref });
        await sent(holder);
        return;
      }
    }
    // Inside a topic any of its messages keeps the reply there. In the chat itself a reply quotes,
    // so it quotes only this work's own latest message there, or nothing — never whatever the chat
    // said last (a meeting's conclusion, another task's request).
    const quote = typeof meta.larkReplyTo === "string" ? meta.larkReplyTo : topic ? thread.settings.lastMessageId : await replyAnchor(app, runId, thread.id) ?? undefined;
    if (typeof meta.autoFollowId === "string") {
      const { recordInteraction } = await import("../messages/lark-send.ts");
      const card = buildCard({ blocks: [{ markdown }, { buttons: [{ text: "不用跟进", value: "detach" }] }] });
      const to = quote ? { replyTo: quote, inThread: !!topic, chatId } : { chatId };
      const result = await sendLark({ ...to, conversationId: thread.id, purpose: "progress", uuid: `follow-${omemId}` }, { card });
      await recordInteraction(app, { messageId: result.messageId, chatId, conversationId: thread.id, runId: null,
        purpose: "supervisor", allowed: [], payload: { longTaskId: meta.autoFollowId } });
      return sent(result.messageId);
    }
    // First message of a multi-agent work topic: open the topic from the request message.
    if (!topic && typeof (meta as { openTopicFrom?: unknown }).openTopicFrom === "string") {
      const opened = await sendLark({ replyTo: String(meta.openTopicFrom), inThread: true, runId: cite.runId, conversationId: thread.id }, { markdown, note });
      // Keep Feishu's thread id as is (omt_…): replies inside the topic arrive with the same id,
      // so they resolve to this work conversation instead of starting a second one.
      if (opened.threadId) {
        await run(
          app.db,
          "update conversations set external_id = ?, settings = json_set(coalesce(settings,'{}'), '$.lastMessageId', ?), updated_at = ? where id = ?",
          `${chatId}#${opened.threadId}`,
          opened.messageId,
          new Date().toISOString(),
          thread.id,
        );
      }
      await sent(opened.messageId);
      return;
    }
    // News of its own (a meeting's conclusion): the chat itself, not the topic last written in; the chat
    // then continues there (its suggestion card follows it).
    if (meta.topLevel) {
      const posted = await sendLark({ chatId, purpose: "answer", runId: cite.runId, conversationId: thread.id }, { markdown, ...(note ? { note } : {}) });
      await updateThread(app, thread.id, { settings: { ...thread.settings, lastTopicId: null, lastMessageId: posted.messageId } });
      await sent(posted.messageId);
      return;
    }
    // A digest carries the agent's full report: one message, the answer on top and the record folded below.
    const details = typeof meta.details === "string" && meta.details.trim() ? String(meta.details) : "";
    if (details) {
      const { buildCard } = await import("../messages/lark-send.ts");
      const card = buildCard({ wide: true, blocks: [{ markdown }, { fold: { title: String(meta.detailsTitle ?? "完整记录"), markdown: await resolveCitations(app, details, cite) } }, ...(note ? [{ note }] : [])] });
      const to = quote ? { replyTo: quote, inThread: !!topic, chatId } : { chatId };
      await sent((await sendLark({ ...to, purpose: "answer", runId: cite.runId, conversationId: thread.id }, { card })).messageId);
      return;
    }
    const inThread = typeof meta.larkInThread === "boolean" ? meta.larkInThread : !!topic;
    const rec = { runId: cite.runId, conversationId: thread.id, ...(meta.recoverReply ? { uuid: `reply-${runId ?? omemId}` } : {}) };
    if (finalAnswer && runId) await sent(await deliverAnswer(app, { ...rec, runId, chatId, replyTo: quote, inThread }, null, markdown, note, extras));
    else await sent((await reply(chatId, markdown, quote, inThread, note, rec)).messageId);
  }

  const groupAnswer = async (m: Inbound, who: (m: Inbound) => string | null | Promise<string | null>, spoken: (m: Inbound, verbatim: boolean) => string) => {
    for (const claim of extensions("groupAnswers")) {
      if (!await claim.enabled(app)) continue;
      const userId = await who(m);
      const text = spoken(m, true).trim();
      if (!userId || !text) return false;
      const { chatId, messageId, rootId, topicId } = m;
      // 和采集的 parentOf 一样，话题里默认带的根消息不算引用。
      const parentId = topicId && m.parentId === rootId ? undefined : m.parentId;
      if (await claim.take(app, { chatId, messageId, parentId, rootId, topicId, userId, text, at: Number(m.createTime) })) return true;
    }
    return false;
  };
  return { nameOf, reply, lookups, groupAnswer };
}

/** A failed view falls back to text with the same access, without finishing the turn a second time. */
function citationScope(meta: Record<string, unknown>, runId: string | null) {
  return typeof meta.viewRunId === "string" ? { runId: meta.viewRunId, directOnly: true, keepLabel: true } : { runId };
}

/** Convert the link appended by the ask or view's text fallback. */
function uiReplyText(app: App, text: string, meta: Record<string, unknown>) {
  if (typeof meta.ask === "string") {
    const { web, target } = larkUiLink(app, meta.ask);
    return text.replace(`在网页上填写：${web}\n`, `在网页上填写：${target}\n`);
  }
  if (typeof meta.view === "string") {
    const { web, target } = larkUiLink(app, meta.view);
    return text.replace(`[在网页上查看](${web})`, `[在网页上查看](${target})`);
  }
  return text;
}
