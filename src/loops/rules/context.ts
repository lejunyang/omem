import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, truncate, localStamp } from "../../core/util.ts";
import type { RuleEvent } from "./types.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { ruleContext } from "./channel-points.ts";
import { readerChats, writtenBy } from "../../kernel/identity/chat-readers.ts";
import { heldMessage } from "../../kernel/base/message-origins.ts";

/**
 * What is being said around an event: the topic it is in, or the chat around it. Rules use it to
 * tell whether the owner is already handling something ("owner-engaged"), whether someone already
 * answered ("answered"), and give the model and the agent the discussion to read.
 *
 * Messages come from what is stored (the bot's real-time messages and the owner's capture), plus a
 * fresh read-only lark-cli listing so a chat captured every ten minutes is still current.
 */
export type Said = { id: string; at: number; who: string; kind: "owner" | "bot" | "user"; text: string; parentId: string | null; topicId: string | null };

let cliOverride: ((chatId: string, topicId: string | null, sinceMs: number) => Promise<Said[]>) | null = null;
export function setDiscussionForTests(fn: typeof cliOverride) {
  cliOverride = fn;
}

type StoredMessage = { message_id: string; create_ms: number; sender_name: string; sender_kind: string; sender_id: string | null; content: string; parent_id: string | null; thread_id: string | null };
export function storedSaid(r: StoredMessage): Said {
  return { id: r.message_id, at: r.create_ms, who: r.sender_name || "?", kind: r.sender_kind === "owner" ? "owner" : r.sender_kind === "app" ? "bot" : "user", text: r.content, parentId: r.parent_id, topicId: r.thread_id };
}

async function fromStore(app: App, chatId: string, topicId: string | null, sinceMs: number, said = storedSaid): Promise<Said[]> {
  const rows = await all<StoredMessage>(
    app.db,
    `select message_id, create_ms, sender_name, sender_kind, sender_id, content, parent_id, thread_id from lark_messages where chat_id = ? and ${topicId ? "thread_id = ?" : "create_ms >= ?"} and sender_kind != 'system' and ${heldMessage("lark_messages")} order by create_ms desc limit 80`,
    chatId,
    topicId ?? sinceMs,
  );
  return rows.map(said);
}

/** What is stored of it as one person may read it: from when they joined, their own messages marked 本人. */
async function theirDiscussion(app: App, userId: string, chatId: string, topicId: string | null, sinceMs: number) {
  const joined = (await readerChats(app, userId)).get(chatId) ?? 0, wrote = await writtenBy(app, userId);
  return (await fromStore(app, chatId, topicId, sinceMs, (r) => ({ ...storedSaid(r), ...(r.sender_kind === "app" ? {} : { kind: wrote.is(r) ? "owner" as const : "user" as const }) })))
    .filter((m) => m.at >= joined).sort((a, b) => a.at - b.at);
}

/** The discussion an event is part of, oldest first: its topic, or the chat from `sinceMs` on. `userId`: for that person's own rule. */
export async function discussion(app: App, e: RuleEvent, opts: { sinceMs?: number; userId?: string } = {}): Promise<Said[]> {
  if (!e.chat || !e.message) return [];
  const topicId = e.message.topicId ?? null;
  const at = Date.parse(e.at) || Date.now();
  const sinceMs = opts.sinceMs ?? at - 30 * 60_000;
  if (opts.userId) return theirDiscussion(app, opts.userId, e.chat.id, topicId, sinceMs);
  const byId = new Map<string, Said>();
  for (const m of await fromStore(app, e.chat.id, topicId, sinceMs)) byId.set(m.id, m);
  try {
    const { userId } = await hostAccount(app);
    const identity = { userId, loginUserId: userId, decisionUserId: userId };
    const fresh = cliOverride ? await cliOverride(e.chat.id, topicId, sinceMs)
      : await ruleContext("lark")?.discussion(app, identity, e.chat.id, topicId, sinceMs) ?? [];
    for (const m of fresh) byId.set(m.id, m);
  } catch {
    // lark-cli unavailable or the owner left the chat: what is stored has to do.
  }
  return [...byId.values()].filter((m) => topicId || m.at >= sinceMs).sort((a, b) => a.at - b.at);
}

/**
 * Whether the owner is already on it, and whether someone already answered the triggering message.
 * owner-engaged: the owner spoke in the topic, or in the chat within half an hour before the event or
 * any time since. answered: in the topic someone other than the sender and bots spoke after it; outside
 * a topic someone replied to it.
 */
export function engagement(e: RuleEvent, said: Said[]) {
  const at = Date.parse(e.at) || Date.now();
  const inTopic = !!e.message?.topicId;
  const ownerEngaged = said.some((m) => m.kind === "owner" && m.id !== e.message?.id && (inTopic || m.at >= at - 30 * 60_000));
  const answered = said.some(
    (m) => m.id !== e.message?.id && m.kind !== "bot" && m.at >= at && m.who !== e.sender?.name && (inTopic || m.parentId === e.message?.id),
  );
  return { ownerEngaged, answered };
}

/** The discussion as lines for the model to read (newest last), the triggering message marked. */
export function discussionText(e: RuleEvent, said: Said[], max = 30, timeZone?: string) {
  if (!said.length) return "";
  const fmt = (ms: number) => localStamp(ms, timeZone, { short: true });
  return said
    .slice(-max)
    .map((m) => `${m.id === e.message?.id ? "→ " : ""}[${fmt(m.at)}] ${m.who}${m.kind === "owner" ? "（本人）" : m.kind === "bot" ? "（机器人）" : ""}: ${truncate(m.text.replace(/\s+/g, " "), 400)} (${m.id})`)
    .join("\n");
}

// ---- topics a silent agent spoke in ---------------------------------------------------------

/**
 * A rule's agent working silently that did post in a topic (an answer, or a question to someone)
 * follows that topic for a day: new messages there go back to it, not through the rule's
 * conditions again, until the owner steps in.
 */
export type Followed = { ruleId: string; runId: string; spec: string; chatId: string; topicId: string; until: string };
const followKey = (chatId: string, topicId: string) => `rule_follow:${chatId}#${topicId}`;

export async function followTopic(app: App, f: Omit<Followed, "until">) {
  const until = new Date(Date.now() + 24 * 3600_000).toISOString();
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", followKey(f.chatId, f.topicId), JSON.stringify({ ...f, until }));
}

export async function followedTopic(app: App, chatId: string, topicId: string | null | undefined): Promise<Followed | null> {
  if (!topicId) return null;
  const f = json<Followed | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", followKey(chatId, topicId)))?.value, null);
  if (!f) return null;
  if (f.until < new Date().toISOString()) {
    await unfollowTopic(app, chatId, topicId);
    return null;
  }
  return f;
}

export async function unfollowTopic(app: App, chatId: string, topicId: string) {
  await run(app.db, "delete from kv where key = ?", followKey(chatId, topicId));
}
