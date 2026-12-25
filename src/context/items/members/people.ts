import { seqFilter, seqMap } from "../../../core/seq.ts";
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

const toPerson = async (app: App, r: Row, lineOwner: string): Promise<LinePerson> => ({
  userId: r.user_id, name: await nameForOthers(app, r.user_id), role: r.role, focus: parseFocus(json(r.focus, EMPTY)), addedBy: r.added_by, addedAt: r.added_at,
  muted: !!r.muted, part: r.part, partAt: r.part_at, owner: r.user_id === lineOwner, steward: !!r.steward,
});

/** Not a personal space (nor a worktree of a repository): where a line may be shared. */
export async function isSharedSpace(app: App, spaceId: string) {
  const s = await findSpace(app, spaceId);
  return !!s && s.kind !== "personal" && s.kind !== "worktree";
}
/** A line others may follow: top-level, a work line, in a shared space. */
export const joinableLine = async (app: App, item: Pick<Item, "parentId" | "kind" | "spaceId">) => !item.parentId && item.kind === "line" && await isSharedSpace(app, item.spaceId);
export const hasPeople = async (app: App, id: string) => !!await one(app.db, "select 1 from item_people where item_id = ? limit 1", id);
/** The shared line with this id (someone is on it), or null. */
export async function sharedLine(app: App, id: string): Promise<Item | null> {
  const item = await findItem(app, id);
  return item && await joinableLine(app, item) && await hasPeople(app, id) ? item : null;
}
export const isShared = async (app: App, item: Pick<Item, "id" | "parentId" | "kind" | "spaceId">) => await joinableLine(app, item) && await hasPeople(app, item.id);

/** 只有明确关掉的线才跳过总设置。 */
export async function lineAskOn(app: App, lineId: string) {
  return !await one(app.db, "select 1 from kv where key = ?", `line_ask:${lineId}`);
}
/** The top of an item's tree when it is a shared line (the item itself when it is one), or null. */
export async function sharedRootOf(app: App, id: string): Promise<Item | null> {
  let cur = id;
  for (let i = 0; i < 10; i++) {
    const p = (await one<{ parent_id: string | null }>(app.db, "select parent_id from items where id = ?", cur))?.parent_id;
    if (!p || p === id) break;
    cur = p;
  }
  return sharedLine(app, cur);
}

/** Whether this person may be on the line: someone who uses omem (the owner always) with 看工作线 in its space. */
export async function mayFollow(app: App, userId: string, line: Pick<Item, "spaceId">) {
  if (userId !== OWNER) {
    const u = await findUser(app, userId);
    if (!u || u.kind !== "person" || u.status !== "active" || u.disabledAt) return false;
  }
  return can(app, userId, "work.view", line.spaceId);
}

export async function linePeople(app: App, lineId: string): Promise<LinePerson[]> {
  const owner = (await one<{ u: string }>(app.db, "select coalesce(user_id,'owner') u from items where id = ?", lineId))?.u ?? OWNER;
  return seqMap(await all<Row>(app.db, "select * from item_people where item_id = ? order by user_id = ? desc, added_at, user_id", lineId, owner), (r) => toPerson(app, r, owner));
}
export async function personOn(app: App, lineId: string, userId: string): Promise<LinePerson | null> {
  const r = await one<Row>(app.db, "select * from item_people where item_id = ? and user_id = ?", lineId, userId);
  if (!r) return null;
  return toPerson(app, r, (await one<{ u: string }>(app.db, "select coalesce(user_id,'owner') u from items where id = ?", lineId))?.u ?? OWNER);
}
/** The open shared lines this person is on (as 主人 or follower), newest first. */
export async function followedLines(app: App, userId: string, limit = 100): Promise<string[]> {
  return (await all<{ id: string }>(app.db, `select i.id from item_people p join items i on i.id = p.item_id
    where p.user_id = ? and i.parent_id is null and i.status not in ('done','cancelled','expired','candidate') order by i.updated_at desc limit ?`, userId, limit)).map((r) => r.id);
}

/** Who decides for the line: its 主人, or its 代理负责人. For an item that is no line of several people, only its person. */
export const leadsLine = async (app: App, item: Pick<Item, "id" | "userId">, actor: string) => actor === item.userId ||
  !!await one(app.db, "select 1 from item_people where item_id = ? and user_id = ? and steward = 1", item.id, actor);
// The same, as a list: who a decision about the line goes to (kernel/identity/decisions.ts).
extend("lines", "lineLeaders", async (app, lineId) => (await linePeople(app, lineId)).filter(p => p.owner || p.steward).map(p => p.userId));
/** Who may add people to the line and change theirs: whoever leads it and the owner. */
export const managesLine = async (app: App, line: Pick<Item, "id" | "userId">, actor: string) => actor === OWNER || await leadsLine(app, line, actor);

async function joinable(app: App, lineId: string) {
  const line = await findItem(app, lineId);
  if (!line) throw new HttpError(404, "工作线不存在");
  if (!await joinableLine(app, line)) throw new HttpError(400, "只有共享空间里的顶层工作线能加跟进人：个人空间的线只给自己看");
  if (isClosed(line.status)) throw new HttpError(409, `「${line.title}」已经结束`);
  return line;
}
async function upsertRow(app: App, lineId: string, userId: string, input: { role?: string; focus?: Focus }, by: string) {
  const at = now();
  await run(app.db, `insert into item_people(item_id,user_id,role,focus,added_by,added_at,muted,updated_at) values(?,?,?,?,?,?,0,?)
    on conflict(item_id,user_id) do update set role = coalesce(?, role), focus = coalesce(?, focus), updated_at = excluded.updated_at`,
    lineId, userId, input.role ?? "", JSON.stringify(input.focus ?? EMPTY), by, at, at, input.role ?? null, input.focus ? JSON.stringify(input.focus) : null);
}

/**
 * Put someone on the line (or change their role and focus when they are on it). The first one on a line
 * makes it shared: its 主人 is put on it too. Checks only who may be on it, not who asks (the callers do).
 */
export async function addPerson(app: App, lineId: string, userId: string, input: { role?: string; focus?: unknown }, by: string): Promise<LinePerson> {
  const line = await joinable(app, lineId);
  if (!await mayFollow(app, userId, line)) throw new HttpError(403, `${await nameForOthers(app, userId)}在「${(await findSpace(app, line.spaceId))?.name ?? line.spaceId}」里没有“看工作线”，不能加到这条线上`);
  const before = await personOn(app, lineId, userId);
  if (!await hasPeople(app, lineId)) {
    if (userId !== line.userId) await upsertRow(app, lineId, line.userId, {}, by);
    // Its people hear of the changes from now on, not of what came before (items/shared-lines.ts tellLineChanges).
    await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do nothing", `line_people_told:${lineId}`, new Date(Date.now() - 1).toISOString());
  }
  const role = input.role === undefined ? undefined : truncate(input.role.trim(), 40);
  await upsertRow(app, lineId, userId, { role, focus: input.focus === undefined ? undefined : parseFocus(input.focus) }, by);
  if (!before) await addItemEvent(app, lineId, "note", `${await nameForOthers(app, userId)}跟进这条线${role ? `（${role}）` : ""}`, by === OWNER || by === line.userId || by === userId ? "user" : "agent");
  await app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return (await personOn(app, lineId, userId))!;
}

/** Change someone's role, focus or whether they hear of the line's changes. */
export async function updatePerson(app: App, lineId: string, userId: string, patch: { role?: string; focus?: unknown; muted?: boolean }) {
  const line = await joinable(app, lineId);
  if (!await personOn(app, lineId, userId)) throw new HttpError(404, `${await nameForOthers(app, userId)}不在这条线上`);
  await run(app.db, "update item_people set role = coalesce(?, role), focus = coalesce(?, focus), muted = coalesce(?, muted), updated_at = ? where item_id = ? and user_id = ?",
    patch.role === undefined ? null : truncate(patch.role.trim(), 40), patch.focus === undefined ? null : JSON.stringify(parseFocus(patch.focus)),
    patch.muted === undefined ? null : patch.muted ? 1 : 0, now(), lineId, userId);
  await app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return (await personOn(app, lineId, userId))!;
}

/**
 * Make someone on the line its 代理负责人, or take that back. One per line: a new one takes the place of the last.
 * The callers check who asks.
 */
export async function setSteward(app: App, lineId: string, userId: string, on: boolean, by: string) {
  const line = await joinable(app, lineId);
  const p = await personOn(app, lineId, userId);
  if (!p) throw new HttpError(404, `${await nameForOthers(app, userId)}不在这条线上`);
  if (p.steward === on) return p;
  if (on && p.owner) throw new HttpError(400, "主人自己不用当代理负责人");
  if (on && !await mayFollow(app, userId, line)) throw new HttpError(403, `${p.name}在这个空间里没有“看工作线”，不能当代理负责人`);
  await run(app.db, "update item_people set steward = case when user_id = ? then ? else 0 end, updated_at = ? where item_id = ? and (user_id = ? or steward = 1)", userId, on ? 1 : 0, now(), lineId, userId);
  await addItemEvent(app, lineId, "note", on ? `${p.name}成了这条线的代理负责人` : `${p.name}不再是这条线的代理负责人`, "user");
  await audit(app, by, "line.steward", lineId, { user: userId, on });
  await app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return (await personOn(app, lineId, userId))!;
}

/** Take someone off the line (they leave, or its 主人 or the owner takes them off). The 主人 stays: hand it over first. */
export async function removePerson(app: App, lineId: string, userId: string, by: string) {
  const line = await findItem(app, lineId);
  if (!line) throw new HttpError(404, "工作线不存在");
  if (userId === line.userId) throw new HttpError(409, "主人不能退出自己的线：先由本人把主人换成别人");
  if (!(await run(app.db, "delete from item_people where item_id = ? and user_id = ?", lineId, userId)).changes) return false;
  await addItemEvent(app, lineId, "note", by === userId ? `${await nameForOthers(app, userId)}不再跟进这条线` : `${await nameForOthers(app, userId)}从这条线上移走了`, by === "join" || by === "agent" ? "agent" : "user");
  await app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return true;
}

/** The look's word on what is someone's (`part`): kept only when it says something new. True when it changed. */
export async function setPart(app: App, lineId: string, userId: string, text: string, runId: string | null) {
  const t = text.trim();
  if (!t) return false;
  return (await run(app.db, "update item_people set part = ?, part_at = ?, part_run = ?, updated_at = ? where item_id = ? and user_id = ? and coalesce(part, '') <> ?",
    t, now(), runId, now(), lineId, userId, t)).changes > 0;
}

/** The focus the look proposes for someone who set none (their own or the 主人's choice is never overwritten). */
export async function proposeFocus(app: App, lineId: string, userId: string, focus: unknown) {
  const p = await personOn(app, lineId, userId);
  if (!p || focusSet(p.focus)) return false;
  const f = parseFocus(focus);
  if (!focusSet(f)) return false;
  await run(app.db, "update item_people set focus = ?, updated_at = ? where item_id = ? and user_id = ?", JSON.stringify(f), now(), lineId, userId);
  return true;
}

/**
 * The line goes to someone else on it (or who may be): they become its 主人, its 关注 and its look run as them
 * from now on (items/member-routine.ts: on their account sources). Their items stay theirs. The owner does it on
 * the page; `why`: the host did, since the 主人 is gone (line-handover.ts).
 */
export async function setLineOwner(app: App, lineId: string, userId: string, why?: string) {
  const line = await joinable(app, lineId);
  if (line.userId === userId) return line;
  if (!await mayFollow(app, userId, line)) throw new HttpError(403, `${await nameForOthers(app, userId)}在这个空间里没有“看工作线”，不能当这条线的主人`);
  const before = line.userId;
  await upsertRow(app, lineId, before, {}, OWNER);
  await upsertRow(app, lineId, userId, {}, OWNER);
  await run(app.db, "update item_people set steward = 0 where item_id = ? and user_id = ?", lineId, userId);
  await run(app.db, "update items set user_id = ?, updated_at = ? where id = ?", userId, now(), lineId);
  await run(app.db, "update listen_contexts set user_id = ? where kind = 'item' and item_id = ?", userId, lineId);
  await addItemEvent(app, lineId, "note", why ?? `本人把这条线的主人从${await nameForOthers(app, before)}换成了${await nameForOthers(app, userId)}`, why ? "host" : "user");
  await app.emit({ type: "changed", entity: "item", id: lineId, spaceId: line.spaceId });
  return (await findItem(app, lineId))!;
}

/** Who may be put on the line now and is not on it yet (for the page's 加人); its 主人 is on it with the first one. */
export async function eligiblePeople(app: App, line: Pick<Item, "id" | "spaceId" | "userId">) {
  const on = new Set([line.userId, ...(await all<{ user_id: string }>(app.db, "select user_id from item_people where item_id = ?", line.id)).map((r) => r.user_id)]);
  return seqMap(await seqFilter(await listUsers(app), async (u) => !on.has(u.id) && await mayFollow(app, u.id, line)), async (u) => ({ id: u.id, name: await nameForOthers(app, u.id) }));
}
