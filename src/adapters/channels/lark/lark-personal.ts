import { hostCaptureSpace as chatSpace, sharedCopyFor } from "../../../kernel/identity/capture-space.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleIngest } from "../../../kernel/agent/jobs.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { json, now } from "../../../core/util.ts";
import type { CapturePolicy } from "../../../core/config.ts";
import { chatSettings } from "../../../kernel/agent/session/threads.ts";
import { importFile, importUrl } from "../../../context/sources/import.ts";
import { findSourceByUri, upsertSource } from "../../../context/sources/store.ts";
import { larkCli } from "./lark-cli.ts";
import { docSkipper } from "./docs/lark-doc-filter.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { persistChatMessages, isApp, keepResources, learnPeople, mentionIds, messageText, quotedMessages, timeMs, type LarkMessage, type ResourceRef } from "./messages/lark-messages.ts";
import { routeWatchedMessages, type ChatMessage } from "./messages/lark-watch.ts";
import { queueMention } from "./messages/lark-mentions.ts";
import { emitChannelEvents, groupUserCount, type ChannelEvent } from "../../../kernel/channels/events.ts";
import { capturedUser } from "./auth/lark-readers-sync.ts";
import { getSubscriptions, type ChatKind, type LarkChat, ownBotChat, listLarkChats, capturePolicyFor, setCapturePolicy, planBackfill, startBackfill, ownerOpenId } from "./personal/chats.ts";
import { fetchMessages, cursor, saveCursor, newer, DOC_LINK } from "./personal/messages.ts";
import { larkConfig } from "./module/config.ts";

export {
  type Subscription, getSubscriptions, setSubscriptions, setSubscribed, setChatSpace, type ChatKind, CHAT_KIND_LABELS, POLICY_LABELS, type LarkChat, ownBotChat,
  chatKind, listLarkChats, capturePolicyFor, setCapturePolicy, capturedChats, requestBackfill, backfillStatus, backfillTick, startBackfill, backfillOverview,
  ownerOpenId,
} from "./personal/chats.ts";
export { fetchMessages } from "./personal/messages.ts";

/**
 * Read-only capture of the owner's own Feishu through lark-cli (user identity).
 * Nothing is ever sent from the owner's account.
 *
 * - Messages: every chat with new messages (mode "all", minus excluded chats)
 *   or only chosen chats ("subscribed"). Each chat — group or private — is one
 *   chat source; each poll fetches only what is newer than that chat's cursor,
 *   plus replies in its recent topics. Images and files are downloaded and
 *   imported; Feishu docs linked in messages are imported. Watched chats hand
 *   their new messages to their handler.
 * - Calendar: upcoming and recent events become event sources.
 * - Minutes (妙记): new minutes with summary, todos and transcript become
 *   meeting sources.
 *
 * Everything new goes to the ingest role, which turns it into memories and
 * items.
 */

export { messageText, timeMs };

async function importLinkedDocs(app: App, spaceId: string, text: string): Promise<string[]> {
  const ids: string[] = [];
  const urls = new Set(text.match(DOC_LINK) ?? []);
  if (!urls.size) return ids;
  const { userId } = hostAccount(app);
  const skip = docSkipper(app, userId);
  for (const url of urls) {
    if (await skip(url).catch(() => null)) continue;
    // Also one filed into another space since (source_locations remembers where it came from).
    const updatedAt = findSourceByUri(app, spaceId, url)?.updatedAt ?? (await import("./docs/lark-docs.ts")).findLarkDoc(app, spaceId, url, true)?.updated_at;
    // A doc linked again within a day is not re-read.
    if (updatedAt && Date.now() - Date.parse(updatedAt) < 86400_000) continue;
    try {
      const r = await importUrl(app, spaceId, url, { archive: true, user: userId, skip });
      ids.push(r.id, ...(r.related ?? []));
    } catch (e) {
      console.warn(`[omem] 读取飞书文档失败 ${url}：${(e as Error).message}`);
    }
  }
  return ids;
}

// ---- polling ----------------------------------------------------------------------

/** Which space a chat's messages go to: watch rule, subscription, group mapping, then the capture default. */
export { hostCaptureSpace as chatSpace } from "../../../kernel/identity/capture-space.ts";

type CaptureCtx = { endMs: number; touched: Map<string, Set<string>>; owner?: string };

/** Whether the ingest role should see this batch, given the chat's policy and whether the owner is in it. */
const wantsIngest = (policy: CapturePolicy, involved: boolean) => policy === "ingest" || (policy === "involved" && involved);

export async function capturedRuleMessage(app: App, chat: NonNullable<ChannelEvent["chat"]>, m: LarkMessage, owner?: string): Promise<ChannelEvent> {
  const senderId = m.sender?.id;
  const byOwner = !!owner && senderId === owner;
  const kind = isApp(m) ? "bot" : byOwner ? "owner" : "user";
  const email = senderId ? one<{ email: string | null }>(app.db, "select email from lark_people where cli_open_id = ?", senderId)?.email ?? null : null;
  const text = messageText(m);
  const botMention = chat.kind === "group" && m.mentions?.length
    ? await (await import("./bot/lark-bots.ts")).capturedBotMention(app, chat.id, m, byOwner) : { mentionsBot: false };
  return {
    key: `lark:${m.message_id}`,
    kind: "message",
    at: new Date(timeMs(m.create_time)).toISOString(),
    chat: chat.kind === "group" && !("users" in chat) ? { ...chat, users: groupUserCount(app, chat.id) } : chat,
    sender: { id: senderId, name: m.sender?.name ?? senderId ?? "?", email, kind, guest: kind === "user" && !capturedUser(app, senderId ?? null) },
    message: { id: m.message_id, text, type: m.msg_type, mentionsOwner: !!owner && mentionIds(m).includes(owner), ...botMention, topicId: m.thread_id ?? null, cardTitle: /<card title="([^"]*)"/.exec(text)?.[1] ?? null },
    via: "capture",
  };
}

/** Rule events for a captured batch: the chat when it is read for the first time, then each message. */
async function ruleEvents(app: App, chat: LarkChat, messages: LarkMessage[], owner: string | undefined, first: boolean) {
  const where = { id: chat.chatId, name: chat.name, kind: chat.mode === "p2p" ? ("p2p" as const) : ("group" as const),
    users: chat.mode === "p2p" ? undefined : groupUserCount(app, chat.chatId) };
  const out: ChannelEvent[] = first ? [{ key: `chat-new:${chat.chatId}`, kind: "chat-new", at: new Date().toISOString(), chat: where, via: "capture" }] : [];
  for (const m of messages) if (m.msg_type !== "system") out.push(await capturedRuleMessage(app, where, m, owner));
  return out;
}

/**
 * Read one chat now (a rule's "capture" action): it is marked as involving the owner, so it is
 * ingested and read on every poll from now on, even when muted.
 */
export async function captureChatNow(app: App, chatId: string, name: string) {
  setCapturePolicy(app, chatId, "ingest");
  const seen = one<{ kind: string; chat_mode: string; muted: number }>(app.db, "select kind, chat_mode, muted from lark_cursors where chat_id = ?", chatId);
  const chat: LarkChat = { chatId, name, mode: seen?.chat_mode || "group", kind: (seen?.kind as ChatKind) || "group", muted: !!seen?.muted };
  const touched = new Map<string, Set<string>>();
  const n = await captureChat(app, chat, { endMs: Date.now(), touched, owner: await ownerOpenId() });
  for (const [spaceId, ids] of touched) scheduleIngest(app, spaceId, [...ids], "规则：优先采集的群", { soon: true });
  return n;
}

async function captureChat(app: App, chat: LarkChat, c: CaptureCtx) {
  const { endMs, touched, owner } = c;
  const cfg = larkConfig(app).capture;
  const policy = capturePolicyFor(app, chat);
  if (policy === "skip") return 0;
  const prev = cursor(app, chat.chatId);
  const startMs = prev?.lastTime ?? endMs - cfg.lookbackHours * 3600_000;
  const dir = cfg.attachments ? mkdtempSync(join(tmpdir(), "omem-lark-")) : undefined;
  try {
    const fetched = await fetchMessages(["+chat-messages-list", "--chat-id", chat.chatId, "--order", "asc"], startMs, endMs, { cwd: dir, download: !!dir, complete: true });
    const fresh = newer(fetched, prev);
    // Replies in topics whose root is older than this window: follow threads seen recently.
    const threads = new Set<string>();
    for (const r of all<{ chat_id: string }>(app.db, "select chat_id from lark_cursors where chat_id like ? and updated_at > ?", `thread:${chat.chatId}:%`, new Date(endMs - 7 * 86400_000).toISOString()))
      threads.add(r.chat_id.split(":").pop()!);
    for (const m of fresh) if (m.thread_id) threads.add(m.thread_id);
    const threadCursors: (() => void)[] = [];
    const replies: LarkMessage[] = [];
    const involvedThreads = new Set<string>();
    const have = new Set(fresh.map((m) => m.message_id));
    for (const t of [...threads].slice(0, 30)) {
      const key = `thread:${chat.chatId}:${t}`;
      const tc = cursor(app, key);
      try {
        const known = fresh.filter((m) => m.thread_id === t);
        // A host in this batch whose replies all came nested needs no second read.
        const got = known.some((m) => m.expanded)
          ? []
          : newer(await fetchMessages(["+threads-messages-list", "--thread", t, "--order", "desc"], tc ? tc.lastTime : startMs, endMs, { pages: 5, timed: false, cwd: dir, download: !!dir }), tc).filter((m) => !have.has(m.message_id));
        for (const m of got) m.thread_id = t;
        replies.push(...got);
        const inThread = [...got, ...known];
        const ownerHere = !!owner && inThread.some((m) => m.sender?.id === owner || mentionIds(m).includes(owner));
        if (ownerHere || one(app.db, "select 1 from lark_cursors where chat_id = ? and involved = 1", key)) involvedThreads.add(t);
        threadCursors.push(() => saveCursor(app, key, chat.name, "thread", inThread, tc, { kind: "thread", involved: ownerHere }));
      } catch (e) {
        console.warn(`[omem] 读取话题失败 ${t}：${(e as Error).message}`);
      }
    }
    // omem's own bot speaks in chats too: its replies and cards are omem's output, not material.
    const ownApp = larkConfig(app).appId;
    const messages = [...fresh, ...replies].filter((m) => !(ownApp && m.sender?.id === ownApp)).sort((a, b) => timeMs(a.create_time) - timeMs(b.create_time));
    // A p2p chat whose other side only ever speaks as an app is a bot chat (notifications), whatever the listing said.
    let kind = chat.kind;
    const others = messages.filter((m) => m.sender?.id !== owner && m.msg_type !== "system");
    if (kind === "p2p" && others.length && others.every(isApp)) kind = "bot";
    const involved = !!owner && messages.some((m) => m.sender?.id === owner || mentionIds(m).includes(owner) || (m.thread_id && involvedThreads.has(m.thread_id)));
    // The chat cursor follows the listing itself; nested replies can be newer than hosts not fetched yet.
    const commitCursors = () => {
      saveCursor(app, chat.chatId, chat.name, chat.mode, fresh.filter((m) => !m.nested), prev, { kind, muted: chat.muted, involved, oldestMs: startMs });
      for (const commit of threadCursors) commit();
    };
    if (!messages.length) { commitCursors(); return 0; }

    const finalPolicy = kind === chat.kind ? policy : capturePolicyFor(app, { ...chat, kind });
    const ingest = wantsIngest(finalPolicy, involved);
    const spaceId = chatSpace(app, "lark", chat.chatId);
    const ids = touched.get(spaceId) ?? new Set<string>();
    const resources = dir ? await keepResources(app, spaceId, chat.chatId, messages, dir, ingest) : new Map<string, Record<string, ResourceRef>>();
    await quotedMessages(app, chat.chatId, messages, owner);
    const linked: string[] = [];
    for (const m of messages) {
      if (cfg.docs && ingest) linked.push(...(await importLinkedDocs(app, spaceId, messageText(m))));
    }
    const r = persistChatMessages(app, { chatId: chat.chatId, spaceId, name: chat.name, messages, owner, resources });
    commitCursors();
    await learnPeople(app, messages);
    // Only what the policy says is worth understanding goes to the ingest role; the rest stays searchable.
    if (ingest) {
      if (r.id) ids.add(r.id);
      // A chat put aside at a new month (lark-chat-roll.ts) got its last lines in this batch too.
      for (const id of r.written) ids.add(id);
      for (const refs of resources.values()) for (const ref of Object.values(refs)) if (ref.sourceId) ids.add(ref.sourceId);
      for (const id of linked) ids.add(id);
      touched.set(spaceId, ids);
    }
    // First time this chat is read: queue its history if its policy asks for that.
    if (!prev) planBackfill(app, chat.chatId, finalPolicy, startMs);

    const watched: ChatMessage[] = messages.map((m) => ({
      id: m.message_id,
      time: m.create_time,
      sender: m.sender?.name ?? m.sender?.id ?? "?",
      senderId: m.sender?.id,
      text: messageText(m),
      topicId: m.thread_id,
      mentions: mentionIds(m),
    }));
    await routeWatchedMessages(app, chat.chatId, chat.name, watched, { ownerId: c.owner });
    // Mark the batch as judging before waking a mention found by search; do not wait for the rules.
    // Building the events may read a message through the bot (an @ of it), so they are ready first.
    const events = await ruleEvents(app, chat, messages, owner, !prev).catch(() => null);
    if (events) void emitChannelEvents(app, events).catch(() => {});
    if (kind === "p2p" || kind === "group" || kind === "topic") queueMention(app, { id: chat.chatId, name: chat.name, kind: kind === "p2p" ? "p2p" : "group" }, messages, owner);
    return messages.length;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

let polling = false;
export async function pollLark(app: App) {
  // A long first read must not overlap with the next scheduled one.
  if (polling) return { chats: 0, messages: 0, spaces: [], skipped: "上一次采集还没结束" };
  polling = true;
  try {
    return await pollLarkOnce(app);
  } finally {
    polling = false;
  }
}

async function pollLarkOnce(app: App) {
  const cfg = larkConfig(app).capture;
  const endMs = Date.now();
  const touched = new Map<string, Set<string>>();
  const subs = getSubscriptions(app);
  const exclude = new Set(cfg.exclude);
  const owner = await ownerOpenId();
  // Mentions of the owner anywhere first, even in muted chats that are not read automatically.
  await captureMentions(app, endMs, touched, owner).catch((e) => console.warn("[omem] 飞书 @我 消息读取失败：", (e as Error).message));
  // Docs the owner opened lately: what they read matters, linked in a chat or not.
  if (cfg.docs && cfg.recentDocs) await captureRecentDocs(app, touched).catch((e) => console.warn("[omem] 读取最近打开的飞书文档失败：", (e as Error).message));

  let chats: LarkChat[] = [];
  const listed = cfg.mode === "all" ? await listLarkChats(app, Math.max(1, Math.ceil(cfg.maxChats / 100))) : [];
  const byId = new Map(listed.map((c) => [c.chatId, c]));
  // Chats not in this listing: what capture learned about them before.
  const known = (chatId: string, name: string): LarkChat => {
    const seen = one<{ kind: string; chat_mode: string; muted: number }>(app.db, "select kind, chat_mode, muted from lark_cursors where chat_id = ?", chatId);
    return byId.get(chatId) ?? { chatId, name, mode: seen?.chat_mode || "group", kind: (seen?.kind as ChatKind) || "group", muted: !!seen?.muted };
  };
  if (cfg.mode === "all") chats = listed.filter((c) => !exclude.has(c.chatId) && capturePolicyFor(app, c) !== "skip").slice(0, cfg.maxChats);
  else if (cfg.mode === "subscribed") chats = subs.map((s) => known(s.chatId, s.name));
  // Watched and subscribed chats are explicit opt-ins: always read, even when muted.
  for (const r of all<{ chat_id: string }>(app.db, "select chat_id from chat_settings where channel = 'lark-watch' and json_extract(settings, '$.contexts') is not null"))
    if (!chats.some((c) => c.chatId === r.chat_id)) chats.push(known(r.chat_id, r.chat_id));
  // So are chats a rule or the owner set to be ingested.
  for (const r of all<{ chat_id: string; name: string | null }>(app.db, "select s.chat_id, c.name from chat_settings s left join lark_cursors c on c.chat_id = s.chat_id where s.channel = 'lark-capture' and json_extract(s.settings, '$.policy') = 'ingest'"))
    if (!chats.some((c) => c.chatId === r.chat_id) && !exclude.has(r.chat_id)) chats.push(known(r.chat_id, r.name ?? r.chat_id));
  for (const s of subs) if (!chats.some((c) => c.chatId === s.chatId) && !exclude.has(s.chatId)) chats.push(known(s.chatId, s.name));

  let quiet = 0;
  let read = 0;
  let messages = 0;
  for (const chat of chats) {
    try {
      const n = await captureChat(app, chat, { endMs, touched, owner });
      read++;
      messages += n;
      // Chats come most recently active first: a run of quiet chats that were read before means the rest are quiet too.
      quiet = n || !cursor(app, chat.chatId) ? 0 : quiet + 1;
      if (cfg.mode === "all" && quiet >= cfg.quietStop) break;
    } catch (e) {
      console.warn(`[omem] 读取飞书会话失败 ${chat.name}：${(e as Error).message}`);
    }
  }

  // History the owner asked for (or new chats whose policy wants it) goes on in its own loop.
  startBackfill(app);
  if (cfg.calendar) await captureCalendar(app, touched).catch((e) => console.warn("[omem] 飞书日程读取失败：", (e as Error).message));
  if (cfg.minutes) await captureMinutes(app, touched).catch((e) => console.warn("[omem] 飞书妙记读取失败：", (e as Error).message));
  // Linked docs that had no permission before (at most every 6 hours).
  if (cfg.docs)
    await import("./docs/lark-docs.ts")
      .then((m) => m.retryMissingDocs(app))
      .then((r) => {
        for (const d of r.imported) touched.set(d.spaceId, (touched.get(d.spaceId) ?? new Set()).add(d.id));
      })
      .catch((e) => console.warn("[omem] 重试飞书文档失败：", (e as Error).message));

  for (const [spaceId, ids] of touched) scheduleIngest(app, spaceId, [...ids], "", { origin: "飞书新消息、日程或妙记" });
  return { chats: read, messages, spaces: [...touched.keys()] };
}

async function captureMentions(app: App, endMs: number, touched: Map<string, Set<string>>, owner: string | undefined) {
  const since = Number(one<{ value: string }>(app.db, "select value from kv where key = 'lark_mentions_since_ms'")?.value ?? endMs - 24 * 3600_000);
  if (!owner) return []; // identity/auth failure must not advance discovery
  const own = ownBotChat(app);
  const found = (await fetchMessages(["+messages-search", "--at-chatter-ids", owner, "--chat-type", "group"], since - 1, endMs, { complete: true })).filter(
    (m) => m.chat_id && m.chat_id !== own && mentionIds(m).includes(owner),
  );
  for (const m of found) {
    if (chatSettings(app, "lark-capture", m.chat_id!).policy === "skip") continue;
    const r = persistChatMessages(app, { chatId: m.chat_id!, spaceId: chatSpace(app, "lark", m.chat_id!), name: m.chat_name ?? m.chat_id!, messages: [m], owner });
    if (r.id) touched.set(r.spaceId, (touched.get(r.spaceId) ?? new Set()).add(r.id));
    // Found ahead of the read of the chat itself, which is what hands messages to the rules.
    queueMention(app, { id: m.chat_id!, name: m.chat_name ?? m.chat_id!, kind: "group" }, [m], owner, { ahead: true });
  }
  await learnPeople(app, found);
  run(app.db, "insert into kv(key,value) values('lark_mentions_since_ms', ?) on conflict(key) do update set value = excluded.value", String(endMs));
  return found;
}

/** New docs read per poll; the rest come in the next polls. */
const RECENT_DOCS_PER_POLL = 10;

/**
 * `who`: someone else's capture (lark-member-capture.ts, run inside their Feishu context): into their
 * space, with their own state keys; what a shared space they read already holds is not stored again.
 */
export type CaptureFor = { userId: string; spaceId: string };
const forKey = (key: string, who?: CaptureFor) => (who ? `${key}:${who.userId}` : key);
const ownerSpace = (app: App) => {
  const { space } = larkConfig(app).capture;
  return findSpace(app, space) ? space : "personal";
};

/**
 * Docs the owner opened in the last `recentDocsDays` (lark-cli `drive +search --opened-since`,
 * newest first): each one not saved yet is read into the capture space. Once saved, the daily
 * docs check keeps it current; opening it again does not read it again.
 */
export async function captureRecentDocs(app: App, touched: Map<string, Set<string>>, who?: CaptureFor) {
  const cfg = larkConfig(app).capture;
  const spaceId = who?.spaceId ?? ownerSpace(app);
  const user = who ? who.userId : hostAccount(app).userId;
  const skip = docSkipper(app, user);
  let token: string | undefined;
  let read = 0;
  for (let page = 0; page < 3 && read < RECENT_DOCS_PER_POLL; page++) {
    const v = await larkCli(["drive", "+search", "--as", "user", "--query", "", "--opened-since", `${cfg.recentDocsDays}d`, "--sort", "open_time", "--doc-types", "docx,doc,wiki", "--page-size", "20", ...(token ? ["--page-token", token] : []), "--format", "json"]);
    const d = v.data ?? v;
    if (page === 0 && !who) noteOpenedDocs(app, ((d.results ?? []) as Record<string, any>[]).map((r) => String(r.result_meta?.url ?? r.url ?? "")).filter((u) => /^https?:\/\//.test(u)));
    for (const r of (d.results ?? []) as Record<string, any>[]) {
      if (read >= RECENT_DOCS_PER_POLL) break;
      const url = String(r.result_meta?.url ?? r.url ?? "");
      if (!/^https?:\/\//.test(url)) continue;
      const seenKey = forKey(`lark_recent_doc:${url}`, who);
      if (one(app.db, "select 1 from kv where key = ?", seenKey) || one(app.db, "select 1 from sources where uri = ? and space_id = ?", url, spaceId) || (!who && one(app.db, "select 1 from sources where uri = ?", url))) continue;
      // Left out by its reader: not read, and not counted against this pass.
      if (await skip(url).catch(() => null)) continue;
      try {
        const s = await importUrl(app, spaceId, url, { archive: true, user, skip });
        touched.set(spaceId, new Set([...(touched.get(spaceId) ?? []), s.id, ...(s.related ?? [])]));
      } catch (e) {
        console.warn(`[omem] 读取最近打开的飞书文档失败 ${url}：${(e as Error).message}`);
      }
      // Tried once either way: a doc without permission is left to the missing-docs retry.
      run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", seenKey, now());
      read++;
    }
    if (!d.has_more || !d.page_token) break;
    token = d.page_token;
  }
  return read;
}

/**
 * When the owner last opened a document, as close as the search allows: it has no open time, but
 * comes sorted by it. A document that enters the first page (it was not there last poll) was opened
 * now: kv `lark_doc_opened:<url>`. The work state's facts read these (agents/work-state.ts).
 */
export function noteOpenedDocs(app: App, urls: string[]) {
  const before = new Set(json<string[]>(one<{ value: string }>(app.db, "select value from kv where key = 'lark_doc_open_top'")?.value ?? "[]", []));
  const at = now();
  for (const url of urls) if (!before.has(url)) run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", `lark_doc_opened:${url}`, at);
  run(app.db, "insert into kv(key,value) values('lark_doc_open_top', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(urls));
}

function hourlyDue(app: App, key: string, minutes = 60) {
  const last = one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value;
  if (last && Date.now() - Date.parse(last) < minutes * 60_000) return false;
  run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, now());
  return true;
}

/** Calendar events from yesterday to a week ahead: one event source each, updated when the event changes. */
export async function captureCalendar(app: App, touched: Map<string, Set<string>>, who?: CaptureFor) {
  if (!hourlyDue(app, forKey("lark_calendar_at", who))) return 0;
  const start = new Date(Date.now() - 86400_000).toISOString();
  const end = new Date(Date.now() + 7 * 86400_000).toISOString();
  const v = await larkCli(["calendar", "+agenda", "--start", start, "--end", end, "--as", "user", "--format", "json"]);
  const events = (v.data?.events ?? v.data?.items ?? v.data ?? []) as Record<string, any>[];
  if (!Array.isArray(events)) return 0;
  const spaceId = who?.spaceId ?? ownerSpace(app);
  let n = 0;
  for (const e of events) {
    const id = e.event_id ?? e.id;
    if (!id) continue;
    if (who && sharedCopyFor(app, who.userId, `lark:event:${id}`, "member-capture")) continue;
    const when = (t: any) => (t?.date_time ?? t?.datetime ?? (t?.timestamp ? new Date(Number(t.timestamp) * 1000).toISOString() : t?.date) ?? (typeof t === "string" ? t : "")) as string;
    const attendees = (e.attendees ?? []).map((a: any) => a.display_name ?? a.name ?? a.user_id ?? "").filter(Boolean);
    const text = [
      `# ${e.summary ?? e.title ?? "（无标题日程）"}`,
      "",
      `- 时间：${when(e.start_time)} → ${when(e.end_time)}`,
      e.location?.name || e.location ? `- 地点：${e.location?.name ?? e.location}` : "",
      e.organizer?.display_name || e.event_organizer?.display_name ? `- 组织者：${e.organizer?.display_name ?? e.event_organizer?.display_name}` : "",
      attendees.length ? `- 参与者：${attendees.join("、")}` : "",
      e.vchat?.meeting_url ? `- 会议链接：${e.vchat.meeting_url}` : "",
      e.status ? `- 状态：${e.status}` : "",
      "",
      String(e.description ?? "").trim(),
    ]
      .filter((l) => l !== "")
      .join("\n");
    const r = upsertSource(app, { archive: true, spaceId, kind: "event", uri: `lark:calendar:${id}`, title: `日程：${e.summary ?? e.title ?? id}`, text, meta: { via: "lark-cli", start: when(e.start_time) } });
    if (r.status !== "unchanged") {
      touched.set(spaceId, new Set([...(touched.get(spaceId) ?? []), r.id]));
      n++;
    }
  }
  return n;
}

/** Minutes the owner owns or joined since the last check: summary, todos and transcript. */
export async function captureMinutes(app: App, touched: Map<string, Set<string>>, who?: CaptureFor) {
  if (!hourlyDue(app, forKey("lark_minutes_at", who))) return 0;
  const sinceKey = forKey("lark_minutes_since", who);
  const seenKey = forKey("lark_minutes_seen", who);
  const since = one<{ value: string }>(app.db, "select value from kv where key = ?", sinceKey)?.value ?? new Date(Date.now() - 7 * 86400_000).toISOString();
  const seen = new Set<string>(json(one<{ value: string }>(app.db, "select value from kv where key = ?", seenKey)?.value, []));
  const tokens = new Map<string, string>();
  for (const flag of ["--owner-ids", "--participant-ids"]) {
    const v = await larkCli(["minutes", "+search", flag, "me", "--start", since, "--page-size", "30", "--as", "user", "--format", "json"]);
    for (const it of (v.data?.items ?? []) as Record<string, any>[]) {
      const t = it.minute_token ?? it.token;
      if (t && !seen.has(t)) tokens.set(t, it.title ?? t);
    }
  }
  const spaceId = who?.spaceId ?? ownerSpace(app);
  let n = 0;
  for (const [token, title] of tokens) {
    if (who && sharedCopyFor(app, who.userId, `lark:minutes:${token}`, "member-capture")) {
      seen.add(token);
      continue;
    }
    try {
      const m = await minutesText(token, title);
      const r = upsertSource(app, { archive: true, spaceId, kind: "meeting", uri: `lark:minutes:${token}`, title: `妙记：${m.title}`, text: m.text, meta: { via: "lark-cli", minuteToken: token } });
      touched.set(spaceId, new Set([...(touched.get(spaceId) ?? []), r.id]));
      seen.add(token);
      n++;
    } catch (e) {
      console.warn(`[omem] 读取妙记 ${token} 失败：${(e as Error).message}`);
    }
  }
  // A meeting's record may have taken some minutes meanwhile (minutesSeen): keep those too.
  for (const t of json<string[]>(one<{ value: string }>(app.db, "select value from kv where key = ?", seenKey)?.value, [])) seen.add(t);
  run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", seenKey, JSON.stringify([...seen].slice(-500)));
  run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", sinceKey, new Date(Date.now() - 86400_000).toISOString());
  return n;
}

/** One minutes' summary, todos, chapters and transcript as text (owner identity, read-only). */
export async function minutesText(token: string, fallbackTitle = token): Promise<{ title: string; text: string }> {
  const dir = mkdtempSync(join(tmpdir(), "omem-minutes-"));
  try {
    const v = await larkCli(["minutes", "+detail", "--minute-tokens", token, "--summary", "--todo", "--chapter", "--transcript", "--output-dir", dir, "--overwrite", "--as", "user", "--format", "json"], 180_000, dir);
    const m = ((v.data?.minutes ?? []) as Record<string, any>[])[0] ?? {};
    const a = m.artifacts ?? {};
    let transcript = "";
    const file = a.transcript_file ? (existsSync(a.transcript_file) ? a.transcript_file : join(dir, a.transcript_file)) : null;
    if (file && existsSync(file)) transcript = readFileSync(file, "utf8");
    const todos = (a.todos ?? []).map((t: any) => `- ${t.content ?? t.text ?? JSON.stringify(t)}`).join("\n");
    const chapters = (a.chapters ?? []).map((c: any) => `- ${c.title ?? ""}${c.summary ? `：${c.summary}` : ""}`).join("\n");
    const title = m.title ?? fallbackTitle;
    const text = [`# ${title}`, a.summary ? `## 总结\n\n${a.summary}` : "", todos ? `## 待办\n\n${todos}` : "", chapters ? `## 章节\n\n${chapters}` : "", transcript ? `## 逐字稿\n\n${transcript}` : ""].filter(Boolean).join("\n\n");
    return { title, text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Minutes already kept (as their own source or inside a meeting's record): the hourly capture skips them. */
export function minutesSeen(app: App, token: string, add = false) {
  const seen: string[] = json(one<{ value: string }>(app.db, "select value from kv where key = 'lark_minutes_seen'")?.value, []);
  if (!add) return seen.includes(token);
  if (!seen.includes(token)) run(app.db, "insert into kv(key,value) values('lark_minutes_seen', ?) on conflict(key) do update set value = excluded.value", JSON.stringify([...seen, token].slice(-500)));
  return true;
}

/** Recent messages of chats that are not subscribed yet, for the curator role to judge. */
export async function previewUnsubscribed(app: App, maxChats = 30) {
  const subscribed = new Set(getSubscriptions(app).map((s) => s.chatId));
  const excluded = new Set<string>(json(one<{ value: string }>(app.db, "select value from kv where key = 'lark_curate_excluded'")?.value, []));
  const chats = (await listLarkChats(app)).filter((c) => c.mode !== "p2p" && !c.muted && !subscribed.has(c.chatId) && !excluded.has(c.chatId)).slice(0, maxChats);
  const end = Date.now();
  const out: { chatId: string; name: string; preview: string[] }[] = [];
  for (const c of chats) {
    try {
      const msgs = await fetchMessages(["+chat-messages-list", "--chat-id", c.chatId, "--order", "desc"], end - 3 * 86400_000, end, { pages: 1 });
      out.push({ chatId: c.chatId, name: c.name, preview: msgs.slice(0, 12).reverse().map((m) => `${m.sender?.name ?? "?"}: ${messageText(m).replace(/\n/g, " ").slice(0, 120)}`) });
    } catch {
      out.push({ chatId: c.chatId, name: c.name, preview: [] });
    }
  }
  return out;
}
