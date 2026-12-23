import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { asSaidTo } from "./covered.ts";
import { heldMessage } from "../../../../kernel/base/message-origins.ts";
import { currentLarkMaterials } from "./recall-material.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { hostCaptureSpace } from "../../../../kernel/identity/capture-space.ts";
import { storedChannelSemantics } from "../../../../kernel/channels/stored-semantics.ts";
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
import { OWNER } from "../../../../core/users.ts";
import { resolveCitationsSync } from "../../../../kernel/channels/citations.ts";
import { larkReply, settleAnsweredDrafts } from "./mention-reply.ts";
import { buildCard, type CardBlock, type CardButton } from "./lark-send.ts";

/**
 * 有人找你 on Feishu (docs/v2/loops/mentions.md; the flow is src/loops/mentions/mentions.ts): which captured
 * messages look for the owner, what the flow reads about them (stored messages and their chat lines,
 * read state, the talk around them, the sender), what else takes them here (a watched chat, the bot
 * answering an @ of itself), the reminder's card, and how an answer to the asker goes out (mention-reply.ts).
 */
export type { MentionChat } from "../../../../loops/mentions/channel.ts";

/** Messages older than this when first seen (a chat read for the first time) are history, not someone waiting. */
const FRESH_MS = 6 * 3600_000;

const inboxClaims = (app: App, chatId: string, messageId: string) =>
  messageClaims(app, { channel: "lark", chatId, messageId, userId: OWNER, entry: "mention" });

/** Whether this message is someone (not the owner, not a bot) looking for the owner. */
function looksForOwner(appId: string | undefined, kind: string, m: LarkMessage, owner: string) {
  if (m.msg_type === "system" || !m.sender?.id || m.sender.id === owner || isApp(m) || m.sender.id === appId) return false;
  if (Date.now() - timeMs(m.create_time) > FRESH_MS) return false;
  return kind === "p2p" || mentionIds(m).includes(owner);
}

/** 分发时只用渠道已知的事实。提前搜到和正常采集沿用相同的时限和点名条件。 */
export function mentionCandidate(app: App, kind: string, m: LarkMessage, owner: string | undefined) {
  if (!moduleEnabled("mentions") || !app.config.mentions.enabled || !owner) return false;
  if (kind === "p2p" ? !app.config.mentions.p2p : kind !== "group" && kind !== "topic") return false;
  return timeMs(m.create_time) >= mentionCutoff(app) && looksForOwner(larkConfig(app).appId, kind, m, owner);
}

/**
 * Queue the triage for the messages in a captured batch that look for the owner. Call after the
 * messages are stored (their lines are what the run cites). `owner`: the owner's id as the reading app sees it.
 * `ahead`: the batch comes from the search for @s of the owner, which runs before the chats are read
 * and does not go to the rules; the read of the chat itself brings the same messages again, to the
 * rules too, and the run waits for that (mentions.ts) instead of starting on what a rule is about to take.
 */
export function queueMention(app: App, chat: MentionChat, messages: LarkMessage[], owner: string | undefined, opts: { ahead?: boolean } = {}) {
  if (!moduleEnabled("mentions") || !app.config.mentions.enabled || !owner) return null;
  messages = currentLarkMaterials(app, chat.id, messages);
  // The owner wrote here: a draft card waiting on a message here may be one they answered themselves (mention-reply.ts).
  if (messages.some((m) => m.sender?.id === owner && m.msg_type !== "system")) void settleAnsweredDrafts(app, chat.id).catch((e) => console.warn(`[omem] 看你有没有自己回时出错：${(e as Error).message}`));
  // single 先排原来的运行，关注让出消息时还能唤醒它。
  if (!singleReply(app) && messages.length && inboxClaims(app, chat.id, messages[0].message_id).replyContext) return null;
  const { appId } = larkConfig(app);
  const picked = messages.filter((m) => looksForOwner(appId, chat.kind, m, owner)).map((m) => ({ id: m.message_id, topicId: m.thread_id ?? null, sender: m.sender?.name ?? "", atMs: timeMs(m.create_time) }));
  return picked.length ? queueMentions(app, lark, chat, picked, opts) : null;
}

/** The stored messages with the chat line each one is (its citation). */
function storedMessages(app: App, ids: string[]): MentionMessage[] {
  const out: MentionMessage[] = [];
  for (const id of ids) {
    const m = one<{ message_id: string; thread_id: string | null; parent_id: string | null; sender_id: string | null; sender_name: string; msg_type: string; content: string; create_ms: number; source_id: string | null }>(app.db, "select * from lark_messages where message_id = ?", id);
    if (!m) continue;
    const { userId } = hostAccount(app);
    asSaidTo(app, userId, [m]);
    const at = one<{ source_id: string; line: number }>(app.db, "select l.source_id, l.line from lark_message_lines l join sources s on s.id = l.source_id where l.message_id = ? and s.deleted_at is null order by (l.source_id = ?) desc, s.captured_at limit 1", id, m.source_id ?? "");
    const parent = m.parent_id ? one<{ message_id: string; sender_name: string; content: string }>(app.db, `select message_id, sender_name, content from lark_messages where message_id = ? and ${heldMessage("lark_messages")}`, m.parent_id) : undefined;
    if (parent) asSaidTo(app, userId, [parent]);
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
function talkAround(app: App, chatId: string, topicId: string | null, messages: MentionMessage[]) {
  // No messages, nothing to be around (and min / max of nothing are infinities, which PostgreSQL will not compare with a bigint).
  if (!messages.length) return "";
  const ids = new Set(messages.map((m) => m.id));
  const first = Math.min(...messages.map((m) => m.atMs));
  const last = Math.max(...messages.map((m) => m.atMs));
  const topic = topicId ? " and thread_id = ?" : "";
  const args = topicId ? [chatId, topicId] : [chatId];
  type Row = { message_id: string; sender_name: string; sender_kind: string; msg_type: string; content: string; create_ms: number };
  const before = all<Row>(app.db, `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${topic} and create_ms <= ? and ${heldMessage("lark_messages")} order by create_ms desc limit ?`, ...args, first, LIMITS.around + ids.size).reverse();
  const after = all<Row>(app.db, `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${topic} and create_ms > ? and ${heldMessage("lark_messages")} order by create_ms limit 5`, ...args, last);
  const lines: string[] = [];
  let chars = 0;
  // Newest first, so the budget keeps what is closest to the messages.
  for (const r of asSaidTo(app, hostAccount(app).userId, [...before, ...after]).filter((r) => !ids.has(r.message_id)).reverse()) {
    const line = `[${localTime(app, r.create_ms)}] ${r.sender_name || "?"}${r.sender_kind === "owner" ? "（本人）" : r.sender_kind === "app" ? "（机器人）" : ""}：${truncate(messageText({ content: r.content, msg_type: r.msg_type }).replace(/\s+/g, " "), 300)}`;
    if (chars + line.length > LIMITS.aroundChars) break;
    chars += line.length;
    lines.unshift(line);
  }
  return lines.join("\n");
}

/** Who sent it, as far as capture knows: how often they write, whether they write to the owner one-to-one. */
function senderLine(app: App, m: MentionMessage) {
  if (!m.senderId) return m.sender;
  const since = Date.now() - 30 * 86400_000;
  const n = one<{ n: number }>(app.db, "select count(*) n from lark_messages where sender_id = ? and create_ms > ?", m.senderId, since)?.n ?? 0;
  const p2p = !!one(app.db, "select 1 from lark_messages m join lark_cursors c on c.chat_id = m.chat_id where m.sender_id = ? and c.kind = 'p2p' limit 1", m.senderId);
  const asked = one<{ n: number }>(app.db, "select count(*) n from handled_messages h join lark_messages m on m.message_id = h.message_id where h.channel = ? and m.sender_id = ? and m.create_ms > ?", handledKey(lark), m.senderId, since)?.n ?? 0;
  return `${m.sender}（近 30 天在你能看到的会话里发过 ${n} 条消息${p2p ? "，和你有私聊" : ""}${asked > 1 ? `，找过你 ${asked} 次` : ""}）`;
}

const lark: MentionChannel = {
  id: "lark",
  label: "飞书",
  messages: storedMessages,
  spaceOf: (app, chatId, messageId) =>
    one<{ space_id: string }>(app.db, "select s.space_id from lark_messages m join sources s on s.id = m.source_id where m.message_id = ? and s.deleted_at is null", messageId)?.space_id ?? hostCaptureSpace(app, "lark", chatId),
  chatOf: (app, messageId) => {
    const m = one<{ chat_id: string; source_id: string | null }>(app.db, "select chat_id, source_id from lark_messages where message_id = ?", messageId);
    if (!m) return null;
    const c = one<{ name: string; kind: string; chat_mode: string }>(app.db, "select name, kind, chat_mode from lark_cursors where chat_id = ?", m.chat_id);
    const s = one<{ title: string; meta: string }>(app.db, "select title, meta from sources where (id = ? or uri = ?) and deleted_at is null order by (id = ?) desc limit 1", m.source_id ?? "", `lark:${m.chat_id}`, m.source_id ?? "");
    let kind = c?.kind || c?.chat_mode || "";
    if (!kind && s) try { kind = (JSON.parse(s.meta || "{}") as { chatKind?: string }).chatKind ?? ""; } catch { /* no kind on record */ }
    // A chat with an app (its notifications) is nobody looking for the owner.
    if (kind === "bot" || kind === "own-bot") return null;
    return { id: m.chat_id, name: c?.name || s?.title || m.chat_id, kind: kind === "p2p" ? "p2p" : "group" };
  },
  ownerSeen: async (app, m, skipWhen) => !!m.ref && (await ownerAlreadyHandled(app, { sourceRefs: [m.ref] }, skipWhen)),
  // Recalled since it was collected: Feishu still returns the message, marked deleted. Unknown (no CLI, no access) counts as there.
  gone: async (_app, messages) => {
    const ids = messages.map((m) => m.id).filter((id) => id.startsWith("om_")).slice(0, 50);
    if (!ids.length) return [];
    try {
      const v = await larkCli(["im", "+messages-mget", "--message-ids", ids.join(","), "--no-reactions", "--as", "user", "--format", "json"], 20_000);
      return flattenReplies((v.data?.messages ?? []) as LarkMessage[]).filter((m) => m.deleted && ids.includes(m.message_id)).map((m) => m.message_id);
    } catch { return []; }
  },
  takenElsewhere(app, chatId, m) {
    const claims = inboxClaims(app, chatId, m.id);
    if (claims.lease) return claims.blocked;
    return !!claims.replyContext || claims.delivery?.readOnly === false || claims.addressed;
  },
  ruleKey: (id) => `lark:${id}`,
  talkAround,
  senderLine,
  handedLines: (app, sourceIds, since) =>
    all<{ source_id: string; line: number }>(app.db,
      `select l.source_id, l.line from handled_messages h join lark_message_lines l on l.message_id = h.message_id
        where h.channel = ? and h.at > ? and l.source_id in (${sourceIds.map(() => "?").join(",")}) order by l.source_id, l.line`,
      handledKey(lark), since, ...sourceIds).map((r) => `src:${r.source_id}#L${r.line}`),
  // The owner's own chat with the bot.
  ownerConversation: (app) => {
    const chat = one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'")?.value;
    return chat ? one<{ id: string }>(app.db, "select id from conversations where channel = 'lark' and external_id = ? and status = 'active' order by updated_at desc limit 1", chat)?.id ?? null : null;
  },
  // The owner's own messages after the ask: under it (a quote reply, the topic), or the next ones in a
  // private chat; in a group's main stream only within two hours. Signed ones were sent by omem.
  ownerSaid: (app, at, afterMs, beforeMs) => {
    const semantics = storedChannelSemantics("lark");
    const ids = at.messageIds.length ? at.messageIds : [""];
    const rows = all<{ content: string; create_ms: number; parent_id: string | null; thread_id: string | null }>(app.db,
      `select content, create_ms, parent_id, thread_id from lark_messages where chat_id = ? and sender_kind = 'owner' and create_ms > ? and create_ms < ? and msg_type in ('text', 'post') order by create_ms limit 20`,
      at.chatId, afterMs, beforeMs);
    return rows
      .filter((r) => (r.parent_id && ids.includes(r.parent_id)) || (at.topicId ? r.thread_id === at.topicId : at.chatKind === "p2p" || (!r.thread_id && r.create_ms < afterMs + 2 * 3600_000)))
      .filter((r) => r.content.trim() && !semantics?.isSyntheticOwnerMessage(app, { text: r.content }))
      .slice(0, 3)
      .map((r) => ({ text: r.content, atMs: r.create_ms }));
  },
  readHint: "消息里的文档已收进来的用 search / read_source 读，没收进来的飞书文档用 lark_doc_fetch（只读）。",
  // The reminder, then a button that opens the message itself in Feishu (the chat at that message) and — when the assistant looked into it — one for what it found.
  reminderCard: (app, n, links, images) => {
    // The message itself is the highlighted button.
    const buttons: CardButton[] = links.map((l) => (l.origin ? { text: l.text, url: l.url, style: "primary" as const } : { text: l.text, url: l.url }));
    return buildCard({
      title: n.title,
      ...(n.tone ? { color: n.tone === "warning" ? "orange" as const : "green" as const } : {}),
      blocks: [
        { markdown: resolveCitationsSync(app, n.body, n.runId ? { runId: n.runId } : {}) || " " },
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
