import { setImmediate as yieldLoop } from "node:timers/promises";
import { seqFilter, seqMap, seqSome } from "../../../core/seq.ts";
import { sharedCopyFor } from "../../../kernel/identity/capture-space.ts";
import { captureBook, LeftOut, noteNotKept, refused, type Bound, type CaptureFacts } from "../../../kernel/identity/capture/rules.ts";
import { judgeWhole, saidOf, wholeId } from "../../../kernel/identity/capture/judge.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { workSpans } from "../../../kernel/runs/work-hours.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleIngest } from "../../../kernel/agent/jobs.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbStart } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { json, now } from "../../../core/util.ts";
import { importFile, importUrl } from "../../../context/sources/import.ts";
import { MaterialHeld } from "../../../kernel/identity/capture/screen.ts";
import { materialIntake } from "../../../kernel/identity/capture/arriving.ts";
import { findSourceByUri, getSource, sourceText, type UpsertInput } from "../../../context/sources/store.ts";
import { larkCli } from "./lark-cli.ts";
import { docRules } from "./docs/lark-doc-filter.ts";
import { hostAccount, personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { groupForm, persistChatMessages, isApp, keepResources, learnPeople, mentionIds, messageText, quotedMessages, timeMs, type LarkMessage, type ResourceRef } from "./messages/lark-messages.ts";
import { dispatchLarkMessages } from "./messages/dispatch.ts";
import { groupUserCount, type ChannelEvent } from "../../../kernel/channels/events.ts";
import { capturedUser } from "./auth/lark-readers-sync.ts";
import { getSubscriptions, type ChatKind, type LarkChat, ownBotChat, listLarkChats, chatCapture, knownChat, setCapturePolicy, involves, kindSeen, wantsIngest, planBackfill, startBackfill, ownerOpenId } from "./personal/chats.ts";
import { fetchMessages, cursor, saveCursor, newer, DOC_LINK } from "./personal/messages.ts";
import { hear } from "./personal/screen.ts";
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

const docOf = async (app: App, id: string) => { const s = await getSource(app, id); return { id, url: s.uri, title: s.title, text: await sourceText(app, id) }; };

async function importLinkedDocs(app: App, spaceId: string, text: string): Promise<string[]> {
  const ids: string[] = [];
  const urls = new Set(text.match(DOC_LINK) ?? []);
  if (!urls.size) return ids;
  const { userId } = await hostAccount(app);
  const { skip, scope, judge, digested } = await docRules(app, userId);
  const { findLarkDoc } = await import("./docs/lark-docs.ts");
  for (const url of urls) {
    if (await skip(url).catch(() => null)) continue;
    // Also one filed into another space since (source_locations remembers where it came from).
    const updatedAt = (await findSourceByUri(app, spaceId, url))?.updatedAt ?? (await findLarkDoc(app, spaceId, url, true))?.updated_at;
    // A doc linked again within a day is not re-read.
    if (updatedAt && Date.now() - Date.parse(updatedAt) < 86400_000) continue;
    try {
      const r = await importUrl(app, spaceId, url, { archive: true, user: userId, skip, scope, judge });
      ids.push(...(await digested(await seqMap([r.id, ...(r.related ?? [])], (id) => docOf(app, id)))));
    } catch (e) {
      if (e instanceof LeftOut || e instanceof MaterialHeld) continue;
      console.warn(`[omem] 读取飞书文档失败 ${url}：${(e as Error).message}`);
    }
  }
  return ids;
}

// ---- polling ----------------------------------------------------------------------

/** Which space a chat's messages go to: watch rule, subscription, group mapping, then the capture default. */
export { hostCaptureSpace as chatSpace } from "../../../kernel/identity/capture-space.ts";

type CaptureCtx = { endMs: number; touched: Map<string, Set<string>>; owner?: string };

export async function capturedRuleMessage(app: App, chat: NonNullable<ChannelEvent["chat"]>, m: LarkMessage, owner?: string): Promise<ChannelEvent> {
  const senderId = m.sender?.id;
  const byOwner = !!owner && senderId === owner;
  const kind = isApp(m) ? "bot" : byOwner ? "owner" : "user";
  const email = senderId ? (await one<{ email: string | null }>(app.db, "select email from lark_people where cli_open_id = ?", senderId))?.email ?? null : null;
  const text = messageText(m);
  const recipients = mentionIds(m);
  const botMention = chat.kind === "group" && m.mentions?.length
    ? await (await import("./bot/lark-bots.ts")).capturedBotMention(app, chat.id, m, byOwner) : { mentionsBot: false };
  return {
    key: `lark:${m.message_id}`,
    kind: "message",
    at: new Date(timeMs(m.create_time)).toISOString(),
    chat: chat.kind === "group" && !("users" in chat) ? { ...chat, users: await groupUserCount(app, chat.id) } : chat,
    sender: { id: senderId, name: m.sender?.name ?? senderId ?? "?", email, kind, guest: kind === "user" && !await capturedUser(app, senderId ?? null) },
    message: { id: m.message_id, text, type: m.msg_type, mentionsOwner: !!owner && recipients.includes(owner),
      ...(recipients.length && { mentions: recipients }), ...(m.parent_id && { parentId: m.parent_id }), ...(m.root_id && { rootId: m.root_id }), ...botMention, ...(m.labels && { labels: m.labels }), topicId: m.thread_id ?? null, cardTitle: /<card title="([^"]*)"/.exec(text)?.[1] ?? null },
    via: "capture",
  };
}

/** Rule events for a captured batch: the chat when it is read for the first time, then each message. */
export async function ruleEvents(app: App, chat: Pick<LarkChat, "chatId" | "name" | "mode">, messages: LarkMessage[], owner: string | undefined, first: boolean) {
  const where = { id: chat.chatId, name: chat.name, kind: chat.mode === "p2p" ? ("p2p" as const) : ("group" as const),
    users: chat.mode === "p2p" ? undefined : await groupUserCount(app, chat.chatId) };
  const out: ChannelEvent[] = first ? [{ key: `chat-new:${chat.chatId}`, kind: "chat-new", at: new Date().toISOString(), chat: where, via: "capture" }] : [];
  for (const [i, m] of messages.entries()) {
    if (i && i % 64 === 0) await yieldLoop();
    if (m.msg_type !== "system") out.push(await capturedRuleMessage(app, where, m, owner));
  }
  return out;
}

/**
 * Read one chat now (a rule's "capture" action): it is marked as involving the owner, so it is
 * ingested and read on every poll from now on, even when muted.
 */
export async function captureChatNow(app: App, chatId: string, name: string) {
  await setCapturePolicy(app, chatId, "ingest");
  const seen = await one<{ kind: string; chat_mode: string; muted: number }>(app.db, "select kind, chat_mode, muted from lark_cursors where chat_id = ?", chatId);
  const chat: LarkChat = { chatId, name, mode: seen?.chat_mode || "group", kind: (seen?.kind as ChatKind) || "group", muted: !!seen?.muted };
  const touched = new Map<string, Set<string>>();
  const n = await captureChat(app, chat, { endMs: Date.now(), touched, owner: await ownerOpenId() });
  for (const [spaceId, ids] of touched) await scheduleIngest(app, spaceId, [...ids], "规则：优先采集的群", { soon: true });
  return n;
}

const unlessHeld = (e: unknown) => { if (e instanceof MaterialHeld) return null; throw e; };

async function captureChat(app: App, chat: LarkChat, c: CaptureCtx) {
  const { touched, owner } = c;
  const cfg = larkConfig(app).capture;
  const { userId } = await hostAccount(app);
  const capture = await chatCapture(app, userId);
  const prev = await cursor(app, chat.chatId);
  const window = await (await capture(chat)).window(prev?.lastTime ?? c.endMs - cfg.lookbackHours * 3600_000, c.endMs);
  if (!window) {
    if (chat.kind !== "own-bot") await (await capture(chat)).note();
    return 0;
  }
  const { from: startMs, to: endMs } = window;
  const dir = cfg.attachments ? mkdtempSync(join(tmpdir(), "omem-lark-")) : undefined;
  try {
    const fetched = await fetchMessages(["+chat-messages-list", "--chat-id", chat.chatId, "--order", "asc"], startMs, endMs, { cwd: dir, download: !!dir, complete: true, capture: { app, chatId: chat.chatId } });
    const fresh = newer(fetched, prev);
    // Replies in topics whose root is older than this window: follow threads seen recently.
    const threads = new Set<string>();
    for (const r of await all<{ chat_id: string }>(app.db, "select chat_id from lark_cursors where chat_id like ? and updated_at > ?", `thread:${chat.chatId}:%`, new Date(endMs - 7 * 86400_000).toISOString()))
      threads.add(r.chat_id.split(":").pop()!);
    for (const m of fresh) if (m.thread_id) threads.add(m.thread_id);
    const threadCursors: (() => unknown)[] = [];
    const replies: LarkMessage[] = [];
    const involvedThreads = new Set<string>();
    const have = new Set(fresh.map((m) => m.message_id));
    for (const t of [...threads].slice(0, 30)) {
      const key = `thread:${chat.chatId}:${t}`;
      const tc = await cursor(app, key);
      try {
        const known = fresh.filter((m) => m.thread_id === t);
        // A host in this batch whose replies all came nested needs no second read.
        const got = known.some((m) => m.expanded)
          ? []
          : newer(await fetchMessages(["+threads-messages-list", "--thread", t, "--order", "desc"], tc ? tc.lastTime : startMs, endMs, { pages: 5, timed: false, cwd: dir, download: !!dir, capture: { app, chatId: chat.chatId } }), tc).filter((m) => !have.has(m.message_id));
        for (const m of got) m.thread_id = t;
        replies.push(...got);
        const inThread = [...got, ...known];
        const ownerHere = involves(inThread, owner);
        if (ownerHere || await one(app.db, "select 1 from lark_cursors where chat_id = ? and involved = 1", key)) involvedThreads.add(t);
        threadCursors.push(() => saveCursor(app, key, chat.name, "thread", inThread, tc, { kind: "thread", involved: ownerHere }));
      } catch (e) {
        console.warn(`[omem] 读取话题失败 ${t}：${(e as Error).message}`);
      }
    }
    // omem's own bot speaks in chats too: its replies and cards are omem's output, not material.
    const ownApp = larkConfig(app).appId;
    const said = [...fresh, ...replies].filter((m) => !(ownApp && m.sender?.id === ownApp)).sort((a, b) => timeMs(a.create_time) - timeMs(b.create_time));
    const kind = kindSeen(chat.kind, said, owner);
    const his = await capture({ ...chat, kind });
    // What he said to leave out goes nowhere: not stored, not handed to the rules or “有人找你”; nor what a plugin leaves
    // out. While one that has to look does not answer, this chat waits: its cursors stay, and the next poll reads it again.
    const wanted = await seqFilter(said, async (m) => await his.may(m, "any") || void await his.note(m));
    const heard = await hear(app, { userId, chatId: chat.chatId, name: chat.name, does: his, space: async () => (await his.place()).spaceId, messages: wanted }).catch(unlessHeld);
    if (!heard) return 0;
    // What only a sentence of his could have kept, and did not.
    const messages = his.book.chatSentences ? await seqFilter(heard.messages, async (m) => (await his.of(m)).value !== "skip") : heard.messages, does = { ...his, ...(heard.scope ? his.lean(heard.scope) : {}) };
    const involved = involves(messages, owner, involvedThreads);
    // The chat cursor follows the listing itself; nested replies can be newer than hosts not fetched yet.
    const commitCursors = async () => {
      await saveCursor(app, chat.chatId, chat.name, chat.mode, fresh.filter((m) => !m.nested), prev, { kind, muted: chat.muted, involved, oldestMs: startMs });
      for (const commit of threadCursors) await commit();
    };
    if (!messages.length) { await commitCursors(); return 0; }

    const ingest = await seqSome(messages, async (m) => wantsIngest(heard.policy(m, (await does.of(m)).value), involves([m], owner, involvedThreads)));
    const place = await does.place(), { spaceId } = place;
    const ids = touched.get(spaceId) ?? new Set<string>();
    const resources = dir ? await keepResources(app, spaceId, chat.chatId, messages, dir, ingest, false, does.said !== "private" && does.said !== "mine") : new Map<string, Record<string, ResourceRef>>();
    await quotedMessages(app, chat.chatId, messages, owner, does.keeps, heard.cover);
    const linked: string[] = [];
    for (const m of messages) {
      if (cfg.docs && ingest) linked.push(...(await importLinkedDocs(app, spaceId, messageText(m))));
    }
    const r = await persistChatMessages(app, { chatId: chat.chatId, ...place, name: chat.name, chat: { mode: chat.mode, kind }, messages, owner, resources, scope: does.said, scopeBy: does.scopeBy, keeps: does.keeps, ...heard.store });
    await does.stored(r.id);
    await commitCursors();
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
    if (!prev) await planBackfill(app, chat.chatId, does.policy.value, startMs);

    await dispatchLarkMessages(app, {
      route: "personal", userId, chatId: chat.chatId, name: chat.name, messages, owner, kind,
      ruleEvents: () => ruleEvents(app, chat, messages, owner, !prev),
    });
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
  const subs = await getSubscriptions(app);
  const exclude = new Set(cfg.exclude);
  const owner = await ownerOpenId();
  const { userId } = await hostAccount(app);
  // Listed before anything is read: what he said about chats by what they are holds for the @s of him too.
  const listing = cfg.mode === "all" ? await listLarkChats(app, Math.max(1, Math.ceil(cfg.maxChats / 100))).then((found) => ({ found }), (error: Error) => ({ error })) : { found: [] };
  // Mentions of the owner anywhere first, even in muted chats that are not read automatically.
  await captureMentions(app, endMs, touched, owner).catch((e) => console.warn("[omem] 飞书 @我 消息读取失败：", (e as Error).message));
  // Docs the owner opened lately: what they read matters, linked in a chat or not.
  if (cfg.docs && cfg.recentDocs) await captureRecentDocs(app, touched).catch((e) => console.warn("[omem] 读取最近打开的飞书文档失败：", (e as Error).message));

  let chats: LarkChat[] = [];
  if ("error" in listing) throw listing.error;
  const listed = listing.found;
  const byId = new Map(listed.map((c) => [c.chatId, c]));
  // Chats not in this listing: what capture learned about them before.
  const known = async (chatId: string, name: string): Promise<LarkChat> => {
    const seen = await one<{ kind: string; chat_mode: string; muted: number }>(app.db, "select kind, chat_mode, muted from lark_cursors where chat_id = ?", chatId);
    return byId.get(chatId) ?? { chatId, name, mode: seen?.chat_mode || "group", kind: (seen?.kind as ChatKind) || "group", muted: !!seen?.muted };
  };
  if (cfg.mode === "all") {
    const capture = await chatCapture(app, userId);
    chats = (await seqFilter(listed, async (c) => {
      if (exclude.has(c.chatId) || c.kind === "own-bot") return false;
      const does = await capture(c), read = !!await does.window((await cursor(app, c.chatId))?.lastTime ?? endMs - cfg.lookbackHours * 3600_000, endMs);
      if (!read) await does.note();
      return read;
    })).slice(0, cfg.maxChats);
  }
  else if (cfg.mode === "subscribed") chats = await seqMap(subs, (s) => known(s.chatId, s.name));
  // Watched and subscribed chats are explicit opt-ins: always read, even when muted.
  for (const r of await all<{ chat_id: string }>(app.db, "select chat_id from chat_settings where channel = 'lark-watch' and json_extract(settings, '$.contexts') is not null"))
    if (!chats.some((c) => c.chatId === r.chat_id)) chats.push(await known(r.chat_id, r.chat_id));
  // So are chats a rule or the owner set to be ingested.
  for (const r of await all<{ chat_id: string; name: string | null }>(app.db, "select s.target chat_id, c.name from capture_settings s left join lark_cursors c on c.chat_id = s.target where s.user_id = ? and s.channel = 'lark' and s.target_kind = 'chat' and s.collect = 'ingest'", userId))
    if (!chats.some((c) => c.chatId === r.chat_id) && !exclude.has(r.chat_id)) chats.push(await known(r.chat_id, r.name ?? r.chat_id));
  for (const s of subs) if (!chats.some((c) => c.chatId === s.chatId) && !exclude.has(s.chatId)) chats.push(await known(s.chatId, s.name));

  let quiet = 0;
  let read = 0;
  let messages = 0;
  for (const chat of chats) {
    try {
      const n = await captureChat(app, chat, { endMs, touched, owner });
      read++;
      messages += n;
      // Chats come most recently active first: a run of quiet chats that were read before means the rest are quiet too.
      quiet = n || !await cursor(app, chat.chatId) ? 0 : quiet + 1;
      if (cfg.mode === "all" && quiet >= cfg.quietStop) break;
    } catch (e) {
      console.warn(`[omem] 读取飞书会话失败 ${chat.name}：${(e as Error).message}`);
    }
  }

  // History the owner asked for (or new chats whose policy wants it) goes on in its own loop.
  await startBackfill(app);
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

  for (const [spaceId, ids] of touched) await scheduleIngest(app, spaceId, [...ids], "", { origin: "飞书新消息、日程或妙记" });
  return { chats: read, messages, spaces: [...touched.keys()] };
}

async function captureMentions(app: App, endMs: number, touched: Map<string, Set<string>>, owner: string | undefined) {
  const since = Number((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_mentions_since_ms'"))?.value ?? endMs - 24 * 3600_000);
  if (!owner) return []; // identity/auth failure must not advance discovery
  const own = await ownBotChat(app);
  const { userId } = await hostAccount(app);
  const capture = await chatCapture(app, userId);
  const found = (await fetchMessages(["+messages-search", "--at-chatter-ids", owner, "--chat-type", "group"], since - 1, endMs, { complete: true })).filter(
    (m) => m.chat_id && m.chat_id !== own && mentionIds(m).includes(owner),
  );
  let waits = false;
  for (const at of found) {
    const chatId = at.chat_id!, name = at.chat_name ?? chatId;
    const his = await capture(await knownChat(app, chatId, name));
    if (!await his.may(at)) { await his.note(at); continue; }
    const heard = await hear(app, { userId, chatId, name, does: his, space: async () => (await his.place()).spaceId, messages: [at] }).catch(unlessHeld);
    waits ||= !heard;
    const [m] = heard?.messages ?? [];
    if (!heard || !m) continue;
    const does = { ...his, ...(heard.scope ? his.lean(heard.scope) : {}) }, d = await his.of(at);
    const r = await persistChatMessages(app, { chatId, ...await does.place(), name, chat: await groupForm(app, chatId), messages: [m], owner, scope: does.said, scopeBy: does.scopeBy, keeps: does.keeps, ...heard.store });
    await does.stored(r.id);
    // An @ of him is digested whatever the chat's own setting says, unless one of his rules only keeps it.
    if (r.id && heard.policy(m, d.value) !== "store" && (d.by !== "rule" || wantsIngest(d.value, true))) touched.set(r.spaceId, (touched.get(r.spaceId) ?? new Set()).add(r.id));
    // Found ahead of the read of the chat itself, which is what hands messages to the rules.
    await dbStart(() => dispatchLarkMessages(app, { route: "search", userId, chatId, name, messages: [m], owner }));
  }
  await learnPeople(app, found);
  // Searched again from the same time while a plugin keeps some of them waiting; what came in is not doubled.
  if (!waits) await run(app.db, "insert into kv(key,value) values('lark_mentions_since_ms', ?) on conflict(key) do update set value = excluded.value", String(endMs));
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
const ownerSpace = async (app: App) => {
  const { space } = larkConfig(app).capture;
  return await findSpace(app, space) ? space : "personal";
};

/**
 * Docs the owner opened in the last `recentDocsDays` (lark-cli `drive +search --opened-since`,
 * newest first): each one not saved yet is read into the capture space. Once saved, the daily
 * docs check keeps it current; opening it again does not read it again.
 */
export async function captureRecentDocs(app: App, touched: Map<string, Set<string>>, who?: CaptureFor) {
  const cfg = larkConfig(app).capture;
  const spaceId = who?.spaceId ?? await ownerSpace(app);
  const user = who ? who.userId : (await hostAccount(app)).userId;
  const { skip, scope, judge, digested, version } = await docRules(app, user);
  // A document left out for what it says is not read again until the rules change.
  const leftOut = `left:${version}`;
  let token: string | undefined;
  let read = 0;
  for (let page = 0; page < 3 && read < RECENT_DOCS_PER_POLL; page++) {
    const v = await larkCli(["drive", "+search", "--as", "user", "--query", "", "--opened-since", `${cfg.recentDocsDays}d`, "--sort", "open_time", "--doc-types", "docx,doc,wiki", "--page-size", "20", ...(token ? ["--page-token", token] : []), "--format", "json"]);
    const d = v.data ?? v;
    if (page === 0 && !who) await noteOpenedDocs(app, ((d.results ?? []) as Record<string, any>[]).map((r) => String(r.result_meta?.url ?? r.url ?? "")).filter((u) => /^https?:\/\//.test(u)));
    for (const r of (d.results ?? []) as Record<string, any>[]) {
      if (read >= RECENT_DOCS_PER_POLL) break;
      const url = String(r.result_meta?.url ?? r.url ?? "");
      if (!/^https?:\/\//.test(url)) continue;
      const seenKey = forKey(`lark_recent_doc:${url}`, who);
      const tried = (await one<{ value: string }>(app.db, "select value from kv where key = ?", seenKey))?.value;
      if ((tried && (!tried.startsWith("left:") || tried === leftOut)) || await one(app.db, "select 1 from sources where uri = ? and space_id = ?", url, spaceId) || (!who && await one(app.db, "select 1 from sources where uri = ?", url))) continue;
      // Left out by its reader: not read, and not counted against this pass.
      if (await skip(url).catch(() => null)) continue;
      let left = false;
      try {
        const s = await importUrl(app, spaceId, url, { archive: true, user, skip, scope, judge });
        touched.set(spaceId, new Set([...(touched.get(spaceId) ?? []), ...(await digested(await seqMap([s.id, ...(s.related ?? [])], (id) => docOf(app, id))))]));
      } catch (e) {
        if (e instanceof MaterialHeld) continue;
        left = e instanceof LeftOut;
        if (!left) console.warn(`[omem] 读取最近打开的飞书文档失败 ${url}：${(e as Error).message}`);
      }
      // Tried once either way: a doc without permission is left to the missing-docs retry.
      await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", seenKey, left ? leftOut : now());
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
export async function noteOpenedDocs(app: App, urls: string[]) {
  const before = new Set(json<string[]>((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_doc_open_top'"))?.value ?? "[]", []));
  const at = now();
  for (const url of urls) if (!before.has(url)) await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", `lark_doc_opened:${url}`, at);
  await run(app.db, "insert into kv(key,value) values('lark_doc_open_top', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(urls));
}

async function hourlyDue(app: App, key: string, minutes = 60) {
  const last = (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;
  if (last && Date.now() - Date.parse(last) < minutes * 60_000) return false;
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, now());
  return true;
}

type Entry = { name: string; sender?: string[]; at?: number; text?: string };
/**
 * What this person said about calendar events or minutes (kernel/identity/capture/rules.ts). `keep`: whether to store
 * one, with its text once that is read; `store`: stored that way, whether to digest it.
 */
async function entryRules(app: App, kind: "event" | "meeting", userId: string, spaceId: string) {
  const book = await captureBook(app, userId, "lark");
  const own = await personalSpaceOwner(app, spaceId) === userId;
  const facts = async ({ at, ...e }: Entry): Promise<CaptureFacts> => ({ kind, ...e, ...(at && book.uses("offHours") ? { offHours: !(await workSpans(app, at, at + 1)).length } : {}) });
  return {
    any: book.mayKeep({ kind }, "ingest"),
    async keep(uri: string, e: Entry): Promise<boolean> {
      if (e.text === undefined && book.mayKeep(await facts(e), "ingest")) return true;
      if (e.text !== undefined && book.open("collect", await facts(e), "ingest").length) return true;
      const d = book.collect(await facts(e), "ingest");
      if (d.value === "skip") await noteNotKept(app, userId, { channel: "lark", kind, target: uri }, d);
      return d.value !== "skip";
    },
    /** Throws when it is left out, or a plugin or model has to look first and does not answer: then the next pass brings it again. */
    async store(input: Omit<UpsertInput, "spaceId" | "archive" | "kind">, e: Entry) {
      const said = own ? book.scope(await facts(e), "mine") : null, meta = { ...input.meta, ...(said && said.by !== "default" ? { captureScope: said.value } : {}) };
      const judge = async (seen: { title: string; text: string }, to: Bound) =>
        judgeWhole(app, { userId, kind, about: { channel: "lark", kind, target: input.uri }, ...seen, ...to, book, facts: await facts(e), collect: "ingest", scope: "mine" });
      const r = await materialIntake().bringIn(app, { ...input, archive: true, spaceId, kind, meta }, { userId, ...(book.sentences.size ? { judge } : {}) });
      return { ...r, digest: book.collect({ ...await facts(e), said: saidOf(app, userId, wholeId(input.uri, input.text)) }, "ingest").value !== "store" };
    },
  };
}

/** Calendar events from yesterday to a week ahead: one event source each, updated when the event changes. */
export async function captureCalendar(app: App, touched: Map<string, Set<string>>, who?: CaptureFor) {
  const spaceId = who?.spaceId ?? await ownerSpace(app);
  const rules = await entryRules(app, "event", who?.userId ?? (await hostAccount(app)).userId, spaceId);
  if (!rules.any || !await hourlyDue(app, forKey("lark_calendar_at", who))) return 0;
  const start = new Date(Date.now() - 86400_000).toISOString();
  const end = new Date(Date.now() + 7 * 86400_000).toISOString();
  const v = await larkCli(["calendar", "+agenda", "--start", start, "--end", end, "--as", "user", "--format", "json"]);
  const events = (v.data?.events ?? v.data?.items ?? v.data ?? []) as Record<string, any>[];
  if (!Array.isArray(events)) return 0;
  let n = 0;
  for (const e of events) {
    const id = e.event_id ?? e.id;
    if (!id) continue;
    if (who && await sharedCopyFor(app, who.userId, `lark:event:${id}`, "member-capture")) continue;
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
    const uri = `lark:calendar:${id}`;
    const entry = { name: String(e.summary ?? e.title ?? id), text, sender: [e.organizer?.display_name ?? e.event_organizer?.display_name].filter(Boolean), at: Date.parse(when(e.start_time)) };
    if (!await rules.keep(uri, entry)) continue;
    const r = await rules.store({ uri, title: `日程：${entry.name}`, text, meta: { via: "lark-cli", start: when(e.start_time) } }, entry).catch((x) => { if (x instanceof LeftOut || x instanceof MaterialHeld) return null; throw x; });
    if (r && r.status !== "unchanged") {
      n++;
      if (r.digest) touched.set(spaceId, new Set([...(touched.get(spaceId) ?? []), r.id]));
    }
  }
  return n;
}

/** Minutes the owner owns or joined since the last check: summary, todos and transcript. */
export async function captureMinutes(app: App, touched: Map<string, Set<string>>, who?: CaptureFor) {
  const spaceId = who?.spaceId ?? await ownerSpace(app);
  const rules = await entryRules(app, "meeting", who?.userId ?? (await hostAccount(app)).userId, spaceId);
  if (!rules.any || !await hourlyDue(app, forKey("lark_minutes_at", who))) return 0;
  const sinceKey = forKey("lark_minutes_since", who);
  const seenKey = forKey("lark_minutes_seen", who);
  const since = (await one<{ value: string }>(app.db, "select value from kv where key = ?", sinceKey))?.value ?? new Date(Date.now() - 7 * 86400_000).toISOString();
  const seen = new Set<string>(json((await one<{ value: string }>(app.db, "select value from kv where key = ?", seenKey))?.value, []));
  const tokens = new Map<string, string>();
  for (const flag of ["--owner-ids", "--participant-ids"]) {
    const v = await larkCli(["minutes", "+search", flag, "me", "--start", since, "--page-size", "30", "--as", "user", "--format", "json"]);
    for (const it of (v.data?.items ?? []) as Record<string, any>[]) {
      const t = it.minute_token ?? it.token;
      if (t && !seen.has(t)) tokens.set(t, it.title ?? t);
    }
  }
  let n = 0;
  for (const [token, title] of tokens) {
    if (who && await sharedCopyFor(app, who.userId, minutesUri(token), "member-capture")) {
      seen.add(token);
      continue;
    }
    try {
      const r = await takeMinutes(app, rules, token, title);
      seen.add(token);
      if (!r) continue;
      if (r.digest) touched.set(spaceId, new Set([...(touched.get(spaceId) ?? []), r.id]));
      n++;
    } catch (e) {
      if (e instanceof LeftOut) { seen.add(token); continue; }
      console.warn(`[omem] 读取妙记 ${token} 失败：${(e as Error).message}`);
    }
  }
  // A meeting's record may have taken some minutes meanwhile (minutesSeen): keep those too.
  for (const t of json<string[]>((await one<{ value: string }>(app.db, "select value from kv where key = ?", seenKey))?.value, [])) seen.add(t);
  await run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", seenKey, JSON.stringify([...seen].slice(-500)));
  await run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", sinceKey, new Date(Date.now() - 86400_000).toISOString());
  return n;
}

const minutesUri = (token: string) => `lark:minutes:${token}`;
/** Null when it is not to be kept. */
async function takeMinutes(app: App, rules: Awaited<ReturnType<typeof entryRules>>, token: string, title: string) {
  const uri = minutesUri(token);
  if (!await rules.keep(uri, { name: title })) return null;
  const m = await minutesText(token, title), entry = { name: m.title, text: m.text };
  return await rules.keep(uri, entry) ? rules.store({ uri, title: `妙记：${m.title}`, text: m.text, meta: { via: "lark-cli", minuteToken: token } }, entry) : null;
}
/**
 * One event or minutes, looked at once more for a sentence of theirs: from what is here of it, and minutes that were not
 * kept from Feishu again (an event comes with the next poll while it is still ahead). Throws LeftOut when it goes.
 */
export async function entryAgain(app: App, userId: string, spaceId: string, kind: "event" | "meeting", uri: string) {
  const home = personalSpaceId(userId), s = await one<{ title: string; text: string; meta: string }>(app.db, "select title, text, meta from sources where uri = ? and deleted_at is null and space_id = ?", uri, home);
  const rules = await entryRules(app, kind, userId, s ? home : spaceId), token = /^lark:minutes:(.+)$/.exec(uri)?.[1];
  if (!s) return void (token && await takeMinutes(app, rules, token, token));
  const { captureScope: _, scopeBy: __, labels: ___, ...meta } = json<Record<string, unknown>>(s.meta, {});
  await rules.store({ uri, title: s.title, text: s.text, meta }, { name: s.title.replace(/^(日程|妙记)：/, ""), text: s.text });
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
export async function minutesSeen(app: App, token: string, add = false) {
  const seen: string[] = json((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_minutes_seen'"))?.value, []);
  if (!add) return seen.includes(token);
  if (!seen.includes(token)) await run(app.db, "insert into kv(key,value) values('lark_minutes_seen', ?) on conflict(key) do update set value = excluded.value", JSON.stringify([...seen, token].slice(-500)));
  return true;
}

/** Recent messages of chats that are not subscribed yet, for the curator role to judge. */
export async function previewUnsubscribed(app: App, maxChats = 30) {
  const subscribed = new Set((await getSubscriptions(app)).map((s) => s.chatId));
  const excluded = new Set<string>(json((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_curate_excluded'"))?.value, []));
  const capture = await chatCapture(app, (await hostAccount(app)).userId);
  const chats = (await seqFilter(await listLarkChats(app), async (c) => c.mode !== "p2p" && !c.muted && !subscribed.has(c.chatId) && !excluded.has(c.chatId) && !refused((await capture(c)).policy))).slice(0, maxChats);
  const end = Date.now();
  const out: { chatId: string; name: string; preview: string[] }[] = [];
  for (const c of chats) {
    try {
      const msgs = await fetchMessages(["+chat-messages-list", "--chat-id", c.chatId, "--order", "desc"], end - 3 * 86400_000, end, { pages: 1 });
      out.push({ chatId: c.chatId, name: c.name, preview: (await seqFilter(msgs, (await capture(c)).keeps)).slice(0, 12).reverse().map((m) => `${m.sender?.name ?? "?"}: ${messageText(m).replace(/\n/g, " ").slice(0, 120)}`) });
    } catch {
      out.push({ chatId: c.chatId, name: c.name, preview: [] });
    }
  }
  return out;
}
