import { audit, can } from "../../../kernel/identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { findUser, listUsers, nameForOthers, OWNER } from "../../../core/users.ts";
import { HttpError, json, now, truncate } from "../../../core/util.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { CHANGE_TYPES } from "../changes/change-step-store.ts";
import { addItemEvent, findItem, isClosed, type Item } from "../store.ts";

/**
 * The people on a line several of them follow (docs/v2/context/team-work.md 第 5 节, `item_people`): one row per
 * person on a top-level item, with their role in a sentence (产品 / 研发 / 测试, free words) and the changes
 * they care about (`focus`). A line in a shared space with anyone on it is a shared line (共同的线): its
 * person (`items.user_id`) is its 主人, the one who made it — the owner may hand it to someone else; the
 * others follow it. Their own items hang under it and stay theirs (items/shared-lines.ts).
 *
 * Only someone with 看工作线 in the line's space may be on it. The line's 主人 and the owner add and change
 * people; each person changes their own role and focus, mutes it or leaves.
 *
 * One of them may be its 代理负责人 (`steward`, docs/v2/loops/team-tracking.md 4.4): they do what the 主人 may
 * (`leadsLine`, the one place that says so), and take the line over when the 主人 is gone (line-handover.ts).
 *
 * `part` is the line's word on what is theirs (“和你有关的”), written by the look at the line
 * (channels/listen-assist.ts) only when it changed, from what they may see.
 */

/** What a person cares about on a line: change types (items/changes.ts), words a change must mention, a sentence. Nothing set: every change. */
export type Focus = { types: string[]; words: string[]; note: string };
export type LinePerson = {
  userId: string; name: string; role: string; focus: Focus; addedBy: string; addedAt: string; muted: boolean;
  part: string | null; partAt: string | null;
  /** The line's 主人. */
  owner: boolean;
  /** 代理负责人：能做主人能做的事。 */
  steward: boolean;
};
type Row = { item_id: string; user_id: string; role: string; focus: string; added_by: string; added_at: string; muted: number; part: string | null; part_at: string | null; part_run: string | null; steward: number; updated_at: string };

export const FOCUS_TYPE_LABEL: Record<string, string> = {
  scope: "范围", decision: "决定", deadline: "时间", blocker: "阻塞", info: "其他信息", stage: "阶段", result: "结果", owner: "负责人", resolved: "风险解除", todo: "待办", question: "问题",
};
const EMPTY: Focus = { types: [], words: [], note: "" };

/** A focus as given (the web, a tool, a stored row), kept to what it may hold. */
export function parseFocus(raw: unknown): Focus {
  const f = (raw && typeof raw === "object" ? raw : {}) as { types?: unknown; words?: unknown; note?: unknown };
  const list = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
  return {
    types: [...new Set(list(f.types).filter((t) => (CHANGE_TYPES as readonly string[]).includes(t)))],
    words: [...new Set(list(f.words).map((w) => truncate(w, 12)))].slice(0, 12),
    note: typeof f.note === "string" ? truncate(f.note.trim(), 120) : "",
  };
}
export const focusSet = (f: Focus) => f.types.length > 0 || f.words.length > 0;
/** Whether a change is one this person cares about: every change when they set nothing; else its type, or a word they named in it. */
export function focusMatches(f: Focus, c: { type: string; summary: string; detail?: string | null }) {
  if (!focusSet(f)) return true;
  if (f.types.includes(c.type)) return true;
  const text = `${c.summary}\n${c.detail ?? ""}`;
  return f.words.some((w) => text.includes(w));
}
/** “提测、缺陷、发布；阶段、结果（只管测试的进度）”, or “全部变化”. */
export function focusText(f: Focus) {
  const parts = [f.words.join("、"), f.types.map((t) => FOCUS_TYPE_LABEL[t] ?? t).join("、")].filter(Boolean);
  return `${parts.length ? parts.join("；") : "全部变化"}${f.note ? `（${f.note}）` : ""}`;
}

const toPerson = (app: App, r: Row, lineOwner: string): LinePerson => ({
  userId: r.user_id, name: nameForOthers(app, r.user_id), role: r.role, focus: parseFocus(json(r.focus, EMPTY)), addedBy: r.added_by, addedAt: r.added_at,
  muted: !!r.muted, part: r.part, partAt: r.part_at, owner: r.user_id === lineOwner, steward: !!r.steward,
});

/** Not a personal space (nor a worktree of a repository): where a line may be shared. */
export function isSharedSpace(app: App, spaceId: string) {
  const s = findSpace(app, spaceId);
  return !!s && s.kind !== "personal" && s.kind !== "worktree";
}
/** A line others may follow: top-level, a work line, in a shared space. */
export const joinableLine = (app: App, item: Pick<Item, "parentId" | "kind" | "spaceId">) => !item.parentId && item.kind === "line" && isSharedSpace(app, item.spaceId);
export const hasPeople = (app: App, id: string) => !!one(app.db, "select 1 from item_people where item_id = ? limit 1", id);
/** The shared line with this id (someone is on it), or null. */
export function sharedLine(app: App, id: string): Item | null {
  const item = findItem(app, id);
  return item && joinableLine(app, item) && hasPeople(app, id) ? item : null;
}
export const isShared = (app: App, item: Pick<Item, "id" | "parentId" | "kind" | "spaceId">) => joinableLine(app, item) && hasPeople(app, item.id);

/** 只有明确关掉的线才跳过总设置。 */
export function lineAskOn(app: App, lineId: string) {
  return !one(app.db, "select 1 from kv where key = ?", `line_ask:${lineId}`);
}
/** The top of an item's tree when it is a shared line (the item itself when it is one), or null. */
export function sharedRootOf(app: App, id: string): Item | null {
  let cur = id;
  for (let i = 0; i < 10; i++) {
    const p = one<{ parent_id: string | null }>(app.db, "select parent_id from items where id = ?", cur)?.parent_id;
    if (!p || p === id) break;
    cur = p;
  }
  return sharedLine(app, cur);
}

/** Whether this person may be on the line: someone who uses omem (the owner always) with 看工作线 in its space. */
export function mayFollow(app: App, userId: string, line: Pick<Item, "spaceId">) {
  if (userId !== OWNER) {
    const u = findUser(app, userId);
    if (!u || u.kind !== "person" || u.status !== "active" || u.disabledAt) return false;
  }
  return can(app, userId, "work.view", line.spaceId);
}

export function linePeople(app: App, lineId: string): LinePerson[] {
  const owner = one<{ u: string }>(app.db, "select coalesce(user_id,'owner') u from items where id = ?", lineId)?.u ?? OWNER;
  return all<Row>(app.db, "select * from item_people where item_id = ? order by user_id = ? desc, added_at, user_id", lineId, owner).map((r) => toPerson(app, r, owner));
}
export function personOn(app: App, lineId: string, userId: string): LinePerson | null {
  const r = one<Row>(app.db, "select * from item_people where item_id = ? and user_id = ?", lineId, userId);
  if (!r) return null;
  return toPerson(app, r, one<{ u: string }>(app.db, "select coalesce(user_id,'owner') u from items where id = ?", lineId)?.u ?? OWNER);
}
/** The open shared lines this person is on (as 主人 or follower), newest first. */
export function followedLines(app: App, userId: string, limit = 100): string[] {
  return all<{ id: string }>(app.db, `select i.id from item_people p join items i on i.id = p.item_id
    where p.user_id = ? and i.parent_id is null and i.status not in ('done','cancelled','expired','candidate') order by i.updated_at desc limit ?`, userId, limit).map((r) => r.id);
}

/** Who decides for the line: its 主人, or its 代理负责人. For an item that is no line of several people, only its person. */
export const leadsLine = (app: App, item: Pick<Item, "id" | "userId">, actor: string) => actor === item.userId ||
  !!one(app.db, "select 1 from item_people where item_id = ? and user_id = ? and steward = 1", item.id, actor);
// The same, as a list: who a decision about the line goes to (kernel/identity/decisions.ts).
extend("lines", "lineLeaders", (app, lineId) => linePeople(app, lineId).filter(p => p.owner || p.steward).map(p => p.userId));
/** Who may add people to the line and change theirs: whoever leads it and the owner. */
export const managesLine = (app: App, line: Pick<Item, "id" | "userId">, actor: string) => actor === OWNER || leadsLine(app, line, actor);

function joinable(app: App, lineId: string) {
  const line = findItem(app, lineId);
  if (!line) throw new HttpError(404, "工作线不存在");
  if (!joinableLine(app, line)) throw new HttpError(400, "只有共享空间里的顶层工作线能加跟进人：个人空间的线只给自己看");
  if (isClosed(line.status)) throw new HttpError(409, `「${line.title}」已经结束`);
  return line;
}
function upsertRow(app: App, lineId: string, userId: string, input: { role?: string; focus?: Focus }, by: string) {
  const at = now();
  run(app.db, `insert into item_people(item_id,user_id,role,focus,added_by,added_at,muted,updated_at) values(?,?,?,?,?,?,0,?)
    on conflict(item_id,user_id) do update set role = coalesce(?, role), focus = coalesce(?, focus), updated_at = excluded.updated_at`,
    lineId, userId, input.role ?? "", JSON.stringify(input.focus ?? EMPTY), by, at, at, input.role ?? null, input.focus ? JSON.stringify(input.focus) : null);
}

/**
 * Put someone on the line (or change their role and focus when they are on it). The first one on a line
 * makes it shared: its 主人 is put on it too. Checks only who may be on it, not who asks (the callers do).
 */
export function addPerson(app: App, lineId: string, userId: string, input: { role?: string; focus?: unknown }, by: string): LinePerson {
  const line = joinable(app, lineId);
  if (!mayFollow(app, userId, line)) throw new HttpError(403, `${nameForOthers(app, userId)}在「${findSpace(app, line.spaceId)?.name ?? line.spaceId}」里没有“看工作线”，不能加到这条线上`);
  const before = personOn(app, lineId, userId);
  if (!hasPeople(app, lineId)) {
    if (userId !== line.userId) upsertRow(app, lineId, line.userId, {}, by);
    // Its people hear of the changes from now on, not of what came before (items/shared-lines.ts tellLineChanges).
    run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do nothing", `line_people_told:${lineId}`, new Date(Date.now() - 1).toISOString());
  }
  const role = input.role === undefined ? undefined : truncate(input.role.trim(), 40);
  upsertRow(app, lineId, userId, { role, focus: input.focus === undefined ? undefined : parseFocus(input.focus) }, by);
  if (!before) addItemEvent(app, lineId, "note", `${nameForOthers(app, userId)}跟进这条线${role ? `（${role}）` : ""}`, by === OWNER || by === line.userId || by === userId ? "user" : "agent");
  app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return personOn(app, lineId, userId)!;
}

/** Change someone's role, focus or whether they hear of the line's changes. */
export function updatePerson(app: App, lineId: string, userId: string, patch: { role?: string; focus?: unknown; muted?: boolean }) {
  const line = joinable(app, lineId);
  if (!personOn(app, lineId, userId)) throw new HttpError(404, `${nameForOthers(app, userId)}不在这条线上`);
  run(app.db, "update item_people set role = coalesce(?, role), focus = coalesce(?, focus), muted = coalesce(?, muted), updated_at = ? where item_id = ? and user_id = ?",
    patch.role === undefined ? null : truncate(patch.role.trim(), 40), patch.focus === undefined ? null : JSON.stringify(parseFocus(patch.focus)),
    patch.muted === undefined ? null : patch.muted ? 1 : 0, now(), lineId, userId);
  app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return personOn(app, lineId, userId)!;
}

/**
 * Make someone on the line its 代理负责人, or take that back. One per line: a new one takes the place of the last.
 * The callers check who asks.
 */
export function setSteward(app: App, lineId: string, userId: string, on: boolean, by: string) {
  const line = joinable(app, lineId);
  const p = personOn(app, lineId, userId);
  if (!p) throw new HttpError(404, `${nameForOthers(app, userId)}不在这条线上`);
  if (p.steward === on) return p;
  if (on && p.owner) throw new HttpError(400, "主人自己不用当代理负责人");
  if (on && !mayFollow(app, userId, line)) throw new HttpError(403, `${p.name}在这个空间里没有“看工作线”，不能当代理负责人`);
  run(app.db, "update item_people set steward = case when user_id = ? then ? else 0 end, updated_at = ? where item_id = ? and (user_id = ? or steward = 1)", userId, on ? 1 : 0, now(), lineId, userId);
  addItemEvent(app, lineId, "note", on ? `${p.name}成了这条线的代理负责人` : `${p.name}不再是这条线的代理负责人`, "user");
  audit(app, by, "line.steward", lineId, { user: userId, on });
  app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return personOn(app, lineId, userId)!;
}

/** Take someone off the line (they leave, or its 主人 or the owner takes them off). The 主人 stays: hand it over first. */
export function removePerson(app: App, lineId: string, userId: string, by: string) {
  const line = findItem(app, lineId);
  if (!line) throw new HttpError(404, "工作线不存在");
  if (userId === line.userId) throw new HttpError(409, "主人不能退出自己的线：先由本人把主人换成别人");
  if (!run(app.db, "delete from item_people where item_id = ? and user_id = ?", lineId, userId).changes) return false;
  addItemEvent(app, lineId, "note", by === userId ? `${nameForOthers(app, userId)}不再跟进这条线` : `${nameForOthers(app, userId)}从这条线上移走了`, by === "join" || by === "agent" ? "agent" : "user");
  app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return true;
}

/** The look's word on what is someone's (`part`): kept only when it says something new. True when it changed. */
export function setPart(app: App, lineId: string, userId: string, text: string, runId: string | null) {
  const t = text.trim();
  if (!t) return false;
  return run(app.db, "update item_people set part = ?, part_at = ?, part_run = ?, updated_at = ? where item_id = ? and user_id = ? and coalesce(part, '') <> ?",
    t, now(), runId, now(), lineId, userId, t).changes > 0;
}

/** The focus the look proposes for someone who set none (their own or the 主人's choice is never overwritten). */
export function proposeFocus(app: App, lineId: string, userId: string, focus: unknown) {
  const p = personOn(app, lineId, userId);
  if (!p || focusSet(p.focus)) return false;
  const f = parseFocus(focus);
  if (!focusSet(f)) return false;
  run(app.db, "update item_people set focus = ?, updated_at = ? where item_id = ? and user_id = ?", JSON.stringify(f), now(), lineId, userId);
  return true;
}

/**
 * The line goes to someone else on it (or who may be): they become its 主人, its 关注 and its look run as them
 * from now on (items/member-routine.ts: on their account sources). Their items stay theirs. The owner does it on
 * the page; `why`: the host did, since the 主人 is gone (line-handover.ts).
 */
export function setLineOwner(app: App, lineId: string, userId: string, why?: string) {
  const line = joinable(app, lineId);
  if (line.userId === userId) return line;
  if (!mayFollow(app, userId, line)) throw new HttpError(403, `${nameForOthers(app, userId)}在这个空间里没有“看工作线”，不能当这条线的主人`);
  const before = line.userId;
  upsertRow(app, lineId, before, {}, OWNER);
  upsertRow(app, lineId, userId, {}, OWNER);
  run(app.db, "update item_people set steward = 0 where item_id = ? and user_id = ?", lineId, userId);
  run(app.db, "update items set user_id = ?, updated_at = ? where id = ?", userId, now(), lineId);
  run(app.db, "update listen_contexts set user_id = ? where kind = 'item' and item_id = ?", userId, lineId);
  addItemEvent(app, lineId, "note", why ?? `本人把这条线的主人从${nameForOthers(app, before)}换成了${nameForOthers(app, userId)}`, why ? "host" : "user");
  app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return findItem(app, lineId)!;
}

/** Who may be put on the line now and is not on it yet (for the page's 加人); its 主人 is on it with the first one. */
export function eligiblePeople(app: App, line: Pick<Item, "id" | "spaceId" | "userId">) {
  const on = new Set([line.userId, ...all<{ user_id: string }>(app.db, "select user_id from item_people where item_id = ?", line.id).map((r) => r.user_id)]);
  return listUsers(app).filter((u) => !on.has(u.id) && mayFollow(app, u.id, line)).map((u) => ({ id: u.id, name: nameForOthers(app, u.id) }));
}
