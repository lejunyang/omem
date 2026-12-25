import { seqFilter, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import { larkConfig } from "../module/config.ts";
import type { App } from "../../../../core/app.ts";
import { noteGroupUsers } from "../../../../kernel/channels/events.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { all, one, run, tx } from "../../../../core/db.ts";
import { activeUser, findUser, OWNER } from "../../../../core/users.ts";
import { forgetReaders, openIdsOf, readerChats } from "../../../../kernel/identity/chat-readers.ts";
import { docObjType } from "../../../../kernel/identity/visibility.ts";
import { backgroundRows, readProcess } from "../../../../context/search/read-process.ts";

/**
 * Keeps up who can see what in Feishu, for reading captured chats and documents beyond the space they
 * are filed in (auth/chat-readers.ts, docs/v2/kernel/multi-user.md “按飞书权限放开”). A batch every ten
 * minutes, oldest first, so a large library is covered over a day or two and then kept fresh:
 *
 * - group members, listed as the owner (lark-cli), or as the bot when the owner is not in the group;
 *   a group a day (a quiet one a week). Someone no longer listed loses it; a listing that failed or was
 *   cut short changes nothing. A newcomer with their own Feishu connection is asked, as them, for the
 *   first message they can see, which is where their history starts.
 * - each document's link sharing, asked as the owner: open to the whole company or not; a week.
 * - for people with their own connection, documents not open to all, asked as them; a week.
 *
 * An answer stays until a newer one replaces it.
 */
const DAY_MS = 86400_000;
const BUDGET = { chats: 60, docs: 60, checks: 40 };
const OPEN = new Set(["tenant_readable", "tenant_editable", "anyone_readable", "anyone_editable"]);

type Lister = (chatId: string) => Promise<{ ids: string[]; complete: boolean; via: "cli" | "bot" } | null>;
let listerForTests: Lister | null = null;
export function setChatMemberListerForTests(fn: Lister | null) {
  listerForTests = fn;
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/**
 * The omem account behind a Feishu open_id (lark-cli's or the bot's id space): an id the bot knows
 * them by, or the person `lark_people` records under it, by email or by their other id. (Its `user_id`
 * is Feishu's tenant-wide id, not an account here.)
 */
async function userOfOpenId(app: App, openId: string): Promise<string | null> {
  const viaIdentity = async (id: string | null) => (id ? (await one<{ user_id: string }>(app.db, "select user_id from identities where channel = 'lark' and external_id = ?", id))?.user_id ?? null : null);
  const direct = await viaIdentity(openId);
  if (direct) return direct;
  const p = await one<{ email: string | null; cli: string | null; bot: string | null }>(app.db, "select email, cli_open_id cli, bot_open_id bot from lark_people where cli_open_id = ? or bot_open_id = ?", openId, openId);
  if (!p) return null;
  const byEmail = p.email ? (await one<{ id: string }>(app.db, "select id from users where lower(email) = lower(?)", p.email))?.id : undefined;
  return byEmail ?? await viaIdentity(p.cli === openId ? p.bot : p.cli);
}

/** Capture and previews see the same person under either the CLI's or the bot's open_id. */
export async function capturedUser(app: App, senderId: string | null) {
  const user = senderId && await userOfOpenId(app, senderId);
  return user && activeUser(await findUser(app, user)) ? user : null;
}

/** The Feishu ids of everyone here but the owner, active or not (only to put the chats they spoke in first). */
async function memberOpenIds(app: App) {
  const users = await all<{ id: string; email: string | null }>(app.db, "select id, email from users where id != ?", OWNER);
  return [...new Set(await seqFlatMap(users, (u) => openIdsOf(app, u.id, u.email)))];
}

async function listMembers(app: App, chatId: string) {
  if (listerForTests) return listerForTests(chatId);
  const { larkCli, larkCliAsBot } = await import("../lark-cli.ts");
  const args = ["im", "+chat-members-list", "--chat-id", chatId, "--member-types", "user", "--page-all", "--format", "json"];
  const read = (v: { data?: { users?: { member_id: string }[]; truncations?: unknown[] } }, via: "cli" | "bot") =>
    ({ ids: (v.data?.users ?? []).map((u) => u.member_id), complete: !(v.data?.truncations ?? []).length, via });
  try {
    return read(await larkCli([...args, "--as", "user"], 60_000), "cli");
  } catch { /* the owner is not in it: the bot may be */ }
  const { readLarkSecrets } = await import("../lark-setup.ts");
  const appId = larkConfig(app).appId;
  const secret = appId ? readLarkSecrets(app.home)[appId] : undefined;
  if (!appId || !secret?.appSecret) return null;
  try {
    return read(await larkCliAsBot({ appId, appSecret: secret.appSecret, brand: secret.brand }, [...args, "--as", "bot"], 60_000), "bot");
  } catch {
    return null;
  }
}

/** Where someone's history in a chat starts, asked as them (their first visible message); null: unknown, so all of it. */
async function historyStart(app: App, userId: string, chatId: string): Promise<number | null> {
  const { listConnections } = await import("../../../../kernel/identity/vault.ts");
  if (!(await listConnections(app, userId)).some((c) => c.provider === "lark" && c.status === "active")) return null;
  try {
    const { larkCli } = await import("../lark-cli.ts");
    const { asLarkUser } = await import("./lark-user.ts");
    const v = await asLarkUser(app, userId, () => larkCli(["im", "+chat-messages-list", "--chat-id", chatId, "--order", "asc", "--page-size", "1", "--as", "user", "--format", "json"], 60_000));
    const first = (v?.data?.messages ?? [])[0] as { message_id?: string } | undefined;
    if (!first?.message_id) return null;
    // lark-cli prints the time to the minute; the stored message has it exactly.
    return (await one<{ ms: number }>(app.db, "select create_ms ms from lark_messages where message_id = ?", first.message_id))?.ms ?? null;
  } catch {
    return null;
  }
}

/** Groups (and topic groups) captured here, the ones never listed and those members spoke in first. */
async function dueChats(app: App, limit: number) {
  const memberIds = await memberOpenIds(app);
  // Each part is one indexed pass: asking per chat whether a member spoke there took seconds on a large library.
  return backgroundRows<{ chat_id: string }>(app, "lark-member-chats",
    `with chats as (select distinct substr(origin_key, 11) chat_id from sources where origin_key >= 'lark:chat:' and origin_key < 'lark:chat;' and deleted_at is null),
     spoke as (select distinct chat_id from lark_messages where sender_id in (select value from json_each(?))),
     p2p as (select chat_id from lark_cursors where chat_mode = 'p2p'
       union select substr(origin_key, 11) from sources where origin_key >= 'lark:chat:' and origin_key < 'lark:chat;' and json_extract(meta, '$.chatMode') = 'p2p')
     select c.chat_id from chats c left join lark_chat_member_sync y on y.chat_id = c.chat_id left join lark_cursors k on k.chat_id = c.chat_id
       left join spoke on spoke.chat_id = c.chat_id
     where c.chat_id not in (select chat_id from p2p)
       and (y.checked_at is null or y.checked_at < case when coalesce(k.last_time, 0) > ? then ? else ? end)
     order by y.checked_at is not null, spoke.chat_id is null, coalesce(k.last_time, 0) desc, y.checked_at
     limit ?`,
    [JSON.stringify(memberIds), Date.now() - 30 * DAY_MS, ago(DAY_MS), ago(7 * DAY_MS), limit]);
}

export async function syncChatMembers(app: App, limit = BUDGET.chats) {
  let changed = 0;
  for (const { chat_id } of await dueChats(app, limit)) if (await syncOneChat(app, chat_id)) changed++;
  if (changed) forgetReaders(app);
  return changed;
}

async function syncOneChat(app: App, chat_id: string) {
  const listed = await listMembers(app, chat_id);
  const at = new Date().toISOString();
  if (!listed) {
    await run(app.db, "insert into lark_chat_member_sync(chat_id, checked_at, ok, error) values(?, ?, 0, ?) on conflict(chat_id) do update set checked_at = excluded.checked_at, ok = 0, error = excluded.error", chat_id, at, "列不出成员（本人和机器人都不在群里，或没有权限）");
    return false;
  }
  const members = await seqMap(listed.ids, (id) => userOfOpenId(app, id));
  const host = (await hostAccount(app)).userId;
  const had = new Set((await all<{ user_id: string }>(app.db, "select user_id from lark_chat_members where chat_id = ?", chat_id)).map((r) => r.user_id));
  // Someone disabled stays on the roster they are on (they read nothing), and is not taken in: that asks Feishu as them.
  const users = new Set(await seqFilter(members, async (u): Promise<boolean> => !!u && u !== host && (had.has(u) ? (await findUser(app, u))?.status === "active" : activeUser(await findUser(app, u)))) as string[]);
  const starts = new Map<string, number | null>();
  for (const u of users) if (!had.has(u)) starts.set(u, await historyStart(app, u, chat_id));
  await tx(app.db, async () => {
    for (const u of users)
      await run(app.db, `insert into lark_chat_members(chat_id, user_id, since_ms, since_checked, listed_at) values(?, ?, ?, ?, ?)
          on conflict(chat_id, user_id) do update set listed_at = excluded.listed_at`, chat_id, u, starts.get(u) ?? null, starts.has(u) ? 1 : 0, at);
    // A list cut short says nothing about who left.
    if (listed.complete) for (const u of had) if (!users.has(u)) await run(app.db, "delete from lark_chat_members where chat_id = ? and user_id = ?", chat_id, u);
    await run(app.db, "insert into lark_chat_member_sync(chat_id, checked_at, ok, error) values(?, ?, 1, null) on conflict(chat_id) do update set checked_at = excluded.checked_at, ok = 1, error = null", chat_id, at);
  });
  // The reader table deliberately leaves out the host. Rules count everyone on the roster.
  noteGroupUsers(app, chat_id, members.includes(host) ? [host] : [], listed.complete);
  return true;
}

/**
 * Whether this member is in the chat: on its roster; where Feishu gives none (a private chat, a group
 * neither the owner nor the bot is in), their own capture reads it.
 */
export async function memberInChat(app: App, userId: string, chatId: string) {
  if ((await readerChats(app, userId)).has(chatId)) return true;
  return !await one(app.db, "select 1 from lark_chat_member_sync where chat_id = ? and ok = 1", chatId) && !!await one(app.db, "select 1 from kv where key = ?", `lark_member_cursor:${userId}:${chatId}`);
}

/** The same, asking Feishu for the roster first when they are not on the one kept and it is not just listed (a new group, someone who just joined). */
export async function memberInChatNow(app: App, userId: string, chatId: string) {
  if (await memberInChat(app, userId, chatId)) return true;
  const at = (await one<{ checked_at: string }>(app.db, "select checked_at from lark_chat_member_sync where chat_id = ?", chatId))?.checked_at;
  if (at && at > ago(10 * 60_000)) return false;
  if (await syncOneChat(app, chatId)) forgetReaders(app);
  return memberInChat(app, userId, chatId);
}

type Publicity = (token: string, type: string) => Promise<string | null>;
let publicityForTests: Publicity | null = null;
export function setDocPublicityForTests(fn: Publicity | null) {
  publicityForTests = fn;
}

async function linkShare(token: string, type: string) {
  if (publicityForTests) return publicityForTests(token, type);
  const { larkCli } = await import("../lark-cli.ts");
  const v = await larkCli(["drive", "permission.public", "get", "--params", JSON.stringify({ token, type }), "--as", "user", "--format", "json"], 60_000);
  return (v?.data?.permission_public?.link_share_entity as string | undefined) ?? null;
}

/** Whether each captured Feishu document is open to the whole company by link, asked as the owner. */
export async function syncDocPublic(app: App, limit = BUDGET.docs) {
  const due = await readProcess(app).request<{ token: string; uri: string }[]>({ op: "sql", stage: "lark-doc-public",
    sql: `select json_extract(s.meta, '$.documentId') token, min(s.uri) uri from sources s
       left join lark_doc_public p on p.token = json_extract(s.meta, '$.documentId')
     where s.kind = 'doc' and s.deleted_at is null and coalesce(json_extract(s.meta, '$.documentId'), '') != ''
       and (p.checked_at is null or p.checked_at < ?)
     group by 1 order by max(p.checked_at is not null), max(p.checked_at) limit ?`, params: [ago(7 * DAY_MS), limit],
  }, 60_000);
  let changed = 0;
  for (const d of due) {
    const type = await docObjType(app, d.token, d.uri);
    const at = new Date().toISOString();
    try {
      const share = await linkShare(d.token, type);
      await run(app.db, `insert into lark_doc_public(token, obj_type, link_share, open, checked_at, ok, error) values(?, ?, ?, ?, ?, 1, null)
        on conflict(token) do update set obj_type = excluded.obj_type, link_share = excluded.link_share, open = excluded.open, checked_at = excluded.checked_at, ok = 1, error = null`,
        d.token, type, share, share && OPEN.has(share) ? 1 : 0, at);
      changed++;
    } catch (e) {
      // Not an answer: what was known stays.
      await run(app.db, `insert into lark_doc_public(token, obj_type, open, checked_at, ok, error) values(?, ?, 0, ?, 0, ?)
        on conflict(token) do update set checked_at = excluded.checked_at, ok = 0, error = excluded.error`, d.token, type, at, (e as Error).message.slice(0, 300));
    }
  }
  if (changed) forgetReaders(app);
  return changed;
}

/** For people with their own Feishu connection: documents not open to all, asked as them, a few at a time. */
export async function syncMemberDocAccess(app: App, limit = BUDGET.checks) {
  const { listConnections } = await import("../../../../kernel/identity/vault.ts");
  const { askFeishuAbout } = await import("../../../../kernel/identity/visibility.ts");
  const people = await seqFilter([...new Set((await listConnections(app)).filter((c) => c.provider === "lark" && c.status === "active" && c.userId !== OWNER).map((c) => c.userId))], async (u) => (await findUser(app, u))?.status === "active" && !(await findUser(app, u))?.disabledAt);
  if (!people.length) return 0;
  const each = Math.max(1, Math.floor(limit / people.length));
  let asked = 0;
  for (const u of people) {
    const due = await readProcess(app).request<{ id: string }[]>({ op: "sql", stage: "lark-member-doc-access",
      sql: `select s.id from sources s left join source_access a on a.source_id = s.id and a.user_id = ?
       where s.kind = 'doc' and s.deleted_at is null and s.visibility != 'restricted' and coalesce(json_extract(s.meta, '$.documentId'), '') != ''
         and not exists(select 1 from lark_doc_public p where p.token = json_extract(s.meta, '$.documentId') and p.open = 1)
         and (a.checked_at is null or a.checked_at < ?)
       order by a.checked_at is not null, a.checked_at, s.updated_at desc limit ?`, params: [u, ago(7 * DAY_MS), each],
    }, 60_000);
    for (const d of due) {
      const before = Date.now();
      await askFeishuAbout(app, u, d.id);
      // No answer (expired connection, missing scope): try this person again in a later batch.
      const at = (await one<{ checked_at: string }>(app.db, "select checked_at from source_access where source_id = ? and user_id = ?", d.id, u))?.checked_at;
      if (!at || Date.parse(at) < before - 1000) break;
      asked++;
    }
  }
  if (asked) forgetReaders(app);
  return asked;
}

const running = new WeakSet<App>();

/** One batch of each (the `lark-readers` schedule); a batch still going when the next is due is left to finish. */
export async function syncLarkReaders(app: App) {
  if ((!larkConfig(app).appId && !listerForTests) || running.has(app)) return;
  running.add(app);
  try { return await batch(app); } finally { running.delete(app); }
}
async function batch(app: App) {
  const chats = await syncChatMembers(app).catch((e) => (console.warn(`[omem] 同步飞书群成员失败：${(e as Error).message}`), 0));
  const docs = await syncDocPublic(app).catch((e) => (console.warn(`[omem] 同步飞书文档的公开范围失败：${(e as Error).message}`), 0));
  const checks = await syncMemberDocAccess(app).catch((e) => (console.warn(`[omem] 核对成员的飞书文档权限失败：${(e as Error).message}`), 0));
  return { chats, docs, checks };
}

/** Someone joined a group (the bot's event): list it again at the next batch. */
export async function chatMembersChanged(app: App, chatId: string) {
  await run(app.db, "update lark_chat_member_sync set checked_at = '' where chat_id = ?", chatId);
}
