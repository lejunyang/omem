import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { nameForOthers } from "../../../core/users.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { readObjects } from "../../../kernel/modules/context-reads.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { itemAccess } from "../access.ts";
import { toItem, type ItemRow } from "../store.ts";
import { tierView, type Graded } from "./classify.ts";
import type { OverviewRow } from "./overview.ts";
import { visiblePermit } from "./pmo.ts";
import type { Levels } from "./tiers.ts";

export const RECENT = 7 * 86_400_000;
export type RequestSummary = {
  acceptedAt: string;
  inspectionVersion?: string;
  reviews: { id: string; stage: string; status: string; reviewer: { id: string; name: string } | null }[];
  current: { id: string; name: string; state: string; assignee: { id: string; name: string } | null }[];
  round?: number;
};
type RequestRow = ItemRow & Graded & { accepted_at: string; space_name: string };

/** No inference from the title, tier or an external id. A request must have actually been accepted. */
export async function accepted(app: App, reader: string, space = "", at = Date.now()) {
  const result: RequestRow[] = [];
  if (!contextActive("items")) return result;
  const access = await capabilityAccess(app, reader);
  const rows = await all<RequestRow>(app.db, `select i.*,s.name space_name,e.accepted_at from items i
    join (select item_id,min(at) accepted_at from item_events where kind='request' group by item_id) e on e.item_id=i.id
    join spaces s on s.id=i.space_id and s.kind not in ('personal','worktree')
    where (?='' or i.space_id=?) and i.status not in ('candidate','cancelled','expired') and (i.status<>'done' or i.closed_at>?)
    order by e.accepted_at desc,i.id`, space, space, new Date(at - RECENT).toISOString());
  const visible = new Map<string, boolean>();
  for (const r of rows) {
    if (!visible.has(r.space_id)) visible.set(r.space_id, await can(app, reader, "space.read", r.space_id, access));
    if (visible.get(r.space_id) && !closedClassOf("items", r) && await itemAccess(app, reader, toItem(r), "read", access)) result.push(r);
  }
  return result;
}

async function summary(app: App, reader: string, r: RequestRow): Promise<RequestSummary> {
  const request: RequestSummary = { acceptedAt: r.accepted_at, current: [], reviews: [] };
  const [flow] = await readObjects({ app, readers: [reader], spaces: [r.space_id], via: { consumer: "tracking" } },
    [{ kind: "flows", where: { ref: "item:" + r.id } }]);
  const record = flow.records[0];
  if (!record) return request;
  const { values } = record;
  const round = values.find(v => v.field === "round")?.value;
  if (typeof round === "number") request.round = round;
  for (const stage of values) {
    if (!stage.key || typeof stage.value !== "string") continue;
    const at = (field: string) => values.find(v => v.field === field && v.key === stage.key)?.value;
    if (stage.field === "acceptance") {
      const id = at("reviewer");
      request.reviews.push({ id: stage.key, stage: String(at("stage") ?? stage.key), status: stage.value,
        reviewer: typeof id === "string" ? { id, name: await nameForOthers(app, id) } : null });
    }
    if (stage.field !== "state" || !["doing", "blocked", "gated", "stale"].includes(stage.value)) continue;
    const id = at("assignee");
    request.current.push({ id: stage.key, name: String(at("stage") ?? stage.key), state: stage.value,
      assignee: typeof id === "string" ? { id, name: await nameForOthers(app, id) } : null });
  }
  if (request.reviews.length && r.visibility === "space" && await visiblePermit(app, r.id, r.space_id, [reader])) request.inspectionVersion = record.revision;
  return request;
}

/** Enrich a real ticket if present. Keep ticket-less requests out of provider counters and outbound queues. */
export async function includeRequests(app: App, space: string, reader: string, rows: OverviewRow[], levels: Levels, at: number, column: string) {
  const indexed = new Map(rows.map(r => [r.item.id, r]));
  const local = await seqMap(await accepted(app, reader, space, at), async r => {
    const request = await summary(app, reader, r);
    const prior = indexed.get(r.id);
    if (prior) {
      if (prior.item.canOpen) prior.request = request;
      return [];
    }
    const item = toItem(r);
    const row: OverviewRow = {
      item: { id: r.id, title: item.title, status: item.status, dueAt: item.dueAt, parentId: item.parentId, canOpen: true,
        canEdit: await itemAccess(app, reader, item, "write") },
      owner: { id: item.userId, name: await nameForOthers(app, item.userId) }, unmatchedOwner: null, tier: await tierView(app, r, levels),
      request, objects: [], stages: [], columns: [column], signals: [], readAt: null, unreadable: false,
    };
    return [row];
  });
  const only = local.flat();
  rows.unshift(...only);
  return only.length;
}
