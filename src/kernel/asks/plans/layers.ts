import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { audit, can } from "../../identity/permissions.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { DecisionPlan } from "../decision-plan.ts";

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    decisionPlan: {
      plan: DecisionPlan;
      chatIds(app: App, sourceIds: string[]): string[];
      resolveChat(app: App, chat: string, userId: string, spaces: string[] | null): string;
    };
  }
}

export function planSource(task: string) {
  const source = extensions("decisionPlan").find(s => s.plan.task === task);
  if (!source) throw new HttpError(400, "找不到这个任务的判断方案");
  return source;
}

/** 归档分走的材料还在运行输入里，只有本批留下的材料保留了档位。 */
export function batchChats(app: App, task: string, input: string) {
  const { sourceIds, readingTiers } = JSON.parse(input) as { sourceIds: string[]; readingTiers?: Record<string, unknown> };
  return planSource(task).chatIds(app, sourceIds.filter(id => !readingTiers || Object.hasOwn(readingTiers, id)));
}

const id = z.string().trim().min(1);
const question = z.strictObject({ id, instructions: z.string().trim().min(1).max(200), weight: z.number().optional() });
export const patchSchema = z.strictObject({
  add: z.array(question).optional(),
  disable: z.array(id).optional(),
  edit: z.array(question.partial({ instructions: true })).optional(),
  combine: z.strictObject({ mode: z.enum(["any", "all", "score"]).optional(), threshold: z.number().optional() }).optional(),
  context: z.record(id, z.number().int().nonnegative()).optional(),
  locked: z.array(id).optional(),
});

type Patch = z.infer<typeof patchSchema>;
export type Target = { task: string; scope: "global" | "chat" | "member"; scope_id: string };
export type PlanChange = Target & { patch: Patch; reason: string };
type Layer = PlanChange & {
  id: string; by: "agent" | "user" | "proposal"; by_user: string; created_at: string; replaces: string | null;
};
type Row = Omit<Layer, "patch"> & { patch: string };
const layer = (row: Row): Layer => ({ ...row, patch: JSON.parse(row.patch) });

/** 上层后来锁题时，已有的个人停用设置也要让位。 */
export function overlayDecisionPlan(base: DecisionPlan, layers: Pick<Layer, "scope" | "patch">[]) {
  let plan = base;
  const locked = new Set<string>();
  for (const { scope, patch } of layers) {
    for (const key of patch.locked ?? []) locked.add(key);
    const questions = plan.questions
      .filter(q => !patch.disable?.includes(q.id) || scope === "member" && locked.has(q.id))
      .map(q => ({ ...q, ...patch.edit?.find(e => e.id === q.id) }));
    for (const q of patch.add ?? []) questions.push({ ...q, type: "yesno" });
    plan = { ...plan, questions, context: { ...plan.context, ...patch.context }, combine: { ...plan.combine, ...patch.combine } };
  }
  return { plan, locked: [...locked] };
}

export function effectiveDecisionPlan(app: App, base: DecisionPlan, userId: string, chatId?: string) {
  const memberId = can(app, userId, "settings.manage") ? null : userId;
  const layers = all<Row>(app.db, `select * from decision_plan_layers where task=? and status='active'
    and (scope='global' or (scope='chat' and scope_id=?) or (scope='member' and scope_id=?))
    order by case scope when 'global' then 1 when 'chat' then 2 else 3 end`, base.task, chatId ?? null, memberId).map(layer);
  return { ...overlayDecisionPlan(base, layers), layers };
}

/** 每版只存这一层的累积改动。改自加题就改 add 里的原题，停用它就从 add 去掉。 */
function mergePatch(old: Patch, change: Patch): Patch {
  const merged = { ...old, ...change };
  const add = [...(old.add ?? []), ...(change.add ?? [])];
  const edit = new Map(old.edit?.map(e => [e.id, e]));
  const disable = new Set(old.disable);
  for (const e of change.edit ?? []) {
    const i = add.findIndex(q => q.id === e.id);
    if (i >= 0) add[i] = { ...add[i], ...e };
    else edit.set(e.id, { ...edit.get(e.id), ...e });
  }
  for (const key of change.disable ?? []) {
    const i = add.findIndex(q => q.id === key);
    if (i >= 0) add.splice(i, 1);
    else disable.add(key);
    edit.delete(key);
  }
  if (merged.add) merged.add = add;
  if (merged.edit) merged.edit = [...edit.values()];
  if (merged.disable) merged.disable = [...disable];
  if (change.combine) merged.combine = { ...old.combine, ...change.combine };
  if (change.context) merged.context = { ...old.context, ...change.context };
  return merged;
}

function checkPlan(plan: DecisionPlan) {
  const count = plan.questions.length;
  if (!count) throw new HttpError(400, "判断方案至少保留一道题");
  if (count > 8) throw new HttpError(400, "判断方案最多 8 道题");
  if (new Set(plan.questions.map(q => q.id)).size !== count) throw new HttpError(400, "判断方案的题 id 重复");
  if (Object.values(plan.context).reduce((sum, n) => sum + n, 0) > 4000) throw new HttpError(400, "背景上限合计不能超过 4000 字");
}

const sameLayer = (a: Target, b: Target) => a.scope === b.scope && a.scope_id === b.scope_id;

/** 保存时检查这次修改影响的组合，例如已有成员加了题，再加群题也要满足八题上限。 */
function checkCombinations(app: App, target: Target) {
  const base = planSource(target.task).plan;
  const layers = all<Row>(app.db, "select * from decision_plan_layers where task=? and status='active'", target.task).map(layer);
  const global = layers.filter(l => l.scope === "global");
  const chats = layers.filter(l => l.scope === "chat");
  const members = layers.filter(l => l.scope === "member");
  for (const chat of [undefined, ...chats]) {
    if (target.scope === "chat" && chat?.scope_id !== target.scope_id) continue;
    const before = chat ? [...global, chat] : global;
    if (target.scope !== "member") checkPlan(overlayDecisionPlan(base, before).plan);
    for (const member of members) {
      if (target.scope !== "member" || sameLayer(target, member)) checkPlan(overlayDecisionPlan(base, [...before, member]).plan);
    }
  }
}

export function preparePlanChange(app: App, change: Omit<PlanChange, "reason">, spaces: string[] | null) {
  const { task, scope, patch } = change;
  const source = planSource(task);
  const base = source.plan;
  const layers = all<Row>(app.db, `select * from decision_plan_layers where task=? and status='active'
    and (scope='global' or (scope=? and scope_id=?))`, task, scope, change.scope_id).map(layer);
  const old = layers.find(l => sameLayer(l, change));
  const parent = scope === "global" ? [] : layers.filter(l => l.scope === "global");
  const current = overlayDecisionPlan(base, old ? [...parent, old] : parent);
  const ids = new Set(current.plan.questions.map(q => q.id));
  if (scope === "member") {
    if (patch.combine || patch.context || patch.locked) throw new HttpError(403, "成员只能加题、改自己加的题或停用没锁的题");
    if (patch.disable?.some(id => current.locked.includes(id))) throw new HttpError(403, "成员不能停用锁住的题");
    if (patch.edit?.some(e => !old?.patch.add?.some(q => q.id === e.id))) throw new HttpError(403, "成员只能改自己加的题");
    // 会话单独加的题只在该会话里出现，个人层也可以按 id 停用。
    const local = patch.disable?.filter(key => !ids.has(key));
    if (local?.length) {
      const chats = all<Row>(app.db, "select * from decision_plan_layers where task=? and scope='chat' and status='active'", task).map(layer);
      for (const key of local) {
        const chat = chats.find(l => l.patch.add?.some(q => q.id === key) && !l.patch.locked?.includes(key));
        if (!chat) throw new HttpError(403, "找不到可以停用的会话题");
        source.resolveChat(app, chat.scope_id, change.scope_id, spaces);
        ids.add(key);
      }
    }
  }
  for (const key of Object.keys(patch.context ?? {})) {
    if (!Object.hasOwn(base.context, key)) throw new HttpError(400, "没有这类背景");
  }
  for (const q of patch.add ?? []) {
    if (ids.has(q.id) || old?.patch.disable?.includes(q.id) || base.questions.some(item => item.id === q.id))
      throw new HttpError(400, "判断方案的题 id 重复");
    ids.add(q.id);
  }
  for (const key of [...(patch.disable ?? []), ...(patch.edit ?? []).map(q => q.id), ...(patch.locked ?? [])]) {
    if (!ids.has(key)) throw new HttpError(400, `找不到题「${key}」`);
  }
  const next = { task, scope, scope_id: change.scope_id, patch: mergePatch(old?.patch ?? {}, patch), replaces: old?.id ?? null };
  const { plan } = overlayDecisionPlan(base, [...parent, next]);
  checkPlan(plan);
  return { next, plan };
}

export const undoWindow = 7 * 86400_000;

export function writePlanLayer(app: App, next: PlanChange & { replaces: string | null }, by: Layer["by"], userId: string) {
  const { task, scope, scope_id, patch, reason, replaces } = next;
  const id = newId("dpl"), at = now();
  return withinTx(app.db, () => {
    if (replaces) run(app.db, "update decision_plan_layers set status='reverted',reverted_at=? where id=?", at, replaces);
    run(app.db, `insert into decision_plan_layers(id,task,scope,scope_id,patch,status,"by",by_user,reason,created_at,replaces)
      values(?,?,?,?,?,'active',?,?,?,?,?)`, id, task, scope, scope_id, JSON.stringify(patch), by, userId, reason, at, replaces);
    checkCombinations(app, next);
    audit(app, userId, "decision-plan.save", id, { task, scope, scope_id, by, reason });
    return id;
  });
}

export function revertPlanLayer(app: App, target: Target, userId: string, reason: string, proposalLayer?: string) {
  return withinTx(app.db, () => {
    const current = one<Row>(app.db, `select id,replaces,created_at from decision_plan_layers
      where task=? and scope=? and scope_id=? and status='active'`, target.task, target.scope, target.scope_id);
    if (!current || proposalLayer && current.id !== proposalLayer) throw new HttpError(409, "这一版已经被替换或撤回");
    if (Date.now() - Date.parse(current.created_at) > undoWindow) throw new HttpError(409, "修改已超过 7 天，不能撤回");
    run(app.db, "update decision_plan_layers set status='reverted',reverted_at=? where id=?", now(), current.id);
    if (current.replaces) run(app.db, "update decision_plan_layers set status='active',reverted_at=null where id=?", current.replaces);
    checkCombinations(app, target);
    audit(app, userId, "decision-plan.revert", current.id, { reason, restored: current.replaces });
  });
}
