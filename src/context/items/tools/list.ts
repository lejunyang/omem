import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { ITEM_KINDS, listItems, itemEvents, itemAudienceFilter, type ItemEvent } from "../store.ts";
import { itemToolScope } from "../access.ts";
import { visibleRefFields } from "../../sources/tools/visible-fields.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { canWrite } from "../../../core/users.ts";
import { all } from "../../../core/db.ts";
import { truncate, localStamp } from "../../../core/util.ts";
import { spacesFor } from "../../../kernel/tools/turn.ts";

/** A line, its children and their progress often cite the same source. Keep only readable event links. */
export async function itemReferences(ctx: ToolContext, fields: unknown, events: ItemEvent[] = [], refs: string[] = []) {
  const visible = await visibleRefFields(ctx, [fields, events.map(e => e.text)], [...refs, ...events.flatMap(e => e.sourceRefs)]);
  const event = (e: ItemEvent) => ({ ...e, text: visible.text(e.text), sourceRefs: visible.refs(e.sourceRefs) });
  return { ...visible, event };
}

export function registerListItemsTool() {
  def({
    name: "list_items",
    write: false,
    description: "查看事项（待办、等待回复、提醒、关注、待决定、工作线）及其最近进展。每件写出它挂在哪件下面（上层）和下面有几件。active 不含 expired（一段时间没有进展、自动过期的）和 candidate（助手自己建、还等本人决定要不要的候选）；新材料和一件已过期的事项有关时，用 status=expired 找到它再 upsert_item 记进展，它会重新打开，不要另建。自己想新建前可以用 status=candidate 看看是不是已经在候选里。parent 只列挂在这件下面的。",
    schema: z.object({
      status: z.enum(["active", "open", "waiting", "snoozed", "done", "cancelled", "expired", "candidate", "all"]).optional(),
      kind: z.enum(ITEM_KINDS).optional(),
      parent: z.string().optional().describe("只列挂在这件事项下面的"),
      query: z.string().optional(),
      space: z.string().optional(),
      with_timeline: z.boolean().optional(),
    }),
    handler: async (ctx, a) => {
      const discovery = await itemToolScope(ctx, (a.space === "*" && ctx.itemDiscoverySpaces !== undefined ? ctx.itemDiscoverySpaces : await spacesFor(ctx, a.space)) ?? null);
      // A replay arm: items that did not exist yet are left out, and so is their later progress.
      const asOf = ctx.view?.asOf;
      const items = (await listItems(ctx.app, { status: a.status ?? "active", kind: a.kind, q: a.query, ...discovery, userId: ctx.userId, limit: 100, parentId: a.parent, openClasses: true })).filter((i) => !asOf || i.createdAt <= asOf);
      if (!items.length) return "没有符合条件的事项。";
      const spaces = JSON.stringify(discovery.spaceIds) ?? null;
      const relatives = discovery.also ? await itemAudienceFilter(ctx.app, discovery) : { sql: "1=1", params: [] };
      const scope = `(? is null or space_id in (select value from json_each(?))) and ${relatives.sql}`;
      const params = [spaces, spaces, ...relatives.params];
      // Count the visible children and check parent links in one indexed query. A parent row has no count.
      const ids = discovery.also ? [...new Set(items.flatMap(i => i.parentId ? [i.parentId] : []))] : [];
      const rows = await all<{ id: string; n: number | null }>(ctx.app.db,
        `select parent_id as id, count(*) n from items where parent_id in (${items.map(() => "?").join(",")}) and ${scope}
          and status not in ('done','cancelled','expired','candidate') group by parent_id
         ${ids.length ? `union all select id, null from items where id in (${ids.map(() => "?").join(",")}) and ${scope}` : ""}`,
        ...items.map(i => i.id), ...params, ...(ids.length ? [...ids, ...params] : []));
      const under = new Map<string, number>();
      const parents = discovery.also ? new Set<string>() : null;
      for (const r of rows) {
        if (r.n === null) parents?.add(r.id);
        else under.set(r.id, r.n);
      }
      if (a.parent && parents && !parents.has(a.parent)) return "没有符合条件的事项。";
      const tree = (i: { parentId: string | null; id: string }) => `${i.parentId && (!parents || parents.has(i.parentId)) ? ` 上层 ${i.parentId}` : ""}${under.get(i.id) ? ` 下面 ${under.get(i.id)} 件在办` : ""}`;
      const entries = await seqMap(items, async item => ({
        item,
        events: a.with_timeline ? (await itemEvents(ctx.app, item.id)).filter(e => !asOf || e.at <= asOf).slice(-6) : [],
      }));
      const visible = await itemReferences(ctx, items.map(i => [i.title, i.detail, i.waitingOn]), entries.flatMap(e => e.events));
      return (await seqMap(entries, async ({ item: i, events }) => {
        const title = visible.text(i.title), detail = visible.text(i.detail);
        const head = `- ${i.id} [${i.kind}/${i.status}] ${title}${tree(i)}${i.dueAt ? ` 截止 ${i.dueAt}` : ""}${i.remindAt ? ` 提醒 ${i.remindAt}` : ""}${i.waitingOn ? ` 等待 ${visible.text(i.waitingOn)}` : ""}（空间 ${i.spaceId}；${(!ctx.writable || ctx.writable.includes(i.spaceId)) && await canWrite(ctx.app, ctx.userId, i.spaceId) ? "可写" : `只读：用 ${ctx.tools?.has("record_findings") ? "record_findings 带 item_id" : "propose_item_update"} 路由，勿挂到其他事项`}）${detail ? "\n  " + truncate(detail, 200) : ""}`;
        if (!a.with_timeline) return head;
        return head + "\n" + events.map(visible.event).map(e => `    · ${localStamp(e.at, ctx.app.config.timezone)} ${e.actor}: ${truncate(e.text, 160)} [事件 ${e.id}] ${e.sourceRefs.join(" ")}`).join("\n");
      })).join("\n");
    },
  });
}
