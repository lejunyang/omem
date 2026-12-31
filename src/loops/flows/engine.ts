import { seqFlatMap } from "../../core/seq.ts";
import { mark } from "../../kernel/base/diagnostics/loop-monitor.ts";
import { decisionMakers } from "../../kernel/identity/decisions.ts";
import { continuedUpstream, overrideStageGate } from "./plugins/gates.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import { itemAccess, requireItem } from "../../context/items/access.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { all, one, run, dbTurnAtFirstQuery, dbTurn, dbBegun, dbEvent } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { HttpError, json, now } from "../../core/util.ts";
import { getAsk, registerAskHandler, waitForAnswer } from "../../kernel/asks/asks.ts";
import { getRun, registerHandler } from "../../kernel/agent/run/runs.ts";
import type { Execution } from "../../kernel/agent/execution.ts";
import { roleNames, type RoleName } from "../../core/config.ts";
import { findAgentSpec, readSkill, skillUsable } from "../../kernel/agent/prompt/specs.ts";
import { blocked, delivering, reminderCause } from "../../context/items/members/reminder-budget.ts";
import { getItem, isClosed } from "../../context/items/store.ts";
import { hasRunner, runnerApproved, flowAppliesTo, flowSpaces, parseFlow, readFlow, saveFlow } from "./definitions.ts";
import { stageOfRun } from "./objects.ts";
import { attachLedgers, ledgerOf, requireLedger, stageDriver } from "./ports/ledger-ports.ts";
import { resetGateStreak, revokeGate } from "./gates.ts";
import { initFollow } from "./follow/index.ts";
import { checkPeopleForItem, displayName } from "./people.ts";
import { atomic, changeStage, held, getStage, itemFlow, itemStages, ownerWait, type FlowActor } from "./store.ts";
import { inlineDefinition, inlineId, type InlineStart } from "./inline.ts";
import { pendingReconcileAsk, queueReconcile, reconcileReminder, withdrawReconcileAsks } from "./reconcile.ts";
import { itemFlowSpaces } from "./spaces.ts";
import { observableOwnerTurn } from "./owner-turn.ts";
import { unmetNeed } from "./prerequisites.ts";
import { attachBlockerReviews, queueTimedOwnerReconcile } from "./blocker-review.ts";
import { ownerActiveToday } from "./delivery.ts";
import { stageCardText } from "./stages/card.ts";
import { host, serial, running, definition, resetStreak, withdraw, dropUpstream, roundComplete } from "./engine/state.ts";
import { studyOperation, answerUpstream, answerBlockerNow, type Caller, ownerFeedback, actionNow, personAnswer, answerText } from "./engine/actions.ts";
import { question, blockerCard } from "./engine/questions.ts";
import { localStage, type StageItem, batchTask, prepareStage } from "./engine/execution.ts";
import { roundNow, advance, advanceNow, reportStage, RECONCILED_DONE, loadItemListeners } from "./engine/advance.ts";
import { flowView } from "./engine/view.ts";
import { findSpace } from "../../core/spaces.ts";
import { tierIdOf } from "../../context/items/tracking/classify.ts";
import { requireFlowEdit } from "./team/access.ts";
import { stagesFor } from "./team/stages.ts";
import { noticeItem, refreshStartAsks } from "./team/start-asks.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { requireContextOpen } from "../../kernel/modules/context-classes.ts";

export { flowOperation } from "./engine/state.ts";
export { studyOperation, answerBlockerNow, advanceFlowNow, startRound, followStudyNow, type OwnerAction, stageCaller, recordStage, signStageTest, ownerAction, updateStageBudget, reopenStage, completeBySignal } from "./engine/actions.ts";
export { blockerCard, blockerOptions } from "./engine/questions.ts";
export { scheduleStageRetry, resumeBlockedNow } from "./engine/retry.ts";
export { stageItemsOf } from "./engine/execution.ts";
export { advance, type StageReport, reportStage, stopFlow, stopFlowNow, proposeFlow } from "./engine/advance.ts";
export { flowView, flowStageCards } from "./engine/view.ts";

registerAskHandler("study-next-round", async (app, ask, ctx) => {
  const f = await running(app, String(ctx.itemId));
  const by = { actor: ask.answeredBy === "supervisor" ? "supervisor" : "owner", userId: ask.userId };
  const s = await getStage(app, f.itemId, String(ctx.stageId));
  await run(app.db, "update item_stages set ask_id=null where item_id=? and stage_id=?", f.itemId, s.id);
  if (ask.choice === 0) await roundNow(app, f, by, new Date());
}, async (app, ask, ctx, by, answer) => {
  requireContextOpen("flows", "答研究的下一轮卡");
  const f = await requireLedger().checkGate(app, ask, ctx, by, answer.choice, answer.choice === 0);
  if (answer.choice === null || !f.roundClosedAt || !await roundComplete(app, f)) throw new HttpError(409, "请在本轮完成后选择是否开始下一轮");
}, (app, ctx, answer) => studyOperation(app, String(ctx.itemId), answer));

export async function startFlow(app: App, itemId: string, flowId: string | InlineStart, by: FlowActor, runSpaces: string[] | null = null) {
  // Flows need items (flows/context/declarations.ts): with items off no flow starts on one (the owner's 12-18 call).
  requireContextOpen("flows", "开始流程");
  attachFlows(app);
  return serial(app, itemId, async () => {
    const item = by.userId ? await requireItem(app, itemId, by.userId, "flow") : await getItem(app, itemId);
    const range = by.userId ? await spacesWithCapability(app, by.userId, "flows.view") : null;
    const visibleSpaces = range && new Set(runSpaces ? range.filter(id => runSpaces.includes(id)) : range);
    const f = typeof flowId === "string" ? await readFlow(app, flowId, visibleSpaces) : inlineDefinition(flowId, item.title);
    if (typeof flowId === "string" && inlineId(f.id)) throw new HttpError(400, "这个 id 留给一次性流程，请更换模板 id");
    if (isClosed(item.status)) throw new HttpError(409, "事项已结束");
    if (hasRunner(f) && !await runnerApproved(app, f)) throw new HttpError(403, "含插件运行器的流程需要本人确认");
    if (visibleSpaces && !await flowAppliesTo(app, f, item)) throw new HttpError(400, "这个流程不适用于该事项");
    if (f.space && !(await flowSpaces(app, f))!.has(item.spaceId)) throw new HttpError(400, `这份流程归「${(await findSpace(app, f.space))?.name ?? f.space}」，只能用在它和它下面的仓库空间`);
    // Stages for some tiers only: the item goes with the ones its tier has, the rest wait in `changes` (team/stages.ts).
    const tiered = f.stages.some((s) => s.tiers);
    const definition = tiered ? { ...f, stages: stagesFor(f.stages, await tierIdOf(app, itemId)) } : f;
    // Everyone the flow names must be able to take this item's stages: an active person who can read it.
    await checkPeopleForItem(app, definition.stages, item);
    if (by.userId && item.userId !== by.userId) throw new HttpError(403, "只能开始自己的事项流程");
    if ((await itemFlow(app, itemId))?.endedAt === null) throw new HttpError(409, "事项已经在走一个流程");
    await atomic(app, async () => {
      for (const s of await itemStages(app, itemId)) { await withdraw(app, s); await dropUpstream(app, s, "重新开始了流程"); }
      await withdrawReconcileAsks(app, itemId);
      await run(app.db, "delete from item_stages where item_id=?", itemId);
      const at = now();
      await run(app.db, `insert into item_flows(item_id,flow_id,definition,started_at,started_by,updated_at,round_started_at,changes) values(?,?,?,?,?,?,?,?) on conflict(item_id) do update set flow_id=excluded.flow_id,definition=excluded.definition,changes=excluded.changes,started_at=excluded.started_at,ended_at=null,auto_streak=0,card=null,started_by=excluded.started_by,updated_at=excluded.updated_at,round=1,round_started_at=excluded.round_started_at,round_closed_at=null,next_round_at=null`, itemId, f.id, JSON.stringify(definition), at, by.actor, at, at, tiered ? JSON.stringify({ stages: f.stages, edits: [] }) : null);
    });
    for (const d of definition.stages) await changeStage(app, itemId, d.id, "pending", {}, by, "加入流程");
    // The matter gets its 「关注」 (only reading) if it has none: its groups, one context, later replies.
    try { await (await loadItemListeners()).flowStarted(app, itemId); } catch (e) { console.warn(`[omem] 没能给事项建关注：${(e as Error).message}`); }
    const started = (await itemFlow(app, itemId))!;
    await ledgerOf(started)?.followRound(app, started, by.runId);
    await initFollow(app, itemId, true);
    await advanceNow(app, item.id, "开始流程");
    return flowView(app, itemId);
  });
}

registerAskHandler("flow-stage", async (app, ask, ctx) => {
  const itemId = String(ctx.itemId), stageId = String(ctx.stageId);
  const f = await running(app, itemId), d = definition(f, stageId), s = await getStage(app, itemId, stageId);
  const supervised = !!ctx.supervisorTaskId && ask.answeredBy === "supervisor" && ask.answeredBy !== ask.userId;
  const by = { actor: supervised ? "supervisor" : "owner" };
  const who = supervised ? "跟进助手" : "本人";
  if (ctx.kind === "upstream") return answerUpstream(app, f, d, s, ask.choice === 0);
  if (ctx.kind === "blocked") {
    await answerBlockerNow(app, f, d, s, ask, String(ctx.action || d.note || s.note));
    await app.emit({ type: "changed", entity: "item", id: itemId });
    return;
  }
  if ((ctx.kind === "gate" || ctx.kind === "when") && ask.options[ask.choice ?? -1]?.label === RECONCILED_DONE)
    return actionNow(app, itemId, stageId, "done", `本人确认已做完：${s.note.replace(/^核对依据：/, "")}`, { actor: "owner", userId: ask.userId });
  // A card put to the person a stage is handed to (or the item's owner's own “到你了” of such a stage).
  const person = typeof ctx.person === "string" ? ctx.person : null;
  if (person || ctx.kind === "person") {
    const caller: Caller = person ? { by: { actor: "person", userId: person }, name: await displayName(app, person), proxy: null } : { by: { actor: "owner", userId: ask.userId }, name: "本人", proxy: null };
    return personAnswer(app, f, d, s, String(ctx.kind), ask.choice, answerText(ask), caller);
  }
  let text = answerText(ask) || (supervised && ask.choice === 1 ? "请重新核对阶段结果和依据" : "");
  // Words without a button: on "start?" they start the stage with them, on "done?" they send it back
  // with them; the owner's own stage takes only its buttons.
  const free = ask.choice == null && !!text;
  const skip = ctx.kind === "gate" && ask.choice === 2 || ["owner", "when"].includes(String(ctx.kind)) && ask.choice === 1 || ctx.kind === "skip";
  const refusal = ctx.kind === "done" && (ask.choice === 1 || free) || ctx.kind === "refuse";
  if (skip || refusal) {
    if (skip) await resetGateStreak(app, f.id, stageId, ask.userId);
    if (!text) {
      const kind = skip ? "skip" : "refuse";
      const askId = await question(app, f, d, { ...s, askId: null }, kind, { ask: skip ? "为什么跳过？请写原因。" : "哪里还不行？请写意见，会带给重做的那一次。" }, []);
      await changeStage(app, itemId, stageId, s.state, { askId, control: { ...s.control, question: kind } }, by, "等本人补充原因"); await resetStreak(app, itemId); return;
    }
    if (skip) await actionNow(app, itemId, stageId, "skip", text, by);
    else {
      text = await ownerFeedback(app, f, s, text);
      if (s.control.grantedGate) await revokeGate(app, f.id, stageId, ask.userId, itemId);
      await resetStreak(app, itemId);
      if (s.attempt >= 3) await changeStage(app, itemId, stageId, "blocked", { askId: null, waitingOn: "owner", control: { ...s.control, question: undefined, reported: true } }, by, `三次仍未确认：${text}`, [], "refuse");
      else {
        await changeStage(app, itemId, stageId, "pending", { askId: null, waitingOn: null, control: { ...s.control, question: undefined, confirmed: !s.control.grantedGate, grantedGate: undefined, feedback: text, objectAfter: now(), reported: false, escalated: undefined } }, by, `${who}要求重做：${text}`, [], "refuse");
        await advanceNow(app, itemId, `${who}要求重做`);
      }
    }
  } else if (ask.choice === 0 || free && ["gate", "when"].includes(String(ctx.kind))) await actionNow(app, itemId, stageId, ctx.kind === "owner" ? "done" : "confirm", ctx.kind === "gate" ? text : text || `${who}确认`, by);
  else if (ctx.kind === "gate" && ask.choice === 1) await actionNow(app, itemId, stageId, "hold", text, by);
}, async (app, ask, ctx, by, answer) => {
  if (by === "supervisor" && ask.userId !== by) {
    const f = await requireLedger().checkGate(app, ask, ctx, by, answer.choice, true);
    const stage = String(ctx.stageId);
    if (ctx.kind !== "done" || definition(f, stage).confirm !== "supervisor" || (await getStage(app, f.itemId, stage)).control.question !== "done")
      throw new HttpError(403, "这一关需要事项本人确认");
    return;
  }
  if (ask.userId !== by) throw new HttpError(403, "流程关卡只能由事项本人回答");
  const itemId = String(ctx.itemId);
  // A card put to the person a stage is handed to: theirs to answer while they can still read the item
  // and the stage is still theirs.
  if (typeof ctx.person === "string") {
    if (ctx.person !== by || !await itemAccess(app, by, await getItem(app, itemId), "read") || (await getStage(app, itemId, String(ctx.stageId))).assignee !== by) throw new HttpError(403, "这张卡已经不归你回答");
  } else if ((await requireItem(app, itemId, by, "flow")).userId !== by) throw new HttpError(403, "流程关卡只能由事项本人回答");
  const f = await running(app, itemId);
  const s = await getStage(app, itemId, String(ctx.stageId));
  const current = ctx.kind === "upstream" ? s.control.upstream?.askId === ask.id && s.state === "doing" : s.askId === ask.id && (ctx.kind === "blocked" ? s.state === "blocked" && !s.control.gateReview : s.control.question === ctx.kind);
  if (f.startedAt !== ctx.startedAt || !current) throw new HttpError(409, "流程关卡已变化");
}, (app, ctx, answer) => serial(app, String(ctx.itemId), answer));

registerAskHandler("flow-plugin-gate", async (app, ask, ctx) => {
  const item = String(ctx.itemId), stage = String(ctx.stageId);
  if (ask.choice === 0) await overrideStageGate(app, item, stage, ask.id, ask.userId);
  await advanceNow(app, item, "本人处理插件检查");
}, async (app, ask, ctx, by) => {
  // Cards saved before answer policies were recorded also need today's permission check.
  if (by !== ask.userId || !(await decisionMakers(app, { action: "flow.gate-override", itemId: String(ctx.itemId) })).includes(by))
    throw new HttpError(403, "只有能操作该事项的系统主人可以例外放行");
  const item = String(ctx.itemId), s = await getStage(app, item, String(ctx.stageId));
  const f = await running(app, item);
  if (s.askId !== ask.id || s.state !== "blocked" || !s.control.gateReview)
    throw new HttpError(409, "这次检查已经处理");
  const d = definition(f, s.id);
  // The card captures a host-accepted result, including an owner-approved continuation
  // or an out-of-order record. Only a later reopen can invalidate its upstream inputs.
  // Older cards could survive an unanswered upstream question. Recover explicit decisions from their log.
  if ((ctx.completion === "regular" || ctx.completion === undefined) && !s.control.recorded
      && unmetNeed(f.definition.stages, d.needs, await itemStages(app, item)) && !await continuedUpstream(app,s))
    throw new HttpError(409, "旧结果需要复核");
  const upstream = new Set(d.needs);
  for (const stage of [...f.definition.stages].reverse()) {
    if (upstream.has(stage.id)) for (const id of stage.needs) upstream.add(id);
  }
  if (upstream.size && await one(app.db, `select 1 from item_stage_log where item_id=? and at>=? and id>?
    and event='reopen' and stage_id in (${[...upstream].map(() => "?").join(",")}) limit 1`,
    item, ask.createdAt, Number(ctx.logId ?? 0), ...upstream)) throw new HttpError(409, "上游已重开，结果需要复核");
}, (app, ctx, answer) => serial(app, String(ctx.itemId), answer));

registerAskHandler("flow-save", async (app, ask, ctx) => {
  if (ask.answeredBy !== ask.userId || ask.choice !== 0) return;
  const author = typeof ctx.by === "string" ? ctx.by : ask.userId;
  const raw = String(ctx.raw), f = parseFlow(raw, false);
  await requireFlowEdit(app, author, f.id, f);
  await saveFlow(app, raw, ask.userId, true, author);
}, async (app, ask, ctx, by, answer) => {
  if (ask.userId !== by) throw new HttpError(403, "只有这份草稿的确认人可以决定是否启用");
  if (answer.choice !== 0) return;
  const f = parseFlow(String(ctx.raw), false);
  await requireFlowEdit(app, by, f.id, f);
  if (typeof ctx.by === "string" && ctx.by !== by) await requireFlowEdit(app, ctx.by, f.id, f);
});

export async function flowReminders(app: App, at = new Date()) {
  if (!contextActive("flows")) return;
  attachFlows(app);
  await refreshStartAsks(app);
  for (const { item_id: id } of await all<{ item_id: string }>(app.db, "select item_id from item_flows where ended_at is null")) await serial(app, id, async () => {
    // Recover terminal runs missed during downtime, then remind only the still-waiting stages.
    await advanceNow(app, id, "例行检查", at);
    if ((await itemFlow(app, id))?.endedAt) return;
    const item = await getItem(app, id);
    let activeToday: boolean | undefined;
    for (const s of await itemStages(app, id)) {
      // A stage someone else holds reminds them, not the item's owner.
      const holder = held(s) ? s.assignee : null;
      if (!["gated", "blocked"].includes(s.state) && !(s.state === "doing" && (s.by === "owner" || s.control.question === "done" || !!holder))) continue;
      if (s.control.waitFor || s.control.externalRetry && s.control.waitUntil) continue;
      if (s.state === "blocked" && !ownerWait(s.waitingOn) && !await pendingReconcileAsk(app, (await itemFlow(app, id))!, s)) continue;
      const n = s.control.reminders ?? 0;
      if (at.getTime() - Date.parse(s.control.reminderAt ?? s.since) < app.config.flows.staleDays * 86400_000 * 2 ** n) continue;
      if (!holder && ["gated", "blocked"].includes(s.state) && (activeToday ??= await ownerActiveToday(app, item, at))) continue;
      const f = (await itemFlow(app, id))!, d = definition(f, s.id);
      if (observableOwnerTurn(d, s)) continue;
      const card = (await pendingReconcileAsk(app, f, s))?.stageCard ?? (s.askId ? (await getAsk(app, s.askId)).stageCard : undefined) ?? (s.state === "blocked" ? blockerCard(app, item, d, s) : undefined);
      const userId = holder ?? item.userId;
      // An ordinary hand-off asks for progress. A gate, specific blocker or version review asks for a different decision.
      const key = s.state === "doing" && !d.acceptance ? undefined :
        "stage:" + JSON.stringify([f.startedAt, f.round, s.id, s.state, s.control.assignment, s.askId, s.since]);
      const target = { userId, itemId: id, key, lastProgressAt: s.since };
      const result = await delivering(app, userId, async () => {
        if (await blocked(app, [target], at, false)) return;
        return notify(app, { userId, cause: reminderCause(target), since: at.toISOString(), title: card ? `${card.title} · ${item.title}` : `「${item.title}」还停在「${d.name}」`, body: [card ? stageCardText(card) : s.note, await reconcileReminder(app, f, s)].filter(Boolean).join("\n\n"), urgency: "later", link: `#/items/${id}/flow?stage=${encodeURIComponent(s.id)}` });
      });
      if (!result) continue;
      await changeStage(app, id, s.id, s.state, { control: { ...s.control, reminders: n + 1, reminderAt: at.toISOString() } }, host, s.note);
    }
    if (!await queueTimedOwnerReconcile(app, id, at)) await queueReconcile(app, id, at);
  });
}

const attached = new WeakSet<App>();
export function attachFlows(app: App) {
  if (!contextActive("flows") || attached.has(app)) return;
  attached.add(app);
  attachLedgers(app);
  attachBlockerReviews(app);
  const listener = (e: AppEvent) => dbTurnAtFirstQuery(async () => {
    if (!contextActive("flows")) return;
    if (e.type === "changed" && e.entity === "item") {
      await noticeItem(app, e.id);
      const f = await itemFlow(app, e.id);
      if (f && !f.endedAt && isClosed((await getItem(app, e.id)).status)) { void dbTurn(() => advance(app, e.id, "事项关闭")).catch((err) => console.warn(`[omem] 事项关闭时结束流程失败：${(err as Error).message}`)); await dbBegun(); }
      return;
    }
    if (e.type !== "run" && e.type !== "ask" && !(e.type === "run-event" && (e.event.type === "flow-push" ||
      e.event.type === "status" && (e.event.data as { phase?: string } | null)?.phase === "environment")) && !(e.type === "changed" && ["code-task", "design"].includes(e.entity))) return;
    const ids = new Set<string>();
    const runIds = new Set<string>();
    let source: string | undefined, answered: string | undefined;
    if (e.type === "run" || e.type === "run-event") {
      const r = await getRun(app, e.runId);
      if (typeof r.input.itemId === "string" && ["flow-stage", "flow-runner", "study-trial"].includes(r.kind)) ids.add(r.input.itemId);
      runIds.add(r.id);
      if (typeof r.input.continueFrom === "string") runIds.add(r.input.continueFrom);
      if (r.parentId) runIds.add(r.parentId);
      source = r.kind === "flow-stage" ? r.id : r.parentId ?? undefined;
    } else if (e.type === "ask") {
      const ask = await getAsk(app, e.id);
      if (ask.handler?.startsWith("flow-")) return;
      if (ask.status === "answered" && !ask.handler && !ask.conversationId && !ask.askedBy && !ask.consumed) answered = ask.id;
      if (e.status === "pending" && ask.handler === "review-done" && ask.runId && ask.options.some(o => o.label === "确认并推送")) {
        const work = await getRun(app, ask.runId);
        runIds.add(String(work.input.continueFrom ?? work.id));
      }
      source = ask.runId ?? json<{ blockingRunId?: string }>((await one<{ context: string }>(app.db,
        "select context from asks where id=?", ask.id))?.context, {}).blockingRunId;
      if (source && ask.stageCard?.linked) runIds.add(source);
    } else if (e.entity === "code-task") runIds.add(e.id);
    else {
      const d = await one<{ item_id: string | null; work_id: string | null }>(app.db, "select item_id,work_id from designs where id=?", e.id);
      if (d?.item_id) ids.add(d.item_id);
      if (d?.work_id) runIds.add(d.work_id);
    }
    // A question need not be attached to the item. Wake only the stage following this exact run.
    if (source) for (const carrier of await all<{ input: string }>(app.db,
      "select input from runs where kind='flow-stage' and id in (?, (select parent_id from runs where id=?))", source, source)) {
      const input = JSON.parse(carrier.input) as { itemId?: string; items?: { itemId: string }[]; stageId: string };
      for (const row of input.items ?? [input]) {
        if (!row.itemId || ids.has(row.itemId)) continue;
        const stage = await one<{ control: string }>(app.db, `select control from item_stages
          where item_id=? and stage_id=? and state in ('blocked','doing')`, row.itemId, input.stageId);
        const link = json<{ waitFor?: { run: string; question?: string } }>(stage?.control, {}).waitFor;
        if (!link || link.run !== source && !runIds.has(link.run)) continue;
        // The stage takes this answer. Do not also tell the user that the finished carrier has no way to continue.
        if (answered && link.question === answered) await waitForAnswer(app, answered, 0);
        ids.add(row.itemId);
      }
    }
    for (const r of runIds) for (const m of await all<{ item_id: string }>(app.db, "select m.item_id from item_materials m join item_flows f on f.item_id=m.item_id where m.kind='run' and m.ref=? and f.ended_at is null", r)) ids.add(m.item_id);
    for (const id of ids) if ((await itemFlow(app, id))?.endedAt === null) { void dbTurn(() => advance(app, id, e.type === "run" ? `运行 ${e.status}` : e.type === "run-event" ? e.event.type === "flow-push" ? "编码交办已推送" : "运行环境变化" : e.type === "ask" ? "原提问变化" : e.entity)).catch((err) => console.warn(`[omem] 流程推进失败：${(err as Error).message}`)); await dbBegun(); }
  });
  // Due jobs are taken directly from the deadline index even when every background slot is busy.
  let sweeping = false;
  const deadlines = setInterval(async () => dbEvent(async () => {
    if (!contextActive("flows") || sweeping) return;
    sweeping = true;
    mark("定时：流程期限");
    try {
      const due = await all<{item_id:string}>(app.db, `select s.item_id from item_stages s join item_flows f on f.item_id=s.item_id where state='doing' and f.ended_at is null
        and json_extract(control,'$.runnerDeadline') <= ? and json_extract(control,'$.reported') is not 1
        order by json_extract(control,'$.runnerDeadline') limit 32`, Date.now());
      await Promise.all([...new Set(due.map(r => r.item_id))].map(id => dbTurn(() => advance(app,id,"运行器到期"))));
    } catch (e) { console.warn("[omem] 检查运行器期限失败", e); }
    finally { sweeping = false; }
  }), 1000).unref();
  app.events.once("close", () => clearInterval(deadlines));
  app.events.on("event", listener);
  app.events.once("close", () => { app.events.off("event", listener); attached.delete(app); });
}

export const runFlowStage: Parameters<typeof registerHandler>[1] = async (ctx) => {
  if (!contextActive("flows")) return { quiet: true, summary: "流程已关闭，不执行阶段" };
  const input = ctx.run.input;
  Object.assign(input, (await getRun(ctx.app, ctx.run.id)).input);
  const stageId = String(input.stageId);
  const listed = Array.isArray(input.items) && input.items.length ? input.items as StageItem[] : null;
  const entries = listed ?? [{ itemId: String(input.itemId), flowStartedAt: String(input.flowStartedAt) } as StageItem];
  const ready: StageItem[] = [];
  for (const e of entries) if (await prepareStage(ctx, e.itemId, stageId, e.flowStartedAt)) ready.push(e);
  if (!ready.length) return { quiet: true, summary: "阶段已有新的状态或等待新的开始条件，不再执行这次运行" };
  // Several items at once: the ones still waiting for this run, each with its own part of the task.
  if (listed) {
    await run(ctx.app.db, "update runs set input=json_set(input,'$.items',json(?)) where id=?", JSON.stringify(ready), ctx.run.id);
    input.items = ready;
    if (ready.length > 1) input.task = batchTask(definition((await itemFlow(ctx.app, ready[0].itemId))!, stageId), String(input.batchKey), ready);
    else input.task = ready[0].task;
  }
  const itemId = ready[0].itemId;
  const spaces = [...new Set(await seqFlatMap(ready, async (e) => itemFlowSpaces(ctx.app, await getItem(ctx.app, e.itemId))))];
  return runStageAgent(ctx, input, itemId, stageId, spaces);
};

async function runStageAgent(ctx: Parameters<Parameters<typeof registerHandler>[1]>[0], input: Record<string, unknown>, itemId: string, stageId: string, stageSpaces: string[]) {
  const item = await getItem(ctx.app, itemId);
  const produced = stageOfRun(input);
  if (produced) {
    const { result, report } = await produced.stage.run(ctx, { id: produced.id, task: String(input.task), spaces: stageSpaces });
    await reportStage(ctx.app, itemId, stageId, report, { actor: produced.stage.actor, runId: ctx.run.id, userId: item.userId });
    return result;
  }
  const { runRole } = await import("../../kernel/agent/run/runner.ts");
  const name = String(input.agent ?? "assistant");
  const role = (roleNames as readonly string[]).includes(name) ? name as RoleName : "assistant";
  const spec = (roleNames as readonly string[]).includes(name) ? undefined : findAgentSpec(ctx.app, name);
  if (spec === null) throw new HttpError(404, `没有 Agent 档案 ${name}`);
  if (spec?.status === "draft") throw new HttpError(400, `Agent 档案 ${name} 尚未启用`);
  let task = String(input.task);
  if (typeof input.skill === "string") {
    const skill = readSkill(ctx.app, input.skill);
    if (skill.status !== "active" || !await skillUsable(ctx.app, skill)) throw new HttpError(400, `技能 ${skill.name} 尚未启用或缺少模型`);
    task += `\n\n## 这一轮的技能：${skill.name}\n${skill.body}`;
  }
  const d = definition((await itemFlow(ctx.app, itemId))!, stageId), planner = d.tools?.includes("propose_directions");
  const canPush = ctx.run.kind === "study-trial" && !!await stageDriver(d)?.canPush(ctx.app, itemId);
  const addTools = ctx.run.kind === "study-trial" ? ["trial_report", "attach_artifact", ...d.tools ?? [], ...(canPush ? ["study_push"] : [])] : planner ? ["propose_directions", "attach_artifact"] : ["stage_report", "report_tests", "attach_artifact", ...d.tools ?? []];
  // What the stage cannot finish without: the one tool it hands its result in with. The rest (files, tests,
  // the role's own tools) are welcome but optional, so a backend that reaches only a few tools (a cloud one
  // over HTTP, cloud-tools.ts) can still take the stage.
  const requiredTools = [ctx.run.kind === "study-trial" ? "trial_report" : planner ? "propose_directions" : "stage_report"];
  const result = await runRole(ctx.app, { role, spec: spec ?? undefined, stageKey: "flow/agent", execution: input.execution as Execution | undefined, ownAI: input.ownAI === true, spaceId: item.spaceId, requiredTools, requiresLocal: localStage(d), spaces: ctx.run.kind === "study-trial" ? input.spaces as string[] : stageSpaces, cwd: typeof input.cwd === "string" ? input.cwd : undefined, task, runId: ctx.run.id, userId: item.userId, signal: ctx.signal, addTools, denyTools: planner ? ["study_push", "read_ledger", "record_finding", "revise_study_finding", "queue_study_fixes", "close_direction", "read_item", "read_run", "list_runs", "stage_report"] : ctx.run.kind === "study-trial" ? ["read_ledger", "record_finding", "revise_study_finding", "queue_study_fixes", "close_direction", "read_item", "read_run", "list_runs", "stage_report", "delegate_code", ...(canPush ? [] : ["study_push"])] : ["study_push", "revise_study_finding", "queue_study_fixes"], artifacts: true, onEvent: (e) => ctx.event(e.type, e) });
  return { text: result.text, ai: result.ai, sessionId: result.sessionId };
}
registerHandler("study-trial", runFlowStage);
