import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { hostCaptureSpace } from "../../../../kernel/identity/capture-space.ts";
import { storedChannelSemantics } from "../../../../kernel/channels/stored-semantics.ts";
import { truncate } from "../../../../core/util.ts";
import { addressed, ruleClaim, rulesJudging } from "../../../../loops/rules/store.ts";
import { handledKey, registerMentionChannel, type MentionChannel, type MentionChat, type MentionMessage } from "../../../../loops/mentions/channel.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { attentionPrecheck, type AttentionKey, type AttentionPrecheck } from "../../../../loops/mentions/attention-claim.ts";
import { FOLLOW_WAIT_MS } from "../../../../loops/mentions/handling.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { larkWatchAttentionClaim } from "./lark-mention-claim.ts";
import { queueMentions } from "../../../../loops/mentions/mentions.ts";
import { LIMITS, localTime } from "../../../../loops/mentions/triage.ts";
import { flattenReplies, isApp, mentionIds, messageText, timeMs, type LarkMessage } from "./lark-messages.ts";
import { larkCli } from "../lark-cli.ts";
import { larkConfig } from "../module/config.ts";
import { ownerAlreadyHandled } from "../../../../kernel/asks/notify-gate.ts";
import { contextsOfChat } from "../../../../loops/intake/listen.ts";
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

/** Current group-wide heuristic, kept for live behavior and the replay comparison. */
const repliedByContext = (app: App, chatId: string) => moduleEnabled("intake") && contextsOfChat(app, chatId, OWNER).some((c) => c.knobs.reply !== "none");
const legacyWatchRow = (app: App, messageId: string) => !!one(app.db,
  "select 1 from handled_messages where message_id = ? and channel = 'lark' and coalesce(rule, '') not like 'read:%'", messageId);

/** Whether this message is someone (not the owner, not a bot) looking for the owner. */
function looksForOwner(appId: string | undefined, chat: MentionChat, m: LarkMessage, owner: string, nowMs = Date.now()) {
  if (m.msg_type === "system" || !m.sender?.id || m.sender.id === owner || isApp(m) || m.sender.id === appId) return false;
  if (nowMs - timeMs(m.create_time) > FRESH_MS) return false;
  return chat.kind === "p2p" ? true : mentionIds(m).includes(owner);
}

/**
 * Explicit replay entry for a captured group batch, after storage and watch routing.
 * Not called from live capture, the bot or search-ahead: no writes, scheduling, model or sends.
 * The caller supplies the trusted capture identity (bot and CLI IDs differ). Bot / rule priority
 * remains external to watch evidence; this reports rather than consumes their existing claim.
 */
export function previewLarkMentionClaims(app: App, chat: MentionChat, messages: LarkMessage[], owner: string | undefined,
  opts: { nowMs?: number; waitStartedAtMs?: number } = {}) {
  const verdicts: { eventId: string; legacyWatchSuppresses: boolean; precheck: AttentionPrecheck | { action: "defer"; reason: "bot-addressed" | "rules-judging" | "rule-claim" } }[] = [];
  if (!moduleEnabled("mentions") || !app.config.mentions.enabled || !owner || chat.kind !== "group") return verdicts;
  const { userId } = hostAccount(app);
  const { appId } = larkConfig(app);
  const nowMs = opts.nowMs ?? Date.now();
  const legacyGroup = repliedByContext(app, chat.id);
  const seen = new Set<string>();
  for (const m of messages) {
    const occurredAtMs = timeMs(m.create_time);
    if (!m.message_id || seen.has(m.message_id) || m.deleted || (m.chat_id && m.chat_id !== chat.id) ||
        !Number.isSafeInteger(occurredAtMs) || occurredAtMs > nowMs || !looksForOwner(appId, chat, m, owner, nowMs)) continue;
    seen.add(m.message_id);
    const eventId = m.message_id;
    const ruleKey = `lark:${eventId}`;
    const legacyWatchSuppresses = legacyGroup || legacyWatchRow(app, eventId);
    const rule = ruleClaim(app, ruleKey, `chat:${chat.id}`, new Date(occurredAtMs).toISOString());
    const priority = rulesJudging(ruleKey) ? "rules-judging" : rule && !rule.failed ? "rule-claim" : addressed(app, ruleKey) ? "bot-addressed" : null;
    if (priority) {
      verdicts.push({ eventId, legacyWatchSuppresses, precheck: { action: "defer", reason: priority } });
      continue;
    }
    const key: AttentionKey = { channel: "lark", eventId, chatId: chat.id, topicId: m.thread_id ?? null, occurredAtMs, beneficiaryId: userId, effect: "private-attention" };
    const proof = larkWatchAttentionClaim(app, key, nowMs);
    verdicts.push({ eventId, legacyWatchSuppresses, precheck: attentionPrecheck(key, proof, { nowMs, waitMs: FOLLOW_WAIT_MS, startedAtMs: opts.waitStartedAtMs }) });
  }
  return verdicts;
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
  // The owner wrote here: a draft card waiting on a message here may be one they answered themselves (mention-reply.ts).
  if (messages.some((m) => m.sender?.id === owner && m.msg_type !== "system")) void settleAnsweredDrafts(app, chat.id).catch((e) => console.warn(`[omem] 看你有没有自己回时出错：${(e as Error).message}`));
  // A group in a 关注 that may reply has its own handler, which sees these messages already.
  if (repliedByContext(app, chat.id)) return null;
  const { appId } = larkConfig(app);
  const picked = messages.filter((m) => looksForOwner(appId, chat, m, owner)).map((m) => ({ id: m.message_id, topicId: m.thread_id ?? null, sender: m.sender?.name ?? "", atMs: timeMs(m.create_time) }));
  return picked.length ? queueMentions(app, lark, chat, picked, opts) : null;
}

/** The stored messages with the chat line each one is (its citation). */
function storedMessages(app: App, ids: string[]): MentionMessage[] {
  const out: MentionMessage[] = [];
  for (const id of ids) {
    const m = one<{ message_id: string; thread_id: string | null; parent_id: string | null; sender_id: string | null; sender_name: string; msg_type: string; content: string; create_ms: number; source_id: string | null }>(app.db, "select * from lark_messages where message_id = ?", id);
    if (!m) continue;
    const at = one<{ source_id: string; line: number }>(app.db, "select l.source_id, l.line from lark_message_lines l join sources s on s.id = l.source_id where l.message_id = ? and s.deleted_at is null order by (l.source_id = ?) desc, s.captured_at limit 1", id, m.source_id ?? "");
    const parent = m.parent_id ? one<{ sender_name: string; content: string }>(app.db, "select sender_name, content from lark_messages where message_id = ?", m.parent_id) : undefined;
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
  const before = all<Row>(app.db, `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${topic} and create_ms <= ? order by create_ms desc limit ?`, ...args, first, LIMITS.around + ids.size).reverse();
  const after = all<Row>(app.db, `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${topic} and create_ms > ? order by create_ms limit 5`, ...args, last);
  const lines: string[] = [];
  let chars = 0;
  // Newest first, so the budget keeps what is closest to the messages.
  for (const r of [...before, ...after].filter((r) => !ids.has(r.message_id)).reverse()) {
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
  // A watch's handler (channel `lark` in handled_messages, lark-watch.ts; the bots' own rows only record
  // delivery), or the bot answering someone who @-ed it (rules/store.ts markAddressed).
  takenElsewhere: (app, chatId, m) => repliedByContext(app, chatId) || legacyWatchRow(app, m.id) || addressed(app, `lark:${m.id}`),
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
