// The registered chat channel instances and the host's paths through them (docs/v2/restructure/channels.md
// §2.2, §2.5). A channel module builds an instance in its start() and registers it once; the registry wires
// it into the five places the host already has (thread delivery, notifications, asks, views, the owner's
// identity) and takes all five out again with the function it returns. Instances are kept per App: one
// App's notifications, asks and views never reach another App's instances.
// Not isolated yet: the same channel id registered by two Apps in one process. Thread delivery
// (registerThreadSender) and the owner's identity (registerChannelOwner) are process-wide tables keyed by
// channel id only, so the later App's instance replaces the earlier one there. One process runs one App in
// production; isolating these two tables per App is left for later.
import type { App } from "../../core/app.ts";
import { registerChannelOwner, resolveIdentity } from "../../core/users.ts";
import { registerThreadSender } from "../agent/session/inbox.ts";
import type { Thread } from "../agent/session/threads.ts";
import { addAskSink, addViewSink } from "../asks/asks.ts";
import { addNotificationSink } from "../asks/notify.ts";
import { extensions } from "../modules/extension-points.ts";
import { unreachableChannel } from "./points.ts";
import { resolveCitations } from "./citations.ts";
import { answerFromChannel, chunkMessage } from "./common.ts";
import type { ChannelInstance, ChatAddress, InboundMessage, SendMeta, SentRef } from "./contract.ts";

type Entry = { inst: ChannelInstance; undo: (() => void)[] };
const tables = new Map<App, Map<string, Entry>>();

const live = (app: App, inst: ChannelInstance) => tables.get(app)?.get(inst.id)?.inst === inst;

/** Where a thread of this channel posts: its key is `chatId` or `chatId#topicId`; a later message's topic wins. */
function threadAddress(inst: ChannelInstance, t: Thread): ChatAddress | null {
  const [chatId, keyTopic] = (t.key ?? "").split("#");
  if (!chatId) return null;
  const topicId = t.settings.lastTopicId ?? keyTopic;
  return { channel: inst.id, chatId, kind: t.settings.group ? "group" : "p2p", ...(topicId ? { topicId } : {}) };
}

/**
 * Post text as it is, split to the instance's length; stops when the instance is taken out meanwhile. The last
 * part's ref. A dedupe key goes with the first part as given and with each later part apart (`key:2`…), so the
 * channel does not take the later parts for retries of the first.
 */
async function post(app: App, inst: ChannelInstance, to: ChatAddress, text: string, meta: SendMeta) {
  let ref: SentRef | null = null;
  const parts = chunkMessage(text, inst.maxLength);
  for (const [i, part] of parts.entries()) {
    if (!live(app, inst)) return null;
    const own = i < parts.length - 1 && meta.signed ? { ...meta, signed: false } : meta;
    try { ref = await inst.send(to, part, i && own.dedupeKey ? { ...own, dedupeKey: `${own.dedupeKey}:${i + 1}` } : own); }
    catch (e) {
      if (!inst.onSendError) throw e;
      inst.onSendError(e);
      return null;
    }
  }
  return ref;
}

/** The five registrations an instance needs, each with its undo. */
function attach(app: App, inst: ChannelInstance): (() => void)[] {
  const undo: (() => void)[] = [];
  undo.push(registerThreadSender(inst.id, async (t, markdown, meta) => {
    const to = threadAddress(inst, t);
    if (to) await post(app, inst, to, markdown, { runId: typeof meta.runId === "string" ? meta.runId : null, conversationId: t.id });
  }));
  const notice = inst.notice;
  if (notice !== false) undo.push(addNotificationSink(async (n, a, originalUrgency) => {
    if (a !== app) return;
    if (notice) return notice(n, originalUrgency);
    // In-app only: it reaches a sink only as the newer state of a card, and a text chat has no card to edit.
    if (n.urgency === "silent") return;
    const to = await inst.direct(n.userId);
    if (to) await post(app, inst, to, `${n.title}\n${n.body}`, {});
  }));
  const asks = inst.asks;
  if (asks) undo.push(addAskSink({
    show: async (a, ask) => a === app && (await asks.show(ask)),
    ...(asks.revised ? { revised: async (a, ask) => { if (a === app) await asks.revised!(ask); } } : {}),
    ...(asks.closed ? { closed: async (a, ask) => { if (a === app) await asks.closed!(ask); } } : {}),
  }));
  const view = inst.view?.bind(inst);
  if (view) undo.push(addViewSink(async (a, v) => a === app && (await view(v))));
  const owner = inst.owner?.bind(inst);
  if (owner) undo.push(registerChannelOwner(app, inst.id, async () => await owner() ?? ""));
  return undo;
}

function detach(app: App, entry: Entry) {
  const table = tables.get(app);
  if (table?.get(entry.inst.id) !== entry) return;
  table.delete(entry.inst.id);
  if (!table.size) tables.delete(app);
  for (const u of entry.undo) u();
}

/** A channel module's start() registers its instance; the returned function takes it and its five registrations out (calling it again does nothing). */
export function registerChannel(app: App, inst: ChannelInstance): () => void {
  const table = tables.get(app) ?? new Map<string, Entry>();
  if (table.has(inst.id)) throw new Error(`已经有渠道 ${inst.id}`);
  tables.set(app, table);
  const entry: Entry = { inst, undo: [] };
  table.set(inst.id, entry);
  entry.undo = attach(app, inst);
  return () => detach(app, entry);
}

/**
 * Tests: take every instance of every App out and get a function that puts them back as they were (the
 * functions registerChannel returned keep working after that).
 */
export function clearChannels(): () => void {
  const saved = [...tables].flatMap(([app, table]) => [...table.values()].map((entry) => ({ app, entry })));
  for (const { app, entry } of saved) detach(app, entry);
  return () => {
    for (const { app, entry } of saved) {
      const table = tables.get(app) ?? new Map<string, Entry>();
      if (table.has(entry.inst.id)) continue;
      tables.set(app, table);
      table.set(entry.inst.id, entry);
      entry.undo = attach(app, entry.inst);
    }
  };
}

export function channelOf(app: App, id: string): ChannelInstance | null {
  return tables.get(app)?.get(id)?.inst ?? null;
}

/** In the order they were registered. */
export function channelList(app: App): ChannelInstance[] {
  return [...(tables.get(app)?.values() ?? [])].map((e) => e.inst);
}

/** Post Markdown to an address: citations made usable outside omem (not for `plain`), split to the instance's length. Null when the instance is not registered. */
export async function sendTo(app: App, to: ChatAddress, markdown: string, meta: SendMeta = {}): Promise<SentRef | null> {
  const inst = channelOf(app, to.channel);
  if (!inst) return null;
  const text = meta.plain ? markdown : await resolveCitations(app, markdown, { runId: meta.runId, chatId: to.chatId });
  return post(app, inst, to, text, meta);
}

/**
 * A send that must arrive: the text goes as written (the caller resolves citations; without `plain` it is still
 * Markdown, a card on Feishu), split to the instance's length; throws the channel's own error when it is not registered.
 */
export async function deliverTo(app: App, to: ChatAddress, text: string, meta: SendMeta = {}): Promise<SentRef | null> {
  const inst = channelOf(app, to.channel);
  if (!inst) throw unreachableChannel(to.channel);
  return post(app, inst, to, text, meta);
}

/** Where a user can be reached: the `prefer` instance first, then the first in registration order that knows them. */
export async function reach(app: App, userId: string, prefer?: string): Promise<ChatAddress | null> {
  const first = prefer ? await channelOf(app, prefer)?.direct(userId) : null;
  if (first) return first;
  for (const inst of channelList(app)) {
    const to = await inst.direct(userId);
    if (to) return to;
  }
  return null;
}

/**
 * A simple channel's incoming message (the path plugin channels take): who sent it → a hint to bind an
 * owner, for a stranger's private message while none is bound → a module's claim on a reply under its own
 * message → the turn → its answer back to the chat. The adapter picks the space and the context; they go
 * to the turn as they are.
 */
export async function receiveMessage(app: App, inst: ChannelInstance, m: InboundMessage): Promise<void> {
  const to = m.address;
  const group = to.kind === "group";
  if (!live(app, inst) || (!m.text && !m.allowEmptyText) || (group && !m.addressed)) return;
  const userId = await resolveIdentity(app, inst.id, m.senderId);
  if (!userId) {
    if (!group && !await inst.owner?.()) await post(app, inst, to, inst.unboundHint?.(m.senderId) ?? `这个机器人还没有绑定主人。请在设置里填主人在这个平台上的 id：${m.senderId}`, {});
    return;
  }
  const parentId = m.quote?.messageId;
  if (parentId) {
    for (const claim of extensions("replyClaims")) {
      if (!(await claim.owns(app, { parentId }))) continue;
      await claim.take(app, { messageId: m.messageId ?? "", parentId, userId, senderName: m.senderName ?? "", text: m.text, images: async () => [] })
        .catch((e: Error) => console.warn(`[omem] 回复没记下：${e.message}`));
      return;
    }
  }
  try {
    const answer = await answerFromChannel(app, {
      channel: inst.id, chatId: to.chatId, topicId: to.topicId, isGroup: group, text: m.text, externalMessageId: m.messageId, userId,
      ...(m.quote ? { quote: m.quote } : {}), ...(m.spaceId ? { spaceId: m.spaceId } : {}), ...(m.context ? { context: m.context } : {}),
    });
    if (answer !== null) {
      const text = answer || (inst.emptyAnswer === undefined ? "（没有回答）" : inst.emptyAnswer);
      if (text !== null) await post(app, inst, to, text, {});
    }
  } catch (e) {
    const text = inst.onTurnError ? inst.onTurnError(e) : `处理失败：${(e as Error).message}`;
    if (text !== null) await post(app, inst, to, text, {});
  }
}
