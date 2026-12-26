import type { App } from "../../core/app.ts";
import { all, one, stmt } from "../../core/db.ts";
import { findUser, OWNER } from "../../core/users.ts";
import { isOwner } from "./permissions.ts";
import { storedChannelSemantics } from "../channels/stored-semantics.ts";
import { spacesWithCapability } from "./capabilities.ts";
import { askFeishuAbout } from "./visibility.ts";

/**
 * Feishu material read beyond the space it is filed in (docs/v2/kernel/multi-user.md “按飞书权限放开”): what
 * someone can see in Feishu they can find in omem, though it is stored once, in one space.
 *
 * - A chat: they are in it. Its images and files go with it (`chatAttachments`). A group's members as Feishu last listed them (`lark_chat_members`, kept up
 *   by auth/lark-readers-sync.ts; leaving the group drops them at the next listing). A private chat, or
 *   a group not listed yet or that could not be listed: they spoke in it. All of it, unless their own
 *   connection told where their history starts (`since_ms`).
 * - A document: Feishu lets the whole company read it by link (`lark_doc_public.open`, for anyone with
 *   a Feishu identity here), or answered “may view” when asked as them (`source_access`). An answer
 *   stays until the next check replaces it. A document linked in one of their chats and never asked
 *   about is shown by title until it is (read asks).
 *
 * Never a source the owner restricted or its person keeps 仅私下, never for the owner (who reads everything) or a disabled or
 * pending account. Derived material (Wiki, memories, notes) follows its own space as before.
 */
const CACHE_MS = 30_000;
const DAY_MS = 86400_000;

/** chat id → the time their history there starts (null: all of it). */
type Chats = Map<string, number | null>;
type Entry = { at: number; chats: Chats; feishu: boolean; chatSources?: Map<string, number | null>; readable?: Set<string> };
const cache = new WeakMap<App, Map<string, Entry>>();

/**
 * The person's Feishu open_ids: the bot's aliases and the ids lark-cli captured them under (`lark_people`
 * by email, or the row holding one of the bot's aliases; its `user_id` is Feishu's id, not an account here).
 */
export async function openIdsOf(app: App, userId: string, email?: string | null) {
  const ids = (await all<{ id: string }>(app.db, "select external_id id from identities where user_id = ? and channel = 'lark' and external_id like 'ou\\_%' escape '\\'", userId)).map((r) => r.id);
  for (const p of await all<{ cli: string | null; bot: string | null }>(app.db,
    "select cli_open_id cli, bot_open_id bot from lark_people where (email is not null and lower(email) = lower(?)) or bot_open_id in (select value from json_each(?)) or cli_open_id in (select value from json_each(?))",
    email ?? null, JSON.stringify(ids), JSON.stringify(ids)))
    for (const id of [p.cli, p.bot]) if (id) ids.push(id);
  return [...new Set(ids)];
}

/**
 * “This person wrote it” over `lark_messages`. One row serves every copy of a chat, so `sender_kind = 'owner'` there
 * is the installation's owner alone, whoever captured it; anyone else is known by their own ids.
 */
export async function writtenBy(app: App, userId: string): Promise<{ sql: string; args: string[]; is(m: { sender_kind: string; sender_id: string | null }): boolean }> {
  if (await isOwner(app, userId)) return { sql: "sender_kind = 'owner'", args: [], is: (m) => m.sender_kind === "owner" };
  const named = storedChannelSemantics("lark")?.ownerIds(app, userId).extra ?? [];
  const ids = new Set([...await openIdsOf(app, userId, (await findUser(app, userId))?.email), ...named]);
  return { sql: "sender_id in (select value from json_each(?))", args: [JSON.stringify([...ids])], is: (m) => !!m.sender_id && ids.has(m.sender_id) };
}

/** This person wrote in the same topic (both sides naming one) or chat after that moment, as captured. */
export async function wroteSince(app: App, userId: string, at: { chatId: string; topicId: string | null; atMs: number }) {
  const theirs = await writtenBy(app, userId);
  return !!await one(app.db, `select 1 from lark_messages where chat_id = ? and ${theirs.sql} and create_ms > ? and msg_type != 'system' and (thread_id is null or ? is null or thread_id = ?) limit 1`,
    at.chatId, ...theirs.args, at.atMs, at.topicId, at.topicId);
}

/** One of these lines of a chat is their own, or names them. */
export async function theirsOrNamed(app: App, userId: string, at: { sourceId: string; from: number; to: number }) {
  const theirs = await writtenBy(app, userId), ids = await openIdsOf(app, userId);
  const named = [`(${theirs.sql})`, ...ids.map(() => "m.mentions like ?")].join(" or ");
  const args = [at.sourceId, at.from, at.to, ...theirs.args, ...ids.map((id) => `%"${id}"%`)];
  return !!await one(app.db, `select 1 from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? and l.line between ? and ? and (${named})
    union all select 1 from lark_messages m where m.source_id = ? and m.line between ? and ? and (${named}) limit 1`, ...args, ...args);
}

async function entry(app: App, userId: string, fresh = false): Promise<Entry | null> {
  if (userId === OWNER) return null;
  let byUser = cache.get(app);
  if (!byUser) cache.set(app, (byUser = new Map()));
  const hit = byUser.get(userId);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit;
  const u = await findUser(app, userId);
  const chats: Chats = new Map();
  const ids = u && !u.disabledAt && u.status === "active" ? await openIdsOf(app, userId, u.email) : [];
  if (ids.length) {
    for (const r of await all<{ chat_id: string; since_ms: number | null }>(app.db, "select chat_id, since_ms from lark_chat_members where user_id = ?", userId)) chats.set(r.chat_id, r.since_ms);
    // Where Feishu gave no member list (private chats, groups not listed yet or not listable): having spoken there.
    const spoke = await all<{ chat_id: string }>(app.db,
      `select distinct m.chat_id from lark_messages m where m.sender_id in (select value from json_each(?))
         and not exists(select 1 from lark_chat_member_sync y where y.chat_id = m.chat_id and y.ok = 1)`, JSON.stringify(ids));
    for (const r of spoke) if (!chats.has(r.chat_id)) chats.set(r.chat_id, null);
  }
  const e: Entry = { at: Date.now(), chats, feishu: ids.length > 0 };
  byUser.set(userId, e);
  return e;
}

/** The chats this person is in, each with where their history starts (null: all of it). */
export async function readerChats(app: App, userId: string, opts?: { fresh?: boolean }): Promise<Chats> {
  return (await entry(app, userId, opts?.fresh))?.chats ?? new Map();
}

/** Forget what was worked out (tests; a sync or a new message changes it within the cache time anyway). */
export function forgetReaders(app: App) {
  cache.delete(app);
  lists.delete(app);
}

const readableOf = async (app: App, userId: string, e: Entry) => (e.readable ??= new Set(await spacesWithCapability(app, userId, "sources.view") ?? []));

/** Copies of their chats in spaces they cannot read, each with where their history starts. */
async function readerChatSources(app: App, userId: string): Promise<Map<string, number | null>> {
  const e = await entry(app, userId);
  if (!e) return new Map();
  if (e.chatSources) return e.chatSources;
  const out = new Map<string, number | null>();
  if (e.chats.size) {
    const readable = await readableOf(app, userId, e);
    const rows = await all<{ id: string; space_id: string; origin_key: string }>(app.db,
      `select id, space_id, origin_key from sources where origin_key in (select value from json_each(?))
         and kind = 'chat' and deleted_at is null and visibility not in ('restricted','private')`,
      JSON.stringify([...e.chats.keys()].map((c) => `lark:chat:${c}`)));
    for (const r of rows) if (!readable.has(r.space_id)) out.set(r.id, e.chats.get(r.origin_key.slice("lark:chat:".length)) ?? null);
    for (const [id, since] of await chatAttachments(app, e.chats, readable)) out.set(id, since);
  }
  return (e.chatSources = out);
}

/**
 * Images and files sent in their chats, filed where they cannot read: read like the chat. Each is a
 * source at `lark:<chat>/…` (lark-bot.ts saveResource, channels/lark-message-files.ts), wherever it
 * was archived to since. Read whole (null) when they see the whole chat; otherwise only when its
 * message (`om_…` in the address, or the message row naming it) is from their start on.
 */
async function chatAttachments(app: App, chats: Chats, readable: Set<string>): Promise<Map<string, null>> {
  const out = new Map<string, null>();
  // A range on the indexed address: every `lark:<chat>/…` ('0' sorts right after '/').
  const files = stmt(app.db, `select id, space_id, uri from sources where uri > ? and uri < ? and kind != 'chat' and deleted_at is null and visibility not in ('restricted','private')`);
  const sent = stmt(app.db, "select create_ms from lark_messages where message_id = ?");
  const naming = stmt(app.db, "select m.create_ms from lark_messages m, json_each(m.resources) r where m.chat_id = ? and json_extract(r.value, '$.sourceId') = ? limit 1");
  for (const [chat, since] of chats) {
    for (const r of await files.all(`lark:${chat}/`, `lark:${chat}0`) as { id: string; space_id: string; uri: string }[]) {
      if (readable.has(r.space_id)) continue;
      if (since != null) {
        const messageId = /^lark:[^/]+\/(om_[\w-]+)/.exec(r.uri)?.[1];
        const at = ((messageId ? await sent.get(messageId) : undefined) ?? await naming.get(chat, r.id)) as { create_ms: number } | undefined;
        if (!at || at.create_ms < since) continue;
      }
      out.set(r.id, null);
    }
  }
  return out;
}

/** A document this can apply to at all: one of Feishu's, not kept from others by the owner or its person. */
const READER_DOC = "s.kind = 'doc' and s.deleted_at is null and s.visibility not in ('restricted','private') and coalesce(json_extract(s.meta, '$.documentId'), '') != ''";

/**
 * One document filed where they cannot read: true when Feishu lets them read it, "check" when it is linked in one of
 * their chats and Feishu was not asked yet. Looked up by its id: the list of all they may read is tens of
 * thousands long, and working it out for each check held the service for minutes a day.
 */
async function readerDoc(app: App, userId: string, sourceId: string): Promise<true | "check" | null> {
  const e = await entry(app, userId);
  if (!e?.feishu) return null;
  const d = await one<{ space_id: string; origin_key: string | null; open: number; answer: number | null }>(app.db,
    `select s.space_id, s.origin_key,
        (select count(*) from lark_doc_public p where p.token = json_extract(s.meta, '$.documentId') and p.open = 1) open,
        (select a.allowed from source_access a where a.source_id = s.id and a.user_id = ?) answer
       from sources s where s.id = ? and ${READER_DOC}`, userId, sourceId);
  if (!d || (await readableOf(app, userId, e)).has(d.space_id)) return null;
  if (d.open || d.answer === 1) return true;
  if (d.answer !== null || !d.origin_key?.startsWith("lark:doc:")) return null;
  const linked = await all<{ chat_id: string }>(app.db, "select distinct chat_id from lark_doc_links where token = ?", d.origin_key.slice("lark:doc:".length));
  return linked.some((k) => e.chats.has(k.chat_id)) ? "check" : null;
}

/** Reads rows away from the main thread (context/search/read-process.ts), given by the caller: the kernel does not import it. */
export type RowReader = <T>(sql: string, params: (string | number | null)[]) => Promise<T[]>;
type DocRow = { id: string; space_id: string };
/** The documents of readerDoc as a list, for search. Each hit is checked again on its own, so an older list shows nothing it should not. */
const LIST_MS = 5 * 60_000;
/** How long a search waits for a list not read yet; it goes on being read for the next one. */
const LIST_WAIT_MS = 5_000;
const lists = new WeakMap<App, Map<string, { at: number; rows: Promise<DocRow[]> }>>();

function docList(app: App, userId: string, chats: Chats, read: RowReader) {
  let byUser = lists.get(app);
  if (!byUser) lists.set(app, (byUser = new Map()));
  const hit = byUser.get(userId);
  if (hit && Date.now() - hit.at < LIST_MS) return hit.rows;
  // From what is open, answered or linked, not from every document: SQLite keeps the order of a cross join.
  // `token || ''`: compared with the bare column, the index on the document id is not used.
  const rows = read<DocRow>(
    `select s.id, s.space_id from lark_doc_public p cross join sources s
       where p.open = 1 and p.token != '' and json_extract(s.meta, '$.documentId') = p.token || '' and ${READER_DOC}
     union
     select s.id, s.space_id from source_access a cross join sources s
       where a.user_id = ? and a.allowed = 1 and s.id = a.source_id and ${READER_DOC}
     union
     select s.id, s.space_id from lark_doc_links k cross join sources s
       where k.chat_id in (select value from json_each(?)) and s.origin_key = 'lark:doc:' || k.token and ${READER_DOC}
         and not exists(select 1 from source_access a where a.source_id = s.id and a.user_id = ?)`,
    [userId, JSON.stringify([...chats.keys()]), userId]);
  const kept = { at: Date.now(), rows };
  byUser.set(userId, kept);
  rows.catch(() => { if (byUser.get(userId) === kept) byUser.delete(userId); });
  return rows;
}

/** The lines of a chat copy from this time on (its messages; a line no message is known for stays hidden). */
export async function chatLinesSince(app: App, sourceId: string, sinceMs: number): Promise<Set<number>> {
  return new Set((await all<{ line: number }>(app.db,
    `select l.line from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? and m.create_ms >= ?
     union select line from lark_messages where source_id = ? and line is not null and create_ms >= ?`,
    sourceId, sinceMs, sourceId, sinceMs)).map((r) => r.line));
}

/**
 * What this person may read of a source filed where they cannot read: a chat (`lines` null: all of
 * it), or a document (`allowed` "check": linked in one of their chats, Feishu not asked yet). Null when
 * nothing — including every source they read through their spaces: this is only the extra.
 */
export type ReaderAccess = { kind: "chat"; lines: Set<number> | null } | { kind: "doc"; allowed: true | "check" };
export async function readerAccess(app: App, userId: string, sourceId: string): Promise<ReaderAccess | null> {
  if (userId === OWNER) return null;
  const chats = await readerChatSources(app, userId);
  if (chats.has(sourceId)) {
    const since = chats.get(sourceId);
    if (since == null) return { kind: "chat", lines: null };
    const lines = await chatLinesSince(app, sourceId, since);
    return lines.size ? { kind: "chat", lines } : null;
  }
  const allowed = await readerDoc(app, userId, sourceId);
  return allowed ? { kind: "doc", allowed } : null;
}

/**
 * The same when it is about to be read: a document Feishu was not asked about yet, or whose answer is
 * over a day old (and not open to all), is asked about now; when Feishu gives no answer, the last one holds.
 */
export async function readerAccessNow(app: App, userId: string, sourceId: string): Promise<ReaderAccess | null> {
  const a = await readerAccess(app, userId, sourceId);
  if (a?.kind !== "doc") return a;
  const last = (await one<{ checked_at: string }>(app.db, "select checked_at from source_access where source_id = ? and user_id = ?", sourceId, userId))?.checked_at;
  const open = !!await one(app.db, "select 1 from sources s join lark_doc_public p on p.token = json_extract(s.meta, '$.documentId') and p.open = 1 where s.id = ?", sourceId);
  if (a.allowed === true && (open || (last && Date.now() - Date.parse(last) < DAY_MS))) return a;
  const asked = Date.now();
  const allowed = await askFeishuAbout(app, userId, sourceId);
  forgetReaders(app);
  if (allowed) return { kind: "doc", allowed: true };
  const answered = (await one<{ checked_at: string }>(app.db, "select checked_at from source_access where source_id = ? and user_id = ?", sourceId, userId))?.checked_at;
  return !answered || Date.parse(answered) < asked - 1000 ? (a.allowed === true ? a : null) : null;
}

/**
 * Every source this person may read this way, and their spaces: where a search looks. Ask readerAccess about each hit.
 * `complete` false: the documents could not be read in time, only the chats are in.
 */
export async function readerSources(app: App, userId: string, read: RowReader, waitMs = LIST_WAIT_MS): Promise<{ ids: string[]; spaces: string[]; complete: boolean }> {
  const e = await entry(app, userId);
  if (!e?.feishu) return { ids: [], spaces: [], complete: true };
  let timer: NodeJS.Timeout | undefined;
  const docs = await Promise.race([
    docList(app, userId, e.chats, read).catch((error) => { console.warn("[omem] 没列出这位成员在飞书里能读的文档，这次搜索不含它们：", (error as Error).message); return null; }),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
  ]).finally(() => clearTimeout(timer));
  const chats = [...(await readerChatSources(app, userId)).keys()], readable = await readableOf(app, userId, e);
  const outside = (docs ?? []).filter((r) => !readable.has(r.space_id));
  const spaces = new Set(outside.map((r) => r.space_id));
  if (chats.length) for (const r of await all<{ s: string }>(app.db, "select distinct space_id s from sources where id in (select value from json_each(?))", JSON.stringify(chats))) spaces.add(r.s);
  return { ids: [...new Set([...chats, ...outside.map((r) => r.id)])], spaces: [...spaces], complete: docs !== null };
}

/** Lines `from`-`to` all inside what they may read (a document they may read: always). */
export function readerSeesLines(a: ReaderAccess, from?: number, to?: number) {
  if (a.kind !== "chat") return a.allowed === true;
  if (!a.lines || from === undefined) return true;
  for (let n = from; n <= (to ?? from); n++) if (!a.lines.has(n)) return false;
  return true;
}

/** A conversation with the assistant held in one of their chats (its chat id before any `#topic`). */
export async function readerConversation(app: App, userId: string, conversationId: string) {
  if (userId === OWNER) return false;
  const c = await one<{ channel: string; external_id: string | null }>(app.db, "select channel, external_id from conversations where id = ?", conversationId);
  return !!c?.external_id && c.channel === "lark" && (await readerChats(app, userId)).has(c.external_id.split("#")[0]!);
}
