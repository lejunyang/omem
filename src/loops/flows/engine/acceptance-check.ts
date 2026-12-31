import type { App } from "../../../core/app.ts";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import { getAsk } from "../../../kernel/asks/asks.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { isClosed, type Item } from "../../../context/items/store.ts";
import type { FlowStage } from "../definitions.ts";
import { assigneeFor, type Assignee } from "../people.ts";
import { itemActionAllowed } from "../requests/policy.ts";
import { getStage, itemFlow, itemStages, type ItemFlow, type StageRow } from "../store.ts";
import { definition } from "./state.ts";
import { unmetNeed } from "../prerequisites.ts";

export const stale = () => new HttpError(409, "本轮交付、验收人或依据已变化，请重新核实并指派");

/** Restrict a decision to this attempt and its transitive prerequisites. Unrelated work may continue. */
export async function snapshot(app: App, item: Item, f: ItemFlow, d: FlowStage) {
  const needs = new Set(d.needs);
  for (const id of needs) for (const parent of definition(f, id).needs) needs.add(parent);
  const rows = await itemStages(app, item.id);
  if (unmetNeed(f.definition.stages, d.needs, rows)) throw stale();
  const upstream = rows.filter(s => needs.has(s.id)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const makers = new Set([item.userId]);
  for (const r of upstream) if (r.by?.startsWith("person:") && !definition(f, r.id).acceptance) makers.add(r.by.slice(7));
  const basis = sha256(stableJson({ id: item.id, space: item.spaceId, owner: item.userId, title: item.title,
    scope: item.detail, due: item.dueAt, refs: item.sourceRefs, flow: f.id, start: f.startedAt, round: f.round, stage: d,
    upstream: upstream.map(({ id, state, attempt, round, doneAt, by, evidence, note }) => ({ id, state, attempt, round, doneAt, by, evidence, note })) }));
  return { basis, makers };
}

/** A late receipt cannot describe the preceding version after the assignment or scope changes. */
export async function currentDecision(app: App, item: Item, stageId: string, decision: string) {
  const f = await itemFlow(app, item.id);
  const d = f?.definition.stages.find(stage => stage.id === stageId);
  if (!d?.acceptance || !f) return false;
  const row = await getStage(app, item.id, d.id);
  const a = row.control.acceptance;
  if (!a || row.round !== f.round || a.decision !== decision) return false;
  try { return a.basis === (await snapshot(app, item, f, d)).basis; }
  catch (e) { if (e instanceof HttpError) return false; throw e; }
}

export async function independent(app: App, item: Item, user: string, makers: Set<string>): Promise<Assignee> {
  const who = await assigneeFor(app, user, item);
  if (makers.has(who.id)) throw new HttpError(409, "独立验收人不能是事项主人或本次上游工作承担人");
  if (!await can(app, who.id, "flows.view", item.spaceId)) throw new HttpError(403, "验收人需要查看本次流程的权限");
  return who;
}

export async function stillAvailable(app: App, item: Item, s: StageRow, makers: Set<string>) {
  const a = s.control.acceptance;
  if (!a || !s.askId) return false;
  const ask = await getAsk(app, s.askId);
  if (ask.status !== "pending" || ask.userId !== (a.status === "assign" ? item.userId : a.reviewer)) return false;
  if (a.status === "assign") return true;
  if (!a.reviewer || a.reviewer !== s.assignee) return false;
  try { return (await independent(app, item, a.reviewer, makers)).id === a.reviewer; }
  catch (e) { if (e instanceof HttpError) return false; throw e; }
}

/** Read the same basis as the decision path, even before the next engine pass invalidates an old card. */
export async function checkedAcceptance(app: App, item: Item, flow: ItemFlow, d: FlowStage, row?: StageRow) {
  const a = row?.control.acceptance;
  if (flow.endedAt && !a?.decision) return { status: "stopped" };
  if (!a || !row) return { status: "pending" };
  try {
    const snap = await snapshot(app, item, flow, d);
    if (a.basis !== snap.basis || row.round !== flow.round) return { status: "stale" };
    if (a.decision) return { status: a.status, record: a };
    if (row.state !== "doing" || isClosed(item.status) || !await itemAccess(app, item.userId, item, "flow") ||
        !await itemActionAllowed(app, item) || !await stillAvailable(app, item, row, snap.makers)) return { status: "stale" };
    return { status: a.status, record: a };
  } catch (e) {
    if (e instanceof HttpError) return { status: "stale" };
    throw e;
  }
}
