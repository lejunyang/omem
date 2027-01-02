import { seqFilter, seqMap } from "../../../../core/seq.ts";
import { materialBlock } from "../../../../kernel/identity/capture/blocks.ts";
import { captureSpace, chatBinding, hostCaptureSpace as chatSpace, ownerCaptureSpaces } from "../../../../kernel/identity/capture-space.ts";
import { historyDue, historyScan, resetHistoryScan, historyPage, RATE_LIMITED, retryHistoryNow } from "../messages/lark-history.ts";
import { scheduleIngest } from "../../../../kernel/agent/jobs.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx, dbTurn } from "../../../../core/db.ts";
import { json, now } from "../../../../core/util.ts";
import type { CapturePolicy } from "../../../../core/config.ts";
import { chatContextOf, setChatSettings, type ChatSettings } from "../../../../kernel/agent/session/threads.ts";
import { larkActing, larkCli } from "../lark-cli.ts";
import { larkConfig, type LarkConfig } from "../module/config.ts";
import { findUser, personalSpaceId } from "../../../../core/users.ts";
import { captureBook, captureSettings, kindScope, noteNotKept, refused, saveCaptureSetting, type CaptureFacts, type CaptureScope, type Decided, type Fallback } from "../../../../kernel/identity/capture/rules.ts";
import { saidOf } from "../../../../kernel/identity/capture/judge.ts";
import { unjudged } from "../../../../kernel/identity/capture/judge-model.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { workSpans } from "../../../../kernel/runs/work-hours.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { isApp, mentionIds, messageText, timeMs, type LarkMessage } from "../messages/lark-messages.ts";

/** A chat the owner chose to always read and organize; how far it was read is in `lark_cursors`. */
export type Subscription = { chatId: string; name: string; spaceId: string };

const KEY = "lark_subscriptions";

export async function getSubscriptions(app: App): Promise<Subscription[]> {
  return json<Subscription[]>((await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value, []);
}
export async function setSubscriptions(app: App, subs: Subscription[]) {
  const next = subs.map(({ chatId, name, spaceId }) => ({ chatId, name, spaceId }));
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", KEY, JSON.stringify(next));
  return next;
}
/** Subscribe to one chat (into `spaceId`, or where it already goes) or stop. */
export async function setSubscribed(app: App, chat: { chatId: string; name: string }, on: boolean, spaceId?: string) {
  const rest = (await getSubscriptions(app)).filter((s) => s.chatId !== chat.chatId);
  return setSubscriptions(app, on ? [...rest, { chatId: chat.chatId, name: chat.name, spaceId: spaceId ?? await chatSpace(app, "lark", chat.chatId) }] : rest);
}
/**
 * Where one chat's capture goes from now on: the chat's own binding (the same one `/space` sets,
 * so it wins over watch rules and subscriptions), kept in the subscription too. Sources already
 * captured stay where they are.
 */
export async function setChatSpace(app: App, chatId: string, spaceId: string) {
  await setChatSettings(app, "lark", chatId, { spaceId });
  const subs = await getSubscriptions(app);
  if (subs.some((s) => s.chatId === chatId)) await setSubscriptions(app, subs.map((s) => (s.chatId === chatId ? { ...s, spaceId } : s)));
}

export type ChatKind = "p2p" | "bot" | "own-bot" | "group" | "topic";
export const CHAT_KIND_LABELS: Record<ChatKind, string> = { p2p: "单聊", bot: "机器人单聊", "own-bot": "omem 机器人", group: "群聊", topic: "话题群" };
export const POLICY_LABELS: Record<CapturePolicy, string> = { ingest: "保存并整理", involved: "保存，与本人有关时整理", store: "只保存", skip: "不采集" };
/** `external`: with people from outside the company; `peer`: the other side of a one-to-one, by id (its name is the chat's). */
export type LarkChat = { chatId: string; name: string; mode: string; kind: ChatKind; muted: boolean; external?: boolean; peer?: string };
type RawChat = { chat_id: string; name: string; chat_mode: string; p2p_target_type?: string; p2p_target_id?: string; external?: boolean };

async function rawChats(pages: number, excludeMuted: boolean, types: string) {
  const args = ["im", "+chat-list", "--as", "user", "--types", types, "--sort", "active_time", "--page-size", "100", "--page-all", "--page-limit", String(pages), "--format", "json"];
  if (excludeMuted) args.push("--exclude-muted");
  const v = await larkCli(args);
  return (v.data?.chats ?? []) as RawChat[];
}

/** omem's own bot chat with the owner: its messages are conversations with omem, never material. */
export async function ownBotChat(app: App) {
  return (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'"))?.value ?? null;
}

export async function chatKind(app: App, c: Omit<RawChat, "name">): Promise<ChatKind> {
  if (c.chat_id === await ownBotChat(app)) return "own-bot";
  if (c.chat_mode === "p2p") {
    // A member's listing is in the main bot's id space, so theirs with the bot is known by its open_id.
    if (c.p2p_target_id && c.p2p_target_id === (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_open_id'"))?.value) return "own-bot";
    // Learned from messages: a p2p whose other side only ever speaks as an app.
    const seen = (await one<{ kind: string }>(app.db, "select kind from lark_cursors where chat_id = ?", c.chat_id))?.kind;
    if (seen === "bot" || seen === "own-bot") return seen;
    return !c.p2p_target_type || c.p2p_target_type === "user" ? "p2p" : "bot";
  }
  return c.chat_mode === "topic" ? "topic" : "group";
}

/** A one-to-one whose other side only ever speaks as an app is a bot's (notifications), whatever the listing said. */
export function kindSeen(kind: ChatKind, messages: LarkMessage[], me: string | undefined): ChatKind {
  const others = messages.filter((m) => m.sender?.id !== me && m.msg_type !== "system");
  return kind === "p2p" && others.length && others.every(isApp) ? "bot" : kind;
}

/**
 * The chats of whoever this runs as (asLarkUser; the owner otherwise), most recently active first, with
 * kind and do-not-disturb state. Mute state costs a second listing, so it is refreshed every half hour, or
 * when a chat turns up whose state was not looked at.
 */
export async function listLarkChats(app: App, pages = 3, types = "p2p,group"): Promise<LarkChat[]> {
  const all = await rawChats(pages, false, types);
  const actor = larkActing();
  const key = actor ? `lark_unmuted:${actor.userId}` : "lark_unmuted";
  let cache = json<{ at?: number; pages?: number; types?: string; ids?: string[]; muted?: string[]; external?: string[] }>((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value, {});
  const looked = new Set([...(cache.ids ?? []), ...(cache.muted ?? [])]);
  if (!cache.at || Date.now() - cache.at > 30 * 60_000 || (cache.pages ?? 0) < pages || cache.types !== types || all.some((c) => !looked.has(c.chat_id))) {
    try {
      const ids = (await rawChats(pages, true, types)).map((c) => c.chat_id), open = new Set(ids);
      cache = { at: Date.now(), pages, types, ids, muted: all.map((c) => c.chat_id).filter((id) => !open.has(id)), external: all.filter((c) => c.external).map((c) => c.chat_id) };
      await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, JSON.stringify(cache));
    } catch (e) {
      console.warn("[omem] 读取飞书免打扰状态失败，暂按未免打扰处理：", (e as Error).message);
      cache = { ids: all.map((c) => c.chat_id) };
    }
  }
  const unmuted = new Set(cache.ids ?? []);
  return seqMap(all, async (c) => ({ chatId: c.chat_id, name: c.name || c.chat_id, mode: c.chat_mode, kind: await chatKind(app, c), muted: !unmuted.has(c.chat_id),
    ...(typeof c.external === "boolean" ? { external: c.external } : {}), ...(c.p2p_target_id ? { peer: c.p2p_target_id } : {}) }));
}

/** Of a chat not in a listing at hand, what the last one said of outsiders in it (undefined: it was not in it). */
async function externalSeen(app: App) {
  const cache = json<{ ids?: string[]; muted?: string[]; external?: string[] }>((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_unmuted'"))?.value, {});
  const listed = new Set([...(cache.ids ?? []), ...(cache.muted ?? [])]), external = new Set(cache.external);
  return (chatId: string) => (cache.external && listed.has(chatId) ? external.has(chatId) : undefined);
}

export type KindPolicies = LarkConfig["capture"]["policies"];
/** What each kind of chat does for this person: the installation's, with the member's own choices over it (`larkCapture.policies`). */
export async function kindPoliciesOf(app: App, userId: string): Promise<KindPolicies> {
  return { ...larkConfig(app).capture.policies, ...(await findUser(app, userId))?.settings.larkCapture?.policies };
}

/** Who a chat's copy is for, by someone's or something's word over the person's own: “unjudged”, that a sentence of theirs has not been judged for some of it yet. */
export type Lean = CaptureScope | "unjudged";

/** A chat as capture knows it; a rule about something not known here does not match. */
export type ChatFacts = Pick<LarkChat, "chatId" | "kind" | "muted"> & Partial<LarkChat>;

/**
 * What this person's capture does with a chat, and with each message of it (kernel/identity/capture/rules.ts): the
 * chat's own setting, then (the owner's) subscription, then their rules, then the rules for everyone, then
 * do-not-disturb, then its kind; what a member chose for do-not-disturb or for that kind goes before the rules for
 * everyone. The three ways messages come in all go by it: the owner's capture, the members', and the groups the bot is
 * in. Built once for a pass over many chats.
 */
export async function chatCapture(app: App, userId: string) {
  const book = await captureBook(app, userId, "lark");
  const policies = await kindPoliciesOf(app, userId), chosen = (await findUser(app, userId))?.settings.larkCapture?.policies ?? {};
  const host = userId === (await hostAccount(app)).userId;
  const subscribed = new Set(host ? (await getSubscriptions(app)).map((s) => s.chatId) : []);
  const off = book.chatSentences ? await unjudged(app, userId) : {};
  const offHours = async (at: number) => (book.uses("offHours") ? !(await workSpans(app, at, at + 1)).length : undefined);
  return async (chat: ChatFacts) => {
    const facts: CaptureFacts = { kind: chat.kind === "own-bot" ? "bot" : chat.kind, target: [chat.chatId], name: chat.name, muted: chat.muted, external: chat.external,
      ...(chat.kind === "p2p" ? { peer: [chat.name, chat.peer].filter((x) => x !== undefined) } : {}) };
    const like = chat.muted ? "muted" : chat.kind;
    const fallback: Fallback<CapturePolicy> = chat.kind === "own-bot" || like === "own-bot" ? "skip" : chosen[like] ? { own: chosen[like] } : policies[like];
    // Deleted on purpose with “别再收”: Feishu is not even asked (kernel/identity/capture/blocks.ts).
    const deleted = !!await materialBlock(app, { spaceId: personalSpaceId(userId), userId }, { uri: `lark:${chat.chatId}` });
    const fixed: Decided<CapturePolicy> | null = chat.kind === "own-bot" ? { value: "skip", by: "default" } : deleted ? { value: "skip", by: "setting" }
      : subscribed.has(chat.chatId) && !book.settings.get(chat.chatId)?.collect ? { value: "ingest", by: "setting" } : null;
    const collect = (more: Partial<CaptureFacts>) => fixed ?? book.collect({ ...facts, ...more }, fallback);
    const theirs: Decided<CaptureScope> = book.scope(facts, kindScope(host, facts.kind));
    const known = async (m: LarkMessage): Promise<CaptureFacts> => ({ ...facts, text: messageText(m), sender: [m.sender?.name, m.sender?.id].filter((x) => x !== undefined), offHours: await offHours(timeMs(m.create_time)),
      ...(book.chatSentences ? { said: saidOf(app, userId, m.message_id) } : {}) });
    const of = async (m: LarkMessage) => fixed ?? book.collect(await known(m), fallback);
    /** The sentences of theirs that still decide about this one; none in a chat they let no model read. */
    const asks = async (m: LarkMessage) => (!book.chatSentences || fixed || Object.hasOwn(off, chat.chatId) || m.msg_type === "system" ? [] : book.open("collect", await known(m), fallback));
    /** Who a copy of this chat is for, and what goes with that. `plugin`: a word over the default or over theirs, and whose (personal/screen.ts). */
    const goes = (scope: Decided<CaptureScope>, plugin?: CaptureScope, by: "plugin" | "unjudged" = "plugin") => ({
      scope,
      /** Said by them, for the source (`meta.captureScope`); null while defaults decide. */
      said: plugin ?? (scope.by === "default" ? null : scope.value),
      ...(plugin ? { scopeBy: by } : {}),
      /** Right after storing some of it: 仅私下 holds for the whole chat, what was here before included. */
      async stored(id: string | undefined) {
        if (id && (plugin ?? (scope.by === "default" ? null : scope.value)) === "private") await extensions("captureScopes")[0].keepPrivate(app, userId, id);
      },
      /**
       * Where this capture of the chat goes, as persistChatMessages takes it (`userId`: only there). What stays with them
       * does not feed a copy filed in a team space, one filed while they said it may be shared included; a space the
       * owner bound the chat to is his own word.
       */
      async place(): Promise<{ spaceId: string; userId?: string }> {
        const spaceId = await captureSpace(app, "lark", chat.chatId, userId);
        const filed = async () => json<Record<string, unknown>>((await one<{ meta: string }>(app.db, "select meta from sources where space_id = ? and uri = ?", spaceId, `lark:${chat.chatId}`))?.meta, {}).captureScope === "shared";
        const stays = scope.value !== "shared" && (scope.by === "default" && !plugin ? await filed() : !(host && await chatBinding(app, "lark", chat.chatId)));
        return stays ? { spaceId: personalSpaceId(userId), userId } : { spaceId, ...(host ? {} : { userId }) };
      },
    });
    return {
      facts,
      /** By what is known of the chat itself, now. */
      policy: collect({ offHours: await offHours(Date.now()) }),
      ...goes(theirs),
      lean: (to: Lean) => { const scope = to === "unjudged" ? "mine" : to; return goes({ ...theirs, value: scope }, scope, to === "unjudged" ? to : "plugin"); },
      of, asks,
      /** Rules of theirs a model judges, if any (kernel/identity/capture/judge.ts). */
      book,
      /** Not something they said to leave out: also asked of what a message quotes. */
      keeps: async (m: LarkMessage) => !refused(await of(m)),
      /** Worth going on with: kept as far as anyone knows, or for a model to say. */
      may: async (m: LarkMessage, skipped: "refused" | "any" = "refused") => { const d = await of(m); return !(skipped === "any" ? d.value === "skip" : refused(d)) || (await asks(m)).length > 0; },
      /** The part of this time worth asking Feishu for, null when nothing said then would be kept. */
      async window(from: number, to: number): Promise<{ from: number; to: number } | null> {
        const may = (off?: boolean) => (fixed ? fixed.value !== "skip" : book.mayKeep({ ...facts, offHours: off }, fallback));
        const [working, off] = book.uses("offHours") ? [may(false), may(true)] : [may(), may()];
        if (working === off) return working ? { from, to } : null;
        const work = await workSpans(app, from, to);
        const open = working ? work : [...work.map((w, i) => ({ from: i ? work[i - 1].to : from, to: w.from })), { from: work.at(-1)?.to ?? from, to }].filter((r) => r.from < r.to);
        return open.length ? { from: open[0].from, to: open.at(-1)!.to } : null;
      },
      /** For the record of what was not kept: this message when it is for what they said about it, else the whole chat. */
      async note(m?: LarkMessage) {
        const said = m && await of(m), about = { channel: "lark", kind: "chat", target: chat.chatId, name: chat.name } as const;
        if (said && refused(said)) await noteNotKept(app, userId, { ...about, messageId: m.message_id }, said);
        else await noteNotKept(app, userId, about, collect({ offHours: await offHours(Date.now()) }));
      },
    };
  };
}
export type ChatCapture = Awaited<ReturnType<Awaited<ReturnType<typeof chatCapture>>>>;

/** What is done with one chat in this person's capture, by what is known of the chat itself. */
export const capturePolicyFor = async (app: App, chat: ChatFacts, userId: string): Promise<CapturePolicy> => (await (await chatCapture(app, userId))(chat)).policy.value;

const recordedKind = (kind = "", mode = "") => (kind || (mode === "p2p" || mode === "topic" ? mode : "group")) as ChatKind;
/** The chat as the owner's capture last saw it, for messages that come without a listing (the bot's events, history). */
export async function knownChat(app: App, chatId: string, name?: string): Promise<ChatFacts> {
  const seen = await one<{ name: string; kind: string; chat_mode: string; muted: number }>(app.db, "select name, kind, chat_mode, muted from lark_cursors where chat_id = ?", chatId);
  return { chatId, name: name ?? seen?.name, kind: recordedKind(seen?.kind, seen?.chat_mode), muted: !!seen?.muted, external: (await externalSeen(app))(chatId) };
}
/** Whether a batch has to do with this person: they speak in it, are @-ed, or it goes on in a topic they took part in. */
export function involves(messages: LarkMessage[], me: string | undefined, topics: ReadonlySet<string> = new Set()) {
  return !!me && messages.some((m) => m.sender?.id === me || mentionIds(m).includes(me) || (!!m.thread_id && topics.has(m.thread_id)));
}
/** Whether the ingest role should see this batch, given the chat's policy and whether the person is in it. */
export const wantsIngest = (policy: CapturePolicy, involved: boolean) => policy === "ingest" || (policy === "involved" && involved);

/** The owner's setting for one chat; `by`: who changes it, when that is someone who manages the settings for him. */
export async function setCapturePolicy(app: App, chatId: string, policy: CapturePolicy | null, by?: string) {
  const { userId } = await hostAccount(app);
  await saveCaptureSetting(app, userId, "lark", { kind: "chat", target: chatId, collect: policy }, by);
}

/**
 * Chats seen by capture, plus subscribed ones not read yet, with what is done with them and where
 * they go (for the settings page). All of them: lookups are batched, so thousands stay cheap.
 */
export async function capturedChats(app: App) {
  type Row = { chat_id: string; name: string; chat_mode: string; kind: string; muted: number; involved: number; last_time: number; oldest_ms: number | null; backfill_to_ms: number | null };
  const rows = await all<Row>(
    app.db,
    "select chat_id, name, chat_mode, kind, muted, involved, last_time, oldest_ms, backfill_to_ms from lark_cursors where chat_id not like 'thread:%' order by last_time desc",
  );
  const subs = new Map((await getSubscriptions(app)).map((s) => [s.chatId, s]));
  const seen = new Set(rows.map((r) => r.chat_id));
  for (const s of subs.values())
    if (!seen.has(s.chatId)) rows.push({ chat_id: s.chatId, name: s.name, chat_mode: "", kind: "", muted: 0, involved: 0, last_time: 0, oldest_ms: null, backfill_to_ms: null });
  const { userId } = await hostAccount(app);
  const owns = new Map((await captureSettings(app, userId, "lark")).map((s) => [s.target, s.collect]));
  const spaces = await ownerCaptureSpaces(app, "lark", rows.map((r) => r.chat_id));
  const answering = await botChatSettings(app);
  const capture = await chatCapture(app, userId), external = await externalSeen(app);
  return seqMap(rows, async (r) => {
    const kind = recordedKind(r.kind, r.chat_mode);
    const own = owns.get(r.chat_id) ?? null;
    const subscribed = subs.has(r.chat_id);
    return {
      chatId: r.chat_id,
      name: r.name,
      kind,
      muted: !!r.muted,
      involved: !!r.involved,
      /** Subscribed but never read yet: no cursor. */
      captured: seen.has(r.chat_id),
      lastMessageAt: r.last_time ? new Date(r.last_time).toISOString() : null,
      policy: (await capture({ chatId: r.chat_id, name: r.name, kind, muted: !!r.muted, external: external(r.chat_id) })).policy.value,
      own,
      subscribed,
      spaceId: spaces.get(r.chat_id)!,
      /** Capture covers messages from here on (live first read or backfilled history). */
      from: r.oldest_ms ? new Date(r.oldest_ms).toISOString() : null,
      // Only chats with history requested can be backfilling; the full status costs a count per chat.
      backfilling: r.backfill_to_ms != null && (await backfillStatus(app, r.chat_id)).pending,
      /** What the chat's commands set for the bot's answers there (/context, /mode, /idle, /as, /guest, /section); null when nothing. The space is `spaceId`. */
      answering: answering.get(r.chat_id) ?? null,
    };
  });
}

/** Per chat, the settings its slash commands left for the bot's answers (the main bot's first, then another bot's). */
async function botChatSettings(app: App) {
  const out = new Map<string, { context?: "chat" | "isolated"; reply?: "topic"; idleHours?: number; spec?: string; guestSpec?: string; section?: string }>();
  const rows = await all<{ channel: string; chat_id: string; settings: string }>(app.db, "select channel, chat_id, settings from chat_settings where channel = 'lark' or channel like 'lark:%' order by case when channel = 'lark' then 0 else 1 end, channel");
  for (const r of rows) {
    if (out.has(r.chat_id)) continue;
    const cs = json<ChatSettings>(r.settings, {});
    const context = chatContextOf(cs);
    const v = {
      ...(context !== "topic" ? { context } : {}),
      ...(cs.reply === "topic" ? { reply: "topic" as const } : {}),
      ...(typeof cs.idleHours === "number" ? { idleHours: cs.idleHours } : {}),
      ...(cs.spec ? { spec: cs.spec } : {}),
      ...(r.channel === "lark" && cs.guestSpec ? { guestSpec: cs.guestSpec } : {}),
      ...(cs.section ? { section: cs.section } : {}),
    };
    if (Object.keys(v).length) out.set(r.chat_id, v);
  }
  return out;
}

// ---- history backfill ---------------------------------------------------------------

/** Queue history for a chat captured for the first time, per lark.capture.backfill. */
export async function planBackfill(app: App, chatId: string, policy: CapturePolicy, oldestMs: number) {
  const b = larkConfig(app).capture.backfill;
  if (!b.days || !b.policies.includes(policy)) return;
  await run(app.db, "update lark_cursors set backfill_to_ms = ?, oldest_ms = coalesce(oldest_ms, ?) where chat_id = ? and backfill_to_ms is null", oldestMs - b.days * 86400_000, oldestMs, chatId);
}

/** Ask for a chat's history back to `days` ago (or everything, days = 0). The backfill loop pulls it. */
export async function requestBackfill(app: App, chatId: string, days: number, ingest = false) {
  return withinTx(app.db, async () => {
    const c = await one<{ chat_id: string; oldest_ms: number | null; last_time: number }>(app.db, "select chat_id, oldest_ms, last_time from lark_cursors where chat_id = ?", chatId);
    const target = days > 0 ? Date.now() - days * 86400_000 : Date.parse("2010-01-01");
    if (!c) {
      const lookback = larkConfig(app).capture.lookbackHours * 3600_000;
      await run(
        app.db,
        "insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at,oldest_ms,backfill_to_ms,backfill_ingest) values(?,?,?,?,?,?,?,?,?)",
        chatId,
        chatId,
        "",
        Date.now() - lookback,
        "[]",
        now(),
        Date.now() - lookback,
        target,
        ingest ? 1 : 0,
      );
    } else {
      await retryHistoryNow(app, chatId);
      const active = await historyScan(app, chatId);
      if (active && active.phase !== "done" && active.target <= target) {
        if (ingest) await run(app.db, "update lark_cursors set backfill_ingest=1 where chat_id=?", chatId);
        return backfillStatus(app, chatId);
      }
      await run(app.db, "update lark_cursors set backfill_to_ms = ?, backfill_ingest = ? where chat_id = ?", target, ingest ? 1 : 0, chatId);
    }
    await resetHistoryScan(app, chatId);
    return backfillStatus(app, chatId);
  });
}

export async function backfillStatus(app: App, chatId: string) {
  const c = await one<{ oldest_ms: number | null; backfill_to_ms: number | null }>(app.db, "select oldest_ms, backfill_to_ms from lark_cursors where chat_id = ?", chatId);
  const archived = await one<{ n: number; first: number | null }>(app.db, "select count(*) n, min(create_ms) first from lark_messages where chat_id = ? and archive is not null", chatId);
  const scan = await historyScan(app, chatId);
  return {
    pending: c?.backfill_to_ms != null && !(scan?.phase === "done" && scan.evidence === "remote-exhausted" && scan.target === c.backfill_to_ms),
    evidence: scan?.evidence ?? null,
    progress: scan ?? null,
    reachedAt: (scan?.earliest ?? archived?.first) ? new Date((scan?.earliest ?? archived?.first)!).toISOString() : null,
    target: c?.backfill_to_ms ? new Date(c.backfill_to_ms).toISOString() : null,
    archived: archived?.n ?? 0,
    earliest: archived?.first ? new Date(archived.first).toISOString() : null,
  };
}

/**
 * Chats whose requested history is not yet exhausted, least recently attempted first (failures
 * included, so one bad chat cannot starve the rest), then in the order they were added. `due` leaves out chats waiting out a backoff
 * and those given up on (no longer a member, no permission).
 */
async function pendingBackfill(app: App, due = false) {
  const rows = await all<{ chat_id: string; name: string; chat_mode: string; backfill_to_ms: number; backfill_ingest: number }>(app.db,
    "select chat_id,name,chat_mode,backfill_to_ms,backfill_ingest from lark_cursors where chat_id not like 'thread:%' and backfill_to_ms is not null order by rowid");
  return (await seqMap(rows, async (c) => ({ ...c, scan: await historyScan(app, c.chat_id) })))
    .filter((c) => !(c.scan?.phase === "done" && c.scan.evidence === "remote-exhausted" && c.scan.target === c.backfill_to_ms))
    .filter((c) => !due || historyDue(c.scan?.target === c.backfill_to_ms ? c.scan : undefined))
    .sort((a, b) => (a.scan?.attemptedAt ?? 0) - (b.scan?.attemptedAt ?? 0));
}

/** History asked for before capture ever listed the chat: asked until known, so its pages say whether it is a one-to-one. */
async function learnMode(app: App, chatId: string) {
  const v = await larkCli(["im", "chats", "get", "--chat-id", chatId, "--as", "user", "--format", "json"], 60_000).catch(() => null);
  const mode = (v?.data ?? v)?.chat_mode;
  if (typeof mode === "string") await run(app.db, "update lark_cursors set chat_mode = ? where chat_id = ? and chat_mode = ''", mode, chatId);
}

/**
 * One round of history: the next page of up to `concurrency` chats, in parallel, into monthly
 * archive sources. Chats whose history just finished with ingest asked for are queued for ingest.
 */
export async function backfillTick(app: App, owner?: string) {
  const b = larkConfig(app).capture.backfill;
  const capture = await chatCapture(app, (await hostAccount(app)).userId);
  // One he has said since not to keep is not asked for; its history goes on when he takes that back.
  const wanted = async () => seqFilter(await pendingBackfill(app, true), async (c) => !refused((await capture(await knownChat(app, c.chat_id, c.name))).policy));
  const batch = (await wanted()).slice(0, b.concurrency);
  let rateLimited = false;
  const touched = new Map<string, Set<string>>();
  await Promise.all(batch.map(async (c) => dbTurn(async () => {
    try {
      if (!c.chat_mode) await learnMode(app, c.chat_id);
      const space = (await (await capture(await knownChat(app, c.chat_id, c.name))).place()).spaceId;
      const scan = await historyPage(app, { chatId: c.chat_id, name: c.name, target: c.backfill_to_ms, spaceId: space, owner, ingest: !!c.backfill_ingest });
      if (scan.phase === "done" && c.backfill_ingest) {
        touched.set(space, new Set([...(touched.get(space) ?? []), ...scan.touched]));
        await run(app.db, "update lark_cursors set backfill_ingest=0 where chat_id=?", c.chat_id);
      }
    } catch (e) {
      if (RATE_LIMITED.test((e as Error).message)) rateLimited = true;
      console.warn(`[omem] 回溯飞书历史失败 ${c.name}：${(e as Error).message}`);
    }
  })));
  for (const [spaceId, ids] of touched) await scheduleIngest(app, spaceId, [...ids], "飞书历史回溯完成");
  // Only chats that may be tried now keep the loop going; the 10-minute poll restarts it for the rest.
  return { pages: batch.length, rateLimited, left: (await wanted()).length };
}

let backfilling: Promise<void> | null = null;
let backfillBackoff = 0;
const captureOn = async (app: App) => !!(await one<{ enabled: number }>(app.db, "select enabled from schedules where id = 'lark-poll'"))?.enabled;

/**
 * History runs apart from the 10-minute poll, at `pagesPerMinute` with `concurrency` chats at a
 * time, until nothing is pending; settings are read every round, so a change applies at once.
 * Rate limiting backs off (30 s doubling to 10 min). The poll and set_lark_backfill start it.
 */
export async function startBackfill(app: App) {
  if (backfilling || !await captureOn(app) || backfilling) return;
  backfilling = dbTurn(async () => {
    const owner = await ownerOpenId();
    while (await captureOn(app)) {
      const started = Date.now();
      const r = await backfillTick(app, owner);
      if (!r.left) return;
      backfillBackoff = r.rateLimited ? Math.min(Math.max(backfillBackoff * 2, 30_000), 600_000) : 0;
      const pace = (r.pages * 60_000) / larkConfig(app).capture.backfill.pagesPerMinute - (Date.now() - started);
      await new Promise((ok) => setTimeout(ok, Math.max(backfillBackoff, pace, 200)));
    }
  })
    .catch((e) => console.warn("[omem] 飞书历史回溯停止：", (e as Error).message))
    .finally(() => (backfilling = null));
}

/** All requested history at a glance, for the owner and the assistant. */
export async function backfillOverview(app: App) {
  const b = larkConfig(app).capture.backfill;
  const requested = (await one<{ n: number }>(app.db, "select count(*) n from lark_cursors where chat_id not like 'thread:%' and backfill_to_ms is not null"))!.n;
  const pending = await pendingBackfill(app);
  const gaveUp = pending.filter((c) => c.scan?.gaveUp);
  const failing = pending.filter((c) => c.scan?.error && !c.scan.gaveUp).length;
  const started = pending.filter((c) => c.scan?.attemptedAt).length;
  return {
    requested,
    done: requested - pending.length,
    inProgress: started - failing - gaveUp.length,
    notStarted: pending.length - started,
    failing,
    waitingRetry: pending.filter((c) => c.scan && !c.scan.gaveUp && !historyDue(c.scan)).length,
    gaveUp: gaveUp.map((c) => ({ chatId: c.chat_id, name: c.name, reason: c.scan!.gaveUp! })),
    pagesPerMinute: b.pagesPerMinute,
    concurrency: b.concurrency,
    running: !!backfilling,
    backoffSeconds: Math.round(backfillBackoff / 1000),
  };
}

/** The owner as lark-cli sees them (its open_id is its own app's, not the bot's). */
export async function ownerOpenId(): Promise<string | undefined> {
  try {
    const me = await larkCli(["auth", "status", "--json", "--verify"]);
    return (me.data ?? me).identities?.user?.openId as string | undefined;
  } catch {
    return undefined;
  }
}
