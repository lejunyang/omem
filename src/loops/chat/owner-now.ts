import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { OWNER } from "../../core/users.ts";
import { json, localStamp, truncate } from "../../core/util.ts";
import { OWNER_WORDS } from "../../kernel/identity/context-ownership.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { hiddenAddresses } from "../../kernel/identity/visibility/private.ts";
import { workStateBrief } from "../../context/work/work-state.ts";
import { personBrief } from "../../context/sources/run-context.ts";

/**
 * What the owner is doing, as far as omem can see, for the runs that decide whether to tell them
 * something (the patrol, the triage of someone looking for them): the meeting they are in, the
 * meetings they sat in today, the chats they spoke in during the last hour, the conversations with
 * the assistant they are working in. What was said where the owner was is not news to them. Facts
 * only; the judgement is the agent's.
 */

/** A meeting still going on is looked for this far back (one that never reported its end stops counting). */
const MEETING_MAX_MS = 4 * 3600_000;
const SPOKE_MS = 3600_000;

/** The owner counts as still at a conversation with the assistant this long after their last word there. */
const SESSION_MS = 2 * 3600_000;

const hm = (app: App, iso: string | number) => new Date(iso).toLocaleTimeString("zh-CN", { hour12: false, timeZone: app.config.timezone, hour: "2-digit", minute: "2-digit" });

/** The name a chat goes by: its conversation's title, or the title of what was captured from it. */
export async function chatName(app: App, chatId: string) {
  return (
    (await one<{ title: string }>(app.db, "select title from sources where uri = ? and deleted_at is null limit 1", `lark:${chatId}`))?.title ??
    (await one<{ title: string }>(app.db, "select title from conversations where channel = 'lark-watch' and external_id = ? limit 1", chatId))?.title ??
    chatId
  );
}

/** A conversation with the assistant the owner is working in right now, and the unfinished items it is about. */
export type OwnerSession = { conversationId: string; title: string; lastAt: number; running: boolean; items: { id: string; title: string }[] };

/**
 * The conversations with the assistant the owner is in right now: they said something there within
 * the last two hours, or a turn they asked for is still running. What the assistant does there, and
 * what comes back from it (a receipt, a failure), reaches the owner in that conversation.
 */
export async function ownerSessions(app: App, at = Date.now()): Promise<OwnerSession[]> {
  const spoke = await all<{ id: string; title: string; last: string }>(
    app.db,
    `select c.id, c.title, max(m.created_at) last from messages m join conversations c on c.id = m.conversation_id
      where c.user_id = ? and m.created_at >= ? and m.created_at <= ? and ${OWNER_WORDS} and trim(m.text) != ''
      group by c.id order by last desc limit 12`,
    OWNER, new Date(at - SESSION_MS).toISOString(), new Date(at).toISOString(),
  );
  const running = new Set((await all<{ c: string | null }>(app.db, "select json_extract(input, '$.conversationId') c from runs where kind = 'ask' and status in ('queued','running') and coalesce(user_id, 'owner') = ?", OWNER)).flatMap((r) => (r.c ? [r.c] : [])));
  const found = new Map<string, OwnerSession>(spoke.map((c) => [c.id, { conversationId: c.id, title: c.title, lastAt: Date.parse(c.last), running: running.has(c.id), items: [] }]));
  for (const id of running) {
    if (found.has(id)) continue;
    const c = await one<{ title: string; updated_at: string }>(app.db, "select title, updated_at from conversations where id = ? and user_id = ?", id, OWNER);
    if (c) found.set(id, { conversationId: id, title: c.title, lastAt: Date.parse(c.updated_at), running: true, items: [] });
  }
  for (const s of found.values()) {
    s.items = await all<{ id: string; title: string }>(
      app.db,
      "select i.id, i.title from item_materials m join items i on i.id = m.item_id where m.kind = 'conversation' and m.ref = ? and i.user_id = ? and i.status in ('open','waiting','snoozed') order by i.updated_at desc limit 5",
      s.conversationId, OWNER,
    );
  }
  return [...found.values()];
}

/**
 * Why a background run's notification is not news to the owner, or null: everything it cites is from
 * where the owner already is. A conversation with the assistant they are working in; or what a bot
 * sent to the owner personally (a deploy receipt, a pipeline result) about an item they are working on
 * with the assistant right now. A group, a document, a person's message is never covered: those the
 * owner may not have seen.
 */
export async function ownerAlreadyThere(app: App, n: { userId: string; entityId?: string; sourceRefs?: string[] }, at = Date.now()): Promise<string | null> {
  const refs = n.sourceRefs ?? [];
  if (n.userId !== OWNER || !refs.length) return null;
  const sessions = await ownerSessions(app, at);
  if (!sessions.length) return null;
  let where: OwnerSession | undefined;
  for (const ref of refs) {
    const id = /^src:([A-Za-z0-9_-]+)/.exec(ref)?.[1];
    const src = id && await one<{ kind: string; uri: string; meta: string }>(app.db, "select kind, uri, meta from sources where id = ? and deleted_at is null", id);
    if (!src) return null;
    const hit = src.kind === "conversation" ? sessions.find((s) => src.uri === `conversation:${s.conversationId}`)
      : src.kind === "chat" && json<{ chatKind?: string }>(src.meta, {}).chatKind === "bot" && n.entityId ? sessions.find((s) => s.items.some((i) => i.id === n.entityId))
      : undefined;
    if (!hit) return null;
    where ??= hit;
  }
  return where ? `你正在「${truncate(where.title.replace(/\s+/g, " "), 30)}」里和助手处理这件事，没有再推` : null;
}

/** How far back "already told the owner" looks, and how much of it a run is handed. */
const TOLD_MS = 24 * 3600_000;
const TOLD_MAX = 8;
const TOLD_PER_ITEM = 3;

/** One thing the owner was told about an item lately, and what is on record of how they took it. */
export type Told = { id: string; at: string; itemId: string; title: string; gist: string; reaction: string };

/**
 * What the owner was told about these items in the last 24 hours, newest first: when, the title, the
 * first words of the body, and what is on record of their reaction (whether it reached Feishu or only
 * the web, read or not, a reaction on the card, what they did on the item or said in its
 * conversations afterwards). For a run about to tell them something about the same item: whether
 * this is news is its call, and these are the facts for it. A notification a newer one stands for,
 * and one that never went out before a newer state took its place, are left out.
 */
export async function toldOwner(app: App, itemIds: string[], at = Date.now()): Promise<Told[]> {
  return toldFor(app, (await hostAccount(app)).userId, itemIds, at);
}

async function toldFor(app: App, userId: string, itemIds: string[], at: number): Promise<Told[]> {
  const ids = [...new Set(itemIds)].slice(0, 200);
  if (!ids.length) return [];
  const rows = await all<{ id: string; at: string; title: string; body: string; read_at: string | null; context: string | null }>(
    app.db,
    `select id, at, title, body, read_at, context from notifications
      where user_id = ? and at >= ? and at <= ? and json_extract(context, '$.entityId') in (${ids.map(() => "?").join(",")})
        and json_extract(context, '$.replacedBy') is null
      order by at desc limit 60`,
    userId, new Date(at - TOLD_MS).toISOString(), new Date(at).toISOString(), ...ids,
  );
  const perItem = new Map<string, number>();
  const out: Told[] = [];
  for (const n of rows) {
    if (out.length >= TOLD_MAX) break;
    const c = json<{ entityId?: string; quiet?: string; held?: boolean | number; pushed?: { channel?: string; messageId?: string | null }; larkMessageId?: string; feedback?: { label?: string } }>(n.context, {});
    const itemId = c.entityId!;
    if (c.held && n.read_at) continue;
    if ((perItem.get(itemId) ?? 0) >= TOLD_PER_ITEM) continue;
    perItem.set(itemId, (perItem.get(itemId) ?? 0) + 1);
    const message = c.larkMessageId ?? c.pushed?.messageId;
    const felt = message && await isOwner(app, userId) ? (await all<{ polarity: string }>(app.db, "select polarity from feedback where message_id = ? and actor_kind = 'owner' and removed_at is null order by at desc limit 3", message)).map((f) => f.polarity) : [];
    const did = await one<{ text: string }>(app.db, "select text from item_events where item_id = ? and actor = 'user' and kind != 'created' and at >= ? order by at desc limit 1", itemId, n.at);
    const said = await one<{ text: string }>(
      app.db,
      `select m.text from messages m join conversations c on c.id = m.conversation_id
        where c.user_id = ? and m.created_at >= ? and ${OWNER_WORDS} and trim(m.text) != ''
          and c.id in (select ref from item_materials where item_id = ? and kind = 'conversation')
        order by m.created_at desc limit 1`,
      userId, n.at, itemId,
    );
    const reaction = [
      c.quiet ? `没有推给本人（${truncate(c.quiet, 40)}）` : c.held ? "还没发出，在等固定时点的汇总" : c.pushed?.channel === "bundle" ? "随汇总发出" : message || c.pushed ? "已推到飞书" : "只在网页通知里",
      c.quiet || c.held ? "" : n.read_at ? "本人已读" : "本人还没看",
      felt.includes("negative") ? "本人回了反感的表情" : felt.some((x) => x === "positive" || x === "ack") ? "本人回了表情表示知道了" : "",
      c.feedback?.label ? `本人在卡片上选了“${truncate(c.feedback.label, 30)}”` : "",
      did ? `之后本人在这件事上：${truncate(did.text.replace(/\s+/g, " "), 40)}` : "",
      said ? `之后本人在这件事的会话里说：“${truncate(said.text.replace(/\s+/g, " "), 50)}”` : "",
    ].filter(Boolean).join("；");
    const gist = n.body.split("\n").map((l) => l.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`>#]/g, "").trim()).find(Boolean) ?? "";
    out.push({ id: n.id, at: n.at, itemId, title: n.title, gist: truncate(gist, 60), reaction });
  }
  return out;
}

/** The same as lines for a task: `时间 事项 id「标题」：正文要点（本人的反应）`. */
export async function toldOwnerText(app: App, itemIds: string[], at = Date.now()): Promise<string> {
  return toldText(app, await toldOwner(app, itemIds, at));
}

function toldText(app: App, told: Told[]): string {
  return told.map((t) => `- ${localStamp(t.at, app.config.timezone, { short: true })} ${t.itemId}「${truncate(t.title.replace(/\s+/g, " "), 40)}」${t.gist ? `：${t.gist}` : ""}（${t.reaction}）`).join("\n");
}

export async function watchContext(app: App, userId: string, itemIds: string[]) {
  const recent = toldText(app, await toldFor(app, userId, itemIds, Date.now()));
  const here = await isOwner(app, userId) ? await ownerNow(app) : "";
  return `最近 24 小时已经告诉过本人的：\n${recent || "（无）"}${here ? `\n\n本人此刻：\n${here}` : ""}`;
}

export async function ownerNow(app: App, at = Date.now()): Promise<string> {
  const day = new Date(at).toLocaleDateString("sv-SE", { timeZone: app.config.timezone });
  const meetings = (await all<{ topic: string; status: string; started_at: string; ended_at: string | null }>(
    app.db,
    "select topic, status, started_at, ended_at from lark_meetings where started_at > ? order by started_at",
    new Date(at - 24 * 3600_000).toISOString(),
  )).filter((m) => new Date(m.started_at).toLocaleDateString("sv-SE", { timeZone: app.config.timezone }) === day);
  const live = meetings.filter((m) => !m.ended_at && ["seen", "asked", "joined", "listening"].includes(m.status) && at - Date.parse(m.started_at) < MEETING_MAX_MS);
  const over = meetings.filter((m) => m.ended_at);
  const spoke = await all<{ chat_id: string; last: number }>(
    app.db,
    "select chat_id, max(create_ms) last from lark_messages where sender_kind = 'owner' and create_ms > ? group by chat_id order by last desc limit 6",
    at - SPOKE_MS,
  );
  const hidden = await hiddenAddresses(app, (await hostAccount(app)).userId, spoke.map((s) => `lark:${s.chat_id}`));
  const named = spoke.filter((s) => !hidden.has(`lark:${s.chat_id}`));
  return [
    ...live.map((m) => `- 正在开会：「${truncate(m.topic || "无标题", 40)}」（${hm(app, m.started_at)} 开始）。会上说的、会上共享的文档里的内容，本人此刻正在听。`),
    over.length ? `- 今天开过的会：${over.map((m) => `「${truncate(m.topic || "无标题", 30)}」${hm(app, m.started_at)}–${hm(app, m.ended_at!)}`).join("、")}。` : "",
    named.length ? `- 最近一小时本人在这些会话里说过话：${(await seqMap(named, async (s) => `「${truncate(await chatName(app, s.chat_id), 30)}」（${Math.max(1, Math.round((at - s.last) / 60_000))} 分钟前）`)).join("、")}。` : "",
    ...(await ownerSessions(app, at)).map((s) => {
      const about = s.items.length ? `，在办的是 ${s.items.map((i) => `${i.id}「${truncate(i.title, 30)}」`).join("、")}` : "";
      return `- 本人正在和助手的会话「${truncate(s.title.replace(/\s+/g, " "), 30)}」里亲自推进${about}（${s.running ? "助手这一轮还在做" : `${Math.max(1, Math.round((at - s.lastAt) / 60_000))} 分钟前还在说话`}）。那里的助手做了什么、做出来的结果和回执（部署、流水线、报错），本人在那个会话里自己会看到。`;
    }),
  ].filter(Boolean).join("\n");
}

/**
 * How the owner uses a chat, from what is on record: how much they wrote there lately, and what
 * they asked the assistant to do there. For a run handling something from that chat on its own.
 */
export async function ownerInChat(app: App, chatId: string, at = Date.now()): Promise<string> {
  const since = at - 14 * 86400_000;
  const wrote = await one<{ n: number; last: number | null }>(app.db, "select count(*) n, max(create_ms) last from lark_messages where chat_id = ? and sender_kind = 'owner' and create_ms > ?", chatId, since);
  const asks = await all<{ title: string; created_at: string }>(
    app.db,
    `select r.title, r.created_at from runs r join conversations c on c.id = json_extract(r.input, '$.conversationId')
      where r.kind = 'ask' and r.user_id = 'owner' and (c.external_id = ? or c.external_id like ?) and (c.channel = 'lark' or c.channel like 'lark:%') and r.created_at > ?
      order by r.created_at desc limit 4`,
    chatId, `${chatId}#%`, new Date(since).toISOString(),
  );
  // How long ago, when it was today-ish: “just now in this very chat” is what says the owner is here and will answer.
  const ago = wrote?.last && at - wrote.last < 24 * 3600_000 ? `（${Math.max(1, Math.round((at - wrote.last) / 60_000))} 分钟前）` : "";
  return [
    wrote?.n ? `- 近 14 天本人在这里发了 ${wrote.n} 条消息，最近一次 ${new Date(wrote.last!).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}${ago}。` : "- 近 14 天本人没有在这里发过言。",
    asks.length ? `- 这里有人 @ 过助手（最近 ${asks.length} 次）：${asks.map((a) => `“${truncate(a.title.replace(/\s+/g, " "), 40)}”`).join("、")}。` : "",
  ].filter(Boolean).join("\n");
}

/**
 * The owner's context for a run that decides on its own what to tell them, in one place: this moment
 * (ownerNow), the work state of the last weeks (the summary of personal/state/work, agents/work-state.ts),
 * what they were already told about the items at hand (toldOwner), how the owner uses the chat at
 * hand (ownerInChat) and who the person at hand is (their card; for a run that is not the owner's own,
 * `reader`, only what that reader may see of their shared profile, never the owner's card).
 * Named parts; each run takes the ones it needs and words its own heading around them.
 */
export async function ownerContextParts(app: App, opts: { now?: boolean; state?: boolean; chatId?: string; person?: { id?: string | null; name?: string | null }; reader?: { userId: string; guest?: boolean; scope?: string[] | null }; told?: string[] } = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (opts.chatId) {
    const here = await ownerInChat(app, opts.chatId);
    if (here) out["本人在这个会话里"] = here;
  }
  if (opts.now) {
    const at = await ownerNow(app);
    if (at) out["本人此刻"] = at;
  }
  if (opts.told?.length) {
    const told = await toldOwnerText(app, opts.told);
    if (told) out["最近 24 小时已经告诉过本人的"] = told;
  }
  if (opts.state && app.config.workState.inject) {
    const brief = await workStateBrief(app);
    if (brief) out["本人近况"] = brief;
  }
  if (opts.person) {
    const reader = opts.reader ?? { userId: OWNER };
    const line = await personBrief(app, opts.person, reader);
    if (line) out[reader.userId === OWNER && !reader.guest ? "对方的人物卡" : "对方的画像"] = line;
  }
  return out;
}

/** The same as text: a heading line per part (`hints` adds a note after a heading). */
export async function ownerContextText(app: App, opts: Parameters<typeof ownerContextParts>[1] & { hints?: Record<string, string> } = {}): Promise<string> {
  return Object.entries(await ownerContextParts(app, opts))
    .map(([k, v]) => `${k}${opts.hints?.[k] ? `（${opts.hints[k]}）` : ""}：\n${v}`)
    .join("\n\n");
}
