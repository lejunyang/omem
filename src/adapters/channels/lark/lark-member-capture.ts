import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { scheduleIngest } from "../../../kernel/agent/jobs.ts";
import { usableFeatures } from "../../../kernel/identity/connections/connections.ts";
import { asLarkUser } from "./auth/lark-user.ts";
import { activeUser, findUser, personalSpaceId, userName } from "../../../core/users.ts";
import { larkOpenIdOf } from "./identity/open-id.ts";
import { findConnection, listConnections } from "../../../kernel/identity/vault.ts";
import type { App } from "../../../core/app.ts";
import { sharedCopyFor } from "../../../kernel/identity/capture-space.ts";
import { refused } from "../../../kernel/identity/capture/rules.ts";
import { MaterialHeld } from "../../../kernel/identity/capture/screen.ts";
import { hear } from "./personal/screen.ts";
import { one, run } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { persistChatMessages, timeMs, type LarkMessage } from "./messages/lark-messages.ts";
import { dispatchLarkMessages } from "./messages/dispatch.ts";
import { larkPrivateChat } from "./messages/lark-send.ts";
import { chatListened, contextsOfChat } from "../../../loops/intake/listen.ts";
import { docCaptureOf } from "./docs/lark-doc-filter.ts";
import { captureCalendar, captureMinutes, captureRecentDocs, fetchMessages } from "./lark-personal.ts";
import { larkConfig } from "./module/config.ts";
import { chatCapture, involves, kindSeen, listLarkChats, wantsIngest, type LarkChat } from "./personal/chats.ts";
import { tellPolicyChange } from "./personal/policy-notice.ts";

/**
 * Capture for the people who connected Feishu (docs/v2/kernel/multi-user.md, “多用户采集与去重”), with their
 * own token. Chats only when they turned capture on in the account page (`larkCapture`: group chats,
 * private chats or both; granting the messages features alone saves nothing), and only the kinds they
 * granted: what is done with each chat follows the same policies as the owner's capture (personal/chats.ts),
 * with their own choices over them. Their recently active chats go to their personal space, or to a space
 * the chat is bound to when they may capture there. A chat that already has a copy in a space they
 * can read (a group the owner or the bot captures into a project space) is not read again: they are
 * only recorded as able to see it (source_viewers). Their cursors are their own (kv), so the owner's
 * capture is untouched; rules and subscriptions stay the owner's. New messages of a group some 关注 reads
 * (theirs with 观察自己的群, or the owner's) are handed to it as the owner's capture hands them.
 */
const CHATS = 30;
const LOOKBACK_MS = 3 * 86400_000;

/** `topics`: the topics they took part in; new replies there count as theirs. */
type Cursor = { lastTime: number; lastIds: string[]; topics?: string[] };
const TOPICS = 200;
const cursorKey = (userId: string, chatId: string) => `lark_member_cursor:${userId}:${chatId}`;
async function cursor(app: App, userId: string, chatId: string): Promise<Cursor | null> {
  return json<Cursor | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", cursorKey(userId, chatId)))?.value, null);
}
async function saveCursor(app: App, userId: string, chatId: string, messages: LarkMessage[], prev: Cursor | null, topics: Set<string>) {
  const last = messages.length ? Math.max(...messages.map((m) => timeMs(m.create_time))) : (prev?.lastTime ?? Date.now());
  const value: Cursor = { lastTime: last, lastIds: messages.filter((m) => timeMs(m.create_time) === last).map((m) => m.message_id), topics: [...topics].slice(-TOPICS) };
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", cursorKey(userId, chatId), JSON.stringify(value));
}
const newer = (messages: LarkMessage[], c: Cursor | null) => (c ? messages.filter((m) => timeMs(m.create_time) > c.lastTime || (timeMs(m.create_time) === c.lastTime && !c.lastIds.includes(m.message_id))) : messages);

/** One person's pass; returns how many messages were kept. */
export async function captureForMember(app: App, userId: string) {
  const c = await findConnection(app, userId, "lark");
  const features = c ? await usableFeatures(app, c) : [];
  return asLarkUser(app, userId, async () => {
    const touched = new Map<string, Set<string>>();
    const types = await chatTypes(app, userId, features);
    const kept = types.length ? await captureChats(app, userId, touched, types) : 0;
    // Their calendar, minutes and the documents they opened lately, as for the owner, into their space.
    const who = { userId, spaceId: personalSpaceId(userId) };
    const others = await otherKinds(app, userId, features);
    if (others.includes("calendar")) await captureCalendar(app, touched, who).catch(async (e) => console.warn(`[omem] ${await userName(app, userId)} 的飞书日程读取失败：${(e as Error).message}`));
    if (others.includes("minutes")) await captureMinutes(app, touched, who).catch(async (e) => console.warn(`[omem] ${await userName(app, userId)} 的妙记读取失败：${(e as Error).message}`));
    if (others.includes("docs")) await captureRecentDocs(app, touched, who).catch(async (e) => console.warn(`[omem] ${await userName(app, userId)} 最近打开的飞书文档读取失败：${(e as Error).message}`));
    for (const [spaceId, ids] of touched) await scheduleIngest(app, spaceId, [...ids], "", { origin: `${await userName(app, userId)}的飞书新消息、日程或妙记` });
    return kept;
  });
}

/** Which chats are saved: what they turned on for capture and also granted. */
export async function chatTypes(app: App, userId: string, features: string[]) {
  const on = (await findUser(app, userId))?.settings.larkCapture ?? {};
  return [...(on.group && features.includes("messages") ? ["group"] : []), ...(on.p2p && features.includes("messages-p2p") ? ["p2p"] : [])];
}

/** What is saved beside chats: granted, and not turned off here (all three are on until they turn them off). */
export async function otherKinds(app: App, userId: string, features: string[]) {
  const on = (await findUser(app, userId))?.settings.larkCapture ?? {};
  return seqFilter(features, async (f) => (f === "calendar" && on.calendar !== false) || (f === "minutes" && on.minutes !== false) || (f === "docs" && (await docCaptureOf(app, userId)).on));
}

/** Their recently active chats; returns how many messages were kept. */
async function captureChats(app: App, userId: string, touched: Map<string, Set<string>>, types: string[]) {
  const capture = await chatCapture(app, userId);
  const endMs = Date.now();
  // A group their own 关注 reads is read for it though chats of its kind are not, and kept without being digested; not one they said to leave out.
  const watched = async (chat: LarkChat) => chat.mode !== "p2p" && await chatListened(app, chat.chatId) && (await contextsOfChat(app, chat.chatId, userId)).length > 0;
  // Feishu is asked for no message of a chat that is not kept, and such a chat takes no place among the ones read.
  const chats = (await seqFlatMap(await listLarkChats(app, 1, types.join(",")), async (chat) => {
    // A one-to-one with another of omem's bots is known by the conversation kept there, and is no material either.
    if (chat.kind === "own-bot" || (chat.kind === "bot" && await larkPrivateChat(app, chat.chatId))) return [];
    const from = (await cursor(app, userId, chat.chatId))?.lastTime ?? endMs - LOOKBACK_MS;
    const does = await capture(chat);
    const window = await does.window(from, endMs) ?? (!refused(does.policy) && await watched(chat) ? { from, to: endMs } : null);
    if (!window) await does.note();
    return window ? [{ chat, window }] : [];
  })).slice(0, CHATS);
  const me = await larkOpenIdOf(app, userId);
  const { appId } = larkConfig(app);
  const personal = personalSpaceId(userId);
  let kept = 0;
  for (const { chat, window } of chats) {
    try {
      // A copy in a shared space they read: reading it again would only duplicate it. Not the one filed there because they
      // said the chat may be shared: it goes on being fed from here, until they take that back.
      if (await sharedCopyFor(app, userId, `lark:chat:${chat.chatId}`, "member-capture")) continue;
      const prev = await cursor(app, userId, chat.chatId);
      const fresh = newer(await fetchMessages(["+chat-messages-list", "--chat-id", chat.chatId, "--order", "asc"], window.from, window.to, { pages: 5, capture: { app, chatId: chat.chatId } }), prev);
      const kind = kindSeen(chat.kind, fresh, me);
      const theirs = await capture({ ...chat, kind });
      // What they said to leave out goes nowhere from here: not stored, not handed to a 关注; nor what a plugin leaves
      // out. While one that has to look does not answer, their cursor stays and the next pass reads it again.
      const screened = await hear(app, { userId, chatId: chat.chatId, name: chat.name, does: theirs, space: async () => (await theirs.place()).spaceId, messages: await seqFilter(fresh, async (m) => await theirs.may(m) || void await theirs.note(m)) })
        .catch((e) => { if (e instanceof MaterialHeld) return null; throw e; });
      if (!screened) continue;
      const { messages: heard } = screened, does = { ...theirs, ...(screened.scope ? theirs.lean(screened.scope) : {}) };
      const reading = await watched(chat);
      const messages = (await seqMap(heard, async (m) => ({ m, policy: screened.policy(m, (await does.of(m)).value) }))).map((x) => (x.policy === "skip" && reading ? { ...x, policy: "store" as const } : x)).filter((x) => x.policy !== "skip");
      // omem's own bot answering them (it @s whoever asked) is not someone talking to them.
      const said = (m: LarkMessage) => !(appId && m.sender?.id === appId);
      const topics = new Set(prev?.topics);
      for (const m of heard) if (m.thread_id && said(m) && involves([m], me)) topics.add(m.thread_id);
      if (messages.length) {
        const place = await does.place(), { spaceId } = place;
        // “（本人）” marks whom the space is read for: them in their own space, the owner in a team space.
        // The message row is shared by every copy: there only the owner's own messages are the owner's.
        const owner = larkConfig(app).ownerOpenId || undefined;
        const own = spaceId === personal;
        const self = own ? me ?? "" : owner;
        const r = await persistChatMessages(app, { chatId: chat.chatId, ...place, name: chat.name, chat: { mode: chat.mode, kind }, messages: messages.map((x) => x.m), owner, self, scope: does.said, scopeBy: does.scopeBy, keeps: does.keeps, ...screened.store });
        await does.stored(r.id);
        // A team space's chat is the team's material, whoever of them it has to do with.
        if (!own || messages.some(({ m, policy }) => wantsIngest(policy, said(m) && involves([m], me, topics)))) {
          if (r.id && r.status !== "unchanged") touched.set(spaceId, (touched.get(spaceId) ?? new Set()).add(r.id));
          // A chat put aside at a new month (lark-chat-roll.ts) got its last lines in this batch too.
          for (const id of r.written) touched.set(spaceId, (touched.get(spaceId) ?? new Set()).add(id));
        }
        kept += messages.length;
      }
      await saveCursor(app, userId, chat.chatId, fresh, prev, topics);
      // A group in someone's 关注 (his own, the owner's) gets what his capture saw first: each message once,
      // whichever path sees it first (lark-watch.ts). Private chats are never in a 关注.
      // Those kept here that look for them go to their 有人找你, when they have it on (lark-mentions.ts).
      if (heard.length) await dispatchLarkMessages(app, { route: "member", userId, chatId: chat.chatId, name: chat.name, messages: heard, kind: chat.mode === "p2p" ? "p2p" : "group",
        kept: messages.map((x) => x.m), listened: chat.mode !== "p2p" && await chatListened(app, chat.chatId) });
    } catch (e) {
      console.warn(`[omem] 读取 ${await userName(app, userId)} 的飞书会话失败 ${chat.name}：${(e as Error).message}`);
    }
  }
  return kept;
}

/**
 * Everyone (but the owner, whose capture is lark-personal.ts) with a working connection that has
 * something to capture; not an account that is disabled or still waiting for approval, though its token is here.
 */
export async function pollMembers(app: App) {
  const members = await seqFilter(await listConnections(app), async (c) => c.provider === "lark" && c.userId !== "owner" && activeUser(await findUser(app, c.userId)));
  await tellPolicyChange(app, (await seqMap(members, async (c) => ({ userId: c.userId, types: await chatTypes(app, c.userId, await usableFeatures(app, c)) }))).filter((p) => p.types.length));
  let people = 0;
  for (const c of members) {
    if (c.status !== "active") continue;
    const usable = await usableFeatures(app, c);
    if (!(await otherKinds(app, c.userId, usable)).length && !(await chatTypes(app, c.userId, usable)).length) continue;
    try {
      await captureForMember(app, c.userId);
      people++;
    } catch (e) {
      console.warn(`[omem] ${await userName(app, c.userId)} 的飞书采集失败：${(e as Error).message}`);
    }
  }
  return people;
}
