import { seqFlatMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { capabilityAccess, LISTEN_OWN } from "../../kernel/identity/capabilities.ts";
import { openIdsOf, readerChats } from "../../kernel/identity/chat-readers.ts";
import { ownerAssist } from "../../kernel/identity/member-assist.ts";
import { findUser, OWNER, userName } from "../../core/users.ts";
import { HttpError, now } from "../../core/util.ts";
import { knownGroup } from "../../context/sources/intake/chat-copies.ts";
import { accountProblem, routineRunInput, routineToday } from "../../context/items/members/member-routine.ts";
import { contextOfConversation, type ListenContext, type ListenKnobs } from "./listen.ts";
import { watchChannel } from "./channel-points.ts";

/**
 * 成员的观察 (docs/v2/context/team-work.md 第 3 节): a member's own 关注.
 *
 * - Who may: the owner gives it (`listen.own`, the same switch as `members.assist.listen`, auth/capabilities.ts).
 * - Which groups: the groups he captures with his own Feishu connection, and the groups omem's bot is in
 *   that he is in too (as Feishu lists the members, auth/chat-readers.ts); never a private chat.
 * - As whom: its runs are his (his spaces, the AI account sources the owner allows for him, counted in his
 *   daily cap like routine work on his lines, items/member-routine.ts); its notices and draft cards go to him.
 * - Replies: only drafts to him; the bot posts what he sends. Never as him, never by themselves.
 */

/** Whether this person may keep 关注 of his own (the owner always). */
export async function mayListen(app: App, userId: string) {
  return (await capabilityAccess(app, userId, null)).source(LISTEN_OWN) !== null;
}

export async function requireListen(app: App, userId: string) {
  if (!await mayListen(app, userId)) throw new HttpError(403, "本人还没给你“观察自己的群”：请本人在 设置 → 成员 里打开");
}

/** The knobs a member's 关注 may not have, put back: no direct replies (drafts to him), no meetings, no asking to go direct. */
export function memberKnobs(knobs: Partial<ListenKnobs>): Partial<ListenKnobs> {
  if (knobs.reply === "auto") throw new HttpError(400, "成员的关注不能直接在群里回复：回复先变成只给你看的草稿，你点发送后由机器人发");
  const { wantsAuto: _wants, ...rest } = knobs;
  return { ...rest, ...(knobs.meetings && knobs.meetings !== "off" ? { meetings: "off" as const } : {}) };
}

// ---- which groups ------------------------------------------------------------------------------

type BotCheck = (chatId: string) => Promise<boolean>;
let botCheckForTests: BotCheck | null = null;
/** Tests say which groups omem's bot is in (no Feishu here). */
export function setBotInChatForTests(fn: BotCheck | null) {
  botCheckForTests = fn;
  botCache.clear();
}
const BOT_CACHE_MS = 10 * 60_000;
const botCache = new Map<string, { at: number; in: boolean }>();

/** Whether omem's main bot is in the group: asked of Feishu as the bot, kept a few minutes. */
export async function botInGroup(app: App, chatId: string): Promise<boolean> {
  const channel = watchChannel("lark");
  if (!botCheckForTests && !channel?.botInGroup) return false;
  const hit = botCache.get(chatId);
  if (hit && Date.now() - hit.at < BOT_CACHE_MS) return hit.in;
  let inChat = false;
  if (botCheckForTests) inChat = await botCheckForTests(chatId).catch(() => false);
  else {
    try {
      inChat = await channel!.botInGroup!(app, chatId);
    } catch {
      inChat = false;
    }
  }
  botCache.set(chatId, { at: Date.now(), in: inChat });
  return inChat;
}

const CURSOR_PREFIX = (userId: string) => `lark_member_cursor:${userId}:`;

/** The chats his own capture keeps (lark-member-capture.ts: a cursor per chat). One range read on the key. */
export async function capturedChats(app: App, userId: string): Promise<string[]> {
  const prefix = CURSOR_PREFIX(userId);
  return (await all<{ key: string }>(app.db, "select key from kv where key >= ? and key < ? limit 500", prefix, `${prefix}￿`)).map((r) => r.key.slice(prefix.length));
}

const MAX_CANDIDATES = 200;

export type ObservableChat = { id: string; name: string; via: "capture" | "bot" };

/**
 * The groups this member may have a 关注 on: his captured groups, and the groups the bot is in that he is in
 * too. Private chats never. At most MAX_CANDIDATES of the second kind are asked about (each is a question to Feishu).
 */
export async function observableChats(app: App, userId: string): Promise<ObservableChat[]> {
  const channel = watchChannel("lark");
  const groupName = async (id: string) => await channel?.groupName(app, id) ?? id;
  const out = new Map<string, ObservableChat>();
  for (const id of await capturedChats(app, userId)) if (await knownGroup(app, id)) out.set(id, { id, name: await groupName(id), via: "capture" });
  const theirs = [...(await readerChats(app, userId)).keys()].filter((id) => !out.has(id)).slice(0, MAX_CANDIDATES);
  for (const id of theirs) {
    if (!await knownGroup(app, id) || !(await botInGroup(app, id))) continue;
    out.set(id, { id, name: await groupName(id), via: "bot" });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
}

/** Why he may not watch this group, or null. */
export async function cannotObserve(app: App, userId: string, chatId: string): Promise<string | null> {
  if (!/^oc_[\w-]+$/.test(chatId)) return `不是飞书群的 id：${chatId}`;
  if (!await knownGroup(app, chatId)) return "只能关注群，私聊和还认不出是群的会话不行";
  if ((await capturedChats(app, userId)).includes(chatId)) return null;
  if (!(await readerChats(app, userId)).has(chatId)) return "你不在这个群里（按飞书最近一次列出的群成员）";
  if (!(await botInGroup(app, chatId))) return "这个群你没有采集，机器人也不在里面：在 账号 里打开群聊采集，或把机器人拉进群";
  return null;
}

export async function requireObservable(app: App, userId: string, chats: string[]) {
  for (const id of chats) {
    const why = await cannotObserve(app, userId, id);
    if (why) throw new HttpError(403, `不能关注群 ${id}：${why}`);
  }
}

/** At routing time (no question to Feishu): he still captures the group or is in it. */
export const stillReads = async (app: App, userId: string, chatId: string) => userId === OWNER || (await readerChats(app, userId)).has(chatId) || (await capturedChats(app, userId)).includes(chatId);

// ---- whether a member's 关注 may run now ----------------------------------------------------

const SKIP = (userId: string) => `listen_skip:${userId}`;

/**
 * Why a member's 关注 may not start a run now, or null (the owner's: always null). A place 关注 needs the
 * switch; a matter's (a member's line, phase 1) goes with the line's routine. Both need an account source
 * that can take a run and room under his daily cap; joining a batch already queued costs nothing more.
 */
export async function memberRunBlock(app: App, c: Pick<ListenContext, "userId" | "kind">, opts: { joining?: boolean } = {}): Promise<string | null> {
  if (c.userId === OWNER) return null;
  const u = await findUser(app, c.userId);
  if (!u || u.disabledAt || u.status !== "active") return "这个账号不能用";
  if (c.kind === "item" ? !ownerAssist(app, c.userId).routine : !await mayListen(app, c.userId)) return c.kind === "item" ? "例行推进没打开" : "本人没给“观察自己的群”";
  if (!opts.joining) {
    const a = ownerAssist(app, c.userId);
    const today = await routineToday(app, c.userId);
    if (today >= a.perDay) return `今天的例行推进和关注已经排了 ${today} 次，到了每天 ${a.perDay} 次的上限`;
  }
  return accountProblem(app, c.userId);
}

/** A project rule can offer one private suggestion. It grants no right to monitor chats,
 * borrow logins, or run a member's own watch. Account sources and daily caps still apply. */
export async function teamLookPlan(app: App, userId: string, queued = false) {
  const policy = ownerAssist(app, userId);
  if (await routineToday(app, userId) + (queued ? 0 : 1) > policy.perDay || await accountProblem(app, userId)) return null;
  return routineRunInput(app, userId);
}

/** Kept for his 关注 page: why his 关注 did not run (overwritten, once per reason is enough). */
export async function noteSkip(app: App, userId: string, reason: string) {
  if (userId === OWNER) return;
  const value = JSON.stringify({ at: now(), reason });
  if (!(await run(app.db, "update kv set value = ? where key = ?", value, SKIP(userId))).changes) await run(app.db, "insert into kv(key, value) values(?, ?)", SKIP(userId), value);
}

export async function lastSkip(app: App, userId: string): Promise<{ at: string; reason: string } | null> {
  const v = (await one<{ value: string }>(app.db, "select value from kv where key = ?", SKIP(userId)))?.value;
  try {
    return v ? (JSON.parse(v) as { at: string; reason: string }) : null;
  } catch {
    return null;
  }
}

/** What a run of his 关注 carries: whose AI account sources it uses, counted in his cap (nothing for the owner's). */
export const listenRunInput = (app: App, userId: string) => ({ ...routineRunInput(app, userId), intakeWatch: true });

/**
 * The tools of the owner's that a member's own 关注 also uses at work: lark_send only drafts a text reply
 * in its groups to him (agents/tools.ts larkPost), track_problem only keeps the problems of its groups.
 */
export const OWN_WATCH_TOOLS: readonly string[] = ["lark_send", "track_problem"];

/** Whether this run is the member's own 关注 at work (his run, in the conversation of a 关注 of his he may keep). */
export async function ownWatchRun(app: App, userId: string, runId: string | null | undefined): Promise<boolean> {
  if (userId === OWNER || !runId) return false;
  const r = await one<{ input: string; user_id: string | null }>(app.db, "select input, user_id from runs where id = ?", runId);
  if (!r || r.user_id !== userId) return false;
  let conv: unknown;
  try {
    const input = JSON.parse(r.input) as { conversationId?: unknown; threadId?: unknown };
    conv = input.conversationId ?? input.threadId;
  } catch {
    return false;
  }
  const c = typeof conv === "string" ? await contextOfConversation(app, conv) : null;
  if (!c || c.userId !== userId || c.kind === "situation" || c.kind === "default") return false;
  const u = await findUser(app, userId);
  return !!u && !u.disabledAt && u.status === "active" && (c.kind === "item" ? ownerAssist(app, userId).routine : await mayListen(app, userId));
}

// ---- whom a message is for, per 关注 -------------------------------------------------------

export type Person = { ids: string[]; name: string; label: string; owner: boolean };

/**
 * The person a 关注 is for, as a message names them: the owner (capture's and the bot's ids, and what
 * lark_people links to them, so a member's capture also sees the owner named), or the member.
 */
export async function personOf(app: App, userId: string, ownerIds: (string | undefined)[]): Promise<Person> {
  if (userId === OWNER) {
    const known = ownerIds.filter((x): x is string => !!x);
    const linked = await seqFlatMap(known, (id) => all<{ cli: string | null; bot: string | null }>(app.db, "select cli_open_id cli, bot_open_id bot from lark_people where bot_open_id = ? or cli_open_id = ?", id, id));
    return { ids: [...new Set([...known, ...linked.flatMap((p) => [p.cli, p.bot]).filter((x): x is string => !!x)])], name: "", label: "本人", owner: true };
  }
  const u = await findUser(app, userId);
  return { ids: await openIdsOf(app, userId, u?.email), name: u?.name ?? "", label: await userName(app, userId), owner: false };
}
