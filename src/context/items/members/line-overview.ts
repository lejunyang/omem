import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { HttpError, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { requireOpenClass } from "../../../kernel/modules/context-classes.ts";
import { chatSourceLinks } from "../../sources/profiles.ts";
import { itemAccess } from "../access.ts";
import { getItem, isClosed, toItem, type Item, type ItemRow } from "../store.ts";
import { chatFollowChoices, larkChatOfUri } from "../work/chat-follow-state.ts";
import { seesItem, seesLine, viewerOf } from "./member-work.ts";
import { joinableLine } from "./people.ts";

const DAY = 86_400_000;
const LIMIT = 200;
type Detail = Pick<Item, "id" | "title" | "status" | "kind" | "dueAt" | "waitingOn"> & {
  ownerId: string; lastProgressAt: string; stalledDays: number; blockedBy: string | null;
};
type Wait = { from: string; to: string; itemIds: string[] };

type Row = ItemRow & { user_name: string; progress: string | null; link_kind: string | null; ref: string | null };

// 只登记了跟进人的 linked 事项不在树上。先按事项汇总时间线，再关联会话，避免事件和会话相乘。
// 进展沿用事项收尾的人工操作和带来源的记录，排除系统自动跟群等带来源的事件。
function overviewRows(app: App, lineId: string) {
  return all<Row>(app.db, `with recursive branch(id, depth) as (
      select id, 0 from items where id = ?
      union all select i.id, b.depth + 1 from items i join branch b on i.parent_id = b.id where i.status <> 'candidate'
    ), progress as (
      select e.item_id, max(e.at) as last_at from item_events e join branch b on b.id = e.item_id
      where e.kind not in ('auto','reminded','reminder-failed','expiry-review') and e.actor not in ('host','system')
        and (e.actor in ('user','owner','person') or e.source_refs <> '[]') group by e.item_id
    ), links(item_id, kind, ref) as (
      select m.item_id, m.kind, coalesce(c.external_id, m.ref)
        from item_materials m join branch b on b.id = m.item_id left join conversations c on m.kind = 'conversation' and c.id = m.ref
        where m.kind in ('conversation', 'source')
      union all select f.item_id, 'finding', f.chat_id from source_findings f join branch b on b.id = f.item_id
        where f.chat_id is not null and f.superseded_at is null and f.retracted = 0
      union all select r.item_id, 'removed', r.chat_id from item_chat_follow r join branch b on b.id = r.item_id
        where r.state = 'removed'
    )
    select i.*, coalesce(u.name, i.user_id) as user_name, p.last_at as progress, l.kind as link_kind, l.ref
      from branch b join items i on i.id = b.id left join users u on u.id = i.user_id
      left join progress p on p.item_id = i.id left join links l on l.item_id = i.id
      order by b.depth, i.created_at, i.id`, lineId);
}

/** 和 chatOpenItems 一样看聊天材料、有效发现和来源引用。线自己加的群适用于全线，子项的群只算在自己身上。 */
function withoutChat(app: App, line: Item, open: Item[], rows: Row[]) {
  const { added, dropped } = chatFollowChoices(app, line.id);
  if (added.size || !open.length) return [];
  const sources = new Map<string, string[]>();
  for (const item of [line, ...open]) {
    sources.set(item.id, item.sourceRefs.filter(r => r.startsWith("src:")).map(r => r.slice(4).split("#")[0]));
  }
  const removed = new Set(rows.filter(r => r.link_kind === "removed").map(r => r.id + ":" + r.ref));
  const linked = new Set<string>();
  function link(id: string, chat: string) {
    if (!dropped.has(chat) && !removed.has(id + ":" + chat)) linked.add(id);
  }
  for (const { id, link_kind, ref } of rows) {
    const refs = sources.get(id);
    if (!refs || !ref) continue;
    if (link_kind === "source") refs.push(ref);
    if (link_kind === "finding" || link_kind === "conversation") link(id, ref.split("#")[0]);
  }
  const ids = [...new Set([...sources.values()].flat())];
  if (ids.length) {
    const chats = new Map(chatSourceLinks(app, ids).map(s => [s.id, larkChatOfUri(s.uri)]));
    for (const [id, refs] of sources) for (const ref of refs) {
      const chat = chats.get(ref);
      if (chat) link(id, chat);
    }
  }
  return linked.has(line.id) ? [] : open.filter(i => !linked.has(i.id)).map(i => i.id);
}

/** 共同的线的近况。先按线详情的可见范围取事项，汇总和等待关系都在裁剪明细前计算。 */
export function teamLineOverview(app: App, lineId: string, viewerId: string, now = Date.now(), stallDays = 5, spaces?: readonly string[] | null) {
  const line = getItem(app, lineId);
  const access = capabilityAccess(app, viewerId);
  if (!itemAccess(app, viewerId, line, "read", access)) throw new HttpError(404, "工作线不存在");
  if (spaces && !spaces.includes(line.spaceId)) throw new HttpError(403, "这条线不在这次运行能用的空间里");
  requireOpenClass("items", line, `读工作线 ${line.id}`);
  const members = all<{ user_id: string; name: string }>(app.db,
    `select p.user_id, coalesce(u.name, p.user_id) as name from item_people p left join users u on u.id = p.user_id
      where p.item_id = ? order by p.user_id = ? desc, p.added_at, p.user_id`, lineId, line.userId);
  if (!joinableLine(app, line) || !members.length) throw new HttpError(400, "这不是共同的线。请选择团队空间里已有跟进人的顶层工作线。");
  const viewer = access.preset === "owner" ? null : viewerOf(app, viewerId, access);
  if (viewer && !seesLine(viewer, line, true)) throw new HttpError(404, "工作线不存在");

  const zone = app.config.timezone;
  const { year, month, day, weekday } = zonedParts(now, zone);
  const monday = new Date(Date.UTC(year, month - 1, day - (weekday + 6) % 7)).toISOString().slice(0, 10);
  const weekStart = zoneMidnight(monday, zone).getTime();
  const soon = now + 3 * DAY;
  const person = (userId: string, name: string) => ({
    userId, name: nameForOthers(app, userId, name), open: 0, stalled: 0, waiting: 0, dueSoon: 0, closedThisWeek: 0,
  });
  const people = new Map(members.map(p => [p.user_id, person(p.user_id, p.name)]));

  const rows = overviewRows(app, lineId);
  const visible = new Set([lineId]);
  const open: (Item & { lastProgressAt: string })[] = [];
  for (const row of new Map(rows.map(r => [r.id, r])).values()) {
    if (row.id === lineId) continue;
    const item = toItem(row);
    if (!itemAccess(app, viewerId, item, "read", access) || !visible.has(row.parent_id!) ||
        (spaces && !spaces.includes(item.spaceId)) || (viewer && !seesItem(viewer, item, true))) continue;
    visible.add(item.id);
    if (!people.has(item.userId)) people.set(item.userId, person(item.userId, row.user_name));
    if (isClosed(item.status)) {
      const closed = item.closedAt && Date.parse(item.closedAt);
      if (closed && closed >= weekStart && closed <= now) people.get(item.userId)!.closedThisWeek++;
    } else open.push({ ...item, lastProgressAt: row.progress ?? item.updatedAt });
  }

  const names = new Map<string, string | null>();
  for (const { name, userId } of people.values()) names.set(name, names.has(name) ? null : userId);
  const waits = new Map<string, Wait>();
  const items: Detail[] = [];
  for (const { id, title, userId, kind, status, dueAt, waitingOn, lastProgressAt } of open) {
    const p = people.get(userId)!;
    const elapsed = now - Date.parse(lastProgressAt);
    const stalledDays = elapsed > stallDays * DAY ? Math.floor(elapsed / DAY) : 0;
    p.open++;
    if (stalledDays) p.stalled++;
    if (dueAt && Date.parse(dueAt) <= soon) p.dueSoon++;
    let blockedBy: string | null = null;
    if (waitingOn) {
      p.waiting++;
      blockedBy = waitingOn.startsWith("user:") ? people.get(waitingOn.slice(5))?.userId ?? null : names.get(waitingOn) ?? null;
      if (blockedBy) {
        const key = JSON.stringify([userId, blockedBy]);
        if (!waits.has(key)) waits.set(key, { from: userId, to: blockedBy, itemIds: [] });
        waits.get(key)!.itemIds.push(id);
      }
    }
    items.push({ id, title, ownerId: userId, kind, status, dueAt, waitingOn, lastProgressAt, stalledDays, blockedBy });
  }
  const due = (i: Detail) => i.dueAt ? Date.parse(i.dueAt) : Infinity;
  items.sort((a, b) => Number(due(b) < now) - Number(due(a) < now) || b.stalledDays - a.stalledDays ||
    Number(due(b) <= soon) - Number(due(a) <= soon) || due(a) - due(b));
  return {
    line: { id: line.id, title: line.title, ownerId: line.userId, spaceId: line.spaceId },
    people: [...people.values()], items: items.slice(0, LIMIT), more: items.length > LIMIT,
    waits: [...waits.values()], noChat: withoutChat(app, line, open, rows), generatedAt: new Date(now).toISOString(),
  };
}
