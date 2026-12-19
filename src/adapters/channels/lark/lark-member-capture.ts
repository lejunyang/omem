import { scheduleIngest } from "../../../kernel/agent/jobs.ts";
import { usableFeatures } from "../../../kernel/identity/connections/connections.ts";
import { asLarkUser } from "./auth/lark-user.ts";
import { findUser, personalSpaceId, userName } from "../../../core/users.ts";
import { larkOpenIdOf } from "./identity/open-id.ts";
import { findConnection, listConnections } from "../../../kernel/identity/vault.ts";
import type { App } from "../../../core/app.ts";
import { captureSpace, sharedCopyFor } from "../../../kernel/identity/capture-space.ts";
import { one, run } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { larkCli } from "./lark-cli.ts";
import { mentionIds, messageText, persistChatMessages, timeMs, type LarkMessage } from "./messages/lark-messages.ts";
import { routeWatchedMessages } from "./messages/lark-watch.ts";
import { chatListened } from "../../../loops/intake/listen.ts";
import { docCaptureOf } from "./docs/lark-doc-filter.ts";
import { captureCalendar, captureMinutes, captureRecentDocs, fetchMessages } from "./lark-personal.ts";
import { larkConfig } from "./module/config.ts";

/**
 * Capture for the people who connected Feishu (docs/v2/kernel/multi-user.md, “多用户采集与去重”), with their
 * own token. Chats only when they turned capture on in the account page (`larkCapture`: group chats,
 * private chats or both; granting the messages features alone saves nothing), and only the kinds they
 * granted: their recently active chats go to their personal space, or to a space
 * the chat is bound to when they may capture there. A chat that already has a copy in a space they
 * can read (a group the owner or the bot captures into a project space) is not read again: they are
 * only recorded as able to see it (source_viewers). Their cursors are their own (kv), so the owner's
 * capture is untouched; rules and subscriptions stay the owner's. New messages of a group some 关注 reads
 * (theirs with 观察自己的群, or the owner's) are handed to it as the owner's capture hands them.
 */
const CHATS = 30;
const LOOKBACK_MS = 3 * 86400_000;

type Cursor = { lastTime: number; lastIds: string[] };
const cursorKey = (userId: string, chatId: string) => `lark_member_cursor:${userId}:${chatId}`;
function cursor(app: App, userId: string, chatId: string): Cursor | null {
  return json<Cursor | null>(one<{ value: string }>(app.db, "select value from kv where key = ?", cursorKey(userId, chatId))?.value, null);
}
function saveCursor(app: App, userId: string, chatId: string, messages: LarkMessage[], prev: Cursor | null) {
  const last = messages.length ? Math.max(...messages.map((m) => timeMs(m.create_time))) : (prev?.lastTime ?? Date.now());
  const value: Cursor = { lastTime: last, lastIds: messages.filter((m) => timeMs(m.create_time) === last).map((m) => m.message_id) };
  run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", cursorKey(userId, chatId), JSON.stringify(value));
}
const newer = (messages: LarkMessage[], c: Cursor | null) => (c ? messages.filter((m) => timeMs(m.create_time) > c.lastTime || (timeMs(m.create_time) === c.lastTime && !c.lastIds.includes(m.message_id))) : messages);

/** One person's pass; returns how many messages were kept. */
export async function captureForMember(app: App, userId: string) {
  const c = findConnection(app, userId, "lark");
  const features = c ? usableFeatures(app, c) : [];
  return asLarkUser(app, userId, async () => {
    const touched = new Map<string, Set<string>>();
    const types = chatTypes(app, userId, features);
    const kept = types.length ? await captureChats(app, userId, touched, types) : 0;
    // Their calendar, minutes and the documents they opened lately, as for the owner, into their space.
    const who = { userId, spaceId: personalSpaceId(userId) };
    if (features.includes("calendar")) await captureCalendar(app, touched, who).catch((e) => console.warn(`[omem] ${userName(app, userId)} 的飞书日程读取失败：${(e as Error).message}`));
    if (features.includes("minutes")) await captureMinutes(app, touched, who).catch((e) => console.warn(`[omem] ${userName(app, userId)} 的妙记读取失败：${(e as Error).message}`));
    if (features.includes("docs") && docCaptureOf(app, userId).on) await captureRecentDocs(app, touched, who).catch((e) => console.warn(`[omem] ${userName(app, userId)} 最近打开的飞书文档读取失败：${(e as Error).message}`));
    for (const [spaceId, ids] of touched) scheduleIngest(app, spaceId, [...ids], "", { origin: `${userName(app, userId)}的飞书新消息、日程或妙记` });
    return kept;
  });
}

/** Which chats are saved: what they turned on for capture and also granted. */
export function chatTypes(app: App, userId: string, features: string[]) {
  const on = findUser(app, userId)?.settings.larkCapture ?? {};
  return [...(on.group && features.includes("messages") ? ["group"] : []), ...(on.p2p && features.includes("messages-p2p") ? ["p2p"] : [])];
}

/** Their recently active chats; returns how many messages were kept. */
async function captureChats(app: App, userId: string, touched: Map<string, Set<string>>, types: string[]) {
  const v = await larkCli(["im", "+chat-list", "--as", "user", "--types", types.join(","), "--sort", "active_time", "--page-size", String(CHATS), "--format", "json"]);
  const chats = ((v.data?.chats ?? []) as { chat_id: string; name?: string; chat_mode?: string }[]).slice(0, CHATS);
  const me = larkOpenIdOf(app, userId);
  const endMs = Date.now();
  let kept = 0;
  for (const chat of chats) {
    try {
      // A copy in a shared space they read: reading it again would only duplicate it.
      if (sharedCopyFor(app, userId, `lark:chat:${chat.chat_id}`, "member-capture")) continue;
      const prev = cursor(app, userId, chat.chat_id);
      const fresh = newer(await fetchMessages(["+chat-messages-list", "--chat-id", chat.chat_id, "--order", "asc"], prev?.lastTime ?? endMs - LOOKBACK_MS, endMs, { pages: 5 }), prev);
      if (fresh.length) {
        const spaceId = captureSpace(app, "lark", chat.chat_id, userId);
        // “（本人）” marks whom the space is read for: them in their own space, the owner in a team space.
        const self = spaceId === personalSpaceId(userId) ? me : larkConfig(app).ownerOpenId || undefined;
        const r = persistChatMessages(app, { chatId: chat.chat_id, spaceId, name: chat.name || chat.chat_id, messages: fresh, owner: self, userId });
        if (r.id && r.status !== "unchanged") touched.set(spaceId, (touched.get(spaceId) ?? new Set()).add(r.id));
        // A chat put aside at a new month (lark-chat-roll.ts) got its last lines in this batch too.
        for (const id of r.written) touched.set(spaceId, (touched.get(spaceId) ?? new Set()).add(id));
        kept += fresh.length;
      }
      saveCursor(app, userId, chat.chat_id, fresh, prev);
      // A group in someone's 关注 (his own, the owner's) gets what his capture saw first: each message once,
      // whichever path sees it first (lark-watch.ts). Private chats are never in a 关注.
      if (fresh.length && chat.chat_mode !== "p2p" && chatListened(app, chat.chat_id)) {
        await routeWatchedMessages(app, chat.chat_id, chat.name || chat.chat_id, fresh.map((m) => ({
          id: m.message_id,
          time: m.create_time,
          sender: m.sender?.name ?? m.sender?.id ?? "?",
          senderId: m.sender?.id,
          text: messageText(m),
          topicId: m.thread_id,
          mentions: mentionIds(m),
        })));
      }
    } catch (e) {
      console.warn(`[omem] 读取 ${userName(app, userId)} 的飞书会话失败 ${chat.name ?? chat.chat_id}：${(e as Error).message}`);
    }
  }
  return kept;
}

/** What a member capture reads, when granted and not turned off in omem. */
const CAPTURED = ["messages", "messages-p2p", "calendar", "minutes", "docs"];

/**
 * Everyone (but the owner, whose capture is lark-personal.ts) with a working connection that has
 * something to capture; not an account still waiting for approval, though its login brought a token.
 */
export async function pollMembers(app: App) {
  let people = 0;
  for (const c of listConnections(app)) {
    if (c.provider !== "lark" || c.userId === "owner" || c.status !== "active" || findUser(app, c.userId)?.status !== "active") continue;
    const usable = usableFeatures(app, c);
    const others = usable.filter((f) => CAPTURED.includes(f) && !f.startsWith("messages") && (f !== "docs" || docCaptureOf(app, c.userId).on));
    if (!others.length && !chatTypes(app, c.userId, usable).length) continue;
    try {
      await captureForMember(app, c.userId);
      people++;
    } catch (e) {
      console.warn(`[omem] ${userName(app, c.userId)} 的飞书采集失败：${(e as Error).message}`);
    }
  }
  return people;
}
