import { seqFilter, seqFind, seqFlatMap, seqReduce } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { activeUser, findUser, listUsers, OWNER } from "../../../core/users.ts";
import { json, now } from "../../../core/util.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import type { GroupPresence } from "../../../kernel/channels/events.ts";
import { getSource, ingestedTo } from "../store.ts";
import { fixedReadingTier } from "./attention.ts";
import { privatelyHeld } from "../../../kernel/identity/visibility/private.ts";

/**
 * A Feishu group several people here capture is kept once per space: the owner's copy, each member's,
 * a team space's (each copy marks its own capturer “（本人）”). Its messages are read by one 整理, not
 * once per copy. Which copy reads a message, by its message id (line numbers differ between copies):
 *
 * - each message is settled once in `chat_reads`: the copy that reads it, and the run that read it
 *   once it has. Every other copy leaves it out and moves its cursor past it;
 * - the copy is the first in this order that has the message and is digested at all: a team space's,
 *   the owner's, then members' in the order their accounts were made. When a lower copy got the
 *   message first and read it, the higher one skips it later; a copy no longer digested gives its
 *   unread messages back;
 * - messages from before the table: a copy whose cursor `ingest_to` passed one had it read already;
 * - a copy that is deleted leaves what it read as read, also for the last copy standing, and what it had not to the next.
 *
 * Private chats, bot chats and chats not known to be groups are never merged; a group only one person
 * captures is read as before.
 */

const MESSAGE_ID = /\((om_[\w-]+)\)\s*$/;

export type Copy = { id: string; spaceId: string; rank: number; user: string | null; /** 仅私下: read for its own person only, never for the other copies. */ private: boolean };

/** The Feishu chat a chat source is a copy of, or null. */
export async function chatOfSource(app: App, sourceId: string): Promise<string | null> {
  const r = await one<{ kind: string; origin_key: string | null }>(app.db, "select kind, origin_key from sources where id = ?", sourceId);
  // Not a month put aside (`…@2026-10`): nothing is appended there.
  return r?.kind === "chat" && /^lark:chat:oc_[\w-]+$/.test(r.origin_key ?? "") ? r.origin_key!.slice("lark:chat:".length) : null;
}

/** Known to be a group (some copy says so, Feishu listed its members, or three or more people spoke) and not a private or bot chat. */
export async function knownGroup(app: App, chatId: string): Promise<boolean> {
  const kinds = await all<{ kind: string | null; mode: string | null }>(app.db,
    "select json_extract(meta, '$.chatKind') kind, json_extract(meta, '$.chatMode') mode from sources where origin_key = ? and kind = 'chat' and deleted_at is null", `lark:chat:${chatId}`);
  if (kinds.some((k) => k.kind === "p2p" || k.kind === "bot" || k.mode === "p2p")) return false;
  if (kinds.some((k) => k.kind === "group" || k.kind === "topic" || k.mode === "group" || k.mode === "topic")) return true;
  if (await one(app.db, "select 1 from lark_chat_member_sync where chat_id = ? and ok = 1", chatId)) return true;
  return ((await one<{ n: number }>(app.db, "select count(distinct sender_id) n from (select sender_id from lark_messages where chat_id = ? limit 2000)", chatId))?.n ?? 0) >= 3;
}

/** The platform's revision a copy was captured at (`meta.revision`), if it says. */
export function revisionOf(meta: string | null): string | null {
  const r = json<{ revision?: unknown }>(meta ?? "{}", {}).revision;
  return r === undefined || r === null || r === "" ? null : String(r);
}

/** The copies of a group, in the order that decides who reads (see above). Fewer than two: nothing to share. */
export async function chatCopies(app: App, chatId: string): Promise<Copy[]> {
  return copiesOf(app, `lark:chat:${chatId}`, "chat");
}

/**
 * The copies of one thing on a platform (a group, a document: its `origin_key`) in the order that
 * decides which of them is read: a team space's, the owner's, then members' in the order their
 * accounts were made. `user` is whose personal space a copy is in (null: a shared space); `version`
 * is the platform's revision when the copy has one, else its text's hash.
 */
export async function copiesOf(app: App, originKey: string, kind?: string): Promise<(Copy & { version: string })[]> {
  const rows = await all<{ id: string; space_id: string; kind: string | null; owner_id: string | null; meta: string | null; hash: string; visibility: string }>(app.db,
    `select s.id, s.space_id, sp.kind, sp.owner_id, s.meta, s.hash, s.visibility from sources s left join spaces sp on sp.id = s.space_id
      where s.origin_key = ? and s.deleted_at is null and (? is null or s.kind = ?)`, originKey, kind ?? null, kind ?? null);
  const order = (await listUsers(app)).map((u) => u.id);
  const copies = rows.map((r) => {
    const user = r.kind === "personal" ? (r.owner_id && r.owner_id !== OWNER ? r.owner_id : r.space_id === "personal" ? OWNER : r.owner_id ?? OWNER) : null;
    const rank = user === null ? 0 : user === OWNER ? 1 : 2 + Math.max(0, order.indexOf(user));
    return { id: r.id, spaceId: r.space_id, rank, user, private: r.visibility === "private", version: revisionOf(r.meta) ?? r.hash };
  });
  return copies.sort((a, b) => a.rank - b.rank || a.spaceId.localeCompare(b.spaceId) || a.id.localeCompare(b.id));
}

/** The copies to share a chat's reading with: null for a source that is not a copy of a group, or the only one there ever was. */
export async function sharedCopies(app: App, sourceId: string): Promise<{ chatId: string; copies: Copy[] } | null> {
  const chatId = await chatOfSource(app, sourceId);
  if (!chatId) return null;
  const copies = (await chatCopies(app, chatId)).filter((c) => !c.private);
  if (!copies.some((c) => c.id === sourceId) || !await knownGroup(app, chatId)) return null;
  if (copies.length < 2 && !await one(app.db, "select 1 from chat_reads where chat_id = ? and source_id <> ? limit 1", chatId, sourceId)) return null;
  return { chatId, copies };
}

/** What a deleted copy was to read and had not: the copy that reads it now, and from which of its lines. */
export async function leftUnread(app: App, deletedId: string): Promise<{ copy: Copy; from: number } | null> {
  const chatId = await chatOfSource(app, deletedId);
  const left = chatId ? await all<{ message_id: string }>(app.db, "select message_id from chat_reads where chat_id = ? and source_id = ? and run_id is null", chatId, deletedId) : [];
  const copy = left.length ? await seqFind(await chatCopies(app, chatId!), async (c) => !c.private && await digested(app, c.id)) : undefined;
  if (!copy) return null;
  const lineOf = locator(app, copy.id), from = await seqReduce(left, async (n, m) => Math.min(n, await lineOf(m.message_id) ?? n), Infinity);
  return from === Infinity ? null : { copy, from };
}

/** Whether 整理 reads this copy at all (as scheduleIngest decides): else it cannot read for the others. */
export async function digested(app: App, sourceId: string) {
  try {
    const s = await getSource(app, sourceId);
    if (s.deletedAt || s.level?.level === "reference" || s.level?.level === "ignore" || (await fixedReadingTier(app, sourceId)).tier === "store") return false;
    const space = await findSpace(app, s.spaceId);
    return !!space && space.settings.autoIngest !== false && (space.kind !== "repo" || space.settings.autoIngest === true);
  } catch {
    return false;
  }
}

const textOf = async (app: App, id: string) => (await one<{ text: string }>(app.db, "select text from sources where id = ?", id))?.text ?? "";

/**
 * The line (1-based) a message is on in a copy, or undefined. New messages sit near the end of a long
 * chat, so lines are counted from the end rather than splitting the whole text each time.
 */
function locator(app: App, id: string) {
  let text: string | null = null;
  let total = 0;
  return async (message: string): Promise<number | undefined> => {
    if (text === null) { text = await textOf(app, id); total = text.split("\n").length; }
    const at = text.lastIndexOf(`(${message})`);
    if (at < 0) return undefined;
    let after = 0;
    for (let i = text.indexOf("\n", at); i >= 0; i = text.indexOf("\n", i + 1)) after++;
    return total - after;
  };
}

export type CopyPlan = {
  chatId: string;
  /** The lines of this copy from `from` on that this run reads. */
  read: number[];
  /** Line ranges left out, and who reads or read them: a run id, or the copy that will. */
  skipped: { from: number; to: number; by: string }[];
};

/**
 * Which of this copy's lines from `from` on are this run's to read. With `claim` (the run that starts
 * reading now) they are recorded as read by it. Null: not a shared group, read it as before.
 */
export async function planCopyRead(app: App, sourceId: string, from: number, claim?: string): Promise<CopyPlan | null> {
  const shared = await sharedCopies(app, sourceId);
  if (!shared) return null;
  const { chatId, copies } = shared;
  const mine = copies.findIndex((c) => c.id === sourceId);
  const others = await seqFlatMap(copies, async (c, i) => i === mine ? [] : [{ ...c, before: i < mine, lineOf: locator(app, c.id), cursor: await ingestedTo(app, c.id), digested: await digested(app, c.id) }]);
  const lines = (await textOf(app, sourceId)).split("\n");
  const read: number[] = [];
  const skipped: CopyPlan["skipped"] = [];
  const skip = (line: number, by: string) => {
    const last = skipped.at(-1);
    if (last && last.to === line - 1 && last.by === by) last.to = line;
    else skipped.push({ from: line, to: line, by });
  };
  const digestedCopy = (id: string) => others.find((o) => o.id === id)?.digested ?? false;
  for (let line = Math.max(1, from); line <= lines.length; line++) {
    const message = MESSAGE_ID.exec(lines[line - 1])?.[1];
    // A line without a message id (a header, a wrapped line) goes with whatever is read around it.
    if (!message) {
      if (!skipped.length || skipped.at(-1)!.to !== line - 1) read.push(line);
      else skip(line, skipped.at(-1)!.by);
      continue;
    }
    const row = await one<{ run_id: string | null; source_id: string }>(app.db, "select run_id, source_id from chat_reads where chat_id = ? and message_id = ?", chatId, message);
    if (row?.source_id === sourceId) {
      // Already read through this copy by an earlier run (a range read again): not twice.
      if (row.run_id && row.run_id !== claim) { skip(line, row.run_id); continue; }
      read.push(line);
      if (claim && !row.run_id) await run(app.db, "update chat_reads set run_id = ?, at = ? where chat_id = ? and message_id = ?", claim, now(), chatId, message);
      continue;
    }
    if (row?.run_id) { skip(line, row.run_id); continue; }
    if (row && digestedCopy(row.source_id)) { skip(line, `copy:${row.source_id}`); continue; }
    // Not settled yet (or left to a copy no longer read): handed to a run through another copy before
    // this was recorded, else the first copy in the order that has it.
    const before = await seqFind(others, async (o) => o.cursor > 0 && (await o.lineOf(message) ?? Infinity) <= o.cursor);
    if (before) { skip(line, `copy:${before.id}`); continue; }
    const higher = await seqFind(others, async (o) => o.before && o.digested && await o.lineOf(message) !== undefined);
    const reader = higher?.id ?? sourceId;
    await run(app.db, `insert into chat_reads(chat_id, message_id, source_id, run_id, at) values(?,?,?,?,?)
      on conflict(chat_id, message_id) do update set source_id = excluded.source_id, run_id = excluded.run_id, at = excluded.at`,
      chatId, message, reader, reader === sourceId ? claim ?? null : null, now());
    if (higher) skip(line, `copy:${higher.id}`);
    else read.push(line);
  }
  return { chatId, read, skipped };
}

/** Lines after `after` this run took and did not read: this copy's again, for its next run. */
export async function releaseLines(app: App, sourceId: string, runId: string, after: number) {
  const chatId = await chatOfSource(app, sourceId);
  if (!chatId) return;
  for (const line of (await textOf(app, sourceId)).split("\n").slice(after)) {
    const message = MESSAGE_ID.exec(line)?.[1];
    if (message) await run(app.db, "update chat_reads set run_id = null where chat_id = ? and message_id = ? and source_id = ? and run_id = ?", chatId, message, sourceId, runId);
  }
}

/** Which copy reads this message of a group and the run that read it (null: not yet): for tracing a skipped copy back to the reading. */
export async function readerOf(app: App, chatId: string, messageId: string) {
  return await one<{ run_id: string | null; source_id: string; at: string }>(app.db, "select run_id, source_id, at from chat_reads where chat_id = ? and message_id = ?", chatId, messageId) ?? null;
}

/**
 * The people here in a group: those Feishu listed as members, and whoever captures a copy of it.
 * Active people only; the owner when their own copy is among them or Feishu listed them.
 */
export async function peopleInGroup(app: App, chatId: string): Promise<string[]> {
  const ids = new Set((await all<{ user_id: string }>(app.db, "select user_id from lark_chat_members where chat_id = ?", chatId)).map((r) => r.user_id));
  for (const c of await chatCopies(app, chatId)) if (c.user) ids.add(c.user);
  return activePeople(app, ids);
}

/** The bot also writes its own capture in the host's personal space. Only a personal
 * capture cursor or membership identifies the host as present for guest routing. */
export async function groupUserCount(app: App, chatId: string, presence?: GroupPresence) {
  const people = new Set(await peopleInGroup(app, chatId));
  const host = (await hostAccount(app)).userId;
  if (people.has(host) && (presence?.complete || !await one(app.db, `select 1 from lark_cursors where chat_id = ?
    union all select 1 from lark_chat_members where chat_id = ? and user_id = ?`, chatId, chatId, host))) people.delete(host);
  if (presence) for (const user of await activePeople(app, presence.users)) people.add(user);
  const listed = presence?.complete ?? await one(app.db, "select 1 from lark_chat_member_sync where chat_id = ? and ok = 1", chatId);
  if (people.size || listed) return people.size;
}

/** Of these ids, the people who use omem now (the owner always), the owner first. */
export async function activePeople(app: App, ids: Iterable<string>): Promise<string[]> {
  return (await seqFilter([...new Set(ids)], async (id) => id === OWNER || (activeUser(await findUser(app, id)) && (await findUser(app, id))!.kind === "person")))
    .sort((a, b) => (a === OWNER ? -1 : b === OWNER ? 1 : a.localeCompare(b)));
}

/**
 * Who a 整理 reading this copy of a group reads for, when it is a group (not a private or bot chat)
 * with other omem users in it besides `reader`: everyone in it (peopleInGroup), whether they capture it
 * or not, and whether or not another copy of it is shared. Null otherwise.
 */
export async function groupReadFor(app: App, sourceId: string, reader: string): Promise<{ chatId: string; people: string[] } | null> {
  const chatId = await chatOfSource(app, sourceId);
  if (!chatId || !await knownGroup(app, chatId) || (await privatelyHeld(app, "source", [sourceId])).size) return null;
  const people = await peopleInGroup(app, chatId);
  return people.some((p) => p !== reader) ? { chatId, people } : null;
}
