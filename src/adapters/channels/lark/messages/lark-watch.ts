import { seqFilter, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import { asSaidTo } from "./covered.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { decideScene, describeScene, noJudgeAction } from "../../../../kernel/asks/decision-log.ts";
import type { App } from "../../../../core/app.ts";
import { larkConfig } from "../module/config.ts";
import { all, one, run } from "../../../../core/db.ts";
import { messageSourceSpaces } from "../../../../kernel/identity/capture-space.ts";
import { archivedMessageSpaces, watchSourceSpaces } from "../../../../kernel/base/message-origins.ts";
import { HttpError, now } from "../../../../core/util.ts";
import { receive } from "../../../../kernel/agent/session/inbox.ts";
import { rulesNaming } from "../../../../loops/rules/store.ts";
import { ownerContextParts } from "../../../../loops/chat/owner-now.ts";
import { chatListened, contextOfConversation, contextsOfChat, type ListenContext } from "../../../../loops/intake/listen.ts";
import { briefText, lessonsText, noteBatchVerdict, replyUser } from "../../../../loops/intake/watch-trial.ts";
import { problemsText } from "../../../../loops/intake/listen-problems.ts";
import { HANDLERS, messageClaims, noteYield } from "../../../../kernel/runs/handling.ts";
import { sharedLadder } from "../../../../kernel/runs/ladder.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { accessibleSpaces, OWNER, personalSpaceId } from "../../../../core/users.ts";
import { queuedInLane } from "../../../../kernel/agent/run/runs.ts";
import { memberRunBlock, noteSkip, personOf, stillReads, type Person } from "../../../../loops/intake/listen-member.ts";
import { needsTriage, queueTriage, watchBatchLimit, watchBatchUsesPrefilter } from "../../../../loops/intake/listen-triage.ts";

/**
 * Feishu messages of the groups 「关注」 read (channels/listen.ts). Messages arrive from the bot (real
 * time, when the bot is in the group) or from the owner's capture (polling, any chat the owner is in).
 * Each message is handled once, and handed to every 关注 the group is in (its own conversation, batched by
 * that 关注's window; a message that @s the owner or the bot shortens it). When several got it, the most
 * specific one that may reply is its `lead`: the others read it and only that one answers in the group.
 */
export { DEFAULT_BATCH_MINUTES } from "../../../../loops/intake/listen.ts";

/** A message that @s the owner or the bot is looked at within this, whatever the batch window. */
const MENTION_MS = 30_000;
/** Who “said” a message nobody sent: Feishu's own lines (a group renamed, a message pinned, people joining or leaving). */
export const SYSTEM_SPEAKER = "系统消息";

export type ChatMessage = { id: string; time: string; sender: string; senderId?: string; text: string; topicId?: string; mentions?: string[] };

/** Whom a 关注 reads messages for (the owner, or the member whose 关注 it is: listen-member.ts personOf), and the bot. */
type Who = { person: Person; botOpenId?: string | null };

function mentioned(m: ChatMessage, who: Who) {
  const ids = m.mentions ?? [];
  return who.person.ids.some((id) => ids.includes(id)) || (!!who.botOpenId && ids.includes(who.botOpenId)) || (!!who.person.name && m.text.includes(`@${who.person.name}`));
}

/** When a message was sent, in ms (the bot gives ms as a string, capture may give ISO or seconds); null when unknown. */
function sentMs(t: string | undefined) {
  if (!t) return null;
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    return n < 1e12 ? n * 1000 : n;
  }
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

/** Who a message is for, as the handler should read it: the owner (theirs to answer or decide), someone else, or nobody in particular. */
function addressee(m: ChatMessage, who: Who) {
  const ids = m.mentions ?? [];
  if (who.person.ids.some((id) => ids.includes(id))) return who.person.owner ? "，@了本人" : `，@了${who.person.label}`;
  if (ids.some((id) => id !== who.botOpenId)) return "，@了别人";
  return "";
}

const BACKLOG_MS = { off: 0, "24h": 24 * 3600_000, "72h": 72 * 3600_000 } as const;

/** Whether this 关注 takes the message: its listen mode and keyword, and the time it began (with its backlog). */
function takes(c: ListenContext, m: ChatMessage, who: Who, at: number | null) {
  if (at !== null && at < Date.parse(c.since) - BACKLOG_MS[c.knobs.backlog]) return false;
  if (c.knobs.listen === "addressed" && !mentioned(m, who)) return false;
  if (c.knobs.pattern) {
    try {
      if (!new RegExp(c.knobs.pattern, "i").test(m.text)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** 分发时沿用投递的范围、关键词和批次窗口，只算能回复的关注。 */
export async function watchReplyWindow(app: App, userId: string, chatId: string, m: ChatMessage, opts: { ownerId?: string; botOpenId?: string | null }) {
  if (!await chatListened(app, chatId)) return null;
  const { ownerOpenId, appId } = larkConfig(app);
  if (m.senderId && (m.senderId === opts.botOpenId || m.senderId === appId)) return null;
  const who = { person: await personOf(app, userId, [opts.ownerId, ownerOpenId]), botOpenId: opts.botOpenId };
  const at = sentMs(m.time);
  const lead = (await contextsOfChat(app, chatId, userId)).find(c => c.knobs.reply !== "none" && takes(c, m, who, at));
  if (!lead) return null;
  const batch = lead.knobs.batchMinutes * 60_000;
  return mentioned(m, who) ? Math.min(batch, MENTION_MS) : batch;
}

/**
 * A member's 关注 reads a group only while he may still watch it and still reads it, and its runs only
 * while one of his AI account sources can take one and his daily cap has room (listen-member.ts). A
 * batch already queued in its conversation takes more messages at no cost. Why not is kept for his page.
 */
async function memberMayTake(app: App, c: ListenContext, chatId: string) {
  if (c.userId === OWNER) return true;
  if (!await stillReads(app, c.userId, chatId)) {
    await noteSkip(app, c.userId, `关注「${c.name}」：你已经不在群 ${chatId} 里，也没有采集它`);
    return false;
  }
  const joining = !!c.conversationId && !!await queuedInLane(app, c.conversationId, "ask");
  const block = await memberRunBlock(app, c, { joining });
  if (block) await noteSkip(app, c.userId, `关注「${c.name}」：${block}`);
  return !block;
}

/**
 * Hand new messages of a group to the 关注 reading it. Returns how many messages were handed over.
 *
 * Each 关注 reads them for its own person: what @s the owner counts as addressed for the owner's, what @s
 * the member for his. When the 关注 that take a message belong to more than one person, the message is
 * stored in each conversation and the group's batch goes to one triage (listen-triage.ts) that tells
 * which of them handle it; one person's 关注 alone go on as before.
 */
export async function routeWatchedMessages(app: App, chatId: string, chatName: string, messages: ChatMessage[], opts: { botOpenId?: string | null; ownerId?: string } = {}) {
  const watch = extensions("watchContexts")[0];
  if (!watch) return 0;
  // A problem 有人找你 is following here (listen-problems.ts): its follow-up looks at the new messages a while later.
  await watch.followProblemMessages(app, chatId, messages, opts);
  if (!await chatListened(app, chatId)) return 0;
  await watch.expireContexts(app);
  // A matter's 关注 that only reads is followed by loops/flows/follow/index.ts (item-follow notes what changed): its
  // handler is not also run on every batch. With replies on, it reads the groups here like a place.
  const ctxs = (await watch.contextsOfChat(app, chatId)).filter((c) => c.kind !== "item" || c.knobs.reply !== "none");
  if (!ctxs.length) return 0;
  // Capture (lark-cli) sees people with its own ids: the owner as capture knows them.
  const { ownerOpenId, appId } = larkConfig(app);
  const ownerIds = [opts.ownerId, ownerOpenId];
  const people = new Map<string, Who>();
  const whoOf = async (c: ListenContext) => {
    let w = people.get(c.userId);
    if (!w) people.set(c.userId, (w = { person: await personOf(app, c.userId, ownerIds), botOpenId: opts.botOpenId }));
    return w;
  };
  const origins = await messageSourceSpaces(app, "lark", messages.map(m => ({ id: m.id, chatId })));
  let n = 0;
  for (const [index, m] of messages.entries()) {
    // 各人的关注共用一条投递记录，这里只认 direct，不查 @bot。现状如此，统一见后续切片。
    const seen = await messageClaims(app, { channel: "lark", messageId: m.id, entry: "watch", userId: null }).delivery();
    if (seen) {
      if (seen.actor === "direct") await noteYield(app, { event: m.id, actor: "watch", to: HANDLERS.direct, reason: "有人 @ 了机器人，由当场回答的那一轮处理" });
      continue;
    }
    // Never react to our own posts (the bot's open_id in real time, its app id when captured).
    if (m.senderId && (m.senderId === opts.botOpenId || m.senderId === appId)) continue;
    const at = sentMs(m.time);
    const takers = await seqFilter(ctxs, async (c) => takes(c, m, await whoOf(c), at) && await memberMayTake(app, c, chatId));
    if (!takers.length) continue;
    const lead = takers.find((c) => c.knobs.reply !== "none");
    // No 关注 here replies (only reading ones): “someone looks for you” still handles what is for the owner.
    await run(app.db, "insert or ignore into handled_messages(channel,message_id,rule,at) values('lark',?,?,?)", m.id, lead ? lead.id : `read:${takers[0].id}`, now());
    const joint = needsTriage(takers);
    const toTriage: { contextId: string; messageId: string }[] = [];
    let triageMs = Infinity;
    let anyAddressed = false;
    const before = at !== null && at < Date.parse(takers[0].since);
    for (const c of takers) {
      if (!c.conversationId) continue;
      // A rule already handed this message to this 关注 (rules/actions.ts, action `context`).
      if (await one(app.db, "select 1 from handled_messages where channel = ? and message_id = ?", `listen:${c.id}`, m.id)) continue;
      const who = await whoOf(c);
      const addressed = mentioned(m, who);
      anyAddressed ||= addressed;
      const to = addressee(m, who);
      const batch = c.knobs.batchMinutes * 60_000;
      const mergeMs = addressed ? Math.min(batch, MENTION_MS) : batch;
      const others = takers.filter((x) => x.id !== c.id).map((x) => x.name);
      const r = await receive(app, {
        conversationId: c.conversationId,
        channel: watch.channel,
        // His own 关注 runs as him: his spaces, his AI account sources, his cap (listen-member.ts).
        userId: c.userId,
        // Never empty: a message without a speaker reads as the owner's own words (the batch would skip the screening and could not stay quiet).
        speaker: m.sender || SYSTEM_SPEAKER,
        text: `${m.text}
（飞书消息 ${m.id}${m.topicId ? `，话题 ${m.topicId}` : ""}，群「${chatName}」 ${chatId}${to}${before ? "，关注开始前发的" : ""}）`,
        externalMessageId: m.id,
        meta: {
          chatId,
          sourceSpaces: origins[index],
          // Addressed to the 关注's person or the bot: never screened out (prefilterBatch).
          ...(addressed ? { addressed: true } : {}),
          ...(to && who.person.ids.some((id) => (m.mentions ?? []).includes(id)) ? { toOwner: true } : {}),
          ...(before ? { backlog: true } : {}),
          ...(lead && lead.id !== c.id ? { lead: lead.id, leadName: lead.name } : {}),
          ...(others.length ? { alsoIn: others } : {}),
        },
        mergeMs,
        // A busy group must not keep pushing the batch back: the window starts with its first message.
        fixedWindow: true,
        ...(joint ? { hold: true as const } : { runInput: watch.runInput(app, c.userId) }),
      });
      if (joint && r.messageId) {
        toTriage.push({ contextId: c.id, messageId: r.messageId });
        triageMs = Math.min(triageMs, mergeMs);
      } else if (r.runId && c.id === takers[0].id) await run(app.db, "update handled_messages set run_id = ? where channel = 'lark' and message_id = ?", r.runId, m.id);
    }
    if (joint) {
      const triage = await queueTriage(app, { id: chatId, name: chatName }, toTriage, Number.isFinite(triageMs) ? triageMs : 0, takers);
      if (triage) await run(app.db, "update handled_messages set run_id = ? where channel = 'lark' and message_id = ?", triage, m.id);
    }
    // 前面的入口仍在等时保留关注批次，等批次开跑再看是否轮到它。
    const fast = (lead ?? takers[0]).knobs.firstLook ? (lead ?? takers[0]) : null;
    if (fast && !before && !await messageClaims(app, { channel: "lark", messageId: m.id, entry: "watch", userId: fast.userId }).blocked())
      await (await import("../../../../loops/intake/listen-first-look.ts")).queueListenLook(app, fast, { id: chatId, name: chatName }, { id: m.id, text: m.text, sender: m.sender || SYSTEM_SPEAKER, topicId: m.topicId ?? null, at: at ? new Date(at).toISOString() : now() }, { addressed: fast ? mentioned(m, await whoOf(fast)) : anyAddressed });
    n++;
  }
  return n;
}

/**
 * A message that @s the bot is answered where it was asked (lark-bot.ts), by one run: the 关注 on the
 * chat do not take it as well. Recorded as handled, so the owner's capture seeing it later leaves it too.
 */
export async function answeredDirectly(app: App, chatId: string, messageId: string) {
  // 只要有人关注这个群就记 direct，包括只读关注。现状如此，统一见后续切片。
  if (!await messageClaims(app, { channel: "lark", chatId, messageId, entry: "direct", userId: null }).watched()) return false;
  await run(app.db, "insert or ignore into handled_messages(channel,message_id,rule,at) values('lark',?,'direct',?)", messageId, now());
  return true;
}

/** What the owner wants from a group, for the run that answers someone @-ing the bot there. */
export async function watchPurpose(app: App, chatId: string) {
  const ctxs = await seqFlatMap(extensions("watchContexts"), w => w.contextsOfChat(app, chatId, OWNER));
  if (!ctxs.length) return "";
  const lines = ctxs.map((c) => `「${c.name}」：${c.note ?? "（没有写目的）"}${c.brief ? `\n${briefText(c)}` : ""}`);
  return `本人关注着这个群：\n${lines.join("\n")}\n这条消息 @ 了你，由你在这里回答，关注那一路不再处理它；群里别的消息仍由那一路看。`;
}

/** Rules bring omem's bot into a chat with this (lark-invite.ts, shared with `lark_invite`). */
export { inviteOwnBot } from "../identity/lark-invite.ts";

/** Groups that a 关注 reads, for the rules page (each place 关注, by its first group). */
export async function listWatches(app: App) {
  return (await seqFlatMap(extensions("watchContexts"), w => w.listContexts(app, { kind: "place", activeOnly: true, userId: OWNER }))).map((c) => ({
    contextId: c.id,
    chatId: c.chats[0],
    chats: c.chats,
    name: c.name,
    note: c.note,
    spec: c.spec,
    reply: c.knobs.reply,
    batchMinutes: c.knobs.batchMinutes,
    expiresAt: c.expiresAt ?? undefined,
    conversationId: c.conversationId,
  }));
}

/**
 * Before a 关注's batch goes to its handler (a full agent run), the decision model asks whether there is
 * anything an assistant can usefully step in on, given the brief, the lessons and the group: most batches
 * of a busy group end with the handler saying nothing. Only for `listen: relevant` (addressed ones are few
 * already, `all` hands everything), unless the 关注 turned screening off, and only with a decision model.
 * Messages that @ the owner or the bot always go through; by default so does a batch when the model fails. The day's
 * limit (`perDay`) applies whatever the mode. Returns why the batch is skipped, or null to hand it over.
 */
export async function prefilterBatch(app: App, conversationId: string, batch: { id?: string; text: string; meta: Record<string, unknown> }[], signal?: AbortSignal, log?: { ref: string; reason: (text: string) => void; screening?: () => void }): Promise<string | null> {
  if (!moduleEnabled("situations") && batch.some(m => typeof m.meta.situation === "string")) return "持续跟进模块已关闭";
  const ctx = await contextOfConversation(app, conversationId);
  if (!ctx) return null;
  const limit = batch.some((m) => m.meta.addressed) ? null : await watchBatchLimit(app, ctx, conversationId, log?.screening ? "quick" : "batch", log?.ref);
  if (limit) return limit;
  // 预筛只问整批有没有值得看的消息。分诊、快看预筛或归属判断已选中一条，整批就值得看。
  if (batch.some(m => m.meta.triaged) && (batch.every(m => m.meta.triaged) || await sharedLadder(app, await replyUser(app, ctx)))) return null;
  if (!watchBatchUsesPrefilter(app, ctx)) return null;
  if (batch.some((m) => m.meta.addressed)) return null;
  const { decisionReady } = await import("../../../../kernel/asks/decision.ts");
  const batchChats = [...new Set(batch.map((m) => m.meta.chatId).filter((x): x is string => typeof x === "string"))];
  const problems = await problemsText(app, ctx.id, batchChats.length ? batchChats : ctx.chats);
  if (!await decisionReady(app, "watch")) return null;
  log?.screening?.();
  const unjudged = await noJudgeAction(app, "watch", "failed") === "skip" ? "预筛没有结论，按设置跳过" : null;
  const { findThread, threadMessages } = await import("../../../../kernel/agent/session/threads.ts");
  const t = await findThread(app, conversationId);
  const history = await threadMessages(app, conversationId, { limit: 80 });
  const inBatch = new Set(batch.map((m) => m.id).filter(Boolean));
  const before = history.filter((m) => !inBatch.has(m.id));
  const said = before.filter((m) => m.role === "assistant" && !m.meta.prefiltered).slice(-3);
  // What the owner said in this conversation (replies to its notes, instructions): no speaker of their own.
  const owner = before.filter((m) => m.role === "user" && typeof m.meta.speaker !== "string" && !m.meta.command).slice(-5);
  const group = before.filter((m) => typeof m.meta.speaker === "string").slice(-10);
  const batchText = batch.map((m) => `${String(m.meta.speaker ?? "?")}：${m.text.slice(0, 600)}`).join("\n");
  const { playbookText } = await import("../../../../loops/intake/watch-trial.ts");
  let skipped: string | null;
  try {
    const r = await decideScene(app, "watch", {
      关注: `${ctx.name}（${ctx.chats.length} 个群）`,
      关注的目的: ctx.note ?? "（没写）",
      关注说明: briefText(ctx) || "（没写）",
      经验: (await playbookText(app, ctx, batchText)) || "（还没有）",
      本人对回复的决定: await lessonsText(app, ctx, 8) || "（还没有）",
      本人在这里的指示: owner.map((m) => m.text.slice(0, 400)).join("\n") || "（无）",
      管这些群的规则: (await seqMap(ctx.chats, (c) => rulesNaming(app, c, null))).filter(Boolean).join("\n") || "（无）",
      // How the owner uses this group: only for the owner's own 关注 (a member's reads for him).
      ...(ctx.userId === OWNER ? await ownerContextParts(app, { chatId: ctx.chats[0] }) : {}),
      相关的记忆: (await memoriesFor(app, `${ctx.name} ${ctx.note ?? ""}\n${batchText}`.slice(0, 2000), ctx, batch)) || "（无）",
      之前的摘要: t?.summary || "（无）",
      最近的处理: said.map((m) => m.text.slice(0, 400)).join("\n---\n") || "（无）",
      在跟的问题: problems || "（无）",
      这一批之前的群聊: group.map((m) => `${String(m.meta.speaker)}：${m.text.slice(0, 200)}`).join("\n") || "（无）",
      这一批消息: batchText,
    }, {
      type: "yesno",
      instructions: "这是本人让助手关注的一个或几个群新来的一批消息。助手在这里的用处由关注的目的、说明和经验决定：不一定是找本人的事，也可能是替群里的人解答问题、查东西、排查报上来的问题、跟进之前处理过的事。判断这一批里有没有助手能有效介入的：有人提出新的问题或求助、要查什么、报了问题或异常、和关注的目的相关，选“要看”。对“在跟的问题”里的事，只有这一批给它带来了新东西才选“要看”：等的人回复了或说处理完了、补了信息、数据或截图、提问的人说还不行或有新现象、出现新的卡点、看起来已经解决要确认收尾；已经结了的问题有人又说没解决，也选“要看”。只是闲聊、客套、“稍等”“收到”、进度播报、系统通知、重复已知的情况，没人需要帮忙，选“不用看”。只落在说明里“不处理”那类的、本人的决定和经验里不想要的那类，选“不用看”。拿不准选“要看”。",
      yes: "要看",
      no: "不用看",
    }, { userId: ctx.userId, signal, ref: log?.ref });
    if (!r) return unjudged;
    // The 关注's own strictness: the least probability that it concerns the brief for it to be looked at.
    const pYes = r.probabilities.yes;
    const look = ctx.knobs.strictness !== undefined && typeof pYes === "number" ? pYes >= ctx.knobs.strictness : r.taken === "yes";
    if (r.lowered) log?.reason(`预筛：${describeScene(r, { yes: "要看", no: "不用看" })}`);
    skipped = look ? null : describeScene(r, { yes: "要看", no: "不用看" });
  } catch {
    return unjudged;
  }
  await noteBatchVerdict(app, ctx, batch, "prefilter", skipped === null ? "escalate" : "quiet", log?.ref);
  return skipped;
}

/**
 * The memories of the 关注's person (the owner, or the member whose 关注 it is) closest to the groups and
 * the batch (instructions and lessons included), a few lines: his personal space and the 关注's space.
 */
export async function memoriesFor(app: App, text: string, { spaceId, userId }: Pick<ListenContext, "spaceId" | "userId">, batch: { meta: Record<string, unknown> }[], limit = 5) {
  try {
    const { nearMemories } = await import("../../../../context/memory/passive.ts");
    const sourceSpaces = app.config.embeddings.provider.startsWith("plugin:") ? await watchSourceSpaces(app, spaceId, batch) : undefined;
    const spaces = [...new Set([personalSpaceId(userId), ...(spaceId && ((await accessibleSpaces(app, userId))?.includes(spaceId) ?? true) ? [spaceId] : [])])];
    const hits = await nearMemories(app, { text, sourceSpaces, spaces, userId, threshold: app.config.memory.passive.threshold, limit });
    return hits.map(({ memory: m }) => `- ${m.subject ? `${m.subject}：` : ""}${m.content.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
  } catch {
    return "";
  }
}

/** Chats any 关注 reads (capture always keeps them). */
export async function listenedChats(app: App): Promise<string[]> {
  return (await all<{ chat_id: string }>(app.db, "select chat_id from chat_settings where channel = 'lark-watch' and json_extract(settings, '$.contexts') is not null")).map((r) => r.chat_id);
}

/** A group's name as capture knows it. */
export async function groupName(app: App, chatId: string) {
  return (await one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ?", chatId))?.name
    || (await one<{ title: string }>(app.db, "select title from sources where uri = ? and deleted_at is null limit 1", `lark:${chatId}`))?.title
    || chatId;
}

/**
 * A new 关注 starts with what its groups said before: the last three days (or its backlog window, if
 * longer) of each group, at most 200 messages a group. Within the backlog window the messages go through like new ones (open questions may
 * still be answered); the rest is background in the conversation, summarized right away.
 */
export async function seedContext(app: App, c: ListenContext) {
  if (!extensions("watchContexts").length) return 0;
  if (!c.conversationId) return 0;
  const since = Date.parse(c.since);
  const backlogFrom = since - BACKLOG_MS[c.knobs.backlog];
  const from = Math.min(since - 72 * 3600_000, backlogFrom);
  const background: string[] = [];
  const externalIds: string[] = [];
  const sourceSpaces = new Set<string>();
  let needsSourceArchive = false;
  let routed = 0;
  for (const chatId of c.chats) {
    const name = await groupName(app, chatId);
    const rows = (await asSaidTo(app, (await hostAccount(app)).userId, await all<{ message_id: string; sender_id: string | null; sender_name: string; sender_kind: string; content: string; create_ms: number; thread_id: string | null }>(
      app.db,
      "select message_id, sender_id, sender_name, sender_kind, content, create_ms, thread_id from lark_messages where chat_id = ? and create_ms >= ? and create_ms < ? and sender_kind != 'system' order by create_ms desc limit 200",
      chatId, from, since,
    ))).reverse();
    const recent = c.knobs.backlog === "off" ? [] : rows.filter((r) => r.create_ms >= backlogFrom && r.sender_kind !== "app");
    const recentIds = new Set(recent.map((r) => r.message_id));
    const rest = rows.filter((r) => !recentIds.has(r.message_id));
    const ids = rest.map(r => r.message_id);
    const archived = await archivedMessageSpaces(app, ids);
    for (const id of ids) {
      externalIds.push(id);
      const spaces = archived.get(id);
      if (!spaces) needsSourceArchive = true;
      for (const space of spaces ?? []) sourceSpaces.add(space);
    }
    if (rest.length) background.push(`## 群「${name}」\n${rest.map((r) => `${new Date(r.create_ms).toISOString().slice(5, 16).replace("T", " ")} ${r.sender_name || "?"}：${r.content.replace(/\s+/g, " ").slice(0, 300)}`).join("\n")}`);
    if (recent.length) routed += await routeWatchedMessages(app, chatId, name, recent.map((r) => ({ id: r.message_id, time: String(r.create_ms), sender: r.sender_name || "?", senderId: r.sender_id ?? undefined, text: r.content, topicId: r.thread_id ?? undefined })));
  }
  if (background.length) {
    const { addMessage } = await import("../../../../kernel/agent/session/threads.ts");
    await addMessage(app, c.conversationId, "user", `（关注开始前各群最近的消息，只作背景，不用逐条处理）\n\n${background.join("\n\n")}`, null, { speaker: "关注开始前的消息", backlog: true, externalIds, sourceSpaces: [...sourceSpaces], needsSourceArchive });
    const { maybeSummarize } = await import("../../../../kernel/agent/session/sessions.ts");
    await maybeSummarize(app, c.conversationId, 1);
  }
  return routed;
}

/**
 * A group handed to an Agent profile by the owner's own word (`/watch`, a rule's “盯群” action): the place
 * 关注 of that group alone is made or updated. The profile's instructions say what to do, so no brief is asked.
 */
export async function watchChat(app: App, chatId: string, w: { spec: string; on: "all" | "mention" | "keyword"; pattern?: string; reply: "none" | "draft" | "auto"; note?: string }) {
  const watch = extensions("watchContexts")[0];
  if (!watch) throw new HttpError(409, "关注模块已关闭");
  const { userId } = await hostAccount(app);
  const prev = (await watch.contextsOfChat(app, chatId, userId)).find((c) => c.kind === "place" && c.chats.length === 1);
  return watch.saveContext(app, {
    id: prev?.id,
    userId,
    kind: "place",
    chats: [chatId],
    spec: w.spec,
    note: w.note ?? prev?.note,
    knobs: { listen: w.on === "mention" ? "addressed" : "relevant", pattern: w.on === "keyword" ? w.pattern : undefined, reply: w.reply },
    status: "active",
  }, (id) => groupName(app, id));
}

/** Stop the place 关注 of a group (by 关注 id, or every place 关注 with that group). */
export async function unwatchChat(app: App, idOrChat: string) {
  const { getContext, saveContext } = await import("../../../../loops/intake/listen.ts");
  const ctxs = idOrChat.startsWith("oc_") ? (await contextsOfChat(app, idOrChat, OWNER)).filter((c) => c.kind === "place") : [await getContext(app, idOrChat)].filter((c): c is ListenContext => !!c && c.userId === OWNER);
  for (const c of ctxs) await saveContext(app, { id: c.id, kind: c.kind, status: "paused" });
  return ctxs.length;
}
