import { seqFilter, seqMap, seqSome } from "../../../core/seq.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { itemAccess } from "../../../context/items/access.ts";
import type { Reading } from "../../../context/sources/jobs/ingest-follow.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { json, now, truncate } from "../../../core/util.ts";
import { accessibleSpaces, canWrite, nameForOthers, OWNER } from "../../../core/users.ts";
import { chatCopies, knownGroup } from "../../../context/sources/intake/chat-copies.ts";
import { mayRunRoutine } from "../../../context/items/members/member-routine.ts";
import { getItem, isClosed, type Item } from "../../../context/items/store.ts";
import { itemContext } from "../../intake/listen.ts";
import { itemFlow, itemStages, type ItemFlow } from "../store.ts";
import { sourceReadable, sourceVisible } from "../../../kernel/identity/visibility.ts";
import { writtenBy } from "../../../kernel/identity/chat-readers.ts";
import { chatFollowChoices, chatFollowStates, larkChatOfUri, mainMaterialCopy } from "../../../context/items/work/chat-follow-state.ts";
import { commitFindings, FINDINGS_CURSOR, ingestPending, ingestRead, ingestWaitMs, initFindingsCursor, readCovers, type FindingsMark } from "./findings.ts";
import { validateItemRefs } from "../../../context/items/work/evidence.ts";
import { privatelyHeld } from "../../../kernel/identity/visibility/private.ts";

export type Source = { id: string; kind: string; title: string; space_id: string; updated_at: string; uri: string; captured_at: string };
export type Cursor = { source_id: string; line: number; source_updated_at: string; started_at: string; seen: string | null };
/**
 * `seen`: a document's line hashes as of this batch, kept so the next batch is only the lines that are new.
 * `owner` on a line: the item's person said it themselves (a chat message of theirs, their own turn in a conversation).
 */
type FollowLine = { line: number; text: string; owner?: boolean; senderId?: string; at?: number };
/** `mates`: a group's lines this batch hands over for the other items following it (they were 整理's for this item). */
type Part = { source: string; from: number; to: number; updatedAt: string; lines: FollowLine[]; seen?: number[]; mates?: true };
/**
 * Another item following the same group, whose changes this run notes from the group's lines too
 * (groupPlan): its own anchor, the copy it follows, and the part of the batch that is that group (`via`).
 */
export type Mate = { itemId: string; userId: string; startedAt: string; chat: string; source: string; via: string };
/**
 * `parts`: the lines read as they are (what 整理 does not cover). `findings`: the item's new findings
 * (loops/flows/follow/findings.ts) — their ids, the lines they cite, and where the findings cursor goes after this batch.
 */
export type Batch = { startedAt: string; parts: Part[]; findings?: { ids: string[]; refs: string[]; through: FindingsMark } };

const KINDS = ["chat", "doc", "meeting", "conversation"];
/**
 * The originals behind an item's places and materials, by indexed lookups only: a linked source by
 * id, a conversation's transcript by (space, uri), and the live chat by its URI. The same chat or document kept in
 * two spaces (two copies with one uri) is one place: only its main copy is followed.
 */
export async function sourcesOf(app: App, item: Item): Promise<Source[]> {
  const allowed = await accessibleSpaces(app, item.userId);
  const choices = await chatFollowChoices(app, item.id), states = await chatFollowStates(app, item.id);
  const manual = item.parentId ? new Set<string>() : choices.added;
  const follows = (chat: string) => !choices.dropped.has(chat) && (manual.has(chat) ||
    states.get(chat)?.state !== "removed" && (states.get(chat)?.state !== "idle" || choices.added.has(chat)));
  const cols = "id,kind,title,space_id,updated_at,uri,captured_at", found = new Map<string, Source>();
  const add = async (s: Source | undefined) => {
    if (!s || !KINDS.includes(s.kind) || allowed && !allowed.includes(s.space_id)) return;
    if (s.kind === "chat") {
      const chat = larkChatOfUri(s.uri);
      if ((chat && !follows(chat)) || await sourceVisible(app, item.userId, s.id) !== true) return;
    }
    found.set(s.id, s);
  };
  const addLive = async (chat: string) => {
    for (const s of await all<Source>(app.db, `select ${cols} from sources where uri=? and kind='chat' and deleted_at is null`, `lark:${chat}`)) await add(s);
  };
  for (const m of await all<{ kind: string; ref: string }>(app.db, "select kind,ref from item_materials where item_id=? and kind in ('source','conversation') order by id", item.id)) {
    if (m.kind === "source") { await add(await one<Source>(app.db, `select ${cols} from sources where id=? and deleted_at is null`, m.ref)); continue; }
    const c = await one<{ space_id: string; channel: string; external_id: string | null }>(app.db, "select space_id,channel,external_id from conversations where id=? and user_id=?", m.ref, item.userId);
    if (!c) continue;
    const chat = c.channel.startsWith("lark") && c.external_id ? c.external_id.split("#")[0] : null;
    if (chat && !follows(chat)) continue;
    await add(await one<Source>(app.db, `select ${cols} from sources where space_id=? and uri=? and deleted_at is null`, c.space_id, `conversation:${m.ref}`));
    if (!chat) continue;
    await addLive(chat);
  }
  for (const chat of manual) await addLive(chat);
  const copies = new Map<string, Source[]>();
  for (const s of found.values()) copies.set(s.uri, [...copies.get(s.uri) ?? [], s]);
  return seqMap([...copies.values()], async (same) => same.length === 1 ? same[0] : await mainMaterialCopy(app, item, same));
}
/**
 * The open items of this person whose follow-up reads this source now (sourcesOf the other way
 * round): an item with it, a copy of it or (a chat) a Feishu conversation in it among its materials,
 * or the chat added to its 关注's groups. 整理 is told about them, so the findings it writes for the
 * lines can name the item, which is what the follow-up then reads instead of the lines.
 */
export async function itemsFollowing(app: App, sourceId: string, userId: string): Promise<{ id: string; title: string }[]> {
  return (await followingItems(app, sourceId, userId)).map(({ item }) => ({ id: item.id, title: item.title }));
}

async function followingItems(app: App, sourceId: string, userId: string) {
  const s = await one<Source>(app.db, "select id,kind,title,space_id,updated_at,uri,captured_at from sources where id=? and deleted_at is null", sourceId);
  if (!s || !KINDS.includes(s.kind) || s.kind === "conversation") return [];
  const out: { item: Item; anchor: NonNullable<Awaited<ReturnType<typeof followAnchor>>>; source: Source }[] = [];
  for (const id of await followingIds(app, s.uri, s.kind === "chat" ? larkChatOfUri(s.uri) : undefined)) {
    const item = await one<{ user_id: string | null; status: string }>(app.db, "select user_id,status from items where id=?", id);
    if (!item || (item.user_id ?? OWNER) !== userId || isClosed(item.status)) continue;
    const anchor = await followAnchor(app, id);
    if (!anchor) continue;
    const full = await getItem(app, id);
    const source = (await sourcesOf(app, full)).find((x) => x.uri === s.uri);
    if (source) out.push({ item: full, anchor, source });
  }
  return out;
}

/**
 * The items that may be following this place (anyone's, open or not; sourcesOf decides): with a copy of it
 * among their materials, and for a chat a Feishu conversation in it or the chat added to their 关注.
 * `limit` per lookup: a few for the callers that look at every person's items, else a cap no real group reaches.
 */
async function followingIds(app: App, uri: string, chat: string | undefined, limit = 10_000) {
  const ids = new Set((await all<{ item_id: string }>(app.db, "select distinct item_id from item_materials where kind='source' and ref in (select id from sources where uri=? and deleted_at is null) limit ?", uri, limit)).map((r) => r.item_id));
  if (chat) {
    for (const r of await all<{ item_id: string }>(app.db, `select distinct item_id from item_materials where kind='conversation' and ref in
      (select id from conversations where channel like 'lark%' and (external_id=? or external_id glob ?)) limit ?`, chat, `${chat}#*`, limit)) ids.add(r.item_id);
    for (const r of await all<{ item_id: string }>(app.db, `select item_id from listen_contexts where kind='item' and status='active' and item_id is not null
      and exists(select 1 from json_each(settings,'$.added') where value=?) limit ?`, chat, limit)) ids.add(r.item_id);
  }
  return ids;
}

// ------------------------------------------------------------------ a group several items follow

type Follower = { id: string; userId: string; spaceId: string; startedAt: string; source: string };
type GroupPlan = { lead: string; leadSource: string; leadStartedAt: string; followers: Follower[] };
/** Per pass of the patrol: each group's plan, worked out once. */
export type GroupCache = Map<string, GroupPlan | null>;

/** The open items (anyone's) whose follow-up reads this group now, with the copy each follows; at most 30. */
async function groupFollowers(app: App, chat: string): Promise<Follower[]> {
  const out: Follower[] = [];
  for (const id of [...await followingIds(app, `lark:${chat}`, chat, 100)].sort()) {
    if (out.length >= 30) break;
    const row = await one<{ status: string }>(app.db, "select status from items where id=? and visibility <> 'private'", id);
    const f = row && !isClosed(row.status) ? await followAnchor(app, id) : null;
    if (!f) continue;
    const item = await getItem(app, id);
    const s = (await sourcesOf(app, item)).find((x) => x.kind === "chat" && larkChatOfUri(x.uri) === chat);
    if (s) out.push({ id, userId: item.userId, spaceId: item.spaceId, startedAt: f.startedAt, source: s.id });
  }
  return out;
}

/**
 * Several items (several people's, or one person's) following one group: its new lines are read once,
 * in one run of the item that leads it, which notes the changes of all of them (docs/v2/context/team-work.md
 * 第 6 节). The lead is the item following the copy that reads the group first (sources/chat-copies.ts:
 * a team space's, the owner's, then members' in the order their accounts were made), of a person who may
 * start a follow-up run (the owner, or a member with their routine on); its run spends that person's quota.
 * Null: one item follows it, or nobody who may lead.
 */
async function groupPlan(app: App, chat: string, itemId: string, cache?: GroupCache): Promise<GroupPlan | null> {
  // What its person keeps 仅私下 is not put before another person's run: it reads the group itself.
  if ((await privatelyHeld(app, "item", [itemId])).size) return null;
  if (cache?.has(chat)) return cache.get(chat)!;
  let plan: GroupPlan | null = null;
  const followers = await groupFollowers(app, chat);
  // A group, not a private or bot chat (each person reads their own of those).
  if (followers.length > 1 && await knownGroup(app, chat)) {
    const copies = (await chatCopies(app, chat)).map((c) => c.id);
    const rank = (f: Follower) => { const i = copies.indexOf(f.source); return i < 0 ? copies.length : i; };
    const lead = (await seqFilter(followers, async (f) => await canWrite(app, f.userId, f.spaceId) && (f.userId === OWNER || await mayRunRoutine(app, f.userId))))
      .sort((a, b) => rank(a) - rank(b) || Number(a.userId !== OWNER) - Number(b.userId !== OWNER) || a.id.localeCompare(b.id))[0];
    if (lead) plan = { lead: lead.id, leadSource: lead.source, leadStartedAt: lead.startedAt, followers };
  }
  cache?.set(chat, plan);
  return plan;
}

/**
 * For an item another item leads its group for: when the lead's reading of the group begins (the time
 * of the line its cursor is on, or when it began following). Lines said before it are this item's own
 * to read (it followed the group before the lead did); the later ones wait for the lead's run.
 */
async function leadFrom(app: App, plan: GroupPlan): Promise<number | null> {
  const c = await one<{ line: number }>(app.db, "select line from item_follow_cursors where item_id=? and source_id=?", plan.lead, plan.leadSource);
  if (!c) return null;
  const at = (await one<{ at: number }>(app.db, `select max(at) at from (select * from (select m.create_ms at from lark_message_lines l join lark_messages m on m.message_id=l.message_id where l.source_id=? and l.line<=? order by l.line desc limit 1)
    union all select * from (select create_ms from lark_messages where source_id=? and line<=? order by line desc limit 1))`, plan.leadSource, c.line, plan.leadSource, c.line))?.at;
  return Math.max(at ?? 0, Date.parse(plan.leadStartedAt));
}

/**
 * New lines from people in one copy of a chat, by that copy's own line numbers: a message kept in several
 * copies has a line in each (lark_message_lines); copies captured before those were kept use the message's own.
 */
function chatLines(select: string, tail = "") {
  const cols = (line: string) => `${line} line,m.create_ms,m.sender_name,m.sender_kind,m.content,m.sender_id`;
  const people = "m.create_ms>? and m.sender_kind in ('user','owner')";
  return `select ${select} from (select ${cols("l.line")} from lark_message_lines l join lark_messages m on m.message_id=l.message_id where l.source_id=? and l.line>? and ${people}
    union all select ${cols("m.line")} from lark_messages m where m.source_id=? and m.line>? and ${people} and not exists(select 1 from lark_message_lines x where x.source_id=m.source_id and x.message_id=m.message_id))${tail}`;
}
const chatArgs = (s: Source, c: Cursor) => [s.id, c.line, Date.parse(c.started_at), s.id, c.line, Date.parse(c.started_at)];
/** The reconciliation cursor is independent of the follow-up batch cursor. */
export async function reconcileChatLines(app: App, item: Item, since: string, through: string) {
  const allLines: { source: string; line: number; at: number; text: string }[] = [], spaces = new Set<string>();
  for (const s of await sourcesOf(app, item)) {
    if (!await sourceReadable(app, item.userId, s.id)) continue;
    spaces.add(s.space_id);
    if (s.kind !== "chat") continue;
    const c: Cursor = { source_id: s.id, line: 0, source_updated_at: s.updated_at, started_at: since, seen: null };
    const rows = await all<{ line: number; at: number; text: string }>(app.db, chatLines("line,create_ms at,substr(sender_name,1,80) || '：' || substr(content,1,400) text", " where create_ms<=? order by create_ms desc limit 30"), ...chatArgs(s,c), Date.parse(through));
    allLines.push(...rows.map(l => ({ ...l, source: s.id })));
  }
  const text = allLines.sort((a,b) => b.at - a.at).slice(0, 30).reverse().map(l => `[src:${l.source}#L${l.line}] ${l.text}`).join("\n");
  return { text, spaces: [...spaces] };
}
/** A document is followed by its lines: a cheap hash of each, so an edit hands over only the lines that were not there before. */
const DOC_CHARS = 24000;
function lineHash(text: string) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
async function docLines(app: App, id: string) {
  const text = (await one<{ text: string }>(app.db, "select substr(text,1,?) text from sources where id=?", DOC_CHARS, id))?.text ?? "";
  return text.split("\n").map((text, i) => ({ line: i + 1, text: text.slice(0, 1200) }));
}
const hashesOf = (lines: { text: string }[]) => [...new Set(lines.filter((l) => l.text.trim()).map((l) => lineHash(l.text.trim())))];
const isDoc = (s: Source) => s.kind !== "chat" && s.kind !== "conversation";
const conversationRows = `with numbered as (select role,text,created_at,json_extract(meta,'$.speaker') speaker,json_extract(meta,'$.asker') asker,
  sum(2+length(text)-length(replace(text,char(10),''))) over (order by rowid) - (length(text)-length(replace(text,char(10),''))) line_end
  from messages where conversation_id=(select substr(uri,14) from sources where id=?) and json_extract(meta,'$.command') is null)
  select role,text,created_at,line_end,speaker,asker from numbered`;
async function tail(app: App, s: Source) {
  if (s.kind === "conversation") return (await one<{ line: number }>(app.db, "select coalesce(sum(2+length(text)-length(replace(text,char(10),''))),0) line from messages where conversation_id=(select substr(uri,14) from sources where id=?) and json_extract(meta,'$.command') is null", s.id))!.line;
  return (await one<{ line: number }>(app.db, "select coalesce(max(line),0) line from (select max(line) line from lark_message_lines where source_id=? union all select max(line) from lark_messages where source_id=?)", s.id, s.id))!.line;
}

/**
 * What an item is followed under: its flow while one runs, else its own 「关注」 (channels/listen-items.ts)
 * while that is on and the item open, from when the 关注 began. One a flow made for itself counts only
 * with the flow. `startedAt` keys the cursors and batches, so a new anchor starts from the current end.
 */
export async function followAnchor(app: App, id: string, at = now()): Promise<{ startedAt: string; flow: ItemFlow | null } | null> {
  const f = contextActive("flows") ? await itemFlow(app, id) : null;
  if (f && !f.endedAt) return { startedAt: f.startedAt, flow: f };
  const c = await itemContext(app, id);
  if (!c || c.byFlow || c.status !== "active" || (c.expiresAt && c.expiresAt <= at)) return null;
  const item = await one<{ status: string }>(app.db, "select status from items where id=?", id);
  return item && !isClosed(item.status) ? { startedAt: c.since, flow: null } : null;
}

/** A newly linked place starts at its current end too; removed or inaccessible places stop following. */
export async function initFollow(app: App, id: string, reset = false) {
  const f = await followAnchor(app, id);
  if (!f) return;
  if (reset) await run(app.db, "delete from item_follow_cursors where item_id=?", id);
  const sources = await sourcesOf(app, await getItem(app, id));
  for (const c of await all<Cursor>(app.db, "select * from item_follow_cursors where item_id=?", id))
    if (c.started_at !== f.startedAt || c.source_id !== FINDINGS_CURSOR && !sources.some((s) => s.id === c.source_id)) await run(app.db, "delete from item_follow_cursors where item_id=? and source_id=?", id, c.source_id);
  for (const s of sources) await initSource(app, id, f.startedAt, s);
  await initFindingsCursor(app, id, f.startedAt);
}

async function initSource(app: App, id: string, anchor: string, s: Source, startLine?: number) {
  if (await one(app.db, "select 1 from item_follow_cursors where item_id=? and source_id=?", id, s.id)) return;
  await run(app.db, "insert into item_follow_cursors(item_id,source_id,started_at,line,source_updated_at,seen,updated_at) values(?,?,?,?,?,?,?)",
    id, s.id, anchor, startLine ?? (isDoc(s) ? 0 : await tail(app, s)), s.updated_at, isDoc(s) ? JSON.stringify(hashesOf(await docLines(app, s.id))) : null, now());
}

async function pending(app: App, s: Source, c: Cursor): Promise<{ count: number; latest: number | null }> {
  if (s.kind === "chat") return (await one<{ count: number; latest: number | null }>(app.db, chatLines("count(*) count,max(create_ms) latest"), ...chatArgs(s, c)))!;
  if (s.kind === "conversation") {
    const r = (await one<{ count: number; latest: string | null }>(app.db, `select count(*) count,max(created_at) latest from (${conversationRows}) where line_end>? and role='user'`, s.id, c.line))!;
    return { count: r.count, latest: r.latest ? Date.parse(r.latest) : null };
  }
  return { count: s.updated_at > c.source_updated_at ? 1 : 0, latest: Date.parse(s.updated_at) };
}
export async function followView(app: App, id: string) {
  const f = await followAnchor(app, id);
  if (!f || !app.config.flows.follow.enabled) return [];
  return seqMap(await sourcesOf(app, await getItem(app, id)), async (s) => {
    const c = await one<Cursor>(app.db, "select * from item_follow_cursors where item_id=? and source_id=? and started_at=?", id, s.id, f.startedAt);
    const p = c ? await pending(app, s, c) : { count: 0, latest: null };
    return { sourceId: s.id, title: s.title, line: c?.line ?? null, updatedAt: c?.source_updated_at ?? null, pending: p.count, latestAt: p.latest === null ? null : new Date(p.latest).toISOString() };
  });
}

/** 单独跟进一次取 200 行，精读按本批已经截好的末行取。`userId` 是事项的人：标成 owner 的只有 ta 自己说的。 */
export async function chatRows(app: App, userId: string, s: Source, c: Cursor, through?: number) {
  const theirs = await writtenBy(app, userId);
  return (await all<{ line: number; name: string; said: string; sender_kind: string; sender_id: string | null; at: number }>(app.db,
    chatLines("line,substr(sender_name,1,80) name,substr(content,1,1200) said,sender_kind,sender_id,create_ms at",
      through === undefined ? " order by line limit 200" : " where line<=? order by line"), ...chatArgs(s, c), ...(through === undefined ? [] : [through])))
    .map(({ name, said, sender_kind, sender_id, line, at }) => {
      const owner = theirs.is({ sender_kind, sender_id });
      return { line, text: `${name}（${owner ? "owner" : "user"}）：${said}`, at, ...(owner ? { owner: true } : sender_id ? { senderId: sender_id } : {}) };
    });
}

/** 精读已经有原文。运行只记每件事项能引用的范围，文档行指纹留到提交游标时用。 */
type IngestPart = Pick<Part, "source" | "from" | "to" | "updatedAt"> & { selected?: number[] };
export type IngestItem = { itemId: string; title: string; startedAt: string; parts: IngestPart[] };

export async function ingestFollowItems(app: App, userId: string, spaceId: string, reading: Reading[], copyLines?: Record<string, number[]>) {
  const groups: GroupCache = new Map();
  const items = new Map<string, { item: Item; flow: ItemFlow | null; input: IngestItem; cursors: Part[] }>();
  const leads = new Map<string, Set<string>>();
  for (const { sourceId, from, to, version } of reading) {
    for (const { item, anchor, source } of await followingItems(app, sourceId, userId)) {
      // 只接手精读能写的普通事项。另一份副本的行号和游标归它自己的跟进。
      if (source.id !== sourceId || item.spaceId !== spaceId || classify("items", item).length ||
        !await canWrite(app, userId, item.spaceId) || !await itemAccess(app, userId, item, "write")) continue;
      // 刚开始关注、还没轮到第一次跟进时，也要按关注时间筛这批新消息。
      if (source.kind === "chat") await initSource(app, item.id, anchor.startedAt, source, from - 1);
      const c = await one<Cursor>(app.db, "select * from item_follow_cursors where item_id=? and source_id=? and started_at=?", item.id, sourceId, anchor.startedAt);
      if (!c) continue;
      const part: IngestPart = { source: sourceId, from, to, updatedAt: version };
      let seen: number[] | undefined, saved = true;
      if (source.kind === "chat") {
        const rows = await chatRows(app, userId, source, c, to);
        const covered = new Set(json<number[]>(c.seen ?? "[]", []).filter(n => n > c.line));
        const selected = copyLines?.[sourceId];
        const fresh = rows.filter(r => r.line >= from && !covered.has(r.line) && (!selected || selected.includes(r.line)));
        if (!fresh.length) continue;
        part.from = fresh[0].line;
        if (selected) part.selected = selected;
        const chat = larkChatOfUri(source.uri);
        const plan = chat ? await groupPlan(app, chat, item.id, groups) : null;
        // 同群另有精读不能代写的事项，仍由原来的主事项把这些行带给它们。
        const shared = plan?.lead === item.id && await seqSome(plan.followers, async f =>
          (f.userId !== userId || f.source !== sourceId || f.spaceId !== spaceId) && await mayCite(app, f.userId, `src:${sourceId}`));
        saved = !plan || plan.lead === item.id && !shared;
        // 聊天的 seen 暂存已跟过的行号，等补完前一批的空档或同群交接后再推进整段。
        for (const r of fresh) covered.add(r.line);
        if (shared || rows.some(r => !covered.has(r.line))) seen = [...covered];
      } else {
        if (!(await pending(app, source, c)).count) continue;
        seen = hashesOf(await docLines(app, sourceId));
      }
      let entry = items.get(item.id);
      if (!entry) {
        entry = { item, flow: anchor.flow, input: { itemId: item.id, title: item.title, startedAt: anchor.startedAt, parts: [] }, cursors: [] };
        items.set(item.id, entry);
      }
      entry.input.parts.push(part);
      entry.cursors.push({ ...part, lines: [], seen });
      if (saved) {
        if (!leads.has(sourceId)) leads.set(sourceId, new Set());
        leads.get(sourceId)!.add(item.id);
      }
    }
  }
  return { items: [...items.values()], leads };
}

/**
 * The groups of this batch that this item leads (groupPlan): the other items following them, which this
 * run notes changes for too, and the group's lines they need that are not in the batch as lines (整理
 * read them for this item, which gets its findings instead): a part of their own (`mates`), held back
 * from the early commit of the covered lines (`held`) so they reach the run.
 */
export async function matesFor(app: App, item: Item, parts: Part[], covered: Part[], groups: GroupCache) {
  const mates: Mate[] = [], extra: Part[] = [], held = new Set<string>();
  let lines = 0, latest = 0;
  for (const s of await sourcesOf(app, item)) {
    const chat = s.kind === "chat" ? larkChatOfUri(s.uri) : undefined;
    const plan = chat ? await groupPlan(app, chat, item.id, groups) : null;
    if (!chat || !plan || plan.lead !== item.id) continue;
    // Only items whose person may read these lines themselves (in the group): they are cited on their items.
    const others = await seqFilter(plan.followers, async (f) => f.id !== item.id && await mayCite(app, f.userId, `src:${s.id}`));
    const raw = parts.find((p) => p.source === s.id), done = covered.find((p) => p.source === s.id);
    if (!others.length || !raw && !done) continue;
    mates.push(...others.map((f) => ({ itemId: f.id, userId: f.userId, startedAt: f.startedAt, chat, source: f.source, via: s.id })));
    const c = await one<Cursor>(app.db, "select * from item_follow_cursors where item_id=? and source_id=?", item.id, s.id);
    if (!c) continue;
    const to = Math.max(raw?.to ?? 0, done?.to ?? 0), have = new Set(raw?.lines.map((l) => l.line));
    const rest = (await chatRows(app, item.userId, s, c)).filter((l) => l.line <= to && !have.has(l.line));
    if (done) held.add(s.id);
    if (!rest.length) continue;
    extra.push({ source: s.id, from: rest[0].line, to: rest.at(-1)!.line, updatedAt: s.updated_at, lines: rest, mates: true });
    lines += rest.length;
    latest = Math.max(latest, ...rest.map((l) => l.at));
  }
  return { mates, parts: extra, held, lines, latest };
}

/** What the run is told about the other items it notes changes for: whose, what, where their flow is. */
export async function matesBrief(app: App, mates: Mate[]) {
  return (await seqMap(mates, async (m) => {
    const item = await getItem(app, m.itemId), f = await followAnchor(app, m.itemId);
    const stages = f?.flow ? (await itemStages(app, m.itemId)).map((s) => `${s.id}（${f.flow!.definition.stages.find((d) => d.id === s.id)?.name ?? s.id}）：${s.state}`).join("；") : "";
    return [`- ${item.id}「${truncate(item.title, 60)}」（${await nameForOthers(app, item.userId)}的；截止：${item.dueAt ?? "未定"}）`,
      item.detail ? `  ${truncate(item.detail.replace(/\s+/g, " "), 300)}` : "", stages ? `  流程阶段：${stages}` : "  没有在走的流程：stages 不填"].filter(Boolean).join("\n");
  })).join("\n");
}

type Collected = { parts: Part[]; covered: Part[]; count: number; latest: number; waiting: string[]; late: string[] };
/**
 * The new content of an item's places since their cursors. Lines an ingest run of the item's person
 * finished reading (loops/flows/follow/findings.ts) are 整理's: they reach the follow-up as its findings, and
 * here they only move the cursor on (`covered`). Lines 整理 has in hand and not finished are waited for
 * (`waiting`), at most ingestWaitMs from when they were said, then read as they are (`late`). Everything
 * else is read as lines, as before: omem's own conversations (never digested), and what 整理 skips — a
 * chat captured without digesting, material marked reference-only or ignored, a space without
 * auto-ingest, someone else's run, a run that failed.
 */
export async function collect(app: App, item: Item, at: Date, groups?: GroupCache): Promise<Collected> {
  let count = 0, latest = 0;
  const parts: Part[] = [], covered: Part[] = [], waiting: string[] = [], late: string[] = [];
  const id = item.id, wait = ingestWaitMs(app);
  for (const s of await sourcesOf(app, item)) {
    const c = await one<Cursor>(app.db, "select * from item_follow_cursors where item_id=? and source_id=?", id, s.id);
    if (!c) continue;
    const p = await pending(app, s, c);
    if (!p.count) continue;
    if (s.kind === "chat") {
      const all200 = await chatRows(app, item.userId, s, c);
      // Another item leads this group (groupPlan): what is said after its reading begins is read in its run, for this item too.
      const chat = groups ? larkChatOfUri(s.uri) : undefined, plan = chat ? await groupPlan(app, chat, item.id, groups) : null;
      const until = plan && plan.lead !== id && await mayCite(app, item.userId, `src:${plan.leadSource}`) ? await leadFrom(app, plan) : null;
      const cut = until === null ? -1 : all200.findIndex((l) => l.at > until);
      const rows = cut < 0 ? all200 : all200.slice(0, cut);
      const reads = await ingestRead(app, item.userId, s.id), onIt = await ingestPending(app, item.userId, s.id);
      const followed = new Set(json<number[]>(c.seen ?? "[]", []).filter(n => n > c.line));
      if (!reads.r.length && !onIt && !followed.size) {
        // Not digested by 整理 for this person: the lines as they are.
        if (cut < 0) {
          count += p.count;
          latest = Math.max(latest, p.latest ?? 0);
        } else {
          count += rows.length;
          latest = Math.max(latest, ...rows.map((l) => l.at));
        }
        if (rows.length) parts.push({ source: s.id, from: rows[0].line, to: rows.at(-1)!.line, updatedAt: s.updated_at, lines: rows });
        continue;
      }
      const raw: FollowLine[] = [];
      let to = c.line;
      for (const l of rows) {
        if (followed.has(l.line) || readCovers(reads, l.line)) { to = l.line; continue; }
        if (onIt) {
          if (at.getTime() - l.at < wait) { waiting.push(s.id); break; }
          if (!late.includes(s.id)) late.push(s.id);
        }
        raw.push(l);
        to = l.line;
      }
      if (raw.length) {
        parts.push({ source: s.id, from: raw[0].line, to, updatedAt: s.updated_at, lines: raw });
        count += raw.length;
        latest = Math.max(latest, ...raw.map((l) => l.at ?? 0));
      } else if (to > c.line) covered.push({ source: s.id, from: c.line + 1, to, updatedAt: s.updated_at, lines: [] });
      continue;
    }
    if (s.kind === "conversation") {
      count += p.count;
      // Each non-command message appends a blank line then a heading and its possibly multiline text.
      const messages = await all<{ line_end: number; text: string; speaker: string | null; asker: string | null }>(app.db, `select line_end,substr(text,1,1200) text,speaker,asker from (${conversationRows}) where line_end>? and role='user' order by line_end limit 200`, s.id, c.line);
      // A colleague's turn in a conversation (a group the bot answers in) is theirs, not the owner's.
      const rows = messages.flatMap((m) => m.text.split("\n").map((text, i) => ({ line: m.line_end + i, text: `${i === 0 ? `${m.speaker || (m.asker ? `${m.asker}（同事）` : "本人")}：` : ""}${text}`, ...(!m.speaker && !m.asker ? { owner: true } : {}) })));
      parts.push({ source: s.id, from: rows[0].line, to: rows.at(-1)!.line, updatedAt: s.updated_at, lines: rows });
      latest = Math.max(latest, p.latest ?? 0);
      continue;
    }
    // A document 整理 read at this version: its findings stand for the change.
    if ((await ingestRead(app, item.userId, s.id)).v === s.updated_at) {
      covered.push({ source: s.id, from: 0, to: 0, updatedAt: s.updated_at, lines: [], seen: hashesOf(await docLines(app, s.id)) });
      continue;
    }
    if (await ingestPending(app, item.userId, s.id)) {
      if (at.getTime() - Date.parse(s.updated_at) < wait) { waiting.push(s.id); continue; }
      late.push(s.id);
    }
    // A changed document is read once, a bounded excerpt, and only its lines that were not there before go on.
    const lines = await docLines(app, s.id), before = c.seen ? new Set(json<number[]>(c.seen, [])) : null;
    const fresh = before ? lines.filter((l) => l.text.trim() && !before.has(lineHash(l.text.trim()))) : lines.filter((l) => l.text.trim());
    if (!fresh.length) {
      // Lines were only removed or moved: nothing to read, the cursor moves on.
      await run(app.db, "update item_follow_cursors set source_updated_at=?,seen=?,updated_at=? where item_id=? and source_id=?", s.updated_at, JSON.stringify(hashesOf(lines)), now(), id, s.id);
      continue;
    }
    count += p.count;
    parts.push({ source: s.id, from: fresh[0].line, to: fresh.at(-1)!.line, updatedAt: s.updated_at, lines: fresh, seen: hashesOf(lines) });
    latest = Math.max(latest, p.latest ?? 0);
  }
  return { parts, covered, count, latest, waiting, late };
}
export async function commitParts(app: App, id: string, startedAt: string, parts: Part[]) {
  for (const p of parts) {
    await run(app.db, `update item_follow_cursors set line=max(line,?),source_updated_at=?,seen=coalesce(?,seen),updated_at=?
      where item_id=? and source_id=? and started_at=?`, p.seen ? 0 : p.to, p.updatedAt, p.seen ? JSON.stringify(p.seen) : null, now(), id, p.source, startedAt);
  }
}
export async function commitBatch(app: App, id: string, batch: Batch) {
  await commitParts(app, id, batch.startedAt, batch.parts);
  if (batch.findings) await commitFindings(app, id, batch.startedAt, batch.findings.through);
}

/**
 * Whether the person may cite these lines on their item: a space of theirs, or a group's lines they
 * were in the group for though the copy is someone else's (items/evidence.ts, auth/chat-readers.ts).
 */
export async function mayCite(app: App, userId: string, ref: string) {
  try { await validateItemRefs(app, [ref], userId, null, null); return true; } catch { return false; }
}
