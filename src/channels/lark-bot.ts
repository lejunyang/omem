import { pairingLine, type PairDisplay } from "../agents/pair-labels.ts";
import { recordIncident } from "../core/incidents.ts";
import { modelDisplayName } from "../core/ai-keys.ts";
import { parseAiCommand } from "../agents/ai-command.ts";
import { commandNames, expandShortcut, parseCommand } from "../agents/commands.ts";
import { updateThread, type Thread } from "../agents/threads.ts";
import { homeOf, noteAnchor, noteTopicRoot, replyAnchor } from "../agents/home.ts";
import { isApp, persistChatMessages, type LarkMessage } from "./lark-messages.ts";
import { resourceKeys } from "./lark-resource-keys.ts";
import { queueMention } from "./lark-mentions.ts";
import { isMentionRun, mentionOf } from "../mentions/mentions.ts";
import { chatSpace } from "./lark-personal.ts";
import { cardImages, notificationCard } from "./item-notification.ts";
import * as lark from "@larksuiteoapi/node-sdk";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleIngest } from "../agents/jobs.ts";
import { isFollowOptOut, registerThreadSender, retryChannelReply } from "../agents/inbox.ts";
import { addRunEvent, getRun, setRunOutput } from "../agents/runs.ts";
import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { addNotificationSink, setPushChannel, deferNotification, markPushed, markQuiet, markReadIds, notificationCardOf, setNotificationCard, takeDeferred, withDeferredPush, type Notification } from "../core/notify.ts";
import { larkOpenIdOf, nameForOthers, OWNER } from "../core/users.ts";
import { webLink } from "../core/util.ts";
import { botOfChannel, withBot } from "../core/bot-context.ts";
import { importFile, keepOriginal, needsDocumentConversion } from "../sources/import.ts";
import { bundledNotifications, deliveryPlan, inQuietHours, laterSummary, summaryLine, QUIET_HANDLED } from "../core/notify.ts";
import { quietHandledNotification } from "./notify-gate.ts";
import { findSourceByUri, sourceText } from "../sources/store.ts";
import { answerFromChannel, resolveCitations } from "./common.ts";
import { registerCodeProgress } from "./lark-code-progress.ts";
import { postNotificationAsk, registerLarkAsks } from "./lark-asks.ts";
import { showSuggestions } from "../agents/asks.ts";
import { answerOnCard, sayCard, setTurnCard, startReplyProgress, turnCard } from "./lark-progress.ts";
import { closeStaleBubbles, finishCot } from "./lark-cot.ts";
import { showThinking, watchAgentBubbles } from "./lark-agent-cot.ts";
import { watchWorkProgress } from "./lark-work-progress.ts";
import { handleCardAction } from "./lark-actions.ts";
import { buildCard, larkBotInfo, larkOwnerOpenId, onLarkSent, openLarkTopic, postedByOmem, reactLark, sendLark, type Target, setLarkBotClient, unreactLark, updateLarkCard } from "./lark-send.ts";
import { bindAnswerer, botChannel, botRoster, chatContext, contextLines, keepsRecords, larkUser, learnPeerIds, personSpoke, registerRelay, relayMentions, renderBotMentions, rosterNote, topicIsolated, type BotRef } from "./lark-bots.ts";
import { chatRecordSpace, readChatHistory } from "./lark-bot-history.ts";
import { larkAppSecret } from "./lark-setup.ts";
import { answeredDirectly, routeWatchedMessages, watchPurpose } from "./lark-watch.ts";
import { answersHumanGroupAsk, askAsGuest, guestApprovalCard, guestsAllowed, onGuestApproved, ownerInChat, waitGuest, type GuestApproval } from "./lark-guest.ts";
import { claimedByRule, endJudging, markAddressed, startJudging } from "../rules/store.ts";
import { larkSenderNames } from "./lark-sender.ts";
import { markLarkSent, onLarkReaction, recordLarkSent } from "./lark-feedback.ts";
import { DOC_EVENTS, onDocEvent } from "./lark-doc-events.ts";
import { realMentions } from "./lark-people.ts";
import { CHAT_GONE, larkErrorText, larkPrivateChat, setMentionResolver, setReplyFallback, type GoneReplyPlace } from "./lark-send.ts";
import { extensions } from "../kernel/modules/host.ts";
import type { ExtensionPoints } from "../kernel/modules/extension-points.ts";
import "../kernel/channels/reply-claims.ts";

/** Events apps often subscribe to that omem reads another way; seen on a real bot during meetings and group changes. */
const QUIET_EVENTS = [
  "vc.bot.meeting_activity_v1",
  "vc.bot.meeting_ended_v1",
  "im.chat.member.user.deleted_v1",
  "im.chat.member.bot.added_v1",
  "im.chat.member.bot.deleted_v1",
];

/**
 * The SDK logs a failed API call as the whole HTTP request and response (dozens of lines each); the
 * callers already say what went wrong. One line per call: method, path, status and Feishu's code.
 */
function brief(x: unknown): unknown {
  const e = x as { config?: { method?: string; url?: string }; response?: { status?: number; data?: { code?: number; msg?: string } }; message?: string } | null;
  if (e && typeof e === "object" && (e.config || e.response)) {
    const path = (e.config?.url ?? "").replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    return `${(e.config?.method ?? "").toUpperCase()} ${path} → ${e.response?.status ?? "?"} ${e.response?.data?.code ?? ""} ${e.response?.data?.msg ?? e.message ?? ""}`.trim();
  }
  if (Array.isArray(x)) return x.map(brief);
  return x;
}
const sdkLogger = {
  error: (...m: unknown[]) => console.warn("[lark]", ...m.map(brief)),
  warn: (...m: unknown[]) => console.warn("[lark]", ...m.map(brief)),
  info: () => {},
  debug: () => {},
  trace: () => {},
};

/**
 * A turn that failed or was stopped has no answer to put on the card it spoke on: the card stops
 * saying "处理中" and keeps what was said, and the notice goes out as a message people are told about.
 */
async function endTurnCard(app: App, runId: string, chatId: string) {
  const card = turnCard(app, runId);
  if (!card) return;
  setTurnCard(app, runId, null);
  const said = all<{ text: string; created_at: string }>(app.db, `select text, created_at from messages
    where conversation_id = ? and role = 'assistant' and json_extract(meta, '$.interim') = 1 and json_extract(meta, '$.runId') = ?
    order by created_at, rowid`, getRun(app, runId).lane, runId);
  if (!said.length) return;
  const lines = await Promise.all(said.map(async (m) => ({ at: m.created_at, markdown: await resolveCitations(app, m.text, { runId, chatId }) })));
  await updateLarkCard(card, sayCard(lines, app.config.timezone, true)).catch(() => {});
}

export function answerNote(app: App, runId: string | null) {
  if (!runId) return undefined;
  const r = getRun(app, runId);
  const provider = r.ai?.profile ?? r.profileId;
  const pair = r.output.pairing as PairDisplay | undefined;
  return [`id ${r.id}`, ...(provider ? [
    provider, modelDisplayName(r.ai?.model) || "默认模型", r.ai?.effort || "默认强度",
  ] : []), ...(pair && pairingLine(pair) ? [pairingLine(pair)] : [])].join(" · ");
}

/**
 * Feishu/Lark bot channel.
 *
 * - Private chat with the owner (and registered users) talks to the assistant,
 *   with a live progress card that turns into the answer.
 * - In groups the bot is in, every message is captured as a chat source; an
 *   @mention of the bot by a user starts a turn in that chat's (or topic's)
 *   thread; watched groups hand messages to their handler spec.
 * - Card buttons and forms come back through `card.action.trigger`: drafts are
 *   sent or dropped, other actions continue the conversation that posted them,
 *   and only the people a card names may act on it.
 */
type Inbound = {
  chatId: string;
  chatType: "p2p" | "group";
  messageId: string;
  senderId: string;
  /** Tenant-wide user_id, when the app may read it (the same in every app, unlike open_id). */
  senderUserId?: string;
  senderName: string;
  text: string;
  mentionsBot: boolean;
  mentions: string[];
  createTime: string;
  /** Topic (话题) the message belongs to: thread_id in topic groups and threaded replies. */
  topicId?: string;
  /** Quoted / reply-referenced message, resolved to readable text. */
  quote?: { messageId?: string; sender?: string; senderId?: string; text?: string; origin?: string };
  /** People this message brings up besides its sender, by name, with the open_id this bot knows them by: who it @s, who wrote the message it quotes. */
  people?: Record<string, string>;
  /** Feishu message type (text, post, share_chat…). */
  type?: string;
  raw?: string;
  parentId?: string;
  rootId?: string;
  /** @_user_N placeholders in the text → who they are. */
  mentionNames?: Record<string, { name: string; isBot: boolean }>;
  /** Sent by an app (alert cards, other bots). */
  fromApp?: boolean;
  /** An image or file sent on its own right after its sender asked the bot here: part of that request. */
  followsAsk?: boolean;
};

export function messageText(raw: string | undefined, type: string | undefined): string {
  if (!raw) return "";
  try {
    const c = JSON.parse(raw);
    if (type === "text") return String(c.text ?? "");
    if (type === "post") {
      const body = c.content ?? c.zh_cn?.content ?? c.en_us?.content ?? [];
      // Images and videos inside rich text keep their keys (the same forms as captured messages), or the turn loses them.
      const node = (n: { tag: string; text?: string; href?: string; image_key?: string; file_key?: string; emoji_type?: string }) =>
        n.tag === "img" && n.image_key ? `![Image](${n.image_key})` : n.tag === "media" && n.file_key ? `[Media: ${n.file_key}]` : n.tag === "emotion" && n.emoji_type ? `[${n.emoji_type}]` : (n.text ?? n.href ?? "");
      return [c.title, ...body.map((line: Parameters<typeof node>[0][]) => line.map(node).join(""))].filter(Boolean).join("\n");
    }
    if (type === "image") return "[图片]";
    if (type === "file") return `[文件] ${c.file_name ?? ""}`;
    if (type === "interactive") {
      // Visible text of the card; the API answers "请升级至最新版本客户端" for newer card schemas, which says nothing.
      const texts: string[] = [];
      const walk = (v: unknown) => {
        if (Array.isArray(v)) return v.forEach(walk);
        if (!v || typeof v !== "object") return;
        const o = v as Record<string, unknown>;
        if (typeof o.text === "string" && o.text.trim()) texts.push(o.text);
        else if (typeof o.content === "string" && o.content.trim()) texts.push(o.content);
        for (const x of Object.values(o)) if (x && typeof x === "object") walk(x);
      };
      walk(c.elements ?? c.body ?? []);
      const title = c.title ?? c.header?.title?.content ?? "";
      const body = texts.filter((t) => !/请升级至最新版本客户端/.test(t)).join(" ").replace(/\s+/g, " ").slice(0, 1500);
      return `[卡片]${title ? ` ${title}` : ""}${body ? ` ${body}` : ""}`;
    }
    return `[${type}]`;
  } catch {
    return raw;
  }
}

/** Messages that carry material but no instruction; the words usually follow, so the turn waits longer. */
export const CONTENT_ONLY_TYPES = new Set(["share_chat", "share_user", "merge_forward", "image", "file", "media", "audio", "sticker", "share_calendar_event"]);

type ContentLookups = {
  /** A group's name, or null when neither the bot nor the owner's lark-cli can read it. */
  chatName: (chatId: string) => Promise<string | null>;
  userName: (openId: string) => Promise<string>;
  /** The messages inside a merged forward (in order). */
  children: (messageId: string) => Promise<{ sender: string; type: string; content: string }[]>;
};

/**
 * Readable text for message kinds whose body is only ids (shared group, contact card, merged
 * forward). The agent gets the group's name and chat_id, and where its messages already are,
 * instead of a bare "[share_chat]".
 */
export async function describeLarkContent(app: App, msg: { messageId: string; type: string | undefined; content: string | undefined }, look: ContentLookups): Promise<string> {
  let c: Record<string, unknown> = {};
  try {
    c = JSON.parse(msg.content || "{}");
  } catch {}
  if (msg.type === "share_chat" && typeof c.chat_id === "string") {
    const chatId = c.chat_id;
    const name = await look.chatName(chatId).catch(() => null);
    const src = one<{ id: string }>(app.db, "select id from sources where uri = ? and deleted_at is null order by updated_at desc limit 1", `lark:${chatId}`);
    const where = src ? `已采集为材料 [${name ?? chatId}](src:${src.id})` : "还没有采集：要读它的消息，用 set_lark_subscription 订阅、set_lark_backfill 回溯";
    return `[分享群聊]「${name ?? "读不到群名"}」chat_id=${chatId}，${where}`;
  }
  if (msg.type === "share_user" && typeof c.user_id === "string") return `[分享名片] ${await look.userName(c.user_id)}`;
  if (msg.type === "merge_forward") {
    const items = await look.children(msg.messageId).catch(() => []);
    if (!items.length) return "[合并转发]（读不到其中的消息）";
    const lines = items.slice(0, 60).map((m) => `- ${m.sender}: ${messageText(m.content, m.type).replace(/\n/g, " ⏎ ").slice(0, 500)}`);
    return [`[合并转发] ${items.length} 条`, ...lines, ...(items.length > 60 ? [`- …另有 ${items.length - 60} 条`] : [])].join("\n");
  }
  return messageText(msg.content, msg.type);
}

/**
 * Where a message's images and files are: the agent reads them by message id and key
 * (lark_message_file), and the turn's text carries neither. Empty when there are none.
 */
export function attachmentNote(msg: { messageId: string; type: string | undefined; content: string | undefined }): string {
  const keys = msg.content ? [...resourceKeys("", msg.content, msg.type).required] : [];
  return keys.length ? `（这条消息带 ${keys.length} 个图片或附件：message_id=${msg.messageId}，file_key=${keys.join("、")}；要看内容用 lark_message_file 读）` : "";
}

/**
 * Feishu pushes an event again when it did not get the acknowledgement in time (after ~15 s, 5 min,
 * 1 h…). The first delivery wins, also across restarts; repeats would otherwise become new turns.
 */
/** How long after asking the bot in a group an image or file from the same person still belongs to that request. */
const FOLLOW_ASK_MS = 2 * 60_000;

/** A message event arriving this long after it was sent is logged (normally it takes a second or two). */
const LATE_DELIVERY_MS = 60_000;

export function firstDelivery(app: App, messageId: string, channel = "lark-bot") {
  return run(app.db, "insert or ignore into handled_messages(channel,message_id,rule,at) values(?,?,'',?)", channel, messageId, new Date().toISOString()).changes > 0;
}

/**
 * Where a reply goes when the message it replied to was recalled (lark-send.ts postBesideGone): that
 * message's chat and topic as recorded (the message itself, else what was sent there, else the
 * conversation), other messages of the topic to reply under (its root first, then the latest, the
 * bot's own included), and who wrote the gone message as the posting bot knows them.
 */
export function goneReplyPlace(app: App, replyTo: string, to: Target): GoneReplyPlace | null {
  const m = one<{ chat_id: string; thread_id: string | null; sender_id: string | null; sender_kind: string }>(app.db,
    "select chat_id, thread_id, sender_id, sender_kind from lark_messages where message_id = ?", replyTo);
  const s = one<{ chat_id: string | null; conversation_id: string | null }>(app.db, "select chat_id, conversation_id from lark_sent where message_id = ?", replyTo);
  const convId = to.conversationId ?? s?.conversation_id ?? null;
  const conv = convId ? one<{ external_id: string | null; topic: string | null; last: string | null }>(app.db,
    "select external_id, json_extract(settings, '$.lastTopicId') topic, json_extract(settings, '$.lastMessageId') last from conversations where id = ?", convId) : null;
  const [convChat, convTopic] = (conv?.external_id ?? "").split("#");
  const chatId = to.chatId ?? m?.chat_id ?? s?.chat_id ?? (convChat || null);
  if (!chatId) return null;
  const topic = m?.thread_id ?? (to.inThread ? (conv?.topic ?? convTopic ?? null) : null);
  const others: string[] = [];
  if (topic) {
    others.push(...all<{ message_id: string }>(app.db, `select message_id from lark_messages where chat_id = ? and thread_id = ? and message_id != ?
      order by (parent_id is null or parent_id = '') desc, create_ms desc limit 4`, chatId, topic, replyTo).map((r) => r.message_id));
    if (convId) others.push(...all<{ message_id: string }>(app.db, "select message_id from lark_sent where conversation_id = ? and message_id != ? order by at desc limit 2", convId, replyTo).map((r) => r.message_id));
    if (conv?.last && conv.last !== replyTo) others.push(conv.last);
  }
  // The asker, in the ids of the bot that posts (main: its open_id; another bot: the tenant user_id); not in a private chat, nor a bot.
  let asker: string | null = null;
  if (m?.sender_id && m.sender_kind !== "app" && !larkPrivateChat(app, chatId)) {
    const p = one<{ bot_open_id: string | null; user_id: string | null }>(app.db, "select bot_open_id, user_id from lark_people where bot_open_id = ? or cli_open_id = ? limit 1", m.sender_id, m.sender_id);
    asker = (!to.bot || to.bot === "main" ? p?.bot_open_id : p?.user_id) ?? null;
  }
  return { chatId, topic, others: [...new Set(others)], asker };
}

function kv(app: App, key: string, value?: string) {
  if (value === undefined) return one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value;
  run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, value);
  return value;
}

export function larkNotificationOutlet(app: App) {
  const cfg = app.config.lark;
  // Background work tied to a conversation goes there (its Feishu topic, through its bot), never as
  // a private DM; the rest reaches the owner through the main bot.
  const notifyConversation = (n: Notification) => {
    const cid = n.larkConversationId;
    if (!cid) return null;
    const t = one<{ channel: string; external_id: string | null; last: string | null; topic: string | null }>(app.db, "select channel, external_id, json_extract(settings, '$.lastTopicId') topic, json_extract(settings, '$.lastMessageId') last from conversations where id = ? and (channel = 'lark' or channel like 'lark:%')", cid);
    if (!t?.external_id) return null;
    const [chatId, topic] = t.external_id.split("#");
    const inThread = !!(t.topic ?? topic);
    // In the chat itself only the work's own message is quoted (agents/home.ts), else none.
    return { chatId, inThread, replyTo: (inThread ? t.last : replyAnchor(app, n.runId, cid)) ?? undefined, bot: botOfChannel(t.channel) };
  };
  const targetOf = (n: Notification) => {
    const inThread = notifyConversation(n);
    const target = inThread
      ? (inThread.replyTo ? { replyTo: inThread.replyTo, inThread: inThread.inThread } : { chatId: inThread.chatId })
      : n.userId === OWNER
        ? (kv(app, "lark_owner_chat") ? { chatId: kv(app, "lark_owner_chat")! } : cfg.ownerOpenId ? { userId: cfg.ownerOpenId } : null)
        : { userId: larkOpenIdOf(app, n.userId) ?? "" };
    if (!target || (!("userId" in target) && !("chatId" in target) && !("replyTo" in target)) || ("userId" in target && !target.userId)) return null;
    return target;
  };
  /**
   * A reminder of someone @-ing the owner in a group, sent into that group as a card only the owner sees
   * (mentions.to = ephemeral). False, to go the usual way (the private chat): another setting or channel,
   * a private chat, a digest, the owner or the main bot not in that group, or Feishu refusing it.
   * A card only one person sees cannot be replied to, so carrying on is done with its buttons or the web.
   */
  const mentionInGroup = async (n: Notification, images: Awaited<ReturnType<typeof cardImages>>, withAsk: boolean) => {
    if (n.userId !== OWNER || app.config.mentions.to !== "ephemeral" || n.bundle?.length || n.digest || n.entityId) return false;
    let m: ReturnType<typeof mentionOf> = null;
    try { m = mentionOf(app, n.runId); } catch { return false; }
    if (!m || m.chatKind !== "group" || (m.channel && m.channel !== "lark")) return false;
    const { ownerInChatKnown } = await import("./lark-guest.ts");
    if ((await ownerInChatKnown(app, m.chatId).catch(() => null)) === false) return false;
    const { larkOwnerOpenId, sendEphemeral } = await import("./lark-send.ts");
    const owner = larkOwnerOpenId(app, "main");
    if (!owner) return false;
    try {
      const ask = withAsk && n.askId ? (await import("../agents/asks.ts")).getAsk(app, n.askId) : null;
      if (ask && ask.status !== "pending") return false;
      const sent = ask
        ? await (await import("./lark-asks.ts")).postEphemeralAsk(app, ask, m.chatId, "main", owner, n.title)
        : await sendEphemeral(m.chatId, owner, notificationCard(app, n, images), "main");
      setNotificationCard(app, n.id, sent.messageId, "main");
      return true;
    } catch (e) {
      console.warn(`[omem] 有人找你的提醒在群里发不出，改发私聊：${(e as Error).message}`);
      return false;
    }
  };
  const push = (n: Notification, deferred = false) => withBot(notifyConversation(n)?.bot, async () => {
    const to = targetOf(n);
    if (!to) return;
    // A handling of someone looking for the owner (mentions/mentions.ts): its card carries the run, so replying to it carries on with that work.
    const target = { ...to, purpose: "notification" as const, ...(isMentionRun(app, n.runId) ? { runId: n.runId } : {}) };
    // The newer state of a card already sent (an authorization now done): edit that card, no new ping.
    const earlier = n.replaces ? notificationCardOf(app, n.replaces) : null;
    const images = n.images?.length ? await cardImages(app, n) : [];
    if (earlier) {
      const { updateLarkCard, recordInteraction } = await import("./lark-send.ts");
      try {
        await updateLarkCard(earlier.messageId, notificationCard(app, n, images), earlier.bot);
        setNotificationCard(app, n.id, earlier.messageId, earlier.bot);
        // An item's card now stands for the newer notification: its buttons act on that one.
        if (n.entity === "item" && n.entityId && !n.digest)
          recordInteraction(app, { messageId: earlier.messageId, chatId: ("chatId" in to ? to.chatId : null) ?? null, conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: n.entityId, notificationId: n.id, userId: n.userId }, ...(earlier.bot ? { bot: earlier.bot } : {}) });
        return;
      } catch (e) {
        console.warn(`[omem] 更新原通知卡片失败，改为发新卡片：${(e as Error).message}`);
      }
    }
    // In-app only stays in-app at any hour: nothing new is sent for it (editing a card above is not a ping).
    if (n.urgency === "silent") return;
    // Push policy: non-urgent nudges wait for the morning (sent then if still unread); and when the
    // triggering message is already read by the owner, the change has been seen — no ping (urgent always pushes).
    if (!deferred && deliveryPlan(app, { ...n, outlet: "lark" }).when === "later") {
      deferNotification(app, n.id);
      return;
    }
    // Lessons from "忽略": a class of nudges the owner dismissed stays in-app.
    {
      const { aiIgnoreMatch } = await import("../core/notify-ai-gate.ts");
      const hit = await aiIgnoreMatch(app, n).catch(() => null);
      if (hit) { console.info(`[omem] 通知按忽略规则静默：${hit.rule.id}（${hit.reason}）`); markQuiet(app, n.id, "按你的免提醒规则没有推到飞书"); return; }
    }
    if (await quietHandledNotification(app, n, deferred)) return;
    if (n.bundle?.length) {
      const items = bundledNotifications(app, n.bundle, n.userId);
      const kept = await withoutKnownConclusions(app, items);
      if (kept.length < items.length) {
        if (!kept.length) {
          markQuiet(app, n.id, "汇总里的结论你已经知道，没有再推");
          markReadIds(app, [n.id]);
          return;
        }
        n = { ...n, ...laterSummary(app, kept), bundle: kept.map(item => item.id) };
      }
    }
    // 有人找你: its card opens the message itself; where that message sits in its chat is read now if it was not kept.
    if (n.runId && !n.entityId && !n.digest) await (await import("./mention-card.ts")).prepareMentionOrigin(app, n.runId);
    // A handling's reminder with the reply it drafted: one card, the reminder on top and the draft to send under it.
    if (n.replyDraft && n.runId) {
      const m = mentionOf(app, n.runId);
      if (m) {
        const { draftMentionReply } = await import("./mention-reply.ts");
        const { resolveCitationsSync } = await import("./common.ts");
        const r = await draftMentionReply(app, n.runId, m, n.replyDraft, { title: n.title, markdown: resolveCitationsSync(app, n.body) }, target);
        setRunOutput(app, n.runId, { mentionReply: { draft: r.id } });
        setNotificationCard(app, n.id, r.messageId, notifyConversation(n)?.bot);
        return;
      }
    }
    // 有人找你 in a group (mentions.to): the reminder goes to that group, only the owner sees it; the private chat when that cannot be sent.
    const withAsk = !!n.askId && !!one(app.db, "select 1 from asks where id=? and user_id=? and json_extract(context,'$.notificationOnly')=1", n.askId, n.userId);
    if (await mentionInGroup(n, images, withAsk)) return;
    if (withAsk && n.askId) {
      const sent = await postNotificationAsk(app, n.askId, target, n.title);
      if (sent) setNotificationCard(app, n.id, sent.messageId, "main");
      return;
    }
    // Cards keep external notification links; internal routes stay in the web app.
    const card = notificationCard(app, n, images);
    if (n.digest) {
      // Item digest: each button keeps or reopens one item; the card stays usable for the others.
      const { recordInteraction } = await import("./lark-send.ts");
      const sent = await sendLark(target, { card });
      recordInteraction(app, { messageId: sent.messageId, chatId: ("chatId" in target ? target.chatId : null) ?? null, conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { digest: true, itemIds: [...n.digest.closed, ...n.digest.soon, ...(n.digest.candidates ?? [])], effectIds: n.digest.effects ?? [], notificationId: n.id, userId: n.userId } });
      markPushed(app, n.id, "lark", sent.messageId);
      return;
    }
    if (n.entity === "item" && n.entityId) {
      // Actionable item card: 已处理 / 忽略 resolve the item directly, no agent turn. Kept as the
      // notification's card, so a newer state (`replaces`: a flow's progress) edits it instead of pinging.
      const { recordInteraction } = await import("./lark-send.ts");
      const sent = await sendLark(target, { card });
      recordInteraction(app, { messageId: sent.messageId, chatId: ("chatId" in target ? target.chatId : null) ?? null, conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: n.entityId, notificationId: n.id, userId: n.userId } });
      setNotificationCard(app, n.id, sent.messageId, notifyConversation(n)?.bot);
      return;
    }
    const sent = await sendLark(target, { card });
    setNotificationCard(app, n.id, sent.messageId, notifyConversation(n)?.bot);
  });
  return {
    push: (n: Notification) => withDeferredPush(app, n.replaces ? [n.id, n.replaces] : [n.id], () => push(n)),
    sendDeferred: () => sendDeferredLark(app, push, targetOf),
  };
}

async function withoutKnownConclusions(app: App, items: Notification[]) {
  const quiet = await Promise.all(items.map(n => n.quiet === QUIET_HANDLED || (n.agentInitiated && quietHandledNotification(app, n))));
  return items.filter((_, i) => !quiet[i]);
}

/** Morning delivery. A batch snapshot can become stale while the previous card is in flight. */
async function sendDeferredLark(app: App, push: (n: Notification, deferred: boolean) => Promise<void>, targetOf: (n: Notification) => Target | null) {
  if (inQuietHours(app)) return;
  const byUser = new Map<string, Notification[]>();
  for (const n of takeDeferred(app)) {
    const items = byUser.get(n.userId);
    if (items) items.push(n);
    else byUser.set(n.userId, [n]);
  }
  const sendCard = (items: Notification[]) => {
    const ids = items.map(n => n.id);
    return withDeferredPush(app, ids, async () => {
      const pending = new Set(all<{ id: string }>(app.db, `select id from notifications where id in (select value from json_each(?))
        and read_at is null and json_extract(context,'$.pushed') is null and json_extract(context,'$.quiet') is null and at>?`,
        JSON.stringify(ids), new Date(Date.now() - 86400000).toISOString()).map(row => row.id));
      let remaining = items.filter(n => pending.has(n.id));
      if (remaining.length <= 3) {
        for (const n of remaining) await push(n, true).catch(e => console.warn("[omem] 夜间通知补发失败", e));
        return;
      }
      remaining = await withoutKnownConclusions(app, remaining);
      if (!remaining.length) return;
      const target = targetOf(remaining[0]);
      if (!target) return;
      // Each line says what it is about; the card opens the list when the web has an address to open.
      const lines = remaining.map(n => summaryLine(app, n)).join("\n");
      const list = webLink(app, "#/notifications");
      const sent = await sendLark({ ...target, purpose: "notification" }, { card: buildCard({ title: `夜里的 ${remaining.length} 条通知`, blocks: [{ markdown: lines }, ...(/^https?:\/\//.test(list) ? [{ buttons: [{ text: "打开通知列表", url: list }] }] : [])] }) });
      for (const n of remaining) markPushed(app, n.id, "lark", sent.messageId);
    }).catch(e => console.warn("[omem] 夜间通知补发失败", e));
  };
  for (const items of byUser.values()) {
    const ownCard = (n: Notification) => !!(n.replyDraft || n.askId || n.bundle?.length) || (n.link ?? "").startsWith("#/ui/");
    for (const n of items.filter(ownCard)) await sendCard([n]);
    const rest = items.filter(n => !ownCard(n));
    if (rest.length > 3) await sendCard(rest);
    else for (const n of rest) await sendCard([n]);
  }
}

/**
 * Connect one bot: the main one (lark.appId) or one of lark.bots (lark-bots.ts). Every bot runs
 * this same code; its event handling runs as that bot (core/bot-context.ts), so replies, cards,
 * reactions and lookups go through its own app.
 */
export async function startLarkBot(app: App, ref: BotRef = "main") {
  const cfg = app.config.lark;
  const extra = ref === "main" ? null : (cfg.bots.find((b) => b.id === ref && b.enabled) ?? null);
  if (ref !== "main" && !extra) throw new Error(`没有启用的飞书机器人 ${ref}`);
  const appId = extra ? extra.appId : cfg.appId;
  const appSecret = larkAppSecret(app.home, appId, extra ? `OMEM_LARK_APP_SECRET_${ref.toUpperCase().replace(/-/g, "_")}` : cfg.appSecretEnv);
  if (!appId || !appSecret)
    throw new Error(extra ? `没有 ${appId} 的 App Secret：运行 omem setup → 渠道 → 飞书 → 添加机器人` : "还没有绑定飞书机器人：运行 omem setup → 渠道 → 飞书机器人（扫码创建或授权已有应用）");
  const client = new lark.Client({ appId, appSecret, domain: lark.Domain.Feishu, logger: sdkLogger });
  const handlers = await setupLarkBot(app, ref, client);
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.warn }).register({
    "im.chat.member.user.added_v1": (d: unknown) => handlers.memberAdded(d),
    "im.chat.updated_v1": (d: unknown) => handlers.chatEvent(d, "updated"),
    "im.chat.disbanded_v1": (d: unknown) => handlers.chatEvent(d, "disbanded"),
    "im.message.receive_v1": handlers.message,
    "card.action.trigger": handlers.cardAction,
    // Reactions on what the bots sent (lark-feedback.ts); the app must subscribe to both (lark-setup.ts does).
    "im.message.reaction.created_v1": (d: unknown) => handlers.reaction(d, "created"),
    "im.message.reaction.deleted_v1": (d: unknown) => handlers.reaction(d, "deleted"),
    // Put into a meeting from the meeting itself (lark-meetings.ts); the app must subscribe to it.
    "vc.bot.meeting_invited_v1": (d: Record<string, unknown>) =>
      void import("./lark-meetings.ts").then((m) => m.botInvitedToMeeting(app, ref, d)).catch((e) => console.warn(`[omem] 处理会议邀请失败：${(e as Error).message}`)),
    // Document changes and comments to the bot (lark-doc-events.ts): rule events, and captured documents kept current.
    ...Object.fromEntries(DOC_EVENTS.map((e) => [e, (d: unknown) => onDocEvent(app, ref, e, d)])),
    // Subscribed in many apps but read another way (the bot's meeting events by polling, members by
    // capture): taken quietly, or the SDK warns for each one (hundreds per meeting).
    ...Object.fromEntries(QUIET_EVENTS.map((e) => [e, () => {}])),
  } as never);
  // The SDK logs its reconnects at debug level only: without these lines a gap in delivery leaves no trace.
  const name = extra ? `飞书机器人 ${ref}` : "飞书机器人";
  let droppedAt = 0;
  const ws = new lark.WSClient({ appId, appSecret, domain: lark.Domain.Feishu, loggerLevel: lark.LoggerLevel.warn,
    onReconnecting: () => { recordIncident(app, { area: "channel", code: "ws-disconnected", severity: "warn", message: `${name}的长连接断开，正在重连`, fingerprint: ref }); droppedAt ||= Date.now(); console.warn(`[omem] ${name}的长连接断开，正在重连`); },
    onReconnected: () => { recordIncident(app, { area: "channel", code: "ws-reconnected", severity: "info", message: `${name}的长连接已重连`, fingerprint: ref, detail: { downtimeMs: droppedAt ? Date.now() - droppedAt : 0 } }); console.warn(`[omem] ${name}的长连接已重连${droppedAt ? `（断开 ${Math.round((Date.now() - droppedAt) / 1000)} 秒）` : ""}`); droppedAt = 0; },
    onError: (e: Error) => { recordIncident(app, { area: "channel", code: "ws-error", severity: "error", message: e.message, fingerprint: ref }); console.warn(`[omem] ${name}的长连接出错：${e.message}`); } });
  await ws.start({ eventDispatcher: dispatcher });
  console.log(extra ? `[omem] 飞书机器人 ${ref}（${larkBotInfo(ref)?.name ?? appId}）已连接，回答者：${extra.agent}` : "[omem] 飞书机器人已连接");
}

/** Everything a bot does with what it receives, given its client (tests pass a fake one). */
export async function setupLarkBot(app: App, ref: BotRef, client: any) {
  const cfg = app.config.lark;
  const extra = ref === "main" ? null : (cfg.bots.find((b) => b.id === ref) ?? null);
  // Per bot: its conversations, its kv entries, its record of Feishu's redeliveries, the owner's id in its app.
  const channel = botChannel(ref);
  const key = (k: string) => (extra ? `${k}:${ref}` : k);
  const delivered = extra ? `lark-bot:${ref}` : "lark-bot";
  const ownerOpenId = () => larkOwnerOpenId(app, ref);
  const who = (m: { senderId: string; senderUserId?: string }) => larkUser(app, { open_id: m.senderId, user_id: m.senderUserId }, ref);
  let botOpenId: string | null = kv(app, key("lark_bot_open_id")) ?? null;
  try {
    const info = (await client.request({ method: "GET", url: "/open-apis/bot/v3/info" })) as { bot?: { open_id?: string; app_name?: string } };
    if (info.bot?.open_id) botOpenId = kv(app, key("lark_bot_open_id"), info.bot.open_id) ?? null;
    if (info.bot?.app_name) kv(app, key("lark_bot_name"), info.bot.app_name);
  } catch (e) {
    console.warn(`[omem] 读取飞书机器人 ${ref} 的信息失败：`, (e as Error).message);
  }
  const botName = kv(app, key("lark_bot_name")) ?? ref;
  setLarkBotClient(ref, client, botOpenId, botName);
  // `@名字` in whatever the bots post into a chat (lark-send.ts): the chat's members.
  if (!extra)
    setMentionResolver((markdown, where) => {
      const chatId = where.chatId ?? (where.replyTo ? one<{ chat_id: string }>(app.db, "select chat_id from lark_messages where message_id = ? union all select chat_id from lark_sent where message_id = ? limit 1", where.replyTo, where.replyTo)?.chat_id : undefined);
      return realMentions(app, markdown, chatId ?? null);
    });
  // A reply whose message was recalled goes to the same chat or topic (lark-send.ts postBesideGone).
  if (!extra)
    setReplyFallback({
      locate: (replyTo, to) => goneReplyPlace(app, replyTo, to),
      moved: (to, info) => {
        const runId = to.runId ?? null;
        if (!runId) return;
        const where = info.where === "topic" ? "改为回复在话题里另一条消息下" : larkPrivateChat(app, info.chatId) ? "改为直接发在私聊里" : "改为直接发在群里";
        try {
          addRunEvent(app, runId, "status", { text: `原消息已撤回，${where}`, replyTo: to.replyTo, messageId: info.messageId });
        } catch (e) {
          console.warn(`[omem] 记录改发位置失败：${(e as Error).message}`);
        }
      },
    });
  // What every bot posts is recorded, so reactions on it find their run.
  onLarkSent((sent) => {
    recordLarkSent(app, sent);
    if (sent.topicRoot) noteTopicRoot(app, sent.topicRoot.root, sent);
    if (sent.topicRoot && sent.chatId) releaseTopicRoot(app, sent.chatId, sent.topicRoot.root, sent);
  });
  // Shared by all bots; each follows the conversation or card it belongs to.
  if (!extra) {
    registerCodeProgress(app);
    registerLarkAsks(app, () => cfg.ownerOpenId);
    watchAgentBubbles(app);
    watchWorkProgress(app);
    // Thinking bubbles the previous process left spinning (a restart mid-turn) are ended once.
    void closeStaleBubbles(app).catch((e) => console.warn(`[omem] 没能结束上次留下的思考气泡：${(e as Error).message}`));
  }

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
        const { larkCli } = await import("./lark-cli.ts");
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
    try {
      await postToThread(thread, chatId, keyTopic, raw, meta, omemId, runId);
    } catch (e) {
      // The topic or chat is gone for the bot (deleted, bot removed): the owner's private chat, saying what it follows up.
      if (meta.interim === true || !CHAT_GONE.test(larkErrorText(e)) || ownerPrivateChat(chatId)) throw e;
      const to = kv(app, "lark_owner_chat") ? { chatId: kv(app, "lark_owner_chat")! } : cfg.ownerOpenId ? { userId: cfg.ownerOpenId } : null;
      if (!to) throw e;
      const line = homeOf(app, runId);
      const lead = `（${line ? `「${truncateTitle(line.title)}」的后续` : "后续消息"}：原来的${keyTopic || thread.settings.lastTopicId ? "话题" : "群"}发不进去了，改发在这里）\n\n`;
      const markdown = await resolveCitations(app, raw, { runId, chatId: "chatId" in to ? to.chatId : undefined });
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
      const { foldIntoAsk } = await import("./lark-asks.ts");
      const folded = await foldIntoAsk(app, runId, chatId, raw).catch((e) => void console.warn(`[omem] 回答并进提问卡片失败，照常发出：${(e as Error).message}`));
      if (folded) return sent(folded);
    }
    // Internal citations and paths on this machine mean nothing in Feishu.
    const cite = { runId, chatId };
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
    const note = answerNote(app, cite.runId);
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
      const { recordInteraction } = await import("./lark-send.ts");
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
      const { buildCard } = await import("./lark-send.ts");
      const card = buildCard({ wide: true, blocks: [{ markdown }, { fold: { title: String(meta.detailsTitle ?? "完整记录"), markdown: await resolveCitations(app, details, cite) } }, ...(note ? [{ note }] : [])] });
      const to = quote ? { replyTo: quote, inThread: !!topic, chatId } : { chatId };
      await sent((await sendLark({ ...to, purpose: "answer", runId: cite.runId, conversationId: thread.id }, { card })).messageId);
      return;
    }
    await sent((await reply(chatId, markdown, quote, typeof meta.larkInThread === "boolean" ? meta.larkInThread : !!topic, note, { runId: cite.runId, conversationId: thread.id, ...(meta.recoverReply ? { uuid: `reply-${runId ?? omemId}` } : {}) })).messageId);
  }

  if (!extra) {
    const outlet = larkNotificationOutlet(app);
    addNotificationSink(n => outlet.push(n));
    setPushChannel(app, "lark", true);
    setInterval(() => void outlet.sendDeferred().catch(() => {}), 5 * 60_000).unref();
  }

  const pending = new Map<string, NodeJS.Timeout>();
  const lastCapture = new Map<string, string>();
  const groupSpace = (chatId: string) => chatSpace(app, chatId);
  const captureGroup = (m: Inbound) => {
    const spaceId = groupSpace(m.chatId);
    const uri = `lark:${m.chatId}`;
    const before = findSourceByUri(app, spaceId, uri);
    // The record reads `@名字`, not the event's `@_user_1` placeholders: who someone turned to is what
    // the next turn's context has to show (“@小李 你要的是哪种？” handed the question to 小李).
    const content = m.text.replace(/@_user_\d+/g, (key) => (m.mentionNames?.[key] ? `@${m.mentionNames[key].name}` : key));
    const message: LarkMessage = { message_id: m.messageId, chat_id: m.chatId, msg_type: m.type ?? "text",
      content, raw_content: m.raw, create_time: m.createTime, thread_id: m.topicId, parent_id: m.parentId, root_id: m.rootId,
      sender: { id: m.senderId, name: m.senderName, sender_type: m.fromApp ? "app" : "user" }, mentions: m.mentions.map(id => ({ id })) };
    const r = persistChatMessages(app, { chatId: m.chatId, spaceId, name: before?.title ?? groupName(m.chatId), messages: [message], owner: ownerOpenId() });
    if (!r.id) return;
    lastCapture.set(m.messageId, r.id);
    // Someone @-ing the owner here: triaged, maybe handled, before the owner is told (lark-mentions.ts); an @ of the bot is the bot's to answer.
    if (!m.mentions.includes(botOpenId ?? "")) queueMention(app, { id: m.chatId, name: before?.title ?? groupName(m.chatId), kind: "group" }, [message], ownerOpenId());
    if (r.status === "unchanged") return;
    // Debounce: hand a burst of messages to the ingest role once.
    const sourceId = r.id;
    const key = `${spaceId}:${sourceId}`;
    clearTimeout(pending.get(key));
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        scheduleIngest(app, spaceId, [sourceId], "飞书群新消息");
      }, 5 * 60_000),
    );
  };

  /** What was said just before an @mention, in the same topic when there is one. */
  const groupContext = async (m: Inbound) => {
    // A topic whose start nobody here saw (the bot joined later, the owner is not in the chat): the
    // bot reads the topic itself first, so the question it was asked has what it is about.
    if (m.topicId && !topicIsolated(app, m.chatId, m.topicId)) await fillTopic(m).catch(() => {});
    const sourceId = lastCapture.get(m.messageId);
    lastCapture.delete(m.messageId);
    // Captured by the main bot (or the owner's lark-cli), not by this one.
    if (!sourceId) return chatContext(app, m.chatId, m.topicId);
    const lines = sourceText(app, sourceId).split("\n").filter(Boolean).filter((l) => !l.endsWith(`(${m.messageId})`)); // not the mention itself
    return contextLines(lines, m.topicId, topicIsolated(app, m.chatId, m.topicId)).join("\n");
  };
  /** Read the topic's messages once when only the mention itself is on record. */
  const filledTopics = new Set<string>();
  const fillTopic = async (m: Inbound) => {
    if (!m.topicId || filledTopics.has(m.topicId)) return;
    const s = findSourceByUri(app, chatRecordSpace(app, m.chatId), `lark:${m.chatId}`);
    const seen = s ? sourceText(app, s.id).split("\n").filter((l) => l.includes(`话题 ${m.topicId}]`) && !l.endsWith(`(${m.messageId})`)).length : 0;
    if (seen >= 1) return;
    filledTopics.add(m.topicId);
    await readChatHistory(app, client, { chatId: m.chatId, topicId: m.topicId, limit: 20, chatName: groupName(m.chatId) });
  };

  /** Fetch the message a user quoted/reply-referenced, so the agent knows what they mean. */
  const fetchQuote = async (msg: Record<string, unknown>): Promise<Inbound["quote"]> => {
    const parentId = typeof (msg as { parent_id?: string }).parent_id === "string" ? (msg as { parent_id: string }).parent_id : "";
    const threadId = typeof (msg as { thread_id?: string }).thread_id === "string" ? (msg as { thread_id: string }).thread_id : "";
    // thread_id is the topic; parent_id points at the quoted message. Same id = plain topic reply.
    if (!parentId || parentId === threadId) return undefined;
    try {
      const r = await client.request({
        method: "GET",
        url: `/open-apis/im/v1/messages/${encodeURIComponent(parentId)}`,
        params: { user_id_type: "open_id" },
      });
      const items = (r as { data?: { items?: Record<string, unknown>[] } }).data?.items ?? [];
      // The message API says msg_type and sender.id (a string); the event says message_type and sender_id.open_id.
      const orig = items[0] as { body?: { content?: string }; msg_type?: string; message_type?: string; sender?: { id?: string | { open_id?: string } } } | undefined;
      if (!orig) return { messageId: parentId };
      const senderId = typeof orig.sender?.id === "string" ? orig.sender.id : orig.sender?.id?.open_id;
      const own = one<{ text: string }>(app.db, "select text from messages where role = 'assistant' and json_extract(meta, '$.larkMessageId') = ? order by created_at desc limit 1", parentId);
      const quoted = { messageId: parentId, type: orig.msg_type ?? orig.message_type, content: orig.body?.content };
      const text = own ? `（助手之前的回复）${own.text}` : [await describeLarkContent(app, quoted, lookups), attachmentNote(quoted)].filter(Boolean).join("\n");
      return { messageId: parentId, sender: senderId ? await nameOf(senderId) : undefined, senderId: senderId?.startsWith("ou_") ? senderId : undefined, text: text.slice(0, 2000) || undefined };
    } catch {
      return { messageId: parentId };
    }
  };

  /** Rules see the groups the bot is in as messages arrive (the capture sees them later, deduplicated). */
  const dispatchToRules = async (m: Inbound) => {
    if (m.senderId === botOpenId) return;
    // open_ids are the main bot's in lark_people; the other bots know people by user_id.
    const email = (extra
      ? m.senderUserId ? one<{ email: string | null }>(app.db, "select email from lark_people where user_id = ?", m.senderUserId) : undefined
      : one<{ email: string | null }>(app.db, "select email from lark_people where bot_open_id = ?", m.senderId))?.email ?? null;
    const owner = ownerOpenId();
    await import("../rules/engine.ts")
      .then(({ dispatchRuleEvent }) =>
        dispatchRuleEvent(app, {
          key: `lark:${m.messageId}`,
          kind: "message",
          at: new Date(Number(m.createTime) || Date.now()).toISOString(),
          chat: { id: m.chatId, name: groupName(m.chatId), kind: "group" },
          sender: { id: m.senderId, name: m.senderName, email, kind: m.fromApp ? "bot" : m.senderId === owner ? "owner" : "user" },
          message: { id: m.messageId, text: m.text, type: m.type ?? "text", mentionsOwner: !!owner && m.mentions.includes(owner), mentionsBot: m.mentionsBot, topicId: m.topicId ?? null, cardTitle: /<card title="([^"]*)"/.exec(m.text)?.[1] ?? null },
          via: "bot",
          bot: ref,
        }),
      )
      .catch(() => {});
  };

  /**
   * An answer in a group @s whoever asked (they see it among everything else); a private chat needs no
   * @, and another bot is never @-ed back (that would hand the turn back and forth).
   */
  const toAsker = async (m: Inbound, text: string) => {
    if (m.chatType !== "group") return text;
    // `@名字` the agent wrote becomes the real @: first the people this exchange is about (the asker,
    // whoever the message @-ed, whoever wrote the quoted message: bots too); anyone else in the chat
    // when it is sent. Each person once; a name written again stays a name.
    const people: Record<string, string> = { ...m.people, ...(!m.fromApp && m.senderId && m.senderName ? { [m.senderName]: m.senderId } : {}) };
    // A user's senderName is their omem name (the owner's is “本人”); the agent writes the name the
    // chat knows them by. Without it the “@小林” it wrote stayed text, one @ went in front, and
    // sendLark's pass then left the written name as a plain second “小林”.
    const user = !m.fromApp && m.senderId ? who(m) : null;
    if (user) people[nameForOthers(app, user)] = m.senderId;
    // Others in the chat: sendLark (lark-send.ts setMentionResolver).
    const out = await realMentions(app, text, null, people);
    return !m.fromApp && m.senderId && !out.includes(`<at id=${m.senderId}>`) ? `<at id=${m.senderId}></at> ${out}` : out;
  };

  /** The bot's own @ goes away; other people keep their name (「结合 @小李 在文档里…」 means something). */
  const spoken = (m: Inbound, verbatim = false) => {
    const rendered = m.text.replace(/@_user_\d+/g, (key) => {
      const who = m.mentionNames?.[key];
      if (!who && verbatim) return key;
      return who && !who.isBot ? `@${who.name}` : "";
    });
    if (verbatim) return rendered;
    const words = rendered.replace(/[ \t]{2,}/g, " ").trim();
    const note = attachmentNote({ messageId: m.messageId, type: m.type, content: m.raw });
    return words && note ? `${words}\n${note}` : words;
  };

  /**
   * Someone who is not a user (or another bot) asked the bot: the gatekeeper decides, the guest
   * role answers in restricted mode (lark-guest.ts). Another bot's message goes to the rules
   * first; only when no rule took it does the gatekeeper look at it.
   */
  /** Returns true when the assistant itself should answer (a group the owner is in, `ownerPresent` gated or free). */
  const answerGuest = async (m: Inbound, ruled: Promise<void> | null): Promise<boolean> => {
    if (m.fromApp) {
      if (m.chatType !== "group" || !app.config.lark.guests.enabled) return false;
      await ruled;
      if (claimedByRule(app, `lark:${m.messageId}`)) return false;
    } else if (!guestsAllowed(app, m.chatType)) return false;
    const text = spoken(m);
    if (!text) return false;
    const mode = app.config.lark.guests.ownerPresent;
    const withOwner = !m.fromApp && m.chatType === "group" && mode !== "guest" && (await ownerInChat(app, m.chatId));
    if (withOwner && mode === "free") return true;
    const r = askAsGuest(app, {
      chatId: m.chatId, chatType: m.chatType, chatName: m.chatType === "group" ? groupName(m.chatId) : undefined, messageId: m.messageId,
      senderId: m.senderId, senderName: m.senderName, fromApp: !!m.fromApp, text,
      context: m.chatType === "group" ? await groupContext(m) : "", groupSpace: m.chatType === "group" ? groupSpace(m.chatId) : undefined,
      gateOnly: withOwner, bot: ref,
    });
    if (!r) return false; // over the hourly limit: quietly
    const working = await reactLark(m.messageId, "OnIt").catch(() => undefined);
    const v = await waitGuest(app, r.id).catch(() => null);
    if (working) await unreactLark(m.messageId, working);
    if (withOwner && v?.verdict === "answer") return true;
    const say = v?.verdict === "refuse" ? v.reply : v?.verdict === "answer" ? v.answer : "";
    if (say) await reply(m.chatId, await toAsker(m, await resolveCitations(app, say, { runId: r.id, chatId: m.chatId })), m.messageId, !!m.topicId, answerNote(app, r.id), { runId: r.id }).catch((e) => console.warn("[omem] 飞书访客回复失败", e));
    // A person (not a bot) refused in a group: ask the owner whether to let this one through.
    if (v?.verdict === "refuse" && !m.fromApp && m.chatType === "group") await askOwnerAboutGuest(m, r.id, v.reason).catch((e) => console.warn("[omem] 访客确认卡片发送失败", e));
    return false;
  };

  /**
   * A card only the owner sees (an ephemeral card in the group when the owner is in it, otherwise in
   * the owner's private chat): let this person use the assistant for this message, or not.
   */
  const askOwnerAboutGuest = async (m: Inbound, runId: string, reason: string) => {
    const owner = ownerOpenId();
    if (!owner) return;
    const { buildCard, recordInteraction, sendEphemeral } = await import("./lark-send.ts");
    const a: GuestApproval = { bot: ref, runId, chatId: m.chatId, chatName: groupName(m.chatId), senderName: m.senderName, text: spoken(m), reason, inbound: m };
    const card = buildCard(guestApprovalCard(a));
    let messageId: string | undefined;
    if (await ownerInChat(app, m.chatId)) messageId = (await sendEphemeral(m.chatId, owner, card, extra ? ref : null).catch(() => null))?.messageId;
    if (!messageId) {
      const dm = kv(app, key("lark_owner_chat"));
      messageId = (await sendLark(dm ? { chatId: dm } : { userId: owner }, { card })).messageId;
    }
    recordInteraction(app, { messageId, chatId: m.chatId, conversationId: null, runId, purpose: "guest-approval", allowed: [owner], payload: a, ...(extra ? { bot: ref } : {}) });
  };

  // The initiator can address the supervisor in its work topic without mentioning the bot.
  const supervisorTopic = (m: Inbound) => {
    if (m.fromApp || m.type !== "text") return;
    const userId = who(m);
    if (!userId) return;
    const text = (m.mentions.length ? spoken(m, true) : m.text).trim();
    if (isFollowOptOut(text)) {
      const origin = one<{ id: string }>(app.db, `select c.id from conversations c
        where c.channel=? and c.external_id=? and c.user_id=? and c.status='active'
          and exists (select 1 from conversations child join long_tasks t on t.thread_id=child.id
            where child.parent_id=c.id and t.source_kind is not null and t.status in ('active','paused'))
        order by c.updated_at desc limit 1`, channel, m.topicId ? `${m.chatId}#${m.topicId}` : m.chatId, userId);
      if (origin) return origin.id;
    }
    if (!m.topicId) return;
    const topic = one<{ id: string; status: string }>(app.db, `select c.id, t.status from conversations c
      join long_tasks t on t.thread_id=c.id
      where c.channel=? and c.external_id=? and c.status='active' and t.user_id=?
      order by c.updated_at desc limit 1`, channel, `${m.chatId}#${m.topicId}`, userId);
    if (!topic) return;
    if (text.startsWith("/")) {
      const command = parseCommand(text);
      if (command?.name === "跟进") return topic.id;
      if ((command && commandNames.includes(command.name)) || expandShortcut(app, text)?.startsWith("/") || parseAiCommand(app, text, userId)) return;
    }
    if (topic.status !== "ended" && topic.status !== "done") return topic.id;
  };

  /** `approved`: the owner let a refused guest through (its records were kept the first time). */
  const handle = async (m: Inbound, approved?: { by: string }) => {
    let ruled: Promise<void> | null = null;
    let supervisorThreadId: string | undefined;
    // A quoted /复盘 is addressed to the bot even without an @. It must skip rule-driven answers.
    const reviewCommand = !m.fromApp && who(m) === OWNER && parseCommand(spoken(m))?.name === "复盘";
    const quotedReview = reviewCommand && m.quote?.messageId && one(app.db,
      "select 1 from lark_sent where message_id=? and chat_id=? and bot=? and purpose='answer' and run_id is not null", m.quote.messageId, m.chatId, ref);
    const asksBot = m.mentionsBot || m.followsAsk || !!quotedReview;
    // Someone the owner added by email or name, talking to the bot for the first time: the account
    // takes this open_id now (lark-identity.ts), so the answer is a user's, not a guest's.
    if (!extra && !m.fromApp && (m.mentionsBot || m.chatType === "p2p") && !who(m)) {
      const { claimLarkSender } = await import("./lark-identity.ts");
      await claimLarkSender(app, client, { openId: m.senderId, userId: m.senderUserId, name: m.senderName, message: { id: m.messageId, chatId: m.chatId } }).catch((e) => console.warn("[omem] 对应飞书身份失败", (e as Error).message));
    }
    if (m.chatType === "group" && !approved) {
      // The chat's records (capture, rules, watched chats) are kept once: by the main bot when it is
      // in the chat, otherwise by this one (lark-bots.ts).
      const keeps = await keepsRecords(ref, m.chatId);
      // Capture may wake a search-ahead mention before we finish routing the message to rules.
      const key = `lark:${m.messageId}`;
      const holdsMention = keeps && app.config.mentions.enabled && !m.fromApp && !m.mentionsBot && m.mentions.includes(ownerOpenId() ?? "");
      if (holdsMention) startJudging(key);
      try {
        if (keeps) captureGroup(m);
        // A meeting started here: its message carries the meeting number (lark-meetings.ts).
        if (keeps && m.type === "video_chat")
          void import("./lark-meetings.ts")
            .then((x) => x.groupMeetingStarted(app, ref, { chatId: m.chatId, chatName: groupName(m.chatId), raw: m.raw, senderName: m.senderName, byOwner: m.senderId === ownerOpenId(), at: Number(m.createTime) || undefined }))
            .catch((e) => console.warn(`[omem] 处理群里发起的会议失败：${(e as Error).message}`));
        // Another omem bot's post is material here; a hand-off to this bot comes through relayMentions.
        if (postedByOmem(m.messageId)) return;
        if (!m.fromApp) {
          personSpoke(m.chatId, m.topicId);
          const { endSituationSignal } = await import("../situations/instances.ts");
          await endSituationSignal(app, { key: `lark:${m.messageId}`, kind: "message", at: new Date(Number(m.createTime) || Date.now()).toISOString(), via: "bot", chat: { id: m.chatId, name: groupName(m.chatId), kind: "group" }, sender: { id: m.senderId, name: m.senderName, kind: who(m) === OWNER ? "owner" : "user" }, message: { id: m.messageId, text: m.text, type: m.type ?? "text", mentionsOwner: false, mentionsBot: !!asksBot } });
        }
        if (asksBot && !reviewCommand && !m.fromApp) {
          const { claimSituationQuestion } = await import("../situations/chat.ts");
          if (await claimSituationQuestion(app, { chatId: m.chatId, messageId: m.messageId, senderId: m.senderId, senderName: m.senderName, userId: who(m), text: spoken(m), topicId: m.topicId, bot: ref })) {
            markAddressed(app, `lark:${m.messageId}`);
            if (keeps) answeredDirectly(app, m.chatId, m.messageId);
            return;
          }
        }
        supervisorThreadId = supervisorTopic(m);
        const addressed = asksBot || !!supervisorThreadId || (reviewCommand && keeps && !m.quote?.messageId && !m.mentions.length);
        // A person @-ing the bot asks it directly, and it answers (a user, or a guest when allowed):
        // the rules (waits, silent checks) are for what nobody asked and step aside.
        // The same goes for a watch on the chat: one answer, from the conversation the question was asked in.
        if (addressed && !m.fromApp && answersHumanGroupAsk(app, who(m))) {
          markAddressed(app, `lark:${m.messageId}`);
          if (keeps) answeredDirectly(app, m.chatId, m.messageId);
        } else if (keeps) {
          ruled = dispatchToRules(m).catch(() => {});
          await routeWatchedMessages(app, m.chatId, groupName(m.chatId), [{ id: m.messageId, time: m.createTime, sender: m.senderName, senderId: m.senderId, text: m.text, topicId: m.topicId, mentions: m.mentions }], { botOpenId });
        }
        if (!addressed) return;
      } finally {
        if (holdsMention) {
          if (ruled) void ruled.then(() => endJudging(app, key));
          else endJudging(app, key);
        }
      }
    }
    if (!ownerOpenId()) {
      await reply(m.chatId, extra
        ? `这个机器人还没有确认主人：在 omem 设置 → 渠道 → 其他机器人里，把 ${ref} 的主人 open_id 填为 \`${m.senderId}\`。`
        : `这个机器人还没有绑定主人。请在 omem 配置中设置 \`lark.ownerOpenId\` 为：\`${m.senderId}\`，然后重启服务。`, m.messageId);
      return;
    }
    let userId = m.fromApp ? null : who(m);
    // Not the owner and not a registered user (omem user add … --lark <open_id>): guest mode, when on.
    // In a group the owner is in, the owner may let colleagues talk to the assistant itself.
    let asker: string | undefined;
    let askerId: string | undefined;
    if (!userId) {
      if (!approved && !(await answerGuest(m, ruled))) return;
      userId = OWNER;
      asker = m.senderName;
      // Their own grant goes through the main bot's app: its open_id for them (another bot's is another app's).
      if (ref === "main" && !m.fromApp) askerId = m.senderId;
    }
    if (m.chatType === "p2p" && userId === OWNER) kv(app, key("lark_owner_chat"), m.chatId);
    // A mention or its follow-up attachment extends the window for more attachments.
    if (m.chatType === "group" && asksBot && !asker) recentAsks.set(askKey(m), Date.now());
    const text = spoken(m, !!supervisorThreadId);
    const context = [
      approved ? `本人看过门卫拦下的这条请求，同意让 ${m.senderName} 这次使用你：照常处理，结果回在群里。` : "",
      ...(m.chatType === "group" ? [rosterNote(app, ref), watchPurpose(app, m.chatId), await groupContext(m)] : []),
    ].filter(Boolean).join("\n\n");
    if (!text.trim()) return;
    const spaceId = m.chatType === "group" ? groupSpace(m.chatId) : userId === OWNER ? cfg.defaultSpace : undefined;
    bindAnswerer(app, ref, { channel, chatId: m.chatId, topicId: m.topicId, isGroup: m.chatType === "group", spaceId, userId });
    let presentation: ReturnType<typeof startReplyProgress> | undefined;
    let runId: string | null = null;
    let answered = false;
    let delivered = false;
    let replyMessageId = m.messageId;
    let replyInThread = !!m.topicId;
    try {
      const answer = await answerFromChannel(
        app,
        {
          channel,
          conversationId: supervisorThreadId,
          chatId: m.chatId,
          topicId: m.topicId,
          isGroup: m.chatType === "group",
          text,
          asker,
          askerId,
          spaceId,
          context,
          contextLabel: m.topicId ? "话题里" : "群里",
          externalMessageId: m.messageId,
          larkSenderId: m.senderId,
          topicRootId: m.rootId,
          addressedToBot: m.mentionsBot && !m.fromApp,
          openTopic: async () => {
            const topic = await openLarkTopic(m.messageId);
            replyMessageId = topic.messageId;
            replyInThread = true;
            return topic;
          },
          quote: m.quote,
          userId,
          // Material without words: the instruction usually comes right after; the next message shortens the wait again.
          // An attachment following its request needs no wait for words: they came first.
          mergeMs: m.type && CONTENT_ONLY_TYPES.has(m.type) && !m.followsAsk ? Math.max(app.config.sessions.mergeMs, app.config.sessions.contentWaitMs) : undefined,
        },
        {
          onStart: async (id) => {
            // The turn was handed to a run on another AI: the old bubble goes away, the new run gets its own.
            if (runId && runId !== id) {
              finishCot(app, runId, true, true);
              await presentation?.close();
              // The card the old run spoke on goes with the turn: the new run's words and answer land there.
              const card = turnCard(app, runId);
              if (card) { setTurnCard(app, runId, null); setTurnCard(app, id, card); }
            }
            runId = id;
            // settings → 思考气泡: by default only the owner's own message gets one.
            presentation = startReplyProgress(app, { chatId: m.chatId, messageId: replyMessageId, inThread: replyInThread }, id, { bubble: getRun(app, id).kind !== "front" && showThinking(app, userId === OWNER && !asker && !m.fromApp) });
          },
          onMerged: async () => {
            const { reactLark } = await import("./lark-send.ts");
            await reactLark(m.messageId, "Get").catch(() => {});
          },
          onCard: async (card) => {
            const { sendLark } = await import("./lark-send.ts");
            const { resolveThread } = await import("../agents/threads.ts");
            const { newId } = await import("../core/util.ts");
            const sent = await sendLark({ chatId: m.chatId, replyTo: m.messageId, inThread: !!m.topicId }, { card }).catch(() => null);
            if (sent) {
              let conversationId: string | null = null;
              try {
                conversationId = resolveThread(app, { channel, chatId: m.chatId, topicId: m.topicId }).thread.id;
              } catch { conversationId = null; }
              run(app.db, "insert into card_interactions(id,message_id,chat_id,conversation_id,run_id,purpose,allowed,payload,created_at,bot) values(?,?,?,?,?,?,?,?,?,?)",
                newId("ci"), sent.messageId, m.chatId, conversationId, null, "model", "[]", "{}", new Date().toISOString(), ref);
            }
          },
        },
      );
      if (answer === null) {
        await presentation?.close();
        return;
      }
      answered = true;
      if (runId) finishCot(app, runId, true);
      const p = await presentation?.close();
      const shown = await toAsker(m, renderBotMentions(app, ref, answer));
      // Read the recorded AI after completion so fallbacks show the backend that answered.
      const note = answerNote(app, runId);
      // What it said on the way sits on a card: the answer replaces that card, nothing else is posted.
      // A failure or a stop is not the turn's answer: it goes out as a reply of its own.
      if (!p && runId && getRun(app, runId).status !== "done") await endTurnCard(app, runId, m.chatId);
      const spoken = !p && runId ? turnCard(app, runId) : null;
      if (spoken && runId) setTurnCard(app, runId, null);
      const sentId = p ? (await p.finish(shown, note), p.messageId)
        : spoken && runId ? await answerOnCard(spoken, { messageId: replyMessageId, inThread: replyInThread }, runId, shown, note)
        : (await reply(m.chatId, shown, replyMessageId, replyInThread, note, { runId, ...(runId ? { uuid: `reply-${runId}` } : {}) })).messageId;
      delivered = true;
      // The progress card became the answer: reactions on it are about this run.
      if (sentId) markLarkSent(app, sentId, { purpose: "answer", runId, chatId: m.chatId, bot: ref });
      // It @-ed another omem bot: that one takes it from here.
      if (m.chatType === "group" && sentId) relayMentions(app, ref, { chatId: m.chatId, topicId: m.topicId, messageId: sentId, text: answer });
      if (runId && !p) await reactLark(m.messageId, "DONE").catch(() => {});
      // A later quote of this reply reads back as an empty card; this maps it to the answer.
      if (runId && sentId) run(app.db, "update messages set meta = json_set(meta, '$.larkMessageId', ?) where run_id = ? and role = 'assistant'", sentId, runId);
      // The share its citations link to records which message it belongs to (settings → 分享链接).
      if (runId && sentId) (await import("../core/shares.ts")).attachShareMessage(app, runId, sentId);
      // Next steps the agent offered go right under its reply.
      if (runId) await showSuggestions(app, runId).catch((e) => console.warn("[omem] 下一步按钮发送失败：", (e as Error).message));
    } catch (e) {
      if (runId && !answered) finishCot(app, runId, false);
      const p = await presentation?.close();
      if (delivered) console.warn(`[omem] 飞书回复已送达，后续处理失败（${runId}）：${(e as Error).message}`);
      else if (answered && runId && retryChannelReply(app, runId, { progressMessageId: p?.messageId, replyTo: replyMessageId, inThread: replyInThread })) {
        console.warn(`[omem] 飞书回复发送失败，已排队重试（${runId}）：${(e as Error).message}`);
        if (p) await p.fail("任务已完成，但飞书结果发送失败，正在重试。结果已保存在运行记录里。", true);
      } else if (p) await p.fail((e as Error).message);
      else throw e;
    } finally {
      await presentation?.close();
    }
  };

  /** When each person last asked the bot in a chat (or topic): their attachments right after go with it. */
  const recentAsks = new Map<string, number>();
  const askKey = (m: Inbound) => `${m.chatId}|${m.topicId ?? ""}|${m.senderId}`;

  const chatNames = new Map<string, string>();
  const groupName = (chatId: string) => chatNames.get(chatId) ?? chatId;
  const learnName = async (chatId: string) => {
    if (chatNames.has(chatId)) return;
    try {
      const r = await client.im.chat.get({ path: { chat_id: chatId } });
      if (r.data?.name) chatNames.set(chatId, r.data.name);
    } catch {}
  };

  /**
   * Images and files sent to the bot (or in its groups) become sources; the ingest role reads them.
   * `inline`: an image inside a rich-text message, saved under the address `lark_message_file` gives it
   * (lark-message-files.ts), so reading it later finds this one.
   */
  const saveResource = async (msg: { message_id: string; message_type: string; content: string }, m: Inbound, inline?: string) => {
    const c = inline ? {} : (JSON.parse(msg.content || "{}") as { image_key?: string; file_key?: string; file_name?: string });
    const key = inline ?? c.file_key ?? c.image_key;
    if (!key) return;
    if (m.chatType === "group" && one(app.db, "select 1 from lark_messages m,json_each(m.resources) r where m.chat_id=? and m.message_id=? and r.key=?", m.chatId, m.messageId, key)) return;
    const dir = await mkdtemp(join(tmpdir(), "omem-lark-"));
    try {
      const type = inline ? "image" : msg.message_type;
      const name = inline ?? c.file_name ?? `${msg.message_id}.${type === "media" ? "mp4" : type === "audio" ? "ogg" : type === "image" ? "png" : "bin"}`;
      const file = join(dir, name.replace(/[\\/]/g, "_") + (inline ? ".png" : ""));
      const res = await client.im.messageResource.get({ path: { message_id: msg.message_id, file_key: key }, params: { type: type === "image" ? "image" : "file" } });
      await res.writeFile(file);
      const spaceId = m.chatType === "group" ? groupSpace(m.chatId) : cfg.defaultSpace;
      const stored = keepOriginal(app, file);
      const deferred = m.chatType === "group" && needsDocumentConversion(file);
      const r = deferred ? null : await importFile(app, spaceId, file, inline ? `lark:${m.chatId}/${msg.message_id}/${key}/${key}` : `lark:${m.chatId}/${name}`);
      if (m.chatType === "group") {
        persistChatMessages(app, { chatId: m.chatId, spaceId, name: groupName(m.chatId), messages: [{ message_id: m.messageId, chat_id: m.chatId, msg_type: m.type ?? "file", content: m.text, raw_content: m.raw, create_time: m.createTime, thread_id: m.topicId, parent_id: m.parentId, root_id: m.rootId, sender: { id: m.senderId, name: m.senderName, sender_type: m.fromApp ? "app" : "user" } }], resources: new Map([[m.messageId, { [key]: { type, sourceId: r?.id, file: stored, name, ...(deferred ? { parse: { status: "pending" as const } } : {}) } }]]) });
      }
      if (r && r.status !== "unchanged") scheduleIngest(app, spaceId, [r.id], `飞书${m.chatType === "group" ? "群" : "私聊"}附件`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  /**
   * The bot's ids for the people in a message (sender and mentions carry open_id, and user_id when the
   * app may read it), so it can @ them later; the email is looked up once per new person.
   */
  const learnPeopleFromEvent = async (data: any) => {
    const { learnBotPerson, rememberPerson } = await import("./lark-people.ts");
    const people: { id?: { open_id?: string; user_id?: string }; name?: string }[] = [
      ...(isApp({ sender: data.sender }) ? [] : [{ id: data.sender?.sender_id }]),
      ...((data.message?.mentions ?? []) as { id?: { open_id?: string; user_id?: string }; name?: string }[]),
    ];
    for (const p of people) {
      const openId = p.id?.open_id;
      if (!openId?.startsWith("ou_") || openId === botOpenId) continue;
      // lark_people keeps the main bot's open_ids; the other bots add what is the same in every app.
      if (extra) {
        if (p.id?.user_id) rememberPerson(app, { userId: p.id.user_id, name: p.name ?? "" });
        continue;
      }
      rememberPerson(app, { botOpenId: openId, userId: p.id?.user_id || null, name: p.name ?? "" });
      await learnBotPerson(app, client, openId);
    }
  };

  /** A reply a module claimed (one under a prototype version's message): its words, and its images when the module asks for them. */
  const claimedReply = async (msg: { message_id: string; message_type: string; content: string }, m: Inbound & { parentId: string }, claim: ExtensionPoints["replyClaims"]) => {
    const images = async () => {
      const keys = msg.message_type === "image" ? [String((JSON.parse(msg.content || "{}") as { image_key?: string }).image_key ?? "")] : msg.message_type === "post" ? [...resourceKeys(msg.content).required] : [];
      const out: { data: Uint8Array; name: string }[] = [];
      for (const key of keys.filter((k) => k.startsWith("img_")).slice(0, 6)) {
        const dir = await mkdtemp(join(tmpdir(), "omem-lark-"));
        try {
          const file = join(dir, `${key}.png`);
          const res = await client.im.messageResource.get({ path: { message_id: msg.message_id, file_key: key }, params: { type: "image" } });
          await res.writeFile(file);
          out.push({ data: await readFile(file), name: `${key}.png` });
        } catch (e) {
          console.warn(`[omem] 回复里的飞书图片没取到：${(e as Error).message}`);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      return out;
    };
    const kept = await claim.take(app, { messageId: m.messageId, parentId: m.parentId, rootId: m.rootId, userId: who(m), senderName: m.senderName, text: m.text, images });
    if (kept) await reactLark(m.messageId, "DONE").catch(() => {});
  };

  /** Everything after the acknowledgement: names, quotes and the turn may take seconds. */
  const processEvent = async (data: any) => {
    const msg = data.message;
    const senderId = data.sender?.sender_id?.open_id ?? "";
    const fromApp = isApp({ sender: data.sender });
    const mentions = ((msg.mentions ?? []) as { id?: { open_id?: string } }[]).map((x) => x.id?.open_id ?? "").filter(Boolean);
    if (msg.chat_type !== "p2p") await learnName(msg.chat_id);
    void learnPeopleFromEvent(data).catch(() => {});
    learnPeerIds(app, ref, msg.mentions ?? []);
    const m: Inbound = {
      chatId: msg.chat_id,
      chatType: msg.chat_type === "p2p" ? "p2p" : "group",
      messageId: msg.message_id,
      senderId,
      senderUserId: data.sender?.sender_id?.user_id || undefined,
      senderName: await nameOf(senderId, { id: msg.message_id, chatId: msg.chat_id, fromApp }),
      text: await describeLarkContent(app, { messageId: msg.message_id, type: msg.message_type, content: msg.content }, lookups),
      mentions,
      mentionsBot: !!botOpenId && mentions.includes(botOpenId),
      createTime: msg.create_time,
      topicId: msg.thread_id || undefined,
      type: msg.message_type,
      fromApp,
      raw: msg.content, parentId: msg.parent_id, rootId: msg.root_id,
      mentionNames: Object.fromEntries(
        ((msg.mentions ?? []) as { key?: string; name?: string; id?: { open_id?: string } }[])
          .filter((x) => x.key)
          .map((x) => [x.key!, { name: x.name ?? "", isBot: !!botOpenId && x.id?.open_id === botOpenId }]),
      ),
    };
    const keeps = m.chatType === "p2p" || (await keepsRecords(ref, m.chatId));
    if ((["image", "file"].includes(msg.message_type) || (m.chatType === "group" && ["media", "audio"].includes(msg.message_type))) && (m.chatType === "group" ? keeps : who(m)))
      saveResource(msg, m).catch((e) => console.warn("[omem] 飞书附件保存失败", e));
    // Images pasted into a rich-text message (often the same message that asks): kept like a group's own images.
    if (msg.message_type === "post" && m.chatType === "group" && keeps)
      for (const key of resourceKeys(msg.content).required) if (key.startsWith("img_")) saveResource(msg, m, key).catch((e) => console.warn("[omem] 飞书附件保存失败", e));
    // A reply a module claims (one under a prototype version's message is a comment on that version) is
    // not a question for the assistant; one that @s the bot still asks it.
    if (m.parentId && !fromApp && !m.mentionsBot && (m.chatType === "p2p" || keeps)) {
      for (const claim of extensions("replyClaims")) {
        if (!(await claim.owns(app, { parentId: m.parentId, rootId: m.rootId }))) continue;
        await claimedReply(msg, { ...m, parentId: m.parentId }, claim).catch((e) => console.warn(`[omem] 回复没记下：${(e as Error).message}`));
        if (m.chatType === "group") captureGroup(m);
        return;
      }
    }
    // Feishu sends an image or file as a message of its own (it cannot carry an @): in a private chat it
    // is part of the conversation; in a group, when its sender asked the bot here moments ago, of that request.
    const attachment = msg.message_type === "image" || msg.message_type === "file";
    if (attachment && m.chatType === "group" && who(m) && (recentAsks.get(askKey(m)) ?? 0) > Date.now() - FOLLOW_ASK_MS) m.followsAsk = true;
    if (!attachment || (m.chatType === "p2p" ? !!who(m) : m.followsAsk)) {
      // What a reply points at ("看下这个问题" under someone's report): the owner's replies as before, and
      // anyone's that ask the bot (a member or a colleague @-ing it). It is a message of this same chat.
      if (who(m) === OWNER || m.mentionsBot || (m.chatType === "p2p" && who(m))) m.quote = await fetchQuote(msg);
      if (m.chatType === "group") {
        m.people = Object.fromEntries(
          ((msg.mentions ?? []) as { name?: string; id?: { open_id?: string } }[])
            .filter((x) => x.name && x.id?.open_id?.startsWith("ou_") && x.id.open_id !== botOpenId)
            .map((x) => [x.name!, x.id!.open_id!]),
        );
        if (m.quote?.sender && m.quote.senderId && m.quote.senderId !== botOpenId) m.people[m.quote.sender] = m.quote.senderId;
      }
      await handle(m);
    } else if (m.chatType === "group" && keeps) captureGroup(m);
  };

  // Another omem bot @-ed this one (lark-bots.ts): it answers in its own conversation there.
  registerRelay(ref, (t) => withBot(ref, async () => {
    const from = botRoster(app).find((r) => r.ref === t.from)?.name ?? t.from;
    const spaceId = groupSpace(t.chatId);
    bindAnswerer(app, ref, { channel, chatId: t.chatId, topicId: t.topicId, isGroup: true, spaceId, userId: OWNER });
    const working = await reactLark(t.replyTo, "OnIt").catch(() => undefined);
    try {
      const answer = await answerFromChannel(app, {
        channel, chatId: t.chatId, topicId: t.topicId, isGroup: true, text: t.text, asker: `机器人「${from}」`, spaceId,
        context: [rosterNote(app, ref), chatContext(app, t.chatId, t.topicId)].filter(Boolean).join("\n\n"), contextLabel: t.topicId ? "话题里" : "群里", externalMessageId: t.replyTo, userId: OWNER,
      });
      if (answer === null) return;
      const sent = await reply(t.chatId, renderBotMentions(app, ref, answer), t.replyTo, !!t.topicId);
      if (sent.messageId) relayMentions(app, ref, { chatId: t.chatId, topicId: t.topicId, messageId: sent.messageId, text: answer });
    } finally {
      if (working) await unreactLark(t.replyTo, working);
    }
  }));
  // Everything this bot receives is handled as this bot.
  let processing: Promise<void> = Promise.resolve();
  // The owner let a refused guest through: answered like any message to this bot, in the background
  // (the card callback has to answer within seconds).
  onGuestApproved(ref, async (inbound, by) => {
    processing = withBot(ref, () => handle(inbound as Inbound, { by })).catch((e) => console.warn(`[omem] 飞书机器人 ${ref} 处理同意的访客请求失败`, e));
  });
  return {
    // Acknowledge at once: Feishu redelivers an event it has not heard back about within a few
    // seconds, and a slow handler also holds back the messages sent right after it.
    message: async (data: any) => {
      if (!data?.message?.message_id || !firstDelivery(app, data.message.message_id, delivered)) return {};
      // Feishu delivering late (a dropped connection, a backlog on its side) shows up only here.
      const lateMs = Date.now() - Number(data.message.create_time);
      if (lateMs > LATE_DELIVERY_MS) console.warn(`[omem] 飞书机器人 ${ref} 收到的消息晚了 ${Math.round(lateMs / 1000)} 秒（${data.message.message_id}）`);
      processing = withBot(ref, () => processEvent(data)).catch((e) => console.warn(`[omem] 飞书机器人 ${ref} 处理消息失败`, e));
      return {};
    },
    cardAction: async (data: any) => {
      try {
        return await withBot(ref, () => handleCardAction(app, data, nameOf));
      } catch (e) {
        console.warn("[omem] 卡片操作处理失败", e);
        return { toast: { type: "error", content: "处理失败，请稍后再试" } };
      }
    },
    /** Someone added or removed an emoji on a message: feedback on what the bot sent (lark-feedback.ts). */
    reaction: async (data: any, kind: "created" | "deleted") => {
      try {
        const actorOf = (ids: { open_id?: string; user_id?: string }) => {
          const owner = ownerOpenId();
          if (owner && ids.open_id === owner) return "owner" as const;
          const user = larkUser(app, ids, ref);
          return user === OWNER ? ("owner" as const) : user ? ("member" as const) : ("guest" as const);
        };
        onLarkReaction(app, ref, data ?? {}, kind, actorOf, postedByOmem);
      } catch (e) {
        console.warn(`[omem] 飞书机器人 ${ref} 记录表情失败：${(e as Error).message}`);
      }
      return {};
    },
    memberAdded: async (data: any) => {
      if (!data.chat_id) return {};
      const people = (data.users ?? []).map((p: any) => ({ id: p.user_id?.open_id ?? p.open_id ?? p.user_id?.user_id ?? "", name: p.name ?? "" })).filter((p: { id: string }) => p.id);
      (await import("../situations/escalations.ts")).noteEscalationPresence(app, data.chat_id, people, Date.now(), true);
      // Who may read the group's captured talk changed (auth/chat-readers.ts): list it again at the next batch.
      (await import("../auth/lark-readers-sync.ts")).chatMembersChanged(app, data.chat_id);
      return {};
    },
    chatEvent: async (data: any, event: "updated" | "disbanded") => {
      const { dispatchRuleEvent } = await import("../rules/engine.ts");
      if (!data.chat_id) return {};
      await dispatchRuleEvent(app, { kind: "chat-new", key: `chat:${data.chat_id}:${event}:${data.event_id ?? data.update_time ?? data.name ?? ""}`, at: new Date().toISOString(), via: "bot", bot: ref,
        chat: { id: data.chat_id, name: data.after_change?.name ?? data.name ?? groupName(data.chat_id), kind: "group", event } });
      return {};
    },
    /** The handling of the last message (tests wait for it). */
    settled: () => processing,
  };
}

/**
 * A message in a chat's main stream became the root of a topic (/topic, a work topic, a rule's agent
 * answering under it). A conversation of that main stream still pointing at it would reply to it later,
 * and in Feishu a reply to a topic's root lands in that topic: a wake-up, a delegation's result or a
 * meeting's conclusion went into a topic meant for something else. Those conversations stop pointing at
 * it, so their next post goes to the chat itself. The conversation (or run) that opened the topic keeps
 * it: its answer belongs there (a coding progress card opens a topic under the request).
 */
export function releaseTopicRoot(app: App, chatId: string, root: string, by: { conversationId: string | null; runId: string | null }) {
  const opener = by.conversationId ?? (by.runId ? (one<{ c: string | null }>(app.db, "select json_extract(input, '$.conversationId') c from runs where id = ?", by.runId)?.c ?? null) : null);
  run(
    app.db,
    "update conversations set settings = json_remove(settings, '$.lastMessageId') where external_id = ? and status = 'active' and json_extract(settings, '$.lastMessageId') = ? and (? is null or id != ?)",
    chatId,
    root,
    opener,
    opener,
  );
}
