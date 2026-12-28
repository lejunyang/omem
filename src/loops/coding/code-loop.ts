import type { App } from "../../core/app.ts";
import { one, tx } from "../../core/db.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { waitingForEnvironment } from "./environment/wait.ts";
import { pendingNotes } from "./code-steer.ts";
import { returnFailedTasks, reviewCheckFacts, runStageChecks, type RepositoryCheckChoice } from "./checks/code-check-plan.ts";
import { hasBranchSyncRequests } from "./branch/code-round-sync.ts";
import { reviewMetrics, worktreesOf } from "./code.ts";
import { changeBase } from "./branch/code-branch.ts";
import { addTask, headsAt, lastRound, listCheckpoints, listTasks, setWorkState, tasksFromRuling, isLater, deliverableStage, toDecide, taskList, workRootOf, workState } from "./tasks/code-tasks.ts";
import { joinRound, keepSession, lookRunning, planLook, sessionFor, startLook } from "./branch/code-overlap.ts";
import { requiredChecks } from "./review/required.ts";
import { reviewRound, type RoundContext } from "./review/review-chain.ts";
import { fixedReviewPlan, matchesReview, namedReviewAI, reviewChecks, roundFindings, type ReviewMetrics, type ReviewPlan } from "./review/review.ts";
import { runRole } from "../../kernel/agent/run/runner.ts";
import { getRun, setRunOutput, type Run } from "../../kernel/agent/run/runs.ts";
import { reviewWorkspace, workDirOf } from "./branch/workspaces.ts";
import { reviewHeadsOf, sameReviewHeads } from "./review/review-resume.ts";
import { roundOf, brokenChecks, hostFindings, verifyTasks, changeFacts, checkHistory, patchedAgain } from "./loop/checks.ts";
import { nextStep, askDeliver, reviewAgain } from "./loop/advance.ts";
import { arbitrate } from "./loop/disputes.ts";

export { type VerifyVerdict, recordVerification, checkHistory, patchedAgain } from "./loop/checks.ts";
export {
  confirmAfterSync, deliverWork, advanceWork, settleTask, ASSISTANT_ADDS, addAssistantTask, answerTask, reconcileWaiting, reviewAgain, closeTaskAsk, ownerNote,
  setWorkAI, workNote,
} from "./loop/advance.ts";
export { ruleDispute, askReviewer } from "./loop/disputes.ts";

/**
 * What happens after a coding round of a delegation driven by tasks (docs/v2/loops/coding/coding-loop.md §4):
 *
 * 1. each finished task that came from a finding goes back to the check that raised it, in that
 *    check's own session, which says fixed / not fixed / broke something / withdrawn — mostly while
 *    the round still codes (code-overlap.ts); here what that did not cover;
 * 2. when nothing is left to do, review-lead decides what this stretch of the change needs reviewed
 *    (which checks, what each should look at), the checks review it, and review-lead routes each
 *    finding: a task done without the owner, a question for the owner, or rejected;
 *    A second look by another model may follow, beside the next round (code-overlap.ts);
 * 3. then the next round takes the tasks still to do, within the budget; owner questions wait
 *    without holding the rest; with nothing left the work is done and waits for the owner's confirm.
 *
 * Nothing here asks the owner to approve a plan or a round.
 */

export async function taskReview(app: App, codeRunId: string, rc: RoundContext): Promise<{ verdict: string; continuedRunId?: string }> {
  const run = await getRun(app, codeRunId);
  const rootId = await workRootOf(app, run.id);
  // A partially successful stage may already have turned findings into tasks. Replacing its
  // reviews would erase those findings. Keep them and retry the same stretch in a new round.
  if (rc.retryAll) {
    const next = await tx(app.db, async () => {
      const last = await lastRound(app, rootId);
      if (last.id !== run.id) throw new HttpError(409, "交办已有新轮次，请在最新一轮查看评审");
      const at = (await workState(app, rootId)).stageAt;
      if (!at || at !== last.output.reviewCheckpoint || (last.output.reviewRetry as { runId?: string } | undefined)?.runId === rc.runId) return null;
      const next = await reviewAgain(app, rootId, { from: Number(last.output.reviewFrom ?? 0) });
      const { reviewPlan, reviewPlanDraft, reviewCheckpoint, reviewPlanHeads } = last.output;
      await setRunOutput(app, next.id, { reviewPlan, reviewPlanDraft, reviewCheckpoint, reviewPlanHeads, reviewNote: rc.note });
      return next;
    });
    if (next) return { verdict: "continuing", continuedRunId: next.id };
  }
  // A second look that went on beside this round finishes first: what it adds belongs to its stage.
  const look = lookRunning(rootId);
  if (look) {
    await setRunOutput(app, run.id, { reviewStage: "look" });
    rc.event("status", { text: "等复看做完" });
    await untilDone(look, rc.signal);
  }
  const toVerify = (await listTasks(app, rootId)).filter((t) => t.state === "verify" && t.verifier);
  if (toVerify.length) {
    await setRunOutput(app, run.id, { reviewStage: "verify" });
    await verifyTasks(app, run, toVerify, rc);
  }
  const disputed = (await listTasks(app, rootId)).filter((t) => t.state === "disputed");
  if (disputed.length) {
    await setRunOutput(app, run.id, { reviewStage: "arbitrate" });
    await arbitrate(app, run, disputed, rc);
  }
  const open = (await listTasks(app, rootId)).filter((t) => ["todo", "coding", "verify", "disputed"].includes(t.state));
  const w = await workState(app, rootId);
  const latest = (await listCheckpoints(app, rootId)).at(-1)?.seq ?? 0;
  if (!open.length && !(w.reverts ?? []).length && !(await pendingNotes(app, run.id)).length && !await hasBranchSyncRequests(app, rootId) && latest > (w.stageAt ?? 0)) {
    const retryCheck = waitingForEnvironment(rc.runId === run.id ? run : await getRun(app, rc.runId))?.phase === "check";
    if (!retryCheck && brokenChecks(run).length) await hostFindings(app, rootId, run);
    else {
      const waiting = await stageReview(app, run, rc);
      if (waiting) return waiting;
    }
  }
  // A second look the stage asked for goes on beside the next round; with nothing to code it is waited for here.
  const after = await workState(app, rootId);
  const again = after.paused ? null : await startLook(app, rootId);
  if (again && !(await listTasks(app, rootId)).some((t) => t.state === "todo") && !(after.reverts ?? []).length) {
    await setRunOutput(app, run.id, { reviewStage: "look" });
    await untilDone(again.done, rc.signal);
  }
  return nextStep(app, await getRun(app, run.id), rc);
}

/** Wait for `p`, unless the round is stopped first. */
function untilDone(p: Promise<void>, signal: AbortSignal) {
  return new Promise<void>((ok, fail) => {
    if (signal.aborted) return fail(new Error("CANCELLED"));
    signal.addEventListener("abort", () => fail(new Error("CANCELLED")), { once: true });
    void p.then(() => ok());
  });
}

/**
 * review-lead decides which checks review a stretch of the change and what each looks at (`plan_review`),
 * in both kinds of delegation: a stage of one driven by tasks, and the first review of one that goes by
 * rounds (code.ts). The task gives it only facts; how to choose is in its role (review-lead.md). The
 * checks the owner named are always in. Without a plan from it, only the functional check runs, with
 * the owner's.
 */
export async function leadReviewPlan(app: App, run: Run, rc: RoundContext, change: { facts: string; metrics: ReviewMetrics; must: string[]; maxRounds: number; since?: boolean }): Promise<ReviewPlan> {
  const rootId = await workRootOf(app, run.id);
  const root = await getRun(app, rootId);
  const taskWork = !!root.input.taskMode;
  const worktrees = await worktreesOf(app, rootId);
  const checks = reviewChecks(app).filter((c) => !c.missing);
  const history = await checkHistory(app, rootId);
  const recent = await checkHistory(app, rootId, [...new Set(worktrees.map((w) => w.space))]);
  const must = change.must.filter((n) => checks.some((c) => c.name === n));
  // Checks whose own condition this change meets (the owner's, or what a profile offers: the interface check on a spec'd repository).
  const joining = checks.filter((c) => c.when && !must.includes(c.name) && matchesReview(c.when, change.metrics)).map((c) => `${c.name}（${c.label}）`);
  const patched = taskWork ? await patchedAgain(app, rootId) : null;
  // The owner said either way (每轮换模型 / 不换模型), or there is no other model: not review-lead's call.
  const lookable = taskWork && (app.config.review.rotation ?? []).length > 0 && (run.input as { roundReview?: { rotate?: boolean } }).roundReview?.rotate === undefined;
  const task = [
    `# 决定这次评审看什么\n\n${taskWork ? "这次交办按修改项推进，待做的修改项都做完了。" : root.input.branches ? "要评审的分支已检出。" : "这一轮编码做完了。"}按角色说明里“决定评审看什么”定评审项，调用一次 \`plan_review\`。${lookable ? "这次可以用 `second_look` 请另一个模型复看。" : ""}${{ auto: "选上的内置评审项由一个会话一起看，要分开时用 `session`。", two: "本人设了固定分两个会话同时看：用 `session` 把内置评审项分到 1 和 2，两边的份量差不多。", separate: "本人设了每个评审项各开一个会话，`session` 不用填。" }[app.config.review.sessions ?? "auto"]}`,
    `## 这一段改动（${change.since ? "上次评审以后" : "从开始到现在"}）\n\n${change.facts}`,
    taskWork ? `## 修改项\n\n${await taskList(app, rootId) || "（没有）"}` : "",
    `## 可用的评审项\n\n${checks.map((c) => { const h = history.get(c.name) ?? { raised: 0, accepted: 0, rejected: 0 }; const r = recent.get(c.name) ?? { raised: 0, accepted: 0, rejected: 0 }; return `- ${c.name}（${c.label}）：${c.about}${c.guide ? `；本人说：${c.guide}` : ""}；这次交办里提过 ${h.raised} 条，采纳 ${h.accepted}，驳回 ${h.rejected}；这个仓库近 30 天提过 ${r.raised} 条，采纳 ${r.accepted}，驳回 ${r.rejected}`; }).join("\n")}`,
    [must.length ? `本人要求加上的评审项：${must.join("、")}（必须选上）` : "", joining.length ? `满足本人设的加入条件的评审项：${joining.join("、")}` : "", patched ?? ""].filter(Boolean).join("\n"),
    taskWork ? await reviewCheckFacts(app, run) : "",
    `## 交办任务\n\n${truncate(String(root.input.task ?? ""), 6000)}`,
  ].filter(Boolean).join("\n\n");
  const previous = (await getRun(app, run.id)).output;
  await setRunOutput(app, run.id, { reviewPlanDraft: previous.reviewStage === "plan" ? previous.reviewPlanDraft ?? null : null, reviewStage: "plan" });
  rc.event("status", { text: "评审负责人决定这次评审看什么" });
  try {
    await runRole(app, {
      role: "review-lead",
      hostSlot: "review-plan",
      reviewLead: true,
      addTools: ["plan_review"],
      spaceId: run.spaceId!,
      spaces: [...new Set([run.spaceId!, ...worktrees.map((w) => w.space)])],
      task,
      runId: rc.runId,
      ...reviewWorkspace(app, rootId, worktrees),
      signal: rc.signal,
      onEvent: (e) => rc.event(e.type, { ...e, phase: "lead" }),
      profileId: app.config.agents.roles["review-lead"],
      execution: namedReviewAI(run.input as Parameters<typeof namedReviewAI>[0], "review-lead"),
    });
  } catch (e) {
    if (rc.signal.aborted) throw e;
    rc.event("status", { text: `评审负责人没有完成计划（${(e as Error).message}），只做功能评审${must.length ? "和本人点名的评审项" : ""}` });
  }
  const draft = (await getRun(app, run.id)).output.reviewPlanDraft as { checks: { name: string; focus: string; session?: number }[]; skipped?: { name: string; reason: string }[]; secondLook?: { name: string; focus: string }[]; summary: string } | null | undefined;
  if (draft?.checks.length) {
    const names = [...new Set([...draft.checks.map((c) => c.name), ...must])].filter((n) => checks.some((c) => c.name === n));
    return {
      checks: names, maxRounds: change.maxRounds, metrics: change.metrics,
      reasons: [draft.summary, ...(draft.skipped ?? []).map((s) => `没选 ${s.name}：${s.reason}`)],
      focus: Object.fromEntries(draft.checks.map((c) => [c.name, c.focus])),
      ...(draft.checks.some((c) => c.session && c.session > 1) ? { sessions: Object.fromEntries(draft.checks.map((c) => [c.name, c.session ?? 1])) } : {}),
      ...(lookable && draft.secondLook?.length ? { second: draft.secondLook.filter((c) => names.includes(c.name)) } : {}),
    };
  }
  return fixedReviewPlan(app, change.metrics, ["reviewer", ...must], { maxRounds: change.maxRounds, reasons: [`评审负责人没有定评审项，只做功能评审${must.length ? "和本人点名的评审项" : ""}`] });
}

async function planStage(app: App, run: Run, rc: RoundContext, since: Record<string, string> | undefined): Promise<ReviewPlan> {
  const rootId = await workRootOf(app, run.id);
  const root = await getRun(app, rootId);
  const worktrees = await worktreesOf(app, rootId);
  const facts = worktrees.map((wt) => `${worktrees.length > 1 ? `### ${wt.space}\n\n` : ""}${changeFacts(workDirOf(wt), since?.[wt.space] ?? (wt.commits ? changeBase(workDirOf(wt), wt) : wt.start ?? wt.base))}`).join("\n\n");
  // Checks the owner named when delegating, or picked for the rounds since (运行页“之后的评审”).
  const must = [...new Set([...((root.input.reviewChecks as string[] | undefined) ?? []), ...((run.input as { roundReview?: { checks?: string[] } }).roundReview?.checks ?? [])])];
  const metrics = await reviewMetrics(worktrees, ((await getRun(app, run.id)).output.repos ?? []) as never, String(root.input.task ?? ""), app);
  return leadReviewPlan(app, run, rc, { facts, metrics, must, maxRounds: (await workState(app, rootId)).until, since: !!since });
}

async function stageReview(app: App, run: Run, rc: RoundContext) {
  const rootId = await workRootOf(app, run.id);
  const worktrees = await worktreesOf(app, rootId);
  const w = await workState(app, rootId);
  const since = w.stageAt ? await headsAt(app, rootId, worktrees, w.stageAt) : undefined;
  const latest = (await listCheckpoints(app, rootId)).at(-1)?.seq ?? 0;
  const heads = reviewHeadsOf(worktrees);
  const saved = (await getRun(app, run.id)).output;
  const samePlan = saved.reviewCheckpoint === latest && sameReviewHeads(saved.reviewPlanHeads, heads);
  const reuse = saved.reviewPlan && samePlan;
  if (!samePlan) await setRunOutput(app, run.id, { reviewPlan: null, reviewPlanDraft: null, reviewStage: null });
  await setRunOutput(app, run.id, { reviewFrom: w.stageAt ?? 0, reviewCheckpoint: latest, reviewPlanHeads: heads });
  const plan = reuse ? saved.reviewPlan as ReviewPlan : await planStage(app, run, rc, since);
  plan.required = requiredChecks(plan, await getRun(app, run.id), await getRun(app, rootId), true);
  if (reuse) rc.event("status", { text: "沿用这一检查点的评审计划" });
  await setRunOutput(app, run.id, { reviewPlan: plan, reviewCheckpoint: latest, reviewPlanHeads: heads });
  const workArrived = async () => (await pendingNotes(app, run.id)).length || await hasBranchSyncRequests(app, rootId) || (await listTasks(app, rootId)).some(task => ["todo", "coding", "verify", "disputed"].includes(task.state));
  if (await workArrived()) return;
  const draft = (await getRun(app, run.id)).output.reviewPlanDraft as { repositoryChecks?: RepositoryCheckChoice[] } | null;
  if (!await runStageChecks(app, run, draft?.repositoryChecks ?? [], rc.signal, rc.event, { pause: "check" })) {
    await returnFailedTasks(app, run);
    return;
  }
  if (run.output.gitOnly) {
    await setWorkState(app, rootId, { stageAt: latest });
    return;
  }
  if (await workArrived()) return;
  rc.event("status", { text: `阶段评审：${plan.checks.join("、")}（${plan.reasons[0] ?? ""}）` });
  // The requirement split once per work (later stages keep it unless the owner asks again).
  const split = !await one(app.db, "select 1 from runs where (id = ? or json_extract(input, '$.continueFrom') = ?) and json_extract(output, '$.changePoints') is not null", rootId, rootId);
  const res = await reviewRound(app, run.id, rc, {
    note: rc.note ?? (saved.reviewNote as string | undefined),
    task: {
      since,
      split,
      tasks: () => taskList(app, rootId),
      session: (checks) => sessionFor(app, rootId, checks),
      onSession: (checks, id, used, ai) => keepSession(app, rootId, checks, id, used, ai),
    },
  });
  if (!res.lead) return res;
  const lead = res.lead;
  const round = roundOf(run);
  // A lead's ruling decides; without one (it failed), every finding is worth a task. Set aside ones do not count as left to do.
  const made = (await tasksFromRuling(app, rootId, await roundFindings(app, run.id, round), lead)).filter((t) => !isLater(t)).length;
  if (lead.verdict === "escalate" && lead.escalation) {
    // The assistant looks first (toDecide): it settles what the requirement and the owner's words already do.
    const split = await addTask(app, rootId, { title: "方案上的分歧", doneWhen: lead.escalation.summary, kind: "owner" }, "review-lead");
    await toDecide(app, rootId, split.seq, { question: lead.escalation.summary, options: lead.escalation.options, why: lead.escalation.summary, from: "评审负责人" }, { by: "review-lead", kind: "lead", text: "方案上有分歧，交出去决定" });
  }
  const stages = [...(w.stages ?? []), made];
  // The requirement's own tasks are all done: what is left are review fixes, and the work can go out first.
  const deliverable = await deliverableStage(app, rootId, stages.length - 1, !brokenChecks(run).length);
  await setWorkState(app, rootId, { stageAt: latest, stages, deliverableAt: deliverable });
  // Once: the fixes the first review after the requirement asked for are in, and reviews still find
  // more — offer the owner to push what was reviewed and try it while they go on.
  const fixes = (await listTasks(app, rootId)).filter((t) => t.kind === "fix" && t.state === "todo");
  if (deliverable != null && stages.length - 1 > deliverable && !w.deliverAsk && fixes.length) await setWorkState(app, rootId, { deliverAsk: (await askDeliver(app, rootId, run, fixes)).id });
  const look = await planLook(app, rootId, await getRun(app, run.id), plan, latest, since);
  if (look) rc.event("status", { text: `另一个模型复看 ${look.checks.map((c) => c.name).join("、")}，和下一轮的修改同时进行` });
}
