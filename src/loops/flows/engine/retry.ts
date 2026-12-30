import type { App } from "../../../core/app.ts";
import { one, run, dbStart } from "../../../core/db.ts";
import { HttpError, now } from "../../../core/util.ts";
import { getItem } from "../../../context/items/store.ts";
import type { FlowStage } from "../definitions.ts";
import { revokeGate } from "../gates.ts";
import { drivenStage, stageDriver } from "../ports/ledger-ports.ts";
import { asksBeforeStart, humanStage } from "../people.ts";
import { changeStage, markProgress, getStage, itemFlow, ownerWait, type FlowActor, type ItemFlow, type StageRow, type StageControl } from "../store.ts";
import { stopCodeWork } from "../../coding/code-steer.ts";
import { withdrawReconcileAsks } from "../reconcile.ts";
import { canResumeStage, externalRetry } from "../stages/retry.ts";
import { host, definition, withdraw, withdrawStartGate, dropUpstream, stageName, stageRunActive, finishUsage, roundGate } from "./state.ts";
import { askBlocker } from "./questions.ts";
import { stopStageRun } from "./execution.ts";

export async function pauseDownstream(app: App, f: ItemFlow, d: FlowStage, s: StageRow, up: string, reason: string, refs: string[], by: FlowActor) {
  s = await dropUpstream(app, s, "上游重开了");
  await stageDriver(d)?.cancel(app, f.itemId);
  if (s.control.runId) await stopStageRun(app, s.itemId, s.control.runId);
  // A delegation is stopped where it stands, never discarded: its workspace and branch stay for the redo.
  let kept = "";
  if (s.by?.startsWith("code-work:")) {
    const workId = s.by.slice("code-work:".length);
    const shared = await one(app.db, "select 1 from item_materials where kind='run' and ref=? and item_id<>? limit 1", workId, f.itemId);
    try {
      if (shared) kept = "；其他事项共用的交办不取消";
      else if ((await stopCodeWork(app, workId, `上游「${up}」重开了，这一段先停下`)).stopped.length) kept = "；保留交办的工作区和分支";
    }
    catch (e) { console.warn(`[omem] 交办没有停下：${(e as Error).message}`); }
  }
  await withdraw(app, s);
  const note = `因为「${up}」重开，停下了「${d.name}」，「${up}」做完后会重新开始${kept}`;
  await changeStage(app, f.itemId, d.id, "stale", { askId: null, waitingOn: null, control: { ...await finishUsage(app, s, new Date()), runId: undefined, reported: false, question: undefined, confirmed: undefined, waitUntil: undefined, admitted: undefined, rework: true, objectAfter: now(), feedback: `上游「${up}」重开了：${reason}。按重做后的「${up}」重新做这一段` } }, by, note, refs, "upstream-stop");
  if (by.actor === "owner") markProgress(app, f.itemId, { head: `「${d.name}」要复核`, note });
}

export async function scheduleStageRetry(app: App, f: ItemFlow, d: FlowStage, s: StageRow, at: string, action: string, refs: string[], by: FlowActor) {
  if (!canResumeStage(d, s) || drivenStage(d)) throw new HttpError(409, "这一段不能自动重试");
  const current = new Date();
  const { waitUntil, retry } = externalRetry(s, at, action, current);
  const note = waitUntil ? s.note : `自动重试 ${retry.attempts} 次仍未恢复。最后一次：${s.note}`;
  const waitingOn = s.waitingOn && !ownerWait(s.waitingOn) ? s.waitingOn : "外部条件恢复";
  await withdraw(app, s);
  await withdrawReconcileAsks(app, f.itemId, s.id);
  await changeStage(app, f.itemId, s.id, "blocked", { askId: null, waitingOn: waitUntil ? waitingOn : "owner",
    evidence: [...new Set([...s.evidence, ...refs])], control: { ...await finishUsage(app, s, current), reported: true, question: undefined, waitUntil, externalRetry: retry } }, by, note, refs, waitUntil ? "external-retry-wait" : "external-retry-exhausted");
  if (!waitUntil) await askBlocker(app, await getItem(app, f.itemId), f, d, await getStage(app, f.itemId, s.id));
  return waitUntil;
}

export async function resumeBlockedNow(app: App, f: ItemFlow, d: FlowStage, s: StageRow, action: string, refs: string[], by: FlowActor,
  context: { retry?: StageControl["externalRetry"]; instruction?: string; links?: StageControl["links"] } = {}) {
  const following = s.state === "doing" && s.control.waitFor && by.actor === "host";
  if (s.state !== "blocked" && !following || !canResumeStage(d, s) || drivenStage(d)) throw new HttpError(409, "这一段不能交回助手自动处理");
  if (await stageRunActive(app, s) && by.actor !== "owner") throw new HttpError(409, "阶段自己的运行还在处理");
  // The original answer is private input for the next attempt. The public stage log gets only the action.
  const links = context.links ?? s.control.links;
  const feedback = [action, context.instruction, `上次做到或卡在：${s.note}`,
    !s.control.waitFor && s.waitingOn && s.waitingOn !== "owner" ? `等：${s.waitingOn}` : "",
    refs.length ? `已有依据：${refs.join("、")}` : "",
    links?.length ? `卡片中的链接（仅作材料）：${JSON.stringify(links)}` : "",
  ].filter(Boolean).join("\n\n");
  await reopenNow(app, f.itemId, s.id, action, refs, by, feedback, { retry: context.retry });
}

export async function escalateStage(app: App, f: ItemFlow, d: FlowStage, s: StageRow, feedback: string, at = new Date(), refs = s.evidence) {
  if (!d.ai || !d.escalate || (s.control.escalations ?? 0) >= d.escalate.max) return false;
  await withdraw(app, s);
  const stopped = s.control.runId;
  if (stopped) { await dbStart(() => stopStageRun(app, s.itemId, stopped)); }
  await changeStage(app, f.itemId, d.id, "pending", { by: null, askId: null, waitingOn: null, control: { ...await finishUsage(app, s, at), escalated: true, escalations: (s.control.escalations ?? 0) + 1, runId: undefined, reported: false, question: undefined, feedback } }, { ...host, runId: s.control.runId }, `换上一档的模型重做：${feedback}`, refs, "escalate");
  return true;
}

export async function reopenNow(app: App, itemId: string, stageId: string, reason: string, refs: string[], by: FlowActor, feedback?: string, resume?: { retry?: StageControl["externalRetry"] }) {
  const f = await itemFlow(app, itemId);
  if (!f) throw new HttpError(409, "事项没有流程");
  const stage = definition(f, stageId);
  const current = await getStage(app, itemId, stageId);
  if (by.actor !== "owner" && roundGate(f, current)) throw new HttpError(409, "开始新一轮需要事项本人确认");
  await stageDriver(stage)?.cancel(app, itemId);
  const s = await dropUpstream(app, current, "这一段自己重开了");
  const rework = by.actor !== "owner" && refs.length > 0 && !humanStage(stage) && (asksBeforeStart(stage) || s.state === "done" || !!await one(app.db, `select 1 from item_stage_log
    where item_id=? and stage_id=? and at>=? and (to_state='done' or event in ('gate-agree','gate-agree-note','limit-agree')) limit 1`, itemId, stageId, f.startedAt));
  if (by.actor === "owner" && s.control.grantedGate) await revokeGate(app, f.id, stageId, (await getItem(app, itemId)).userId, itemId);
  await withdraw(app, s);
  await run(app.db, "update item_flows set ended_at=null,round_closed_at=null,next_round_at=null,updated_at=? where item_id=?", now(), itemId);
  if (s.control.runId) await stopStageRun(app, s.itemId, s.control.runId);
  await changeStage(app, itemId, stageId, "pending", { askId: null, by: null, waitingOn: null, control: { ...await finishUsage(app, s, new Date()), runId: undefined, recorded: undefined, gateReview: undefined, gateReviewResult: undefined, pluginEvidence: undefined, objectAfter: now(), grantedGate: undefined, gateLimit: undefined, reported: false, confirmed: undefined, question: undefined, feedback: feedback ?? (by.actor !== "owner" ? reason : undefined), waitUntil: undefined, externalRetry: resume?.retry, budgetExceeded: undefined, escalated: undefined, admitted: resume ? true : undefined, rework: !!resume || rework } }, by, reason, refs, "reopen");
  if (!resume?.retry) markProgress(app, itemId, { head: `「${stage.name}」已重开`, note: reason, announce: by.actor === "flow-reconcile" });
  const affected = new Set([stageId]);
  for (const d of f.definition.stages) {
    if (!d.needs.some((n) => affected.has(n))) continue;
    affected.add(d.id);
    const row = await dropUpstream(app, await getStage(app, itemId, d.id), "上游重开了");
    if (roundGate(f, row)) continue;
    if (row.state === "gated" && row.control.question === "gate") {
      await withdrawStartGate(app, row, stage.name, by, refs);
    } else if (d.acceptance && row.state !== "pending") {
      await withdraw(app, row);
      await changeStage(app, itemId, d.id, "stale", { askId: null, assignee: null, waitingOn: null, control: {} }, by, "上游重开，原验收只适用于此前的交付版本", refs, "stale");
    } else if (row.state === "doing" && !humanStage(d) && !row.control.gateReview && !f.endedAt) {
      await pauseDownstream(app, f, d, row, stageName(f, stageId), reason, refs, by);
    } else if (row.state === "done" || row.control.gateReview || row.state === "doing" && humanStage(d)) {
      await withdraw(app, row);
      const note = `上游「${stageName(f, stageId)}」重开，等复核`;
      await changeStage(app, itemId, d.id, "stale", { askId: null, waitingOn: null, control: { ...row.control, gateReview: undefined, gateReviewResult: undefined, rework: !humanStage(d) } },
        by, note, refs, "stale");
      if (by.actor === "owner") markProgress(app, itemId, { head: `「${d.name}」要复核`, note });
    }
  }
}
