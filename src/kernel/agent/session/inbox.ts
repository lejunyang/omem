import { seqEvery } from "../../../core/seq.ts";
import { consumerActive } from "../../modules/context-state.ts";
import { modules } from "../../modules/sync.ts";
import { moduleEnabled } from "../../modules/switch.ts";
import { consumeDoubleRequest } from "../../../loops/chat/pair/pair-double-request.ts";
import type { App } from "../../../core/app.ts";
import { requireReadableItem } from "../../../context/items/store.ts";
import { messagePerson } from "./turn-others.ts";
import { mayJoinTurn } from "../../../loops/chat/steer.ts";
import { canWrite, OWNER, personalSpaceId, turnSpaceFor } from "../../../core/users.ts";
import { HttpError, now, RUN_TITLE_MAX, truncate, sameJson } from "../../../core/util.ts";
import { all, one, run, dbAfter } from "../../../core/db.ts";
import { checkGuest, checkMaterial, flagNote, WAIT_MS } from "../../../context/sources/guard.ts";
import type { CommandTask } from "../backends/ai-command.ts";
import { expandShortcut, reviewReply, runCommand } from "../../../loops/chat/commands.ts";
import { createRun, getRun, queuedInLane, runUser, stopRequested, updateQueuedRun, type Run } from "../run/runs.ts";
import { larkBy, userBy } from "../../runs/run-trigger.ts";
import { overDailyLimit } from "../../../loops/chat/assistants.ts";
import { moveHome, runOfLarkMessage } from "../host/home.ts";
import { notify } from "../../asks/notify.ts";
import { addMessage, createThread, findThread, resolveThread, updateThread, type Thread, type ThreadAddress, type ThreadMessage } from "./threads.ts";

/**
 * Every message from the owner, whatever the channel, enters here:
 *
 * - `/command` lines are handled directly (no model) and answered at once.
 * - Otherwise the message joins its thread. If the thread already has a turn
 *   waiting to start, the message is merged into it (bursts become one turn);
 *   otherwise a new turn is queued in the thread's lane, so turns of one thread
 *   run in order while different threads run in parallel.
 */
export type Inbound = Partial<ThreadAddress> & {
  text: string;
  /** Plain text authored by the authenticated owner at the web chat entry point. */
  ownerText?: boolean;
  /** Web / CLI: an explicit conversation (thread) id. */
  conversationId?: string;
  itemId?: string;
  /** What was being discussed around the message (group lines before an @mention). */
  context?: string;
  contextLabel?: string;
  /** An explicit choice from an authenticated chat client. Validated like a typed AI command. */
  requestedAi?: CommandTask["turnAi"];
  /** Channel message id, so later replies can land in the right place (topic). */
  externalMessageId?: string;
  /** Sender in the originating bot's app, resolved by the Feishu adapter. */
  larkSenderId?: string;
  topicRootId?: string;
  /** A group message addressed to this bot, not an unattended rule/watch trigger. */
  addressedToBot?: boolean;
  /** Native incoming Feishu topic, never inferred from a recent reply. */
  nativeWorkTopic?: string;
  /** The message this one replies to / quotes (Feishu 引用回复): sender, readable text and optional origin link. */
  quote?: { messageId?: string; sender?: string; text?: string; origin?: string };
  /** Wait this long for more messages before starting (defaults to sessions.mergeMs for chats, 0 for web). */
  mergeMs?: number;
  /** Later messages do not extend the wait (only shorten it): a watched chat's batch window. */
  fixedWindow?: boolean;
  /**
   * Store the message and queue no turn: a group in several people's 关注 is triaged once for all of them
   * (channels/listen-triage.ts), and that run starts the turns of the 关注 that should handle the batch.
   */
  hold?: boolean;
  /** Extra input for the turn this message starts (a member's 关注: his routine account order). */
  runInput?: Record<string, unknown>;
  /** The sender resolved by the channel, even when another user opened the thread. */
  userId: string;
  /** For watched chats: the person who actually wrote it (not a user of omem). */
  speaker?: string;
  /** Kept on the stored message (a plugin page's submission: meta.submission). Never an answer to an open ask. */
  meta?: Record<string, unknown>;
  /** A colleague (not a user) asking the assistant in a group the owner is in (lark.guests.ownerPresent). */
  asker?: string;
  /** 主人看过这条并同意了：不再查。 */
  vouched?: boolean;
  /** That colleague's open_id in omem's main bot app (the app their own grant goes through, auth/grants.ts). */
  askerId?: string;
  /** Said for the owner by an ask (a clicked suggestion, a delivered answer): not itself an answer. */
  fromAsk?: boolean;
  /**
   * Someone waits on the turn this message starts (runs.ts: it takes its person's conversation slot, and
   * its model calls go first). Left out: yes for what a person said or did (the owner, a member, a colleague
   * asking the bot, a clicked suggestion), no for a line someone else wrote (`speaker`: a watched group,
   * a rule, a 持续跟进 signal).
   */
  answer?: boolean;
  /**
   * Nobody waits on this turn in its channel (a Feishu message action handed it over from a web page):
   * the turn posts its own answer into the thread (deliverToThread), quoting `externalMessageId`.
   */
  postAnswer?: boolean;
  /** Channel adapter opens a topic and returns its actual external identifiers before the task starts. */
  openTopic?: () => Promise<{ topicId: string; messageId: string }>;
};

export type Received = { thread: Thread; messageId: string | null; runId: string | null; merged: boolean; reply: string | null; card?: Record<string, unknown>; started: "new" | "renewed" | null };

export const isFollowOptOut = (text: string) => /^(不用跟进|别跟了)[。！!]?$/u.test(text.trim());

export async function receive(app: App, inb: Inbound, selected?: CommandTask): Promise<Received> {
  const { userId } = inb;
  if (typeof userId !== "string" || !userId.trim()) throw new HttpError(400, "接收消息需要明确发送人");
  if (!selected && inb.addressedToBot && inb.isGroup && !inb.asker && !inb.speaker && !inb.fromAsk && !inb.text.trimStart().startsWith("/")
    && inb.channel?.split(":")[0] === "lark" && inb.chatId && inb.nativeWorkTopic && inb.externalMessageId && inb.larkSenderId) {
    const { takeWorkTopicSupplement } = await import("../../../loops/chat/front-desk.ts");
    const accepted = await takeWorkTopicSupplement(app, { userId, channel: inb.channel, chatId: inb.chatId, topicId: inb.nativeWorkTopic,
      larkSenderId: inb.larkSenderId, messageId: inb.externalMessageId, text: inb.text.trim(), quote: inb.quote?.messageId });
    if (accepted) return { thread: accepted.thread, messageId: accepted.messageId ?? null, runId: null, reply: accepted.reply, merged: false, started: null };
  }
  const item = inb.itemId ? await requireReadableItem(app, inb.itemId, userId) : undefined;
  let thread: Thread;
  let started: Received["started"] = null;
  if (selected) {
    // A host question belongs to its authenticated sender and the original channel thread.
    thread = selected.thread;
  } else if (inb.conversationId) {
    const previous = await findThread(app, inb.conversationId);
    thread = previous ?? await createThread(app, { id: inb.conversationId, spaceId: inb.spaceId ?? personalSpaceId(userId), channel: inb.channel ?? "web", userId });
    if (!previous && item) {
      thread = await updateThread(app, thread.id, { settings: { ...thread.settings, itemId: item.id } });
      if (await canWrite(app, userId, item.spaceId)) {
        const { addLocalMaterials } = await import("../../../context/items/work/materials.ts");
        await addLocalMaterials(app, item.id, [{ kind: "conversation", ref: thread.id }], userId, "user");
      }
    }
    if (thread.userId !== userId && !await canWrite(app, userId, thread.spaceId)) throw new HttpError(403, "不能在别人的会话里发消息");
  } else if (inb.channel && inb.chatId) {
    const r = await resolveThread(app, { ...(inb as ThreadAddress), userId, spaceId: inb.spaceId ?? (inb.isGroup ? undefined : personalSpaceId(userId)) });
    thread = r.thread;
    started = r.started;
  } else {
    thread = await createThread(app, { spaceId: inb.spaceId ?? personalSpaceId(userId), channel: inb.channel ?? "web", userId });
    started = "new";
  }
  if (thread.settings.situation && !moduleEnabled("situations")) throw new HttpError(409, "持续跟进模块已关闭");
  if (thread.settings.conversationReview && (userId !== OWNER || (inb.channel && inb.channel !== "web") || inb.asker || inb.speaker))
    throw new HttpError(403, "复盘会话只能由本人在网页里继续。");
  if (inb.externalMessageId) thread = await updateThread(app, thread.id, { settings: { ...thread.settings, lastMessageId: inb.externalMessageId, ...(inb.chatId ? { lastTopicId: inb.topicId ?? null } : {}), ...(inb.chatId && inb.isGroup !== undefined ? { group: inb.isGroup } : {}) } });

  // A sidebar action can start directly in a group without quoting any message or prior topic.
  if (inb.postAnswer && inb.isGroup && !inb.externalMessageId)
    thread = await updateThread(app, thread.id, { settings: { ...thread.settings, group: true, lastMessageId: undefined, lastTopicId: null } });

  const ownerOrigin = inb.ownerText && thread.channel === "listen"
    ? { sourceSpaces: item && item.spaceId !== thread.spaceId ? [thread.spaceId, item.spaceId] : [thread.spaceId] }
    : {};
  let text = inb.text.trim();
  let freshTask = !!selected;
  let turnAi = selected?.turnAi;
  let commandNotes = selected?.notes;
  let pairDouble = selected?.pairDouble ?? false;
  const direct = !inb.asker && !inb.speaker && !inb.fromAsk && !inb.meta;
  // An in-chat review takes plain replies until it ends.
  if (!selected && direct && !text.startsWith("/") && thread.settings.review) {
    const reply = await reviewReply(app, thread, text, userId);
    if (reply !== null) {
      await addMessage(app, thread.id, "user", text, null, { ...ownerOrigin, command: true });
      await addMessage(app, thread.id, "assistant", reply, null, { command: true });
      return { thread: (await findThread(app, thread.id))!, messageId: null, runId: null, merged: false, reply, started };
    }
  }
  // The owner's own commands (设置 → 系统 → 命令) stand for what they say, for people who may use commands.
  const expanded = !selected && direct && text.startsWith("/") ? expandShortcut(app, text) : null;
  if (expanded !== null) text = expanded;
  if (!selected && text.startsWith("/")) {
    let reply = await runCommand(app, thread, text, inb);
    if (reply !== null && typeof reply !== "string") {
      await addMessage(app, thread.id, "user", text, null, { ...ownerOrigin, command: true });
      // Nothing to say: the channel only reacts to the command (channels/common.ts, no run and no reply).
      if (reply.quiet && !reply.task) return { thread: reply.thread, messageId: null, runId: null, merged: false, reply: null, started };
      turnAi = reply.turnAi;
      pairDouble = reply.pairDouble ?? false;
      commandNotes = reply.notes;
      if (thread.id !== reply.thread.id) {
        started = "new";
        inb = { ...inb, context: undefined };
      }
      thread = reply.thread;
      text = reply.task;
      // Explicit fresh starts do not inherit surrounding group history or answer an old ask.
      freshTask = true;
      if (inb.externalMessageId && !thread.settings.lastMessageId) {
        thread = await updateThread(app, thread.id, { settings: { lastMessageId: inb.externalMessageId } });
      }
      if (!text) {
        const confirmation = reply.reply ?? "已开始新会话。";
        await addMessage(app, thread.id, "assistant", confirmation, null, { command: true });
        return { thread, messageId: null, runId: null, merged: false, reply: confirmation, started };
      }
      reply = null;
    }
    if (reply !== null) {
      await addMessage(app, thread.id, "user", text, null, { ...ownerOrigin, command: true });
      let card: Record<string, unknown> | undefined;
      let plain = reply;
      if (reply.startsWith("{")) {
        try {
          const j = JSON.parse(reply) as { __omem_card?: Record<string, unknown> };
          if (j.__omem_card) {
            card = j.__omem_card;
            plain = "";
          }
        } catch {
          // ordinary text that happens to start with {
        }
      }
      await addMessage(app, thread.id, "assistant", plain || "[卡片]", null, { command: true, ...(card ? { card } : {}) });
      return { thread: (await findThread(app, thread.id))!, messageId: null, runId: null, merged: false, reply: plain || "[card]", card, started };
    }
  }

  // Owner input belongs to this task even while a worker question is waiting for a card answer.
  if (!inb.postAnswer && !inb.fromAsk && !inb.speaker && !inb.asker && thread.userId === userId) {
    const { longTaskInThread, changeLongTask } = await import("../../../loops/supervise/long-tasks.ts");
    const task = await longTaskInThread(app, thread.id);
    if (isFollowOptOut(text)) {
      const { autoFollowInOrigin } = await import("../../../loops/supervise/auto-follow.ts");
      const target = task?.sourceKind && !["ended", "done"].includes(task.status)
        ? task : await autoFollowInOrigin(app, thread.id, userId);
      if (target) {
        await changeLongTask(app, target.id, { action: "detach" });
        const messageId = await addMessage(app, thread.id, "user", text, null, { ...ownerOrigin, command: true });
        const reply = "已退出自动跟进，这件事按原来的方式继续。";
        await addMessage(app, thread.id, "assistant", reply, null, { command: true });
        return { thread, messageId, runId: null, merged: false, reply, started };
      }
    }
    if (task && consumerActive("supervise.long-tasks") && !["ended", "done"].includes(task.status)) {
      const messageId = await addMessage(app, thread.id, "user", inb.text, null,
        { ...ownerOrigin, ...(inb.externalMessageId ? { externalId: inb.externalMessageId } : {}) });
      await changeLongTask(app, task.id, { action: "supplement", text: inb.text });
      return { thread, messageId, runId: null, merged: false, reply: null, started };
    }
  }

  // The owner replying to a notification's card in Feishu has read it (channels/notify-read.ts).
  if (inb.quote?.messageId && userId === OWNER && !inb.speaker && !inb.asker) await (await import("../../asks/notify-read.ts")).markCardRead(app, inb.quote.messageId);

  // A reply to an open question (or a number picking a suggested step). When an agent is waiting
  // for it inside its turn, it is the answer there and starts no turn of its own.
  if (!freshTask && direct) {
    const { answerFromMessage } = await import("../../asks/asks.ts");
    if (await answerFromMessage(app, thread.id, text, userId)) {
      const messageId = await addMessage(app, thread.id, "user", text, null, { ...ownerOrigin, answer: true, ...(inb.externalMessageId ? { externalId: inb.externalMessageId } : {}) });
      return { thread: (await findThread(app, thread.id))!, messageId, runId: null, merged: false, reply: null, started };
    }
  }

  if (inb.requestedAi && !turnAi && !inb.asker && !inb.speaker && thread.userId === userId && thread.channel === "web") {
    const { checkCommandPick } = await import("../backends/ai-command.ts");
    try {
      await checkCommandPick(app, thread, userId, inb.requestedAi, false);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    turnAi = inb.requestedAi;
  }
  const meta: Record<string, unknown> = { ...ownerOrigin, ...inb.meta, ...(inb.itemId ? { itemId: inb.itemId } : {}), ...(userId === OWNER ? {} : { userId }) };
  if (inb.fromAsk) meta.fromAsk = true;
  if (inb.context) {
    meta.context = inb.context;
    meta.contextLabel = inb.contextLabel ?? "群里";
  }
  // What outsiders wrote reaches the agent here directly: their own words to it, unless the owner let them through, and the lines around.
  const [said, around] = await Promise.all([inb.asker && !inb.vouched ? checkGuest(app, text) : null, inb.context ? checkMaterial(app, "context", inb.context, { within: WAIT_MS }) : null]);
  const warn = [said && flagNote(said, "这条消息"), around && flagNote(around, "上下文里有一段")].filter(Boolean).join("\n");
  if (warn) meta.outsideNote = warn;
  if (inb.externalMessageId) meta.externalId = inb.externalMessageId;
  if ((inb.channel === "lark" || inb.channel?.startsWith("lark:")) && inb.externalMessageId) {
    meta.larkInThread = !!inb.topicId;
    if (inb.topicId) meta.topicId = inb.topicId;
    if (inb.larkSenderId) meta.larkSenderId = inb.larkSenderId;
  }
  if (inb.topicRootId) meta.topicRootId = inb.topicRootId;
  if (inb.quote) meta.quote = inb.quote;
  if (inb.speaker) meta.speaker = inb.speaker;
  if (inb.asker) meta.asker = inb.asker;
  if (inb.asker && inb.askerId) meta.askerId = inb.askerId;
  if (direct) {
    const pendingDouble = await consumeDoubleRequest(app, thread, text, userId);
    pairDouble ||= pendingDouble;
  }
  if (pairDouble) meta.pairDouble = true;
  const messageId = await addMessage(app, thread.id, "user", text, null, meta);
  if (inb.hold) return { thread, messageId, runId: null, merged: false, reply: null, started };
  // The owner replying to a message of some work carries that work on here (agents/home.ts).
  if (inb.quote?.messageId && userId === OWNER && !inb.speaker && !inb.asker) await followQuoted(app, inb.quote.messageId, thread.id, inb.externalMessageId);
  const mergeMs = inb.mergeMs ?? (inb.conversationId || !inb.channel || inb.channel === "web" || inb.channel === "cli" ? 0 : app.config.sessions.mergeMs);
  const trigger = { via: "chat" as const, by: inb.asker ? larkBy(inb.askerId ?? null, inb.asker) : inb.speaker ? larkBy(null, inb.speaker) : await userBy(app, userId), where: thread.channel === "web" ? "网页" : thread.title || thread.channel };
  const messages = [{ id: messageId, text, meta }];
  const opts = { userId, trigger, mergeMs, fixedWindow: inb.fixedWindow, answer: inb.answer ?? !inb.speaker };
  // A message that names an AI is a turn of its own on that AI: the front desk takes it only while the
  // turn under way is one nobody waits on, and it carries the AI to the turn it queues.
  if (!inb.speaker && !inb.fromAsk && !inb.meta && (!freshTask || turnAi) && !pairDouble && thread.channel !== "listen" && (!inb.asker || inb.larkSenderId || inb.askerId)) {
    const { frontWork } = await import("../../../loops/chat/front-desk.ts");
    const work = await frontWork(app, thread, inb, messagePerson(messages), !!turnAi);
    if (work.length) {
      const over = await overDailyLimit(app, thread.channel);
      if (over) return { thread, messageId, runId: null, merged: false, reply: over, started };
      const front = await queueTurn(app, thread, messages, { ...opts, workingRunIds: work.map(r => r.id),
        ...(turnAi ? { input: { turnAi, ...(commandNotes?.length ? { commandNotes } : {}) } } : {}) });
      return { thread, messageId, runId: front!.runId, merged: false, reply: null, started };
    }
  }
  const queued = await queueTurn(app, thread, messages, {
    ...opts, checkLimit: true, input: {
      ...inb.runInput,
      ...(turnAi ? { turnAi } : {}), ...(commandNotes?.length ? { commandNotes } : {}),
      ...(inb.fromAsk ? { fromAsk: true } : {}),
      ...(inb.postAnswer ? { postAnswer: true } : {}),
      ...((inb as Inbound & { continueCodeAskId?: string }).continueCodeAskId ? { continueCodeAskId: (inb as Inbound & { continueCodeAskId?: string }).continueCodeAskId } : {}),
    },
  });
  if (!queued) return { thread, messageId, runId: null, merged: false, reply: await overDailyLimit(app, thread.channel), started };
  if (!meta.situationRoutine) steerSoon(app, thread.id);
  return { thread, messageId, ...queued, reply: null, started };
}

// Past the median (111 s) and before p75 (283 s), let someone already waiting get a separate reply.
export const FRONT_AFTER_MS = 3 * 60_000;
export const frontLane = (conversationId: string) => `front:${conversationId}`;

export async function workingTurn(app: App, conversationId: string) {
  const row = await one<{ id: string }>(app.db, `select id from runs where lane = ? and kind = 'ask' and status = 'running'
    and json_extract(input, '$.itemStepApproval') is null and json_extract(input, '$.turnAi') is null limit 1`, conversationId);
  const work = row && await getRun(app, row.id);
  return work && !work.input.commandApprovalTurn && !stopRequested(work.id) && !work.output.replacedBy ? work : undefined;
}

/**
 * Queue already saved messages. Front handoffs reuse this without going through commands or intake again.
 * `answer`: someone waits on these messages (runs.ts isAnswer); a waiting turn they join becomes an answer too.
 */
export async function queueTurn(app: App, thread: Thread, messages: Pick<ThreadMessage, "id" | "text" | "meta">[], opts: {
  userId: string; trigger: Run["trigger"]; mergeMs?: number; fixedWindow?: boolean; input?: Record<string, unknown>;
  workingRunIds?: string[]; checkLimit?: boolean; handedFromFront?: boolean; answer?: boolean;
}) {
  const { userId, trigger, mergeMs = 0, input = {}, workingRunIds } = opts;
  const workingRunId = workingRunIds?.[0];
  const kind = workingRunId ? "front" : "ask";
  // A front run is always an answer (runs.ts); an ask says so in its input.
  const answer = opts.answer && kind === "ask" ? { answer: true } : {};
  const lane = workingRunId ? frontLane(thread.id) : thread.id;
  const notBefore = new Date(Date.now() + mergeMs).toISOString();
  const title = (prefix: string) => truncate(prefix + messages.map(m => m.text.replace(/\s+/g, " ")).join(" / "), RUN_TITLE_MAX);
  const ids = messages.map(m => m.id);
  const bind = async (runId: string) => {
    await run(app.db, "update messages set run_id = ? where conversation_id = ? and id in (select value from json_each(?))", runId, thread.id, JSON.stringify(ids));
    await app.emit({ type: "conversation", conversationId: thread.id });
  };
  const waiting = await queuedInLane(app, lane, kind);
  // A front burst uses the same reader and target throughout. An ask keeps its original user's permissions.
  const waitingUser = waiting ? (waiting.input.userId as string | undefined) ?? await runUser(app, waiting.id) : OWNER;
  const fromFront = input.passedOn || opts.handedFromFront;
  // A transfer or sidebar request has its own authorized messages and delivery target.
  const compatibleTransfer = !input.postAnswer && !waiting?.input.postAnswer && !input.passedOn && !waiting?.input.passedOn && !input.cardTurnOf && !waiting?.input.cardTurnOf
    // Another matter kept for after the running turn stays apart from what adds to that turn (steer.ts claimSteering).
    && !!input.afterTurn === !!waiting?.input.afterTurn;
  if (waiting && (workingRunId ? waitingUser === userId && waiting.input.frontPerson === messagePerson(messages)
    && sameJson(waiting.input.workingRunIds ?? [waiting.input.workingRunId], workingRunIds)
    && sameJson(waiting.input.turnAi ?? null, input.turnAi ?? null)
    : !input.turnAi && !waiting.input.turnAi && !waiting.input.commandApprovalTurn && !waiting.input.itemStepApproval && !waiting.input.aiLoginWait
      && !(fromFront && (waiting.input.handoff || waiting.input.coordinate || waiting.input.wake)) && compatibleTransfer
      && await mayJoinTurn(app, waitingUser, userId, messages, waiting.input.messageIds ?? [waiting.input.messageId]))) {
    const due = opts.fixedWindow && await one<{ not_before: string | null }>(app.db, "select not_before from runs where id = ?", waiting.id);
    const advance = due ? due.not_before !== null && due.not_before > notBefore : mergeMs > 0;
    const previous = (waiting.input.messageIds as string[] | undefined) ?? (typeof waiting.input.messageId === "string" ? [waiting.input.messageId] : []);
    // A person's words joining a waiting wake-up or signal turn: someone waits on that turn now (runs.ts).
    if (await updateQueuedRun(app, waiting.id, { input: { ...waiting.input, messageIds: [...new Set([...previous, ...ids])], ...answer,
      ...(input.fromAsk ? { fromAsk: true } : {}), ...(input.postAnswer ? { postAnswer: true } : {}), ...(input.recoverReply ? { recoverReply: true } : {}) },
      notBefore: advance ? notBefore : undefined, title: title(waiting.title + " / ") })) {
      await bind(waiting.id);
      return { runId: waiting.id, merged: true };
    }
  }
  // The daily limit has always allowed joining an existing ask, but not starting a new run.
  if (opts.checkLimit && await overDailyLimit(app, thread.channel)) return null;
  const queued = await createRun(app, {
    kind, lane, userId, trigger, spaceId: await turnSpaceFor(app, userId, thread.spaceId), title: title(""),
    input: { conversationId: thread.id, messageIds: ids, ...(userId === OWNER ? {} : { userId }), ...answer,
      ...(workingRunId ? { workingRunId, workingRunIds, frontPerson: messagePerson(messages) } : thread.settings.situation && thread.settings.itemId ? { itemId: thread.settings.itemId } : {}), ...input,
      ...(thread.settings.situation ? { situation: thread.settings.situation } : {}) },
    notBefore: mergeMs ? notBefore : null,
  });
  await bind(queued.id);
  return { runId: queued.id, merged: false };
}

async function followQuoted(app: App, quoted: string, conversationId: string, anchor: string | undefined) {
  try {
    const chatId = ((await findThread(app, conversationId))?.key ?? "").split("#")[0];
    if (!chatId) return;
    const runId = await runOfLarkMessage(app, quoted, chatId);
    if (runId) await moveHome(app, runId, conversationId, anchor ?? null);
  } catch (e) {
    console.warn("[omem] 记录这件事换到哪里聊失败：", (e as Error).message);
  }
}

/** A turn already running in this conversation gets the new words now when its agent can take them. */
function steerSoon(app: App, threadId: string) {
  void import("./sessions.ts").then((m) => dbAfter(() => m.steerLiveTurn(app, threadId))).catch((e) => console.warn("[omem] 补充消息交给进行中的一轮失败：", (e as Error).message));
}

/** The original external message to quote when an answer is posted outside its channel waiter. */
export function replyAddress(messages: Pick<ThreadMessage, "meta">[]) {
  const m = messages.find(m => typeof m.meta.externalId === "string");
  return m ? { larkReplyTo: String(m.meta.externalId), larkInThread: !!m.meta.larkInThread } : {};
}

// ---- delivering to threads -------------------------------------------------

/** `messageId`: the omem message being sent, for channels that note what it became on their side. */
type Sender = (thread: Thread, markdown: string, meta: Record<string, unknown>, messageId: string) => Promise<void>;
const senders = new Map<string, Sender>();

/** Channels register how to post into one of their threads (chat, topic). */
export function registerThreadSender(channel: string, send: Sender) {
  senders.set(channel, send);
  return () => { if (senders.get(channel) === send) senders.delete(channel); };
}

/**
 * Post something into a thread later (a delegated agent finished, a reminder
 * for that chat): it becomes part of the thread and reaches the chat/topic
 * when its channel is connected.
 */
export async function deliverToThread(app: App, threadId: string, markdown: string, meta: Record<string, unknown> = {}) {
  const t = await findThread(app, threadId);
  if (!t) return false;
  const recovering = meta.recoverReply === true;
  const id = await addMessage(app, t.id, "assistant", markdown, recovering && typeof meta.runId === "string" ? meta.runId : null, { ...meta, ...(recovering ? {} : { deliveredAt: now() }) });
  if (recovering) {
    // Persist before sending: the channel may still be connecting after startup.
    await run(app.db, "insert into kv(key,value) values(?,?)", `recovered-reply:${id}`, JSON.stringify({ threadId: t.id, messageId: id, at: now() }));
    await flushRecoveredReplies(app);
    return !await one(app.db, "select 1 from kv where key = ?", `recovered-reply:${id}`);
  }
  const send = senders.get(t.channel);
  if (!send) return false;
  try {
    await send(t, markdown, meta, id);
    return true;
  } catch (e) {
    console.warn(`[omem] 发送到会话 ${t.id} 失败：${(e as Error).message}`);
    return false;
  }
}

/** A message already saved in the thread (a host notice) goes out like a saved reply: now, or once its channel is up, within a day. */
export async function deliverSaved(app: App, threadId: string, messageId: string) {
  await queueSavedReply(app, threadId, messageId);
  await flushRecoveredReplies(app);
}

async function queueSavedReply(app: App, threadId: string, messageId: string) {
  await run(app.db, "insert or ignore into kv(key,value) values(?,?)", `recovered-reply:${messageId}`, JSON.stringify({ threadId, messageId, at: now() }));
}

const recoveringReplies = new Set<string>();
const RECOVER_FOR_MS = 24 * 3600_000;
/** Queue the saved answer after its live channel adapter could not deliver it; do not rerun the AI. */
export async function retryChannelReply(app: App, runId: string, at: { progressMessageId?: string; replyTo?: string; inThread?: boolean } = {}) {
  const m = await one<{ id: string; conversation_id: string }>(app.db, "select id,conversation_id from messages where run_id = ? and role = 'assistant' order by rowid desc limit 1", runId);
  if (!m) return false;
  await run(app.db, "update messages set meta = json_patch(meta, ?) where id = ?", JSON.stringify({ runId, recoverReply: true, progressMessageId: at.progressMessageId, larkReplyTo: at.replyTo, larkInThread: at.inThread }), m.id);
  await queueSavedReply(app, m.conversation_id, m.id);
  return true;
}

/**
 * A module may hold back a saved reply of its own (持续跟进 reopened: nothing from the time it was off,
 * src/loops/situations/state.ts). Every other reply passes.
 */
async function moduleAllowsReply(app: App, t: Thread, runId: unknown, at: string | undefined) {
  const r = typeof runId === "string" ? await one<{ user_id: string | null; created_at: string }>(app.db, "select user_id, created_at from runs where id = ?", runId) : undefined;
  const from = { userId: r?.user_id ?? t.userId, createdAt: Date.parse(r?.created_at ?? at ?? ""), threadSettings: t.settings };
  return seqEvery(modules(), async m => await m.recoveredReplyAllowed?.(app, from) !== false);
}

/** The channel is connected and refused the reply all day: whoever the conversation belongs to hears where to read it. */
async function tellUndelivered(app: App, t: Thread, messageId: string, at: string | undefined) {
  const message = await one<{ meta: string }>(app.db, "select meta from messages where id = ? and conversation_id = ?", messageId, t.id);
  const runId = message && (JSON.parse(message.meta) as { runId?: unknown }).runId;
  if (!message || !await moduleAllowsReply(app, t, runId, at)) return;
  await notify(app, { userId: t.userId, title: "有一条回复没能发给你", link: `#/ask/${encodeURIComponent(t.id)}`, runId: typeof runId === "string" ? runId : null,
    // Not the conversation's title: what the channel refuses may be in it too.
    body: "它重发了一天都没成功，已经停止重试。点开是那个会话，全文在里面。" });
}

/** Retry saved channel replies after a restart or a failed live delivery. */
export async function flushRecoveredReplies(app: App) {
  for (const row of await all<{ key: string; value: string }>(app.db, "select key,value from kv where key glob 'recovered-reply:*' order by key")) {
    const lock = `${app.home}:${row.key}`;
    // An earlier await may let another flush finish a later row from this snapshot.
    if (recoveringReplies.has(lock)) continue;
    recoveringReplies.add(lock);
    try { await sendRecovered(app, row); } finally { recoveringReplies.delete(lock); }
  }
}
async function sendRecovered(app: App, row: { key: string; value: string }) {
  if (!await one(app.db, "select 1 from kv where key = ?", row.key)) return;
  const { threadId, messageId, at } = JSON.parse(row.value) as { threadId: string; messageId: string; at?: string };
  const t = await findThread(app, threadId);
  const send = t && senders.get(t.channel);
  // The conversation is gone, or its channel never came up (a watched group, a plugin's block: no
  // sender at all) or kept failing for a day: the reply stays in the conversation, not in the queue.
  if (!t || (at && Date.now() - Date.parse(at) > RECOVER_FOR_MS)) {
    if (t) console.warn(`[omem] 恢复会话 ${t.id} 的回复一天内没能发出，不再重试（回复在会话记录里）`);
    if (t && send) await tellUndelivered(app, t, messageId, at);
    await run(app.db, "delete from kv where key = ?", row.key);
    return;
  }
  if (!send) return;
  const message = await one<{ text: string; meta: string }>(app.db, "select text,meta from messages where id = ? and conversation_id = ?", messageId, t.id);
  if (!message) { await run(app.db, "delete from kv where key = ?", row.key); return; }
  const meta = JSON.parse(message.meta) as Record<string, unknown>;
  if (!await moduleAllowsReply(app, t, meta.runId, at)) { await run(app.db, "delete from kv where key = ?", row.key); return; }
  try {
    await send(t, message.text, meta, messageId);
    await run(app.db, "update messages set meta = json_set(meta, '$.deliveredAt', ?) where id = ?", now(), messageId);
    await run(app.db, "delete from kv where key = ?", row.key);
  } catch (e) {
    console.warn(`[omem] 恢复会话 ${t.id} 的回复失败：${(e as Error).message}`);
  }
}
