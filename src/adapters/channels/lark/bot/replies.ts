import { updateThread, type Thread } from "../../../../kernel/agent/session/threads.ts";
import { homeOf, noteAnchor, replyAnchor } from "../../../../kernel/agent/host/home.ts";
import { registerThreadSender } from "../../../../kernel/agent/session/inbox.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run } from "../../../../core/db.ts";
import { withBot } from "../bot-context.ts";
import { resolveCitations } from "../../../../kernel/channels/common.ts";
import { showSuggestions } from "../../../../kernel/asks/asks.ts";
import { answerOnCard, sayCard, setTurnCard, turnCard } from "../cards/lark-progress.ts";
import { buildCard, larkBotInfo, sendLark, updateLarkCard } from "../messages/lark-send.ts";
import type { BotRef } from "./lark-bots.ts";
import { larkSenderNames } from "../identity/lark-sender.ts";
import { markLarkSent } from "../cards/lark-feedback.ts";
import { CHAT_GONE, larkErrorText, replyTargetGone } from "../messages/lark-send.ts";
import { endTurnCard, answerNote, type ContentLookups, kv } from "./messages.ts";
import { larkUiLink } from "../ui-link.ts";
import { HttpError, sha256 } from "../../../../core/util.ts";
import { identityOwner, OWNER } from "../../../../core/users.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { holderChat, inChat } from "../identity/lark-credential-confirm.ts";
import { larkConfig } from "../module/config.ts";
import { ownerReplyDestination, samePrivateRecoveryRecipient } from "./reply-destination.ts";

export function registerBotReplies(app: App, ref: BotRef, client: any, channel: string, cfg: { ownerOpenId?: string }) {
  const boundOwner = cfg.ownerOpenId, boundApp = larkConfig(app).appId;
  const boundBot = larkBotInfo(ref)?.openId;
  const noticeBinding = (source: App, userId: string) => {
    const current = larkBotInfo(ref);
    if (source !== app || ref !== "main" || !boundApp || !boundBot || !boundOwner || !current || current.client !== client || current.openId !== boundBot
      || larkConfig(app).appId !== boundApp || larkConfig(app).ownerOpenId !== boundOwner) return null;
    const person = userId === OWNER ? boundOwner : larkOpenIdOf(app, userId);
    if (!person) return null;
    const mapped = identityOwner(app, "lark", person);
    if (mapped !== userId && !(userId === OWNER && mapped === null)) return null;
    return sha256(JSON.stringify([boundApp, boundBot, boundOwner, userId, person]));
  };
  const nameOf = larkSenderNames(app, client);

  /** `rec`: the run and conversation the message answers for (lark-feedback.ts). */
  type Rec = { runId?: string | null; conversationId?: string | null; uuid?: string; onReplyGone?: "chat" | "fail" };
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
  registerThreadSender(channel, (thread, raw, meta, omemId, recovery) => withBot(ref, async () => {
    const [chatId, keyTopic] = (thread.key ?? "").split("#");
    if (!chatId) return;
    const runId = typeof meta.runId === "string" ? meta.runId : null;
    const assertRecovery = () => {
      if (recovery && (!recovery.recheck() || larkConfig(app).appId !== boundApp || larkConfig(app).ownerOpenId !== boundOwner))
        throw new HttpError(403, "恢复回复时原收件授权已失效");
    };
    if (recovery) {
      assertRecovery();
      if (thread.settings.group === true) {
        const where = await holderChat(app, recovery.userId, thread);
        if (!where || !await inChat(where.bot, where.chatId, where.target, where.type))
          throw new HttpError(403, "恢复回复时，原发起人已不是群成员或无法辨认");
      } else if (thread.settings.group !== false || thread.userId !== recovery.userId
        || !samePrivateRecoveryRecipient(app, thread.id, runId, recovery.userId, ref)) {
        throw new HttpError(403, "无法确认保存回复的私聊归属");
      }
      assertRecovery();
    }
    const text = uiReplyText(app, raw, meta);
    try {
      await postToThread(thread, chatId, keyTopic, text, meta, omemId, runId, assertRecovery);
    } catch (e) {
      // The topic or chat is gone for the bot (deleted, bot removed): the owner's private chat, saying what it follows up.
      if (recovery && (CHAT_GONE.test(larkErrorText(e)) || (typeof meta.autoFollowId === "string" && replyTargetGone(e))))
        throw new HttpError(403, "原群、话题或通知锚点已失效");
      if (recovery || meta.interim === true || !CHAT_GONE.test(larkErrorText(e)) || ownerPrivateChat(chatId)) throw e;
      // A different recipient is a new disclosure, even for a retry. Never trust a cached chat id.
      const target = () => ref === "main" && boundApp && larkConfig(app).appId === boundApp ? ownerReplyDestination(app, thread.id, meta, boundOwner) : null;
      const owner = target();
      if (!owner) throw e;
      const line = homeOf(app, runId);
      const lead = `（${line ? `「${truncateTitle(line.title)}」的后续` : "后续消息"}：原来的${keyTopic || thread.settings.lastTopicId ? "话题" : "群"}发不进去了，改发在这里）\n\n`;
      // Moving to a direct message must not widen how citations from the original chat are rendered.
      const markdown = await resolveCitations(app, text, { ...citationScope(meta, runId), chatId });
      if (target() !== owner) throw e;
      const posted = await sendLark({ userId: owner, bot: "main", purpose: "answer", runId, conversationId: thread.id }, { markdown: lead + markdown });
      run(app.db, "update messages set meta = json_set(meta, '$.larkMessageId', ?, '$.fallback', 'owner-chat') where id = ?", posted.messageId, omemId);
    }
  }), noticeBinding);

  // Only the chat or topic itself being gone (CHAT_GONE) moves a result to the owner's private chat: a
  // recalled message it replied to is handled by sendLark, which posts in the same chat instead.
  const ownerPrivateChat = (chatId: string) => chatId === kv(app, "lark_owner_chat");
  const truncateTitle = (t: string) => (t.length > 40 ? `${t.slice(0, 40)}…` : t);

  async function postToThread(thread: Thread, chatId: string, keyTopic: string | undefined, raw: string, meta: Record<string, unknown>, omemId: string, runId: string | null, assertRecovery: () => void) {
    const topic = thread.settings.lastTopicId ?? keyTopic;
    const inThread = meta.recoverReply && topic ? true : typeof meta.larkInThread === "boolean" ? meta.larkInThread : !!topic;
    if (meta.recoverReply && (meta.topLevel || meta.openTopicFrom)) throw new HttpError(403, "恢复回复不能切到群消息或新话题");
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
    if (runId && meta.interim !== true && !meta.recoverReply) {
      const { foldIntoAsk } = await import("../cards/lark-asks.ts");
      const folded = await foldIntoAsk(app, runId, chatId, raw).catch((e) => void console.warn(`[omem] 回答并进提问卡片失败，照常发出：${(e as Error).message}`));
      if (folded) return sent(folded);
    }
    // Internal citations and paths on this machine mean nothing in Feishu.
    const cite = { ...citationScope(meta, runId), chatId };
    const markdown = await resolveCitations(app, raw, cite);
    assertRecovery();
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
      if (markdown.length > 18000) {
        assertRecovery();
        await sendLark({ replyTo: typeof meta.larkReplyTo === "string" ? meta.larkReplyTo : meta.progressMessageId, inThread: inThread, runId, uuid: `reply-tail-${runId}`, ...(meta.recoverReply ? { onReplyGone: "fail" as const } : {}) }, { markdown: markdown.slice(18000) });
      }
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
      const holder = await answerOnCard(spoken, { messageId: anchor, inThread: inThread }, runId, markdown, note);
      markLarkSent(app, holder, { purpose: "answer", runId, chatId, bot: ref });
      await sent(holder);
      return;
    }
    // Inside a topic any of its messages keeps the reply there. In the chat itself a reply quotes,
    // so it quotes only this work's own latest message there, or nothing — never whatever the chat
    // said last (a meeting's conclusion, another task's request).
    const quote = typeof meta.larkReplyTo === "string" ? meta.larkReplyTo : topic ? thread.settings.lastMessageId : replyAnchor(app, runId, thread.id) ?? undefined;
    if (meta.recoverReply && topic && !quote) throw new HttpError(403, "恢复回复找不到原话题的入口");
    if (typeof meta.autoFollowId === "string") {
      const { recordInteraction } = await import("../messages/lark-send.ts");
      const card = buildCard({ blocks: [{ markdown }, { buttons: [{ text: "不用跟进", value: "detach" }] }] });
      const to = quote ? { replyTo: quote, inThread: !!topic, chatId } : { chatId };
      assertRecovery();
      const result = await sendLark({ ...to, conversationId: thread.id, purpose: "progress", uuid: `follow-${omemId}`,
        ...(meta.recoverReply ? { onReplyGone: "fail" as const, beforeSend: assertRecovery } : {}) }, { card });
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
      assertRecovery();
      await sent((await sendLark({ ...to, purpose: "answer", runId: cite.runId, conversationId: thread.id, ...(meta.recoverReply ? { onReplyGone: "fail" as const } : {}) }, { card })).messageId);
      return;
    }
    await sent((await reply(chatId, markdown, quote, inThread, note, { runId: cite.runId, conversationId: thread.id, ...(meta.recoverReply ? { uuid: `reply-${runId ?? omemId}`, onReplyGone: "fail" as const } : {}) })).messageId);
  }

  return { nameOf, reply, lookups };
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
