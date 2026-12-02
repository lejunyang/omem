import type { App } from "../core/app.ts";
import { all, one } from "../core/db.ts";
import { findUser, OWNER } from "../core/users.ts";
import { can } from "./permissions.ts";
import { askFeishuAbout } from "./visibility.ts";

/**
 * Feishu material read beyond the space it is filed in (docs/v2/multi-user.md “按飞书权限放开”).
 *
 * A group chat is filed in one space, often the owner's own, yet everyone in the group sees it in
 * Feishu. A member who spoke in a group within the last READER_DAYS days (their own messages in
 * `lark_messages` are the evidence) may read its captured copies from their first message there on:
 * whether the group showed them what came before is not known, so that stays hidden. Documents
 * linked in the group after that point are readable when Feishu says they may view them (asked with
 * their own connection, kept a day, as for `lark-access` documents).
 *
 * Only groups: a private chat stays with the space it is in. Never a source the owner restricted,
 * never for the owner (who reads everything) or a disabled or pending account.
 */
export const READER_DAYS = 30;
const CACHE_MS = 30_000;
const DAY_MS = 86400_000;

type Chats = Map<string, number>;
type Entry = { at: number; chats: Chats; chatSources?: Map<string, number>; docSources?: Set<string> };
const cache = new WeakMap<App, Map<string, Entry>>();
const entry = (app: App, userId: string) => (readerChats(app, userId), cache.get(app)!.get(userId)!);

/** The person's Feishu open_ids: the bot's aliases and the ids lark-cli captured them under. */
function openIds(app: App, userId: string, email: string | null) {
  const ids = all<{ id: string }>(app.db, "select external_id id from identities where user_id = ? and channel = 'lark' and external_id like 'ou\\_%' escape '\\'", userId).map((r) => r.id);
  if (email) {
    const p = one<{ cli: string | null; bot: string | null }>(app.db, "select cli_open_id cli, bot_open_id bot from lark_people where email = ?", email);
    for (const id of [p?.cli, p?.bot]) if (id) ids.push(id);
  }
  return [...new Set(ids)];
}

/** A group (or topic group): so marked by a capture, or, never marked either way, three or more people spoke in it. */
export function isGroupChat(app: App, chatId: string) {
  const modes = new Set([
    ...all<{ m: string }>(app.db, "select chat_mode m from lark_cursors where chat_id = ? and chat_mode != ''", chatId).map((r) => r.m),
    ...all<{ m: string | null }>(app.db, "select distinct json_extract(meta, '$.chatMode') m from sources where origin_key = ?", `lark:chat:${chatId}`).flatMap((r) => (r.m ? [r.m] : [])),
  ]);
  if (modes.size) return [...modes].every((m) => m === "group" || m === "topic");
  return (one<{ n: number }>(app.db, "select count(distinct sender_id) n from lark_messages where chat_id = ? and sender_kind in ('user', 'owner')", chatId)?.n ?? 0) >= 3;
}

/** The groups this person is in, each with the time of their first message there (what they may read from). */
export function readerChats(app: App, userId: string): Chats {
  if (userId === OWNER) return new Map();
  let byUser = cache.get(app);
  if (!byUser) cache.set(app, (byUser = new Map()));
  const hit = byUser.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.chats;
  const u = findUser(app, userId);
  const chats: Chats = new Map();
  const ids = u && !u.disabledAt && u.status === "active" ? openIds(app, userId, u.email) : [];
  if (ids.length) {
    const rows = all<{ chat_id: string; since: number; seen: number }>(app.db,
      "select chat_id, min(create_ms) since, max(create_ms) seen from lark_messages where sender_id in (select value from json_each(?)) group by chat_id",
      JSON.stringify(ids));
    const fresh = Date.now() - READER_DAYS * DAY_MS;
    for (const r of rows) if (r.seen >= fresh && isGroupChat(app, r.chat_id)) chats.set(r.chat_id, r.since);
  }
  byUser.set(userId, { at: Date.now(), chats });
  return chats;
}

/** Forget what was worked out (tests; a new message changes it within the cache time anyway). */
export function forgetReaders(app: App) {
  cache.delete(app);
}

type Row = { id: string; space_id: string; kind: string; origin_key: string | null };

/** Copies of their groups' chats in spaces they cannot read, each with the time they may read from. */
function readerChatSources(app: App, userId: string): Map<string, number> {
  const e = entry(app, userId);
  return (e.chatSources ??= chatSourcesOf(app, userId, e.chats));
}
function chatSourcesOf(app: App, userId: string, chats: Chats): Map<string, number> {
  if (!chats.size) return new Map();
  const rows = all<Row>(app.db,
    `select id, space_id, kind, origin_key from sources where origin_key in (select value from json_each(?))
       and kind = 'chat' and deleted_at is null and visibility != 'restricted'`,
    JSON.stringify([...chats.keys()].map((c) => `lark:chat:${c}`)));
  const out = new Map<string, number>();
  for (const r of rows) if (!can(app, userId, "sources.view", r.space_id)) out.set(r.id, chats.get(r.origin_key!.slice("lark:chat:".length))!);
  return out;
}

/** Documents linked in their groups after they could read there, filed in spaces they cannot read. */
function readerDocSources(app: App, userId: string): Set<string> {
  const e = entry(app, userId);
  return (e.docSources ??= docSourcesOf(app, userId, e.chats));
}
function docSourcesOf(app: App, userId: string, chats: Chats): Set<string> {
  if (!chats.size) return new Set();
  const rows = all<{ id: string; space_id: string }>(app.db,
    `select distinct s.id, s.space_id from json_each(?) c
       join lark_doc_links k on k.chat_id = json_extract(c.value, '$[0]')
       join lark_messages m on m.message_id = k.message_id and m.create_ms >= json_extract(c.value, '$[1]')
       join sources s on s.origin_key = 'lark:doc:' || k.token
     where s.kind = 'doc' and s.deleted_at is null and s.visibility != 'restricted'
       and coalesce(json_extract(s.meta, '$.documentId'), '') != ''`,
    JSON.stringify([...chats.entries()]));
  return new Set(rows.filter((r) => !can(app, userId, "sources.view", r.space_id)).map((r) => r.id));
}

/** The lines of a chat copy from this time on (its messages; a line no message is known for stays hidden). */
export function chatLinesSince(app: App, sourceId: string, sinceMs: number): Set<number> {
  return new Set(all<{ line: number }>(app.db,
    `select l.line from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? and m.create_ms >= ?
     union select line from lark_messages where source_id = ? and line is not null and create_ms >= ?`,
    sourceId, sinceMs, sourceId, sinceMs).map((r) => r.line));
}

/**
 * What this person may read of a source filed where they cannot read, as one of their groups:
 * a chat's visible lines, or a document's Feishu answer ("check": not asked yet, or a day old).
 * Null when nothing (including every source they read through their spaces: this is only the extra).
 */
export type ReaderAccess = { kind: "chat"; lines: Set<number> } | { kind: "doc"; allowed: boolean | "check" };
export function readerAccess(app: App, userId: string, sourceId: string): ReaderAccess | null {
  if (userId === OWNER) return null;
  const since = readerChatSources(app, userId).get(sourceId);
  if (since !== undefined) {
    const lines = chatLinesSince(app, sourceId, since);
    return lines.size ? { kind: "chat", lines } : null;
  }
  if (!readerDocSources(app, userId).has(sourceId)) return null;
  const c = one<{ allowed: number; checked_at: string }>(app.db, "select allowed, checked_at from source_access where source_id = ? and user_id = ?", sourceId, userId);
  return { kind: "doc", allowed: c && Date.now() - Date.parse(c.checked_at) < DAY_MS ? !!c.allowed : "check" };
}

/** The same, asking Feishu about a document when that is what decides. */
export async function readerAccessNow(app: App, userId: string, sourceId: string): Promise<ReaderAccess | null> {
  const a = readerAccess(app, userId, sourceId);
  if (a?.kind !== "doc" || a.allowed !== "check") return a?.kind === "doc" && !a.allowed ? null : a;
  return (await askFeishuAbout(app, userId, sourceId)) ? { kind: "doc", allowed: true } : null;
}

/** Every source this person may read this way (for search), by space. */
export function readerSources(app: App, userId: string): { ids: string[]; spaces: string[] } {
  if (userId === OWNER) return { ids: [], spaces: [] };
  const ids = [...readerChatSources(app, userId).keys(), ...readerDocSources(app, userId)];
  const spaces = ids.length ? all<{ s: string }>(app.db, "select distinct space_id s from sources where id in (select value from json_each(?))", JSON.stringify(ids)).map((r) => r.s) : [];
  return { ids, spaces };
}

/** A chat hit (lines `from`-`to`) wholly inside what they may read. */
export function readerSeesLines(a: ReaderAccess, from?: number, to?: number) {
  if (a.kind !== "chat") return a.allowed === true;
  if (from === undefined) return true;
  for (let n = from; n <= (to ?? from); n++) if (!a.lines.has(n)) return false;
  return true;
}

/** A conversation with the assistant held in one of their groups (its chat id before any `#topic`). */
export function readerConversation(app: App, userId: string, conversationId: string) {
  if (userId === OWNER) return false;
  const c = one<{ channel: string; external_id: string | null }>(app.db, "select channel, external_id from conversations where id = ?", conversationId);
  return !!c?.external_id && c.channel === "lark" && readerChats(app, userId).has(c.external_id.split("#")[0]!);
}
