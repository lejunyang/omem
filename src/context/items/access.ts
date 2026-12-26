import { seqFlatMap } from "../../core/seq.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import type { App } from "../../core/app.ts";
import { OWNER, scopeFor } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { leadsLine, mayFollow, sharedLine } from "./members/people.ts";
import { getItem, type Item } from "./store.ts";

export async function itemScope(app: App, userId: string, spaces: string[] | null = null) {
  const access = await capabilityAccess(app, userId);
  const requested = await scopeFor(app, userId, spaces);
  const readable = access.range("items.view", true);
  const spaceIds = requested ? requested.filter(id => !readable || readable.includes(id)) : readable;
  return { viewer: userId, userId: userId === OWNER ? undefined : userId, spaceIds: spaceIds ?? undefined, sharedSpaces: access.range("items.view") ?? undefined };
}

type Mode = "read" | "write" | "operate" | "flow";
export async function itemAccess(app: App, userId: string, item: Pick<Item, "userId" | "spaceId" | "visibility">, mode: Mode, access?: Awaited<ReturnType<typeof capabilityAccess>>) {
  const cap = { read: "items.view", write: "items.edit", operate: "items.operate", flow: "flows.operate" } as const;
  return can(app, userId, cap[mode], item, access);
}
/** 线的页面上改线、定线的事：共同的线的代理负责人按主人算（members/people.ts leadsLine）。别处照旧用 itemAccess，按各人自己的权限。 */
export async function lineAccess(app: App, userId: string, item: Pick<Item, "id" | "userId" | "spaceId">, mode: "write" | "operate") {
  return itemAccess(app, userId, await leadsLine(app, item, userId) ? { spaceId: item.spaceId, userId } : item, mode);
}

export async function requireItem(app: App, id: string, userId: string, mode: Mode) {
  const item = await getItem(app, id);
  if (!await itemAccess(app, userId, item, mode)) {
    if (mode === "read") throw new HttpError(404, "事项不存在");
    throw new HttpError(403, "不能修改他人或不可写空间的事项");
  }
  return item;
}

export async function requireLine(app: App, id: string, userId: string, mode: "write" | "operate") {
  const item = await getItem(app, id);
  if (!await lineAccess(app, userId, item, mode)) throw new HttpError(403, "不能修改他人或不可写空间的事项");
  return item;
}

/**
 * Moving a child writes an event to the old and new parent's timelines. A shared line (items/people.ts)
 * takes the items of anyone who may be on it, and lets them take theirs off again, without their writing it.
 */
export async function writableParents(app: App, userId: string, before: string | null, after: string | null | undefined) {
  if (after === undefined || before === after) return [];
  return seqFlatMap([before, after], async id => {
    if (!id) return [];
    const line = await sharedLine(app, id);
    if (line && await mayFollow(app, userId, line)) return [];
    return [await requireItem(app, id, userId, "write")];
  });
}
