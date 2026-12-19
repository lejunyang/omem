import { updateThread, type Thread } from "../../../../kernel/agent/session/threads.ts";
import { homeOf, noteAnchor, replyAnchor } from "../../../../kernel/agent/host/home.ts";
import { registerThreadSender } from "../../../../kernel/agent/session/inbox.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run } from "../../../../core/db.ts";
import { withBot } from "../bot-context.ts";
import { resolveCitations } from "../../../../kernel/channels/common.ts";
import { showSuggestions } from "../../../../kernel/asks/asks.ts";
import { answerOnCard, sayCard, setTurnCard, turnCard } from "../cards/lark-progress.ts";
import { buildCard, sendLark, updateLarkCard } from "../messages/lark-send.ts";
import type { BotRef } from "./lark-bots.ts";
import { larkSenderNames } from "../identity/lark-sender.ts";
import { markLarkSent } from "../cards/lark-feedback.ts";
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
      let name: string | null = one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ? and name != ''", chatId)?.name ?? null;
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
      return Promise.all(items.map(async (i) => ({ sender: i.sender?.id ? await nameOf(i.sender.id) : "?", type: i.msg_type ?? "text", content: i.body?.content ?? "" })));
    },
  };


  // Later results for a thread (delegated agents…) go back to the same chat, inside the topic when there is one.
  registerThreadSender(channel, (thread, raw, meta, omemId) => withBot(ref, async () => {
    const [chatId, keyTopic] = (thread.key ?? "").split("#");
    if (!chatId) return;
    const runId = typeof meta.runId === "string" ? meta.runId : null;
    const text = uiReplyText(app, raw, meta);
    try {
      await postToThread(thread, chatId, keyTopic, text, meta, omemId, runId);
    } catch (e) {
      // The topic or chat is gone for the bot (deleted, bot removed): the private chat of the person the
      // conversation belongs to (the owner's chat with the bot, a member's own), saying what it follows up.
      if (meta.interim === true || !CHAT_GONE.test(larkErrorText(e)) || ownerPrivateChat(chatId)) throw e;
      const own = thread.userId === OWNER;
      const person = own ? cfg.ownerOpenId : larkOpenIdOf(app, thread.userId);
      const to = own && kv(app, "lark_owner_chat") ? { chatId: kv(app, "lark_owner_chat")! } : person ? { userId: person } : null;
      if (!to) throw e;
      const line = homeOf(app, runId);
      const lead = `（${line ? `「${truncateTitle(line.title)}」的后续` : "后续消息"}：原来的${keyTopic || thread.settings.lastTopicId ? "话题" : "群"}发不进去了，改发在这里）\n\n`;
      const markdown = await resolveCitations(app, text, { ...citationScope(meta, runId), chatId: "chatId" in to ? to.chatId : undefined });
      const posted = await sendLark({ ...to, bot: "main", purpose: "answer", runId, conversationId: thread.id }, { markdown: lead + markdown });
      run(app.db, "update messages set meta = json_set(meta, '$.larkMessageId', ?, '$.fallback', 'owner-chat') where id = ?", posted.messageId, omemId);
    }
  }));

  // Only the chat or topic itself being gone (CHAT_GONE) moves a result to the owner's private chat: a
  // recalled message it replied to is handled by sendLark, which posts in the same chat instead.
  const ownerPrivateChat = (chatId: string) => chatId === kv(app, "lark_owner_chat");
  const truncateTitle = (t: string) => (t.length > 40 ? `${t.slice(0, 40)}…` : t);

  async function postToThread(thread: Thread, chatId: string, keyTopic: string | undefined, raw: string, meta: Record<string, unknown>, omemId: string, runId: string | null) {
    const topic = thread.settings.lastTopicId ?? keyTopic;
    // What it became in Feishu: a later citation of it (`msg:`) opens the chat at it; in the work's
    // home it is what the work's next post replies to (agents/home.ts).
    const sent = async (id: string | undefined) => {
      if (!id) return;
      run(app.db, "update messages set meta = json_set(meta, '$.larkMessageId', ?) where id = ?", id, omemId);
      if (meta.interim === true) return;
      noteAnchor(app, runId, thread.id, id);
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
      const said = runId ? all<{ id: string; text: string; created_at: string }>(app.db, `select id, text, created_at from messages
        where conversation_id = ? and role = 'assistant' and json_extract(meta, '$.interim') = 1 and json_extract(meta, '$.runId') = ?
        order by created_at, rowid`, thread.id, runId) : [];
      const lines = await Promise.all(said.filter((m) => m.id !== omemId).map(async (m) => ({ at: m.created_at, markdown: await resolveCitations(app, m.text, cite) })));
      const card = sayCard([...lines, { at: said.find((m) => m.id === omemId)?.created_at ?? new Date().toISOString(), markdown }], app.config.timezone);
      const open = runId ? turnCard(app, runId) : null;
      if (open && await updateLarkCard(open, card).then(() => true, () => false)) return sent(open);
      // A turn no Feishu message started (an option picked on a card) still speaks inside its topic, like its answer does.
      const to = typeof meta.larkReplyTo === "string" ? { replyTo: meta.larkReplyTo, inThread: meta.larkInThread === true, chatId }
        : topic && thread.settings.lastMessageId ? { replyTo: thread.settings.lastMessageId, inThread: true, chatId } : { chatId };
      const posted = await sendLark({ ...to, purpose: "progress", conversationId: thread.id }, { card });
      if (runId) setTurnCard(app, runId, posted.messageId);
      return sent(posted.messageId);
    }
    const note = answerNote(app, runId);
    // Retry the saved result on its original progress card. This never starts a new AI turn.
    if (typeof meta.progressMessageId === "string" && runId) {
      const head = markdown.slice(0, 18000);
      await updateLarkCard(meta.progressMessageId, buildCard({ blocks: [{ markdown: head || "（没有回答）" }, ...(note ? [{ note }] : [])] }));
      if (markdown.length > 18000) await sendLark({ replyTo: typeof meta.larkReplyTo === "string" ? meta.larkReplyTo : meta.progressMessageId, inThread: typeof meta.larkInThread === "boolean" ? meta.larkInThread : !!topic, runId, uuid: `reply-tail-${runId}` }, { markdown: markdown.slice(18000) });
      markLarkSent(app, meta.progressMessageId, { purpose: "answer", runId, chatId, bot: ref });
      setTurnCard(app, runId, null);
      await sent(meta.progressMessageId);
      return;
    }
    // The turn's own answer (it answers its messages; a failure notice or a note on the way is not
    // one) takes the place of the card it spoke on.
    if (runId && meta.failed === true) await endTurnCard(app, runId, chatId);
    const spoken = runId && meta.failed !== true && Array.isArray(meta.replyTo) ? turnCard(app, runId) : null;
    if (spoken && runId) {
      setTurnCard(app, runId, null);
      const anchor = typeof meta.larkReplyTo === "string" ? meta.larkReplyTo : spoken;
      const holder = await answerOnCard(spoken, { messageId: anchor, inThread: typeof meta.larkInThread === "boolean" ? meta.larkInThread : !!topic }, runId, markdown, note);
      markLarkSent(app, holder, { purpose: "answer", runId, chatId, bot: ref });
      await sent(holder);
      return;
    }
    // Inside a topic any of its messages keeps the reply there. In the chat itself a reply quotes,
    // so it quotes only this work's own latest message there, or nothing — never whatever the chat
    // said last (a meeting's conclusion, another task's request).
    const quote = typeof meta.larkReplyTo === "string" ? meta.larkReplyTo : topic ? thread.settings.lastMessageId : replyAnchor(app, runId, thread.id) ?? undefined;
    if (typeof meta.autoFollowId === "string") {
      const { recordInteraction } = await import("../messages/lark-send.ts");
      const card = buildCard({ blocks: [{ markdown }, { buttons: [{ text: "不用跟进", value: "detach" }] }] });
      const to = quote ? { replyTo: quote, inThread: !!topic, chatId } : { chatId };
      const result = await sendLark({ ...to, conversationId: thread.id, purpose: "progress", uuid: `follow-${omemId}` }, { card });
      recordInteraction(app, { messageId: result.messageId, chatId, conversationId: thread.id, runId: null,
        purpose: "supervisor", allowed: [], payload: { longTaskId: meta.autoFollowId } });
      return sent(result.messageId);
    }
    // First message of a multi-agent work topic: open the topic from the request message.
    if (!topic && typeof (meta as { openTopicFrom?: unknown }).openTopicFrom === "string") {
      const opened = await sendLark({ replyTo: String(meta.openTopicFrom), inThread: true, runId: cite.runId, conversationId: thread.id }, { markdown, note });
      // Keep Feishu's thread id as is (omt_…): replies inside the topic arrive with the same id,
      // so they resolve to this work conversation instead of starting a second one.
      if (opened.threadId) {
        run(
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
      updateThread(app, thread.id, { settings: { ...thread.settings, lastTopicId: null, lastMessageId: posted.messageId } });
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
    await sent((await reply(chatId, markdown, quote, typeof meta.larkInThread === "boolean" ? meta.larkInThread : !!topic, note, { runId: cite.runId, conversationId: thread.id, ...(meta.recoverReply ? { uuid: `reply-${runId ?? omemId}` } : {}) })).messageId);
  }

  const groupAnswer = async (m: Inbound, who: (m: Inbound) => string | null, spoken: (m: Inbound, verbatim: boolean) => string) => {
    for (const claim of extensions("groupAnswers")) {
      if (!claim.enabled(app)) continue;
      const userId = who(m);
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
