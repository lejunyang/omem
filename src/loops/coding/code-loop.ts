import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { truncate } from "../../core/util.ts";
import { pendingNotes } from "./code-steer.ts";
import { returnFailedTasks, reviewCheckFacts, runStageChecks, type RepositoryCheckChoice } from "./checks/code-check-plan.ts";
import { hasBranchSyncRequests } from "./branch/code-round-sync.ts";
import { reviewMetrics, worktreesOf } from "./code.ts";
import { changeBase } from "./branch/code-branch.ts";
import { addTask, headsAt, listCheckpoints, listTasks, setWorkState, tasksFromRuling, isLater, deliverableStage, toDecide, taskList, workRootOf, workState } from "./tasks/code-tasks.ts";
import { joinRound, keepSession, lookRunning, planLook, sessionOf, startLook } from "./branch/code-overlap.ts";
import { reviewRound, type RoundContext } from "./review/review-chain.ts";
import { matchesReview, namedReviewAI, planReview, reviewChecks, roundFindings, type ReviewPlan } from "./review/review.ts";
import { runRole } from "../../kernel/agent/run/runner.ts";
import { getRun, setRunOutput, type Run } from "../../kernel/agent/run/runs.ts";
import { reviewWorkspace, workDirOf } from "./branch/workspaces.ts";
import { reviewHeadsOf, sameReviewHeads } from "./review/review-resume.ts";
import { roundOf, brokenChecks, hostFindings, verifyTasks, changeFacts, checkHistory, simplifyDue } from "./loop/checks.ts";
import { nextStep, askDeliver } from "./loop/advance.ts";
import { arbitrate } from "./loop/disputes.ts";

export { type VerifyVerdict, recordVerification, checkHistory, simplifyDue } from "./loop/checks.ts";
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
  const run = getRun(app, codeRunId);
  const rootId = workRootOf(app, run.id);
  // A second look that went on beside this round finishes first: what it adds belongs to its stage.
  const look = lookRunning(rootId);
  if (look) {
    setRunOutput(app, run.id, { reviewStage: "look" });
    rc.event("status", { text: "等复看做完" });
    await untilDone(look, rc.signal);
  }
  const toVerify = listTasks(app, rootId).filter((t) => t.state === "verify" && t.verifier);
  if (toVerify.length) {
    setRunOutput(app, run.id, { reviewStage: "verify" });
    await verifyTasks(app, run, toVerify, rc);
  }
  const disputed = listTasks(app, rootId).filter((t) => t.state === "disputed");
  if (disputed.length) {
    setRunOutput(app, run.id, { reviewStage: "arbitrate" });
    await arbitrate(app, run, disputed, rc);
  }
  const open = listTasks(app, rootId).filter((t) => ["todo", "coding", "verify", "disputed"].includes(t.state));
  const w = workState(app, rootId);
  const latest = listCheckpoints(app, rootId).at(-1)?.seq ?? 0;
  if (!open.length && !(w.reverts ?? []).length && !pendingNotes(app, run.id).length && !hasBranchSyncRequests(app, rootId) && latest > (w.stageAt ?? 0)) {
    if (brokenChecks(run).length) hostFindings(app, rootId, run);
    else await stageReview(app, run, rc);
  }
  // A second look the stage asked for goes on beside the next round; with nothing to code it is waited for here.
  const after = workState(app, rootId);
  const again = after.paused ? null : startLook(app, rootId);
  if (again && !listTasks(app, rootId).some((t) => t.state === "todo") && !(after.reverts ?? []).length) {
    setRunOutput(app, run.id, { reviewStage: "look" });
    await untilDone(again, rc.signal);
  }
  return nextStep(app, getRun(app, run.id), rc);
}

/** Wait for `p`, unless the round is stopped first. */
function untilDone(p: Promise<void>, signal: AbortSignal) {
  return new Promise<void>((ok, fail) => {
    if (signal.aborted) return fail(new Error("CANCELLED"));
    signal.addEventListener("abort", () => fail(new Error("CANCELLED")), { once: true });
    void p.then(() => ok());
  });
}

const PLAN_BRIEF = [
  "# 决定这次评审看什么",
  "这次交办按修改项推进，现在待做的项都做完了。你来决定这一段改动要哪些评审项看、各看什么。不按改动行数套档位：看改的是什么——业务逻辑、接口、数据、样式、测试、搬动的资源各需要不同的眼光；之前看过且没再动的地方不用再看；本人在任务里说了要怎么评审的照做。",
  "调用一次 `plan_review`：`checks` 列出参加的评审项和各自的重点（具体到哪些文件、哪类问题，一两句话），`skipped` 写没选的评审项各一句理由，`summary` 一句话说明这样安排的理由。至少选一项。",
].join("\n");
const SECOND_LOOK_BRIEF = "这次还可以请另一个模型复看（`second_look`）：编码 Agent 修这次评审提的问题时，另一个模型同时重新看同一段改动，找第一次没发现的问题。值得复看的是业务逻辑复杂、风险大、第一次可能看不透的部分；改动小、样式、文档、搬资源的不用。复看也花 token，拿不准就不选。";

async function planStage(app: App, run: Run, rc: RoundContext, since: Record<string, string> | undefined): Promise<ReviewPlan> {
  const rootId = workRootOf(app, run.id);
  const root = getRun(app, rootId);
  const worktrees = worktreesOf(app, rootId);
  const checks = reviewChecks(app).filter((c) => !c.missing);
  const history = checkHistory(app, rootId);
  const recent = checkHistory(app, rootId, [...new Set(worktrees.map((w) => w.space))]);
  const facts = worktrees.map((wt) => `${worktrees.length > 1 ? `### ${wt.space}\n\n` : ""}${changeFacts(workDirOf(wt), since?.[wt.space] ?? (wt.commits ? changeBase(workDirOf(wt), wt) : wt.start ?? wt.base))}`).join("\n\n");
  const input = root.input as { task?: string; reviewTier?: string; reviewChecks?: string[] };
  // Checks the owner named when delegating, or picked for the rounds since (运行页“之后的评审”).
  const must = [...new Set([...(input.reviewChecks ?? []), ...((run.input as { roundReview?: { checks?: string[] } }).roundReview?.checks ?? [])])];
  const metrics = reviewMetrics(worktrees, (getRun(app, run.id).output.repos ?? []) as never, String(input.task ?? ""), app);
  const simplify = checks.some((c) => c.name === "review-simplify") && !must.includes("review-simplify") ? simplifyDue(app, rootId, Number(metrics["change.codeLines"] ?? 0)) : null;
  // Checks whose own condition this change meets (the owner's, or what a profile offers: the interface check on a spec'd repository).
  const joining = checks.filter((c) => c.when && !must.includes(c.name) && matchesReview(c.when, metrics)).map((c) => `${c.name}（${c.label}）`);
  const ownerSaid = [input.reviewTier ? `本人点名的评审档位：${input.reviewTier}` : "", must.length ? `本人要求加上的评审项：${must.join("、")}（必须选上）` : "", simplify ? `这次必须选上 review-simplify：${simplify}` : "", joining.length ? `改动满足加入条件的评审项：${joining.join("、")}（和这段改动明显无关时才不选，并在 skipped 里写理由）` : ""].filter(Boolean).join("\n");
  if (simplify) must.push("review-simplify");
  // The owner said either way (每轮换模型 / 不换模型), or there is no other model: not review-lead's call.
  const lookable = (app.config.review.rotation ?? []).length > 0 && (run.input as { roundReview?: { rotate?: boolean } }).roundReview?.rotate === undefined;
  const task = [
    PLAN_BRIEF,
    lookable ? SECOND_LOOK_BRIEF : "",
    `## 这一段改动（${since ? "上次评审以后" : "从开始到现在"}）\n\n${facts}`,
    `## 修改项\n\n${taskList(app, rootId) || "（没有）"}`,
    `## 可用的评审项\n\n${checks.map((c) => { const h = history.get(c.name) ?? { raised: 0, accepted: 0, rejected: 0 }; const r = recent.get(c.name) ?? { raised: 0, accepted: 0, rejected: 0 }; return `- ${c.name}（${c.label}）：${c.about}${c.guide ? `；本人说：${c.guide}` : ""}；这次交办里提过 ${h.raised} 条，采纳 ${h.accepted}，驳回 ${h.rejected}；这个仓库近 30 天提过 ${r.raised} 条，采纳 ${r.accepted}，驳回 ${r.rejected}`; }).join("\n")}`,
    ownerSaid,
    reviewCheckFacts(app, run),
    `## 交办任务（本人的原话）\n\n${truncate(String(input.task ?? ""), 6000)}`,
  ].filter(Boolean).join("\n\n");
  const previous = getRun(app, run.id).output;
  setRunOutput(app, run.id, { reviewPlanDraft: previous.reviewStage === "plan" ? previous.reviewPlanDraft ?? null : null, reviewStage: "plan" });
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
    rc.event("status", { text: `评审负责人没有完成计划（${(e as Error).message}），按改动大小选评审项` });
  }
  const draft = getRun(app, run.id).output.reviewPlanDraft as { checks: { name: string; focus: string }[]; skipped?: { name: string; reason: string }[]; secondLook?: { name: string; focus: string }[]; summary: string } | null | undefined;
  const w = workState(app, rootId);
  if (draft?.checks.length) {
    const names = [...new Set([...draft.checks.map((c) => c.name), ...must])].filter((n) => checks.some((c) => c.name === n));
    return {
      tier: "ai", tierName: "按改动定", checks: names, maxRounds: w.until, metrics, lead: true,
      reasons: [draft.summary, ...(draft.skipped ?? []).map((s) => `没选 ${s.name}：${s.reason}`)],
      focus: Object.fromEntries(draft.checks.map((c) => [c.name, c.focus])),
      ...(lookable && draft.secondLook?.length ? { second: draft.secondLook.filter((c) => names.includes(c.name)) } : {}),
    };
  }
  const fallback = planReview(app, metrics, { tier: input.reviewTier, extraChecks: must });
  return { ...fallback, maxRounds: w.until, lead: true, confirmPlan: false };
}

async function stageReview(app: App, run: Run, rc: RoundContext) {
  const rootId = workRootOf(app, run.id);
  const worktrees = worktreesOf(app, rootId);
  const w = workState(app, rootId);
  const since = w.stageAt ? headsAt(app, rootId, worktrees, w.stageAt) : undefined;
  const latest = listCheckpoints(app, rootId).at(-1)?.seq ?? 0;
  const heads = reviewHeadsOf(worktrees);
  const saved = getRun(app, run.id).output;
  const samePlan = saved.reviewCheckpoint === latest && sameReviewHeads(saved.reviewPlanHeads, heads);
  const reuse = saved.reviewPlan && samePlan;
  if (!samePlan) setRunOutput(app, run.id, { reviewPlan: null, reviewPlanDraft: null, reviewStage: null });
  setRunOutput(app, run.id, { reviewCheckpoint: latest, reviewPlanHeads: heads });
  const plan = reuse ? saved.reviewPlan as ReviewPlan : await planStage(app, run, rc, since);
  if (reuse) rc.event("status", { text: "沿用这一检查点的评审计划" });
  setRunOutput(app, run.id, { reviewPlan: plan, reviewCheckpoint: latest, reviewPlanHeads: heads });
  const workArrived = () => pendingNotes(app, run.id).length || hasBranchSyncRequests(app, rootId) || listTasks(app, rootId).some(task => ["todo", "coding", "verify", "disputed"].includes(task.state));
  if (workArrived()) return;
  const draft = getRun(app, run.id).output.reviewPlanDraft as { repositoryChecks?: RepositoryCheckChoice[] } | null;
  if (!await runStageChecks(app, run, draft?.repositoryChecks ?? [], rc.signal, rc.event)) {
    returnFailedTasks(app, run);
    return;
  }
  if (run.output.gitOnly) {
    setWorkState(app, rootId, { stageAt: latest });
    return;
  }
  if (workArrived()) return;
  rc.event("status", { text: `阶段评审：${plan.checks.join("、")}（${plan.reasons[0] ?? ""}）` });
  // The requirement split once per work (later stages keep it unless the owner asks again).
  const split = !one(app.db, "select 1 from runs where (id = ? or json_extract(input, '$.continueFrom') = ?) and json_extract(output, '$.changePoints') is not null", rootId, rootId);
  const res = await reviewRound(app, run.id, rc, {
    task: {
      since,
      split,
      tasks: () => taskList(app, rootId),
      session: (check) => sessionOf(app, rootId, check),
      onSession: (check, id, used) => keepSession(app, rootId, check, id, used),
    },
  });
  const lead = res.lead!;
  const round = roundOf(run);
  // A lead's ruling decides; without one (it failed), every finding is worth a task. Set aside ones do not count as left to do.
  const made = tasksFromRuling(app, rootId, roundFindings(app, run.id, round), lead).filter((t) => !isLater(t)).length;
  if (lead.verdict === "escalate" && lead.escalation) {
    // The assistant looks first (toDecide): it settles what the requirement and the owner's words already do.
    const split = addTask(app, rootId, { title: "方案上的分歧", doneWhen: lead.escalation.summary, kind: "owner" }, "review-lead");
    toDecide(app, rootId, split.seq, { question: lead.escalation.summary, options: lead.escalation.options, why: lead.escalation.summary, from: "评审负责人" }, { by: "review-lead", kind: "lead", text: "方案上有分歧，交出去决定" });
  }
  const stages = [...(w.stages ?? []), made];
  // The requirement's own tasks are all done: what is left are review fixes, and the work can go out first.
  const deliverable = deliverableStage(app, rootId, stages.length - 1, !brokenChecks(run).length);
  setWorkState(app, rootId, { stageAt: latest, stages, deliverableAt: deliverable });
  // Once: the fixes the first review after the requirement asked for are in, and reviews still find
  // more — offer the owner to push what was reviewed and try it while they go on.
  const fixes = listTasks(app, rootId).filter((t) => t.kind === "fix" && t.state === "todo");
  if (deliverable != null && stages.length - 1 > deliverable && !w.deliverAsk && fixes.length) setWorkState(app, rootId, { deliverAsk: askDeliver(app, rootId, run, fixes).id });
  const look = planLook(app, rootId, getRun(app, run.id), plan, latest, since);
  if (look) rc.event("status", { text: `另一个模型复看 ${look.checks.map((c) => c.name).join("、")}，和下一轮的修改同时进行` });
}
