import { seqMap, seqSome } from "../../../core/seq.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { drivenStage, ledger, ledgerOf, requireDriver, stageDriver, stageDrivers, wrapsUp } from "../ports/ledger-ports.ts";
import { finishStage } from "../plugins/gates.ts";
import { pollFlowSignal } from "../plugins/signals.ts";
import type { App } from "../../../core/app.ts";
import { attachText } from "../../../kernel/agent/run/artifacts.ts";
import { one, run, dbBegun, dbTurn, dbStart } from "../../../core/db.ts";
import { decide, decisionReady, describeDecision } from "../../../kernel/asks/decision.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { HttpError, now, webBase } from "../../../core/util.ts";
import { createAsk, describeAnswer, getAsk, reviseAsk } from "../../../kernel/asks/asks.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { getItem, isClosed } from "../../../context/items/store.ts";
import { creates, hasRunner, parseFlowForSave, describeStage, describeFlow } from "../definitions.ts";
import { stageTiming, nextRoundAt, roundDayMatches } from "../timing.ts";
import { codeWorkSince, objectKind } from "../objects.ts";
import { producedObjects } from "../ports/object-ports.ts";
import { gateGranted } from "../gates.ts";
import { advanceAcceptance } from "./acceptance.ts";
import { asksBeforeStart, byPerson, displayName, gatePerson, humanStage, personLabel } from "../people.ts";
import { atomic, changeStage, markProgress, getStage, itemFlow, itemStages, ownerWait, type FlowActor, type ItemFlow, type StageRow, type StageChoice, type StageControl, type StageLink } from "../store.ts";
import { saveReview, type FlowEnd } from "../review.ts";
import { inlineTemplate } from "../inline.ts";
import { assertReconcileStage, hasFocusedOwnerWords, pendingReconcileAsk, withdrawReconcileAsks } from "../reconcile.ts";
import { observableOwnerTurn, ownerTurnNote, pendingPushConfirmation } from "../owner-turn.ts";
import { prematureStart, unmetNeed } from "../prerequisites.ts";
import { queueDeliveryFallback } from "../blocker-review.ts";
import { appendCardEvidence, flowEvidenceLinks, stageChoices } from "../stages/card.ts";
import { host, serial, running, definition, resetStreak, withdraw, ownerSignal, withdrawStartGate, codeHandoffNote, dropUpstream, stageName, settleUpstream, stageRunActive, roundComplete, roundGate, objectDone, goalOf, stageObject, behindObject, usedMinutes, finishUsage, validEvidence } from "./state.ts";
import { evidenceHeading, evidenceSeparator, questionCard, resultNote, askNote, question, reviseCompletionAsk, askBlocker, gate, whenMaterial } from "./questions.ts";
import { dependencyFor, dependencyState } from "../stages/dependencies.ts";
import { scheduleStageRetry, resumeBlockedNow, escalateStage } from "./retry.ts";
import { stageAI, stageItemStart, stopStageRun, deadlineAt, start, waitStage } from "./execution.ts";
import { flowView } from "./view.ts";
import { getSpace } from "../../../core/spaces.ts";
import { pickedSection } from "../../../context/wiki/outline/asked.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { tierNames } from "../team/hints.ts";
import { ticketTurn } from "../requests/tickets.ts";

export const loadItemListeners = () => import("../../intake/listen-items.ts");

async function closeRound(app: App, f: ItemFlow, at: Date) {
  if (f.roundClosedAt) return;
  const ended = at.toISOString();
  const kept = ledgerOf(f);
  const idle = await kept?.idleRounds(app, f.itemId, true, ended) ?? 0;
  const pause = idle >= app.config.flows.idleRounds && f.definition.repeat?.every !== "manual";
  const follow = f.definition.repeat && (pause || f.definition.repeat.every === "manual") && await kept?.follower(app, f.itemId);
  await atomic(app, async () => {
    await run(app.db, `insert into item_flow_rounds(item_id,started_at,round,ended_at,stages,updated_at) values(?,?,?,?,?,?)
      on conflict(item_id,started_at,round) do update set ended_at=excluded.ended_at,stages=excluded.stages,updated_at=excluded.updated_at`, f.itemId, f.startedAt, f.round, ended, JSON.stringify(await itemStages(app, f.itemId)), now());
    await run(app.db, "update item_flows set round_closed_at=?,next_round_at=?,updated_at=? where item_id=?", ended, f.definition.repeat && !pause ? nextRoundAt(at, app.config.timezone, f.definition.repeat.every) : null, now(), f.itemId);
    const last = f.definition.stages.at(-1)!;
    const s = await getStage(app, f.itemId, last.id);
    await changeStage(app, f.itemId, last.id, s.state, {}, host, `第 ${f.round} 轮已完成${f.definition.repeat?.every === "manual" ? "，等本人开始下一轮" : ""}`);
    // The line above is for the history and the item's timeline; the stage keeps its own conclusion.
    await run(app.db, "update item_stages set note=? where item_id=? and stage_id=?", s.note, f.itemId, last.id);
    if (follow) await kept!.askNextRound(app, f, follow, idle);
  });
  if (!follow && pause && f.definition.repeat) await notify(app, { userId: (await getItem(app, f.itemId)).userId, title: `连着 ${idle} 轮没有新发现`, body: `「${(await getItem(app, f.itemId)).title}」连着 ${idle} 轮没有新发现，要换方向、暂停还是结束由你定。`, urgency: "later", link: `#/items/${f.itemId}` });
}
/** Rounds this flow opened by itself since somebody last acted in it: what `repeat.auto` allows without asking. */
async function autoRounds(app: App, f: ItemFlow) {
  return (await one<{ n: number }>(app.db, `select count(*) n from item_stage_log where item_id=? and stage_id=? and event='round-auto' and at>=?
    and id>coalesce((select max(id) from item_stage_log where item_id=? and actor in ('owner','person','user')),0)`, f.itemId, f.definition.repeat!.from, f.startedAt, f.itemId))!.n;
}
export async function roundNow(app: App, f: ItemFlow, by: FlowActor, at: Date, note = "") {
  if (!f.definition.repeat) throw new HttpError(409, "这份流程没有设置轮次");
  if (!await roundComplete(app, f)) throw new HttpError(409, "这一轮还没做完，不能开始下一轮");
  await closeRound(app, f, at);
  const from = f.definition.stages.findIndex((d) => d.id === f.definition.repeat!.from);
  const noStarts = !(await itemStages(app, f.itemId)).some((s) => f.definition.stages.slice(from).some((d) => d.id === s.id) && s.attempt > 0);
  await atomic(app, async () => {
    await run(app.db, "update item_flows set round=round+1,round_started_at=?,round_closed_at=null,next_round_at=null,updated_at=? where item_id=?", at.toISOString(), now(), f.itemId);
    for (const d of f.definition.stages.slice(from)) {
      const s = await getStage(app, f.itemId, d.id);
      await withdraw(app, s); await dropUpstream(app, s, "开始了新的一轮");
      // The owner's words for the new round ride on its first stage, where the stages after it read them (ownerWords).
      const first = d.id === f.definition.repeat!.from, said = note && first;
      await changeStage(app, f.itemId, d.id, "pending", { round: f.round + 1, attempt: 0, enteredAt: null, doneAt: null, by: null, waitingOn: null, evidence: [], askId: null, control: {} }, by, said ? note : `开始第 ${f.round + 1} 轮`, [], said ? "round-note" : first && by.actor === "host" ? "round-auto" : undefined);
    }
    if (by.actor === "host" && noStarts) await run(app.db, "update item_flows set auto_streak=auto_streak+1 where item_id=?", f.itemId);
    const next = (await itemFlow(app, f.itemId))!;
    await ledgerOf(next)?.followRound(app, next, by.runId, note);
    const auto = f.definition.repeat!.auto;
    if (by.actor === "host" && (auto === undefined ? next.autoStreak >= app.config.flows.autoAdvance : await autoRounds(app, next) > auto)) {
      const d = f.definition.stages[from];
      await gate(app, next, d, await getStage(app, f.itemId, d.id), "gate", true);
    }
  });
}

export function advance(app: App, itemId: string, cause = "状态变化") {
  return serial(app, itemId, () => advanceNow(app, itemId, cause));
}
export async function advanceNow(app: App, itemId: string, _cause: string, at = new Date()) {
  if (!contextActive("flows") || !await itemFlow(app, itemId) || (await itemFlow(app, itemId))!.endedAt) return;
  const item = await getItem(app, itemId);
  if (isClosed(item.status)) { await end(app, itemId, "事项已关闭", "closed"); return; }
  for (let pass = 0; pass < 20; pass++) {
    let changed = await settleUpstream(app, itemId);
    let waitingForRound = false;
    for (const d of (await itemFlow(app, itemId))!.definition.stages) {
      const f = (await itemFlow(app, itemId))!;
      let s = await getStage(app, itemId, d.id);
      // This decision covers parallel stages too, even ones with no prerequisites.
      if (roundGate(f, s)) { waitingForRound = true; continue; }
      if (waitingForRound && (s.state === "pending" || s.state === "stale")) continue;
      const missing = async (rows?: Awaited<ReturnType<typeof itemStages>>) => unmetNeed(f.definition.stages, d.needs, rows ?? await itemStages(app, itemId));
      if (d.acceptance) {
        changed = await advanceAcceptance(app, item, f, d, s, !!await missing()) || changed;
        continue;
      }
      if (s.state === "doing" && d.needs.length) {
        const upstream = await missing();
        const carrier = upstream && s.control.runId ? await getRun(app, s.control.runId) : null;
        if (upstream && (!carrier || carrier.status !== "running" && !carrier.startedAt)
          && (!s.by || s.by === "owner" || s.by.startsWith("person:") || s.by === s.control.runId) && await prematureStart(app, f, d, s, upstream)) {
          const note = `『${d.name}』开早了：上游『${stageName(f, upstream)}』还没完成，已收回`;
          await withdraw(app, s);
          await changeStage(app, itemId, s.id, "pending", { by: null, enteredAt: null, askId: null, waitingOn: null,
            control: { ...s.control, question: undefined, runId: undefined, reported: undefined, budgetStartedAt: undefined, ownerPlanAt: undefined, ownerCheckAt: undefined } }, host, note, [], "premature-start");
          if (carrier?.status === "queued") await stopStageRun(app, itemId, carrier.id);
          markProgress(app, itemId, { head: note, announce: true });
          changed = true; continue;
        }
      }
      if ((s.state === "blocked" || s.state === "doing" && s.control.waitFor) && !s.control.gateReview && !s.control.upstream && !s.control.budgetExceeded) {
        // Also recognise an older, generic blocker card when the stage cited the live run. Never take over a choice.
        const existing = s.control.waitFor;
        const link = existing ?? (s.control.reported && s.control.runId && s.evidence.length && !s.control.question &&
          !s.control.choices?.length && !s.control.externalRetry && !await pendingReconcileAsk(app, f, s)
          ? await dependencyFor(app, item, f, d, s) : undefined);
        if (link) {
          const view = await dependencyState(app, item, f, s, link);
          if (!view || view.stopped) {
            await withdraw(app, s);
            const note = view ? "原运行已停止或申请没有获准。先查看原因，再决定下一步。" : "原运行或权限已变化，请核对本轮工作。";
            const choices = view ? [{ label: "核对中止原因", detail: "只核对原运行的结果和未完成的部分，不重复申请。" }] : undefined;
            await changeStage(app, itemId, s.id, "blocked", { askId: null, waitingOn: "owner", control: { ...s.control, waitFor: undefined, choices } }, host, note);
            changed = true;
          } else if (view.done && !await stageRunActive(app, s) && !await missing()) {
            const refs = [...new Set([...s.evidence, link.run])];
            const note = link.question ? "原提问已有答复，正在核对执行结果。" : "原运行已结束，正在核对结果。";
            const instruction = view.question
              ? [!view.question.askedBy && describeAnswer(view.question), "核对答复和执行结果，只做未完成的部分，不再提同一问题。"].filter(Boolean).join("\n")
              : `先用 read_run 核对运行 ${link.run} 的结果和依据，不重复启动已交给它的工作。只补未完成的部分，按阶段要求交结果。`;
            await resumeBlockedNow(app, f, d, s, note, refs, host, { instruction });
            changed = true;
          } else {
            const state = view.pending.length || view.blocker?.link ? "blocked" : "doing";
            if (!existing || s.state !== state || s.waitingOn !== view.waiting || s.askId) {
              await withdraw(app, s);
              const note = state === "doing" ? "原运行正在处理，返回结果后继续核对。" : s.state === "doing" ? view.blocker?.message ?? "原运行有新的提问。" : s.note;
              await changeStage(app, itemId, s.id, state, { askId: null, waitingOn: view.waiting, control: { ...s.control, waitFor: link } }, host, note);
              changed = true;
            }
          }
          continue;
        }
      }
      if (s.state === "blocked" && s.control.externalRetry && s.control.waitUntil) {
        if (s.control.waitUntil > at.toISOString() || await missing() || await stageRunActive(app, s)) continue;
        await resumeBlockedNow(app, f, d, s, s.control.externalRetry.instruction, s.evidence, host, { retry: { ...s.control.externalRetry, attempts: s.control.externalRetry.attempts + 1 } });
        s = await getStage(app, itemId, d.id);
        changed = true;
      }
      if (s.state === "doing" && !s.control.reported && s.control.runId && typeof d.by === "object" && "runner" in d.by
        && (deadlineAt(s.enteredAt!, d) ?? Infinity) <= at.getTime()) {
        const note = "已到阶段时限";
        await stopStageRun(app, itemId, s.control.runId, note);
        await changeStage(app,itemId,d.id,"blocked",{waitingOn:"owner",control:{...await finishUsage(app,s,at),reported:true,budgetExceeded:true}},host,note,[s.control.runId]);
        changed = true; continue;
      }
      if (!(typeof d.by === "object" && "runner" in d.by) && !drivenStage(d) && s.state === "doing" && s.control.runId && d.budget?.minutes !== undefined && !s.control.reported && await usedMinutes(app, s, at) >= d.budget.minutes) {
        const control = await finishUsage(app, s, at);
        const stopped = s.control.runId;
        await dbStart(() => stopStageRun(app, s.itemId, stopped));
        await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner", control: { ...control, reported: true, budgetExceeded: true } }, host, `到了这一段的时间预算（${d.budget.minutes} 分钟）`);
        changed = true; continue;
      }
      if (s.state === "gated" && s.control.question === "gate") {
        const upstream = await missing();
        if (upstream) {
          await withdrawStartGate(app, s, stageName(f, upstream));
          changed = true; continue;
        }
        // A start card from when a count of unattended stages asked between the stages of a round: taken back, the stage starts.
        const counted = !!s.control.gateLimit && !asksBeforeStart(d);
        // A stage a person does needs no count of unattended stages; a gate a named person answers stays theirs.
        if (ownerSignal(d) && !gatePerson(d) || humanStage(d) && (!asksBeforeStart(d) || s.control.gateLimit) || counted) {
          await withdraw(app, s);
          s = await changeStage(app, itemId, d.id, "pending", { askId: null, waitingOn: null, control: { ...s.control, question: undefined, gateLimit: undefined, admitted: !gatePerson(d) } }, host, "收回旧的开始确认");
          changed = true;
        }
      }
      if (["pending", "stale"].includes(s.state)) {
        const rows = await itemStages(app, itemId);
        // A stage still asked about after an upstream reopen is not settled yet, even once it got done.
        if (await missing(rows)) continue;
        const previous = d.tools?.includes("propose_directions") ? await ledgerOf(f)?.continuing(app, itemId) : null;
        if (previous) {
          await changeStage(app, itemId, d.id, "skipped", {}, host, `继续「${previous.goal}」：还剩 ${previous.remaining} 个试验`);
          changed = true; continue;
        }
        const idle = await stageDriver(d)?.idle?.(app, itemId);
        if (idle) {
          await finishStage(app, itemId, d.id, "done", { control: { ...s.control, reported: true } }, host, idle);
          changed = true; continue;
        }
        const timing = stageTiming(at, app.config.timezone, d, new Date(f.roundStartedAt));
        if (!timing.ready) { await waitStage(app, f, d, s, timing.nextAt!); continue; }
        if (!drivenStage(d) && d.budget?.minutes !== undefined && (s.control.usedMinutes ?? 0) >= d.budget.minutes) {
          await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner", control: { ...s.control, budgetExceeded: true } }, host, `到了这一段的时间预算（${d.budget.minutes} 分钟）`); changed = true; continue;
        }
        if (s.state === "stale" && typeof d.by === "object" && "object" in d.by) {
          const obj = await stageObject(app, item, s, typeof d.done === "object" && "object" in d.done ? d.done.object : d.by.object);
          if (obj && objectDone(d, obj) && !obj.changedAt) {
            await finishStage(app, itemId, d.id, "done", { by: obj.ref, evidence: [obj.ref], waitingOn: null }, host, "复核对象仍已完成", [obj.ref]); changed = true; continue;
          }
        }
        if (d.when && !s.control.whenYes && s.control.whenAttempt !== s.attempt + 1) {
          let answer: Awaited<ReturnType<typeof decide>> = null;
          try { if (await decisionReady(app, "flow-when")) answer = await decide(app, await whenMaterial(app, item, f, rows), { type: "yesno", instructions: d.when }, { task: "flow-when" }); } catch { /* Failure asks the owner; never treats uncertainty as consent. */ }
          if (!answer || !["yes", "no"].includes(answer.choice)) { await gate(app, f, d, s, "when"); changed = true; continue; }
          const yes = answer.choice === "yes";
          s = await changeStage(app, itemId, d.id, yes ? s.state : "skipped", { control: { ...s.control, whenYes: yes, whenNo: !yes, whenAttempt: s.attempt + 1 } }, host, `条件判断：${describeDecision(answer)}`);
          changed = true;
          if (!yes) continue;
        }
        const asks = gatePerson(d) ? true : !ownerSignal(d) && d.gate === "confirm" && (s.control.rework || !await gateGranted(app, f.id, d, item.userId));
        if (asks && !s.control.confirmed && !s.control.admitted) { await gate(app, f, d, s, "gate"); changed = true; continue; }
        try { changed = await start(app, item, f, d, s, !!s.control.confirmed, at) || changed; }
        catch (e) { await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner" }, host, `无法开始：${(e as Error).message}`); }
      }
      s = await getStage(app, itemId, d.id);
      if (s.state === "blocked" && s.control.gateReview) continue;
      if (await behindObject(app, item, d, s)) {
        const kind = typeof d.done === "object" && "object" in d.done ? d.done.object : (d.by as { object: string }).object;
        const obj = (await stageObject(app, item, s, kind))!;
        await withdraw(app, s);
        await finishStage(app, itemId, d.id, "done", { by: obj.ref, waitingOn: null, askId: null, evidence: [...new Set([...s.evidence, obj.ref])], control: { ...await finishUsage(app, s, at), reported: true } }, host, `卡住以后${objectKind(kind)?.label ?? kind}有了结果（${obj.status}），按它继续`, [obj.ref]);
        changed = true; continue;
      }
      // A stage carried by an object keeps following it while its run said it waits for that object
      // (a delegation still coding): only the owner's own turn stops it.
      const following = s.state === "blocked" && typeof d.by === "object" && "object" in d.by && s.waitingOn !== "owner" && !s.control.budgetExceeded && !await missing() && !!await stageObject(app, item, s, d.by.object);
      if (s.state !== "doing" && !following) continue;
      if (s.by === "owner" && !s.control.reported && (!s.askId || s.control.question === "owner")) {
        const onCard = await pendingPushConfirmation(app, item, d);
        const note = ownerTurnNote(d, onCard);
        if (onCard && (s.askId || s.note !== note)) {
          // The delegation's card arrived after this stage asked: one card for one decision.
          await withdraw(app, s);
          s = await changeStage(app, itemId, d.id, "doing", { askId: null, control: { ...s.control, question: undefined } }, host, note);
          markProgress(app, itemId, { head: `「${d.name}」等你` });
        } else if (!onCard && !s.askId && s.note === ownerTurnNote(d, true)) {
          s = await changeStage(app, itemId, d.id, "doing", {}, host, note);
          markProgress(app, itemId, { head: `「${d.name}」等你` });
        }
      }
      // A stage its module drives goes on there; while that module is off it cannot.
      if (drivenStage(d)) {
        try { changed = await requireDriver(d).tick(app, item, f, d, s, at, stageAI) || changed; }
        catch (e) { await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner" }, host, `${stageDriver(d)?.failed ?? "无法开始"}：${(e as Error).message}`); }
        continue;
      }
      if (typeof d.done === "object" && "signal" in d.done && d.done.signal.includes(":")) { void dbTurn(() => pollFlowSignal(app, f, d, s)).catch(err => console.warn("流程信号检查失败", err)); await dbBegun(); }
      const carrierKind = typeof d.by === "object" && "object" in d.by ? d.by.object : null;
      const awaitingRevision = carrierKind && carrierKind !== "code-work" && !carrierKind.includes(":") && s.control.feedback && !s.control.reported;
      const followed = carrierKind && !awaitingRevision ? await stageObject(app, item, s, carrierKind, goalOf(d, carrierKind)) : null;
      if (creates(d) && !followed && s.state === "doing") {
        // 还没挂上要建的那张：条件齐了、卡答了，这里接着走。
        const t = await ticketTurn(app, item, carrierKind!);
        if (s.note !== t.note || s.askId !== t.askId) { await changeStage(app, itemId, d.id, "doing", { waitingOn: t.waitingOn, askId: t.askId }, host, t.note); changed = true; }
        continue;
      }
      const kind = typeof d.done === "object" && "object" in d.done ? d.done.object : carrierKind;
      const statuses = typeof d.done === "object" && "object" in d.done ? [d.done.status].flat() : undefined;
      // `updated`: the revision moved after this stage started (or was reopened), whatever the status.
      const updatedAfter = statuses?.includes("updated") ? s.control.objectAfter ?? s.enteredAt ?? undefined : undefined;
      const obj = kind && !awaitingRevision ? await stageObject(app, item, s, kind, kind.includes(":") && kind !== carrierKind ? { statuses, after: s.control.objectAfter, updatedAfter } : goalOf(d, kind)) : null;
      if (followed?.reworkBlocked) {
        if (s.state !== "blocked" || s.note !== followed.reworkBlocked) {
          await withdraw(app, s);
          await changeStage(app, itemId, d.id, "blocked", { by: followed.ref, askId: null, waitingOn: "编码交办", control: { ...await finishUsage(app, s, at), question: undefined, reported: true } }, host, followed.reworkBlocked, [followed.ref]);
          changed = true;
        }
        continue;
      }
      if (followed && (s.by !== followed.ref || following && !!s.control.objectAfter && carrierKind === "code-work")) {
        const control = carrierKind === "code-work" ? { ...s.control, feedback: undefined } : s.control;
        s = await changeStage(app, itemId, d.id, "doing", { by: followed.ref, waitingOn: null, control }, host, followed.reworkRound ? codeHandoffNote(followed.reworkRound) : `跟随${objectKind(carrierKind!)?.label}：${followed.title}`, [followed.ref]); changed = true;
      }
      const ownRunBusy = !!s.control.runId && ["queued", "running"].includes((await getRun(app, s.control.runId)).status);
      if (obj?.dropped && !ownRunBusy) {
        // This item's own change in a shared delegation was declined: the delegation ending is not this fixed.
        if (s.state !== "blocked") { await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner", evidence: [...new Set([...s.evidence, obj.ref])] }, host, `这件的修改没做：${obj.dropped}`, [obj.ref]); changed = true; }
        continue;
      }
      if (obj) {
        if (objectDone(d, obj) && (!s.control.objectAfter || carrierKind !== "code-work" || !!followed) && (!kind?.includes(":") || !obj.disabled && (obj.updated || !s.control.objectAfter || !!obj.changedAt && obj.changedAt > s.control.objectAfter))) {
          await finishStage(app, itemId, d.id, "done", { by: followed?.ref ?? s.by, waitingOn: null, askId: null, evidence: [...new Set([...s.evidence, obj.ref])] }, host, obj.updated ? `${objectKind(kind!)?.label}有更新` : `${objectKind(kind!)?.label}已完成（${obj.status}）`, [obj.ref]); await withdraw(app, s); changed = true;
        } else if (d.done === "confirm" && obj.done && s.control.question !== "refuse") {
          const evidence = [...new Set([...s.evidence, obj.ref])];
          const pending = s.control.question === "done" && s.askId && (await getAsk(app, s.askId)).status === "pending";
          if (!pending || !s.evidence.includes(obj.ref)) {
            const result = pending ? await resultNote(app, itemId, s) : undefined;
            const parts = { ask: `${obj.title}已完成，确认这一段做完了吗？`, result, evidence, after: true };
            const askId = await question(app, f, d, s, "done", parts, ["确认", "还不行"]);
            if (pending) await reviseCompletionAsk(app, askId, await questionCard(app, f, d, s, "done", parts));
            await changeStage(app, itemId, d.id, "doing", { askId, waitingOn: "owner", evidence, control: { ...s.control, question: "done", reported: true } }, host, result ?? "对象已完成，等本人确认", [obj.ref]);
            changed = true;
          }
        }
        if (followed || (await getStage(app, itemId, d.id)).state === "done") continue;
      }
      // A stage following or done on an object no module provides now (its module is off) cannot get there: once
      // its own run is over, or it has none, and no card on it is out, it waits for the owner, as it could not
      // start (objects.ts objectStage).
      const lost = kind && !kind.includes(":") && !objectKind(kind) ? producedObjects[kind]?.label ?? kind : null;
      if (lost && s.state === "doing" && !humanStage(d) && !ownRunBusy && !s.control.question) {
        await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner", control: { ...await finishUsage(app, s, at), reported: true } }, host, `${lost}功能不可用`);
        changed = true; continue;
      }
      if (s.state === "doing" && carrierKind === "code-work" && s.control.objectAfter && !followed && !ownRunBusy) {
        const error = s.control.runId ? (await getRun(app, s.control.runId)).error : null;
        await changeStage(app, itemId, d.id, "blocked", { waitingOn: "新的编码交办", control: { ...await finishUsage(app, s, at), reported: true } }, host,
          `重开后没有发起或继续编码交办，旧交办不能作为这一次的结果${error ? `：${error}` : ""}`);
        changed = true; continue;
      }
      if ((s.by === s.control.runId && !!s.by) && !s.control.reported) {
        const r = await getRun(app, s.by);
        if (!["queued", "running"].includes(r.status)) {
          // A stage carried by a delegation, redone on the owner's word: its run started or joined a
          // delegation and ended, as it was told to. The stage follows that delegation; nothing is stuck.
          // So too when the owner had already handed the change to a delegation of this item after the
          // stage was last done (told the assistant directly, before the change reached the flow), and
          // the run found it there.
          const lastDone = (await one<{ at: string | null }>(app.db, "select max(at) at from item_stage_log where item_id=? and stage_id=? and to_state='done'", itemId, d.id))?.at;
          const started = carrierKind === "code-work" && !r.error ? await codeWorkSince(app, item, r.createdAt) ?? (lastDone ? await codeWorkSince(app, item, lastDone) : null) : null;
          if (started) {
            await changeStage(app, itemId, d.id, "doing", { by: started.ref, control: { ...await finishUsage(app, s, at), feedback: undefined } }, { ...host, runId: r.id }, `跟随编码交办：${started.title}`, [started.ref]);
            changed = true; continue;
          }
          // An agent may end immediately after starting work. Never start another attempt over a real pending decision.
          const pending = r.status !== "cancelled" && !s.askId && await dependencyFor(app, item, f, d, s);
          if (pending) {
            await changeStage(app, itemId, d.id, "blocked", {
              waitingOn: "原运行的结果", evidence: [...new Set([...s.evidence, pending.run])],
              control: { ...await finishUsage(app, s, at), reported: true, waitFor: pending },
            }, host, "已关联本阶段发起的工作，等待原运行的结果。");
            changed = true; continue;
          }
          const said = typeof r.output.text === "string" ? r.output.text.trim().slice(0, 4000) : "";
          const note = [`这一段的运行结束了，没有交代结果${r.error ? `：${r.error}` : ""}。`, said ? `**运行最后说的**\n${said}` : ""].filter(Boolean).join("\n\n");
          try {
            const ai = await stageAI(app, f, d, s, at);
            if (ai.waitUntil) {
              const pending = await changeStage(app, itemId, d.id, "pending", { by: null, control: { ...await finishUsage(app, s, at), runId: undefined, reported: false } }, { ...host, runId: r.id }, note);
              const until = stageTiming(new Date(ai.waitUntil), app.config.timezone, d, new Date(f.roundStartedAt)).nextAt ?? ai.waitUntil;
              await waitStage(app, f, d, pending, until, "模型额度用完");
              changed = true; continue;
            }
          } catch (e) {
            await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner", control: await finishUsage(app, s, at) }, host, `无法开始：${(e as Error).message}`);
            changed = true; continue;
          }
          if (!await escalateStage(app, f, d, s, note, at)) await changeStage(app, itemId, d.id, "blocked", { waitingOn: "owner", control: await finishUsage(app, s, at) }, host, note);
          changed = true;
        }
      }
    }
    changed = await settleUpstream(app, itemId) || changed;
    const rows = await itemStages(app, itemId);
    if (await roundComplete(app, (await itemFlow(app, itemId))!)) {
      const f = (await itemFlow(app, itemId))!;
      await closeRound(app, f, at);
      if (!f.definition.repeat) { await end(app, itemId, "流程走完了", "completed"); return; }
      const closed = (await itemFlow(app, itemId))!;
      if (!closed.nextRoundAt || Date.parse(closed.nextRoundAt) > at.getTime()) return;
      if (!roundDayMatches(at, app.config.timezone, f.definition.repeat.every)) {
        await run(app.db, "update item_flows set next_round_at=?,updated_at=? where item_id=?", nextRoundAt(at, app.config.timezone, f.definition.repeat.every), now(), itemId);
        return;
      }
      await roundNow(app, closed, host, at);
      changed = true;
    }
    if (!changed) {
      const f = (await itemFlow(app, itemId))!;
      for (const s of rows) if (s.state === "blocked" && !s.control.gateReview) await askBlocker(app, item, f, definition(f, s.id), s);
      await queueDeliveryFallback(app, itemId, _cause === "例行检查" ? at : new Date()); return;
    }
  }
}

export type StageReport = { wait_for?: string; state: "done" | "blocked" | "skip"; evidence?: string[]; evidence_text?: string; pluginEvidence?: StageControl["pluginEvidence"]; links?: StageLink[]; note: string; waitingOn?: string; unsure?: boolean; already_resolved?: boolean; retry_at?: string; choices?: StageChoice[] };
export function reportStage(app: App, itemId: string, stageId: string, report: StageReport, by: FlowActor) {
  return serial(app, itemId, async () => {
    const f = await running(app, itemId), d = definition(f, stageId);
    if (d.acceptance) throw new HttpError(403, "独立验收由验收人在本次卡片上决定，不能经阶段汇报代替");
    if (d.tools?.includes("propose_directions") || drivenStage(d)) throw new HttpError(403, "研究方向和试验由专门的工具交结果，不能用 stage_report 绕过本人选择或试验队列");
    if (report.wait_for && (report.state !== "blocked" || report.choices?.length || report.retry_at || report.unsure))
      throw new HttpError(400, "wait_for 只能用于等待原运行或原提问，不能同时交做法、重试或升档。");
    if (report.choices?.length) report = { ...report, ...checkChoices(report) };
    let s = await getStage(app, itemId, stageId);
    const fromReconcile = await assertReconcileStage(app, f, s, by, report.evidence ?? []);
    if (roundGate(f, s) && by.actor !== "owner" && (report.state === "skip" || report.already_resolved))
      throw new HttpError(409, "开始新一轮需要事项本人确认");
    if (report.evidence_text && (!by.runId || fromReconcile)) throw new HttpError(400, "evidence_text 需要一个交结果的运行；核对进展时请在 evidence 引用已有依据");
    if (s.control.waitFor && by.actor !== "owner") throw new HttpError(409, "这一段正在跟进原运行，请等它返回结果。");
    if (report.wait_for && (!by.runId || by.runId !== s.control.runId || fromReconcile))
      throw new HttpError(403, "只能由承担这一段的运行登记等待。");
    if (report.already_resolved) {
      if (!fromReconcile) throw new HttpError(403, "只有核对进展时才能补记实际已完成或不再需要的阶段");
      if (report.state === "blocked" || !(s.state === "gated" && s.control.question === "gate" || s.state === "blocked" && !s.control.question) || s.control.gateReview || s.control.budgetExceeded || humanStage(d) || s.state === "gated" && !!gatePerson(d) || typeof d.done === "object" || typeof d.by === "object" && !("run" in d.by)) throw new HttpError(409, "这一段仍有要本人决定或由宿主检查的条件，不能在核对进展时补记");
      const evidence = report.evidence!;
      if (!report.note.trim() || await seqSome(evidence, async ref => !await validEvidence(app, ref))) throw new HttpError(400, "补记需要说明谁做了什么，并附可复核的依据");
      await withdraw(app, s);
      if (s.control.runId) await stopStageRun(app, itemId, s.control.runId);
      await finishStage(app, itemId, stageId, report.state === "skip" ? "skipped" : "done", { askId: null, waitingOn: null, evidence: [...new Set([...s.evidence, ...evidence])], control: { ...s.control, question: undefined, reported: true } }, { ...by, actor: "flow-reconcile" }, `核对：${report.note}`, evidence);
      await advanceNow(app, itemId, "核对后补记");
      return flowView(app, itemId);
    }
    if (!fromReconcile && report.state === "blocked" && !ownerWait(report.waitingOn) && by.runId && by.runId === s.control.runId && s.control.objectAfter && typeof d.by === "object" && "object" in d.by && d.by.object === "code-work" && await stageObject(app, await getItem(app, itemId), s, "code-work")) {
      await advanceNow(app, itemId, "返工已交给编码交办");
      return flowView(app, itemId);
    }
    if (fromReconcile) {
      if (report.state === "blocked") throw new HttpError(400, "核对进展时不改阻塞状态；有要找人处理的最小一步，用 submit_flow_reconcile 交");
      const gate = s.control.question === "gate" || s.control.question === "when";
      if (s.state === "gated" || s.control.gateReview || s.control.budgetExceeded || s.control.question === "skip" || s.control.question === "refuse") {
        if (s.askId && (gate || s.control.gateReview) && report.state === "done") {
          if (await enrichReconcileAsk(app, s, report, gate)) await changeStage(app, itemId, stageId, s.state, { evidence: [...new Set([...s.evidence, ...report.evidence ?? []])] }, by, `核对依据：${report.note}`, report.evidence);
          return flowView(app, itemId);
        }
        throw new HttpError(409, "这一段仍有本人要处理的关卡，核对进展时不能改状态");
      }
      if (report.state === "skip" && s.state !== "doing" && s.state !== "blocked") throw new HttpError(409, "核对进展时只能跳过已开始的阶段");
      if (report.state === "done" && s.control.question === "done" && s.askId && (await getAsk(app, s.askId)).status === "pending") {
        if (await enrichReconcileAsk(app, s, report)) await changeStage(app, itemId, stageId, s.state, { evidence: [...new Set([...s.evidence, ...report.evidence ?? []])] }, by, report.note, report.evidence);
        return flowView(app, itemId);
      }
      if (s.state === "blocked" && !s.enteredAt) throw new HttpError(409, "该阶段尚未开始，不能在核对时补录");
    }
    if (s.control.budgetExceeded && by.actor !== "owner") throw new HttpError(409, "到了这一段的时间预算，等本人处理");
    if (!report.note.trim()) throw new HttpError(400, "交结果需要说明");
    const kept = ["done", "skip"].includes(report.state) && d.tools?.includes("record_finding") ? ledgerOf(f) : undefined;
    if (kept) report = { ...report, note: [report.note, await kept.roundSummary(app, f)].filter(Boolean).join("\n") };
    if (report.state === "skip" ? s.state === "done" : !["doing", "blocked"].includes(s.state)) throw new HttpError(409, "已完成阶段不能跳过；交结果需要阶段进行中或卡住");
    if (report.state === "skip" && s.state === "skipped") return flowView(app, itemId);
    // An old carrier cannot finish the replacement's attempt.
    if (!fromReconcile && by.runId && (s.by === s.control.runId && !!s.by) && s.by !== by.runId) throw new HttpError(409, "这不是当前阶段的承担运行");
    if (by.runId && (await getRun(app, by.runId)).input.flowStartedAt && (stageItemStart((await getRun(app, by.runId)).input, itemId) !== f.startedAt || (await getRun(app, by.runId)).input.stageId !== stageId || s.control.runId !== by.runId)) throw new HttpError(409, "这次运行所属的流程、阶段或尝试已变化");
    const evidence = [...new Set([...(report.evidence ?? []), ...(report.evidence_text ? [`run:${by.runId}`] : [])])];
    const settledOwner = fromReconcile && observableOwnerTurn(d, s);
    if (report.state === "skip" && by.actor !== "owner" && (asksBeforeStart(d) || d.done === "confirm" || humanStage(d))
      && !(settledOwner && !asksBeforeStart(d) && await hasFocusedOwnerWords(app, by.runId!, stageId, evidence))) throw new HttpError(403, "这一段要本人确认或由本人承担，不能由你跳过：由本人明确说明，或在卡片或事项页上跳过");
    const missingRedoWork = typeof d.by === "object" && "object" in d.by && d.by.object === "code-work" && s.control.objectAfter && !await stageObject(app, await getItem(app, itemId), s, "code-work");
    // A stage handed to a named person: what he says himself (his own run, his own call) is his word; anyone
    // else saying it is done asks him first, as an owner stage asks the owner.
    const holder = byPerson(d) && s.assignee && s.assignee !== (await getItem(app, itemId)).userId ? s.assignee : null;
    const hisWord = !!holder && by.userId === holder;
    if (fromReconcile && holder) throw new HttpError(409, "这一段等承担人确认，核对进展时不能代答");
    // An outstanding question is still theirs. Repeated reports update the same card until they answer.
    const asksPerson = report.state === "done" && !!holder && !hisWord;
    const asksOwner = !asksPerson && report.state === "done" && !missingRedoWork && (d.done === "confirm" || humanStage(d) && !holder && by.actor !== "owner" && !settledOwner);
    if (asksOwner && await pendingPushConfirmation(app, await getItem(app, itemId), d)) return flowView(app, itemId);
    if (report.state === "done" && !asksOwner && !asksPerson && (!evidence.length || await seqSome(evidence, async (r) => !await validEvidence(app, r)))) throw new HttpError(400, "做完需要至少一项依据（src: 引用、运行 id 或对象引用）");
    if (report.links?.some(l => !/^https?:\/\//i.test(l.url))) throw new HttpError(400, "链接要以 http:// 或 https:// 开头");
    if (report.retry_at && (report.state !== "blocked" || s.state !== "doing" || !by.runId || s.control.runId !== by.runId || ownerWait(report.waitingOn) || !report.waitingOn?.trim()))
      throw new HttpError(409, "只有阶段自己的运行可为暂时的外部卡点安排重试");
    let links = report.links;
    if (report.evidence_text) {
      const artifact = await attachText(app, by.runId!, report.evidence_text, { source: "agent", by: by.actor, caption: "阶段证据" });
      links = [...(links ?? s.control.links ?? []), { label: artifact.caption, url: (webBase(app) ?? "") + artifact.url }];
    }
    if (report.state === "blocked" && report.unsure && await escalateStage(app, f, d, s, report.note, new Date(), evidence)) {
      await advanceNow(app, itemId, "拿不准，升档重做");
      return flowView(app, itemId);
    }
    if (by.actor === "owner") await resetStreak(app, itemId);
    s = { ...s, control: await finishUsage(app, s, new Date()) };
    if (report.pluginEvidence) s.control.pluginEvidence = report.pluginEvidence;
    // A later report without links keeps the earlier ones: the sheet the owner is asked to confirm stays on the stage.
    if (links) s.control.links = links.length ? links : undefined;
    // A real pending decision takes precedence over suggested text buttons for the same run.
    if (report.state === "blocked" && by.runId && by.runId === s.control.runId && !report.retry_at) {
      s.control.waitFor = await dependencyFor(app, await getItem(app, itemId), f, d, { ...s, evidence }, report.wait_for);
      if (s.control.waitFor && !evidence.some(ref => ref === s.control.waitFor!.run || ref === `run:${s.control.waitFor!.run}`))
        evidence.push(s.control.waitFor.run);
    }
    s.control.choices = !s.control.waitFor && report.state === "blocked" && report.choices?.length ? report.choices : undefined;
    if (report.retry_at) {
      await scheduleStageRetry(app, f, d, { ...s, waitingOn: report.waitingOn!, note: report.note }, report.retry_at, "先重新核对外部状态和写入结果，只补还没完成的部分，不重复提交。", evidence, by);
    } else if (asksOwner || asksPerson) {
      const pending = s.control.question === "done" && s.askId && (await getAsk(app, s.askId)).status === "pending";
      const refs = pending ? [...new Set([...s.evidence, ...evidence])] : evidence;
      const parts = { ask: d.by === "owner" || asksPerson ? "这一段是你来做的，助手说已经做完了。是这样吗？" : hisWord ? `${await displayName(app, holder!)}说这一段做完了，确认吗？不对就点“还不行”写意见。` : "助手说这一段做完了，确认吗？不对就点“还不行”写意见。", result: report.note, evidence: refs, after: true };
      const follow = d.confirm === "supervisor" && !asksPerson ? await ledger()?.follower(app, itemId) ?? null : null;
      const askId = await question(app, f, d, s, "done", parts, ["确认", "还不行"], follow, asksPerson ? holder! : undefined);
      if (pending) await reviseCompletionAsk(app, askId, await questionCard(app, f, d, s, "done", parts));
      await changeStage(app, itemId, stageId, "doing", { askId, evidence: refs, waitingOn: asksPerson ? s.waitingOn : follow ? "跟进助手" : "owner", assignee: asksPerson ? holder : null, control: { ...s.control, question: "done", reported: true } }, by, report.note, evidence);
      if (fromReconcile) await enrichReconcileAsk(app, { ...s, askId }, report);
    } else if (report.state === "done" && !hisWord && (typeof d.done === "object" || typeof d.by === "object" && "object" in d.by)) {
      await withdraw(app, s);
      await changeStage(app, itemId, stageId, "doing", { askId: null, evidence, control: { ...s.control, reported: true } }, by, report.note, evidence);
    } else {
      await withdraw(app, s);
      const waitingOn = report.state === "blocked" ? report.waitingOn?.trim() || "待处理" : null;
      // He is stuck on something outside: the stage stays his to say done once it comes.
      const keeps = report.state === "blocked" && hisWord && !ownerWait(waitingOn);
      await finishStage(app, itemId, stageId, report.state === "skip" ? "skipped" : report.state, { askId: null, evidence, waitingOn, ...(keeps ? { assignee: holder } : {}), control: { ...s.control, question: undefined, reported: true } }, by, report.note, evidence);
      if (report.state === "skip") await notify(app, { userId: (await getItem(app, itemId)).userId, title: `「${d.name}」已跳过`, body: report.note, urgency: "later" });
    }
    await advanceNow(app, itemId, "承担者交结果");
    return flowView(app, itemId);
  });
}
/**
 * A block's options, as buttons the owner picks from: only on a block that waits for the owner, at most
 * one recommended, each label once and none that reads like one of the card's own buttons.
 */
function checkChoices(report: StageReport): Pick<StageReport, "choices" | "waitingOn"> {
  if (report.state !== "blocked") throw new HttpError(400, "choices 只用在 blocked：要本人在几个做法里选一个时");
  if (report.retry_at) throw new HttpError(400, "等外部恢复的重试不用 choices；要本人选做法时不填 retry_at");
  const choices = stageChoices(report.choices!);
  // The options are the owner's to pick: the block waits on the owner whatever waiting_on says.
  return { choices, waitingOn: ownerWait(report.waitingOn) ? report.waitingOn : choices.length === 1 ? "你确认下一步" : "本人选一个做法" };
}
export const RECONCILED_DONE = "确认已做完";
async function enrichReconcileAsk(app: App, s: StageRow, report: StageReport, startGate = false) {
  const ask = await getAsk(app, s.askId!);
  if (ask.status !== "pending") throw new HttpError(409, "这张确认卡已经失效");
  const current = ask.question.split(evidenceSeparator)[0];
  const text = `${current}\n\n${evidenceHeading}\n${askNote(report.note, 800)}${startGate ? "\n如果已做完，点“确认已做完”，不用再开始。" : ""}\n${flowEvidenceLinks(app, s.itemId, report.evidence!)}`;
  if (ask.question === text) return false;
  await reviseAsk(app, ask.id, text, startGate ? { label: RECONCILED_DONE } : undefined,
    ask.stageCard ? appendCardEvidence({ ...ask.stageCard, sections: ask.stageCard.sections.map(section => ({ ...section, text: section.text.split(evidenceSeparator)[0] })) }, text.slice(current.length).trim()) : undefined);
  return true;
}

async function end(app: App, id: string, note: string, how: FlowEnd, reconcile?: { runId: string; evidence: string[] }) {
  if (!await itemFlow(app, id) || (await itemFlow(app, id))!.endedAt) return;
  for (const driver of stageDrivers()) await driver.cancel(app, id);
  await withdrawReconcileAsks(app, id);
  for (const row of await itemStages(app, id)) {
    await withdraw(app, row);
    const s = await dropUpstream(app, row, "流程结束了");
    if (s.control.runId && (how === "stopped" || s.state === "doing")) await stopStageRun(app, id, s.control.runId);
    if (how === "stopped") await run(app.db, `update item_stages set ask_id=null,waiting_on=null,assignee=null,control=json_remove(control,'$.question','$.waitUntil') where item_id=? and stage_id=?`, id, s.id);
  }
  await run(app.db, "update item_flows set ended_at=?,next_round_at=null,updated_at=? where item_id=?", now(), now(), id);
  // Keep ending on the same audit/timeline path (no extra completion ping).
  const last = (await itemStages(app, id)).at(-1);
  if (last) {
    const lastDef = (await itemFlow(app, id))!.definition.stages.find((d) => d.id === last.id);
    const keepSummary = lastDef && wrapsUp(lastDef);
    await changeStage(app, id, last.id, last.state, {}, reconcile ? { actor: "flow-reconcile", runId: reconcile.runId } : host, keepSummary && last.note ? `${last.note}\n${note}` : note, reconcile?.evidence);
    // Stopping or closing is the owner's own doing; only a flow that ran to its end is news.
    if (how === "completed") markProgress(app, id, { head: "流程走完了" });
    if (last.control.recorded) await run(app.db, "update item_stages set note=? where item_id=? and stage_id=?", last.note, id, last.id);
  }
  // The review is figures from the records, no model; it may queue the coach for the definition (review.ts).
  try {
    const review = await saveReview(app, id, how);
    const f = (await itemFlow(app, id))!;
    const item = await getItem(app, id);
    if (!reconcile && review?.templateSuggestion && item.userId === "owner" && !await one(app.db, `select 1 from asks where json_extract(context,'$.inlineStartedAt')=? and json_extract(context,'$.itemId')=?`, f.startedAt, id)) {
      const draft = inlineTemplate(item.spaceId, f.definition);
      await proposeFlow(app, JSON.stringify(draft), { ...host, userId: item.userId }, { itemId: id, startedAt: f.startedAt });
    }
  } catch (e) { console.warn(`[omem] 流程回顾没有存下：${(e as Error).message}`); }
  // A 关注 made for this flow ends with it; one the owner keeps goes on.
  try { await (await loadItemListeners()).flowEnded(app, id); } catch (e) { console.warn(`[omem] 事项的关注没有停下：${(e as Error).message}`); }
  // A top-level item whose flow ran to its end, with nothing open under it, goes into 观察 (items/lifecycle.ts).
  if (how === "completed") {
    try { await (await import("../../../context/items/changes/lifecycle.ts")).flowCompleted(app, id); } catch (e) { console.warn(`[omem] 工作线没有进入观察：${(e as Error).message}`); }
  }
}
export function stopFlow(app: App, id: string, userId: string) {
  return serial(app, id, async () => {
    await stopFlowNow(app, id, userId);
    return flowView(app, id);
  });
}

export async function stopFlowNow(app: App, id: string, userId: string, reconcile?: { reason: string; evidence: string[]; runId: string }) {
  if ((await getItem(app, id)).userId !== userId) throw new HttpError(403, "只有事项本人能停止流程");
  await running(app, id);
  if (reconcile && (!reconcile.evidence.length || await seqSome(reconcile.evidence, async ref => !await validEvidence(app, ref)))) throw new HttpError(400, "收口需要可复核的依据");
  await resetStreak(app, id);
  await end(app, id, reconcile ? `核对后结束流程：${reconcile.reason}` : "本人停止了流程", "stopped", reconcile);
}

export async function proposeFlow(app: App, raw: string, by: FlowActor & { userId: string }, inline?: {itemId: string; startedAt: string}) {
  const f = await parseFlowForSave(app, raw, by.userId), space = f.space ? await getSpace(app, f.space) : null, names = await tierNames(app, f);
  const section = f.section && await pickedSection(app, by.userId, f.section).then(s => `「${s.name}」`, () => ` ${f.section}`);
  const to = hasRunner(f) ? (await hostAccount(app)).userId : by.userId;
  const submitted = to !== by.userId ? `${await displayName(app, by.userId)}提交的，有交给插件执行的阶段，要你批准。\n` : "";
  return createAsk(app, { runId: by.runId ?? null, userId: to, question: `${inline ? `这次的「${f.name}」已走完，要存成以后可复用的模板吗？` : `启用流程「${f.name}」吗？`}\n${space ? `归「${space.name}」${submitted ? "，" : "。\n"}` : ""}${submitted}${section ? `每一段先看 Wiki 栏目${section}。\n` : ""}${describeFlow(f)}\n${(await seqMap(f.stages, async (s) => { const w = await describeStage(s, personLabel(app, await isOwner(app, to), f.space), f.space ? "事项主人" : undefined); return `- ${s.name}：${w.carrier}；${w.gate}，${w.done}${w.when ? `；${w.when}` : ""}${[w.ai, w.time, w.budget].filter(Boolean).map((v) => `；${v}`).join("")}${s.tiers ? `；只有${s.tiers.map((t) => names.get(t) ?? t).join("、")}才有` : ""}`; })).join("\n")}`,
    options: [{ label: inline ? "存成模板" : "启用" }, { label: "不用" }], allowText: false, context: { handler: "flow-save", raw, by: by.userId, ...(inline ? { itemId: inline.itemId, inlineStartedAt: inline.startedAt } : {}) } });
}
