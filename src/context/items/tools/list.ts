import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { ITEM_KINDS, listItems, itemEvents } from "../store.ts";
import { itemScope } from "../access.ts";
import { canWrite } from "../../../core/users.ts";
import { all } from "../../../core/db.ts";
import { truncate, localStamp } from "../../../core/util.ts";
import { spacesFor } from "../../../kernel/tools/turn.ts";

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
      const discovery = await itemScope(ctx.app, ctx.userId, (a.space === "*" && ctx.itemDiscoverySpaces !== undefined ? ctx.itemDiscoverySpaces : await spacesFor(ctx, a.space)) ?? null);
      // A replay arm: items that did not exist yet are left out, and so is their later progress.
      const asOf = ctx.view?.asOf;
      const items = (await listItems(ctx.app, { status: a.status ?? "active", kind: a.kind, q: a.query, ...discovery, userId: ctx.userId, limit: 100, parentId: a.parent, openClasses: true })).filter((i) => !asOf || i.createdAt <= asOf);
      if (!items.length) return "没有符合条件的事项。";
      const under = new Map((await all<{ parent_id: string; n: number }>(ctx.app.db, `select parent_id, count(*) n from items where parent_id in (${items.map(() => "?").join(",")}) and (? is null or space_id in (select value from json_each(?))) and status not in ('done','cancelled','expired','candidate') group by parent_id`, ...items.map((i) => i.id), JSON.stringify(discovery.spaceIds) ?? null, JSON.stringify(discovery.spaceIds) ?? null)).map((r) => [r.parent_id, r.n]));
      const tree = (i: { parentId: string | null; id: string }) => `${i.parentId ? ` 上层 ${i.parentId}` : ""}${under.get(i.id) ? ` 下面 ${under.get(i.id)} 件在办` : ""}`;
      return (await seqMap(items, async (i) => {
          const head = `- ${i.id} [${i.kind}/${i.status}] ${i.title}${tree(i)}${i.dueAt ? ` 截止 ${i.dueAt}` : ""}${i.remindAt ? ` 提醒 ${i.remindAt}` : ""}${i.waitingOn ? ` 等待 ${i.waitingOn}` : ""}（空间 ${i.spaceId}；${(!ctx.writable || ctx.writable.includes(i.spaceId)) && await canWrite(ctx.app, ctx.userId, i.spaceId) ? "可写" : `只读：用 ${ctx.tools?.has("record_findings") ? "record_findings 带 item_id" : "propose_item_update"} 路由，勿挂到其他事项`}）${i.detail ? "\n  " + truncate(i.detail, 200) : ""}`;
          if (!a.with_timeline) return head;
          return head + "\n" + (await itemEvents(ctx.app, i.id)).filter((e) => !asOf || e.at <= asOf).slice(-6).map((e) => `    · ${localStamp(e.at, ctx.app.config.timezone)} ${e.actor}: ${truncate(e.text, 160)} [事件 ${e.id}] ${e.sourceRefs.join(" ")}`).join("\n");
        }))
        .join("\n");
    },
  });
}
