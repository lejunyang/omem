import { larkTriggerRecall } from "./trigger-recall.ts";
import { bindLarkOutputRecall, recallSentOutput } from "../cards/recall-outputs.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { larkConfig } from "../module/config.ts";
import { recordIncident } from "../../../../kernel/base/diagnostics/incidents.ts";
import { parseAiCommand } from "../../../../kernel/agent/backends/ai-command.ts";
import { commandNames, expandShortcut, parseCommand, runCommand } from "../../../../loops/chat/commands.ts";
import { requireGuestSpec } from "../../../../kernel/agent/prompt/specs.ts";
import { noteTopicRoot } from "../../../../kernel/agent/host/home.ts";
import { groupForm, isApp, persistChatMessages, type LarkMessage } from "../messages/lark-messages.ts";
import { resourceKeys } from "../docs/lark-resource-keys.ts";
import { queueMention, queueMentionedMembers } from "../messages/lark-mentions.ts";
import { chatSpace } from "../lark-personal.ts";
import * as lark from "@larksuiteoapi/node-sdk";
import { scheduleIngest } from "../../../../kernel/agent/jobs.ts";
import { isFollowOptOut, retryChannelReply } from "../../../../kernel/agent/session/inbox.ts";
import { chatSettings, findThread } from "../../../../kernel/agent/session/threads.ts";
import { addRunEvent, getRun } from "../../../../kernel/agent/run/runs.ts";
import type { App } from "../../../../core/app.ts";
import { one, run, dbBegun, dbTurn, dbLater, dbAfter } from "../../../../core/db.ts";
import { setPushChannel } from "../../../../kernel/asks/notify.ts";
import { registerChannel } from "../../../../kernel/channels/registry.ts";
import { larkChannelInstance } from "../channel/instance.ts";
import { nameForOthers, OWNER } from "../../../../core/users.ts";
import { withBot } from "../bot-context.ts";
import { findSourceByUri, sourceText } from "../../../../context/sources/store.ts";
import { answerFromChannel, resolveCitations } from "../../../../kernel/channels/common.ts";
import { registerCodeProgress } from "../cards/lark-code-progress.ts";
import { larkAskParts } from "../cards/lark-asks.ts";
import { showSuggestions } from "../../../../kernel/asks/asks.ts";
import { startReplyProgress, turnCard } from "../cards/lark-progress.ts";
import { closeStaleBubbles, finishCot } from "../cards/lark-cot.ts";
import { showThinking, watchAgentBubbles } from "../cards/lark-agent-cot.ts";
import { watchWorkProgress } from "../cards/lark-work-progress.ts";
import { handleCardAction } from "./lark-actions.ts";
import { buildCard, larkBotInfo, larkOwnerOpenId, larkPrivateChat, onLarkSent, openLarkTopic, postedByOmem, reactLark, sendLark, setLarkBotClient, setMentionResolver, setReplyFallback, unreactLark, updateLarkCard } from "../messages/lark-send.ts";
import {
  bindAnswerer, botChannel, botRoster, chatContext, contextLines, keepsRecords, larkUser, learnPeerIds, personSpoke, registerRelay, relayMentions, renderBotMentions,
  answerTopic, bindTopicRoot, rosterNote, topicIsolated, topicKeepsToItself, type BotRef,
} from "./lark-bots.ts";
import { chatRecordSpace, readChatHistory } from "./lark-bot-history.ts";
import { larkAppSecret } from "../lark-setup.ts";
import { watchPurpose } from "../messages/lark-watch.ts";
import { dispatchLarkMessages, type GroupDispatch } from "../messages/dispatch.ts";
import { answersHumanGroupAsk, askAsGuest, guestApprovalCard, guestContext, guestsAllowed, onGuestApproved, ownerInChat, waitGuest, type GuestApproval } from "./lark-guest.ts";
import { endJudging, markAddressed, startJudging } from "../../../../loops/rules/store.ts";
import { claimMessage, messageClaims, singleReply } from "../../../../kernel/runs/handling.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { onLarkReaction, recordLarkSent } from "../cards/lark-feedback.ts";
import { DOC_EVENTS, onDocEvent } from "../docs/lark-doc-events.ts";
import { realMentions } from "../identity/lark-people.ts";
import { heardInReception } from "./reception-name.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import {
  QUIET_EVENTS, sdkLogger, postBotAnswer, transferTurnCard, answerNote, type Inbound, CONTENT_ONLY_TYPES, describeLarkContent, attachmentNote, attachmentRequests, type AttachmentRequest, rememberBotAnswer, noteLateDelivery,
  firstDelivery, goneReplyPlace, kv, releaseTopicRoot,
} from "./messages.ts";
import { larkNotificationOutlet } from "./notifications.ts";
import { registerBotReplies } from "./replies.ts";
import { botResources } from "./resources.ts";
import { nothingOn } from "../../../../kernel/identity/capture/filters.ts";
import { hasSentences } from "../../../../kernel/identity/capture/rules.ts";
import { heardIn, heardMessage, keptOf } from "./group-capture.ts";
import { ownBotMoved } from "./own-bot-moved.ts";
import { botRuleMessage, emitMemberAdded } from "./rule-events.ts";
import { groupUserCount } from "../../../../kernel/channels/events.ts";

export { answerNote, messageText, CONTENT_ONLY_TYPES, describeLarkContent, attachmentNote, firstDelivery, goneReplyPlace, releaseTopicRoot } from "./messages.ts";
export { larkNotificationOutlet } from "./notifications.ts";

/**
 * Connect one bot: the main one (lark.appId) or one of lark.bots (lark-bots.ts). Every bot runs
 * this same code; its event handling runs as that bot (core/bot-context.ts), so replies, cards,
 * reactions and lookups go through its own app.
 */
export async function startLarkBot(app: App, ref: BotRef = "main") {
  const cfg = larkConfig(app);
  const extra = ref === "main" ? null : (cfg.bots.find((b) => b.id === ref && b.enabled) ?? null);
  if (ref !== "main" && !extra) throw new Error(`没有启用的飞书机器人 ${ref}`);
  const appId = extra ? extra.appId : cfg.appId;
  const appSecret = larkAppSecret(app.home, appId, extra ? `OMEM_LARK_APP_SECRET_${ref.toUpperCase().replace(/-/g, "_")}` : cfg.appSecretEnv);
  if (!appId || !appSecret)
    throw new Error(extra ? `没有 ${appId} 的 App Secret：运行 omem setup → 渠道 → 飞书 → 添加机器人` : "还没有绑定飞书机器人：运行 omem setup → 渠道 → 飞书机器人（扫码创建或授权已有应用）");
  const client = new lark.Client({ appId, appSecret, domain: lark.Domain.Feishu, logger: sdkLogger });
  // Before setupLarkBot: registering an instance also registers the registry's generic thread sender for this
  // channel, and the bot's own (bot/replies.ts: citations, ask cards, the Feishu message id, the fallback to the
  // private chat) must be the one left standing. Until the instance takes that over, the order keeps it.
  const parts = ref === "main" ? { ...larkAskParts(app, () => cfg.ownerOpenId), notice: larkNotificationOutlet(app).push } : undefined;
  const unregisterChannel = registerChannel(app, larkChannelInstance(app, ref, parts));
  const unregister = () => { unregisterChannel(); parts?.unregister(); };
  let handlers: Awaited<ReturnType<typeof setupLarkBot>>;
  try { handlers = await setupLarkBot(app, ref, client); }
  catch (e) { unregister(); throw e; }
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.warn }).register({
    "im.chat.member.user.added_v1": (d: unknown) => handlers.memberAdded(d),
    "im.chat.member.bot.added_v1": (d: unknown) => dbLater(() => handlers.botMoved(d, true)),
    "im.chat.member.bot.deleted_v1": (d: unknown) => dbLater(() => handlers.botMoved(d, false)),
    "im.chat.updated_v1": (d: unknown) => handlers.chatEvent(d, "updated"),
    "im.chat.disbanded_v1": (d: unknown) => handlers.chatEvent(d, "disbanded"),
    "im.message.receive_v1": handlers.message,
    "im.message.recalled_v1": handlers.recalled,
    "card.action.trigger": handlers.cardAction,
    "url.preview.get": async (d: Record<string, unknown>) => (await import("../http/reception.ts")).receptionPreview(app, d),
    // Reactions on what the bots sent (lark-feedback.ts); the app must subscribe to both (lark-setup.ts does).
    "im.message.reaction.created_v1": (d: unknown) => handlers.reaction(d, "created"),
    "im.message.reaction.deleted_v1": (d: unknown) => handlers.reaction(d, "deleted"),
    // Put into a meeting from the meeting itself (lark-meetings.ts); the app must subscribe to it.
    "vc.bot.meeting_invited_v1": (d: Record<string, unknown>) =>
      void import("../lark-meetings.ts").then((m) => dbAfter(() => m.botInvitedToMeeting(app, ref, d))).catch((e) => console.warn(`[omem] 处理会议邀请失败：${(e as Error).message}`)),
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
    onReconnecting: () => dbLater(async () => { await recordIncident(app, { area: "channel", code: "ws-disconnected", severity: "warn", message: `${name}的长连接断开，正在重连`, fingerprint: ref }); droppedAt ||= Date.now(); console.warn(`[omem] ${name}的长连接断开，正在重连`); }),
    onReconnected: () => dbLater(async () => { await recordIncident(app, { area: "channel", code: "ws-reconnected", severity: "info", message: `${name}的长连接已重连`, fingerprint: ref, detail: { downtimeMs: droppedAt ? Date.now() - droppedAt : 0 } }); console.warn(`[omem] ${name}的长连接已重连${droppedAt ? `（断开 ${Math.round((Date.now() - droppedAt) / 1000)} 秒）` : ""}`); droppedAt = 0; }),
    onError: (e: Error) => dbLater(async () => { await recordIncident(app, { area: "channel", code: "ws-error", severity: "error", message: e.message, fingerprint: ref }); console.warn(`[omem] ${name}的长连接出错：${e.message}`); }) });
  try { await ws.start({ eventDispatcher: dispatcher }); }
  catch (e) { unregister(); handlers.stop(); throw e; }
  console.log(extra ? `[omem] 飞书机器人 ${ref}（${larkBotInfo(ref)?.name ?? appId}）已连接，回答者：${extra.agent}` : "[omem] 飞书机器人已连接");
  return { stop: () => { ws.close({ force: true }); unregister(); handlers.stop(); } };
}

/** Everything a bot does with what it receives, given its client (tests pass a fake one). */
export async function setupLarkBot(app: App, ref: BotRef, client: any) {
  const cfg = larkConfig(app);
  const extra = ref === "main" ? null : (cfg.bots.find((b) => b.id === ref) ?? null);
  // Per bot: its conversations, its kv entries, its record of Feishu's redeliveries, the owner's id in its app.
  const channel = botChannel(ref);
  const recall = larkTriggerRecall(app, ref, extra?.appId ?? cfg.appId ?? "");
  bindLarkOutputRecall(app);
  const key = (k: string) => (extra ? `${k}:${ref}` : k);
  const delivered = extra ? `lark-bot:${ref}` : "lark-bot";
  const ownerOpenId = () => larkOwnerOpenId(app, ref);
  const who = (m: { senderId: string; senderUserId?: string }) => larkUser(app, { open_id: m.senderId, user_id: m.senderUserId }, ref);
  let botOpenId: string | null = await kv(app, key("lark_bot_open_id")) ?? null;
  try {
    const info = (await client.request({ method: "GET", url: "/open-apis/bot/v3/info" })) as { bot?: { open_id?: string; app_name?: string } };
    if (info.bot?.open_id) botOpenId = await kv(app, key("lark_bot_open_id"), info.bot.open_id) ?? null;
    if (info.bot?.app_name) await kv(app, key("lark_bot_name"), info.bot.app_name);
  } catch (e) {
    console.warn(`[omem] 读取飞书机器人 ${ref} 的信息失败：`, (e as Error).message);
  }
  const botName = await kv(app, key("lark_bot_name")) ?? ref;
  setLarkBotClient(ref, client, botOpenId, botName);
  // `@名字` in whatever the bots post into a chat (lark-send.ts): the chat's members.
  if (!extra)
    setMentionResolver(async (markdown, where) => {
      const chatId = where.chatId ?? (where.replyTo ? (await one<{ chat_id: string }>(app.db, "select chat_id from lark_messages where message_id = ? union all select chat_id from lark_sent where message_id = ? limit 1", where.replyTo, where.replyTo))?.chat_id : undefined);
      return realMentions(app, markdown, chatId ?? null);
    });
  // A reply whose message was recalled goes to the same chat or topic (lark-send.ts postBesideGone).
  if (!extra)
    setReplyFallback({
      locate: (replyTo, to) => goneReplyPlace(app, replyTo, to),
      moved: async (to, info) => {
        const runId = to.runId ?? null;
        if (!runId) return;
        const where = info.where === "topic" ? "改为回复在话题里另一条消息下" : await larkPrivateChat(app, info.chatId) ? "改为直接发在私聊里" : "改为直接发在群里";
        try {
          await addRunEvent(app, runId, "status", { text: `原消息已撤回，${where}`, replyTo: to.replyTo, messageId: info.messageId });
        } catch (e) {
          console.warn(`[omem] 记录改发位置失败：${(e as Error).message}`);
        }
      },
    });
  // What every bot posts is recorded, so reactions on it find their run.
  onLarkSent(async (sent) => {
    if (await recallSentOutput(app, sent)) return;
    await recordLarkSent(app, sent);
    if (sent.topicRoot) await noteTopicRoot(app, sent.topicRoot.root, sent);
    if (sent.topicRoot && sent.chatId) {
      await bindTopicRoot(app, botChannel(sent.bot), sent.chatId, sent.topicRoot.root, sent.topicRoot.topicId);
      await releaseTopicRoot(app, sent.chatId, sent.topicRoot.root, sent);
    }
  });
  // Shared by all bots; each follows the conversation or card it belongs to.
  if (!extra) {
    await registerCodeProgress(app);
    watchAgentBubbles(app);
    watchWorkProgress(app);
    // Thinking bubbles the previous process left spinning (a restart mid-turn) are ended once.
    void dbTurn(() => closeStaleBubbles(app)).catch((e) => console.warn(`[omem] 没能结束上次留下的思考气泡：${(e as Error).message}`)); await dbBegun();
  }

  const { nameOf, reply, lookups, groupAnswer } = registerBotReplies(app, ref, client, channel, cfg);

  if (!extra) {
    const outlet = larkNotificationOutlet(app);
    setPushChannel(app, "lark", true);
    setInterval(() => void dbAfter(() => outlet.sendDeferred()).catch(() => {}), 5 * 60_000).unref();
  }

  const lastCapture = new Map<string, string>();
  const groupSpace = (chatId: string) => chatSpace(app, "lark", chatId);
  const captureGroup = async (m: Inbound) => {
    const kept = await keptOf(app, m, ownerOpenId(), groupName(m.chatId));
    const place = await kept.capture?.place() ?? { spaceId: await groupSpace(m.chatId) }, { spaceId } = place;
    const uri = `lark:${m.chatId}`;
    const before = await findSourceByUri(app, spaceId, uri);
    const message = heardMessage(m);
    const r = kept.store ? await persistChatMessages(app, { chatId: m.chatId, ...place, name: before?.title ?? groupName(m.chatId), chat: await groupForm(app, m.chatId), messages: [message], owner: ownerOpenId(), ...kept.storing }) : null;
    void kept.capture?.stored(r?.id);
    if (r) {
      if (!r.id) return;
      lastCapture.set(m.messageId, r.id);
    }
    // Someone @-ing the owner here: triaged, maybe handled, before the owner is told (lark-mentions.ts); an @ of the bot is the bot's to answer.
    // It cites the stored line, so a message not kept is not one it takes; the owner's own words still settle the drafts waiting there.
    if ((r || m.senderId === ownerOpenId()) && !m.mentions.includes(botOpenId ?? "")) await queueMention(app, { id: m.chatId, name: before?.title ?? groupName(m.chatId), kind: "group" }, [message], ownerOpenId());
    // The same for each member it @s who has this on for themselves.
    if (r && !m.mentions.includes(botOpenId ?? "")) { void dbTurn(() => queueMentionedMembers(app, { id: m.chatId, name: before?.title ?? groupName(m.chatId), kind: "group" }, message)).catch((e) => console.warn(`[omem] 群里找成员的消息没能排上：${(e as Error).message}`)); await dbBegun(); }
    if (!r?.id || r.status === "unchanged" || !kept.ingest) return;
    await scheduleIngest(app, spaceId, [r.id], "", { origin: "飞书群新消息" });
  };

  /** What was said just before an @mention, in the same topic when there is one. */
  const groupContext = async (m: Inbound, topic = m.topicId) => {
    // A topic whose start nobody here saw (the bot joined later, the owner is not in the chat): the
    // bot reads the topic itself first, so the question it was asked has what it is about.
    if (m.topicId && !await topicIsolated(app, m.chatId, m.topicId)) await fillTopic(m).catch(() => {});
    const sourceId = lastCapture.get(m.messageId);
    lastCapture.delete(m.messageId);
    // Captured by the main bot (or the owner's lark-cli), not by this one.
    if (!sourceId) return chatContext(app, m.chatId, topic, channel);
    const lines = (await sourceText(app, sourceId)).split("\n").filter(Boolean).filter((l) => !l.endsWith(`(${m.messageId})`)); // not the mention itself
    return contextLines(lines, topic, await topicKeepsToItself(app, m.chatId, topic, channel)).join("\n");
  };
  /** Read the topic's messages once when only the mention itself is on record. */
  const filledTopics = new Set<string>();
  const fillTopic = async (m: Inbound) => {
    if (!m.topicId || filledTopics.has(m.topicId)) return;
    const s = await findSourceByUri(app, await chatRecordSpace(app, m.chatId), `lark:${m.chatId}`);
    const seen = s ? (await sourceText(app, s.id)).split("\n").filter((l) => l.includes(`话题 ${m.topicId}]`) && !l.endsWith(`(${m.messageId})`)).length : 0;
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
      const own = await one<{ text: string }>(app.db, "select text from messages where role = 'assistant' and json_extract(meta, '$.larkMessageId') = ? order by created_at desc limit 1", parentId);
      const quoted = { messageId: parentId, type: orig.msg_type ?? orig.message_type, content: orig.body?.content };
      const text = own ? `（助手之前的回复）${own.text}` : [await describeLarkContent(app, quoted, lookups), attachmentNote(quoted)].filter(Boolean).join("\n");
      return { messageId: parentId, sender: senderId ? await nameOf(senderId) : undefined, senderId: senderId?.startsWith("ou_") ? senderId : undefined, text: text.slice(0, 2000) || undefined };
    } catch {
      return { messageId: parentId };
    }
  };

  /** Rules see the groups the bot is in as messages arrive (the capture sees them later, deduplicated). */
  const ruleMessage = (m: Inbound) => botRuleMessage(app, ref, m, m.chatType === "group" ? groupName(m.chatId) : m.senderName, ownerOpenId());
  const dispatchToRules = async (m: Inbound, event?: Awaited<ReturnType<typeof ruleMessage>>) => {
    if (m.senderId === botOpenId) return;
    const { dispatchRuleEvent } = await import("../../../../loops/rules/engine.ts");
    // A rule that fails must not stop the bot from handling the message.
    await dispatchRuleEvent(app, event ?? await ruleMessage(m)).catch(() => {});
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
    const user = !m.fromApp && m.senderId ? await who(m) : null;
    if (user) people[await nameForOthers(app, user)] = m.senderId;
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
   * The gatekeeper decides, then the guest role answers in restricted mode (lark-guest.ts).
   * 只有其他机器人来问才等规则，只看原消息的普通规则认领。现状如此，统一见后续切片。
   * A truthy result passes the question to the assistant. Keep a matched rule for its run log.
   */
  const answerGuest = async (m: Inbound, ruled: Promise<void> | null) => {
    if (m.fromApp) {
      if (m.chatType !== "group" || !larkConfig(app).guests.enabled) return false;
      await ruled;
      if (await messageClaims(app, { channel: "lark", messageId: m.messageId, entry: "direct", userId: null }).claimedByRule()) return false;
    } else if (!guestsAllowed(app, m.chatType)) return false;
    const text = spoken(m);
    if (!text || (!m.fromApp && m.chatType === "group" && await extensions("guestRoundAnswers")[0]?.(app, m.chatId, ruled))) return false;
    const bound = m.chatType === "group" ? (await chatSettings(app, channel, m.chatId)).guestSpec : undefined;
    const event = bound ? undefined : await ruleMessage(m);
    const match = event && await (await import("../../../../loops/rules/engine.ts")).selectGuestRule(app, event);
    const guestSpec = bound ?? match?.spec;
    const spec = guestSpec ? requireGuestSpec(app, guestSpec) : undefined;
    if (spec && text.startsWith("/")) {
      lastCapture.delete(m.messageId);
      const { thread, userId } = await guestContext(app, { ...m, bot: ref, groupSpace: m.chatType === "group" ? await groupSpace(m.chatId) : undefined }, spec);
      const result = await runCommand(app, thread!, text, {
        channel, chatId: m.chatId, topicId: m.topicId, isGroup: m.chatType === "group", userId, text,
        asker: m.senderName || m.senderId, larkSenderId: m.senderId, guestCommands: spec.guest.commands,
      });
      if (typeof result === "string") await reply(m.chatId, await toAsker(m, result), m.messageId, !!m.topicId);
      return false;
    }
    if (!m.fromApp && m.chatType === "group" && spec?.guest.whenMemberPresent === "open"
      && ((event ? event.chat?.users : await groupUserCount(app, m.chatId)) ?? 0) > 0) return match ?? true;
    const mode = guestSpec ? "guest" : larkConfig(app).guests.ownerPresent;
    const withOwner = !m.fromApp && m.chatType === "group" && mode !== "guest" && (await ownerInChat(app, m.chatId));
    if (withOwner && mode === "free") return true;
    const r = await askAsGuest(app, {
      chatId: m.chatId, chatType: m.chatType, chatName: m.chatType === "group" ? groupName(m.chatId) : undefined, messageId: m.messageId,
      senderId: m.senderId, senderName: m.senderName, fromApp: !!m.fromApp, text,
      context: m.chatType === "group" ? await groupContext(m) : "", groupSpace: m.chatType === "group" ? await groupSpace(m.chatId) : undefined,
      gateOnly: withOwner, bot: ref, ...(guestSpec && { guestSpec, topicId: m.topicId }),
      ...(match && { guestRuleId: match.ruleId }),
    }, spec);
    if (!r) {
      if (guestSpec) await reply(m.chatId, await toAsker(m, "访客提问次数已达上限，请稍后再试。"), m.messageId, !!m.topicId);
      return false;
    }
    if (await recall.bind(m, r.id)) return false;
    const working = await reactLark(m.messageId, "OnIt").catch(() => undefined);
    const v = await waitGuest(app, r.id, async (text) => reply(m.chatId, await toAsker(m, await resolveCitations(app, text, { runId: r.id, chatId: m.chatId })), m.messageId, !!m.topicId)).catch(() => null);
    if (working) await unreactLark(m.messageId, working);
    if ((await getRun(app, r.id)).output.larkRecall) return false;
    if (withOwner && v?.verdict === "answer") return true;
    const say = v?.verdict === "refuse" ? v.reply : v?.verdict === "answer" ? v.answer : "";
    if (say) await reply(m.chatId, await toAsker(m, await resolveCitations(app, say, { runId: r.id, chatId: m.chatId })), m.messageId, !!m.topicId, await answerNote(app, r.id), { runId: r.id }).catch((e) => console.warn("[omem] 飞书访客回复失败", e));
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
    const { buildCard, recordInteraction, sendEphemeral } = await import("../messages/lark-send.ts");
    const a: GuestApproval = { bot: ref, runId, chatId: m.chatId, chatName: groupName(m.chatId), senderName: m.senderName, text: spoken(m), reason, inbound: m };
    const card = buildCard(guestApprovalCard(a));
    let messageId: string | undefined;
    if (await ownerInChat(app, m.chatId)) messageId = (await sendEphemeral(m.chatId, owner, card, extra ? ref : null).catch(() => null))?.messageId;
    if (!messageId) {
      const dm = await kv(app, key("lark_owner_chat"));
      messageId = (await sendLark(dm ? { chatId: dm } : { userId: owner }, { card })).messageId;
    }
    await recordInteraction(app, { messageId, chatId: m.chatId, conversationId: null, runId, purpose: "guest-approval", allowed: [owner], payload: a, ...(extra ? { bot: ref } : {}) });
  };

  // The initiator can address the supervisor in its work topic without mentioning the bot.
  const supervisorTopic = async (m: Inbound) => {
    if (m.fromApp || m.type !== "text") return;
    const userId = await who(m);
    if (!userId) return;
    const text = (m.mentions.length ? spoken(m, true) : m.text).trim();
    if (isFollowOptOut(text)) {
      const origin = await one<{ id: string }>(app.db, `select c.id from conversations c
        where c.channel=? and c.external_id=? and c.user_id=? and c.status='active'
          and exists (select 1 from conversations child join long_tasks t on t.thread_id=child.id
            where child.parent_id=c.id and t.source_kind is not null and t.status in ('active','paused'))
        order by c.updated_at desc limit 1`, channel, m.topicId ? `${m.chatId}#${m.topicId}` : m.chatId, userId);
      if (origin) return origin.id;
    }
    if (!m.topicId) return;
    const topic = await one<{ id: string; status: string }>(app.db, `select c.id, t.status from conversations c
      join long_tasks t on t.thread_id=c.id
      where c.channel=? and c.external_id=? and c.status='active' and t.user_id=?
      order by c.updated_at desc limit 1`, channel, `${m.chatId}#${m.topicId}`, userId);
    if (!topic) return;
    if (text.startsWith("/")) {
      const command = parseCommand(text);
      if (command?.name === "跟进") return topic.id;
      if ((command && commandNames.includes(command.name)) || expandShortcut(app, text)?.startsWith("/") || await parseAiCommand(app, text, userId)) return;
    }
    if (topic.status !== "ended" && topic.status !== "done") return topic.id;
  };

  /** `approved`: the owner let a refused guest through (its records were kept the first time). */
  const handle = async (m: Inbound, approved?: { by: string }, request?: AttachmentRequest) => {
    if (await recall.pending(m)) return;
    const group: GroupDispatch = { addressed: false, ruled: null };
    // A quoted /复盘 is addressed to the bot even without an @. It must skip rule-driven answers.
    const reviewCommand = !m.fromApp && await who(m) === OWNER && parseCommand(spoken(m))?.name === "复盘";
    const quotedReview = reviewCommand && m.quote?.messageId && await one(app.db,
      "select 1 from lark_sent where message_id=? and chat_id=? and bot=? and purpose='answer' and run_id is not null", m.quote.messageId, m.chatId, ref);
    const asksBot = m.mentionsBot || m.followsAsk || !!quotedReview;
    // Someone the owner added by email or name, talking to the bot for the first time: the account
    // takes this open_id now (lark-identity.ts), so the answer is a user's, not a guest's.
    if (!extra && !m.fromApp && (m.mentionsBot || m.chatType === "p2p") && !await who(m)) {
      const { claimLarkSender } = await import("../identity/lark-identity.ts");
      await claimLarkSender(app, client, { openId: m.senderId, userId: m.senderUserId, name: m.senderName, message: { id: m.messageId, chatId: m.chatId } }).catch((e) => console.warn("[omem] 对应飞书身份失败", (e as Error).message));
    }
    if (m.chatType === "group" && !approved) {
      // The chat's records (capture, rules, watched chats) are kept once: by the main bot when it is
      // in the chat, otherwise by this one (lark-bots.ts).
      const keeps = await keepsRecords(ref, m.chatId);
      // Capture may wake a search-ahead mention before we finish routing the message to rules.
      const key = `lark:${m.messageId}`;
      const holdsMention = keeps && moduleEnabled("mentions") && app.config.mentions.enabled && !m.fromApp && !m.mentionsBot && m.mentions.includes(ownerOpenId() ?? "");
      if (holdsMention) startJudging(key);
      try {
        await dispatchLarkMessages(app, {
          route: "bot", message: m.heard ?? m, result: group, keeps: keeps && m.heard !== null, main: !extra, asksBot, reviewCommand, botOpenId, who, groupName,
          async capture(m) {
            await captureGroup(m);
            if (m.type === "video_chat") void import("../lark-meetings.ts")
              .then((x) => dbAfter(() => x.groupMeetingStarted(app, ref, { chatId: m.chatId, chatName: groupName(m.chatId), raw: m.raw, senderName: m.senderName, byOwner: m.senderId === ownerOpenId(), at: Number(m.createTime) || undefined })))
              .catch((e) => console.warn(`[omem] 处理群里发起的会议失败：${(e as Error).message}`));
          },
          situation: async () => {
            if (m.heard === null) return;
            personSpoke(m.chatId, m.topicId);
            const { endSituationSignal } = await import("../../../../loops/situations/instances.ts");
            await endSituationSignal(app, { key, kind: "message", at: new Date(Number(m.createTime) || Date.now()).toISOString(), via: "bot", chat: { id: m.chatId, name: groupName(m.chatId), kind: "group" }, sender: { id: m.senderId, name: m.senderName, kind: m.fromApp ? "bot" : await who(m) === OWNER ? "owner" : "user" }, message: { id: m.messageId, text: (m.heard ?? m).text, type: m.type ?? "text", mentionsOwner: false, mentionsBot: !!asksBot } });
          },
          groupAnswer: () => groupAnswer(m, who, spoken),
          situationQuestion: async () => {
            const { claimSituationQuestion } = await import("../../../../loops/situations/chat.ts");
            return claimSituationQuestion(app, { chatId: m.chatId, messageId: m.messageId, senderId: m.senderId, senderName: m.senderName, userId: await who(m), text: spoken(m), topicId: m.topicId, bot: ref, at: Number(m.createTime) });
          },
          supervisorTopic, answersHumanGroupAsk, markAddressed, rules: event => dispatchToRules(m.heard ?? m, event),
        });
        if (!group.addressed) return;
      } finally {
        if (holdsMention) {
          if (group.ruled) void group.ruled.then(() => endJudging(app, key));
          else await endJudging(app, key);
        }
      }
    }
    const { ruled, supervisorThreadId } = group;
    if (!ownerOpenId()) {
      await reply(m.chatId, extra
        ? `这个机器人还没有确认主人：在 omem 设置 → 渠道与协作 → 渠道 → 助手里，把 ${ref} 的“建它的人在这个应用里的 open_id”填为 \`${m.senderId}\`。`
        : `这个机器人还没有绑定主人。请在 omem 配置中设置 \`lark.ownerOpenId\` 为：\`${m.senderId}\`，然后重启服务。`, m.messageId);
      return;
    }
    let userId = m.fromApp ? null : await who(m);
    // Not the owner and not a registered user (omem user add … --lark <open_id>): guest mode, when on.
    // In a group the owner is in, the owner may let colleagues talk to the assistant itself.
    let asker: string | undefined;
    let askerId: string | undefined;
    let guestRule: { ruleId: string; spec: string } | undefined;
    if (!userId) {
      const pass = !!approved || await answerGuest(m, ruled);
      if (!pass) return;
      if (pass !== true) guestRule = pass;
      userId = OWNER;
      asker = m.senderName;
      // Their own grant goes through the main bot's app: its open_id for them (another bot's is another app's).
      if (ref === "main" && !m.fromApp) askerId = m.senderId;
    }
    const isOwner = userId === OWNER;
    if (m.chatType === "p2p" && isOwner) await kv(app, key("lark_owner_chat"), m.chatId);
    const text = spoken(m, !!supervisorThreadId);
    const recent = m.followsAsk ? request : undefined;
    const anchor = recent?.root ?? m.messageId;
    let topicId = m.topicId;
    if (m.chatType === "group" && !supervisorThreadId && !topicId && !text.trimStart().startsWith("/")) {
      topicId = await answerTopic(app, channel, m.chatId, anchor);
      if (topicId && recent?.conversation) topicId = (await findThread(app, recent.conversation))?.settings.lastTopicId ?? topicId;
    }
    if (request && topicId) request.root = anchor;
    const context = [
      approved ? `本人看过门卫拦下的这条请求，同意让 ${m.senderName} 这次使用你：照常处理，结果回在群里。` : "",
      ...(m.chatType === "group" ? [await rosterNote(app, ref), await watchPurpose(app, m.chatId), await groupContext(m, topicId)] : []),
    ].filter(Boolean).join("\n\n");
    if (!text.trim() || await recall.pending(m)) return;
    const spaceId = m.chatType === "group" ? await groupSpace(m.chatId) : isOwner ? cfg.defaultSpace : undefined;
    await bindAnswerer(app, ref, { channel, chatId: m.chatId, topicId, isGroup: m.chatType === "group", spaceId, userId });
    let presentation: Awaited<ReturnType<typeof startReplyProgress>> | undefined;
    let runId: string | null = null;
    let answered = false;
    let delivered = false;
    let openedReply: string | undefined;
    let replyMessageId = topicId ? anchor : m.messageId;
    // /mode 话题: an answer to a message in the chat itself opens a topic from it (a command's receipt stays in the chat).
    let replyInThread = !!m.topicId || (!text.trimStart().startsWith("/") && (await chatSettings(app, channel, m.chatId)).reply === "topic");
    try {
      const answer = await answerFromChannel(
        app,
        {
          channel,
          conversationId: supervisorThreadId,
          chatId: m.chatId,
          topicId,
          isGroup: m.chatType === "group",
          text,
          asker, vouched: !!approved,
          askerId,
          spaceId,
          context,
          contextLabel: m.topicId ? "话题里" : "群里",
          externalMessageId: m.messageId,
          larkSenderId: m.senderId,
          topicRootId: m.rootId,
          nativeWorkTopic: m.topicId,
          addressedToBot: m.mentionsBot && !m.fromApp,
          openTopic: async () => {
            const topic = await openLarkTopic(m.messageId);
            openedReply = replyMessageId = topic.messageId;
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
            if (openedReply) { await recordLarkSent(app, { messageId: openedReply, chatId: m.chatId, bot: ref, purpose: "progress", runId: id }); openedReply = undefined; }
            if (await recall.bind(m, id)) { runId = id; return; }
            // The turn was handed to a run on another AI: the old bubble goes away, the new run gets its own.
            if (runId && runId !== id) {
              finishCot(app, runId, true, true);
              await presentation?.close();
              // The card the old run spoke on goes with the turn: the new run's words and answer land there.
              await transferTurnCard(app, runId, id);
            }
            runId = id;
            if (guestRule) await addRunEvent(app, id, "status", { text: `规则选中访客档案 ${guestRule.spec}，群里有成员，交给主助手`, guestRuleId: guestRule.ruleId });
            if (request?.root) request.conversation = (await getRun(app, id)).input.conversationId as string | undefined;
            // settings → 思考气泡: by default only the owner's own message gets one.
            presentation = await startReplyProgress(app, { chatId: m.chatId, messageId: replyMessageId, inThread: replyInThread }, id, { bubble: (await getRun(app, id)).kind !== "front" && showThinking(app, isOwner && !asker && !m.fromApp) });
          },
          onMerged: async () => {
            const { reactLark } = await import("../messages/lark-send.ts");
            await reactLark(m.messageId, "Get").catch(() => {});
          },
          onCard: async (card) => {
            const { sendLark } = await import("../messages/lark-send.ts");
            const { resolveThread } = await import("../../../../kernel/agent/session/threads.ts");
            const { newId } = await import("../../../../core/util.ts");
            const sent = await sendLark({ chatId: m.chatId, replyTo: m.messageId, inThread: !!m.topicId }, { card }).catch(() => null);
            if (sent) {
              let conversationId: string | null = null;
              try {
                conversationId = (await resolveThread(app, { channel, chatId: m.chatId, topicId: m.topicId, isGroup: m.chatType === "group", spaceId, userId })).thread.id;
              } catch { conversationId = null; }
              await run(app.db, "insert into card_interactions(id,message_id,chat_id,conversation_id,run_id,purpose,allowed,payload,created_at,bot) values(?,?,?,?,?,?,?,?,?,?)",
                newId("ci"), sent.messageId, m.chatId, conversationId, null, "model", "[]", "{}", new Date().toISOString(), ref);
            }
          },
        },
      );
      if (answer === null || (runId && (await getRun(app, runId)).output.larkRecall)) {
        await presentation?.close();
        return;
      }
      answered = true;
      if (runId) finishCot(app, runId, true);
      const p = await presentation?.close();
      const shown = await toAsker(m, await renderBotMentions(app, ref, answer));
      // Read the recorded AI after completion so fallbacks show the backend that answered.
      const note = await answerNote(app, runId);
      const sentId = p ? await p.finish(shown, note)
        : await postBotAnswer(app, runId, { chatId: m.chatId, replyTo: replyMessageId, inThread: replyInThread }, shown, note);
      if (runId && (await getRun(app, runId)).output.larkRecall) return;
      delivered = true;
      // The progress card became the answer: reactions on it are about this run.
      if (sentId) await rememberBotAnswer(app, runId, m.chatId, sentId);
      // It @-ed another omem bot: that one takes it from here.
      if (m.chatType === "group" && sentId) await relayMentions(app, ref, { chatId: m.chatId, topicId: m.topicId, messageId: sentId, text: answer });
      if (runId && !p) await reactLark(m.messageId, "DONE").catch(() => {});
      // Next steps the agent offered go right under its reply.
      if (runId) await showSuggestions(app, runId).catch((e) => console.warn("[omem] 下一步按钮发送失败：", (e as Error).message));
    } catch (e) {
      if (runId && (await getRun(app, runId)).output.larkRecall) return;
      if (runId && !answered) finishCot(app, runId, false);
      const p = await presentation?.close();
      if (delivered) console.warn(`[omem] 飞书回复已送达，后续处理失败（${runId}）：${(e as Error).message}`);
      else if (answered && runId && await retryChannelReply(app, runId, { progressMessageId: p?.messageId ?? await turnCard(app, runId) ?? undefined, replyTo: replyMessageId, inThread: replyInThread })) {
        console.warn(`[omem] 飞书回复发送失败，已排队重试（${runId}）：${(e as Error).message}`);
        const notice = "任务已完成，但飞书结果发送失败，正在重试。结果已保存在运行记录里。";
        if (p) await p.fail(notice, true);
        else {
          const card = await turnCard(app, runId);
          if (card) await updateLarkCard(card, buildCard({ title: "结果暂未送达", color: "orange", blocks: [{ markdown: notice }] })).catch(() => {});
        }
      } else if (p) await p.fail((e as Error).message);
      else throw e;
    } finally {
      await presentation?.close();
    }
  };

  const attachmentRequest = attachmentRequests();

  const chatNames = new Map<string, string>();
  const groupName = (chatId: string) => chatNames.get(chatId) ?? chatId;
  const learnName = async (chatId: string) => {
    if (chatNames.has(chatId)) return;
    try {
      const r = await client.im.chat.get({ path: { chat_id: chatId } });
      if (r.data?.name) chatNames.set(chatId, r.data.name);
    } catch {}
  };

  const { saveResource, learnPeopleFromEvent, replyImages } = botResources(app, client, { cfg, groupName, groupSpace, botOpenId, extra, kept: (m) => keptOf(app, m, ownerOpenId(), groupName(m.chatId)) });

  /** Everything after the acknowledgement: names, quotes and the turn may take seconds. */
  const processEvent = async (data: any) => {
    const msg = data.message;
    const senderId = data.sender?.sender_id?.open_id ?? "";
    const fromApp = isApp({ sender: data.sender });
    const mentions = ((msg.mentions ?? []) as { id?: { open_id?: string } }[]).map((x) => x.id?.open_id ?? "").filter(Boolean);
    // Track consecutive messages before name/quote lookups can reorder them. Only a fresh @ starts the clock.
    const attachment = msg.message_type === "image" || msg.message_type === "file";
    const mentionsBot = !!botOpenId && mentions.includes(botOpenId);
    const request = msg.chat_type !== "p2p" && !fromApp && senderId ? attachmentRequest(msg, senderId, mentionsBot, attachment) : undefined;
    if (msg.chat_type !== "p2p") await learnName(msg.chat_id);
    void dbTurn(() => learnPeopleFromEvent(data)).catch(() => {}); await dbBegun();
    await learnPeerIds(app, ref, msg.mentions ?? []);
    const m: Inbound = {
      chatId: msg.chat_id, tenantKey: data.tenant_key,
      chatType: msg.chat_type === "p2p" ? "p2p" : "group",
      messageId: msg.message_id,
      senderId,
      senderUserId: data.sender?.sender_id?.user_id || undefined,
      senderName: await nameOf(senderId, { id: msg.message_id, chatId: msg.chat_id, fromApp }),
      text: await describeLarkContent(app, { messageId: msg.message_id, type: msg.message_type, content: msg.content }, lookups),
      mentions,
      mentionsBot,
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
    if (m.topicId && m.rootId) await bindTopicRoot(app, channel, m.chatId, m.rootId, m.topicId);
    const keeps = m.chatType === "p2p" || (await keepsRecords(ref, m.chatId));
    if (keeps && m.chatType === "group" && (!await nothingOn(app) || await hasSentences(app, (await hostAccount(app)).userId))) m.heard = await heardIn(app, m, ownerOpenId(), groupName(m.chatId));
    const heard = m.heard === undefined ? m : m.heard;
    if (heard && (["image", "file"].includes(msg.message_type) || (m.chatType === "group" && ["media", "audio"].includes(msg.message_type))) && (m.chatType === "group" ? keeps : await who(m)))
      { dbTurn(() => saveResource(msg, heard)).catch((e) => console.warn("[omem] 飞书附件保存失败", e)); await dbBegun(); }
    // Images pasted into a rich-text message (often the same message that asks): kept like a group's own images.
    if (heard && msg.message_type === "post" && m.chatType === "group" && keeps)
      for (const key of resourceKeys(msg.content).required) if (key.startsWith("img_")) { dbTurn(() => saveResource(msg, heard, key)).catch((e) => console.warn("[omem] 飞书附件保存失败", e)); await dbBegun(); }
    // A reply a module claims (one under a prototype version's message is a comment on that version) is
    // not a question for the assistant; one that @s the bot still asks it.
    if (m.parentId && !fromApp && !m.mentionsBot && (m.chatType === "p2p" || keeps)) {
      for (const claim of extensions("replyClaims")) {
        if (!(await claim.owns(app, { parentId: m.parentId, rootId: m.rootId }))) continue;
        if (m.chatType === "group" && singleReply(app)) await claimMessage(app, (await hostAccount(app)).userId, m.messageId, { direct: true });
        await claim.take(app, { messageId: m.messageId, parentId: m.parentId, rootId: m.rootId, userId: await who(m), senderName: m.senderName, text: m.text, images: () => replyImages(msg) }).then(async (kept) => kept && (await reactLark(m.messageId, "DONE").catch(() => {}))).catch((e) => console.warn(`[omem] 回复没记下：${(e as Error).message}`));
        if (m.chatType === "group" && heard) await captureGroup(heard);
        return;
      }
    }
    if (attachment && request && await who(m)) m.followsAsk = true;
    if (!attachment || (m.chatType === "p2p" ? !!await who(m) : m.followsAsk)) {
      // What a reply points at ("看下这个问题" under someone's report): the owner's replies as before, and
      // anyone's that ask the bot (a member or a colleague @-ing it). It is a message of this same chat.
      if (await who(m) === OWNER || m.mentionsBot || (m.chatType === "p2p" && await who(m))) m.quote = await fetchQuote(msg);
      if (m.chatType === "group") {
        m.people = Object.fromEntries(
          ((msg.mentions ?? []) as { name?: string; id?: { open_id?: string } }[])
            .filter((x) => x.name && x.id?.open_id?.startsWith("ou_") && x.id.open_id !== botOpenId)
            .map((x) => [x.name!, x.id!.open_id!]),
        );
        if (m.quote?.sender && m.quote.senderId && m.quote.senderId !== botOpenId) m.people[m.quote.sender] = m.quote.senderId;
      }
      await handle(m, undefined, request);
    } else if (m.chatType === "group" && keeps && heard) await captureGroup(heard);
  };

  // Another omem bot @-ed this one (lark-bots.ts): it answers in its own conversation there.
  registerRelay(ref, (t) => withBot(ref, async () => {
    const from = (await botRoster(app)).find((r) => r.ref === t.from)?.name ?? t.from;
    const spaceId = await groupSpace(t.chatId);
    await bindAnswerer(app, ref, { channel, chatId: t.chatId, topicId: t.topicId, isGroup: true, spaceId, userId: OWNER });
    const working = await reactLark(t.replyTo, "OnIt").catch(() => undefined);
    try {
      let runId: string | null = null;
      const answer = await answerFromChannel(app, {
        channel, chatId: t.chatId, topicId: t.topicId, isGroup: true, text: t.text, asker: `机器人「${from}」`, spaceId,
        context: [await rosterNote(app, ref), await chatContext(app, t.chatId, t.topicId)].filter(Boolean).join("\n\n"), contextLabel: t.topicId ? "话题里" : "群里", externalMessageId: t.replyTo, userId: OWNER,
      }, { async onStart(id) { await transferTurnCard(app, runId, id); runId = id; } });
      if (answer === null) return;
      const messageId = await postBotAnswer(app, runId, { chatId: t.chatId, replyTo: t.replyTo, inThread: !!t.topicId }, await renderBotMentions(app, ref, answer));
      if (messageId) await rememberBotAnswer(app, runId, t.chatId, messageId);
      if (messageId) await relayMentions(app, ref, { chatId: t.chatId, topicId: t.topicId, messageId, text: answer });
    } finally {
      if (working) await unreactLark(t.replyTo, working);
    }
  }));
  // Everything this bot receives is handled as this bot.
  let processing: Promise<void> = Promise.resolve();
  // The owner let a refused guest through: answered like any message to this bot, in the background
  // (the card callback has to answer within seconds).
  onGuestApproved(ref, async (inbound, by) => {
    processing = withBot(ref, () => dbTurn(() => handle(inbound as Inbound, { by }))).catch((e) => console.warn(`[omem] 飞书机器人 ${ref} 处理同意的访客请求失败`, e));
  });
  return {
    // Acknowledge at once: Feishu redelivers an event it has not heard back about within a few
    // seconds, and a slow handler also holds back the messages sent right after it.
    message: async (data: any) => {
      if (!data?.message?.message_id || await recall.pending({ chatId: data.message.chat_id, messageId: data.message.message_id, tenantKey: data.tenant_key }) || !await firstDelivery(app, data.message.message_id, delivered)) return {};
      // Feishu delivering late (a dropped connection, a backlog on its side) shows up only here.
      noteLateDelivery(ref, data.message);
      if (!extra) await heardInReception(app, data);
      processing = withBot(ref, () => dbTurn(() => processEvent(data))).catch((e) => console.warn(`[omem] 飞书机器人 ${ref} 处理消息失败`, e));
      return {};
    },
    recalled: recall.recalled,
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
        const actorOf = async (ids: { open_id?: string; user_id?: string }) => {
          const owner = ownerOpenId();
          if (owner && ids.open_id === owner) return "owner" as const;
          const user = await larkUser(app, ids, ref);
          return user === OWNER ? ("owner" as const) : user ? ("member" as const) : ("guest" as const);
        };
        await onLarkReaction(app, ref, data ?? {}, kind, actorOf, postedByOmem);
      } catch (e) {
        console.warn(`[omem] 飞书机器人 ${ref} 记录表情失败：${(e as Error).message}`);
      }
      return {};
    },
    memberAdded: async (data: any) => {
      if (!data.chat_id) return {};
      const people = (data.users ?? []).map((p: any) => ({ id: p.user_id?.open_id ?? p.open_id ?? p.user_id?.user_id ?? "", name: p.name ?? "", userId: p.user_id?.user_id })).filter((p: { id: string }) => p.id);
      await (await import("../../../../loops/situations/escalations.ts")).noteEscalationPresence(app, data.chat_id,
        people.map(({ id, name }: { id: string; name: string }) => ({ id, name })), Date.now(), true);
      // Who may read the group's captured talk changed (auth/chat-readers.ts): list it again at the next batch.
      await (await import("../auth/lark-readers-sync.ts")).chatMembersChanged(app, data.chat_id);
      await emitMemberAdded(app, ref, data.chat_id, data.event_id ?? data.create_time ?? Date.now(), people, async () => {
        await learnName(data.chat_id);
        return groupName(data.chat_id);
      });
      return {};
    },
    botMoved: (data: any, inside: boolean) => ownBotMoved(app, ref, data, inside),
    chatEvent: async (data: any, event: "updated" | "disbanded") => {
      const { dispatchRuleEvent } = await import("../../../../loops/rules/engine.ts");
      if (!data.chat_id) return {};
      await dispatchRuleEvent(app, { kind: "chat-new", key: `chat:${data.chat_id}:${event}:${data.event_id ?? data.update_time ?? data.name ?? ""}`, at: new Date().toISOString(), via: "bot", bot: ref,
        chat: { id: data.chat_id, name: data.after_change?.name ?? data.name ?? groupName(data.chat_id), kind: "group", event } });
      return {};
    },
    /** The handling of the last message (tests wait for it). */
    settled: () => processing,
    stop: () => { setLarkBotClient(ref, null); },
  };
}
