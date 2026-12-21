import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { extensions, type ExtensionPoints } from "../../kernel/modules/extension-points.ts";
import type { ChannelEvent } from "../../kernel/channels/events.ts";
import { situationChats } from "./channel-points.ts";
import { DEFAULT_WINDOW_MINUTES } from "./limits.ts";

type ListenContext = NonNullable<ReturnType<ExtensionPoints["watchContexts"]["getContext"]>>;
type Signal = Pick<ChannelEvent, "at" | "message" | "chat" | "sender"> & { kind: string };
type Address = {
  id: string; topicId?: string | null; parentId?: string | null; rootId?: string | null;
  mentions?: string[]; mentionsOwner: boolean; mentionsBot: boolean; botWillAnswer?: boolean;
};

export const broadcast = (id: string) => ["all", "@all", "@_all"].includes(id);
export function recipients(m: Pick<Address, "mentions">) {
  return [...new Set((m.mentions ?? []).filter(id => typeof id === "string" && id && !broadcast(id)))];
}

// Don't change monitoring-only rules, explicit delegation, or the operator's instruction to
// handle other people's questions too. Only automatic starts in chat-keyed groups are affected.
function personalReply(c: ListenContext) {
  const k = c.knobs;
  return c.kind === "situation" && k.instanceKey === "chat" && !k.forMember && k.othersAsks !== "handle" &&
    (k.firstLook || k.reply === "draft" || k.reply === "auto");
}

export function markSeen(app: App, contextId: string, key: string, instanceId: string | null, at: string) {
  return run(app.db, "insert or ignore into situation_seen(context_id,key,instance_id,at) values(?,?,?,?)", contextId, key, instanceId, at).changes;
}

function threadKey(chat: string, topic: string) {
  return "other:topic:" + JSON.stringify([chat, topic]);
}
function messageKey(chat: string, id: string) {
  return "other:message:" + JSON.stringify([chat, id]);
}

function keep(app: App, context: string, key: string, at: string) {
  if (!markSeen(app, context, key, null, at))
    run(app.db, "update situation_seen set at=? where context_id=? and key=? and at<?", at, context, key, at);
}

/** A root can be addressed before the channel has assigned a topic id. When it does,
 * remember the original handoff time. A takeover overrides even a quote of the old root. */
function handedOffAt(app: App, c: ListenContext, chat: string, m: Address, at: number) {
  const since = at - (c.knobs.windowMinutes ?? DEFAULT_WINDOW_MINUTES) * 60_000;
  const seen = (key: string) => {
    const t = one<{ at: string }>(app.db, "select at from situation_seen where context_id=? and key=?", c.id, key);
    return t && Date.parse(t.at) >= since && Date.parse(t.at) <= at ? t.at : undefined;
  };
  if (m.topicId) {
    const topic = threadKey(chat, m.topicId);
    const held = seen(topic);
    if (held || seen("taken:" + topic)) return held;
  }
  if (m.parentId) {
    const parent = seen(messageKey(chat, m.parentId));
    if (parent) return parent;
  }
  const root = m.rootId || (m.topicId && situationChats("lark")?.firstInTopic?.(app, chat, m.topicId, since, at));
  return root && root !== m.id ? seen(messageKey(chat, root)) : undefined;
}

/** Preview is read-only. Only a matched rule records a handoff. Never defer an entire group
 * because a different thread has an addressee, or renew a topic's deadline for a bare reply. */
export function leaveToOthers(app: App, c: ListenContext, e: Signal, remember = false) {
  const m = e.message;
  if (!personalReply(c) || e.kind !== "message" || !m || e.chat?.kind !== "group" || e.sender?.kind === "bot") return false;
  const chat = e.chat.id, at = Date.parse(e.at);
  const topic = m.topicId && threadKey(chat, m.topicId);
  if (m.mentionsOwner || m.mentionsBot || m.botWillAnswer || e.sender?.kind === "owner") {
    if (remember && topic) {
      run(app.db, "delete from situation_seen where context_id=? and key=? and at<=?", c.id, topic, e.at);
      keep(app, c.id, "taken:" + topic, e.at);
    }
    return false;
  }
  const explicit = recipients(m).length > 0;
  if (!explicit && c.knobs.teamFirstLook && m.mentions?.length) return true;
  const since = explicit ? e.at : handedOffAt(app, c, chat, m, at);
  if (!since) return false;
  if (remember) {
    if (topic) keep(app, c.id, topic, since);
    if (!topic || explicit) keep(app, c.id, messageKey(chat, m.id), since);
  }
  return true;
}

/** Older cards and already queued runs predate the route check. Check their original
 * message too, without network calls or guessing an identity from display names. */
export function otherTarget(app: App, contextId: string, chatId: string, messageId: string) {
  const c = extensions("watchContexts")[0]?.getContext(app, contextId);
  if (!c || !personalReply(c)) return false;
  if (one(app.db, "select 1 from situation_seen where context_id=? and key=?", c.id, messageKey(chatId, messageId))) return true;
  const m = situationChats("lark")?.audience?.(app, chatId, messageId);
  if (!m || m.mentionsOwner || m.mentionsBot || m.fromOwner) return false;
  return recipients(m).length > 0 || !!handedOffAt(app, c, chatId, { ...m, id: messageId }, m.at);
}
