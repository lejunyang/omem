import { all } from "../../core/db.ts";
import { classify, contextClassPorts } from "../../kernel/modules/context-classes.ts";
import { registerSearchKind } from "../search/rows/kinds.ts";
import { snippet } from "../search/snippet.ts";
import { recordHref, recordLabel } from "../shared/addresses/record.ts";
import { erasing } from "../shared/erased.ts";
import { itemScope } from "./access.ts";
import { isClosed, type Item, listItems } from "./store.ts";

/** 还没被本人留下的候选、仅私下的、正在删的都不收。 */
const INDEXED = `status <> 'candidate' and visibility <> 'private' and not ${erasing("item", "items.id")}`;

type ItemRow = { id: string; space_id: string; kind: string; title: string; detail: string; waiting_on: string | null; status: string; updated_at: string };
/** 说明只贴了一个链接时，去掉链接只剩一个“…”，当作没写。 */
const about = (i: { detail: string; waitingOn: string | null }) => [i.detail, i.waitingOn].map(t => recordLabel(t ?? "")).filter(t => /[^…\s]/.test(t)).join("\n");

/** 说明里常带着别处的链接，链接的文字和地址这个读者不一定看得到，收和显示都先去掉（recordLabel）。 */
registerSearchKind({
  kind: "items",
  classes: () => contextClassPorts("items").map(p => p.kind),
  versions: `select id, '1:' || status || ':' || space_id || ':' || updated_at version from items where ${INDEXED}`,
  type: "item", label: "事项", meaning: "事项语义", usual: { max: 1 },
  items: async (app, ids) => (await all<ItemRow>(app.db, `select id,space_id,kind,title,detail,waiting_on,status,updated_at from items
    where ${INDEXED} and id in (select value from json_each(?))`, JSON.stringify(ids))).map(i => ({
    id: i.id, kind: classify("items", i)[0] ?? "items", spaceId: i.space_id, live: !isClosed(i.status), at: i.updated_at, title: recordLabel(i.title),
    rows: [{ part: "body" as const, text: about({ detail: i.detail, waitingOn: i.waiting_on }) }],
  })),
  open: async (app, found, { query, keepWholeRefs, history, readers }) => {
    const ids = JSON.stringify([...found.keys()]);
    const kept = new Set((await all<{ id: string }>(app.db, `select id from items where ${INDEXED} and id in (select value from json_each(?))`, ids)).map(r => r.id));
    let seen: Map<string, Item> | undefined;
    for (const reader of readers) {
      const mine = await listItems(app, { ...await itemScope(app, reader), ids: [...seen?.keys() ?? kept], status: history ? "all" : "active", openClasses: true, limit: kept.size });
      seen = new Map(mine.map(i => [i.id, i]));
    }
    return new Map([...seen ?? []].map(([id, i]) => [id, {
      type: "item", id, spaceId: i.spaceId, title: recordLabel(i.title), path: "", status: i.status, at: i.updatedAt,
      ...(i.kind === "line" ? { uri: recordHref(i.spaceId, "lines", i.title, id) } : {}), snippet: snippet(about(i), query, 360, keepWholeRefs),
    }]));
  },
});
