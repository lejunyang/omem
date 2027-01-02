import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { activeUser, findUser, listUsers, nameForOthers, normalEmail } from "../../../core/users.ts";
import { now } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import type { ExternalItem, PluginPerson } from "../../../kernel/modules/plugins/types.ts";
import { addPerson, joinableLine, mayFollow, personOn } from "../members/people.ts";
import { addItemEvent, findItem, getItem, isClosed, type Item, reindexItems } from "../store.ts";
import { childIds, rootOf, writeParent } from "../tree.ts";
import { pluginOf } from "./login.ts";
import { trackingOf } from "./settings.ts";

/** 外部系统里的人对应到成员（docs/v2/loops/team-tracking.md 2.5），和事项归谁。 */
export const personOf = (assignee: ExternalItem["assignee"]): PluginPerson | null =>
  !assignee ? null : typeof assignee === "string" ? { id: assignee } : assignee;
export const personName = (p: PluginPerson) => p.name ?? p.id;

/** 进得去这个空间的人：外部账号只对应到他们。 */
const membersOf = async (app: App, spaceId: string) => seqFilter(await listUsers(app), async u => u.kind === "person" && activeUser(u) && await can(app, u.id, "space.read", spaceId));
export const matchChoices = async (app: App, spaceId: string) => seqMap(await membersOf(app, spaceId), async u => ({ id: u.id, name: await nameForOthers(app, u.id) }));

/** 这个空间里外部账号是哪位成员：管理者指定的在前，其次按邮箱。只对应进得去这个空间的人。 */
export async function peopleMatcher(app: App, spaceId: string, plugin: string) {
  const set = (await trackingOf(app, spaceId)).people[plugin] ?? {}, members = await membersOf(app, spaceId);
  const ids = new Set(members.map(u => u.id));
  const byEmail = new Map(members.flatMap(u => (u.email ? [[u.email, u.id] as const] : [])));
  return (p: PluginPerson): string | null => {
    if (ids.has(set[p.id])) return set[p.id];
    const email = normalEmail(p.email ?? (p.id.includes("@") ? p.id : null));
    return (email && byEmail.get(email)) || null;
  };
}
export type Matcher = Awaited<ReturnType<typeof peopleMatcher>>;

/** 反过来，这位成员在外部系统里的账号：管理者指定过的在前，其次用他的邮箱；都没有是 null。 */
export async function accountOf(app: App, spaceId: string, plugin: string, userId: string): Promise<string | null> {
  const set = Object.entries((await trackingOf(app, spaceId)).people[plugin] ?? {}).find(([, id]) => id === userId);
  return set?.[0] ?? (await findUser(app, userId))?.email ?? null;
}

/** 外部条目写进事项的说明；负责人没对应上时写明是谁。 */
export const externalDetail = (ext: ExternalItem, unmatched: boolean) => {
  const p = unmatched ? personOf(ext.assignee) : null;
  return [ext.summary, p && `负责人：${personName(p)}（未对应）`, ext.url].filter(Boolean).join("\n\n");
};

/** 归外部单子的负责人；没对应上归线的主人，没有线归设置订阅的人。 */
export async function ownerOf(app: App, match: Matcher, ext: ExternalItem, subscriber: string, itemId?: string) {
  const p = personOf(ext.assignee), hit = p && match(p);
  if (hit) return { userId: hit, unmatched: false };
  const line = itemId ? await getItem(app, await rootOf(app, itemId)) : null;
  return { userId: line && line.id !== itemId && line.kind === "line" ? line.userId : subscriber, unmatched: !!p };
}

/** 事项换到另一个人名下。上面是共同的线（或能成为共同的线）时他也上线；和别人的事项之间的上下级就解开。 */
export async function handTo(app: App, item: Item, userId: string, why = "照外部单子的负责人") {
  const parent = item.parentId ? await findItem(app, item.parentId) : null;
  if (parent && parent.userId !== userId) {
    if (!await joinableLine(app, parent) || isClosed(parent.status) || !await mayFollow(app, userId, parent)) await writeParent(app, item.id, null, "agent");
    else if (!await personOn(app, parent.id, userId)) await addPerson(app, parent.id, userId, {}, "join");
  }
  for (const id of await childIds(app, item.id)) if ((await getItem(app, id)).userId !== userId) await writeParent(app, id, null, "agent");
  await run(app.db, "update items set user_id=?, updated_at=? where id=?", userId, now(), item.id);
  await run(app.db, "update listen_contexts set user_id=? where kind='item' and item_id=?", userId, item.id);
  await addItemEvent(app, item.id, "updated", `改归${await nameForOthers(app, userId)}：${why}`, "host");
  await app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
}

/**
 * 团队订阅带来的、还没结束的事项都照外部单子重算归谁：负责人变了、对应关系改了、有人刚加入，
 * 或者事项后来挂到了线下。说明只在没人改过时跟着更新。
 */
export async function assignOwners(app: App, spaceId: string) {
  const matchers = new Map<string, Matcher>();
  const rows = await all<{ item_id: string; snapshot: string; provider: string; user_id: string }>(app.db, `select l.item_id,l.snapshot,l.provider,t.user_id
    from external_item_links l join item_provider_targets t on t.id=l.target_id join items i on i.id=l.item_id
    where t.scope='space' and t.space_id=? and i.space_id=t.space_id and i.status not in ('done','cancelled','expired') order by l.item_id`, spaceId);
  for (const r of rows) {
    const plugin = pluginOf(r.provider), ext: ExternalItem = JSON.parse(r.snapshot);
    if (!matchers.has(plugin)) matchers.set(plugin, await peopleMatcher(app, spaceId, plugin));
    const { userId, unmatched } = await ownerOf(app, matchers.get(plugin)!, ext, r.user_id, r.item_id);
    const item = await getItem(app, r.item_id);
    if (item.userId !== userId) await handTo(app, item, userId);
    if (item.detail === externalDetail(ext, !unmatched) && item.detail !== externalDetail(ext, unmatched)) {
      await run(app.db, "update items set detail=?, updated_at=? where id=?", externalDetail(ext, unmatched), now(), item.id);
      await reindexItems(app, item.id);
    }
  }
}

type TicketPerson = { plugin: string; id: string; name: string; email: string | null; userId: string | null; items: number };
/** 这个空间的外部单子上出现的负责人，各是哪位成员、有几张单子，单子多的在前。 */
async function ticketPeople(app: App, spaceId: string): Promise<TicketPerson[]> {
  const out = new Map<string, TicketPerson>(), matchers = new Map<string, Matcher>();
  const rows = await all<{ snapshot: string; provider: string }>(app.db, `select l.snapshot,l.provider from external_item_links l join items i on i.id=l.item_id
    where l.home_space=? and i.space_id=l.home_space and i.status not in ('done','cancelled','expired')`, spaceId);
  for (const r of rows) {
    const plugin = pluginOf(r.provider), p = personOf((JSON.parse(r.snapshot) as ExternalItem).assignee);
    if (!p) continue;
    if (!matchers.has(plugin)) matchers.set(plugin, await peopleMatcher(app, spaceId, plugin));
    const key = `${plugin}:${p.id}`, seen = out.get(key);
    if (seen) seen.items++;
    else out.set(key, { plugin, id: p.id, name: personName(p), email: p.email ?? null, userId: matchers.get(plugin)!(p), items: 1 });
  }
  return [...out.values()].sort((a, b) => b.items - a.items || a.id.localeCompare(b.id));
}

export type Unmatched = Omit<TicketPerson, "userId">;
/** 出现在这个空间的外部单子上、还没对应到成员的人。 */
export const unmatchedPeople = async (app: App, spaceId: string) => (await ticketPeople(app, spaceId)).filter(p => !p.userId).map(({ userId: _, ...p }): Unmatched => p);
/** 管理者指定过的对应；账号现在没有单子的也在，名字就用账号。 */
export async function assignedPeople(app: App, spaceId: string) {
  const seen = await ticketPeople(app, spaceId);
  return seqFlatMap(Object.entries((await trackingOf(app, spaceId)).people), ([plugin, accounts]) => seqMap(Object.entries(accounts), async ([id, userId]) => ({
    plugin, id, name: seen.find(p => p.plugin === plugin && p.id === id)?.name ?? id, user: { id: userId, name: await nameForOthers(app, userId) },
  })));
}
