import { deliverAnswer } from "../messages/answer.ts";
import { larkConfig, type LarkConfig } from "../module/config.ts";
import { rawModuleSection } from "../../../../kernel/modules/config.ts";
import { larkMainIds } from "../identity/open-id.ts";
import { inChat as memberInChat } from "../identity/lark-credential-confirm.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, dbTurn } from "../../../../core/db.ts";
import { identitiesOf } from "../../../../core/users.ts";
import { threadMessages } from "../../../../kernel/agent/session/threads.ts";
import { LARK_SUGGESTION_FALLBACK_MS } from "../../../../kernel/asks/asks.ts";
import type { ChannelInstance, ChatAddress, SendMeta, SentRef } from "../../../../kernel/channels/contract.ts";
import { currentBot, withBot } from "../bot-context.ts";
import { answerNote } from "../bot/messages.ts";
import type { BotRef } from "../bot/lark-bots.ts";
import { markLarkSent, ownerReactionsSeen } from "../cards/lark-feedback.ts";
import { releaseDeferredAsks, type larkAskParts } from "../cards/lark-asks.ts";
import { setTurnCard, startProgress, turnCard } from "../cards/lark-progress.ts";
import { larkActor } from "../lark-cli.ts";
import { readMessageIds } from "../lark-read.ts";
import { buildCard, larkClientFor, larkOwnerOpenId, larkPrivateChat, openLarkTopic, reactLark, sendLark, updateLarkCard, uploadLark, type Target } from "../messages/lark-send.ts";
import { larkThread, replyProgress } from "./thread.ts";

/** The contract has reaction caps; its callable react entry is still missing. */
export type LarkChannelInstance = ChannelInstance & { react(ref: SentRef, emoji: string): Promise<void> };

/** One application's bot identity, with the main bot's existing card outlets when it starts. */
export function larkChannelInstance(app: App, bot: BotRef, parts?: ReturnType<typeof larkAskParts> & { notice: ChannelInstance["notice"] }): LarkChannelInstance {
  const id = bot === "main" ? "lark" : `lark:${bot}`;
  // An instance without an app still describes the channel; its deep links return null.
  const raw = rawModuleSection(app, "lark");
  const section = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const extra = Array.isArray(section.bots) ? section.bots.find((b): b is Pick<LarkConfig["bots"][number], "id" | "appId" | "userId"> =>
    b && typeof b === "object" && b.id === bot && typeof b.appId === "string"
      && (b.userId === undefined || typeof b.userId === "string")) : undefined;
  const appId = bot === "main" ? larkMainIds(app).appId : extra?.appId;
  const ownerUserId = extra?.userId ?? "owner";
  const externalId = async (userId: string) => userId === ownerUserId ? larkOwnerOpenId(app, bot)
    : (await identitiesOf(app, userId)).find(i => i.channel === id && i.kind === "alias" && (!i.app_id || i.app_id === (extra?.appId ?? larkMainIds(app).appId)))?.external_id;
  // `asCaller` on the main instance names no bot: sendLark posts as the bot in the async context.
  const botFor = (meta: SendMeta) => meta.asCaller && bot === "main" ? undefined : bot;
  const target = async (to: ChatAddress, meta: SendMeta = {}): Promise<Target> => {
    const own = { bot: botFor(meta), runId: meta.runId, conversationId: meta.conversationId, purpose: meta.purpose as Target["purpose"],
      ...(meta.dedupeKey ? { uuid: meta.dedupeKey } : {}) };
    // A reply to the message itself: no chat id, so the message places it, its @names and a recalled one's fallback.
    if (to.underMessage && to.replyTo) return { replyTo: to.replyTo, inThread: to.underMessage.inThread !== false, ...own };
    const replyTo = to.replyTo ?? (to.topicId ? (await one<{ message_id: string }>(app.db,
      "select message_id from lark_messages where chat_id=? and thread_id=? order by create_ms desc limit 1", to.chatId, to.topicId))?.message_id : undefined);
    if (to.topicId && !replyTo) throw new Error("飞书话题需要一条可回复的消息");
    return { ...(to.chatId.startsWith("ou_") ? { userId: to.chatId } : { chatId: to.chatId }),
      ...(replyTo ? { replyTo, inThread: !!to.topicId } : {}), ...own };
  };
  const refOf = (to: ChatAddress, sent: { messageId: string; chatId?: string; threadId?: string }, channel = id): SentRef => ({
    channel, chatId: sent.chatId ?? to.chatId, messageId: sent.messageId,
    ...(sent.threadId || to.topicId ? { topicId: sent.threadId ?? to.topicId } : {}),
  });
  const send = async (to: ChatAddress, markdown: string, meta: SendMeta) => {
    // Posted as the caller's bot: the ref names that bot's channel.
    const speaker = botFor(meta) ?? currentBot();
    const note = meta.signed ? await answerNote(app, meta.runId ?? null) : undefined;
    return refOf(to, await sendLark(await target(to, meta), meta.plain ? { text: markdown } : { markdown, ...(note ? { note } : {}) }), speaker === "main" ? "lark" : `lark:${speaker}`);
  };
  const inChat = async (chatId: string) => {
    try {
      const response = await larkClientFor(bot).im.chatMembers.isInChat({ path: { chat_id: chatId } });
      return response?.code === 0 && typeof response.data?.is_in_chat === "boolean" ? response.data.is_in_chat : null;
    } catch { return null; }
  };
  return {
    id, provider: "lark", label: extra?.id ?? "飞书", maxLength: 18000,
    caps: { edit: true, topics: true, files: { image: true, file: true }, reactions: { send: true, read: true }, readState: true, members: true },
    owner: () => ownerUserId === "owner" ? larkOwnerOpenId(app, bot) : undefined,
    isOwnApp: (externalId) => !!appId && externalId === appId,
    botLink: () => appId ? `https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(appId)}` : null,
    workLink: (path) => {
      const base = app.config.webUrl?.trim().replace(/\/+$/, "");
      if (!appId || !base || !larkConfig(app).webApp) return null;
      return `https://applink.feishu.cn/client/web_app/open?appId=${encodeURIComponent(appId)}&mode=sidebar&lk_target_url=${encodeURIComponent(`${base}/lark/${path}`)}`;
    },
    notice: false,
    suggestionFallbackMs: LARK_SUGGESTION_FALLBACK_MS,
    ...(parts ? {
      asks: {
        show: (ask) => parts.asks.show(app, ask),
        revised: (ask) => parts.asks.revised(app, ask),
        closed: (ask) => parts.asks.closed(app, ask),
        releaseDeferred: () => releaseDeferredAsks(app),
      },
      view: (view) => parts.view(app, view),
      notice: parts.notice,
    } satisfies Pick<ChannelInstance, "asks" | "view" | "notice"> : {}),
    // asCaller keeps the caller's bot context: lookups while posting (who an @name is) stay as the caller made them.
    send: (to, markdown, meta) => meta.asCaller ? send(to, markdown, meta) : withBot(bot, () => send(to, markdown, meta)),
    direct: async (userId) => {
      const person = await externalId(userId);
      if (!person) return null;
      const chatId = userId === ownerUserId ? (await one<{ value: string }>(app.db,
        "select value from kv where key=?", bot === "main" ? "lark_owner_chat" : `lark_owner_chat:${bot}`))?.value ?? person : person;
      return { channel: id, chatId, kind: "p2p" };
    },
    edit: (ref, markdown) => withBot(bot, () => updateLarkCard(ref.messageId, buildCard({ blocks: [{ markdown }] }), bot)),
    openTopic: (at, opening) => withBot(bot, async (): Promise<ChatAddress> => {
      const topic = await openLarkTopic(at.messageId, opening);
      return { channel: id, chatId: at.chatId, kind: await larkPrivateChat(app, at.chatId) ? "p2p" : "group", topicId: topic.topicId, replyTo: topic.messageId };
    }),
    upload: (to, file, meta) => withBot(bot, async () => refOf(to, await sendLark(await target(to, meta), await uploadLark(file.path, bot)))),
    react: async (ref, emoji) => { await reactLark(ref.messageId, emoji, bot); },
    readState: async (refs, userId) => {
      // The existing reader knows only the installation owner's read state, and returns true or unknown.
      const read = userId === "owner" ? await larkActor.run({ app, userId }, () => readMessageIds(app, refs.map(r => r.messageId))) : new Set<string>();
      return Object.fromEntries(refs.map(r => [r.messageId, read.has(r.messageId) ? true : null]));
    },
    reactionsBy: async (ref, userId) => {
      if (userId === "owner") return ownerReactionsSeen(app, ref.messageId);
      const person = await externalId(userId);
      if (!person) return null;
      const rows = await all<{ emoji: string }>(app.db,
        `select emoji from feedback where message_id=? and bot=? and removed_at is null
          and (actor_id=? or actor_id in (select user_id from lark_people where bot_open_id=?)) limit 100`, ref.messageId, bot, person, person);
      return rows.length ? rows.map(r => r.emoji) : null;
    },
    chat: async (chatId) => {
      const client = larkClientFor(bot);
      const r = await client.im.chat.get({ path: { chat_id: chatId } });
      if (r.code || !r.data) return null;
      const kind = r.data.chat_mode === "p2p" ? "p2p" as const : "group" as const;
      if (kind === "p2p") return { name: r.data.name ?? "", kind };
      const members = await client.im.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: "open_id", page_size: 100 } });
      const basic = { name: r.data.name ?? "", kind };
      if (members.code || members.data?.has_more !== false || members.data.trigger_security_conf_limit) return basic;
      const people = (members.data.items ?? []) as { member_id: string; name?: string }[];
      const users = new Map(people.length ? (await all<{ external_id: string; user_id: string }>(app.db,
        `select i.external_id,i.user_id from identities i join users u on u.id=i.user_id
          where i.channel=? and i.external_id in (${people.map(() => "?").join(",")}) and u.disabled_at is null and u.status='active'`,
        id, ...people.map(m => m.member_id))).map(i => [i.external_id, i.user_id]) : []);
      const owner = larkOwnerOpenId(app, bot);
      if (owner) users.set(owner, ownerUserId);
      return { ...basic, members: people.map(m => ({ externalId: m.member_id, name: m.name ?? "", userId: users.get(m.member_id) ?? null, bot: false })) };
    },
    async groups() {
      const out: { id: string; name: string }[] = [];
      for (let page: string | undefined; ;) {
        const r = await larkClientFor(bot).im.chat.list({ params: { page_size: 100, ...(page ? { page_token: page } : {}) } });
        if (r.code) throw new Error(`飞书没有给出机器人所在的群：${r.msg ?? r.code}`);
        for (const c of r.data?.items ?? []) if (c.chat_id) out.push({ id: c.chat_id, name: c.name || "没有名字的群" });
        page = r.data?.has_more ? r.data.page_token : undefined;
        if (!page) return out;
      }
    },
    inChat,
    async groupMention(chatId, userId) {
      const person = await externalId(userId);
      if (!person || !await inChat(chatId)) return null;
      const chat = await larkClientFor(bot).im.chat.get({ path: { chat_id: chatId } });
      if (chat.data?.chat_mode !== "group" && chat.data?.chat_mode !== "topic") return null;
      if (!await memberInChat(bot, chatId, person, "open_id")) return null;
      // 事项标题是正文，里面写的飞书标签不能再 @ 到其他人。
      return text => `<at user_id="${person}"></at> ${text.replace(/<at\b/gi, "＜at")}`;
    },
    progress: async (to, runId, options) => {
      if (options?.reply) return replyProgress(app, bot, to, runId, options.reply.answersOwner);
      const at = await target(to, { runId, purpose: "progress" });
      let markdown = "";
      const pending = withBot(bot, () => dbTurn(async () => {
        if (at.replyTo) return startProgress(app, { chatId: to.chatId, messageId: at.replyTo, inThread: !!to.topicId }, runId);
        const messageId = await turnCard(app, runId) ?? (await sendLark(at, { card: buildCard({ title: "处理中", blocks: [{ markdown: "正在处理" }] }) })).messageId;
        await setTurnCard(app, runId, messageId);
        return { messageId,
          finish: async (answer: string) => {
            const holder = await deliverAnswer(app, { chatId: to.chatId, replyTo: messageId, runId, uuid: `reply-${runId}` }, messageId, answer);
            await setTurnCard(app, runId, null);
            return holder;
          },
          fail: (message: string) => updateLarkCard(messageId, buildCard({ title: "没有完成", color: "red", blocks: [{ markdown: message }] }), bot),
        };
      }));
      return {
        update: (text) => withBot(bot, async () => { markdown = text; await updateLarkCard((await pending).messageId, buildCard({ title: "处理中", blocks: [{ markdown: text }] }), bot); }),
        close: (ok) => withBot(bot, async () => {
          const p = await pending;
          if (ok) { const holder = await p.finish(markdown); await markLarkSent(app, holder, { purpose: "answer", runId, chatId: to.chatId, bot }); }
          else { await p.fail(markdown); await setTurnCard(app, runId, null); }
        }),
      };
    },
    thread: larkThread(app),
  };
}
