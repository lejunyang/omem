import { seqFilter } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { HttpError, now } from "../../core/util.ts";
import { privateFilter } from "../../kernel/identity/visibility/private.ts";
import { mayFollow, sharedLine } from "./members/people.ts";
import { addItemEvent, getItem, isClosed } from "./store.ts";

/**
 * Items hang under one another (docs/v2/status.md “工作线”): requirements, defects and reviews under a work line
 * (kind `line`), a defect under the requirement it belongs to. Three levels at most, one person's own
 * items (a shared line, items/people.ts, takes anyone's who may be on it), the parent in a space its person may read. What a line shows (its timeline, its 关注's groups,
 * its state) is the line together with everything under it.
 */
export const MAX_DEPTH = 3;

export const parentOf = async (app: App, id: string) => (await one<{ parent_id: string | null }>(app.db, "select parent_id from items where id = ?", id))?.parent_id ?? null;

/** The items above, nearest first (never more than the depth limit, whatever the data says). */
export async function ancestorIds(app: App, id: string): Promise<string[]> {
  const out: string[] = [];
  let cur = await parentOf(app, id);
  while (cur && !out.includes(cur) && cur !== id && out.length < 10) {
    out.push(cur);
    cur = await parentOf(app, cur);
  }
  return out;
}

/** The top-level item a work item belongs to (itself when it hangs under nothing). */
export const rootOf = async (app: App, id: string) => (await ancestorIds(app, id)).at(-1) ?? id;

export const childIds = async (app: App, id: string) => (await all<{ id: string }>(app.db, "select id from items where parent_id = ? order by created_at, id", id)).map((r) => r.id);

/** Everything under an item, level by level (not the item itself); given to `viewer` ("" for whoever reads it), without what is kept 仅私下 from them (visibility/private.ts). */
export async function descendantIds(app: App, id: string, spaces?: string[], viewer?: string): Promise<string[]> {
  const out: string[] = [];
  let level = [id];
  const own = viewer !== undefined ? await privateFilter(app, viewer, "items") : { sql: "1=1", params: [] };
  for (let depth = 0; depth < MAX_DEPTH + 2 && level.length; depth++) {
    const next = (await all<{ id: string }>(app.db, `select id from items where parent_id in (${level.map(() => "?").join(",")}) ${spaces ? "and space_id in (select value from json_each(?))" : ""} and ${own.sql} order by created_at, id`, ...level, ...(spaces ? [JSON.stringify(spaces)] : []), ...own.params)).map((r) => r.id).filter((x) => x !== id && !out.includes(x));
    out.push(...next);
    level = next;
  }
  return out;
}

/** Levels from the item down to its deepest descendant (1 for an item with nothing under it). */
async function height(app: App, id: string): Promise<number> {
  let h = 1, level = [id];
  const seen = new Set(level);
  while (h <= MAX_DEPTH + 1) {
    const next = (await all<{ id: string }>(app.db, `select id from items where parent_id in (${level.map(() => "?").join(",")})`, ...level)).map((r) => r.id).filter((x) => !seen.has(x));
    if (!next.length) break;
    for (const x of next) seen.add(x);
    level = next;
    h++;
  }
  return h;
}

export const hasOpenChildren = async (app: App, id: string) => await openUnder(app, id) > 0;

/** How many items under one are still open (candidates do not count). */
export async function openUnder(app: App, id: string) {
  return (await seqFilter(await descendantIds(app, id), async (c) => {
    const s = (await one<{ status: string }>(app.db, "select status from items where id = ?", c))?.status;
    return !!s && !isClosed(s) && s !== "candidate";
  })).length;
}

/**
 * A top-level item the work page shows as a line (items/lifecycle.ts owns its end, not expiry): kind
 * `line`, something hung under it, a flow (running or run), a phase of its own, or an active 关注.
 */
export async function lineLike(app: App, item: { id: string; kind: string; parentId: string | null; phase?: string | null }) {
  if (item.parentId) return false;
  if (item.kind === "line" || item.phase) return true;
  return !!await one(app.db, `select 1 where exists(select 1 from items where parent_id = ? and status != 'candidate')
      or exists(select 1 from item_flows where item_id = ?)
      or exists(select 1 from listen_contexts where kind = 'item' and item_id = ? and status = 'active')`, item.id, item.id, item.id);
}

/**
 * Whether `id` may hang under `parent`: same person, a parent its person may read, no cycle, three
 * levels at most counting what already hangs under the item. Throws why not.
 */
export async function checkParent(app: App, id: string, parent: string) {
  const item = await getItem(app, id);
  if (parent === id) throw new HttpError(400, "事项不能挂在自己下面");
  const p = await getItem(app, parent);
  // A shared line (items/people.ts) takes the items of anyone who may be on it, right under it; they stay theirs.
  if (p.userId !== item.userId && !(await sharedLine(app, p.id) && await mayFollow(app, item.userId, p))) throw new HttpError(403, "只能挂到同一个人的事项下面（共同的线除外）");
  const allowed = await accessibleSpaces(app, item.userId);
  if (allowed && !allowed.includes(p.spaceId)) throw new HttpError(403, `不能访问空间 ${p.spaceId}`);
  const above = await ancestorIds(app, parent);
  if (above.includes(id) || (await descendantIds(app, id)).includes(parent)) throw new HttpError(400, "不能挂到它自己下面的事项上（会成环）");
  const h = await height(app, id);
  if (above.length + 1 + h > MAX_DEPTH) throw new HttpError(400, `最多三层：「${p.title}」上面已有 ${above.length} 层，这件事下面还有 ${h - 1} 层`);
  return p;
}

/** Write the parent and say so on the timelines of the item, its new parent and its old one. Checks first; no 关注 work (items/parent.ts). */
export async function writeParent(app: App, id: string, parent: string | null, actor: "agent" | "user" = "user", runId?: string) {
  const item = await getItem(app, id);
  const before = item.parentId;
  if ((parent ?? null) === before) return { item, before, changed: false };
  if (parent) await checkParent(app, id, parent);
  await run(app.db, "update items set parent_id = ?, updated_at = ? where id = ?", parent, now(), id);
  const title = async (x: string | null) => (x ? (await one<{ title: string }>(app.db, "select title from items where id = ?", x))?.title ?? x : "");
  await addItemEvent(app, id, "updated", parent ? `归到「${await title(parent)}」下面${before ? `（原来在「${await title(before)}」下面）` : ""}` : `从「${await title(before)}」下面移出`, actor, [], runId);
  if (parent) await addItemEvent(app, parent, "updated", `「${item.title}」归到这里`, actor, [], runId);
  if (before) await addItemEvent(app, before, "updated", `「${item.title}」移走了`, actor, [], runId);
  await app.emit({ type: "changed", entity: "item", id, spaceId: item.spaceId });
  return { item: await getItem(app, id), before, changed: true };
}
