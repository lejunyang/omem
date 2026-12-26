import { seqFilter, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { chatName } from "../../../../kernel/agent/run/run-scope.ts";
import { itemProviders } from "../../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { PluginObjectFacts } from "../../../../kernel/modules/plugins/types.ts";
import { isPrivateChat } from "../../../sources/intake/archive.ts";
import { sharedLine } from "../../members/people.ts";
import { openSharedLines } from "../../members/shared-lines.ts";
import { getItem, isClosed, type Item } from "../../store.ts";
import { chatFollowChoices, chatFollowStates, materialChat } from "../../work/chat-follow-state.ts";
import { itemMaterials } from "../../work/materials.ts";
import { pluginOf } from "../login.ts";

/** 哪些需求、它们的群在哪（docs/v2/loops/team-tracking.md 5.6）。机器人只会进这里找到的群。 */
export type Group = {
  id: string; name: string | null;
  /** 外部单子绑定的；事项或线上挂着的；提需求的那个群。 */
  from: "ticket" | "attached" | "request";
};
export type Found = { id: string; name: string | null; space: string; items: Item[] };

const ticketOf = (app: App, item: Item) => one<{ provider: string; external_key: string; enabled: number; snapshot: string }>(app.db, `select t.provider,t.enabled,l.external_key,l.snapshot
  from external_item_links l join item_provider_targets t on t.id=l.target_id where l.item_id=? and t.scope='space' and t.space_id=?`, item.id, item.spaceId);
/** 团队订阅带来的单子，或者共同的线。 */
export const isRequirement = async (app: App, item: Item) => !!await ticketOf(app, item) || !!await sharedLine(app, item.id);
/** 还没结束、来源没有停用：只有这样的才去拉机器人。 */
export const stillOpen = async (app: App, item: Item) => !isClosed(item.status) && item.status !== "candidate" && (!!(await ticketOf(app, item))?.enabled || !!await sharedLine(app, item.id));
/** 进得去空间的人都能看到的那个名字：单子在外部系统里的标题；线没有。 */
export const publicTitle = async (app: App, item: Item) => json<{ title?: string }>((await ticketOf(app, item))?.snapshot, {}).title ?? null;

/** 单子自己绑定的群。后来手动挂到事项上的别的单子不算。 */
async function ticketGroups(app: App, item: Item): Promise<Group[]> {
  const t = await ticketOf(app, item);
  if (!t) return [];
  const kind = `${pluginOf(t.provider)}:${itemProviders.get(t.provider)?.def.object}`;
  const facts = (await one<{ facts: string }>(app.db, "select facts from flow_objects where kind=? and key=?", kind, t.external_key))?.facts;
  return (json<PluginObjectFacts>(facts, {}).chats ?? []).map(c => ({ id: c.id, name: c.name ?? null, from: "ticket" }));
}
const knownName = async (app: App, id: string) => { const name = await chatName(app, id); return name === id ? null : name; };
/** 一份材料所在的群；私聊不算。 */
async function groupOf(app: App, m: { kind: string; ref: string }) {
  const chat = await materialChat(app, m);
  if (!chat) return [];
  const row = m.kind === "conversation" ? await one<{ settings: string }>(app.db, "select settings from conversations where id=?", m.ref) : await one<{ meta: string }>(app.db, "select meta from sources where id=?", m.ref);
  const alone = "settings" in row! ? json<{ group?: boolean }>(row.settings, {}).group === false : await isPrivateChat(app, { kind: "chat", meta: { chatId: chat, ...json<Record<string, unknown>>(row!.meta, {}) } });
  return alone ? [] : [chat];
}
/** 一件需求的群：单子绑定的、事项和线上挂着的、提需求的那个，前面的有就不往后看。有人从事项上拿掉过的不算。 */
export async function groupsOf(app: App, item: Item): Promise<Group[]> {
  const removed = await chatFollowStates(app, item.id), named = (ids: string[], from: Group["from"]) => seqMap([...new Set(ids)], async id => ({ id, name: await knownName(app, id), from }));
  const kept = (groups: Group[]) => groups.filter(g => removed.get(g.id)?.state !== "removed");
  const ticket = kept(await ticketGroups(app, item));
  if (ticket.length) return ticket;
  const attached = kept(await named([...await seqFlatMap(await itemMaterials(app, item.id), m => groupOf(app, m)), ...(item.kind === "line" ? (await chatFollowChoices(app, item.id)).added : [])], "attached"));
  if (attached.length) return attached;
  return kept(await named(await seqFlatMap(item.sourceRefs.filter(r => r.startsWith("src:")), r => groupOf(app, { kind: "source", ref: r.slice(4).split("#")[0] })), "request"));
}

/** 一个空间里要看的需求。 */
export async function requirementsIn(app: App, spaceId: string): Promise<Item[]> {
  const tickets = await seqMap(await all<{ id: string }>(app.db, `select i.id from external_item_links l join item_provider_targets t on t.id=l.target_id join items i on i.id=l.item_id
    where t.scope='space' and t.space_id=? and i.space_id=t.space_id and i.status not in ('candidate','done','cancelled','expired') order by i.created_at, i.id`, spaceId), r => getItem(app, r.id));
  return seqFilter([...tickets, ...(await openSharedLines(app, Number.MAX_SAFE_INTEGER)).filter(l => l.spaceId === spaceId)], i => stillOpen(app, i));
}
/** 这个空间的需求群，几件需求共用一个群的合在一起。`only` 给出时只看这几件。 */
export async function groupsIn(app: App, spaceId: string, only: Set<string> | null): Promise<Found[]> {
  const out = new Map<string, Found>();
  for (const item of await requirementsIn(app, spaceId)) {
    if (only && !only.has(item.id)) continue;
    for (const g of await groupsOf(app, item)) {
      const seen = out.get(g.id);
      if (seen) seen.items.push(item);
      else out.set(g.id, { id: g.id, name: g.name, space: spaceId, items: [item] });
    }
  }
  return [...out.values()];
}

const changed = new WeakMap<App, Set<string>>();
/** 这几件事项的单子变了，或者有了新的群：下一轮去看（join.ts joinRound）。重启丢了的由每天那一次补上。 */
export function noteRequirements(app: App, itemIds: string[]) {
  const set = changed.get(app) ?? new Set();
  for (const id of itemIds) set.add(id);
  changed.set(app, set);
}
export function takeNoted(app: App) {
  const set = changed.get(app) ?? new Set<string>();
  changed.delete(app);
  return set;
}
