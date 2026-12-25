import { seqFilter, seqFlatMap } from "../../../../core/seq.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { openIdsOf, readerChats, writtenBy, wroteSince } from "../../../../kernel/identity/chat-readers.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../../../kernel/identity/visibility.ts";
import { mentionSettings } from "../../../../kernel/runs/mention-settings.ts";
import { capturedUser, memberInChat, memberInChatNow } from "../auth/lark-readers-sync.ts";
import { memberReacted } from "../cards/lark-feedback.ts";
import { asSaidTo } from "./covered.ts";
import { heldMessage } from "../../../../kernel/base/message-origins.ts";
import { currentLarkMaterials } from "./recall-material.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, dbBegun, dbTurn } from "../../../../core/db.ts";
import { hostCaptureSpace } from "../../../../kernel/identity/capture-space.ts";
import { storedChannelSemantics } from "../../../../kernel/channels/stored-semantics.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { truncate } from "../../../../core/util.ts";
import { messageClaims, singleReply } from "../../../../kernel/runs/handling.ts";
import { handledKey, registerMentionChannel, type MentionChannel, type MentionChat, type MentionMessage } from "../../../../loops/mentions/channel.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { mentionCutoff, queueMentions } from "../../../../loops/mentions/mentions.ts";
import { LIMITS, localTime } from "../../../../loops/mentions/triage.ts";
import { flattenReplies, isApp, mentionIds, messageText, timeMs, type LarkMessage } from "./lark-messages.ts";
import { larkCli } from "../lark-cli.ts";
import { larkConfig } from "../module/config.ts";
import { ownerAlreadyHandled } from "../../../../kernel/asks/notify-gate.ts";
import { accessibleSpaces, findUser } from "../../../../core/users.ts";
import { resolveCitationsSync } from "../../../../kernel/channels/citations.ts";
import { larkReply, settleAnsweredDrafts } from "./mention-reply.ts";
import { buildCard, type CardBlock, type CardButton } from "./lark-send.ts";

/**
 * 有人找你 on Feishu (docs/v2/loops/mentions.md; the flow is src/loops/mentions/mentions.ts): which captured
 * messages look for the owner, what the flow reads about them (stored messages and their chat lines,
 * read state, the talk around them, the sender), what else takes them here (a watched chat, the bot
 * answering an @ of itself), the reminder's card, and how an answer to the asker goes out (mention-reply.ts).
 *
 * For a member (docs/v2/loops/mentions.md “每个人自己的”) the messages come from the groups the bot and they are both in and
 * from their own capture, as the structured @ says, never by name. They read only the chats they are in, from
 * where their history there starts; whether they have read a message nobody here can tell.
 */
export type { MentionChat } from "../../../../loops/mentions/channel.ts";

/** Messages older than this when first seen (a chat read for the first time) are history, not someone waiting. */
const FRESH_MS = 6 * 3600_000;

const inboxClaims = (app: App, userId: string, chatId: string, messageId: string) =>
  messageClaims(app, { channel: "lark", chatId, messageId, userId, entry: "mention" });

/** Whether this message is someone (not the owner, not a bot) looking for the owner. */
function looksForOwner(appId: string | undefined, kind: string, m: LarkMessage, owner: string) {
  return fromPerson(appId, m, [owner]) && (kind === "p2p" || mentionIds(m).includes(owner));
}
/** Someone else's words, fresh: not theirs (`own`), not a bot's, not a system line. */
function fromPerson(appId: string | undefined, m: LarkMessage, own: string[]) {
  if (m.msg_type === "system" || !m.sender?.id || own.includes(m.sender.id) || isApp(m) || m.sender.id === appId) return false;
  return Date.now() - timeMs(m.create_time) <= FRESH_MS;
}

/** 分发时只用渠道已知的事实。提前搜到和正常采集沿用相同的时限和点名条件。 */
export async function mentionCandidate(app: App, kind: string, m: LarkMessage, owner: string | undefined) {
  if (!moduleEnabled("mentions") || !app.config.mentions.enabled || !owner) return false;
  if (kind === "p2p" ? !app.config.mentions.p2p : kind !== "group" && kind !== "topic") return false;
  return timeMs(m.create_time) >= await mentionCutoff(app) && looksForOwner(larkConfig(app).appId, kind, m, owner);
}

/**
 * Queue the triage for the messages in a captured batch that look for the owner. Call after the
 * messages are stored (their lines are what the run cites). `owner`: the owner's id as the reading app sees it.
 * `ahead`: the batch comes from the search for @s of the owner, which runs before the chats are read
 * and does not go to the rules; the read of the chat itself brings the same messages again, to the
 * rules too, and the run waits for that (mentions.ts) instead of starting on what a rule is about to take.
 */
export async function queueMention(app: App, chat: MentionChat, messages: LarkMessage[], owner: string | undefined, opts: { ahead?: boolean } = {}) {
  if (!moduleEnabled("mentions") || !app.config.mentions.enabled || !owner) return null;
  const { userId } = await hostAccount(app);
  messages = await currentLarkMaterials(app, chat.id, messages);
  // The owner wrote here: a draft card waiting on a message here may be one they answered themselves (mention-reply.ts).
  if (messages.some((m) => m.sender?.id === owner && m.msg_type !== "system")) { void dbTurn(() => settleAnsweredDrafts(app, chat.id)).catch((e) => console.warn(`[omem] 看你有没有自己回时出错：${(e as Error).message}`)); await dbBegun(); }
  // single 先排原来的运行，关注让出消息时还能唤醒它。
  if (!singleReply(app) && messages.length && await inboxClaims(app, userId, chat.id, messages[0].message_id).replyContext()) return null;
  const { appId } = larkConfig(app);
  const found = picked(messages.filter((m) => looksForOwner(appId, chat.kind, m, owner)));
  return found.length ? await queueMentions(app, userId, lark, chat, found, opts) : null;
}
const picked = (messages: LarkMessage[]) => messages.map((m) => ({ id: m.message_id, topicId: m.thread_id ?? null, sender: m.sender?.name ?? "", atMs: timeMs(m.create_time) }));

/**
 * The same for one member who has it on: the messages that @ them by id (in their private chats, every
 * one). `captured`: from their own capture, so the bot may not be there. Call after the messages are stored.
 */
export async function queueMemberMention(app: App, userId: string, chat: MentionChat, messages: LarkMessage[], captured: boolean) {
  const settings = await mentionSettings(app, userId);
  if (!moduleEnabled("mentions") || !settings.enabled || (chat.kind === "p2p" && !settings.p2p)) return null;
  messages = await currentLarkMaterials(app, chat.id, messages);
  const own = await openIdsOf(app, userId, (await findUser(app, userId))?.email);
  if (messages.some((m) => m.sender?.id && own.includes(m.sender.id) && m.msg_type !== "system")) { void dbTurn(() => settleAnsweredDrafts(app, chat.id)).catch((e) => console.warn(`[omem] 看成员有没有自己回时出错：${(e as Error).message}`)); await dbBegun(); }
  const { appId } = larkConfig(app);
  const found = picked(messages.filter((m) => fromPerson(appId, m, own) && (chat.kind === "p2p" || mentionIds(m).some((id) => own.includes(id)))));
  if (!found.length || (chat.kind === "group" && !(await memberInChatNow(app, userId, chat.id)))) return null;
  return queueMentions(app, userId, lark, chat, found, { botless: captured && chat.kind === "group" && !(await channelOf(app, "lark")?.inChat?.(chat.id)) });
}

/** A message the bot heard in a group: each member it @s who has this on, and is in that group. */
export async function queueMentionedMembers(app: App, chat: MentionChat, m: LarkMessage) {
  if (!moduleEnabled("mentions") || !app.config.mentions.members.allow) return;
  const people = new Set(await seqFlatMap(mentionIds(m), async (id) => await capturedUser(app, id) ?? []));
  // One of them writing there may have answered a draft of theirs.
  const sender = await capturedUser(app, m.sender?.id ?? null);
  if (sender) people.add(sender);
  for (const userId of people) {
    if (!await isOwner(app, userId)) await queueMemberMention(app, userId, chat, [m], false);
  }
}

/** Where a message is filed, as this person may cite it: for a member a copy they can read, in a space of theirs when there is one. */
async function citedAt(app: App, userId: string, id: string, sourceId: string | null) {
  const at = await all<{ source_id: string; line: number; space_id: string }>(app.db, "select l.source_id, l.line, s.space_id from lark_message_lines l join sources s on s.id = l.source_id where l.message_id = ? and s.deleted_at is null order by (l.source_id = ?) desc, s.captured_at", id, sourceId ?? "");
  if (await isOwner(app, userId)) return at[0];
  const spaces = await accessibleSpaces(app, userId);
  const seen = await seqFilter(at, (x) => sourceVisible(app, userId, x.source_id));
  return seen.find((x) => !spaces || spaces.includes(x.space_id)) ?? seen[0];
}

/** What this person may read of a chat: all of it, or from where their history there starts. */
const startOf = async (app: App, userId: string, chatId: string) => (await isOwner(app, userId) ? 0 : (await readerChats(app, userId)).get(chatId) ?? 0);

/** The stored messages with the chat line each one is (its citation). */
async function storedMessages(app: App, userId: string, ids: string[]): Promise<MentionMessage[]> {
  const out: MentionMessage[] = [];
  for (const id of ids) {
    const m = await one<{ message_id: string; chat_id: string; thread_id: string | null; parent_id: string | null; sender_id: string | null; sender_name: string; msg_type: string; content: string; create_ms: number; source_id: string | null }>(app.db, "select * from lark_messages where message_id = ?", id);
    if (!m) continue;
    await asSaidTo(app, userId, [m]);
    const at = await citedAt(app, userId, id, m.source_id);
    const parent = m.parent_id ? await one<{ message_id: string; sender_name: string; content: string }>(app.db, `select message_id, sender_name, content from lark_messages where message_id = ? and create_ms >= ? and ${heldMessage("lark_messages")}`, m.parent_id, await startOf(app, userId, m.chat_id)) : undefined;
    if (parent) await asSaidTo(app, userId, [parent]);
    out.push({
      id,
      sender: m.sender_name || "?",
      senderId: m.sender_id,
      atMs: m.create_ms,
      text: messageText({ content: m.content, msg_type: m.msg_type }),
      topicId: m.thread_id,
      quoted: parent ? `${parent.sender_name}：${truncate(messageText({ content: parent.content, msg_type: "text" }), 200)}` : null,
      sourceId: at?.source_id ?? null,
      ref: at ? `src:${at.source_id}#L${at.line}` : null,
    });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/** The talk around the messages: the same topic (or the chat), up to LIMITS before and a few after. */
async function talkAround(app: App, userId: string, chatId: string, topicId: string | null, messages: MentionMessage[]) {
  // No messages, nothing to be around (and min / max of nothing are infinities, which PostgreSQL will not compare with a bigint).
  if (!messages.length) return "";
  const ids = new Set(messages.map((m) => m.id));
  const first = Math.min(...messages.map((m) => m.atMs));
  const last = Math.max(...messages.map((m) => m.atMs));
  const topic = topicId ? " and thread_id = ?" : "";
  const from = await startOf(app, userId, chatId);
  const args = topicId ? [chatId, topicId] : [chatId];
  type Row = { message_id: string; sender_name: string; sender_kind: string; msg_type: string; content: string; create_ms: number };
  const before = (await all<Row>(app.db, `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${topic} and create_ms <= ? and create_ms >= ? and ${heldMessage("lark_messages")} order by create_ms desc limit ?`, ...args, first, from, LIMITS.around + ids.size)).reverse();
  const after = await all<Row>(app.db, `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${topic} and create_ms > ? and ${heldMessage("lark_messages")} order by create_ms limit 5`, ...args, last);
  const lines: string[] = [];
  let chars = 0;
  // Newest first, so the budget keeps what is closest to the messages.
  for (const r of (await asSaidTo(app, userId, [...before, ...after])).filter((r) => !ids.has(r.message_id)).reverse()) {
    const line = `[${localTime(app, r.create_ms)}] ${r.sender_name || "?"}${r.sender_kind === "owner" ? "（本人）" : r.sender_kind === "app" ? "（机器人）" : ""}：${truncate(messageText({ content: r.content, msg_type: r.msg_type }).replace(/\s+/g, " "), 300)}`;
    if (chars + line.length > LIMITS.aroundChars) break;
    chars += line.length;
    lines.unshift(line);
  }
  return lines.join("\n");
}

/** Who sent it, as far as capture knows: how often they write, whether they write to the owner one-to-one. */
async function senderLine(app: App, userId: string, m: MentionMessage) {
  if (!m.senderId) return m.sender;
  const since = Date.now() - 30 * 86400_000;
  // Only what this person can see of the sender counts: for a member, the chats they are in.
  const own = await isOwner(app, userId) ? null : await readerChats(app, userId);
  const sees = (c: { chat_id: string }) => !own || own.has(c.chat_id);
  const n = (await all<{ chat_id: string; n: number }>(app.db, "select chat_id, count(*) n from lark_messages where sender_id = ? and create_ms > ? group by chat_id", m.senderId, since)).filter(sees).reduce((sum, c) => sum + c.n, 0);
  const p2p = (await all<{ chat_id: string }>(app.db, "select distinct m.chat_id from lark_messages m join lark_cursors c on c.chat_id = m.chat_id where m.sender_id = ? and c.kind = 'p2p'", m.senderId)).some(sees);
  const asked = (await one<{ n: number }>(app.db, "select count(*) n from handled_messages h join lark_messages m on m.message_id = h.message_id where h.channel = ? and m.sender_id = ? and m.create_ms > ?", await handledKey(app, lark, userId), m.senderId, since))?.n ?? 0;
  return `${m.sender}（近 30 天在你能看到的会话里发过 ${n} 条消息${p2p ? "，和你有私聊" : ""}${asked > 1 ? `，找过你 ${asked} 次` : ""}）`;
}

const lark: MentionChannel = {
  id: "lark",
  label: "飞书",
  messages: storedMessages,
  spaceOf: async (app, chatId, messageId) =>
    (await one<{ space_id: string }>(app.db, "select s.space_id from lark_messages m join sources s on s.id = m.source_id where m.message_id = ? and s.deleted_at is null", messageId))?.space_id ?? await hostCaptureSpace(app, "lark", chatId),
  chatOf: async (app, messageId) => {
    const m = await one<{ chat_id: string; source_id: string | null }>(app.db, "select chat_id, source_id from lark_messages where message_id = ?", messageId);
    if (!m) return null;
    const c = await one<{ name: string; kind: string; chat_mode: string }>(app.db, "select name, kind, chat_mode from lark_cursors where chat_id = ?", m.chat_id);
    const s = await one<{ title: string; meta: string }>(app.db, "select title, meta from sources where (id = ? or uri = ?) and deleted_at is null order by (id = ?) desc limit 1", m.source_id ?? "", `lark:${m.chat_id}`, m.source_id ?? "");
    let kind = c?.kind || c?.chat_mode || "";
    if (!kind && s) try { kind = (JSON.parse(s.meta || "{}") as { chatKind?: string }).chatKind ?? ""; } catch { /* no kind on record */ }
    // A chat with an app (its notifications) is nobody looking for the owner.
    if (kind === "bot" || kind === "own-bot") return null;
    return { id: m.chat_id, name: c?.name || s?.title || m.chat_id, kind: kind === "p2p" ? "p2p" : "group" };
  },
  inChat: async (app, userId, chatId) => await isOwner(app, userId) || await memberInChat(app, userId, chatId),
  ownerSeen: async (app, userId, m, skipWhen) => {
    if (await isOwner(app, userId)) return !!m.ref && (await ownerAlreadyHandled(app, { sourceRefs: [m.ref] }, skipWhen));
    // A member's read state is not known here: what they wrote there since, or the emoji they put on it.
    const chatId = (await one<{ chat_id: string }>(app.db, "select chat_id from lark_messages where message_id = ?", m.id))?.chat_id;
    return !!skipWhen?.replied && !!chatId && await wroteSince(app, userId, { ...m, chatId }) || !!skipWhen?.reacted && await memberReacted(app, userId, m.id);
  },
  // Recalled since it was collected: Feishu still returns the message, marked deleted. Unknown (no CLI, no access) counts as there.
  gone: async (app, userId, messages) => {
    const ids = messages.map((m) => m.id).filter((id) => id.startsWith("om_")).slice(0, 50);
    if (!ids.length) return [];
    // For a member the bot asks for itself: the owner's sign-in is not used for them.
    if (!await isOwner(app, userId)) {
      const { isRecalled } = await import("./chat-actions.ts");
      const gone = await Promise.all(ids.map((id) => isRecalled(id).catch(() => false)));
      return ids.filter((_, i) => gone[i]);
    }
    try {
      const v = await larkCli(["im", "+messages-mget", "--message-ids", ids.join(","), "--no-reactions", "--as", "user", "--format", "json"], 20_000);
      return flattenReplies((v.data?.messages ?? []) as LarkMessage[]).filter((m) => m.deleted && ids.includes(m.message_id)).map((m) => m.message_id);
    } catch { return []; }
  },
  async takenElsewhere(app, userId, chatId, m) {
    // A member's: only their own 关注 on the chat, or the bot answering it. The owner's handling of it is no concern of theirs.
    const claims = inboxClaims(app, userId, chatId, m.id);
    if (await claims.lease()) return claims.blocked();
    return !!await claims.replyContext() || (await isOwner(app, userId) && (await claims.delivery())?.readOnly === false) || await claims.addressed();
  },
  ruleKey: (id) => `lark:${id}`,
  talkAround,
  senderLine,
  handedLines: async (app, userId, sourceIds, since) =>
    (await all<{ source_id: string; line: number }>(app.db,
      `select l.source_id, l.line from handled_messages h join lark_message_lines l on l.message_id = h.message_id
        where h.channel = ? and h.at > ? and l.source_id in (${sourceIds.map(() => "?").join(",")}) order by l.source_id, l.line`,
      await handledKey(app, lark, userId), since, ...sourceIds)).map((r) => `src:${r.source_id}#L${r.line}`),
  // Their own chat with the bot.
  ownerConversation: async (app, userId) => {
    if (!await isOwner(app, userId)) return (await all<{ id: string; settings: string }>(app.db, "select id, settings from conversations where channel = 'lark' and user_id = ? and status = 'active' and external_id is not null order by updated_at desc limit 50", userId))
      .find((c) => !(JSON.parse(c.settings) as { group?: boolean }).group)?.id ?? null;
    const chat = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'"))?.value;
    return chat ? (await one<{ id: string }>(app.db, "select id from conversations where channel = 'lark' and external_id = ? and status = 'active' order by updated_at desc limit 1", chat))?.id ?? null : null;
  },
  // The owner's own messages after the ask: under it (a quote reply, the topic), or the next ones in a
  // private chat; in a group's main stream only within two hours. Signed ones were sent by omem.
  ownerSaid: async (app, userId, at, afterMs, beforeMs) => {
    const semantics = storedChannelSemantics("lark"), theirs = await writtenBy(app, userId);
    const ids = at.messageIds.length ? at.messageIds : [""];
    const rows = await all<{ content: string; create_ms: number; parent_id: string | null; thread_id: string | null }>(app.db,
      `select content, create_ms, parent_id, thread_id from lark_messages where chat_id = ? and ${theirs.sql} and create_ms > ? and create_ms < ? and msg_type in ('text', 'post') order by create_ms limit 20`,
      at.chatId, ...theirs.args, afterMs, beforeMs);
    return rows
      .filter((r) => (r.parent_id && ids.includes(r.parent_id)) || (at.topicId ? r.thread_id === at.topicId : at.chatKind === "p2p" || (!r.thread_id && r.create_ms < afterMs + 2 * 3600_000)))
      .filter((r) => r.content.trim() && !semantics?.isSyntheticOwnerMessage(app, { text: r.content }))
      .slice(0, 3)
      .map((r) => ({ text: r.content, atMs: r.create_ms }));
  },
  readHint: "消息里的文档已收进来的用 search / read_source 读，没收进来的飞书文档用 lark_doc_fetch（只读）。",
  // The reminder, then a button that opens the message itself in Feishu (the chat at that message) and — when the assistant looked into it — one for what it found.
  reminderCard: async (app, n, links, images) => {
    // The message itself is the highlighted button.
    const buttons: CardButton[] = links.map((l) => (l.origin ? { text: l.text, url: l.url, style: "primary" as const } : { text: l.text, url: l.url }));
    return buildCard({
      title: n.title,
      ...(n.tone ? { color: n.tone === "warning" ? "orange" as const : "green" as const } : {}),
      blocks: [
        { markdown: await resolveCitationsSync(app, n.body, n.runId ? { runId: n.runId } : {}) || " " },
        ...(images as CardBlock[]),
        ...(buttons.length ? [{ buttons }] : []),
      ],
    });
  },
  // Read when a reply is wanted, not here: loading mention-reply.ts first comes back to this file through the tool registry.
  get reply() {
    return larkReply;
  },
};
registerMentionChannel(lark);
