import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { findSpace } from "../../../core/spaces.ts";
import { nameForOthers, OWNER, personalSpaceId } from "../../../core/users.ts";
import { HttpError, json, newId, now, truncate } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { itemAccess } from "../access.ts";
import { choiceOn, recordChoice } from "../choices.ts";
import { hang } from "../parent.ts";
import { addPerson, focusMatches, focusText, isSharedSpace, linePeople, mayFollow, personOn, removePerson, sharedLine, sharedRootOf, type LinePerson } from "./people.ts";
import { addItemEvent, getItem, isClosed, type Item, reindexItems } from "../store.ts";
import { descendantIds } from "../tree.ts";
import { canonicalSourceId } from "../../sources/links/cite-anchors.ts";
import { entryCite, entryCiteClosed, entryCiteOpen, entryIn } from "../../sources/shared/cites.ts";
import { theirItems } from "./read-for.ts";

/**
 * Shared lines (共同的线, docs/v2/context/team-work.md 第 5 节): a line in a shared space that people follow
 * (items/people.ts). Each person's own items hang under it and stay theirs. This module puts items on one
 * and takes them off again, finds the items that are the same matter, and tells each person what they care
 * about.
 *
 * Putting an item on a shared line (`joinLine`; items/parent.ts routes every hang onto one through here):
 *
 * - in the line's space (or another shared space): hung under it (`hung`);
 * - in its person's own space, when everything it cites can be read in the line's space too (a copy of the
 *   same group or document is kept there, or the original is shared there through a share
 *   entry its readers read) and they may keep items there: moved into that space, its citations pointed at
 *   that space's copy or entry, and hung (`moved`);
 * - otherwise it stays where it is, and the line only notes that they follow it too, with a link only
 *   they can open (`linked`). It is no item of the line: nothing of it shows to the others, and it does not
 *   make the line `partial`.
 *
 * Its person is put on the line (as a follower). The host matching an item by itself (`sharedLinesDue`:
 * the same group, document, requirement point or flow object, and only one line it could be) and a 整理
 * putting someone's item on it are automatic: its person is told (by their 推到飞书), and on the work page
 * they can say 不是同一件事 (`undoJoin`): it goes back as it was, and that pair is not put together again.
 */

export type JoinMode = "hung" | "moved" | "linked";
export type LineJoin = { id: string; lineId: string; itemId: string; userId: string; mode: JoinMode; basis: string; actor: string; auto: boolean; at: string };
type JoinRow = { id: string; line_id: string; item_id: string; user_id: string; mode: JoinMode; from_space: string | null; from_parent: string | null; basis: string; actor: string; auto: number; run_id: string | null; at: string; undone_at: string | null };
const toJoin = (r: JoinRow): LineJoin => ({ id: r.id, lineId: r.line_id, itemId: r.item_id, userId: r.user_id, mode: r.mode, basis: r.basis, actor: r.actor, auto: !!r.auto, at: r.at });
const OPEN = ["open", "waiting", "snoozed"];
const pairKey = (lineId: string, itemId: string) => `${lineId}:${itemId}`;
const isPersonal = async (app: App, spaceId: string) => (await findSpace(app, spaceId))?.kind === "personal";

/** The joins still in force on a line (or of an item), oldest first. */
export async function joinsOf(app: App, opts: { lineId?: string; itemId?: string }): Promise<LineJoin[]> {
  const rows = opts.lineId
    ? await all<JoinRow>(app.db, "select * from line_joins where line_id = ? and undone_at is null order by at, id limit 200", opts.lineId)
    : await all<JoinRow>(app.db, "select * from line_joins where item_id = ? and undone_at is null order by at, id limit 200", opts.itemId ?? "");
  return rows.map(toJoin);
}
const activeJoin = (app: App, lineId: string, itemId: string) => one<JoinRow>(app.db, "select * from line_joins where line_id = ? and item_id = ? and undone_at is null order by at desc limit 1", lineId, itemId);

// ------------------------------------------------------------------ can the line's space read it

/** A copy of this material in the space (itself when it is kept there), or null. */
export async function copyIn(app: App, sourceId: string, spaceId: string): Promise<string | null> {
  const s = await one<{ space_id: string; origin_key: string | null }>(app.db, "select space_id, origin_key from sources where id = ? and deleted_at is null", sourceId);
  if (!s) return null;
  if (s.space_id === spaceId) return sourceId;
  if (!s.origin_key) return null;
  return (await one<{ id: string }>(app.db, "select id from sources where origin_key = ? and space_id = ? and deleted_at is null order by captured_at limit 1", s.origin_key, spaceId))?.id ?? null;
}
const srcIdOf = (ref: string) => /^src:([A-Za-z0-9_-]+)/.exec(ref)?.[1] ?? null;

/**
 * What a citation of `id` can point at in the space: a copy kept there (copyIn), else a share entry of the
 * same original standing there (sources/shared/cites.ts `entryIn`; the text stays the original's one row).
 * Citations and materials use the same rule.
 */
const citableIn = async (app: App, id: string, spaceId: string) => await copyIn(app, id, spaceId) ?? await entryIn(app, id, spaceId);

/** Why a cited share entry cannot be read in the space: revoked, its original deleted, kept to some readers, or shared elsewhere. */
async function entryWhy(app: App, userId: string, id: string, spaceId: string, label = "引用的材料"): Promise<string | null> {
  let e = await entryCite(app, id);
  if (!e) {
    const entry = await one<{ id: string }>(app.db, `select id from source_entries where source_id = ? and space_id = ?
      order by (revoked_at is null) desc, created_at desc, id desc limit 1`, await canonicalSourceId(app, id), spaceId);
    if (entry) e = await entryCite(app, entry.id);
  }
  if (!e) return null;
  if (!await can(app, userId, "sources.view", e.entry.spaceId)) return `${label} ${id} 他不能经分享条目读取`;
  const closed = entryCiteClosed(e);
  return closed ? `${label} ${id} 的${closed}` : e.entry.spaceId === spaceId ? `${label} ${id} 只对部分人开放` : `${label} ${id} 是分享到别的空间的条目`;
}

/** Citations and materials need both the space's readers and the item's person to read through the entry. */
async function sourceWhy(app: App, userId: string, ref: string, spaceId: string, label: string): Promise<string | null> {
  const target = await citableIn(app, ref, spaceId);
  if (!target) return await entryWhy(app, userId, ref, spaceId, label) ?? `${label} ${ref} 只在他自己的空间里`;
  const e = await entryCite(app, target);
  return e && await entryCiteOpen(app, userId, e) !== true ? `${label} ${ref} 他不能经分享条目读取` : null;
}

/** Whether everything these items cite and keep as materials can be read in the space; the first thing that cannot, as a reason. */
async function readableIn(app: App, ids: string[], spaceId: string): Promise<string | null> {
  for (const id of ids) {
    const it = (await one<{ source_refs: string; user_id: string }>(app.db, "select source_refs, user_id from items where id = ?", id))!;
    for (const ref of json<string[]>(it?.source_refs, [])) {
      const src = srcIdOf(ref);
      if (src) {
        const why = await sourceWhy(app, it.user_id, src, spaceId, "引用的材料");
        if (why) return why;
        continue;
      }
      if (ref.startsWith("mem:")) {
        const m = await one<{ space_id: string }>(app.db, "select space_id from memories where id = ?", ref.slice(4).split("#")[0]);
        if (m?.space_id !== spaceId) return "引用了他自己的记忆";
        continue;
      }
      if (ref.startsWith("msg:")) return "引用了他和助手的对话";
    }
    for (const m of await all<{ kind: string; ref: string }>(app.db, "select kind, ref from item_materials where item_id = ?", id)) {
      if (m.kind === "source") {
        const why = await sourceWhy(app, it.user_id, m.ref, spaceId, "材料");
        if (why) return why;
      }
      if (m.kind === "conversation") return "挂着他和助手的对话";
      if (m.kind === "run" && (await one<{ space_id: string | null }>(app.db, "select space_id from runs where id = ?", m.ref))?.space_id !== spaceId) return "挂着他自己的运行";
      if ((m.kind === "space" || m.kind === "repo") && await isPersonal(app, m.ref.split("#")[0])) return "挂着他的个人空间";
      if (m.kind === "req" && (await one<{ space_id: string }>(app.db, "select space_id from req_nodes where id = ?", m.ref))?.space_id !== spaceId) return "挂着别处的需求点";
    }
  }
  return null;
}

/** The line in another copy of the same group or document: a chat by its message, a document by its line number. */
async function lineIn(app: App, from: string, line: number, to: string): Promise<number | null> {
  const kind = (await one<{ kind: string }>(app.db, "select kind from sources where id = ?", from))?.kind;
  if (kind !== "chat") return line;
  const msg = await one<{ message_id: string }>(app.db, "select message_id from lark_message_lines where source_id = ? and line = ?", from, line)
    ?? await one<{ message_id: string }>(app.db, "select message_id from lark_messages where source_id = ? and line = ?", from, line);
  if (!msg) return null;
  return (await one<{ line: number }>(app.db, "select line from lark_message_lines where source_id = ? and message_id = ?", to, msg.message_id))?.line
    ?? (await one<{ line: number }>(app.db, "select line from lark_messages where source_id = ? and message_id = ?", to, msg.message_id))?.line ?? null;
}
/** A citation pointed at the space's copy where the lines can be found there, or its share entry (the original's own lines); as it was otherwise. */
async function refIn(app: App, ref: string, spaceId: string) {
  const m = /^src:([A-Za-z0-9_-]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(ref);
  if (!m) return ref;
  const copy = await citableIn(app, m[1], spaceId);
  if (!copy || copy === m[1]) return ref;
  if (!m[2]) return `src:${copy}`;
  if (await entryCite(app, copy)) return `src:${copy}${ref.slice(4 + m[1].length)}`;
  const a = await lineIn(app, m[1], Number(m[2]), copy), b = m[3] ? await lineIn(app, m[1], Number(m[3]), copy) : a;
  return a && b ? `src:${copy}#L${a}${b !== a ? `-L${b}` : ""}` : ref;
}

/** Items (one and those under it in the same space) into another space: their citations and materials go to its copies or entries. */
async function moveInto(app: App, ids: string[], spaceId: string, why: string) {
  const name = (await findSpace(app, spaceId))?.name ?? spaceId;
  for (const id of ids) {
    const it = await one<{ source_refs: string }>(app.db, "select source_refs from items where id = ?", id);
    const refs = await seqMap(json<string[]>(it?.source_refs, []), (r) => refIn(app, r, spaceId));
    await run(app.db, "update items set space_id = ?, source_refs = ?, updated_at = ? where id = ?", spaceId, JSON.stringify(refs), now(), id);
    await reindexItems(app, id);
    for (const m of await all<{ id: number; ref: string; meta: string }>(app.db, "select id, ref, meta from item_materials where item_id = ? and kind = 'source'", id)) {
      const copy = await citableIn(app, m.ref, spaceId);
      if (!copy || copy === m.ref) continue;
      if (await one(app.db, "select 1 from item_materials where item_id = ? and kind = 'source' and ref = ?", id, copy)) await run(app.db, "delete from item_materials where id = ?", m.id);
      else {
        const e = await entryCite(app, copy);
        const meta = json<Record<string, unknown>>(m.meta, {});
        if (e) meta.originalId = e.originalId;
        else delete meta.originalId;
        await run(app.db, "update item_materials set ref = ?, meta = ? where id = ?", copy, JSON.stringify(meta), m.id);
      }
    }
    await addItemEvent(app, id, "updated", `移进「${name}」：${why}`, "agent");
    await app.emit({ type: "changed", entity: "item", id, spaceId });
  }
}

/** The item and those under it kept in the same space (what goes with it when it moves). */
const withUnder = async (app: App, item: Item) => [item.id, ...await descendantIds(app, item.id, [item.spaceId])];

// ------------------------------------------------------------------ on and off a shared line

export type JoinOptions = { basis: string; actor: "host" | "agent" | "user"; auto?: boolean; runId?: string };

/**
 * Put an item on a shared line (see the top of this file for how). Throws when the line is not shared or
 * its person may not be on it. Returns how it went on; an item already on it is left as it is.
 */
export async function joinLine(app: App, lineId: string, itemId: string, o: JoinOptions): Promise<{ mode: JoinMode; join: LineJoin | null; item: Item }> {
  const line = await sharedLine(app, lineId);
  if (!line) throw new HttpError(409, "这不是共同的线：只有共享空间里有跟进人的线能挂别人的事项");
  if (isClosed(line.status)) throw new HttpError(409, `「${line.title}」已经结束，不再往上挂`);
  let item = await getItem(app, itemId);
  if (item.id === line.id) throw new HttpError(400, "线不能挂在自己下面");
  if (!await mayFollow(app, item.userId, line)) throw new HttpError(403, `${await nameForOthers(app, item.userId)}在「${(await findSpace(app, line.spaceId))?.name ?? line.spaceId}」里没有“看工作线”，他的事项不能挂到这条共同的线上`);
  const already = await activeJoin(app, line.id, item.id);
  if (item.parentId === line.id || already?.mode === "linked") return { mode: already?.mode ?? "hung", join: already ? toJoin(already) : null, item };
  const from = { space: item.spaceId, parent: item.parentId };
  const ids = await withUnder(app, item);
  let mode: JoinMode = "hung", why = "";
  if (item.spaceId !== line.spaceId && await isPersonal(app, item.spaceId)) {
    why = !await itemAccess(app, item.userId, { userId: item.userId, spaceId: line.spaceId }, "write") ? "他不能在线所在的空间里记事项" : await readableIn(app, ids, line.spaceId) ?? "";
    mode = why ? "linked" : "moved";
  }
  const verb = o.basis ? `（${o.basis}）` : "";
  if (mode === "moved") await moveInto(app, ids, line.spaceId, `挂到共同的线「${line.title}」${verb}`);
  if (mode !== "linked") {
    try { item = await hang(app, item.id, line.id, o.actor === "user" ? "user" : "agent", o.runId); }
    catch (e) { if (mode === "moved") await moveInto(app, ids, from.space, "没能挂到共同的线上，回到原处"); throw e; }
  } else await addItemEvent(app, item.id, "note", `在共同的线「${line.title}」上登记了也在跟这件事${verb}；事项留在原处（${why}），线上的其他人看不到它的内容`, o.actor === "user" ? "user" : "agent", [], o.runId);
  if (!await personOn(app, line.id, item.userId)) await addPerson(app, line.id, item.userId, {}, "join");
  const id = newId("lj");
  const at = now();
  await run(app.db, "insert into line_joins(id,line_id,item_id,user_id,mode,from_space,from_parent,basis,actor,auto,run_id,at,updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id, line.id, item.id, item.userId, mode, from.space, from.parent, truncate(o.basis, 300), o.actor, o.auto ? 1 : 0, o.runId ?? null, at, at);
  if (mode === "linked") await addItemEvent(app, line.id, "note", `${await nameForOthers(app, item.userId)}也在跟这件事（他个人空间里的一件事项）`, "agent", [], o.runId);
  await app.emit({ type: "changed", entity: "item", id: line.id, spaceId: line.spaceId });
  const join = toJoin((await one<JoinRow>(app.db, "select * from line_joins where id = ?", id))!);
  if (o.auto && !await madeIn(app, item.id, o.runId)) await tellJoined(app, line, await getItem(app, item.id), join);
  return { mode, join, item: await getItem(app, item.id) };
}
/** Made by the same run that puts it on the line (a 整理 writing someone's new item): they hear of it in that run's notice. */
const madeIn = async (app: App, itemId: string, runId?: string) => !!runId && !!await one(app.db, "select 1 from item_events where item_id = ? and kind = 'created' and run_id = ?", itemId, runId);

async function tellJoined(app: App, line: Item, item: Item, j: LineJoin) {
  const how = j.mode === "linked" ? "它引用的材料有只有你读得到的，事项留在你的个人空间，线上只登记了你也在跟" : j.mode === "moved" ? `它移进了「${(await findSpace(app, line.spaceId))?.name ?? line.spaceId}」，挂在线下` : "它挂在线下";
  try {
    await notify(app, {
      userId: item.userId, title: `「${truncate(item.title, 30)}」并到了共同的线「${truncate(line.title, 30)}」`,
      body: [`${j.basis ? `依据：${j.basis}。` : ""}${how}，你也成了这条线的跟进人。`, "不是同一件事的话，在工作页这件事上点“不是同一件事”，它会回到原处，以后不再自动挂。"].join("\n\n"),
      // The line's page, where 不是同一件事 is: under 工作项 for one hung there, under 人和群 for one only noted.
      link: `#/work/${line.id}?tab=${j.mode === "linked" ? "people" : "items"}`, entity: "item", plain: true, urgency: "later",
    });
  } catch (e) { console.warn(`[omem] 没能告诉${await nameForOthers(app, item.userId)}事项并到了共同的线：${(e as Error).message}`); }
}

/**
 * 不是同一件事: an item put on a shared line goes back where it was (its space and its parent), and the pair is
 * remembered so it is not put together again. Its person (or the owner) only. They stay on the line when
 * something else of theirs is on it, or someone put them on it themselves.
 */
export async function undoJoin(app: App, joinId: string, by: string) {
  const j = await one<JoinRow>(app.db, "select * from line_joins where id = ?", joinId);
  if (!j) throw new HttpError(404, "没有这次并入");
  if (j.undone_at) throw new HttpError(409, "已经撤回了");
  const item = await getItem(app, j.item_id);
  if (by !== item.userId && by !== OWNER) throw new HttpError(403, "只有这件事项的本人能说不是同一件事");
  const line = await getItem(app, j.line_id);
  if (j.mode !== "linked" && item.parentId === line.id) {
    await hang(app, item.id, j.from_parent && await one(app.db, "select 1 from items where id = ?", j.from_parent) ? j.from_parent : null, "user");
    if (j.mode === "moved" && j.from_space && await findSpace(app, j.from_space)) await moveInto(app, await withUnder(app, await getItem(app, item.id)), j.from_space, `不是共同的线「${line.title}」上的那件事，回到原处`);
  }
  const at = now();
  await run(app.db, "update line_joins set undone_at = ?, updated_at = ? where id = ?", at, at, j.id);
  await recordChoice(app, { userId: item.userId, kind: "line-join", target: pairKey(line.id, item.id), choice: "drop", via: by === item.userId ? "web" : "owner" });
  await addItemEvent(app, item.id, "note", `不是共同的线「${line.title}」上的那件事：撤回了，以后不再自动挂过去`, "user");
  // Off the line too, unless something else keeps them on it (another item of theirs, or someone put them there).
  const p = await personOn(app, line.id, item.userId);
  const stillThere = !!await one(app.db, "select 1 from items where parent_id = ? and coalesce(user_id,'owner') = ? and id <> ?", line.id, item.userId, item.id)
    || !!await one(app.db, "select 1 from line_joins where line_id = ? and user_id = ? and undone_at is null", line.id, item.userId);
  const how = (await one<{ added_by: string }>(app.db, "select added_by from item_people where item_id = ? and user_id = ?", line.id, item.userId))?.added_by;
  if (p && !p.owner && !stillThere && how === "join") await removePerson(app, line.id, item.userId, "join");
  await app.emit({ type: "changed", entity: "item", id: line.id, spaceId: line.spaceId });
  return getItem(app, item.id);
}
const declined = async (app: App, userId: string, lineId: string, itemId: string) => (await choiceOn(app, userId, "line-join", pairKey(lineId, itemId)))?.choice === "drop";

// ------------------------------------------------------------------ the same matter

type Key = { kind: "chat" | "doc" | "req" | "object"; key: string; label: string };
const STRONG = new Set<Key["kind"]>(["doc", "req", "object"]);
const basisOf = (k: Key) => k.kind === "chat" ? `同一个群「${k.label}」` : k.kind === "doc" ? `同一篇文档《${k.label}》` : k.kind === "req" ? `同一个需求点「${k.label}」` : `同一个流程对象「${k.label}」`;

/** What a shared line is about, by what the host can match on: its groups and documents (by their copies' key), requirement points and flow objects. */
async function lineKeys(app: App, line: Item): Promise<Key[]> {
  const ids = [line.id, ...await descendantIds(app, line.id, [line.spaceId])];
  const keys = new Map<string, Key>();
  const mats = await all<{ kind: string; ref: string }>(app.db, "select kind, ref from item_materials where item_id in (select value from json_each(?)) and kind in ('source','req','object') and via is null limit 300", JSON.stringify(ids));
  const sources = new Set(mats.filter((m) => m.kind === "source").map((m) => m.ref));
  for (const r of await all<{ source_refs: string }>(app.db, "select source_refs from items where id in (select value from json_each(?))", JSON.stringify(ids)))
    for (const ref of json<string[]>(r.source_refs, [])) { const s = srcIdOf(ref); if (s) sources.add(s); }
  for (const id of [...sources].slice(0, 100)) {
    const s = await one<{ origin_key: string | null; title: string }>(app.db, "select origin_key, title from sources where id = ? and deleted_at is null", id);
    if (s?.origin_key) keys.set(s.origin_key, { kind: s.origin_key.startsWith("lark:chat:") ? "chat" : "doc", key: s.origin_key, label: s.title });
  }
  for (const m of mats) {
    if (m.kind === "req") keys.set(`req:${m.ref}`, { kind: "req", key: m.ref, label: (await one<{ title: string }>(app.db, "select title from req_nodes where id = ?", m.ref))?.title ?? m.ref });
    if (m.kind === "object") keys.set(`object:${m.ref}`, { kind: "object", key: m.ref, label: (await one<{ title: string }>(app.db, "select title from flow_objects where id = ?", m.ref))?.title ?? m.ref });
  }
  // The groups its 关注 reads.
  try {
    const { itemContext } = await import("../../../loops/intake/listen.ts");
    const { contextChats } = await import("../../../loops/intake/listen-items.ts");
    for (const chat of await contextChats(app, line.id, await itemContext(app, line.id))) {
      const k = `lark:chat:${chat}`;
      if (!keys.has(k)) keys.set(k, { kind: "chat", key: k, label: (await one<{ title: string }>(app.db, "select title from sources where origin_key = ? and deleted_at is null limit 1", k))?.title ?? chat });
    }
  } catch { /* no 关注 */ }
  return [...keys.values()];
}

/** The people who may have an item of the same group or document: those on the line, in the group, keeping a copy. */
async function peopleOfKey(app: App, line: Item, k: Key): Promise<string[]> {
  const out = new Set((await linePeople(app, line.id)).map((p) => p.userId));
  if (k.kind === "chat") {
    const { peopleInGroup } = await import("../../sources/intake/chat-copies.ts");
    for (const p of await peopleInGroup(app, k.key.slice("lark:chat:".length))) out.add(p);
  }
  for (const r of await all<{ space_id: string }>(app.db, "select distinct space_id from sources where origin_key = ? and deleted_at is null limit 30", k.key)) {
    if (r.space_id === "personal") out.add(OWNER);
    else if (r.space_id.startsWith("personal-")) out.add(r.space_id.slice("personal-".length));
  }
  return [...out];
}

/** Items in a person's own space that may be the line's matter, by one key. */
async function candidatesOf(app: App, line: Item, k: Key): Promise<Item[]> {
  let ids: string[];
  if (k.kind === "req" || k.kind === "object") ids = (await all<{ item_id: string }>(app.db, "select item_id from item_materials where kind = ? and ref = ? limit 50", k.kind, k.key)).map((r) => r.item_id);
  else {
    ids = [];
    for (const u of await peopleOfKey(app, line, k)) if (await mayFollow(app, u, line)) ids.push(...(await theirItems(app, u, k.key, 20)).map((i) => i.id));
  }
  return seqFlatMap([...new Set(ids)], async (id) => {
    const it = await one(app.db, "select 1 from items where id = ?", id) ? await getItem(app, id) : null;
    if (!it || it.id === line.id || it.parentId || it.kind === "line" || !OPEN.includes(it.status)) return [];
    if (it.spaceId !== personalSpaceId(it.userId) || !await mayFollow(app, it.userId, line)) return [];
    if (await activeJoin(app, line.id, it.id) || await declined(app, it.userId, line.id, it.id)) return [];
    return [it];
  });
}

/** At most this many shared lines are matched in one heartbeat (the newest moved first). */
const LINES_PER_ROUND = 50;
export const openSharedLines = async (app: App, limit = LINES_PER_ROUND) => (await seqMap(await all<{ id: string }>(app.db, `select i.id from items i where i.parent_id is null and i.kind = 'line'
  and i.status not in ('done','cancelled','expired','candidate') and exists(select 1 from item_people p where p.item_id = i.id) order by i.updated_at desc limit ?`, limit), (r) => sharedLine(app, r.id))).filter((x): x is Item => !!x);

/**
 * The host puts items people keep in their own space on the shared line that is the same matter, without
 * asking (本人 2026-12-06). Only on certain grounds: the same document, requirement point or flow object; or
 * the same group when no other shared line reads that group too. An item that two lines could claim on the
 * same grounds is left to the 整理, which reads the messages.
 */
export async function autoJoin(app: App, linesGiven?: Awaited<ReturnType<typeof openSharedLines>>) {
  const lines = linesGiven === undefined ? await openSharedLines(app) : linesGiven;
  const claims = new Map<string, { line: Item; key: Key }[]>();
  for (const line of lines) {
    for (const k of await lineKeys(app, line)) {
      for (const it of await candidatesOf(app, line, k)) claims.set(it.id, [...claims.get(it.id) ?? [], { line, key: k }]);
    }
  }
  const joined: { lineId: string; itemId: string; mode: JoinMode }[] = [];
  for (const [itemId, list] of claims) {
    const strong = list.filter((c) => STRONG.has(c.key.kind));
    const pool = strong.length ? strong : list;
    const lineIds = [...new Set(pool.map((c) => c.line.id))];
    if (lineIds.length !== 1) continue;
    const grounds = [...new Set(pool.filter((c) => c.line.id === lineIds[0]).map((c) => basisOf(c.key)))].slice(0, 3).join("、");
    try {
      const r = await joinLine(app, lineIds[0], itemId, { basis: grounds, actor: "host", auto: true });
      joined.push({ lineId: lineIds[0], itemId, mode: r.mode });
    } catch (e) { console.warn(`[omem] 事项 ${itemId} 没能并到共同的线 ${lineIds[0]}：${(e as Error).message}`); }
  }
  return joined;
}

// ------------------------------------------------------------------ each person's changes

const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? null;
const setKv = (app: App, key: string, value: string) => run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, value);
const TOLD = (id: string) => `line_people_told:${id}`;
type ChangeRow = { id: string; item_id: string; type: string; summary: string; detail: string | null; at: string; title: string; u: string };

/** The items under a line this person sees (items/member-work.ts); null: everything (the owner). */
export async function seenBy(app: App, userId: string, lineId: string): Promise<Set<string> | null> {
  if (userId === OWNER) return null;
  const { viewerOf, visibleTree } = await import("./member-work.ts");
  return (await visibleTree(app, await viewerOf(app, userId), lineId)).visible;
}

/**
 * The changes noted on a shared line and everything under it since it last told its people, each person
 * told once of those they care about: the line's 主人 of all of them, the others by their focus. Nobody hears
 * of changes on their own items here (their own item's notices do that), nor of what they may not see; a
 * muted person hears nothing. One notice per person and line, by their 推到飞书. The first time a line is
 * seen, nothing older is told.
 */
export async function tellLineChanges(app: App, line: Item) {
  const since = await kv(app, TOLD(line.id));
  if (!since) { await setKv(app, TOLD(line.id), now()); return 0; }
  const ids = [line.id, ...await descendantIds(app, line.id)];
  const rows = await all<ChangeRow>(app.db, `select c.id, c.item_id, c.type, c.summary, c.detail, c.at, i.title, coalesce(i.user_id,'owner') u from item_changes c join items i on i.id = c.item_id
    where c.item_id in (select value from json_each(?)) and c.at > ? and c.noise = 0 and c.status in ('noted','asked','confirmed','merged') order by c.at, c.id limit 200`, JSON.stringify(ids), since);
  if (!rows.length) return 0;
  await setKv(app, TOLD(line.id), rows.at(-1)!.at);
  let told = 0;
  for (const p of await linePeople(app, line.id)) {
    if (p.muted) continue;
    const sees = await seenBy(app, p.userId, line.id);
    const mine = rows.filter((r) => r.u !== p.userId && (!sees || sees.has(r.item_id)) && (p.owner || focusMatches(p.focus, r)));
    if (!mine.length) continue;
    const list = mine.slice(0, 8).map((r) => `- ${r.item_id === line.id ? "" : `「${truncate(r.title, 24)}」`}${truncate(r.summary.replace(/\s+/g, " "), 120)}`);
    try {
      await notify(app, {
        userId: p.userId, title: `「${truncate(line.title, 30)}」${p.owner ? "" : "上和你有关的"}有 ${mine.length} 条新变化`,
        body: [...list, mine.length > 8 ? `- ……还有 ${mine.length - 8} 条，在工作线上看` : ""].filter(Boolean).join("\n") + (p.owner ? "" : `\n\n按你的关注点筛过：${focusText(p.focus)}。`),
        link: `#/work/${line.id}`, entity: "item", plain: true, urgency: "later",
      });
      told++;
    } catch (e) { console.warn(`[omem] 没能把共同的线「${line.title}」的变化告诉${await nameForOthers(app, p.userId)}：${(e as Error).message}`); }
  }
  return told;
}

/** Heartbeat: items that are the same matter go onto their shared line, and each line's new changes go to its people. */
export async function sharedLinesDue(app: App) {
  const lines = await openSharedLines(app);
  if (!lines.length) return { joined: 0, told: 0 };
  const joined = await autoJoin(app, lines);
  let told = 0;
  for (const line of lines) {
    try { told += await tellLineChanges(app, line); } catch (e) { console.warn(`[omem] 共同的线「${line.title}」的变化没有发出去：${(e as Error).message}`); }
  }
  return { joined: joined.length, told };
}

// ------------------------------------------------------------------ what a 整理 and a 关注 are told

/** The open shared lines tied to a group or document (by any copy): its materials, or its 关注 reading the group. */
export async function sharedLinesOf(app: App, originKey: string): Promise<Item[]> {
  const out = new Map<string, Item>();
  for (const r of await all<{ item_id: string }>(app.db, `select distinct m.item_id from item_materials m where m.kind = 'source' and m.ref in (
      select id from sources where origin_key = ? and deleted_at is null
      union
      select e.id from sources s join source_entries e on e.source_id = s.id
      where s.origin_key = ? and s.deleted_at is null
    ) limit 50`, originKey, originKey)) {
    const l = await sharedRootOf(app, r.item_id);
    if (l && !isClosed(l.status)) out.set(l.id, l);
  }
  if (originKey.startsWith("lark:chat:")) for (const l of await sharedLinesReading(app, originKey.slice("lark:chat:".length))) out.set(l.id, l);
  return [...out.values()];
}

/**
 * The open shared lines whose 关注 reads this group. For the 关注 page (第 2 期): a member making a 关注 of a
 * group a shared line already reads is offered to join that line instead (one 关注 per group, docs/v2/context/team-work.md 5.2).
 */
export async function sharedLinesReading(app: App, chatId: string): Promise<Item[]> {
  const ids = await all<{ item_id: string | null; chats: string }>(app.db, "select item_id, chats from listen_contexts where kind = 'item' and status = 'active' and exists (select 1 from json_each(listen_contexts.chats) where value = ?)", chatId);
  return seqFlatMap(ids, async (r) => { const l = r.item_id ? await sharedLine(app, r.item_id) : null; return l && !isClosed(l.status) ? [l] : []; });
}

/**
 * For someone about to make a 关注 of these groups (第 2 期's 关注 page): the shared lines already reading
 * any of them that this person may follow, with the groups each reads and whether they follow it already.
 * Joining one as a follower brings its changes to them by their focus, instead of a second 关注 reading the
 * same group (docs/v2/context/team-work.md 5.2 “观察只开一份”).
 */
export async function sharedLinesForChats(app: App, userId: string, chats: string[]) {
  const byLine = new Map<string, { lineId: string; title: string; following: boolean; chats: string[] }>();
  for (const chat of chats.slice(0, 50)) {
    for (const l of await sharedLinesReading(app, chat)) {
      if (!await mayFollow(app, userId, l)) continue;
      const row = byLine.get(l.id) ?? { lineId: l.id, title: l.title, following: l.userId === userId || !!await personOn(app, l.id, userId), chats: [] };
      row.chats.push(chat);
      byLine.set(l.id, row);
    }
  }
  return [...byLine.values()];
}

const personLine = (p: LinePerson) => `${p.name}（${p.userId}${p.role ? `，${p.role}` : ""}）`;

/**
 * The part of a 整理's task about shared lines: for each material in the batch, the shared lines already on
 * it, who is on each, and their items under it; how to write onto one instead of making another; and, for a
 * group or document kept in a shared space with several people in it, that it may start one.
 */
export async function sharedLinesTask(app: App, reader: string, sourceIds: string[], groupUsers: Record<string, string[]> = {}): Promise<string> {
  const blocks: string[] = [];
  const fresh: string[] = [];
  for (const id of sourceIds) {
    const s = await one<{ title: string; origin_key: string | null; space_id: string }>(app.db, "select title, origin_key, space_id from sources where id = ?", id);
    if (!s) continue;
    const lines = s.origin_key ? (await sharedLinesOf(app, s.origin_key)).slice(0, 4) : [];
    if (!lines.length) {
      if (await isSharedSpace(app, s.space_id) && (groupUsers[id]?.length ?? 0) > 1) fresh.push(`材料 ${id}「${truncate(s.title, 40)}」（在共享空间 ${s.space_id}）`);
      continue;
    }
    const rows = [`- 材料 ${id}「${truncate(s.title, 40)}」：`];
    for (const l of lines) {
      const people = await linePeople(app, l.id);
      const kids = await all<{ id: string; title: string; u: string }>(app.db, "select id, title, coalesce(user_id,'owner') u from items where parent_id = ? and status not in ('done','cancelled','expired','candidate') order by created_at limit 12", l.id);
      rows.push(`  线 ${l.id}「${truncate(l.title, 40)}」（空间 ${l.spaceId}，主人 ${await nameForOthers(app, l.userId)}；跟进人 ${people.map(personLine).join("、") || "无"}）${kids.length ? `\n    已挂在线下：${(await seqMap(kids, async (k) => `${k.id}「${truncate(k.title, 30)}」（${await nameForOthers(app, k.u)}的）`)).join("；")}` : ""}`);
    }
    blocks.push(rows.join("\n"));
  }
  const me = await nameForOthers(app, reader);
  const out: string[] = [];
  if (blocks.length) out.push(`这些材料已经有共同的线在跟（共享空间里几个人一起跟的线）。材料里的事属于其中一条时记到那条线上，不另建线：\n${blocks.join("\n")}\n` +
    `- 新建事项时 parent 填那条线的 id（替别人建的 for_user 也一样）：事项仍是各人的，挂上去的人自动成为跟进人。\n` +
    `- 某人已经有同一件事的事项（上面“已挂在线下”的，或“也替这些人读”里列出的他已有的事项）时，带 id 更新，不要再建；他的事项还没挂上去，带 id 和 parent=<线 id> 挂过去，宿主按它引用的材料决定移进线的空间还是只在线上登记，并告诉他。\n` +
    `- 拿不准是不是同一件事就不挂：分开记更安全。`);
  if (fresh.length) out.push(`${fresh.join("、")}在共享空间里，有好几个人。几个人在这里分工推进同一件事（各管需求、开发、测试……）而还没有共同的线时，可以先建一条：upsert_item kind=line、space 填材料所在的空间、title 写这件事、why 写依据，${me}是它的主人；再把各人的事项用 parent 挂上去。只是知会、一个人的事、已经有结果的事不建。`);
  return out.length ? `\n\n${out.join("\n\n")}` : "";
}
