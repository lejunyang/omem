import { seqFilter, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { HttpError, newId, now, sameJson } from "../../../core/util.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { addItemEvent, getItem, type Item } from "../../../context/items/store.ts";
import { tierIdOf } from "../../../context/items/tracking/classify.ts";
import { roleHolder, rolesOf } from "../../../context/items/tracking/roles.ts";
import { activeUser, listUsers } from "../../../core/users.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { requireContextOpen } from "../../../kernel/modules/context-classes.ts";
import { describeStage, hasRunner, parseFlow, retainItemRunnerGrant, runnerApproved, type FlowDefinition, type FlowStage } from "../definitions.ts";
import { advanceNow } from "../engine/advance.ts";
import { stopStageRun } from "../engine/execution.ts";
import { definition, dropUpstream, finishUsage, resetStreak, roundGate, running, serial, withdraw } from "../engine/state.ts";
import { gate } from "../engine/questions.ts";
import { flowView } from "../engine/view.ts";
import { checkPeopleForItem, displayName, personLabel } from "../people.ts";
import { ledgerOf } from "../ports/ledger-ports.ts";
import { withdrawReconcileAsks } from "../reconcile.ts";
import { atomic, changeStage, getStage, itemStages, type FlowActor, type ItemFlow, type StageRow } from "../store.ts";
import type { Step } from "./step-schema.ts";
import { stagesFor, wholeFlow, withoutStage, withStage, type FlowChanges, type FlowEdit } from "./stages.ts";

/** 改这一件事的步骤（docs/v2/loops/team-tracking.md 6.3）：只动它自己的那一份，不动模板。 */

type Op = Step["op"];

/** 开始过的阶段，做完的、重开的都算。 */
export const begunStages = (rows: readonly StageRow[]) => new Set(rows.filter((r) => r.attempt > 0 || !["pending", "gated"].includes(r.state)).map((r) => r.id));

/** 这个人对这件事的步骤有哪些权：自己的事都能改，标了 `fixed` 的阶段要空间的“改流程”。 */
export async function stepRights(app: App, item: Item, userId: string) {
  return { own: item.userId === userId && await itemAccess(app, userId, item, "flow"), manage: await itemAccess(app, userId, item, "read") && await can(app, userId, "flows.edit", item.spaceId) };
}
export type StepRights = Awaited<ReturnType<typeof stepRights>>;

/** 能不能这样改，不能时说为什么。页面的按钮、接口和助手的提议都问这一处。 */
export function stepRefused(rights: StepRights, op: Op, d?: FlowStage, s?: StageRow): { status: 403 | 409; why: string } | null {
  const no = (status: 403 | 409, why: string) => ({ status, why });
  if (d?.acceptance && op !== "add") return no(409, "本次独立验收不能删改。要换人或换版本请重开验收阶段");
  const kept = d?.fixed && (op === "remove" || op === "gate");
  if (kept ? !rights.manage : !rights.own)
    return no(403, kept ? `「${d.name}」是团队定下必须有的一段，只有空间的管理者能${op === "remove" ? "去掉" : "改它的关卡"}` : "只有事项本人能改这件事的步骤");
  if (!d || !s) return null;
  const started = begunStages([s]).size > 0, over = ["done", "skipped"].includes(s.state);
  if (over && op !== "remove") return no(409, `「${d.name}」已经${s.state === "done" ? "做完" : "跳过"}了，先重开这一段再改`);
  if (op === "remove" && started) return no(409, s.state === "done" || s.state === "stale" ? `「${d.name}」已经做完过，不能去掉，只能重开` : `「${d.name}」已经开始了，不能去掉；不做了可以跳过它`);
  if (op === "gate" && started && s.state !== "stale") return no(409, `「${d.name}」已经开始了，关卡管不到它`);
  if (op === "by" && s.state === "doing" && typeof d.by === "object" && "object" in d.by) return no(409, `「${d.name}」正跟着交办或外部对象走，先在那边停下再换人`);
  return null;
}

function checkCarrier(d: FlowStage["by"]) {
  if (typeof d !== "object") return;
  if ("runner" in d) throw new HttpError(403, "交给插件执行的阶段要写进流程、由实例主人批准，不能只加在一件事上");
  if ("object" in d && ["trials", "fixes"].includes(d.object)) throw new HttpError(400, "研究专用的阶段只能写在研究流程里");
}

const isRun = (carrier: FlowStage["by"]) => typeof carrier === "object" && "run" in carrier;
/** 换承担人：只有运行才用得上的几样（模型、工具、时限、合并推送）不跟着换给别人。 */
export function carriedBy({ ai, escalate, tools, budget, together, confirm, ...s }: FlowStage, to: FlowStage["by"]): FlowStage {
  return { ...s, ...(isRun(to) ? { ai, escalate, tools, budget, together, confirm } : {}), by: to };
}

/**
 * 把这份步骤写回这件事：现在的级别没有的、还没开始的收走，新有的补上，已经开始过的都留着。
 * `check`：人改的要重新核对写法；换级别只是在核对过的步骤里增减。
 */
export async function applyStages(app: App, f: ItemFlow, changes: FlowChanges, actor: FlowActor, note: string, check = true) {
  const id = f.itemId, rows = await itemStages(app, id);
  const next: FlowDefinition = { ...f.definition, stages: stagesFor(changes.stages, await tierIdOf(app, id), begunStages(rows), f.definition.stages) };
  if (!check && !next.stages.length) return { gone: [], added: [] };
  const def = check ? parseFlow(JSON.stringify(next), true, f.definition) : next;
  const had = new Set(f.definition.stages.map((s) => s.id)), has = new Set(def.stages.map((s) => s.id));
  const gone = f.definition.stages.filter((s) => !has.has(s.id)), added = def.stages.filter((s) => !had.has(s.id));
  await atomic(app, async () => {
    const whole = wholeFlow(f);
    if (hasRunner(whole) && await runnerApproved(app, whole, id)) await retainItemRunnerGrant(app, id, wholeFlow({ definition: def, changes }));
    await run(app.db, "update item_flows set definition=?,changes=?,updated_at=? where item_id=?", JSON.stringify(def), JSON.stringify(changes), now(), id);
    for (const s of gone) {
      const row = rows.find((r) => r.id === s.id);
      if (row) { await withdraw(app, row); await dropUpstream(app, row, "这件事去掉了这一段"); }
      await withdrawReconcileAsks(app, id, s.id);
      await run(app.db, "delete from item_stages where item_id=? and stage_id=?", id, s.id);
    }
    for (const s of added) await changeStage(app, id, s.id, "pending", {}, actor, note);
  });
  if (gone.length) await app.emit({ type: "changed", entity: "item", id });
  return { gone, added };
}

/** 事项主人（或管 `fixed` 阶段的空间管理者）改一处步骤。助手提的先经他点头，走到这里也是他改的。 */
export function changeStep(app: App, itemId: string, step: Step, userId: string, runId?: string) {
  requireContextOpen("flows", "改这件事的步骤");
  return serial(app, itemId, async () => {
    const item = await getItem(app, itemId), f = await running(app, itemId);
    const { d, s } = await checkStep(app, item, f, step, userId);
    const actor: FlowActor = item.userId === userId ? { actor: "owner", userId, runId } : { actor: "person", userId, runId };
    const who = actor.actor === "owner" ? "本人" : await displayName(app, userId);
    const base = f.changes ?? { stages: f.definition.stages, edits: [] }, at = now();
    const edit = (e: Pick<FlowEdit, "op" | "stage" | "name" | "after" | "from" | "to">): FlowEdit => ({ at, by: userId, ...(runId ? { runId } : {}), ...e });
    const put = (stages: FlowStage[], e: FlowEdit, note = "") => applyStages(app, f, { stages, edits: [...base.edits, e] }, actor, note);
    const words = (x: FlowStage) => describeStage(x, personLabel(app, false, item.spaceId));
    if (step.op === "add") {
      const { op: _, after, done, gate = "auto", ...rest } = step;
      const added: FlowStage = { id: newId("step-"), ...rest, needs: [after], gate, fixed: false, ...(done ? { done } : {}) };
      await put(withStage(base.stages, added, after, begunStages(await itemStages(app, itemId))), edit({ op: "add", stage: added.id, name: added.name, after }), `${who}在这件事上加了这一段`);
    } else if (step.op === "remove") {
      await put(withoutStage(base.stages, d!.id), edit({ op: "remove", stage: d!.id, name: d!.name }));
      await addItemEvent(app, itemId, "stage", `${who}在这件事上去掉了「${d!.name}」`, actor.actor, [], runId);
    } else {
      const to = step.op === "by" ? step.by : step.gate, from = d![step.op];
      if (sameJson(from, to)) return flowView(app, itemId);
      const next = step.op === "by" ? carriedBy(d!, step.by) : { ...d!, gate: step.gate };
      await put(base.stages.map((x) => x.id === d!.id ? step.op === "by" ? carriedBy(x, step.by) : { ...x, gate: step.gate } : x), edit({ op: step.op, stage: d!.id, name: d!.name, from, to }));
      await settle(app, s!, actor, step.op === "gate", step.op === "by" ? `${who}把这一段换了人：${(await words(next)).carrier}` : `${who}改了这一段的关卡：${(await words(next)).gate}`);
    }
    await resetStreak(app, itemId);
    await advanceNow(app, itemId, "改了步骤");
    return flowView(app, itemId);
  });
}

/** 换了人或关卡以后，这一段按新的重新来：没开始的收回开始卡再问，正在做的收回来交给新的人，不再问一次要不要开始。 */
async function settle(app: App, row: StageRow, actor: FlowActor, gateChanged: boolean, note: string) {
  const s = await dropUpstream(app, row, "这一段换了做法"), id = s.itemId;
  if (s.control.gateLimit) {
    const f = await running(app, id);
    if (roundGate(f, s)) {
      // 改当前这一步不等于同意开新一轮。已暂缓的继续等，待答的卡按新做法重发。
      await changeStage(app, id, s.id, s.state, {}, actor, note);
      if (s.askId && s.control.question === "gate") {
        await withdraw(app, s);
        await gate(app, f, definition(f, s.id), { ...s, askId: null }, "gate", true);
      }
      return;
    }
  }
  if (s.state === "pending" || s.state === "stale") {
    await changeStage(app, id, s.id, s.state, { waitingOn: null, control: { ...s.control, waitUntil: undefined, ...(gateChanged ? { confirmed: undefined, admitted: undefined } : {}) } }, actor, note);
    return;
  }
  await withdraw(app, s);
  const started = s.state !== "gated";
  if (s.control.runId) await stopStageRun(app, id, s.control.runId);
  await changeStage(app, id, s.id, "pending", { askId: null, by: null, waitingOn: null, control: { ...await finishUsage(app, s, new Date()), runId: undefined, question: undefined, reported: false, confirmed: undefined,
    gateLimit: undefined, waitUntil: undefined, externalRetry: undefined, budgetExceeded: undefined, gateReview: undefined, gateReviewResult: undefined, admitted: started || undefined } }, actor, note);
}

/** 这样改行不行：权限、阶段到哪了、新的承担人能不能来做。改之前核对一次，助手提的在问他之前也先核对。 */
export async function checkStep(app: App, item: Item, f: ItemFlow, step: Step, userId: string) {
  const d = step.op === "add" ? undefined : definition(f, step.stage), s = d && await getStage(app, item.id, d.id);
  const refused = stepRefused(await stepRights(app, item, userId), step.op, d, s);
  if (refused) throw new HttpError(refused.status, refused.why);
  if (ledgerOf(f)) throw new HttpError(400, "研究流程的步骤连着它的方向和试验，不能单独改");
  if (step.op === "add") definition(f, step.after);
  if (step.op === "add" || step.op === "by") checkCarrier(step.by);
  if (step.op !== "remove") await checkPeopleForItem(app, [{ name: step.op === "add" ? step.name : d!.name, by: "by" in step ? step.by : undefined, gate: "gate" in step ? step.gate : undefined }], item);
  return { d, s };
}

/** 换承担人时能选谁：看得到这件事、能承担阶段的人，和团队设置里的角色。 */
export async function carriers(app: App, item: Item, userId: string) {
  const rights = await stepRights(app, item, userId);
  if (!rights.own && !rights.manage) throw new HttpError(403, "只有事项本人和空间的管理者能改这件事的步骤");
  const people = await seqFilter(await listUsers(app), async (u) => u.kind === "person" && u.role !== "observer" && activeUser(u) && await itemAccess(app, u.id, item, "read"));
  return {
    people: await seqMap(people, async (u) => ({ id: u.id, name: await displayName(app, u.id) })),
    roles: await seqMap(await rolesOf(app, item.spaceId), async (r) => { const { userId: who } = await roleHolder(app, item.spaceId, r.id); return { id: r.id, label: r.label, who: who && await displayName(app, who) }; }),
  };
}

/** 这一处改动用一句话说，给确认卡看。 */
export async function stepWords(app: App, item: Item, f: ItemFlow, step: Step) {
  const name = (id: string) => `「${definition(f, id).name}」`, words = (x: FlowStage) => describeStage(x, personLabel(app, false, item.spaceId));
  if (step.op === "remove") return `去掉${name(step.stage)}`;
  if (step.op === "by") return `${name(step.stage)}换人：现在${(await words(definition(f, step.stage))).carrier}，换成${(await words(carriedBy(definition(f, step.stage), step.by))).carrier}`;
  if (step.op === "gate") return `${name(step.stage)}改关卡：现在${(await words(definition(f, step.stage))).gate}，改成${(await words({ ...definition(f, step.stage), gate: step.gate })).gate}`;
  const w = await words({ ...step, id: "new", needs: [], gate: step.gate ?? "auto", fixed: false });
  return `在${name(step.after)}后面加一段「${step.name}」：${w.carrier}；${w.gate}，${w.done}${step.note ? `。要做的：${step.note}` : ""}`;
}
