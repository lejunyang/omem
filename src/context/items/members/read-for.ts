import { seqFilter, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { findSpace } from "../../../core/spaces.ts";
import { accessibleSpaces, nameForOthers, personalSpaceId } from "../../../core/users.ts";
import { readOnceKey } from "../../sources/intake/doc-copies.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { addRunEvent, getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { itemAccess } from "../access.ts";
import { mayFollow, sharedLine } from "./people.ts";
import { findItem, isClosed, type Item } from "../store.ts";

/**
 * What one 整理 does for the other people in a group it reads once for everyone, or who can read a
 * document it reads once (docs/v2/context/team-work.md 第 6 节; agents/jobs.ts readOnce, upsert_item for_user):
 * where their items go, what they may hang under, what the run is told about their items, and the one
 * notice each of them gets when the run is done. The person read for needs no setting of their own.
 */

const OPEN = ["open", "waiting", "snoozed"];

/**
 * Whether an item of `userId`'s may go under `parentId` when someone else's 整理 writes it: under one of
 * their own, or under a shared line they may be on (items/people.ts; they are put on it), still open. The
 * one place that decides it. Returns the parent.
 */
export async function mayHangFor(app: App, userId: string, parentId: string): Promise<Item> {
  const parent = await findItem(app, parentId);
  const shared = parent && parent.userId !== userId ? await sharedLine(app, parent.id) : null;
  if (!parent || (parent.userId !== userId && !(shared && await mayFollow(app, userId, shared))))
    throw new HttpError(403, `只能挂到${await nameForOthers(app, userId)}自己的线（事项）或他能跟进的共同的线下`);
  if (isClosed(parent.status)) throw new HttpError(409, `「${parent.title}」已经结束，不再往下挂`);
  return parent;
}

/**
 * Where a 整理 writes for `userId`: a new item goes in the shared space the material is kept in when
 * they may keep items there, else in their personal space; an existing item of theirs stays where it is.
 * `writable` is what the write may touch in their name.
 */
export async function forUserPlace(app: App, userId: string, cited: string[], opts: { itemId?: string; parent?: string | null } = {}) {
  const own = personalSpaceId(userId);
  const writable = new Set([own]);
  let space = own;
  const kept = cited.length ? (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", cited[0]))?.space_id : undefined;
  const shared = kept ? await findSpace(app, kept) : null;
  if (shared && shared.kind !== "personal" && await itemAccess(app, userId, { userId, spaceId: shared.id }, "write")) {
    space = shared.id;
    writable.add(shared.id);
  }
  if (opts.itemId) {
    const item = await findItem(app, opts.itemId);
    if (!item) throw new HttpError(404, "事项不存在");
    if (item.userId !== userId) throw new HttpError(403, `${opts.itemId} 不是${await nameForOthers(app, userId)}的事项：for_user 只能改他自己的`);
    if (await itemAccess(app, userId, item, "write")) writable.add(item.spaceId);
    // Moved from one of their own to another: the old one's timeline says so too.
    const old = opts.parent !== undefined && item.parentId ? await findItem(app, item.parentId) : null;
    if (old && old.userId === userId && await itemAccess(app, userId, old, "write")) writable.add(old.spaceId);
  }
  if (opts.parent) writable.add((await mayHangFor(app, userId, opts.parent)).spaceId);
  return { space, writable: [...writable] };
}

/**
 * A document read once through someone else's copy (sources/doc-copies.ts): on this person's item its
 * lines are cited by their own copy of the same version when they keep one, since the reader's copy is in
 * a space they cannot open. Group lines stay as they are (a member of the group reads them in any copy).
 */
export async function refsFor(app: App, userId: string, refs: string[]): Promise<string[]> {
  const spaces = await accessibleSpaces(app, userId);
  return seqMap(refs, async (ref) => {
    const m = /^src:([A-Za-z0-9_-]+)(#.*)?$/.exec(ref);
    const k = m ? await readOnceKey(app, m[1]) : null;
    const at = m ? (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", m[1]))?.space_id : undefined;
    if (!m || !k || !at || !spaces || spaces.includes(at)) return ref;
    const own = (await seqFilter(await all<{ id: string; space_id: string }>(app.db, "select id, space_id from sources where origin_key = ? and deleted_at is null limit 20", k.key), async (c) => spaces.includes(c.space_id) && (await readOnceKey(app, c.id))?.version === k.version))
      .sort((x, y) => Number(y.space_id === personalSpaceId(userId)) - Number(x.space_id === personalSpaceId(userId)))[0];
    return own ? `src:${own.id}${m[2] ?? ""}` : ref;
  });
}

/** The material a write for someone came from, as they read it (its title), and the timeline's word on it: “（由整理《项目 A 群》时记下）”. */
export async function readForVia(app: App, cited: string[]) {
  const title = (cited.length ? (await one<{ title: string }>(app.db, "select title from sources where id = ?", cited[0]))?.title : undefined) || "新材料";
  return { title, note: `（由整理《${title}》时记下）` };
}

/** Open items of this person tied to any copy of this material (materials, or cited), and the lines they hang under. */
export async function theirItems(app: App, userId: string, originKey: string, limit = 10) {
  const rows = await all<{ id: string; title: string; kind: string; status: string; parent_id: string | null }>(app.db,
    `select i.id, i.title, i.kind, i.status, i.parent_id from items i
      where i.user_id = ? and i.status in ('open','waiting','snoozed')
        and (i.id in (select m.item_id from item_materials m where m.kind = 'source' and m.ref in (select id from sources where origin_key = ? and deleted_at is null))
          or exists(select 1 from sources s where s.origin_key = ? and s.deleted_at is null
            and (i.source_refs like '%"src:' || s.id || '"%' or i.source_refs like '%"src:' || s.id || '#%')))
      order by i.updated_at desc, i.id limit ?`, userId, originKey, originKey, limit);
  const parents = new Map<string, { id: string; title: string }>();
  for (const r of rows) {
    if (!r.parent_id || parents.has(r.parent_id)) continue;
    const p = await one<{ id: string; title: string; status: string; user_id: string | null }>(app.db, "select id, title, status, user_id from items where id = ?", r.parent_id);
    // Their own line, or a shared line they follow (items/people.ts).
    if (p && OPEN.includes(p.status) && ((p.user_id ?? "owner") === userId || await sharedLine(app, p.id))) parents.set(p.id, { id: p.id, title: p.title });
  }
  return rows.map((r) => ({ id: r.id, title: r.title, kind: r.kind, status: r.status, parent: r.parent_id ? parents.get(r.parent_id) ?? null : null }));
}

/**
 * The part of a 整理's task about the others it reads for: who, per material, their open items tied to
 * it (to update rather than make again, and the lines to hang new ones under), and what for_user allows.
 */
export async function readForTask(app: App, reader: string, groupUsers: Record<string, string[]>): Promise<string> {
  const blocks: string[] = [];
  for (const [id, people] of Object.entries(groupUsers)) {
    const others = people.filter((p) => p !== reader);
    if (!others.length) continue;
    const s = await one<{ title: string; kind: string; origin_key: string | null }>(app.db, "select title, kind, origin_key from sources where id = ?", id);
    if (!s) continue;
    const lines = [`- 材料 ${id}「${s.title}」（${s.kind === "chat" ? "群" : "文档"}）：${(await seqMap(others, async (p) => `${await nameForOthers(app, p)}（${p}）`)).join("、")}`];
    for (const p of others) {
      const items = s.origin_key ? await theirItems(app, p, s.origin_key) : [];
      if (!items.length) continue;
      const lineIds = new Set(items.filter((i) => i.kind === "line").map((i) => i.id));
      const shown = items.map((i) => `${i.id}「${truncate(i.title, 40)}」[${i.kind}/${i.status}]${i.parent && !lineIds.has(i.parent.id) ? `，挂在 ${i.parent.id}「${truncate(i.parent.title, 30)}」下` : ""}`);
      lines.push(`  ${await nameForOthers(app, p)}已有的、和它有关的事项：${shown.join("；")}`);
    }
    blocks.push(lines.join("\n"));
  }
  if (!blocks.length) return "";
  const me = await nameForOthers(app, reader);
  return `\n\n这次整理也替下面这些人读（他们不会再读一遍；没开采集、没开任何设置的人也算）：\n${blocks.join("\n")}\n` +
    `点名找他们、指派给他们、他们自己答应要做的事，整理到他们名下：用 upsert_item 加 for_user=<他的 id>。\n` +
    `- 他已经有同一件事的事项（上面列出的）时，带 id 更新那一件：note 记进展，status 改状态；不要再建一件。\n` +
    `- 新建的同样要写 why 和 follow；能归到他自己的线就用 parent 填那条线的 id（只能是他自己的，或下面列出的共同的线）。\n` +
    `- source_refs 只能引用这份材料里的行；record_findings 的 item_id 只填${me}的事项。\n` +
    `- 不要建成${me}的事项，也不用为他们 notify：宿主按各人的推送设置告诉他们，一轮合成一条。`;
}

export type ReadForEntry = { userId: string; itemId: string; title: string; created: boolean; via: string; note?: string };

/** A write for someone else, in the run's events (for whom, what it cites) and in what they are told at the end. */
export async function recordReadFor(app: App, runId: string, e: ReadForEntry & { status: string; refs: string[] }) {
  await addRunEvent(app, runId, "status", { text: `替${await nameForOthers(app, e.userId)}${e.created ? "建了" : "更新了"}事项 ${e.itemId}「${e.title}」（${e.via}），引用 ${e.refs.join(" ") || "无"}` });
  // What the assistant only keeps an eye on itself is not told (items/auto.ts).
  if (e.status === "candidate") return;
  const list = ((await getRun(app, runId)).output.readFor as ReadForEntry[] | undefined) ?? [];
  const before = list.find((x) => x.itemId === e.itemId);
  const entry: ReadForEntry = { userId: e.userId, itemId: e.itemId, title: e.title, created: !!before?.created || e.created, via: e.via, ...(e.note ? { note: e.note } : before?.note ? { note: before.note } : {}) };
  await setRunOutput(app, runId, { readFor: [...list.filter((x) => x.itemId !== e.itemId), entry] });
}

/**
 * When the 整理 is done: one notice per person it wrote for, listing what it made and updated. It is an
 * item notice the assistant starts by itself, so their “推到飞书” decides whether it reaches Feishu
 * (core/item-push.ts); otherwise it waits in their list on the web.
 */
export async function tellReadFor(app: App, runId: string) {
  const out = (await getRun(app, runId)).output;
  const list = (out.readFor as ReadForEntry[] | undefined) ?? [];
  if (!list.length || out.readForTold) return 0;
  await setRunOutput(app, runId, { readForTold: true });
  const byUser = new Map<string, ReadForEntry[]>();
  for (const e of list) byUser.set(e.userId, [...byUser.get(e.userId) ?? [], e]);
  let told = 0;
  for (const [userId, entries] of byUser) {
    const live = await seqFilter(entries, async (e) => { const i = await findItem(app, e.itemId); return !!i && i.userId === userId && i.status !== "candidate"; });
    if (!live.length) continue;
    const vias = [...new Set(live.map((e) => e.via))];
    const where = vias.length === 1 ? `整理《${vias[0]}》时` : "整理新材料时";
    const title = live.length === 1 ? `${where}${live[0].created ? "替你记下" : "更新了"}「${truncate(live[0].title, 40)}」` : `${where}替你记下了 ${live.length} 件事`;
    const body = live.map((e) => `- ${e.created ? "新建" : "更新"} [${e.title}](#/items/${e.itemId})${e.note ? `：${truncate(e.note, 120)}` : ""}`).join("\n");
    try {
      await notify(app, { userId, title, body, link: live.length === 1 ? `#/items/${live[0].itemId}` : "#/items", runId });
      told++;
    } catch (e) {
      await addRunEvent(app, runId, "status", { text: `没能告诉${await nameForOthers(app, userId)}：${(e as Error).message}` });
    }
  }
  return told;
}
