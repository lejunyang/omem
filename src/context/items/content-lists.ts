/** 栏目里现查的事项、工作线和需求点（kernel/modules/content-lists.ts）。 */
import { seqMap } from "../../core/seq.ts";
import { zonedParts } from "../../core/util.ts";
import { spacesWithCapabilityFor } from "../../kernel/identity/visibility/readers.ts";
import { changedSince, registerContentList, titleMatcher, type ContentList } from "../../kernel/modules/content-lists.ts";
import { recordHref } from "../shared/addresses/record.ts";
import { itemScope } from "./access.ts";
import { kindLabel } from "./changes/expiry.ts";
import { isClosed, listItems, type Item } from "./store.ts";
import { REQ_KIND_LABEL, reqStatuses, reqTree } from "./work/requirements.ts";

type Input = Parameters<ContentList["list"]>[0];

/** 一个空间里几个读者都看得到的事项。有人整个空间都看不了的是 null。 */
async function seen({ app, readers, space, where }: Input, kind: "line" | undefined, status: string) {
  const scopes = await seqMap(readers, r => itemScope(app, r, [space]));
  if (!scopes.length || scopes.length > 2 || scopes.some(s => s.spaceIds && !s.spaceIds.includes(space))) return null;
  const matches = titleMatcher(where), since = changedSince(where);
  return (await listItems(app, { ...scopes[0], also: scopes[1], spaceId: space, kind, status, openClasses: true, limit: Number.MAX_SAFE_INTEGER }))
    .filter(i => (kind || i.kind !== "line") && i.updatedAt >= since && matches(i.title));
}

const ITEM: Record<string, string> = { 进行中: "open", 等待中: "waiting", 先放着: "snoozed", 完成: "done", 取消: "cancelled", 过期: "expired" };
const LINE: Record<string, (i: Item) => boolean> = {
  进行中: i => !isClosed(i.status) && i.phase !== "watching", 观察中: i => !isClosed(i.status) && i.phase === "watching", 已结束: i => isClosed(i.status),
};
const named = (labels: Record<string, string>) => Object.fromEntries(Object.entries(labels).map(([label, id]) => [id, label]));
const itemStatus = named(ITEM);
const REQ: Record<string, string> = { 已实现: "done", 部分实现: "partial", 没实现: "missing" };
const reqStatus = named(REQ), UNSEEN = "没评审过";

export function registerItemContents() {
  registerContentList("items", {
    label: "事项", tools: ["list_items", "read_item"], statuses: Object.keys(ITEM),
    async list(input) {
      const rows = await seen(input, undefined, input.where.status ? ITEM[input.where.status] : "active");
      return rows && { rows: rows.slice(0, input.limit).map(i => ({
        ref: "item:" + i.id, title: i.title, status: itemStatus[i.status], updatedAt: i.updatedAt,
        // 普通事项的类别叫“待办”，和“进行中”放在一起看着矛盾。
        note: [i.kind !== "todo" && kindLabel[i.kind], i.dueAt && `截止 ${zonedParts(i.dueAt, input.app.config.timezone).date}`].filter(Boolean).join("，"),
      })) };
    },
  });
  registerContentList("lines", {
    label: "工作线", tools: ["list_items", "read_item"], statuses: Object.keys(LINE), tree: { folder: "~lines", title: "进行中的工作线" },
    async list(input) {
      const rows = await seen(input, "line", input.where.status === "已结束" ? "all" : "active");
      const status = (i: Item) => Object.keys(LINE).find(label => LINE[label](i))!;
      return rows && { rows: rows.filter(i => i.status !== "candidate" && (!input.where.status || status(i) === input.where.status)).slice(0, input.limit)
        .map(i => ({ ref: "item:" + i.id, title: i.title, status: status(i), updatedAt: i.updatedAt, href: recordHref(input.space, "lines", i.title, i.id) })) };
    },
  });
  registerContentList("requirements", {
    label: "需求点", tools: ["req_tree", "req_read"], statuses: [...Object.keys(REQ), UNSEEN],
    async list({ app, readers, space, where, limit }) {
      const allowed = await spacesWithCapabilityFor(app, readers, "requirements.view");
      if (allowed && !allowed.includes(space)) return null;
      const matches = titleMatcher(where), since = changedSince(where);
      const nodes = (await reqTree(app, space, { tests: false })).filter(n => n.updatedAt >= since && matches(n.title));
      const states = await reqStatuses(app, nodes.map(n => n.id)), status = (id: string) => reqStatus[states.get(id)?.status ?? ""] ?? UNSEEN;
      return { rows: nodes.filter(n => !where.status || status(n.id) === where.status).slice(0, limit)
        .map(n => ({ ref: "req:" + n.id, title: n.title, status: status(n.id), note: [REQ_KIND_LABEL[n.kind], !n.confirmed && "待确认"].filter(Boolean).join("，"), updatedAt: n.updatedAt })) };
    },
  });
}
