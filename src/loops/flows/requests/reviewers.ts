import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, dbTurn } from "../../../core/db.ts";
import { seqEvery } from "../../../core/seq.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, now } from "../../../core/util.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { findItem, isClosed, type Item } from "../../../context/items/store.ts";
import { itemPermit, visiblePermit } from "../../../context/items/tracking/pmo.ts";
import { roleHolder } from "../../../context/items/tracking/roles.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { readObjects } from "../../../kernel/modules/context-reads.ts";
import { consumerActive } from "../../../kernel/modules/context-state.ts";
import type { FlowStage } from "../definitions.ts";
import { independent, snapshot } from "../engine/acceptance-check.ts";
import { displayName } from "../people.ts";
import { itemFlow, type ItemFlow } from "../store.ts";
import { requesterOf } from "./draft.ts";

const id = z.string().regex(/^[\w-]{1,140}$/);
export const reviewerQuery = z.strictObject({
  item: id, stage: id.optional(), history: z.boolean().optional(),
});
type Query = z.infer<typeof reviewerQuery>;
type Scope = {
  app: App; readers: readonly string[]; spaces: readonly string[] | null;
  turn?: { space?: string; conversation: string; group: boolean };
};
type Target = { item: Item; conversation: string; flow: ItemFlow; stage: FlowStage };
type Person = { id: string; name: string };
type Eligible = (user: string) => Promise<Person | undefined>;
const unavailable = () => new HttpError(404, "没有可核对的团队验收，请检查受理话题、流程阶段和读取范围");

async function target({ app, readers, spaces, turn }: Scope, q: Query): Promise<Target> {
  const item = await findItem(app, q.item);
  if (!item || item.visibility || closedClassOf("items", item) || spaces && !spaces.includes(item.spaceId) ||
      turn?.space && turn.space !== item.spaceId || !readers.length || !consumerActive("flow-requests") ||
      !await seqEvery(readers, async user => activeUser(await findUser(app, user)) &&
        await can(app, user, "flows.view", item.spaceId) && await itemAccess(app, user, item, "read"))) throw unavailable();
  const permit = await visiblePermit(app, item.id, item.spaceId, readers, turn);
  if (!permit || !await requesterOf(app, item.id)) throw unavailable();
  const flow = await itemFlow(app, item.id);
  const stages = flow?.definition.stages.filter(d => d.acceptance && (!q.stage || d.id === q.stage));
  if (!flow || !stages?.length) throw unavailable();
  if (stages.length > 1) throw new HttpError(400, "有多处独立验收，请用 stage 指定阶段编号");
  return { item, conversation: permit.conversationId, flow, stage: stages[0] };
}

async function read(scope: Scope, space: string, item: string, stage: string) {
  const [result] = await readObjects({ app: scope.app, readers: scope.readers, spaces: [space], via: { consumer: "flow-requests" } },
    [{ kind: "flows", where: { ref: "item:" + item }, key: stage, fields: ["acceptance", "reviewer", "deliverable"] }]);
  const value = (name: string) => result.records[0]?.values.find(v => v.key === stage && v.field === name);
  const a = value("acceptance"), reviewer = value("reviewer");
  if (!a || typeof a.value !== "string") return;
  return { status: a.value, evidence: a.evidence, asOf: a.asOf, confirmedBy: a.confirmedBy,
    user: typeof reviewer?.value === "string" ? reviewer.value : undefined, assignedBy: reviewer?.confirmedBy,
    version: value("deliverable")?.value };
}

/** A recently answered independent review is a lead. The signed result stays on its own version. */
async function recent(scope: Scope, t: Target, eligible: Eligible, at: string) {
  const { app } = scope, { item, flow, conversation, stage } = t;
  const since = new Date(Date.parse(at) - 90 * 86400000).toISOString();
  const rows = await all<{ id: string }>(app.db, `select i.id from item_stages s join item_flows f on f.item_id=s.item_id
     join items i on i.id=f.item_id where i.space_id=? and f.flow_id=? and s.stage_id=? and i.id<>?
     and s.round=f.round and s.state in ('done','blocked') and s.since>=?
     order by s.since desc,i.id`, item.spaceId, flow.id, stage.id, item.id, since);
  const leads = [];
  for (const { id } of rows) {
    const permit = await itemPermit(app, id);
    if (permit?.conversationId !== conversation || permit.spaceId !== item.spaceId) continue;
    const other = await findItem(app, id);
    if (!other || other.visibility || other.parentId !== item.parentId || ["cancelled", "expired"].includes(other.status) ||
        !await requesterOf(app, id)) continue;
    const r = await read(scope, item.spaceId, id, stage.id);
    if (!r?.user || !r.asOf || r.asOf < since || r.asOf > at || r.confirmedBy !== r.user ||
        !["passed", "failed"].includes(r.status)) continue;
    const previous = (await itemFlow(app, id))?.definition.stages.find(s => s.id === stage.id);
    if (!previous?.acceptance || previous.name !== stage.name || previous.acceptance.role !== stage.acceptance?.role) continue;
    const person = await eligible(r.user);
    if (person) leads.push({ person, item: id, title: other.title, evidence: r.evidence, at: r.asOf, outcome: r.status });
    if (leads.length === 5) break;
  }
  return leads;
}

export async function reviewers(scope: Scope, q: Query) {
  return dbTurn(async () => {
    const { app } = scope, at = now();
    const t = await target(scope, q);
    const { item, flow, stage } = t;
    const result = await read(scope, item.spaceId, item.id, stage.id);
    if (!result) throw unavailable();
    const { user, ...record } = result;
    const current = { ...record, person: user ? { id: user, name: await displayName(app, user) } : undefined,
      assignedByName: record.assignedBy ? await displayName(app, record.assignedBy) : undefined };
    const base = { at, item: item.id, title: item.title, round: flow.round, stage: stage.id, label: stage.name, current };
    if (result.status === "stale") return { ...base, next: "原指派或交付依据已变化，先核实本次版本和权限。" };
    if (flow.endedAt || isClosed(item.status) || ["passed", "failed", "stopped"].includes(result.status))
      return { ...base, next: "保留本轮记录。换版需重新指派和验收，业务验收不能代替发布决定。" };
    const snap = await snapshot(app, item, flow, stage).catch(e => {
      if (!(e instanceof HttpError)) throw e;
    });
    if (!snap) return { ...base, next: "上游还没交付，等本次交付范围明确再核实独立人选。" };
    const eligible: Eligible = async user => {
      try {
        const who = await independent(app, item, user, snap.makers);
        if (who.id === user) return { id: who.id, name: who.name };
      } catch (e) { if (!(e instanceof HttpError)) throw e; }
    };
    const role = stage.acceptance!.role;
    const holder = role ? await roleHolder(app, item.spaceId, role, new Date(at)) : undefined;
    const rotation = holder && { role, label: holder.label, person: holder.userId ? await eligible(holder.userId) : undefined };
    const history = q.history ? await recent(scope, t, eligible, at) : undefined;
    const next = current.person ? "沿用本轮指派。排班或代班变化不会转交这件事。"
      : rotation?.person ? "请事项主人核对本次人选和交付版本，未指派前无人能代为验收。"
      : history?.length ? "仅有以往验收记录，请事项主人确认本次是否仍由其中一人验收。"
      : "还没有可核实的人选，请事项主人指定独立验收人和交付版本。";
    return { ...base, rotation, history, next };
  });
}
