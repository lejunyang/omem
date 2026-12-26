import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { HttpError, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { requireOpenClass } from "../../../kernel/modules/context-classes.ts";
import { chatSourceLinks, lastGroupMessage } from "../../sources/profiles.ts";
import { itemAccess } from "../access.ts";
import { getItem, isClosed, toItem, type Item, type ItemRow } from "../store.ts";
import { openWaits, type Waiting } from "../tracking/plan/store.ts";
import { signalViewer } from "../tracking/signals/store.ts";
import { chatFollowChoices, larkChatOfUri } from "../work/chat-follow-state.ts";
import { seesItem, seesLine, viewerOf } from "./member-work.ts";
import { joinableLine } from "./people.ts";
import { teamLineAskCounts } from "./team-line-results.ts";

const DAY = 86_400_000;
const LIMIT = 200;
type Detail = Pick<Item, "id" | "title" | "status" | "kind" | "dueAt" | "waitingOn"> & {
  ownerId: string; lastProgressAt: string; stalledDays: number; blockedBy: string | null;
  /** 先后关系上还在等的几件（tracking/plan/），各等了几个工作日；没有就不写。 */
  waitsFor?: Pick<Waiting, "id" | "title" | "days">[];
};
/** `itemIds`: the ones the reader may open; `hidden`: how many more there are. */
type Wait = { from: string; to: string; itemIds: string[]; hidden?: number };

type Row = ItemRow & {
  user_name: string; progress: string | null; link_kind: string | null; ref: string | null;
  channel: string | null; settings: string | null; last_message: string | null; answered_at: string | null;
};

// 近况和问进度都是给别人看的，谁的“仅私下”事项都不算。只登记了跟进人的 linked 事项不在树上。先按事项汇总时间线，再关联会话，避免事件和会话相乘。
// 进展沿用事项收尾的人工操作和带来源的记录，排除系统自动跟群等带来源的事件。需求的提醒（tracking/signals/facts.ts）也按这个口径，改时一起改。
async function overviewRows(app: App, lineId: string, forAsk: boolean) {
  return all<Row>(app.db, `with recursive branch(id, depth) as (
      select id, 0 from items where id = ?
      union all select i.id, b.depth + 1 from items i join branch b on i.parent_id = b.id where i.status <> 'candidate' and i.visibility <> 'private'
    ), progress as (
      select e.item_id, max(e.at) as last_at from item_events e join branch b on b.id = e.item_id
      where e.kind not in ('auto','reminded','reminder-failed','expiry-review') and e.actor not in ('host','system')
        and (e.actor in ('user','owner','person') or e.source_refs <> '[]') group by e.item_id
    ), links(item_id, kind, ref, answered_at) as (
      select m.item_id, m.kind, m.ref, null from item_materials m join branch b on b.id = m.item_id
        where m.kind in ('conversation', 'source')
      union all select f.item_id, 'finding', f.chat_id, null from source_findings f join branch b on b.id = f.item_id
        where f.chat_id is not null and f.superseded_at is null and f.retracted = 0
      union all select r.item_id, 'removed', r.chat_id, null from item_chat_follow r join branch b on b.id = r.item_id
        where r.state = 'removed'
      union all select s.item_id, 'stage', s.assignee, null from item_stages s join branch b on b.id = s.item_id
        join item_flows f on f.item_id = s.item_id
        where ? = 1 and s.assignee is not null and s.state in ('doing','blocked','gated') and f.ended_at is null
      union all select c.item_id, 'answer', cast(a.context as text), c.at from item_changes c join branch b on b.id = c.item_id
        join asks a on a.id = substr(c.source_key, 5) where ? = 1 and c.origin = 'member'
    )
    select i.*, coalesce(u.name, i.user_id) as user_name, p.last_at as progress, l.kind as link_kind, coalesce(c.external_id, l.ref) as ref,
      l.answered_at, c.channel, c.settings,
      case when ? = 1 and c.id is not null then (select max(m.created_at) from messages m where m.conversation_id = c.id) end as last_message
      from branch b join items i on i.id = b.id left join users u on u.id = i.user_id
      left join progress p on p.item_id = i.id left join links l on l.item_id = i.id
      left join conversations c on l.kind = 'conversation' and c.id = l.ref
      order by b.depth, i.created_at, i.id`, lineId, Number(forAsk), Number(app.config.work.teamLines.ask !== "off"), Number(forAsk));
}

/** 和 chatOpenItems 一样看聊天材料、有效发现和来源引用。线自己加的群适用于全线，子项的群只算在自己身上。 */
async function linkedChats(app: App, line: Item, open: Item[], rows: Row[], forAsk: boolean) {
  const { added, dropped } = await chatFollowChoices(app, line.id);
  const linked = new Map<string, Map<string, number>>();
  linked.set(line.id, new Map([...added].map(chat => [chat, 0])));
  if ((!forAsk && added.size) || !open.length) return linked;
  const sources = new Map<string, string[]>();
  for (const item of [line, ...open]) {
    sources.set(item.id, item.sourceRefs.filter(r => r.startsWith("src:")).map(r => r.slice(4).split("#")[0]));
  }
  const removed = new Set(rows.filter(r => r.link_kind === "removed").map(r => r.id + ":" + r.ref));
  function link(id: string, chat: string, at = 0) {
    if (dropped.has(chat) || removed.has(id + ":" + chat)) return;
    if (!linked.has(id)) linked.set(id, new Map());
    const chats = linked.get(id)!;
    chats.set(chat, Math.max(at, chats.get(chat) ?? 0));
  }
  for (const { id, link_kind, ref, channel, settings, last_message } of rows) {
    const refs = sources.get(id);
    if (!refs || !ref) continue;
    if (link_kind === "source") refs.push(ref);
    if (link_kind === "finding") link(id, ref.split("#")[0]);
    if (link_kind === "conversation") {
      if (forAsk && (!channel?.startsWith("lark") || JSON.parse(settings!).group === false)) continue;
      link(id, ref.split("#")[0], last_message ? Date.parse(last_message) : 0);
    }
  }
  const ids = [...new Set([...sources.values()].flat())];
  if (ids.length) {
    const chats = new Map((await chatSourceLinks(app, ids)).map(s => [s.id, larkChatOfUri(s.uri)]));
    for (const [id, refs] of sources) for (const ref of refs) {
      const chat = chats.get(ref);
      if (chat) link(id, chat);
    }
  }
  return linked;
}

/** 有关联话题的先比较话题发言时间。只挂了群时，才比较整群的最近消息。 */
async function recentGroups(app: App, linked: Map<string, Map<string, number>>) {
  const ids = [...new Set([...linked.values()].flatMap(chats => [...chats.keys()]))].filter(id => id.startsWith("oc_"));
  const result = new Map<string, string>();
  const latest = new Map(await seqMap(ids, async id => [id, await lastGroupMessage(app, id)]));
  for (const [id, chats] of linked) {
    let last = -1, latestConversation = 0;
    for (const [chat, at] of chats) {
      const captured = latest.get(chat);
      if (captured == null) continue;
      if (at > latestConversation || (at === latestConversation && captured > last)) {
        result.set(id, chat);
        latestConversation = at;
        last = captured;
      }
    }
  }
  return result;
}

/**
 * 线所在空间里的事项全部算进汇总，不管看的人读不读得到：线的主人是成员时，别人“等待 / 稍后”的事也要数上、问到。
 * 别的空间里的（包括成员个人空间的）只算看的人自己读得到的。`visible` 是他读得到的那些，明细只列这些。
 */
async function overviewData(app: App, line: Item, viewerId: string, now: number, stallDays: number, spaces: readonly string[] | null | undefined, forAsk: boolean) {
  const lineId = line.id;
  const access = await capabilityAccess(app, viewerId);
  if (!await itemAccess(app, viewerId, line, "read", access)) {
    if (forAsk) return null;
    throw new HttpError(404, "工作线不存在");
  }
  if (spaces && !spaces.includes(line.spaceId)) throw new HttpError(403, "这条线不在这次运行能用的空间里");
  requireOpenClass("items", line, `读工作线 ${line.id}`);
  const members = await all<{ user_id: string; name: string }>(app.db,
    `select p.user_id, coalesce(u.name, p.user_id) as name from item_people p left join users u on u.id = p.user_id
      where p.item_id = ? order by p.user_id = ? desc, p.added_at, p.user_id`, lineId, line.userId);
  if (!await joinableLine(app, line) || !members.length) throw new HttpError(400, "这不是共同的线。请选择团队空间里已有跟进人的顶层工作线。");
  const viewer = access.preset === "owner" ? null : await viewerOf(app, viewerId, access);
  if (viewer && !seesLine(viewer, line, true)) throw new HttpError(404, "工作线不存在");

  const zone = app.config.timezone;
  const { year, month, day, weekday } = zonedParts(now, zone);
  const monday = new Date(Date.UTC(year, month - 1, day - (weekday + 6) % 7)).toISOString().slice(0, 10);
  const weekStart = zoneMidnight(monday, zone).getTime();
  const soon = now + 3 * DAY;
  const person = async (userId: string, name: string) => ({
    userId, name: await nameForOthers(app, userId, name), open: 0, stalled: 0, waiting: 0, dueSoon: 0, closedThisWeek: 0,
  });
  const people = new Map(await seqMap(members, async p => [p.user_id, await person(p.user_id, p.name)]));

  const rows = await overviewRows(app, lineId, forAsk);
  const unique = new Map<string, Row>();
  const together = new Set<string>();
  for (const row of rows) {
    const item = unique.get(row.id) ?? row;
    // 成员回答经 recordChange 写入变化台账，和事项事件一起算进展。
    if (row.answered_at && row.answered_at > (item.progress ?? "") && JSON.parse(row.ref!).teamLineId === lineId) item.progress = row.answered_at;
    if (row.link_kind === "stage" && row.ref !== line.userId) together.add(row.id);
    unique.set(row.id, item);
  }
  const visible = new Set([lineId]), counted = new Set([lineId]);
  const open: (Item & { lastProgressAt: string })[] = [];
  for (const row of unique.values()) {
    if (row.id === lineId) continue;
    const item = toItem(row);
    if (spaces && !spaces.includes(item.spaceId)) continue;
    if (await itemAccess(app, viewerId, item, "read", access) && visible.has(row.parent_id!) && (!viewer || seesItem(viewer, item, true))) visible.add(item.id);
    else if (item.spaceId !== line.spaceId) continue;
    counted.add(item.id);
    if (!people.has(item.userId)) people.set(item.userId, await person(item.userId, row.user_name));
    if (isClosed(item.status)) {
      const closed = item.closedAt && Date.parse(item.closedAt);
      if (closed && closed >= weekStart && closed <= now) people.get(item.userId)!.closedThisWeek++;
    } else open.push({ ...item, lastProgressAt: row.progress ?? item.updatedAt });
  }

  const names = new Map<string, string | null>();
  for (const { name, userId } of people.values()) names.set(name, names.has(name) ? null : userId);
  const waits = new Map<string, Wait>();
  const items: Detail[] = [], links = await openWaits(app, open.map(i => i.id), new Date(now));
  const wait = (from: string, to: string, id: string) => {
    const key = JSON.stringify([from, to]), w = waits.get(key) ?? { from, to, itemIds: [] };
    if (!w.itemIds.includes(id)) waits.set(key, { ...w, itemIds: [...w.itemIds, id] });
  };
  for (const { id, title, userId, kind, status, dueAt, waitingOn, lastProgressAt } of open) {
    const p = people.get(userId)!;
    const elapsed = now - Date.parse(lastProgressAt);
    const stalledDays = elapsed > stallDays * DAY ? Math.floor(elapsed / DAY) : 0;
    p.open++;
    if (stalledDays) p.stalled++;
    if (dueAt && Date.parse(dueAt) <= soon) p.dueSoon++;
    let blockedBy: string | null = null;
    const before = links.get(id);
    if (waitingOn || before) p.waiting++;
    if (waitingOn) {
      blockedBy = waitingOn.startsWith("user:") ? people.get(waitingOn.slice(5))?.userId ?? null : names.get(waitingOn) ?? null;
      if (blockedBy) wait(userId, blockedBy, id);
    }
    // 等的那件在线上的谁手里，也算谁在等谁。
    for (const w of before ?? []) if (w.ownerId !== userId && people.has(w.ownerId)) wait(userId, w.ownerId, id);
    items.push({ id, title, ownerId: userId, kind, status, dueAt, waitingOn, lastProgressAt, stalledDays, blockedBy,
      ...(before ? { waitsFor: before.map(w => ({ id: w.id, title: w.title, days: w.days })) } : {}) });
  }
  const due = (i: Detail) => i.dueAt ? Date.parse(i.dueAt) : Infinity;
  items.sort((a, b) => Number(due(b) < now) - Number(due(a) < now) || b.stalledDays - a.stalledDays ||
    Number(due(b) <= soon) - Number(due(a) <= soon) || due(a) - due(b));
  return { people, waits, items, visible, counted, open, together, linked: await linkedChats(app, line, open, rows, forAsk) };
}

/**
 * 共同的线的近况。汇总（按人的数、谁在等谁、问进度的次数）按整条线算，明细只列看的人读得到的，`hidden` 是另外还有几件没结。
 * `signals` 是哪几件上有提醒，插件和团队标准给的（tracking/signals/）。
 */
/** `stallDays` left out: the same threshold the daily asking uses (`work.teamLines.stallDays`), so the page and the asking agree. */
export async function teamLineOverview(app: App, lineId: string, viewerId: string, now = Date.now(), stallDays = app.config.work.teamLines.stallDays, spaces?: readonly string[] | null) {
  const line = await getItem(app, lineId);
  const { people, waits, items, visible, counted, open, linked } = (await overviewData(app, line, viewerId, now, stallDays, spaces, false))!;
  const seen = items.filter(i => visible.has(i.id));
  const signals = await signalViewer(app, line.spaceId, viewerId), flagged = seen.map(i => [i.id, signals(i.id, true)] as const).filter(([, list]) => list.length);
  const noChat = linked.get(lineId)!.size ? [] : open.filter(i => visible.has(i.id) && !linked.has(i.id)).map(i => i.id);
  return {
    line: { id: line.id, title: line.title, ownerId: line.userId, spaceId: line.spaceId },
    // 等的那件他读不到内容的，不写标题。
    people: [...people.values()], items: seen.slice(0, LIMIT).map(i => (i.waitsFor ? { ...i, waitsFor: i.waitsFor.map(w => (visible.has(w.id) || !counted.has(w.id) ? w : { ...w, title: "一件你看不到的事" })) } : i)), more: seen.length > LIMIT, hidden: items.length - seen.length,
    waits: [...waits.values()].map(w => {
      const itemIds = w.itemIds.filter(id => visible.has(id)), hidden = w.itemIds.length - itemIds.length;
      return { ...w, itemIds, ...(hidden ? { hidden } : {}) };
    }), noChat, ...(flagged.length ? { signals: Object.fromEntries(flagged) } : {}), generatedAt: new Date(now).toISOString(),
    ...(app.config.work.teamLines.ask === "off" ? {} : { asks: await teamLineAskCounts(app, lineId, counted, now) }),
  };
}

/** 巡看线所在空间里挂着的全部事项。只有其他人也参与的事才问线主人。 */
export async function teamLineProgressItems(app: App, line: Item, now: number, stallDays: number) {
  const data = await overviewData(app, line, line.userId, now, stallDays, [line.spaceId], true);
  if (!data) return [];
  const { items, open, linked, together } = data;
  const groups = await recentGroups(app, linked);
  for (const item of open) if (item.userId !== line.userId) together.add(item.parentId!);
  return items.filter(i => i.status !== "snoozed" && (i.ownerId !== line.userId || together.has(i.id) ||
    (i.blockedBy && i.blockedBy !== line.userId))).map(i => ({ ...i, chatId: groups.get(i.id) ?? groups.get(line.id) ?? null }));
}
