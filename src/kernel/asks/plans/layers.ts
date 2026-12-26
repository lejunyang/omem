import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { audit, isOwner } from "../../identity/permissions.ts";
import { extensions } from "../../modules/extension-points.ts";
import { sceneThreshold } from "../decision-log.ts";
import type { DecisionPlan } from "../decision-plan.ts";

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    decisionPlan: {
      task: string;
      proposer?: string;
      /** 有人找你的分诊由接手这条消息的主助手提议，运行种类与角色名不同。 */
      handling?: { tool: string; chat(input: string): string | undefined };
      globalOnly?: boolean;
      /** 空间管理者可以给自己空间加题，只影响归到那个空间的判断。 */
      spaceLayer?: boolean;
      /** 判什么，说成一句问话。 */
      label: string;
      /** 一两句说清什么时候判、答是或选了某一项会怎样。网页和工具都给人看这一段。 */
      about: string;
      /** 几种结论的叫法，按不管到要管排。加的题答是时可以指定其中一种；没写的方案，加的题作用固定，写在 about 里。 */
      outcomes?: Record<string, string>;
      /** 门槛填实例设置的，按人的场景由 `effectiveDecisionPlan` 换成那个人的。 */
      plan(app: App): DecisionPlan | Promise<DecisionPlan>;
      chatIds?(app: App, sourceIds: string[]): string[] | Promise<string[]>;
      resolveChat(app: App, chat: string, userId: string, spaces: string[] | null): string | Promise<string>;
    };
  }
}

export function planSource(task: string) {
  const source = extensions("decisionPlan").find(s => s.task === task);
  if (!source) throw new HttpError(400, "找不到这个任务的判断方案");
  return source;
}

/** 巡检把来源留在判断记录里。精读的运行输入还含归档分走的材料，只有本批留下的材料保留了档位。 */
export async function batchChats(app: App, task: string, input: string, runId: string) {
  const source = planSource(task);
  const { scene } = await source.plan(app);
  if (scene) {
    const row = await one<{ sources: string }>(app.db,
      "select sources from decisions where ref=? and scene=? order by at desc limit 1", runId, scene.name);
    return row ? await source.chatIds!(app, JSON.parse(row.sources)) : [];
  }
  const { sourceIds, readingTiers } = JSON.parse(input) as { sourceIds: string[]; readingTiers?: Record<string, unknown> };
  return await source.chatIds!(app, sourceIds.filter(id => !readingTiers || Object.hasOwn(readingTiers, id)));
}

const id = z.string().trim().min(1);
const wording = z.string().trim().min(1);
const question = z.strictObject({ id, instructions: wording.max(400), weight: z.number().optional(), pick: id.optional() });
export const patchSchema = z.strictObject({
  add: z.array(question).optional(),
  disable: z.array(id).optional(),
  enable: z.array(id).optional(),
  // 分诊主问题沿用整份角色说明，其他题仍限 400 字。
  edit: z.array(question.extend({ instructions: wording.max(2000).optional(), options: z.record(id, wording).optional() })).optional(),
  combine: z.strictObject({ mode: z.enum(["any", "all", "score"]).optional(), threshold: z.number().optional() }).optional(),
  context: z.record(id, z.number().int().nonnegative()).optional(),
  locked: z.array(id).optional(),
});

type Patch = z.infer<typeof patchSchema>;
export type Target = { task: string; scope: "global" | "space" | "chat" | "member"; scope_id: string };
export type PlanChange = Target & { patch: Patch; reason: string };
type Layer = PlanChange & {
  id: string; by: "agent" | "user" | "proposal"; by_user: string; created_at: string; replaces: string | null;
};
type Row = Omit<Layer, "patch"> & { patch: string };
const layer = (row: Row): Layer => ({ ...row, patch: JSON.parse(row.patch) });

/** 各层都套用完再拿掉停用题，单个会话恢复全局停用的题时保留原来的问法和位置。 */
export function overlayDecisionPlan(base: DecisionPlan, layers: Pick<Layer, "scope" | "patch">[]) {
  let plan = base;
  const locked = new Set<string>();
  const added = new Map<string, Target["scope"]>();
  const off = new Map<string, Target["scope"]>();
  for (const { scope, patch } of layers) {
    for (const key of patch.locked ?? []) locked.add(key);
    if (scope === "chat") for (const key of patch.enable ?? []) off.delete(key);
    for (const key of patch.disable ?? []) {
      if (scope === "member" && (locked.has(key) || off.has(key))) continue;
      off.set(key, scope);
    }
    const questions = plan.questions.map(q => {
      const edit = patch.edit?.find(e => e.id === q.id);
      if (!edit || (scope === "member" && locked.has(q.id))) return q;
      if (q.type === "choice") return { ...q, ...edit, options: { ...q.options, ...edit.options } };
      const { options, ...rest } = edit;
      return { ...q, ...rest, ...(options?.yes ? { yes: options.yes } : {}), ...(options?.no ? { no: options.no } : {}) };
    });
    for (const q of patch.add ?? []) {
      questions.push({ ...q, type: "yesno" });
      added.set(q.id, scope);
    }
    const combine = plan.combine.mode === "choice" ? plan.combine : { ...plan.combine, ...patch.combine };
    plan = { ...plan, questions, context: { ...plan.context, ...patch.context }, combine };
  }
  const disabled = plan.questions.flatMap(q => {
    const { id, instructions, weight } = q;
    const disabledIn = off.get(id);
    return disabledIn ? [{ id, instructions, weight, ...(q.type === "yesno" && q.pick ? { pick: q.pick } : {}),
      source: added.get(id) ?? "builtin", disabledIn }] : [];
  });
  if (off.size) plan = { ...plan, questions: plan.questions.filter(q => !off.has(q.id)) };
  return { plan, locked: [...locked], disabled };
}

/** 主问题的门槛按替谁判取。`userId` 为 null 是看全局或某个会话、空间的。 */
async function planFor(app: App, base: DecisionPlan, userId: string | null): Promise<DecisionPlan> {
  const { scene, combine } = base;
  return scene && combine.mode === "choice" ? { ...base, combine: { ...combine, threshold: await sceneThreshold(app, scene.name, userId) } } : base;
}

export async function effectiveDecisionPlan(app: App, base: DecisionPlan, userId: string | null, chatId?: string, spaceId?: string) {
  const memberId = userId && await isOwner(app, userId) ? null : userId;
  const layers = (await all<Row>(app.db, `select * from decision_plan_layers where task=? and status='active'
    and (scope='global' or (scope='space' and scope_id=?) or (scope='chat' and scope_id=?) or (scope='member' and scope_id=?))
    order by case scope when 'global' then 1 when 'space' then 2 when 'chat' then 3 else 4 end`, base.task, spaceId ?? null, chatId ?? null, memberId)).map(layer);
  const { plan, locked, disabled } = overlayDecisionPlan(await planFor(app, base, userId), layers);
  return { plan, locked, layers, disabled: disabled.map(q => ({ ...q, canEnable: memberId === null || q.disabledIn === "member" })) };
}

/** 替换和撤回都写 reverted_at。沿生效版的 replaces 回溯，链外的旧版才是被撤回的。 */
export async function decisionPlanHistory(app: App, task: string, memberId: string | null, chatId?: string, spaceId?: string) {
  type Version = Omit<Row, "task"> & { status: string; reverted_at: string | null; reverted_by: string | null };
  const rows = await all<Version>(app.db, `select l.id,l.scope,l.scope_id,l.patch,l."by",l.by_user,l.reason,l.created_at,
      l.status,l.replaces,l.reverted_at,r.actor as reverted_by
    from decision_plan_layers l
    left join audit_events s on s.action='decision-plan.save' and s.target=l.id
    left join audit_events r on r.action='decision-plan.revert' and r.target=l.id
    where l.task=? and ((l.scope='global' and l.scope_id=?) or (l.scope='chat' and l.scope_id=?)
      or (l.scope='member' and l.scope_id=?) or (l.scope='space' and l.scope_id=?))
    order by l.created_at desc,s.id desc limit 20`,
  task, memberId === null ? "" : null, memberId === null ? chatId ?? null : null, spaceId ? null : memberId, spaceId ?? null);
  const replaced = new Set<string>();
  return rows.map(({ status, replaces, reverted_at, reverted_by, patch, ...fields }) => {
    const version = { ...fields, patch: JSON.parse(patch) as Patch };
    if (status !== "active" && !replaced.has(fields.id))
      return { ...version, state: "reverted", reverted_at, reverted_by: reverted_by ?? undefined };
    if (replaces) replaced.add(replaces);
    return status === "active" ? { ...version, state: "active" } : { ...version, state: "replaced", replaced_at: reverted_at };
  });
}

/** 同层恢复只消掉停用记录。会话恢复全局停用的题才需要在这一层保留 enable。 */
function mergePatch(old: Patch, change: Patch, globalDisabled: string[]): Patch {
  const merged = { ...old, ...change };
  const add = [...(old.add ?? []), ...(change.add ?? [])];
  const edit = new Map(old.edit?.map(e => [e.id, e]));
  const disable = new Set(old.disable);
  const enable = new Set(old.enable);
  for (const e of change.edit ?? []) {
    const i = add.findIndex(q => q.id === e.id);
    if (i >= 0) add[i] = { ...add[i], ...e };
    else {
      const previous = edit.get(e.id);
      edit.set(e.id, { ...previous, ...e, ...(e.options ? { options: { ...previous?.options, ...e.options } } : {}) });
    }
  }
  for (const key of change.disable ?? []) {
    enable.delete(key);
    disable.add(key);
  }
  for (const key of change.enable ?? []) {
    disable.delete(key);
    if (globalDisabled.includes(key)) enable.add(key);
  }
  if (merged.add) merged.add = add;
  if (merged.edit) merged.edit = [...edit.values()];
  if (merged.disable) merged.disable = [...disable];
  if (enable.size) merged.enable = [...enable];
  else delete merged.enable;
  if (change.combine) merged.combine = { ...old.combine, ...change.combine };
  if (change.context) merged.context = { ...old.context, ...change.context };
  return merged;
}

function checkPlan({ plan, disabled }: ReturnType<typeof overlayDecisionPlan>) {
  const count = plan.questions.length;
  if (!count) throw new HttpError(400, "判断方案至少保留一道题");
  if (count > 8) throw new HttpError(400, "判断方案最多 8 道题");
  const ids = [...plan.questions, ...disabled].map(q => q.id);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, "判断方案的题 id 重复");
  if (Object.values(plan.context).reduce<number>((sum, n) => sum + (n ?? 0), 0) > 4000) throw new HttpError(400, "背景上限合计不能超过 4000 字");
}

const sameLayer = (a: Target, b: Target) => a.scope === b.scope && a.scope_id === b.scope_id;

/** 保存时检查这次修改影响的组合，例如已有成员加了题，再加群题也要满足八题上限。 */
async function checkCombinations(app: App, target: Target) {
  const base = await planSource(target.task).plan(app);
  const layers = (await all<Row>(app.db, "select * from decision_plan_layers where task=? and status='active'", target.task)).map(layer);
  const global = layers.filter(l => l.scope === "global");
  const middle = layers.filter(l => l.scope === "space" || l.scope === "chat");
  const members = layers.filter(l => l.scope === "member");
  for (const mid of [undefined, ...middle]) {
    if ((target.scope === "space" || target.scope === "chat") && !(mid && sameLayer(target, mid))) continue;
    const before = mid ? [...global, mid] : global;
    if (target.scope !== "member") checkPlan(overlayDecisionPlan(base, before));
    for (const member of members) {
      if (target.scope !== "member" || sameLayer(target, member)) checkPlan(overlayDecisionPlan(base, [...before, member]));
    }
  }
}

export async function preparePlanChange(app: App, change: Omit<PlanChange, "reason">, spaces: string[] | null) {
  const { task, scope, patch } = change;
  const source = planSource(task);
  const base = await planFor(app, await source.plan(app), scope === "member" ? change.scope_id : null);
  const choice = base.combine.mode === "choice" ? base.combine : null;
  const main = choice && base.scene!.questionId;
  if (choice && patch.combine) throw new HttpError(400, "主问题的选项顺序和门槛由场景指定");
  if (main && patch.disable?.includes(main)) throw new HttpError(400, "主问题不能停用");
  const picks: readonly string[] = choice ? choice.order : source.outcomes ? ["no"] : [];
  for (const q of [...patch.add ?? [], ...patch.edit ?? []]) {
    if (choice && q.weight !== undefined) throw new HttpError(400, "有主问题的方案不按权重算，不能设权重");
    if (q.pick && (q.id === main || !picks.includes(q.pick)))
      throw new HttpError(400, picks.length ? `pick 只能填 ${picks.join("、")}，主问题不填` : `${source.label}：加的题作用固定，不填 pick`);
  }
  if (choice && patch.add?.some(q => !q.pick)) throw new HttpError(400, "加题要用 pick 写明答是时按哪个选项处理");
  for (const q of patch.edit ?? []) {
    if (q.id !== main && (q.instructions?.length ?? 0) > 400) throw new HttpError(400, "问法最多 400 字");
    if (q.options && (q.id !== main || Object.keys(q.options).some(key => !choice!.order.includes(key))))
      throw new HttpError(400, "只能改主问题已有选项的说明");
  }
  // 空间只加题和锁题；改和停用限本层自己加的。
  if (scope === "space") {
    const own = new Set([...patch.add ?? [], ...(await all<Row>(app.db, "select * from decision_plan_layers where task=? and status='active' and scope='space' and scope_id=?", task, change.scope_id))
      .flatMap(r => layer(r).patch.add ?? [])].map(q => q.id));
    if (patch.combine || patch.context || [...patch.disable ?? [], ...patch.enable ?? [], ...(patch.edit ?? []).map(q => q.id)].some(key => !own.has(key)))
      throw new HttpError(403, "空间这一层只能加题、锁题，改和停用自己加的题");
  }
  const layers = (await all<Row>(app.db, `select * from decision_plan_layers where task=? and status='active'
    and (scope='global' or (scope=? and scope_id=?))`, task, scope, change.scope_id)).map(layer);
  const old = layers.find(l => sameLayer(l, change));
  const parent = scope === "global" ? [] : layers.filter(l => l.scope === "global");
  const current = overlayDecisionPlan(base, old ? [...parent, old] : parent);
  const ids = new Set(current.plan.questions.map(q => q.id));
  const disabled = new Set(current.disabled.map(q => q.id));
  // 巡检的全局或个人修改也要叠上原会话层，才能按当时的整批去向比较。
  const local = scope === "member" ? (patch.disable ?? []).filter(key => !ids.has(key)) : [];
  const chats = (base.scene && scope !== "chat") || (scope === "member" && (local.length || patch.enable?.length))
    ? (await all<Row>(app.db, "select * from decision_plan_layers where task=? and scope='chat' and status='active'", task)).map(layer) : [];
  if (scope === "member") {
    if (patch.combine || patch.context || patch.locked) throw new HttpError(403, "成员只能加题、改自己加的题、停用没锁的题或恢复自己停用的题");
    if (patch.disable?.some(id => current.locked.includes(id))) throw new HttpError(403, "成员不能停用锁住的题");
    if (patch.enable?.some(id => current.locked.includes(id))) throw new HttpError(403, "成员不能恢复锁住的题");
    if (patch.enable?.some(id => !old?.patch.disable?.includes(id)))
      throw new HttpError(403, "成员只能恢复自己停用的题，本人停用的题请本人恢复");
    if (main && patch.edit?.some(e => e.id === main && current.locked.includes(e.id))) throw new HttpError(403, "成员不能修改锁住的题");
    // 锁住的题要一直算数，个人加的题不能答是就跳过它。
    if (current.locked.length && picks.length && [...patch.add ?? [], ...patch.edit ?? []].some(q => q.pick === picks[0]))
      throw new HttpError(403, "本人锁了题，个人加的题不能答是就不管");
    if (patch.edit?.some(e => e.id !== main && !old?.patch.add?.some(q => q.id === e.id)))
      throw new HttpError(403, main ? "成员只能改自己加的题和未锁的主问题" : "成员只能改自己加的题");
    // 单个会话加的题或恢复的题，个人层也可以按 id 停用。
    for (const key of local) {
      const chat = chats.find(({ patch: p }) => !p.locked?.includes(key) && !p.disable?.includes(key)
        && (p.add?.some(q => q.id === key) || p.enable?.includes(key)));
      if (!chat) throw new HttpError(403, "找不到可以停用的会话题");
      await source.resolveChat(app, chat.scope_id, change.scope_id, spaces);
      ids.add(key);
    }
  } else {
    for (const key of patch.enable ?? []) {
      if (!disabled.has(key)) throw new HttpError(400, `找不到停用的题「${key}」`);
    }
  }
  for (const key of Object.keys(patch.context ?? {})) {
    if (!Object.hasOwn(base.context, key)) throw new HttpError(400, "没有这类背景");
  }
  for (const q of patch.add ?? []) {
    if (ids.has(q.id) || disabled.has(q.id) || old?.patch.disable?.includes(q.id))
      throw new HttpError(400, "判断方案的题 id 重复");
    ids.add(q.id);
  }
  for (const key of patch.enable ?? []) ids.add(key);
  for (const key of [...(patch.disable ?? []), ...(patch.edit ?? []).map(q => q.id), ...(patch.locked ?? [])]) {
    if (!ids.has(key)) throw new HttpError(400, `找不到题「${key}」`);
  }
  const merged = mergePatch(old?.patch ?? {}, patch, scope === "chat" ? parent[0]?.patch.disable ?? [] : []);
  const next = { task, scope, scope_id: change.scope_id, patch: merged, replaces: old?.id ?? null };
  const result = overlayDecisionPlan(base, [...parent, next]);
  checkPlan(result);
  // 个人层恢复的题可能只在某个会话里问。回放时按该批材料所属的会话取题。
  const chatPlans = new Map<string, DecisionPlan>();
  if (base.scene || patch.enable?.length) {
    for (const chat of chats) {
      const layers = scope === "global" ? [next, chat] : [...parent, chat, next];
      chatPlans.set(chat.scope_id, overlayDecisionPlan(base, layers).plan);
    }
  }
  return { next, plan: result.plan, chatPlans };
}

export const undoWindow = 7 * 86400_000;

export async function writePlanLayer(app: App, next: PlanChange & { replaces: string | null }, by: Layer["by"], userId: string) {
  const { task, scope, scope_id, patch, reason, replaces } = next;
  const id = newId("dpl"), at = now();
  return withinTx(app.db, async () => {
    if (replaces) await run(app.db, "update decision_plan_layers set status='reverted',reverted_at=? where id=?", at, replaces);
    await run(app.db, `insert into decision_plan_layers(id,task,scope,scope_id,patch,status,"by",by_user,reason,created_at,replaces)
      values(?,?,?,?,?,'active',?,?,?,?,?)`, id, task, scope, scope_id, JSON.stringify(patch), by, userId, reason, at, replaces);
    await checkCombinations(app, next);
    await audit(app, userId, "decision-plan.save", id, { task, scope, scope_id, by, reason });
    return id;
  });
}

export async function revertPlanLayer(app: App, target: Target, userId: string, reason: string, proposalLayer?: string) {
  return withinTx(app.db, async () => {
    const current = await one<Row>(app.db, `select id,replaces,created_at from decision_plan_layers
      where task=? and scope=? and scope_id=? and status='active'`, target.task, target.scope, target.scope_id);
    if (!current || proposalLayer && current.id !== proposalLayer) throw new HttpError(409, "这一版已经被替换或撤回");
    if (Date.now() - Date.parse(current.created_at) > undoWindow) throw new HttpError(409, "修改已超过 7 天，不能撤回");
    await run(app.db, "update decision_plan_layers set status='reverted',reverted_at=? where id=?", now(), current.id);
    if (current.replaces) await run(app.db, "update decision_plan_layers set status='active',reverted_at=null where id=?", current.replaces);
    await checkCombinations(app, target);
    await audit(app, userId, "decision-plan.revert", current.id, { reason, restored: current.replaces });
  });
}
