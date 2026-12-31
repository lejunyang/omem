/** Wiki 中只展示已有记录的入口，各模块仍负责可见性、状态和更新。 */
import { seqMap } from "../../../core/seq.ts";
import { recordHref } from "../../shared/addresses/record.ts";
import { readableSourceHref } from "../../shared/addresses/resolve.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { requirePerm } from "../../../kernel/identity/permissions.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";

export const directoryKind = z.enum(["definitions", "people", "lines"]);

export async function directoryRows(app: App, user: string, space: string, kind: z.infer<typeof directoryKind>) {
  await requirePerm(app, user, "wiki.view", space);
  if (!contextActive(kind) || !contextActive(kind === "lines" ? "items" : "sources"))
    throw new HttpError(404, "这个目录未启用");
  if (kind === "lines") {
    await requirePerm(app, user, "items.view", space);
    const { itemScope } = await import("../../items/access.ts");
    const { listItems } = await import("../../items/store.ts");
    const rows = await listItems(app, { ...await itemScope(app, user, [space]), spaceId: space,
      kind: "line", status: "active", openClasses: true, limit: Number.MAX_SAFE_INTEGER });
    return rows.map(({ id, title, status, updatedAt }) => ({ id, title, status, updatedAt, href: recordHref(space, "lines", title, id) }));
  }
  await requirePerm(app, user, "sources.view", space);
  if (kind === "people") {
    const { spaceProfiles } = await import("../../sources/profiles.ts");
    return spaceProfiles(app, user, space);
  }
  await requirePerm(app, user, "metrics.view", space);
  const { listDefinitions } = await import("../../metrics/definitions.ts");
  const rows = await listDefinitions(app, [space], user);
  return seqMap(rows.filter(d => !d.restricted), async d => ({
    href: await readableSourceHref(app, d.id, user),
    id: d.id, title: d.object, system: d.system, table: d.table?.name, aliases: d.aliases,
    confirmed: d.lastConfirmed, pending: d.unsettled.length, layout: d.layout,
  }));
}
