import { seqSome } from "../../../core/seq.ts";
import { requireContextOpen } from "../../../kernel/modules/context-classes.ts";
import { ledgerOf, requireLedger, stageDriver } from "../ports/ledger-ports.ts";
import { policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import { finishStage } from "../plugins/gates.ts";
import { itemAccess } from "../../../context/items/access.ts";
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { HttpError, now } from "../../../core/util.ts";
import type { Ask } from "../../../kernel/asks/asks.ts";
import { validateExecution } from "../../../kernel/agent/execution.ts";
import { getItem } from "../../../context/items/store.ts";
import { hasRunner, runnerApproved, retainItemRunnerGrant, parseFlow, type FlowStage, budgetSchema } from "../definitions.ts";
import { findObject } from "../objects.ts";
import { agreedGate, resetGateStreak, revokeGate } from "../gates.ts";
import { byPerson, definedPerson, displayName, gatePerson, humanStage } from "../people.ts";
import { OWNER } from "../../../core/users.ts";
import { atomic, changeStage, getStage, itemFlow, type FlowActor, type ItemFlow, type StageRow, type StageControl } from "../store.ts";
import { assertReconcileStage } from "../reconcile.ts";
import { wholeFlow } from "../team/stages.ts";
import { choiceDecision, choiceLabel, stageCardLabels } from "../stages/card.ts";
import { canResumeStage } from "../stages/retry.ts";
import { addChange } from "../../../context/items/changes/changes.ts";
import { host, serial, running, definition, resetStreak, withdraw, dropUpstream, stageName, finishUsage, validEvidence, roundGate } from "./state.ts";
import { pauseDownstream, resumeBlockedNow, reopenNow } from "./retry.ts";
import { question, blockerChoices } from "./questions.ts";
import { stopStageRun, deadlineAt } from "./execution.ts";
import { roundNow, advanceNow } from "./advance.ts";
import { stageTests, flowView } from "./view.ts";

/** Study writes and owner choices share the flow's existing execution lock. */
export function studyOperation<T>(app: App, itemId: string, fn: () => Promise<T>) {
  return serial(app, itemId, async () => {
    const result = await fn();
    await advanceNow(app, itemId, "研究记录变化");
    await app.emit({ type: "changed", entity: "item", id: itemId });
    return result;
  });
}

/** The owner's answer: stop it (cancel what it is doing, stale until the upstream is done) or let it go on. */
export async function answerUpstream(app: App, f: ItemFlow, d: FlowStage, s: StageRow, stop: boolean) {
  const up = stageName(f, s.control.upstream!.stage), reason = s.control.upstream!.reason;
  const owner: FlowActor = { actor: "owner", userId: (await getItem(app, f.itemId)).userId };
  if (!stop) { await changeStage(app, f.itemId, d.id, s.state, { control: { ...s.control, upstream: undefined } }, owner, `上游「${up}」重开了，本人让这一段接着做`, [], "upstream-continue"); return; }
  await resetStreak(app, f.itemId);
  await pauseDownstream(app, f, d, s, up, reason, [], owner);
  await advanceNow(app, f.itemId, "本人让下游停下");
}

export async function answerBlockerNow(app: App, f: ItemFlow, d: FlowStage, s: StageRow, ask: Ask, instruction: string) {
  const choice = ask.options[ask.choice ?? -1]?.label;
  const text = answerText(ask);
  const by = { actor: "owner", userId: ask.userId };
  const canResume = s.state === "blocked" && canResumeStage(d, s);
  if (choice === stageCardLabels.hold) return;
  // One of the carrier's options: the stage goes on with the owner's decision stated plainly.
  const picked = choice ? (ask.stageCard?.choices ?? blockerChoices(s)).find(c => choiceLabel(c) === choice) : undefined;
  if (picked) {
    const decision = choiceDecision(picked, text);
    await resetStreak(app, f.itemId);
    if (canResume) {
      // What it waited for is the pick just made: not repeated to the carrier as still awaited.
      await resumeBlockedNow(app, f, d, { ...s, waitingOn: "owner" }, decision, s.evidence, by, { links: ask.stageCard?.links });
      await advanceNow(app, f.itemId, "本人选了做法");
    } else await actionNow(app, f.itemId, s.id, "reopen", decision, by);
    return;
  }
  // A stage a named person does, back with the owner: handled hands it back to them.
  if (byPerson(d) && s.state === "blocked" && (choice === stageCardLabels.handled || ask.choice === null && text)) {
    await resetStreak(app, f.itemId);
    await actionNow(app, f.itemId, s.id, "reopen", text || "本人已处理卡点，交回去接着做", by);
    return;
  }
  if (canResume && (ask.choice === null || choice === stageCardLabels.resume || choice === stageCardLabels.verify || choice === stageCardLabels.handled)) {
    const action = choice === stageCardLabels.verify
      ? [`先核对原产物和变更记录。不要假设本人已经处理，也不要重复提交。${instruction}`, text].filter(Boolean).join("\n")
      : text || (choice === stageCardLabels.handled ? `本人已处理卡点，先核对再继续。${instruction}` : instruction);
    await resetStreak(app, f.itemId);
    await resumeBlockedNow(app, f, d, s, action, s.evidence, by, { links: ask.stageCard?.links });
    await advanceNow(app, f.itemId, "本人处理卡点");
  } else if (ask.choice === null && text) {
    await actionNow(app, f.itemId, s.id, "reopen", text, by);
  } else if (choice === stageCardLabels.handled) {
    await addChange(app, { itemId: f.itemId, type: "info", origin: "flow", summary: "本人已处理卡点，等下次核对", detail: text || null, stages: [s.id] });
    await advanceNow(app, f.itemId, "本人已处理卡点");
  }
}

export async function advanceFlowNow(app: App, id: string) {
  await advanceNow(app, id, "核对进展后安排下一步");
}

/** `note`: what the owner wants this round to look at; the stages of the round read it as the owner's words. */
export function startRound(app: App, itemId: string, by: FlowActor, at = new Date(), note = "") {
  requireContextOpen("flows", "开始下一轮流程");
  return serial(app, itemId, async () => {
    if ((await getItem(app, itemId)).userId !== by.userId) throw new HttpError(403, "只有事项本人能开始下一轮");
    const f = await running(app, itemId);
    await roundNow(app, f, by, at, note.trim());
    await resetStreak(app, itemId);
    await advanceNow(app, itemId, "本人开始下一轮", at);
    return flowView(app, itemId);
  });
}

/** The owner hands a running study to a follow-up: also after "不用跟进", and with the auto switch off. */
export function followStudyNow(app: App, itemId: string, userId: string) {
  return serial(app, itemId, async () => {
    await requireLedger().followNow(app, itemId, userId);
    return flowView(app, itemId);
  });
}

export type OwnerAction = "confirm" | "hold" | "skip" | "done" | "reopen";
export type Caller = { by: FlowActor; name: string; proxy: string | null };
/**
 * Who may act on a stage, and how the record names them. The item's owner may do everything, and 本人 may
 * too on a stage that names a person; done on a stage someone else holds, the record says it was done for
 * them. The person a stage is handed to may do only what is theirs: say it is done, let it start or hold
 * it, answer the “做完了吗” put to them, and 补录 a stage of theirs not reached yet. That gives them no
 * other say over the item.
 */
export async function stageCaller(app: App, itemId: string, stageId: string, userId: string, action: OwnerAction | "record", denied = "只有事项本人能处理流程"): Promise<Caller> {
  const item = await getItem(app, itemId), f = await itemFlow(app, itemId);
  const d = f?.definition.stages.find((x) => x.id === stageId);
  const s = d ? await getStage(app, itemId, stageId) : null;
  if (f && s && roundGate(f, s) && userId !== item.userId) throw new HttpError(403, "开始新一轮需要事项本人确认");
  if (d?.acceptance && action !== "reopen" && !(f && s && roundGate(f, s) && (action === "confirm" || action === "hold")))
    throw new HttpError(403, "独立验收请使用本次验收卡，不能代点、补录或跳过");
  const named = !!d && (!!byPerson(d) || !!gatePerson(d));
  if (userId === item.userId || userId === OWNER && named) {
    const holder = s?.assignee && s.assignee !== userId && s.assignee !== item.userId ? s.assignee : null;
    return { by: { actor: "owner", userId }, name: userId === OWNER ? "本人" : await displayName(app, userId), proxy: holder ? await displayName(app, holder) : null };
  }
  const theirs = !!s && s.assignee === userId;
  const ok = !!d && !!s && (action === "done" ? theirs && !!byPerson(d) && ["doing", "blocked"].includes(s.state)
    : action === "confirm" ? theirs && (s.state === "gated" && s.control.question === "gate" || s.state === "doing" && s.control.question === "done")
    : action === "hold" ? theirs && s.state === "gated" && s.control.question === "gate"
    : action === "record" ? ["pending", "gated"].includes(s.state) && (await definedPerson(app, itemId, d))?.id === userId
    : false);
  if (!ok || !await itemAccess(app, userId, item, "read")) throw new HttpError(403, d && named && (theirs || action === "record") ? "这一段交给你的部分只能做完、确认或补录，别的由事项主人处理" : denied);
  return { by: { actor: "person", userId }, name: await displayName(app, userId), proxy: null };
}
/** What a click without words says, by who clicked it: the person themself, or someone doing it for them. */
function callerNote(c: Caller, action: OwnerAction, question: StageControl["question"], note: string) {
  const what = action === "done" ? "做完了" : action === "hold" ? "先不开始" : action === "confirm" ? question === "done" ? "确认做完了" : "同意开始" : "";
  if (!what) return note;
  if (c.by.actor === "person") return note.trim() ? `${c.name}：${note.trim()}` : `${c.name}${what}`;
  if (c.proxy) return `${c.name}代${c.proxy}${note.trim() ? `：${note.trim()}` : what}`;
  return note;
}
export function recordStage(app: App, itemId: string, stageId: string, note: string, refs: string[] = [], userId: string, expected?: { startedAt: string }) {
  return serial(app, itemId, async () => {
    const caller = await stageCaller(app, itemId, stageId, userId, "record", "只有事项本人能补录");
    const currentFlow = await itemFlow(app, itemId);
    if (expected && (!currentFlow || currentFlow.endedAt || currentFlow.startedAt !== expected.startedAt || !["pending", "gated"].includes((await getStage(app, itemId, stageId)).state))) return flowView(app, itemId);
    const f = await running(app, itemId);
    definition(f, stageId);
    const s = await getStage(app, itemId, stageId);
    // Automatic commit attribution can attach the branch, but cannot consent to the next round.
    if (expected && roundGate(f, s)) return flowView(app, itemId);
    if (!["pending", "gated"].includes(s.state)) throw new HttpError(409, "只能补录未到或等确认的阶段");
    if (!note.trim()) throw new HttpError(400, "补录需要说明");
    if (await seqSome(refs, async (r) => !/^(src:|run:|design:)/.test(r) || !await validEvidence(app, r))) throw new HttpError(400, "补录依据需要有效的 src:、run: 或 design: 引用");
    await withdraw(app, s);
    await resetStreak(app, itemId);
    const person = caller.by.actor === "person";
    await finishStage(app, itemId, stageId, "done", { askId: null, by: person ? `person:${userId}` : "owner", waitingOn: null, evidence: refs, control: { ...s.control, question: undefined, recorded: true, reported: true } }, caller.by, `${person ? caller.name : ""}补录：${note.trim()}`, refs, "record");
    await advanceNow(app, itemId, "本人补录");
    return flowView(app, itemId);
  });
}
export function signStageTest(app: App, itemId: string, stageId: string, testId: string, verdict: "ok" | "wrong" | null, note: string | undefined, userId: string) {
  return serial(app, itemId, async () => {
    if ((await getItem(app, itemId)).userId !== userId) throw new HttpError(403, "只有事项本人能签字");
    const f = await itemFlow(app, itemId);
    if (!f) throw new HttpError(409, "事项没有流程");
    definition(f, stageId);
    const s = await getStage(app, itemId, stageId);
    if (!(await stageTests(app, itemId, stageId, f.startedAt, s.round, s.control.runId)).some((t) => t.id === testId)) throw new HttpError(404, "结果不属于这个阶段当前这一轮");
    await run(app.db, "update req_tests set owner_verdict=?,owner_note=?,owner_at=? where id=?", verdict, verdict === null ? null : note?.trim() || null, verdict === null ? null : now(), testId);
    await app.emit({ type: "changed", entity: "item", id: itemId });
    return flowView(app, itemId);
  });
}
export async function ownerFeedback(app: App, f: ItemFlow, s: StageRow, note: string) {
  const wrong = (await stageTests(app, f.itemId, s.id, f.startedAt, s.round, s.control.runId)).filter((t) => t.verdict === "wrong");
  return [note, wrong.length ? `本人标了不对的：\n${wrong.map((t) => `- ${t.name}${t.verdictNote ? `：${t.verdictNote}` : ""}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
}
export function ownerAction(app: App, itemId: string, stageId: string, action: OwnerAction, note = "", userId: string) {
  return serial(app, itemId, async () => {
    const caller = await stageCaller(app, itemId, stageId, userId, action);
    const question = (await itemFlow(app, itemId))?.definition.stages.some((d) => d.id === stageId) ? (await getStage(app, itemId, stageId)).control.question : undefined;
    await actionNow(app, itemId, stageId, action, callerNote(caller, action, question, note), caller.by);
    return flowView(app, itemId);
  });
}
/**
 * The owner changes one stage on this item's copy of the flow (a started flow keeps the definition it
 * started with; editing the flow file does not reach it): its budget, the escalation cap, or the AI it
 * runs on (`ai: null` drops the stage's choice, the role's default AI applies).
 */
export function updateStageBudget(app: App, itemId: string, stageId: string, patch: { budget?: FlowStage["budget"]; escalate?: { max: number }; ai?: FlowStage["ai"] | null }, userId: string) {
  return serial(app, itemId, async () => {
    if ((await getItem(app, itemId)).userId !== userId) throw new HttpError(403, "只有事项本人能修改预算");
    const f = await running(app, itemId), d = definition(f, stageId);
    if (patch.escalate && !d.escalate) throw new HttpError(400, "这一段没有设置升档");
    const copy = structuredClone(f.definition), target = copy.stages.find((s) => s.id === stageId)!;
    if (patch.budget) target.budget = budgetSchema.parse(patch.budget);
    if (patch.escalate) target.escalate!.max = patch.escalate.max;
    if (patch.ai === null) delete target.ai;
    else if (patch.ai !== undefined) {
      // A named backend is checked now (typo, not available here) rather than when the stage next starts.
      if (typeof patch.ai === "object") await validateExecution(app, { ...patch.ai, source: "user", reason: "本人改了这一段的 AI" }, userId, false, policyScope(app, "flow-stage"));
      target.ai = patch.ai;
    }
    const validated = parseFlow(JSON.stringify(copy));
    // The whole list of this item's stages (team/stages.ts) carries it too, so a change of steps or tier keeps it.
    const changes = f.changes && { ...f.changes, stages: f.changes.stages.map((s) => s.id === stageId ? { ...s, budget: target.budget, escalate: target.escalate, ai: target.ai } : s) };
    await atomic(app, async () => {
      const whole = wholeFlow(f);
      if (hasRunner(whole) && await runnerApproved(app, whole, itemId)) await retainItemRunnerGrant(app, itemId, wholeFlow({ definition: validated, changes }));
      await run(app.db, "update item_flows set definition=?,changes=?,updated_at=? where item_id=?", JSON.stringify(validated), changes && JSON.stringify(changes), now(), itemId);
      const s = await getStage(app, itemId, stageId);
      const control = { ...s.control };
      if (s.enteredAt && typeof d.by === "object" && "runner" in d.by) control.runnerDeadline = deadlineAt(s.enteredAt,target);
      await changeStage(app, itemId, stageId, s.state, {control}, { actor: "owner", userId }, patch.ai !== undefined && !patch.budget && !patch.escalate ? `本人把这一段的 AI 改成了${aiLabel(target.ai)}` : "本人修改了这一段的预算和升档上限");
    });
    await advanceNow(app, itemId, "本人修改预算");
    return flowView(app, itemId);
  });
}
const aiLabel = (ai: FlowStage["ai"]) => !ai ? "默认" : typeof ai === "string" ? ai : [ai.profile, ai.model, ai.effort].filter(Boolean).join(" · ");
export async function actionNow(app: App, itemId: string, stageId: string, action: OwnerAction, note: string, by: FlowActor) {
  const f = action === "reopen" ? await itemFlow(app, itemId) : await running(app, itemId);
  if (!f) throw new HttpError(409, "事项没有流程");
  const d = definition(f, stageId);
  let s = await getStage(app, itemId, stageId);
  if (d.acceptance && action !== "reopen" && !(roundGate(f, s) && (action === "confirm" || action === "hold")))
    throw new HttpError(403, "独立验收请使用本次验收卡");
  // The owner's own turn done needs no reason: doing it was the point.
  if (action === "done" && humanStage(d) && s.state === "doing" && !note.trim()) note = "本人做完了";
  if (["skip", "done", "reopen"].includes(action) && !note.trim()) throw new HttpError(400, "需要写明原因或说明");
  if (action === "skip" && s.state === "done") throw new HttpError(409, "已完成阶段不能跳过，请先重开");
  if (action === "done" && !["doing", "blocked", "gated"].includes(s.state)) throw new HttpError(409, "只能手动完成进行中、卡住或等确认的阶段");
  if (["hold", "confirm"].includes(action) && s.state !== "gated" && !(action === "confirm" && s.state === "doing" && s.control.question === "done") && !(action === "hold" && s.state === "doing" && s.control.grantedGate)) throw new HttpError(409, "这一段没有等确认的关卡");
  const userId = (await getItem(app, itemId)).userId;
  // The person a stage is handed to said it is done, and it needs the owner's nod (`done: confirm`): the
  // owner is asked, as when an assistant says an owner stage is done.
  if (by.actor === "person" && d.done === "confirm" && (action === "done" || action === "confirm" && s.control.question === "done")) {
    await withdraw(app, s);
    const parts = { ask: `${await displayName(app, by.userId!)}说这一段做完了，确认吗？不对就点“还不行”写意见。`, result: note, evidence: s.evidence, after: true };
    const askId = await question(app, f, d, { ...s, askId: null }, "done", parts, ["确认", "还不行"]);
    await changeStage(app, itemId, stageId, "doing", { askId, waitingOn: "owner", assignee: null, control: { ...s.control, question: "done", reported: true } }, by, note);
    await resetStreak(app, itemId);
    await advanceNow(app, itemId, "承担人说做完了");
    return;
  }
  // The owner deciding on this stage answers the upstream card too.
  s = await dropUpstream(app, s, "本人已经处理了这一段");
  if (["hold", "skip"].includes(action)) await resetGateStreak(app, f.id, stageId, userId);
  if (action === "confirm" && s.control.question === "gate" && !s.control.gateLimit) {
    if (note.trim()) await resetGateStreak(app, f.id, stageId, userId);
    else await agreedGate(app, f.definition, d, userId);
  }
  if (action === "hold" && s.control.grantedGate) {
    await revokeGate(app, f.id, stageId, userId, itemId);
    if (s.control.runId) await stopStageRun(app, s.itemId, s.control.runId);
    s = { ...s, control: { ...await finishUsage(app, s, new Date()), grantedGate: undefined, runId: undefined, question: "gate", confirmed: undefined, reported: false } };
  }
  await resetStreak(app, itemId);
  // A driven stage the owner settles stops what its module runs for it (before its card is withdrawn: they touch different rows).
  if (["done", "skip"].includes(action)) await stageDriver(d)?.cancel(app, itemId);
  await withdraw(app, s);
  const kept = ledgerOf(f);
  if (kept?.wrapsUp(d) && (["done", "skip"].includes(action) || action === "confirm" && s.control.question === "done")) note = [note || "本人确认完成", await kept.roundSummary(app, f)].filter(Boolean).join("\n");
  if (action === "done" || action === "skip" || action === "confirm" && s.control.question === "done") {
    s = { ...s, control: await finishUsage(app, s, new Date()) };
    if (s.control.runId) await stopStageRun(app, s.itemId, s.control.runId);
  }
  if (action === "reopen") { const feedback = await ownerFeedback(app, f, s, note); await reopenNow(app, itemId, stageId, feedback, [], by, feedback); }
  else if (action === "hold") await changeStage(app, itemId, stageId, "gated", { askId: null, control: { ...s.control, reminderAt: now(), reminders: 0 } }, by, note || "本人先别做，暂缓", [], "gate-hold");
  else if (action === "skip" || action === "done" || s.control.question === "done") await finishStage(app, itemId, stageId, action === "skip" ? "skipped" : "done", { askId: null, waitingOn: null, control: { ...s.control, question: undefined, reported: true } }, by, note || "本人确认完成");
  else if (s.control.question === "when") await changeStage(app, itemId, stageId, "pending", { askId: null, waitingOn: null, control: { ...s.control, question: undefined, whenYes: true, whenAttempt: s.attempt + 1 } }, by, note || "本人判断这一段要做");
  else {
    // Letting another round start is not a proxy answer to the person named on its first stage.
    const confirmed = !roundGate(f, s) || !gatePerson(d);
    await changeStage(app, itemId, stageId, "pending", { askId: null, waitingOn: null, control: { ...s.control, question: undefined, gateLimit: undefined, confirmed } }, by, note || "本人同意开始", [], s.control.question !== "gate" ? undefined : s.control.gateLimit ? "limit-agree" : note.trim() ? "gate-agree-note" : "gate-agree");
  }
  await advanceNow(app, itemId, `本人${action}`);
}

export function reopenStage(app: App, itemId: string, stageId: string, reason: string, refs: string[], by: FlowActor, opts: { feedback?: boolean; startedAt?: string } = {}) {
  requireContextOpen("flows", "重开流程阶段");
  return serial(app, itemId, async () => {
    if (opts.startedAt && ((await itemFlow(app, itemId))?.startedAt !== opts.startedAt || (await itemFlow(app, itemId))?.endedAt)) throw new HttpError(409, "流程已有新的状态");
    if (!reason.trim()) throw new HttpError(400, "重开需要原因");
    const f = await itemFlow(app, itemId);
    if (f && definition(f, stageId).acceptance && (by.actor !== "owner" || by.userId !== (await getItem(app, itemId)).userId))
      throw new HttpError(403, "独立验收要由事项主人重新指派");
    if (f && await assertReconcileStage(app, f, await getStage(app, itemId, stageId), by, refs)) {
      const s = await getStage(app, itemId, stageId);
      const d = definition(f, stageId);
      const unblocked = s.state === "blocked" && !s.control.question && !s.control.gateReview && !s.control.budgetExceeded && typeof d.by === "object" && "run" in d.by;
      if (s.state !== "done" && s.state !== "skipped" && !unblocked) throw new HttpError(409, "核对进展时只重开已有新依据的已完成、已跳过或已解除阻塞的助手阶段");
      if (await seqSome(refs, async ref => !await validEvidence(app, ref))) throw new HttpError(400, "核对进展后重开阶段需要可复核的依据");
    }
    await reopenNow(app, itemId, stageId, reason, refs, by, opts.feedback ? reason : undefined);
    if (by.actor === "owner") await resetStreak(app, itemId);
    await advanceNow(app, itemId, "重开阶段");
    return flowView(app, itemId);
  });
}

/** The person a stage is handed to answers its card: done, cannot do it, a word for the record; let it start or hold it; or say whether the reported result is right. */
export async function personAnswer(app: App, f: ItemFlow, d: FlowStage, s: StageRow, kind: string, choice: number | null, text: string, c: Caller) {
  const itemId = f.itemId, to = c.by.actor === "person" ? c.by.userId : undefined;
  const again = (ask: string) => question(app, f, d, { ...s, askId: null }, "person", { ask, plan: true, after: true }, ["做完了", "做不了"], null, to);
  if (kind === "person") {
    if (choice === 0) return actionNow(app, itemId, d.id, "done", callerNote(c, "done", s.control.question, text), c.by);
    if (choice === 1) {
      await changeStage(app, itemId, d.id, "blocked", { askId: null, waitingOn: "owner", control: { ...s.control, question: undefined, reported: true } }, c.by, `${c.name}说做不了${text ? `：${text}` : ""}`);
      await resetStreak(app, itemId);
      return advanceNow(app, itemId, "承担人说做不了");
    }
    // Words without a button go on the stage's record; the card asks again.
    if (text) await changeStage(app, itemId, d.id, s.state, { askId: await again("记下了。做完了点“做完了”；做不了点“做不了”并写原因。") }, c.by, `${c.name}：${text}`);
    return;
  }
  if (kind === "gate") {
    if (choice === 0 || choice === null && text) return actionNow(app, itemId, d.id, "confirm", callerNote(c, "confirm", "gate", text), c.by);
    if (choice === 1) return actionNow(app, itemId, d.id, "hold", callerNote(c, "hold", "gate", text), c.by);
    return;
  }
  if (kind === "done") {
    if (choice === 0) return actionNow(app, itemId, d.id, "confirm", callerNote(c, "confirm", "done", text), c.by);
    // Not done yet: the stage is theirs again, with what they said.
    if (choice === 1 || text) await changeStage(app, itemId, d.id, "doing", { askId: await again("你说还没做完。做完了点“做完了”；做不了点“做不了”并写原因。"), control: { ...s.control, question: "person", reported: false } }, c.by, `${c.name}说还没做完${text ? `：${text}` : ""}`);
  }
}
// A button's label is the carrier's own words now (stage_report choices): matched literally.
export const answerText = (ask: Ask) => (ask.answer ?? "").replace(new RegExp(`^${ask.options[ask.choice ?? -1]?.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") ?? "(?!)"}[：:，,\\s]*`), "").trim();

/** Git checks enter the same item queue as owner actions and revalidate the checked attempt. */
export function completeBySignal(app: App, itemId: string, stageId: string, note: string, evidence: string[], expected: { startedAt: string; attempt: number; enteredAt: string | null; type: string; work?: string; pluginEvidence?: StageControl["pluginEvidence"]; current?: () => boolean | Promise<boolean> }) {
  return serial(app, itemId, async () => {
    const f = await itemFlow(app, itemId);
    if (!f || f.endedAt || f.startedAt !== expected.startedAt) return false;
    const d = definition(f, stageId), s = await getStage(app, itemId, stageId);
    if (s.state !== "doing" || s.attempt !== expected.attempt || s.enteredAt !== expected.enteredAt ||
      !(typeof d.done === "object" && "signal" in d.done && d.done.signal === expected.type) ||
      (!humanStage(d) && d.by !== "wait") || await expected.current?.() === false || expected.work !== undefined && (await findObject(app, await getItem(app, itemId), "code-work"))?.ref !== expected.work) return false;
    await withdraw(app, s);
    await finishStage(app, itemId, stageId, "done", { askId: null, waitingOn: null, evidence: [...new Set([...s.evidence, ...evidence])], control: { ...s.control, pluginEvidence: expected.pluginEvidence, question: undefined, reported: true } }, host, note, evidence);
    await advanceNow(app, itemId, "完成信号");
    return true;
  });
}
