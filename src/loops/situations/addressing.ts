import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { extensions, type ExtensionPoints } from "../../kernel/modules/extension-points.ts";
import type { ChannelEvent } from "../../kernel/channels/events.ts";
import { broadcast, situationChats } from "./channel-points.ts";
import { DEFAULT_WINDOW_MINUTES } from "./limits.ts";

type ListenContext = NonNullable<Awaited<ReturnType<ExtensionPoints["watchContexts"]["getContext"]>>>;
type Signal = Pick<ChannelEvent, "at" | "message" | "chat" | "sender"> & { kind: string };
type Address = {
  id: string; senderId?: string | null; topicId?: string | null; parentId?: string | null; rootId?: string | null;
  mentions?: string[]; mentionsOwner: boolean; mentionsBot: boolean; botWillAnswer?: boolean;
};

export function recipients(m: Pick<Address, "mentions">) {
  return [...new Set((m.mentions ?? []).filter(id => typeof id === "string" && id && !broadcast(id)))];
}

// Don't change monitoring-only rules, explicit delegation, or the operator's instruction to
// handle other people's questions too. Only automatic starts in chat-keyed groups are affected.
export function personalReply(c: ListenContext) {
  const k = c.knobs;
  // 先由访客档案答的跟的是整张单子，谁和谁说话都看，不是替本人回。
  return c.kind === "situation" && k.instanceKey === "chat" && !k.guest && !k.forMember && k.othersAsks !== "handle" &&
    (k.firstLook || k.reply === "draft" || k.reply === "auto");
}

export async function markSeen(app: App, contextId: string, key: string, instanceId: string | null, at: string) {
  return (await run(app.db, "insert or ignore into situation_seen(context_id,key,instance_id,at) values(?,?,?,?)", contextId, key, instanceId, at)).changes;
}

function threadKey(chat: string, topic: string) {
  return "other:topic:" + JSON.stringify([chat, topic]);
}
function messageKey(chat: string, id: string) {
  return "other:message:" + JSON.stringify([chat, id]);
}

async function keep(app: App, context: string, key: string, at: string) {
  if (!await markSeen(app, context, key, null, at))
    await run(app.db, "update situation_seen set at=? where context_id=? and key=? and at<?", at, context, key, at);
}

/** Distinguish an unassigned thread from one the owner took over. A topic may be
 * assigned after the opener. Keep the original date when joining up the two.
 * In the main stream nothing links two messages: what someone adds without an @ goes on with the
 * people they were last talking with there. A newcomer's question still has no addressee. */
async function previousAddress(app: App, c: ListenContext, chat: string, m: Address, at: number) {
  if (!Number.isFinite(at)) return undefined;
  const since = at - (c.knobs.windowMinutes ?? DEFAULT_WINDOW_MINUTES) * 60_000;
  const seen = async (key: string) => {
    const t = await one<{ key: string; at: string }>(app.db,
      "select key,at from situation_seen where context_id=? and key in (?,?) and at>=? and at<=? order by at desc,key limit 1",
      c.id, key, "taken:" + key, new Date(since).toISOString(), new Date(at).toISOString());
    return t && { at: t.at, owner: t.key !== key };
  };
  if (m.topicId) {
    const topic = await seen(threadKey(chat, m.topicId));
    if (topic) return topic;
  }
  if (m.parentId) {
    const parent = await seen(messageKey(chat, m.parentId));
    if (parent) return parent;
  }
  const chats = situationChats("lark");
  if (!m.topicId && !m.parentId && !m.rootId) {
    const last = m.senderId ? await chats?.lastExchange?.(app, chat, m.senderId, since, at) : undefined;
    return last && { at: new Date(last.at).toISOString(), owner: last.owner };
  }
  const root = m.rootId || (m.topicId && await chats?.firstInTopic?.(app, chat, m.topicId, since, at));
  return root && root !== m.id ? await seen(messageKey(chat, root)) : undefined;
}

/** Preview is read-only. Only a matched rule records a handoff. Never defer an entire group
 * because a different thread has an addressee, or renew a topic's deadline for a bare reply. */
export async function leaveToOthers(app: App, c: ListenContext, e: Signal, remember = false) {
  const m = e.message;
  if (!personalReply(c) || e.kind !== "message" || !m || e.chat?.kind !== "group" || e.sender?.kind === "bot") return false;
  const chat = e.chat.id, at = Date.parse(e.at);
  const topic = m.topicId && threadKey(chat, m.topicId);
  const direct = m.mentionsOwner || m.mentionsBot || m.botWillAnswer || e.sender?.kind === "owner";
  const explicit = recipients(m).length > 0;
  const team = !!c.knobs.teamFirstLook;
  const broadcastOnly = team && !explicit && !!m.mentions?.length;
  const inherited = direct || explicit || broadcastOnly ? undefined : await previousAddress(app, c, chat, { ...m, senderId: e.sender?.id }, at);
  if (direct || inherited?.owner) {
    if (remember && (direct || team)) {
      const since = inherited?.at ?? e.at;
      if (topic) {
        if (direct) await run(app.db, "delete from situation_seen where context_id=? and key=? and at<=?", c.id, topic, e.at);
        await keep(app, c.id, "taken:" + topic, since);
      }
      if (team && (!topic || direct)) await keep(app, c.id, "taken:" + messageKey(chat, m.id), since);
    }
    return false;
  }
  const since = explicit ? e.at : inherited?.at;
  // With team suggestions enabled an unaddressed question has no recipient.
  // Don't turn it into an owner task or displace an existing topic's addressee.
  if (!since) {
    if (team && remember) await keep(app, c.id, messageKey(chat, m.id), e.at);
    return team;
  }
  if (remember) {
    if (topic) await keep(app, c.id, topic, since);
    if (!topic || explicit) await keep(app, c.id, messageKey(chat, m.id), since);
  }
  return true;
}

/** Older cards and already queued runs predate the route check. Check their original
 * message too, without network calls or guessing an identity from display names. */
export async function otherTarget(app: App, contextId: string, chatId: string, messageId: string) {
  const c = await extensions("watchContexts")[0]?.getContext(app, contextId);
  if (!c || !personalReply(c)) return false;
  if (await one(app.db, "select 1 from situation_seen where context_id=? and key=?", c.id, messageKey(chatId, messageId))) return true;
  const m = await situationChats("lark")?.audience?.(app, chatId, messageId);
  if (!m || m.mentionsOwner || m.mentionsBot || m.fromOwner) return false;
  return recipients(m).length > 0 || (await previousAddress(app, c, chatId, { ...m, id: messageId }, m.at))?.owner === false;
}
