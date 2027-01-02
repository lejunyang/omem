import { seqMap } from "../../../core/seq.ts";
import { emitTelemetry } from "../../modules/plugins/telemetry/telemetry.ts";
import { telemetryMessageScope } from "../../modules/plugins/telemetry/telemetry-context.ts";
import { captureSpace } from "../../identity/capture-space.ts";
import { canReadConversation } from "../../../core/users.ts";
import { plainAgentMarkup } from "../../base/agent-markup.ts";
import { noteReply } from "../../../loops/chat/reply-outcomes.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { CONVERSATION_TITLE_MAX, HttpError, json, newId, now, truncate, localStamp } from "../../../core/util.ts";
import { recordCites } from "../../../context/sources/links/cites.ts";
import { anchorAnswer } from "../../../context/sources/links/cite-anchors.ts";
import { appendToSource } from "../../../context/sources/store.ts";
import { clearPersonSessions } from "./person-sessions.ts";
import { requireGuestSpec } from "../prompt/specs.ts";

/**
 * A thread is one line of conversation the assistant keeps context for: a
 * private chat, a group, a topic inside a group, a forum topic, or a web
 * conversation. It is stored in `conversations` (one row per thread) and
 * remembers which agent session it runs in, a rolling summary for cold starts,
 * and its own settings (space, agent spec, linked threads).
 *
 * Keys: `<chatId>` for a whole chat, `<chatId>#<topicId>` for a topic. Whether
 * a group's topics are separate threads is a per-chat setting (`mode`).
 */
export type ThreadSettings = {
  /** Only this conversation; enabled explicitly overrides the global scout switch. */
  pairing?: { double?: { pendingFor: string | null }; watch?: { enabled: boolean }; rewrite?: { enabled: boolean }; scout?: { enabled: boolean; deliver?: "hold" | "followup" }; check?: { enabled: boolean; deliver?: "hold" | "followup" } };
  /** Agent spec that answers in this thread instead of the assistant. */
  spec?: string;
  /** Backend agent profile override (codex, claude…). */
  profile?: string;
  /** Temporary model/effort override for this thread (set with /model); cleared with /model off. */
  model?: string | null;
  effort?: string | null;
  /** The authenticated owner selected this conversation AI in a command or model card. */
  ownerNamedAi?: true;
  /** Member commands affect only that member's turns even when the conversation is shared. */
  memberAi?: Record<string, import("../accounts/member-ai.ts").MemberAiPick>;
  /** The AI chosen when the thread's current agent session started (agents/choose-ai.ts), or the one a failed-over turn moved to; used while nothing above pins one. */
  auto?: { profile: string; model?: string; effort?: string } | null;
  /** A 关注's or a follow-up's conversation: the class of turn its session's AI was chosen for (`watch` while nobody is in it, sessions.ts). */
  autoClass?: string;
  memberAuto?: Record<string, NonNullable<ThreadSettings["auto"]> | null>;
  /** Other threads whose summaries are included as background. */
  links?: string[];
  /** The linked origin of a separate task is navigation only, not investigation context. */
  separatedFrom?: string;
  /** 与 summaryAt 一起定位本会话最后一条已整理的消息。 */
  summaryCursor?: { messageId: string; pending: boolean };
  /** Sources used by the summarizer for this watch conversation. */
  summaryOrigins?: { hash: string; spaces: string[] | null };
  /** Last channel message id seen in this thread (replies go under it, e.g. inside a topic). */
  lastMessageId?: string;
  /** Delivery location is independent of whether topics share a conversation. */
  lastTopicId?: string | null;
  /** Whether the chat is a group (false: a private chat with the bot), as its channel last said. */
  group?: boolean;
  /** /topic explicitly keeps this topic independent, even when the chat uses mode=chat. */
  isolatedTopic?: boolean;
  /** Original conversation and completed turns selected for the owner’s private review. */
  conversationReview?: import("../../../loops/chat/conversation-review.ts").ConversationReview;
  /** An in-chat review session (/review): the card being asked and whether its answer was shown. */
  review?: { cardId: string; stage: "front" | "rate"; goalId?: string; done: number } | null;
  /** Feishu chats this thread's agent may post into, and whether posts are drafts for the owner. */
  lark?: { chats: string[] | null; draft?: boolean };
  /** The version of the owner's work state (agents/work-state.ts) this thread's agent was last given. */
  itemId?: string;
  /** A personal situation transcript is indexed in the owner’s personal space. */
  situation?: string;
  instructionScene?: string;
  focusSeen?: { hash: string; turn: number };
  workStateSeen?: string | null;
  /** A demonstration's conversation (remote/demos.ts): what is shown, about which 关注 or item, and when. */
  demo?: { goal: string; contextId: string | null; itemId: string | null; startedAt: string; stoppedAt: string | null; organize: "skill" | "lessons" | "none" | null };
};
export type Thread = {
  id: string;
  spaceId: string;
  channel: string;
  key: string | null;
  title: string;
  status: "active" | "archived";
  parentId: string | null;
  summary: string;
  summaryAt: string | null;
  settings: ThreadSettings;
  agentProfile: string | null;
  agentSession: string | null;
  agentCwd: string | null;
  agentTurns: number;
  /** Who started it; turns run as the sender of their messages. */
  userId: string;
  createdAt: string;
  updatedAt: string;
};
type Row = {
  id: string;
  space_id: string;
  channel: string;
  external_id: string | null;
  title: string;
  status: string;
  parent_id: string | null;
  summary: string;
  summary_at: string | null;
  settings: string;
  agent_profile: string | null;
  agent_session: string | null;
  agent_cwd: string | null;
  agent_turns: number;
  user_id: string;
  created_at: string;
  updated_at: string;
};
const toThread = (r: Row): Thread => ({
  id: r.id,
  spaceId: r.space_id,
  channel: r.channel,
  key: r.external_id,
  title: r.title,
  status: r.status === "archived" ? "archived" : "active",
  parentId: r.parent_id,
  summary: r.summary ?? "",
  summaryAt: r.summary_at,
  settings: json(r.settings, {}),
  agentProfile: r.agent_profile,
  agentSession: r.agent_session,
  agentCwd: r.agent_cwd,
  agentTurns: r.agent_turns ?? 0,
  userId: r.user_id ?? "owner",
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function getThread(app: App, id: string): Promise<Thread> {
  const r = await one<Row>(app.db, "select * from conversations where id = ?", id);
  if (!r) throw new HttpError(404, `会话不存在：${id}`);
  return toThread(r);
}
export async function findThread(app: App, id: string): Promise<Thread | null> {
  const r = await one<Row>(app.db, "select * from conversations where id = ? or id = ?", id, `c${id}`);
  return r ? toThread(r) : null;
}

/** Reading an earlier thread is a separate permission from taking part in this one. */
export async function canReadThread(app: App, userId: string | null, t: Thread | null): Promise<boolean> {
  return !!userId && !!t && !t.key?.startsWith("guest:") && await canReadConversation(app, userId, { user_id: t.userId, space_id: t.spaceId });
}

export async function backgroundThreads(app: App, t: Thread, userId: string | null) {
  const read = async (id: string) => {
    const target = userId ? await findThread(app, id) : null;
    return target && await canReadThread(app, userId, target) && !target.settings.conversationReview ? target : null;
  };
  const parent = t.parentId ? await read(t.parentId) : null;
  const links = (await seqMap((t.settings.links ?? []).filter(id => id !== t.settings.separatedFrom), read)).filter((target): target is Thread => !!target);
  return { parent, links };
}

/** How a chat's topics share context (/context): one thread for the chat, one per topic, or one per topic without the chat's lines. */
export type ChatContext = "chat" | "topic" | "isolated";
export type ChatSettings = {
  /** /context. Left out: one thread per topic (topic). */
  context?: ChatContext;
  /** Before /context existed, /mode stored the same choice here; read through chatContextOf. */
  mode?: "chat" | "topic";
  /** /mode: where answers to messages in the chat itself go. flat (default): quoted in the chat; topic: in a topic opened from the message. */
  reply?: "flat" | "topic";
  spaceId?: string;
  /** Hours of silence after which a chat-mode thread starts afresh (remembering the old one). */
  idleHours?: number;
  /** Agent spec that answers in this chat by default. */
  spec?: string;
  /** /guest: the profile that answers guests in this group. */
  guestSpec?: string;
  /** /section: the Wiki outline section (`<space>/<id>`) the materials a turn opens with are picked from first. */
  section?: string;
  /** Feishu posting scope for threads of this chat (watched chats). */
  lark?: { chats: string[] | null; draft?: boolean };
  /** Watched chats: which spec handles which messages, and how it may reply. */
  watch?: WatchRule;
  /** 「关注」 reading this chat (channel "lark-watch", channels/listen.ts). */
  contexts?: string[];
  /** 回答方式（channel "lark"）：群里有哪几种人，“给谁看”的 id（src/kernel/agent/answer/choose.ts）。 */
  audiences?: string[];
  /** 主机器人什么时候被移出这个群，人把它拉回来就清掉。有它在，团队跟踪不再自动进这个群。 */
  botRemovedAt?: string;
};
export type WatchRule = {
  /** The agent spec handling it, or "assistant" (the main assistant). */
  spec: string;
  /** all: every message; mention: messages that @ the owner or the bot; keyword: messages matching `pattern`. */
  on: "all" | "mention" | "keyword";
  pattern?: string;
  /** none: never post; draft: posts go to the owner for approval; auto: post directly through the bot. */
  reply: "none" | "draft" | "auto";
  spaceId?: string;
  /** What the owner wants from it, in their words. */
  note?: string;
  /** Minutes new messages are collected before the handler looks (it adjusts this); unset: 5 seconds. */
  batchMinutes?: number;
  /** Whether the decision model screens each batch before the handler starts (unset: lark.watchPrefilter, on by default). */
  prefilter?: boolean;
  /** The watch ends then (ISO); unset: until removed. */
  expiresAt?: string;
  /** When it began: messages from before are not handed over. */
  since?: string;
  /** What it is for, drafted by the handler and confirmed by the owner (channels/watch-trial.ts). */
  brief?: WatchBrief;
  /** The owner asked for direct replies; drafts come first until the owner says they may go out by themselves. */
  wantsAuto?: boolean;
  /** When the owner was last asked whether replies may go out by themselves (or said no). */
  promoteAskedAt?: string;
  /** The owner's latest decisions on this group's replies, oldest first (at most 30). */
  log?: WatchDecision[];
};
export type WatchBrief = { handle: string[]; skip: string[]; valid: string; at: string; confirmedAt?: string };
export type WatchDecision = {
  at: string;
  /** sent / edited / dropped: a draft; auto: posted by itself; disliked: the owner disliked an auto reply. */
  decision: "sent" | "edited" | "dropped" | "auto" | "disliked";
  reason?: string;
  /** Who and what it answered. */
  ask?: string;
  draft?: string;
  final?: string;
  messageId?: string;
};

export async function chatSettings(app: App, channel: string, chatId: string): Promise<ChatSettings> {
  return json((await one<{ settings: string }>(app.db, "select settings from chat_settings where channel = ? and chat_id = ?", channel, chatId))?.settings ?? "{}", {});
}
/** The chat's /context choice, the default included (an older /mode chat counts). */
export function chatContextOf(cs: ChatSettings): ChatContext {
  return cs.context ?? (cs.mode === "chat" ? "chat" : "topic");
}
export async function setChatSettings(app: App, channel: string, chatId: string, patch: ChatSettings) {
  if (patch.guestSpec) requireGuestSpec(app, patch.guestSpec);
  const next = { ...await chatSettings(app, channel, chatId), ...patch };
  for (const [k, v] of Object.entries(next)) if (v === undefined || v === null || v === "") delete (next as Record<string, unknown>)[k];
  await run(app.db, "insert into chat_settings(channel,chat_id,settings) values(?,?,?) on conflict(channel,chat_id) do update set settings = excluded.settings", channel, chatId, JSON.stringify(next));
  return next;
}

export async function createThread(app: App, input: { spaceId: string; channel: string; key?: string | null; title?: string; parentId?: string | null; settings?: ThreadSettings; id?: string; userId: string }) {
  if (!input.userId?.trim()) throw new HttpError(400, "新建会话需要明确发起人");
  const id = input.id ?? newId("c");
  const at = now();
  await run(
    app.db,
    "insert into conversations(id,space_id,channel,title,external_id,created_at,updated_at,status,parent_id,settings,user_id) values(?,?,?,?,?,?,?,?,?,?,?)",
    id,
    input.spaceId,
    input.channel,
    input.title ?? "",
    input.key ?? null,
    at,
    at,
    "active",
    input.parentId ?? null,
    JSON.stringify(input.settings ?? {}),
    input.userId,
  );
  return getThread(app, id);
}

export type ThreadAddress = {
  channel: string;
  chatId: string;
  /** A dedicated guest conversation, separate even when the chat normally shares all topics. */
  guestSpec?: string;
  /** Topic / thread inside the chat (Feishu thread_id, Telegram message_thread_id). */
  topicId?: string | null;
  isGroup?: boolean;
  spaceId?: string;
  title?: string;
  userId: string;
};

/**
 * Find the thread a channel message belongs to, starting a new one when the
 * chat has none, or when a chat-mode thread has been idle past its limit (the
 * new thread keeps a link to the old one so its summary carries over).
 */
export async function resolveThread(app: App, addr: ThreadAddress): Promise<{ thread: Thread; started: "new" | "renewed" | null }> {
  const cs = await chatSettings(app, addr.channel, addr.chatId);
  if (addr.topicId && !addr.guestSpec) {
    // Explicit work topics keep their own lane even in chat mode. Only isolatedTopic cuts off the group context.
    const own = await one<Row>(app.db, `select * from conversations where channel=? and external_id=? and status='active'
      and (json_extract(settings,'$.isolatedTopic')=1 or json_extract(settings,'$.separatedFrom') is not null)
      order by updated_at desc limit 1`, addr.channel, `${addr.chatId}#${addr.topicId}`);
    if (own) return { thread: toThread(own), started: null };
  }
  // Same-chat read grants compare the part before '#'. Keep guest profiles out of the ordinary chat.
  const chat = addr.guestSpec ? `guest:${addr.guestSpec}:${addr.chatId}` : addr.chatId;
  const key = (addr.guestSpec || chatContextOf(cs) !== "chat") && addr.topicId ? `${chat}#${addr.topicId}` : chat;
  // An isolated work topic waiting for its first reply has the chat's delivery key, but does not own the chat.
  const chatOnly = key === addr.chatId ? " and json_extract(settings, '$.isolatedTopic') is not 1" : "";
  const latestInChat = (activeOnly: boolean) => one<Row>(app.db,
    `select * from conversations where channel = ? and external_id = ?${activeOnly ? " and status = 'active'" : ""}${chatOnly} order by updated_at desc limit 1`,
    addr.channel, key);
  const row = await latestInChat(true);
  const idleHours = cs.idleHours ?? app.config.sessions.idleHours;
  const expired = row && idleHours > 0 && (Date.now() - Date.parse(row.updated_at)) / 3_600_000 > idleHours;
  if (addr.guestSpec) {
    if (row && !expired) return { thread: toThread(row), started: null };
    if (row) await archiveThread(app, row.id);
    const thread = await createThread(app, { channel: addr.channel, key, spaceId: addr.spaceId!, userId: addr.userId, title: addr.title });
    return { thread, started: row ? "renewed" : "new" };
  }
  const settings: ThreadSettings = { ...(cs.spec ? { spec: cs.spec } : {}), ...(cs.lark ? { lark: cs.lark } : {}) };
  if (!row) {
    const spaceId = cs.spaceId ?? addr.spaceId ?? await captureSpace(app, addr.channel, addr.chatId, addr.userId);
    // A pinned "/resume" may have re-attached an archived thread to this key; otherwise start fresh.
    const prev = await latestInChat(false);
    return { thread: await createThread(app, { spaceId, channel: addr.channel, key, title: addr.title, parentId: prev?.id ?? null, settings, userId: addr.userId }), started: "new" };
  }
  const t = toThread(row);
  if (key === addr.chatId && expired) {
    await archiveThread(app, t.id);
    return { thread: await createThread(app, { spaceId: t.spaceId, channel: addr.channel, key, title: addr.title, parentId: t.id, settings: { ...t.settings, links: [], summaryCursor: undefined, summaryOrigins: undefined }, userId: t.userId }), started: "renewed" };
  }
  return { thread: t, started: null };
}

export async function archiveThread(app: App, id: string) {
  await run(app.db, "update conversations set status = 'archived' where id = ?", id);
}

/** Make an earlier thread the active one for a chat key (/resume). */
export async function reattachThread(app: App, id: string, channel: string, key: string) {
  const t = await getThread(app, id);
  if (t.settings.conversationReview) throw new HttpError(403, "复盘会话只能在网页里继续。");
  await run(app.db, "update conversations set status = 'archived' where channel = ? and external_id = ? and status = 'active' and id != ?", channel, key, id);
  await run(app.db, "update conversations set status = 'active', channel = ?, external_id = ?, updated_at = ? where id = ?", channel, key, now(), id);
  return { ...t, status: "active" as const, channel, key };
}

export async function updateThread(
  app: App,
  id: string,
  patch: Partial<{ title: string; spaceId: string; settings: ThreadSettings; summary: string; summaryAt: string; agentProfile: string | null; agentSession: string | null; agentCwd: string | null; agentTurns: number }>,
) {
  const t = await getThread(app, id);
  // Dropping the session forgets every person's (agents/person-sessions.ts); the columns copy the latest.
  if (patch.agentSession === null) await clearPersonSessions(app, id);
  const settings = { ...t.settings, ...patch.settings };
  // 渠道更新回复位置时可能带着之前读到的整份设置，不能把摘要的进度和来源一起改回去。
  settings.summaryCursor = patch.summaryAt === undefined ? t.settings.summaryCursor : patch.settings?.summaryCursor;
  settings.summaryOrigins = patch.summary === undefined ? t.settings.summaryOrigins : patch.settings?.summaryOrigins;
  // A tool or routing change must not inherit the previous selection's owner exception.
  if (patch.settings && !Object.hasOwn(patch.settings, "ownerNamedAi") &&
      (["profile", "model", "effort"] as const).some(k => settings[k] !== t.settings[k])) delete settings.ownerNamedAi;
  const next = {
    title: patch.title ?? t.title,
    space_id: t.settings.conversationReview ? t.spaceId : patch.spaceId ?? t.spaceId,
    settings: JSON.stringify(settings),
    summary: patch.summary ?? t.summary,
    summary_at: patch.summaryAt ?? t.summaryAt,
    agent_profile: patch.agentProfile === undefined ? t.agentProfile : patch.agentProfile,
    agent_session: patch.agentSession === undefined ? t.agentSession : patch.agentSession,
    agent_cwd: patch.agentCwd === undefined ? t.agentCwd : patch.agentCwd,
    agent_turns: patch.agentTurns ?? t.agentTurns,
  };
  await run(
    app.db,
    "update conversations set title=?, space_id=?, settings=?, summary=?, summary_at=?, agent_profile=?, agent_session=?, agent_cwd=?, agent_turns=? where id=?",
    next.title,
    next.space_id,
    next.settings,
    next.summary,
    next.summary_at,
    next.agent_profile,
    next.agent_session,
    next.agent_cwd,
    next.agent_turns,
    id,
  );
  return getThread(app, id);
}

/**
 * Forget every person's agent session so their next turns start fresh from the summary. The sessions
 * are no longer referenced, so the sweep retires them on the backend (session-cleanup.ts).
 */
export async function resetAgentSession(app: App, id: string) {
  await clearPersonSessions(app, id);
  await run(app.db, "update conversations set agent_session = null, agent_cwd = null, agent_turns = 0 where id = ?", id);
}

export type ThreadMessage = { id: string; role: string; text: string; createdAt: string; meta: Record<string, unknown> };

type MessageRow = { id: string; role: string; text: string; created_at: string; meta: string };
const toMessage = (m: MessageRow): ThreadMessage => ({
  id: m.id, role: m.role, text: m.text, createdAt: m.created_at, meta: json(m.meta, {}),
});
// 消息 ID 不按时间生成。同一毫秒内按入库顺序读，保存消息 ID，读取时再找它在本库的位置。
const MESSAGE_ORDER = "m.created_at, m.rowid";

export async function messagesById(app: App, conversationId: string, ids: unknown) {
  // 从本轮的消息 ID 查主键，避免在长会话里从头找。
  const wanted = [...new Set((Array.isArray(ids) ? ids : [ids]).filter(id => typeof id === "string" && id))];
  if (!wanted.length) return [];
  return (await all<MessageRow>(app.db, `select m.id, m.role, m.text, m.created_at, m.meta from json_each(?) i cross join messages m on m.id=i.value
      where m.conversation_id=? order by ` + MESSAGE_ORDER, JSON.stringify(wanted), conversationId)).map(toMessage);
}

/** undefined for a regular turn, null for a guest turn without one verified sender. */
export function guestSender(messages: { meta: Record<string, unknown> }[]) {
  if (!messages.some(({ meta }) => typeof meta.asker === "string")) return undefined;
  const senders = new Set(messages.map(({ meta }) => meta.asker && (meta.larkSenderId ?? meta.askerId)));
  const [id] = senders;
  return senders.size === 1 && typeof id === "string" && id ? id : null;
}

type MessageWindow = { limit?: number; after?: string | null; before?: string | null; skipCommands?: boolean };

export function threadMessages(app: App, id: string, opts: MessageWindow = {}) {
  return readMessages(app, id, opts);
}

export const SUMMARY_BATCH = 80;
export const SUMMARY_BATCHES = 2;

/** 从上次写到的地方往后读，取最早的有效消息。排队、整理和查看进度都用同一条边界。 */
export function summaryMessages(app: App, t: Thread, limit: number) {
  return readMessages(app, t.id, { limit, skipCommands: true, after: t.summaryAt, oldest: true, cursor: t.settings.summaryCursor?.messageId });
}

async function readMessages(app: App, id: string, opts: MessageWindow & { oldest?: boolean; cursor?: string }) {
  const where = ["m.conversation_id = ?"];
  const params: (string | number)[] = [id];
  if (opts.after && opts.cursor) {
    // 先限定索引范围。锚点丢失时从同一毫秒重读，不能把后面的消息一起跳过。
    where.push(`m.created_at >= ? and coalesce((${MESSAGE_ORDER}) > (select ${MESSAGE_ORDER} from messages m
        where m.id = ? and m.conversation_id = ? and m.created_at = ?), true)`);
    params.push(opts.after, opts.cursor, id, opts.after);
  } else if (opts.after) {
    // 旧摘要只存了时间，保留原先的严格下界。
    where.push("m.created_at > ?");
    params.push(opts.after);
  }
  if (opts.before) { where.push("m.created_at < ?"); params.push(opts.before); }
  if (opts.skipCommands) where.push("coalesce(json_extract(m.meta, '$.command'), 0) = 0");
  const selection = `select m.id, m.role, m.text, m.created_at, m.meta from messages m where ${where.join(" and ")}`;
  const sql = opts.oldest ? selection + " order by " + MESSAGE_ORDER + " limit ?"
    : `select * from (${selection} order by m.created_at desc limit ?) order by created_at`;
  return (await all<MessageRow>(app.db, sql, ...params, opts.limit ?? 200)).map(toMessage);
}

export async function listThreads(app: App, opts: { channel?: string; spaceId?: string; query?: string; limit?: number; includeArchived?: boolean; userId?: string } = {}) {
  const where = ["(c.external_id is null or c.external_id not like 'guest:%')"];
  const params: (string | number)[] = [];
  if (opts.userId) where.push("c.user_id = ?") && params.push(opts.userId);
  if (!opts.includeArchived) where.push("c.status = 'active'");
  if (opts.channel) where.push("c.channel = ?") && params.push(opts.channel);
  if (opts.spaceId) where.push("c.space_id = ?") && params.push(opts.spaceId);
  if (opts.query) where.push("(c.title like ? or c.summary like ?)") && params.push(`%${opts.query}%`, `%${opts.query}%`);
  return (await all<Row & { messages: number }>(
    app.db,
    `select c.*, (select count(*) from messages m where m.conversation_id = c.id) messages from conversations c where ${where.join(" and ")} order by c.updated_at desc limit ?`,
    ...params,
    opts.limit ?? 30,
  )).map((r) => ({ ...toThread(r), messages: r.messages }));
}

/** One line per thread for prompts and commands. */
export function describeThread(t: Thread & { messages?: number }, timeZone?: string) {
  const where = t.key ? `${t.channel}:${t.key}` : t.channel;
  return `${t.id}「${t.title || "(无标题)"}」${where} · ${localStamp(t.updatedAt, timeZone)}${t.messages !== undefined ? ` · ${t.messages} 条` : ""}${t.status === "archived" ? " · 已归档" : ""}${t.summary ? `\n  ${truncate(t.summary.replace(/\s+/g, " "), 160)}` : ""}`;
}


export async function ensureConversation(app: App, input: { id?: string; spaceId: string; channel?: string; externalId?: string; title?: string }) {
  return withinTx(app.db, async () => {
    if (input.id) {
      const c = await one<{ id: string }>(app.db, "select id from conversations where id = ?", input.id);
      if (c) return c.id;
    }
    if (input.externalId) {
      const c = await one<{ id: string }>(app.db, "select id from conversations where channel = ? and external_id = ?", input.channel ?? "web", input.externalId);
      if (c) return c.id;
    }
    const id = input.id ?? newId("c");
    await run(app.db, "insert into conversations(id,space_id,channel,title,external_id,created_at,updated_at) values(?,?,?,?,?,?,?)", id, input.spaceId, input.channel ?? "web", input.title ?? "", input.externalId ?? null, now(), now());
    return id;
  });
}

/** A run_agent report handed back to the conversation (wakes.ts returnChildReport): the Agent that wrote it. */
export function handedReportAgent(meta: Record<string, unknown>): string | null {
  const report = (meta.wake as { report?: { agent?: string } } | undefined)?.report;
  return report ? report.agent ?? "Agent" : null;
}

/** Now, or just after the conversation's last message: a reply written in the same millisecond as the question still reads after it. */
async function nextMessageTime(app: App, conversationId: string) {
  const at = now();
  const last = (await one<{ at: string | null }>(app.db, "select max(created_at) as at from messages where conversation_id = ?", conversationId))?.at;
  return last && last >= at ? new Date(Date.parse(last) + 1).toISOString() : at;
}

export async function addMessage(app: App, conversationId: string, role: "user" | "assistant", text: string, runId?: string | null, meta: Record<string, unknown> = {}) {
  if (role === "assistant") text = plainAgentMarkup(text);
  const id = newId("msg");
  await run(app.db, "insert into messages(id,conversation_id,role,text,run_id,meta,created_at) values(?,?,?,?,?,?,?)", id, conversationId, role, text, runId ?? null, JSON.stringify(meta), await nextMessageTime(app, conversationId));
  emitTelemetry(app, "content.message", async () => ({ ...await telemetryMessageScope(app, conversationId, runId),
    entity: { kind: "message", id }, fields: { metrics: { role }, content: { text } } }));
  // Which sources answers cite (a light ranking boost, sources/cites.ts).
  if (role === "assistant") await recordCites(app, text, `msg:${id}`, "answer", runId);
  // An answer is a record: its citations keep the passage as cited (sources/cite-anchors.ts).
  if (role === "assistant") await anchorAnswer(app, id, text);
  if (role === "assistant" && runId && !meta.command) await noteReply(app, { runId, channel: "conversation", conversationId });
  await run(
    app.db,
    "update conversations set updated_at = ?, title = case when title = '' and ? = 'user' and ? = 0 then ? else title end where id = ?",
    now(),
    role,
    meta.command ? 1 : 0,
    truncate(text.replace(/\s+/g, " "), CONVERSATION_TITLE_MAX),
    conversationId,
  );
  // Keep one-turn approvals in the conversation, not as reusable instructions in the search index.
  if (meta.command || meta.itemStepApproval) return id;
  // Conversations are part of the library too: "what did I tell you last week" must be searchable.
  const conv = await one<{ space_id: string; title: string; channel: string; situation: string | null }>(app.db, "select space_id,title,channel,json_extract(settings, '$.situation') situation from conversations where id = ?", conversationId);
  if (conv)
    await appendToSource(app, {
      spaceId: conv.situation ? "personal" : conv.space_id,
      kind: "conversation",
      uri: `conversation:${conversationId}`,
      title: `对话：${conv.title || truncate(text, 40)}`,
      lines: ["", `**${role === "user" ? "本人" : "助理"}**（${now().slice(0, 16).replace("T", " ")}，msg:${id}）：${text}`],
      meta: { conversationId, channel: conv.channel },
    });
  return id;
}

/** The first message of a conversation: for a round of 持续跟进, the signal it began with. */
export async function firstMessage(app: App, conversationId: string) {
  return (await one<{ text: string }>(app.db, "select text from messages where conversation_id = ? order by created_at limit 1", conversationId))?.text ?? null;
}

export async function conversationMessages(app: App, conversationId: string, limit = 200) {
  return (await all<{ id: string; role: string; text: string; run_id: string | null; meta: string; created_at: string }>(
    app.db,
    "select * from (select * from messages where conversation_id = ? order by created_at desc limit ?) order by created_at",
    conversationId,
    limit,
  )).map((m) => ({ id: m.id, role: m.role, text: m.text, runId: m.run_id, meta: json(m.meta, {}), createdAt: m.created_at }));
}

