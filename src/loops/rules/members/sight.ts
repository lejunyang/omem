import { seqFilter, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { findUser } from "../../../core/users.ts";
import { captureRoutingOf } from "../../../kernel/channels/points.ts";
import { channelOf } from "../../../kernel/channels/registry.ts";
import { hostCaptureSpace } from "../../../kernel/identity/capture-space.ts";
import { openIdsOf, readerChats, writtenBy } from "../../../kernel/identity/chat-readers.ts";
import { can, canReadRun } from "../../../kernel/identity/permissions.ts";
import { runSubjects, runUser } from "../../../kernel/identity/run-subjects.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import type { RuleEvent } from "../types.ts";
import { readsDoc } from "./personal.ts";

/**
 * What someone's own rule may be about (docs/v2/loops/own-rules.md): an event as this person sees it at this moment, or
 * null when they do not. Asked before the rule looks at anything, and again after every wait; null means it never
 * happened to the rule: no match, no record, no text of it anywhere.
 */
export type Sight = (e: RuleEvent) => Promise<RuleEvent | null>;

const BOT_THERE_MS = 10 * 60_000;
const botThere = new WeakMap<App, Map<string, { at: number; in: boolean }>>();
/** Whether omem's bot is in the group, asked of Feishu at most every ten minutes. No answer counts as no, and is asked again. */
async function botIn(app: App, chatId: string) {
  let known = botThere.get(app);
  if (!known) botThere.set(app, known = new Map());
  const last = known.get(chatId);
  if (last && Date.now() - last.at < BOT_THERE_MS) return last.in;
  const now = await channelOf(app, "lark")?.inChat?.(chatId) ?? null;
  if (now !== null) known.set(chatId, { at: Date.now(), in: now });
  return now === true;
}
export const forgetBotChatsForTests = (app: App) => botThere.delete(app);

/** The owner keeps this chat to themself: their copy is 仅私下 or only for people they chose. */
async function keptByOwner(app: App, userId: string, chatId: string) {
  const uri = captureRoutingOf("lark")?.sourceUri?.(chatId);
  return !!uri && await seqSome(await all<{ id: string }>(app.db, "select id from sources where uri = ? and space_id = ? and visibility in ('private','restricted')", uri, await hostCaptureSpace(app, "lark", chatId)), async (s) => !await sourceVisible(app, userId, s.id));
}

/** One look at what they can see now, for one event; a trial over many messages keeps it for all of them. */
export async function sightOf(app: App, userId: string): Promise<Sight> {
  const person = await findUser(app, userId);
  const ids = new Set(await openIdsOf(app, userId, person?.email));
  const wrote = await writtenBy(app, userId);
  const chats = await readerChats(app, userId, { fresh: true });
  const groups = new Map<string, Promise<boolean>>();
  const open = async (chatId: string, seenByBot: boolean) => {
    const known = groups.get(chatId) ?? Promise.resolve(!await keptByOwner(app, userId, chatId)).then((ok) => ok && (seenByBot || botIn(app, chatId)));
    groups.set(chatId, known);
    return known;
  };
  const item = (id: string) => can(app, userId, "items.view", { kind: "item", id });

  /** “本人” in the event is the instance's owner; in their rule it is them. */
  const sender = (s: RuleEvent["sender"]): RuleEvent["sender"] => s && s.kind !== "bot"
    ? { ...s, kind: s.id && wrote.is({ sender_kind: s.kind, sender_id: s.id }) ? "owner" : "user" } : s;

  async function message(e: RuleEvent) {
    const { chat, message: m } = e;
    if (!m || chat?.kind !== "group" || !chats.has(chat.id)) return null;
    const since = chats.get(chat.id);
    if (since != null && Date.parse(e.at) < since) return null;
    if (!await open(chat.id, e.via === "bot")) return null;
    return { ...e, sender: sender(e.sender), message: { ...m, mentionsOwner: !!m.mentions?.some((id) => ids.has(id)) } };
  }

  async function doc(e: RuleEvent) {
    if (!e.doc?.sourceId || !await readsDoc(app, userId, e.doc.sourceId)) return null;
    const { space, ...rest } = e.doc, c = e.change;
    return {
      ...e, doc: { ...rest, ...(space && await can(app, userId, "space.read", space) ? { space } : {}) },
      ...(c ? { change: { ...c, mentionsOwner: !!person && c.mentions.includes(person.name),
        byOwner: c.editorId ? !c.editor?.includes("、") && ids.has(c.editorId) : undefined } } : {}),
    };
  }

  async function object(e: RuleEvent) {
    const items = await seqFilter(e.object!.items, (i) => item(i.id));
    return items.length ? { ...e, object: { ...e.object!, items, space: items[0].space } } : null;
  }

  async function omem(e: RuleEvent) {
    const { runId, item: about, ...o } = e.omem!;
    const linked = about && await item(about.id) ? { item: about } : {};
    if (/^(run|review|code)\./.test(o.type)) {
      const run = await runSubjects(app, o.id);
      return run.beneficiaryId === userId && run.identityId === userId && await runUser(app, o.id) === userId && await canReadRun(app, userId, o.id)
        ? { ...e, omem: { ...o, runId, ...linked } } : null;
    }
    // What a run did to an item is told, not the run: it may be someone else's.
    if (o.type.startsWith("metric.")) return o.space && await can(app, userId, "metrics.view", o.space) ? { ...e, omem: { ...o, ...linked } } : null;
    return "item" in linked ? { ...e, omem: { ...o, ...linked } } : null;
  }

  return async (e) => {
    switch (e.kind) {
      case "message": return message(e);
      case "doc": return doc(e);
      case "object": return object(e);
      case "omem": return omem(e);
      case "schedule": return e;
      default: return null;
    }
  };
}
