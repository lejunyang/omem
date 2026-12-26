import type { App } from "../../../../core/app.ts";
import { newId, sameJson, zoneMidnight } from "../../../../core/util.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { setParent } from "../../parent.ts";
import { getItem, upsertItem, type Item } from "../../store.ts";
import { setTierByPerson, tierIdOf } from "../classify.ts";
import { addLink } from "../plan/links.ts";
import { saveMilestone } from "../plan/milestones.ts";
import type { Need } from "../plan/schema.ts";
import { milestonesOf } from "../plan/store.ts";
import { tellOwners } from "./assign.ts";
import type { Table } from "./schema.ts";

/** 计划那天的最后一分钟，事项的截止这么存。 */
const endOf = (app: App, day: string) => new Date(zoneMidnight(day, app.config.timezone).getTime() + 86_340_000).toISOString();

/**
 * 确认以后一次建好（docs/v2/loops/team-tracking.md 4.2）：事项、挂到线下、先后、级别、里程碑，再告诉各人分到了什么。在提议的那个事务里
 * 跑，中间一件不成就全都不算。每件按自己的级别走哪份流程，和别处定级以后一样。建外部单子不在这里，走受理那套。
 */
export async function applyTable(app: App, line: Item, table: Table, by: string): Promise<string[]> {
  const ids = new Map<string, string>(), fresh: Item[] = [];
  for (const r of table.rows) {
    let item = r.item ? await getItem(app, r.item) : await upsertItem(app, undefined, {
      spaceId: line.spaceId, userId: r.owner!, title: r.title, detail: r.detail, dueAt: r.due && endOf(app, r.due), sourceRefs: r.basis, note: `拆「${line.title}」时定下的`,
    }, "user");
    if (!r.item) fresh.push(item);
    if (item.parentId !== line.id && !(r.item && item.parentId)) item = await setParent(app, item.id, line.id, "user");
    ids.set(r.key, item.id);
  }
  for (const r of table.rows) for (const k of r.waits) await addLink(app, ids.get(r.key)!, ids.get(k)!, { origin: "breakdown", by });
  for (const r of table.rows) if (r.tier && r.tier !== await tierIdOf(app, ids.get(r.key)!)) await setTierByPerson(app, ids.get(r.key)!, r.tier, by, "user");
  for (const m of table.milestones) {
    const items = table.rows.filter(r => r.milestone === m.key).map(r => ids.get(r.key)!), when: Need["when"] = m.columns.length ? { all: [{ field: "column", op: "in", value: m.columns }] } : null;
    const old = (await milestonesOf(app, line.id)).find(x => x.id === m.id), needs = old?.needs ?? [], at = needs.findIndex(n => "items" in n.who && sameJson(n.when, when));
    await saveMilestone(app, line, by, { name: m.name, due: m.due, needs: at < 0 ? [...needs, { who: { items }, when }]
      : needs.map((n, i) => (i === at ? { ...n, who: { items: [...new Set([...(n.who as { items: string[] }).items, ...items])] } } : n)) }, old?.id ?? newId("ms"));
  }
  await tellOwners(app, line, by, fresh);
  await audit(app, by, "line.breakdown", line.id, { items: [...ids.values()], made: fresh.map(i => i.id) });
  return [...ids.values()];
}
