import { checkTaskDuration } from "./drift.ts";
import { workBudgetStop, longTaskForRun, signalCodeWork } from "./supervisor-code.ts";
import type { App } from "../core/app.ts";
import type { Execution } from "./execution.ts";
import { all, one, run } from "../core/db.ts";
import { notify } from "../core/notify.ts";
import { git } from "../core/git.ts";
import { HttpError, truncate } from "../core/util.ts";
import { OWNER } from "../core/users.ts";
import { cancelAsk, createAsk, registerAskHandler, releaseAsk, setAskResult, type Ask } from "./asks.ts";
import { codeAssistantFor, codeChainFor, queueNextCodeRound, reportConversation, saveCodeChain, wakeAssistantForTasks, type CodeChain } from "./code-chain.ts";
import { addCodeNote, endQuotaWait, latestRound, pendingNotes, roundStage } from "./code-steer.ts";
import { assertStageCoverage, checkEvidenceText, returnFailedTasks, reviewCheckFacts, runStageChecks, type RepositoryCheckChoice } from "./code-check-plan.ts";
import { hasBranchSyncRequests } from "./code-round-sync.ts";
import { ignoredText, othersReviewOf, reviewMetrics, worktreesOf, type IgnoredFiles } from "./code.ts";
import { changeBase } from "./code-branch.ts";
import {
  addTask, followDepth, getTask, headsAt, listCheckpoints, listTasks, SIMPLIFY_LINES, renewBudget, retryTask, revertsCleanly, scheduleRevert, setWorkState, tasksFromRuling, isLater, deferTask, deliverableStage, POLISH_STAGES,
  ownerQuestionText, stranded, taskLabel, toAssistant, toDecide, hasAssistant, retriesBy, ASSISTANT_RETRIES, taskList, taskText, updateTask, workOwner, workRootOf, workState, workTitle, lastRound, TASK_STATE_LABEL, type CodeTask, type WorkState,
} from "./code-tasks.ts";
import { checkArgs, checkScope, joinRound, keepSession, lookRunning, planLook, sessionOf, startLook, verifyGroup, withCheck } from "./code-overlap.ts";
import { askConfirm, reviewContext, reviewRound, type RoundContext } from "./review-chain.ts";
import { reviewCardLinks } from "./review-card.ts";
import { confirmHold, releaseHeldConfirms } from "./code-confirm-hold.ts";
import { autoConfirms } from "./code-ci.ts";
import { queueStandaloneFix } from "./review-fix.ts";
import { checkLabel, matchesReview, namedReviewAI, planReview, reviewChecks, roundFindings, independenceWarnings, type ReviewPlan } from "./review.ts";
import { runRole } from "./runner.ts";
import { addRunEvent, getRun, runUser, setRunOutput, type Run } from "./runs.ts";
import { reviewWorkspace, workDirOf } from "./workspaces.ts";
import { designDigest } from "../loops/designs/work.ts";
import { reviewHeadsOf, sameReviewHeads } from "./review-resume.ts";

/**
 * What happens after a coding round of a delegation driven by tasks (docs/v2/coding-loop.md §4):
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

const roundOf = (r: Run) => Number((r.input as { round?: number }).round ?? 1);

type RepoOut = { space: string; check: { command: string; code: number; output: string } | null; ignored?: IgnoredFiles[] };
const repoResults = (run: Run) => (run.output.repos ?? []) as RepoOut[];
const brokenChecks = (run: Run) => repoResults(run).filter((r) => r.check && r.check.code !== 0);
const checkFailure = (broken: RepoOut[]) => broken.map((r) => `${r.space}：\`${r.check!.command}\` 退出码 ${r.check!.code}\n\n\`\`\`\n${truncate(r.check!.output.slice(-3000), 3000)}\n\`\`\``).join("\n\n");

/**
 * What the host itself finds after a round, as tasks for the coder: files the repository ignores
 * forced into the commits, and — when nothing else is left to do — a check that fails, so the work
 * is not approved red. Each is added once; one the coder handed to the owner or set aside stays so.
 */
function hostFindings(app: App, rootId: string, run: Run) {
  const tasks = listTasks(app, rootId);
  const open = (title: string) => tasks.some((t) => t.title === title && !["done", "reverted"].includes(t.state));
  const ignored = ignoredText(repoResults(run));
  if (ignored && !open(IGNORED_TASK)) addTask(app, rootId, { title: IGNORED_TASK, doneWhen: `仓库的 .gitignore 忽略这些文件，提交里却有它们（多半是 \`git add -f\`）：\n\n${ignored}\n\n用 \`git rm -r --cached <路径>\` 撤回（文件留在工作区），提交生成它们的输入（IDL、生成配置）而不是产物；确实要入库的，用 report_task 交给本人说明理由。`, kind: "fix" }, "host");
  const broken = brokenChecks(run);
  if (broken.length && !tasks.some((t) => t.state === "todo") && !open(CHECK_TASK)) addTask(app, rootId, { title: CHECK_TASK, doneWhen: `${checkFailure(broken)}\n\n修到检查通过；失败和这次的改动无关（环境、外部服务）或检查命令本身要改的，用 report_task 交给本人说明。`, kind: "fix" }, "host");
}
const IGNORED_TASK = "撤回提交了的被忽略文件";
const CHECK_TASK = "检查没通过";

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

// ---- verification -----------------------------------------------------------------------------

/** The finished tasks this round's own verifications did not cover (a helper's, the last ones), each by the check that raised it. */
async function verifyTasks(app: App, run: Run, tasks: CodeTask[], rc: RoundContext) {
  const groups = new Map<string, CodeTask[]>();
  for (const t of tasks) groups.set(t.verifier!, [...(groups.get(t.verifier!) ?? []), t]);
  const { infos } = await checkScope(app, run);
  rc.event("status", { text: `逐项验证：${[...groups].map(([c, l]) => `${checkLabel(infos, c)} 验证 ${l.map((t) => taskLabel(t.seq)).join("、")}`).join("；")}` });
  await Promise.allSettled([...groups].map(([check, list]) => verifyGroup(app, { run, check, tasks: list, runId: rc.runId, signal: rc.signal, event: rc.event })));
  if (rc.signal.aborted) throw new Error("CANCELLED");
}

export type VerifyVerdict = "fixed" | "not_fixed" | "regressed" | "withdrawn";

/** A check's verdicts on the tasks it verifies (verify_tasks). A broken task is reverted and redone once, else fixed going on. */
export function recordVerification(app: App, codeRunId: string, check: string, results: { task: number; verdict: VerifyVerdict; note?: string }[]) {
  const rootId = workRootOf(app, codeRunId);
  const worktrees = worktreesOf(app, rootId);
  const out: string[] = [];
  for (const r of results) {
    const t = getTask(app, rootId, r.task);
    if (t.state !== "verify") throw new HttpError(400, `${taskLabel(t.seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，不在待验证`);
    if (t.verifier && t.verifier !== check) throw new HttpError(400, `${taskLabel(t.seq)} 由 ${t.verifier} 验证，不是 ${check}`);
    if (r.verdict !== "fixed" && !r.note?.trim()) throw new HttpError(400, `${taskLabel(t.seq)}：${r.verdict} 要写 note`);
    const note = { by: check, kind: "verify" as const, text: `${{ fixed: "验证通过", not_fixed: "没改好", regressed: "改出了新问题", withdrawn: "问题撤回" }[r.verdict]}${r.note?.trim() ? `：${r.note.trim()}` : ""}` };
    if (r.verdict === "fixed") updateTask(app, rootId, t.seq, { state: "done" }, note);
    else if (r.verdict === "withdrawn") {
      updateTask(app, rootId, t.seq, { state: "wontdo" }, note);
      for (const id of t.origin.findings ?? []) run(app.db, "update review_findings set state = 'rejected', triage_note = ? where id = ?", `验证时撤回：${truncate(r.note ?? "", 900)}`, id);
    } else if (r.verdict === "regressed" && t.reverts < 1 && revertsCleanly(app, rootId, worktrees, t.seq)) {
      updateTask(app, rootId, t.seq, {}, note);
      scheduleRevert(app, rootId, t.seq, r.note!.trim(), check);
    } else retryTask(app, rootId, t.seq, note);
    out.push(`${taskLabel(t.seq)}：${r.verdict}`);
  }
  return out;
}

// ---- stage review -----------------------------------------------------------------------------------

/** The change since the last stage review, in categories a reviewer plans by (not a verdict on it). */
function changeFacts(dir: string, from: string): string {
  const rows = git(dir, ["diff", "--numstat", "-M", from, "HEAD"]).stdout.split("\n").filter(Boolean);
  const cats = new Map<string, { files: number; lines: number }>();
  const kind = (p: string) =>
    / => |\{.* => .*\}/.test(p) ? "移动或改名" :
    /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[jt]sx?$/.test(p) ? "测试" :
    /(^|\/)mocks?\//i.test(p) ? "mock 与样例数据" :
    /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp4|zip)$/i.test(p) ? "图片与二进制" :
    /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.sum|Cargo\.lock)$/.test(p) ? "锁文件" :
    /\.(md|mdx|txt)$/i.test(p) ? "文档" :
    /\.(css|less|scss|sass)$/i.test(p) ? "样式" :
    /\.(json|ya?ml|toml|ini)$|(^|\/)\.[\w.-]*rc(\.\w+)?$|config\.[jt]s$/.test(p) ? "配置" : "源代码";
  for (const r of rows) {
    const [add, del, path] = r.split("\t");
    const k = kind(path);
    const c = cats.get(k) ?? { files: 0, lines: 0 };
    c.files += 1;
    c.lines += (Number(add) || 0) + (Number(del) || 0);
    cats.set(k, c);
  }
  return [...cats].map(([k, c]) => `- ${k}：${c.files} 个文件，${c.lines} 行`).join("\n") || "- 没有改动";
}

/** How each check did on this work so far: what it raised and what became of it. */
export function checkHistory(app: App, rootId: string, repositorySpaces?: string[]) {
  const fields = "r.check_name as check_name, f.state as state, f.task_id as task_id";
  const rows = repositorySpaces
    ? repositorySpaces.length ? all(app.db, `select ${fields} from runs x join reviews r on r.code_run_id = x.id join review_findings f on f.review_id = r.id where x.kind = 'code' and x.space_id in (${repositorySpaces.map(() => "?").join(",")}) and x.created_at >= ? and x.id != ? and coalesce(json_extract(x.input, '$.continueFrom'), '') != ?`, ...repositorySpaces, new Date(Date.now() - 30 * 86400_000).toISOString(), rootId, rootId) : []
    : all(app.db, `select ${fields} from runs x join reviews r on r.code_run_id = x.id join review_findings f on f.review_id = r.id where x.id = ? or json_extract(x.input, '$.continueFrom') = ?`, rootId, rootId);
  const by = new Map<string, { raised: number; accepted: number; rejected: number }>();
  for (const r of rows as { check_name: string; state: string; task_id: number | null }[]) {
    const c = by.get(r.check_name) ?? { raised: 0, accepted: 0, rejected: 0 };
    c.raised++;
    if (r.task_id || r.state === "accepted") c.accepted++;
    if (r.state === "rejected") c.rejected++;
    by.set(r.check_name, c);
  }
  return by;
}

/**
 * Why the simplify check has to look at this stage, or null. Patching piles up where nobody asks
 * "can this be less": it looks once when the change has grown large, and again whenever a fix of a
 * fix was made since it last looked (the next patch on that spot is better not written at all).
 */
export function simplifyDue(app: App, rootId: string, codeLines: number): string | null {
  const last = one(app.db, "select max(r.created_at) as at from reviews r join runs x on x.id = r.code_run_id where (x.id = ? or json_extract(x.input, '$.continueFrom') = ?) and r.check_name = 'review-simplify'", rootId, rootId) as { at: string | null } | undefined;
  if (!last?.at && codeLines >= SIMPLIFY_LINES) return `改动已有 ${codeLines} 行代码，还没有看过能不能写得更少`;
  const deep = listTasks(app, rootId).filter((t) => t.kind === "fix" && (!last?.at || t.createdAt > last.at) && followDepth(app, rootId, t.seq) >= 2);
  return deep.length ? `${deep.map((t) => taskLabel(t.seq)).join("、")} 是在修过的地方又修：先看这一处能不能收敛成更简单的写法` : null;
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

// ---- what next ------------------------------------------------------------------------------------

/** The rounds of auto tasks the last stage reviews asked for did not go down: stop and say so. */
function notConverging(stages: number[]) {
  const last = stages.slice(-3);
  return last.length === 3 && last[0] > 0 && last[1] >= last[0] && last[2] >= last[1];
}

async function nextStep(app: App, run: Run, rc: RoundContext): Promise<{ verdict: string; continuedRunId?: string }> {
  const rootId = workRootOf(app, run.id);
  hostFindings(app, rootId, run);
  const tasks = listTasks(app, rootId);
  const w = workState(app, rootId);
  const todo = tasks.filter((t) => t.state === "todo");
  const owner = tasks.filter((t) => t.state === "owner");
  const mine = tasks.filter((t) => t.state === "assistant");
  ensureOwnerAsks(app, rootId);
  const finish = (verdict: string, extra: Record<string, unknown> = {}) => {
    setRunOutput(app, run.id, { verdict, reviewStage: "done", ...extra });
    return { verdict };
  };
  if (todo.length || (w.reverts ?? []).length || pendingNotes(app, run.id).length || hasBranchSyncRequests(app, rootId)) {
    if (w.paused) return finish("paused", { reviewStop: "paused" });
    // Only review fixes left, POLISH_STAGES stage reviews after the requirement was done (and as many
    // after each such stop): stop, and let the assistant judge what is still worth doing.
    const stage = (w.stages ?? []).length - 1;
    // From the later of the last such stop and when the requirement, as it stands, was done.
    const polished = w.deliverableAt != null ? stage - Math.max(w.deliverableAt, w.polishAt ?? -1) : 0;
    if (polished >= POLISH_STAGES && todo.every((t) => t.kind === "fix") && !(w.reverts ?? []).length) {
      setWorkState(app, rootId, { paused: "polishing", polishAt: stage });
      notifyOwner(app, rootId, run, "交办暂停", `需求本身的修改项早就做完了，之后 ${polished} 次阶段评审一直在提新问题，先停下。${leftText(todo, owner)}看一下剩下的值不值得改：还要改就回“继续”；不改了，在交办页把它们放下，就可以确认推送。`, { assistantReports: true });
      return finish("paused", { reviewStop: "polishing" });
    }
    if (notConverging(w.stages ?? [])) {
      setWorkState(app, rootId, { paused: "not-converging" });
      notifyOwner(app, rootId, run, "交办暂停", `越改问题越多：最近三次阶段评审要改的问题数是 ${(w.stages ?? []).slice(-3).join(" → ")}，没有减少，先停下。${leftText(todo, owner)}看一下修改项：照现在的做法接着改就回“继续”，要换做法就说怎么改，不做了就丢弃。`);
      return finish("paused", { reviewStop: "not-converging" });
    }
    const supervisor = longTaskForRun(app, rootId);
    const stop = supervisor && workBudgetStop(app, supervisor, rootId);
    if (stop) {
      setWorkState(app, rootId, { paused: "budget" });
      signalCodeWork(app, rootId, stop);
      return finish("paused", { reviewStop: "budget" });
    }
    if (roundOf(run) >= w.until) {
      const more = extendBudget(app, rootId, w, run);
      if (!more.go) {
        setWorkState(app, rootId, { paused: "budget", stopWhy: more.why });
        notifyOwner(app, rootId, run, "交办暂停", `${more.why}，先停下来问你。${leftText(todo, owner)}回“继续”就接着做（再推进 ${w.budget} 轮）；要换做法或者不做了，直接说。`);
        return finish("paused", { reviewStop: "budget" });
      }
      rc.event("status", { text: `原先估的 ${w.until} 轮用完了；这一轮有进展，接着做` });
    }
    const next = queueRound(app, rootId, run);
    if (next) {
      rc.event("status", { text: `排上第 ${roundOf(next)} 轮：${todo.map((t) => taskLabel(t.seq)).join("、")}` });
      // What the next round cannot move goes to the assistant now, not when the work stops.
      if (mine.length) wakeAssistantForTasks(app, rootId);
      return { ...finish("continuing"), continuedRunId: next.id };
    }
    return finish("paused", { reviewStop: "paused" });
  }
  // The assistant is woken for its tasks when this round's run ends (code-chain.ts): the work waits on it, not on the owner.
  if (mine.length) return finish("awaiting-assistant", { reviewStop: "assistant" });
  if (owner.length) return finish("awaiting-owner", { reviewStop: "owner" });
  if (!canConfirmWork(app, rootId, run)) return finish("paused", { reviewStop: "check" });
  const result = finish("approved", { reviewStop: null });
  completed(app, rootId, getRun(app, run.id));
  return result;
}

function canConfirmWork(app: App, rootId: string, run: Run) {
  try {
    assertStageCoverage(app, run);
    return true;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (run.output.reviewStop !== "check") notifyOwner(app, rootId, run, "交办还不能确认推送", error.message);
    return false;
  }
}

/**
 * The work is done: what was done and what the owner decided not to, and the confirm card. `asked`:
 * the owner is waiting for this very card (they confirmed, and a sync had to come first).
 */
function completed(app: App, rootId: string, run: Run, opts: { asked?: boolean } = {}) {
  const tasks = listTasks(app, rootId);
  const count = (s: CodeTask["state"]) => tasks.filter((t) => t.state === s).length;
  const fixes = tasks.filter((t) => t.kind === "fix" && t.state === "done").length;
  // With a design (designs/work.ts) the owner reads the work by its decisions; the tasks follow.
  const design = designDigest(app, rootId);
  const digest = [
    design,
    checkEvidenceText(app, run),
    independenceWarnings(app, run.id, roundOf(run)),
    `**修改项**：完成 ${count("done")} 项${fixes ? `（其中评审问题 ${fixes} 个）` : ""}${count("wontdo") ? `，不做 ${count("wontdo")} 项` : ""}${count("reverted") ? `，回退 ${count("reverted")} 项` : ""}`,
    tasks.filter((t) => t.state === "done").slice(0, 8).map((t) => `- ${taskLabel(t.seq)} ${t.title}`).join("\n"),
  ].filter(Boolean).join("\n");
  const chain = (run.output as { codeChain?: CodeChain }).codeChain ?? null;
  // The confirm card pushes too: the earlier “先推送验证 / 以后再做” card has nothing left to offer.
  const offered = workState(app, rootId).deliverAsk;
  if (offered) cancelAsk(app, offered);
  // Named after the delegation, not its last round (“交办第 4 轮：修改项 T2”).
  // A card sent only to be withdrawn a minute later is noise: while the CI's own push or the
  // assistant that started the work may still settle it, the card waits (code-confirm-hold.ts).
  const ci = autoConfirms(app, rootId);
  const held = opts.asked ? null : confirmHold(app, rootId, run, ci);
  const ask = askConfirm(app, run, chain, `交办完成：${getRun(app, rootId).title}`, digest, held);
  setRunOutput(app, run.id, { reviewAskId: ask.id });
  const release = () => void releaseHeldConfirms(app).catch((e) => console.warn("[omem] 确认卡没能发出：", (e as Error).message));
  // A fix of the CI may go out again by itself (agents.codeCi.redeliver); otherwise the card waits for the owner.
  void import("./code-ci.ts").then((m) => m.afterWorkCompleted(app, rootId)).catch((e) => console.warn("[omem] CI 修复后自动推送失败：", (e as Error).message))
    .then(() => (held === "ci" ? releaseAsk(app, ask.id) : false)).catch(() => {});
  if (held === "assistant") release();
}

/**
 * A round that only brought the target branch's new commits onto the work branch (sync / move to
 * target, no coding) after every task was settled. Queuing it took the confirm card back; without
 * conflicts the change is the one reviewed, so the merged commit gets the full repository check and
 * the card comes again. Conflicts resolved on the way were not reviewed: no card, the owner is told
 * how to go on. Null when the work was not done (it goes on as before).
 */
export async function confirmAfterSync(app: App, codeRunId: string, conflicts: number, rc: RoundContext): Promise<{ verdict: string; title: string; text: string } | null> {
  const run = getRun(app, codeRunId);
  const rootId = workRootOf(app, run.id);
  const tasks = listTasks(app, rootId);
  const w = workState(app, rootId);
  const settled = tasks.some((t) => t.state === "done") && tasks.every((t) => ["done", "wontdo", "reverted"].includes(t.state));
  if (!settled || w.paused || (w.reverts ?? []).length || pendingNotes(app, run.id).length || hasBranchSyncRequests(app, rootId)) return null;
  const finish = (verdict: string, title: string, text: string, extra: Record<string, unknown> = {}) => {
    setRunOutput(app, run.id, { verdict, reviewStage: "done", ...extra });
    return { verdict, title, text };
  };
  if (conflicts) return finish("synced", "同步时解决了冲突，还不能确认", `合并时解决了 ${conflicts} 处冲突，这些解决没有评审过。在网页上给这次交办加一项“复核同步时解决的冲突”，或直接说要改什么，评审过后会再出确认卡。`);
  rc.event("status", { text: "只合入了目标分支的新提交、没有冲突：对合并后的提交跑全量检查，通过就沿用上一轮的评审" });
  let passed = false;
  try {
    passed = await runStageChecks(app, run, [], rc.signal, rc.event);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return finish("synced", "同步完成，检查没能跑", error.message);
  }
  if (!passed) return finish("synced", "同步后检查没通过", `${checkEvidenceText(app, run)}\n\n在网页上看检查输出；要改就给这次交办加修改项或直接说。`.trim());
  if (!canConfirmWork(app, rootId, run)) return finish("paused", "同步完成，还不能确认", "仓库检查的依据不全，见交办页面。", { reviewStop: "check" });
  setRunOutput(app, run.id, { verdict: "approved", reviewStage: "done", reviewStop: null, reviewSkipped: "只合入了目标分支的新提交，没有冲突，沿用上一轮的评审" });
  completed(app, rootId, getRun(app, run.id), { asked: true });
  return { verdict: "approved", title: "同步完成，检查通过，可以确认", text: "已重新发出确认卡。" };
}

const DELIVER = ["先推送验证", "剩下的以后再做"] as const;

/**
 * The requirement is done and only review fixes are left: the owner may push what was reviewed and
 * try it while the fixes go on, or set the rest aside for a later delegation on the branch, instead of
 * waiting for reviews to run dry. It does not hold the work up; unanswered, the fixes go on.
 */
function askDeliver(app: App, rootId: string, run: Run, todo: CodeTask[]) {
  const tasks = listTasks(app, rootId);
  const own = tasks.filter((t) => t.kind !== "fix" && t.state === "done");
  const chain = (run.output as { codeChain?: CodeChain }).codeChain ?? null;
  const branch = worktreesOf(app, rootId).some((w) => w.commits);
  return createAsk(app, {
    runId: run.id,
    ...(chain ? { conversationId: reportConversation(app, chain) } : {}),
    question: [
      `**需求做完了：${getRun(app, rootId).title}**`,
      reviewCardLinks(app, run),
      `需求拆出的 ${own.length} 项都已完成并通过检查：\n${own.slice(0, 8).map((t) => `- ${t.title}`).join("\n")}`,
      `评审还提了 ${todo.length} 个问题待改：\n${todo.slice(0, 5).map((t) => `- ${t.title}`).join("\n")}${todo.length > 5 ? `\n- ……共 ${todo.length} 个` : ""}`,
      `这些问题照常在改，不用回复。${branch ? "想先实际试一下，可以把评审过的版本推上去（之后的修改接着提交在同一分支）；" : ""}觉得剩下的不值得这次改，可以记成以后再做，同一分支下次交办会接上。`,
    ].join("\n\n"),
    options: (branch ? DELIVER : DELIVER.slice(1)).map((label) => ({ label })),
    context: { handler: "work-deliver", rootId },
  });
}

/**
 * Push the work branches and keep the work open (deliverBranchWork), noted on the work. While a round
 * codes, what goes out is the checkpoint the last stage review saw, not the round's half-done commits.
 */
export async function deliverWork(app: App, rootId: string, opts: { force?: boolean; checkpoint?: number } = {}) {
  const { deliverBranchWork } = await import("./code-branch.ts");
  const { offeredHeads } = await import("./code-delivery.ts");
  const w = workState(app, rootId);
  const last = lastRound(app, rootId);
  const reviewed = listCheckpoints(app, rootId).find((checkpoint) => checkpoint.seq === w.stageAt);
  const coding = ["queued", "running"].includes(last.status);
  const seq = opts.checkpoint;
  if (seq !== undefined && opts.force) throw new HttpError(400, "中途交付不能强制覆盖远端历史");
  if (seq === undefined && !coding) assertStageCoverage(app, last);
  const res = await deliverBranchWork(app, last.id, { force: opts.force, ...(seq !== undefined ? { exact: true, ...offeredHeads(app, rootId, seq) } : coding && reviewed ? { heads: reviewed.heads } : {}) });
  if (res.pushed.length) {
    setWorkState(app, rootId, { delivered: [...(w.delivered ?? []), { at: new Date().toISOString(), branches: res.pushed.map((p) => ({ space: p.space, branch: p.branch, head: p.head })) }] });
    (await import("../loops/flows/delivery.ts")).recordFlowPush(app, last.id, "owner");
    (await import("./code-ci.ts")).watchPushLater(app, { userId: workOwner(app, rootId), runId: last.id, pushed: res.pushed });
    await (await import("../loops/flows/signals.ts")).checkGitSignalsAfterPush(app).catch(err => console.warn("推送后核对流程信号失败", err));
  }
  return res;
}

registerAskHandler("work-deliver", async (app: App, ask: Ask, ctx) => {
  const { rootId, checkpoint } = ctx as { rootId: string; checkpoint?: number };
  const picked = ask.choice !== null ? ask.options[ask.choice]?.label : DELIVER.find((l) => (ask.answer ?? "").trim().startsWith(l));
  const run = lastRound(app, rootId);
  try {
    if (checkpoint !== undefined ? ask.answeredBy === OWNER && ask.choice === 0 : picked === DELIVER[0]) {
      const res = await deliverWork(app, rootId, { checkpoint });
      // What came of the click is said on the card that was clicked; the web's list keeps a line.
      const went = [res.pushed.length ? `已推送到 ${res.pushed.map((p) => `${p.branch}（${p.head.slice(0, 8)}）`).join("、")}，剩下的修改项接着做。` : "没有要推送的分支。", ...res.notes].join("\n");
      setAskResult(app, ask.id, went);
      notify(app, { userId: ask.userId, runId: run.id, title: `已推送：${getRun(app, rootId).title}`, body: went, link: `#/runs/${run.id}`, urgency: "silent" });
    } else if (checkpoint === undefined && picked === DELIVER[1]) {
      for (const t of listTasks(app, rootId).filter((x) => x.kind === "fix" && x.state === "todo")) deferTask(app, rootId, t.seq, "本人：先交付，以后再改", { by: ask.userId, kind: "owner", text: "本人选了先交付，这一项以后再做" });
      // Nothing left to code once the round in progress ends: the work comes to its usual confirm.
      advanceWork(app, rootId, { owner: true });
      setAskResult(app, ask.id, "剩下的评审问题记成以后再做了。");
    }
  } catch (e) {
    setAskResult(app, ask.id, `失败：没能${picked ?? "处理"}。${(e as Error).message}`);
    notify(app, { userId: ask.userId, runId: run.id, title: `没能${picked ?? "处理"}：${getRun(app, rootId).title}`, body: `${(e as Error).message}\n\n改动还在工作分支上；处理后在交办页上再推送。`, link: `#/runs/${run.id}`, tone: "warning" });
  }
}, (_app, _ask, ctx, by, answer) => {
  if (ctx.checkpoint === undefined) return;
  if (by !== OWNER) throw new HttpError(403, "只有本人能确认推送检查点");
  if (answer.choice === null) throw new HttpError(400, "请选择确认并推送或暂不推送");
});

/** `what` (“交办暂停”) with the work's own name is the title: the owner has to tell which of several delegations it is. */
/**
 * `assistantReports`: the assistant that started the work looks at what is left first and comes back
 * with a suggestion (code-chain.ts stopText) — until then there is nothing for the owner to do, so
 * with such an assistant this only goes into the web's list.
 */
function notifyOwner(app: App, rootId: string, run: Run, what: string, body: string, opts: { assistantReports?: boolean } = {}) {
  if (signalCodeWork(app, rootId, what + "：" + body, ["polishing", "not-converging"].includes(String(workState(app, rootId).paused)))) return;
  const quiet = !!opts.assistantReports && !!codeAssistantFor(app, getRun(app, run.id));
  notify(app, { userId: workOwner(app, rootId), runId: run.id, title: `${what}：${workTitle(app, rootId)}`, body: `${roundOf(run) > 1 ? `第 ${roundOf(run)} 轮后：` : ""}${body}`, link: `#/runs/${run.id}`, ...(quiet ? { urgency: "silent" as const } : {}) });
}

/** What is left, by name: “还有 3 项待做：T2「…」、T5「…」等；另有 1 项等你决定。” */
function leftText(todo: CodeTask[], owner: CodeTask[]): string {
  const names = todo.slice(0, 3).map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 30)}」`).join("、");
  return `${todo.length ? `还有 ${todo.length} 项待做：${names}${todo.length > 3 ? " 等" : ""}` : "没有待做的修改项"}${owner.length ? `；另有 ${owner.length} 项等你决定` : ""}。`;
}

/**
 * The rounds given without the owner (`until`) are used up: whether the loop goes one more by itself.
 * The number is mostly the coder's guess when it split the work, not a limit anyone set — stopping at
 * it to ask “go on?” while the work is moving only makes the owner say “继续”. So while the round just
 * done finished a task that still stands, it goes on, a round at a time; the review's own stops (not
 * converging, only polishing) are checked before this and still hold. It stops to ask once when the
 * owner named the number of rounds, when the round finished nothing, or after `codeRoundsMax` rounds
 * since the owner last had a say.
 */
function extendBudget(app: App, rootId: string, w: WorkState, last: Run): { go: true } | { go: false; why: string } {
  const round = roundOf(last);
  if (w.budgetBy === "owner") return { go: false, why: `你定的 ${w.budget} 轮用完了` };
  const ran = round - (w.since ?? 0);
  if (ran >= app.config.agents.autoAdvance.codeRoundsMax) return { go: false, why: `已经连着自动做了 ${ran} 轮还没做完` };
  const finished = listCheckpoints(app, rootId).filter((c) => c.by === last.id).flatMap((c) => c.tasks);
  if (!finished.some((seq) => ["done", "verify"].includes(getTask(app, rootId, seq).state))) return { go: false, why: `第 ${round} 轮没有做完任何一项` };
  setWorkState(app, rootId, { until: round + 1 });
  return { go: true };
}

/**
 * The next round, coding the tasks still to do: in the same chain (the conversation that asked, its
 * progress card) or, for work started on the web, after the last round. The budget was checked by
 * the caller; null when the work cannot go on (applied, discarded, its workspace gone).
 */
function queueRound(app: App, rootId: string, last: Run, label?: string): Run | null {
  const todo = listTasks(app, rootId).filter((t) => t.state === "todo" || stranded(app, t));
  const title = `修改项 ${todo.map((t) => taskLabel(t.seq)).join("、") || label || "回退与重做"}`;
  const w = workState(app, rootId);
  const running = ["queued", "running"].includes(last.status);
  const sessionId = last.output.coderSessionId as string | undefined;
  try {
    const chain = codeChainFor(app, last);
    if (chain) {
      const fresh = (getRun(app, rootId).output.codeChain as CodeChain | undefined) ?? chain;
      const ready = { ...fresh, maxRounds: w.until, awaitingUser: false, waitReason: undefined };
      saveCodeChain(app, ready, ready.askRunId, ...ready.rounds);
      return queueNextCodeRound(app, ready, title, { manual: !running, resumeSessionId: sessionId, execution: w.execution, reviewExecution: w.reviewExecution })?.run ?? null;
    }
    // Coded and reviewed here, also after rounds an outside Agent did (a delegation turned task-driven).
    return queueStandaloneFix(app, rootId, last.id, title, runUser(app, last.id), { peerCoder: undefined, peerReviewer: undefined, ...(w.execution ? { execution: w.execution } : {}), ...(w.reviewExecution ? { reviewExecution: w.reviewExecution } : {}) }, { allowRunning: last.id });
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}

/**
 * The owner did something (answered, added a task, said go on, reverted): a new budget, and when no
 * round is running, the next one starts now. Returns the round that started, if any.
 */
export function advanceWork(app: App, rootId: string, opts: { owner?: boolean } = {}): Run | null {
  const last = lastRound(app, rootId);
  const rounds = all(app.db, "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", rootId, rootId) as { output: string }[];
  if (rounds.some((r) => { const o = JSON.parse(r.output); return o.appliedAt || o.discardedAt; })) throw new HttpError(409, "这次交办已经确认或丢弃了，新的要求请重新交办");
  if (last.output.verdict === "sync-conflict" && last.output.syncConflict) return null;
  if (opts.owner) renewBudget(app, rootId, roundOf(last));
  const busy = ["queued", "running"].includes(last.status) || !!one(app.db, "select 1 from runs where kind = 'review' and status in ('queued', 'running') and json_extract(input, '$.codeRunId') = ?", last.id);
  // Its round waits for a spent quota: the owner's word ends the wait, the round itself is the one to go on.
  if (busy && opts.owner) endQuotaWait(app, last.id);
  if (busy) return null;
  const w = workState(app, rootId);
  const tasks = listTasks(app, rootId);
  if (tasks.some((t) => t.state === "todo" || stranded(app, t)) || (w.reverts ?? []).length) {
    if (w.paused) return null;
    // Past the rounds given, what the assistant settles goes on only while the work is moving (extendBudget); else it waits for the owner.
    if (!opts.owner && roundOf(last) >= w.until && !extendBudget(app, rootId, w, last).go) return null;
    const next = queueRound(app, rootId, last);
    if (next) setRunOutput(app, last.id, { verdict: "continuing", reviewStop: null });
    return next;
  }
  // Nothing to code: what was left were questions now settled, or set aside while it was paused (by
  // the assistant too: a pause holds back rounds, not the confirm of work with nothing left to do).
  if (!tasks.some((t) => ["assistant", "owner", "verify", "coding"].includes(t.state)) && ["awaiting-owner", "awaiting-assistant", "paused"].includes(String(last.output.verdict))) {
    if (w.paused) setWorkState(app, rootId, { paused: null });
    if (!canConfirmWork(app, rootId, last)) {
      setRunOutput(app, last.id, { verdict: "paused", reviewStop: "check" });
      return null;
    }
    setRunOutput(app, last.id, { verdict: "approved", reviewStop: null });
    completed(app, rootId, getRun(app, last.id));
  }
  return null;
}

// ---- review-lead rules on a dispute ----------------------------------------------------------------

const ARBITRATE_BRIEF = [
  "# 裁决异议",
  "编码 Agent 和提出问题的评审项对下面几项有分歧：评审项看过编码 Agent 的异议后仍然坚持，编码 Agent 还是认为问题不成立。你是第三方：读双方的理由、相关代码和需求原文（拿不准就去读，不要凭印象），对每一项用 `rule_dispute` 判一次：",
  "- coder：异议成立，这一项不做。写清依据，之后的评审不再提；",
  "- reviewer：照评审的意见改。写清为什么，编码 Agent 照你写的改，不再争；",
  "- owner：分歧其实来自需求或业务上没定的事，交给本人，写出问题和两三个选项。",
  "你不改代码，也不重新评审别的地方。",
].join("\n");

/** The disputes of this round, ruled by review-lead; one it did not rule on goes to the owner. */
async function arbitrate(app: App, run: Run, tasks: CodeTask[], rc: RoundContext) {
  const rootId = workRootOf(app, run.id);
  const ctx = await reviewContext(app, run.id);
  rc.event("status", { text: `评审负责人裁决异议：${tasks.map((t) => taskLabel(t.seq)).join("、")}` });
  const parts = tasks.map((t) => {
    const history = t.notes.map((n) => `- ${n.by === "coder" ? "编码 Agent" : n.by}：${truncate(n.text, 1500)}`).join("\n");
    const diff = ctx.worktrees.map((wt) => {
      const shas = t.commits[wt.space] ?? [];
      return shas.length ? git(workDirOf(wt), ["diff", "--no-color", `${shas[0]}^`, shas.at(-1)!]).stdout : "";
    }).filter((d) => d.trim()).join("\n");
    return [taskText(app, t), `#### 双方的说法（按时间）\n\n${history}`, diff ? `#### 这一项现在的改动\n\n\`\`\`diff\n${truncate(diff, 20000)}\n\`\`\`` : ""].filter(Boolean).join("\n\n");
  });
  try {
    await runRole(app, {
      role: "review-lead",
      reviewLead: true,
      addTools: ["rule_dispute"],
      spaceId: run.spaceId!,
      spaces: ctx.spaces,
      alsoRead: ctx.indexed,
      task: `${ARBITRATE_BRIEF}\n\n${parts.join("\n\n")}`,
      runId: rc.runId,
      ...ctx.workspace,
      signal: rc.signal,
      onEvent: (e) => rc.event(e.type, { ...e, phase: "lead", arbitrate: true }),
      profileId: app.config.agents.roles["review-lead"],
      execution: namedReviewAI(run.input as Parameters<typeof namedReviewAI>[0], "review-lead"),
    });
  } catch (e) {
    if (rc.signal.aborted) throw e;
    rc.event("status", { text: `评审负责人没能裁决：${(e as Error).message}` });
  }
  for (const t of tasks) {
    if (getTask(app, rootId, t.seq).state !== "disputed") continue;
    toAssistant(app, rootId, t.seq, "编码 Agent 和评审项有分歧，评审负责人没有给出裁决（双方的说法在“之前的情况”里）。", { by: "host", kind: "host", text: "评审负责人没有裁决" });
  }
}

/** review-lead's ruling on one dispute (rule_dispute). */
export function ruleDispute(app: App, rootId: string, seq: number, a: { decision: "coder" | "reviewer" | "owner"; note: string; question?: string; options?: string[] }) {
  const t = getTask(app, rootId, seq);
  if (t.state !== "disputed") throw new HttpError(400, `${taskLabel(seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，没有要裁决的异议`);
  const note = { by: "review-lead", kind: "lead" as const, text: `裁决：${{ coder: "异议成立，不做", reviewer: "照评审的意见改", owner: "交给本人" }[a.decision]}：${a.note.trim()}` };
  if (a.decision === "coder") {
    updateTask(app, rootId, seq, { state: "wontdo" }, note);
    for (const id of t.origin.findings ?? []) run(app.db, "update review_findings set state = 'rejected', triage_note = ? where id = ?", `评审负责人裁决异议成立：${truncate(a.note, 900)}`, id);
  } else if (a.decision === "reviewer") updateTask(app, rootId, seq, { state: "todo" }, note);
  else toDecide(app, rootId, seq, { question: a.question!.trim(), options: a.options ?? [], why: a.note.trim(), from: "评审负责人" }, note);
  return `已裁决 ${taskLabel(seq)}：${note.text.slice(3, 40)}。`;
}

// ---- the coder asks the check that raised a task ------------------------------------------------------

/**
 * The coder is unsure what a finding means or how far to go: it asks the check that raised it, which
 * answers in its own session for this work (it remembers why it raised the finding, and its later
 * verification remembers the exchange). Both sides are noted on the task. The general `ask_agent`
 * consultation underneath (consult.ts); only the target and the session are this work's.
 */
export async function askReviewer(app: App, codeRunId: string, actorRunId: string, seq: number, question: string, userId?: string): Promise<string> {
  const run = getRun(app, codeRunId);
  const rootId = workRootOf(app, run.id);
  const t = getTask(app, rootId, seq);
  if (!t.verifier) throw new HttpError(400, `${taskLabel(seq)} 不是评审问题，没有提出它的评审项可以问；对需求有疑问用 report_task 交给本人`);
  const ctx = await checkScope(app, run);
  const verifier = t.verifier;
  const { role, spec, ...args } = checkArgs(app, rootId, verifier, run);
  updateTask(app, rootId, seq, {}, { by: "coder", kind: "consult", text: `问${ctx.label(verifier)}：${truncate(question.trim(), 1500)}` });
  const { consultAgent } = await import("./consult.ts");
  let answer = "";
  // Its session takes one turn at a time: an answer waits for a verification it is doing.
  const reply = await withCheck(rootId, verifier, () => consultAgent(app, {
    role,
    ...(spec ? { spec } : {}),
    label: `${ctx.label(verifier)}评审`,
    question: `编码 Agent 在改 ${taskLabel(seq)}（来自你提的问题）时有疑问。回答它的问题：问题在哪、为什么、改到什么程度算解决；只回答，不提交评审结论。\n\n${taskText(app, t)}\n\n## 它的问题\n\n${question.trim()}`,
    askedBy: "编码 Agent",
    parentRunId: actorRunId,
    spaceId: run.spaceId!,
    userId: userId ?? runUser(app, run.id),
    extra: {
      ...args,
      // Fresh at the call: a verification just before may have moved the session on.
      resumeSessionId: sessionOf(app, rootId, verifier),
      spaces: ctx.spaces,
      alsoRead: ctx.indexed,
      ...ctx.workspace,
    },
    onDone: (res) => {
      keepSession(app, rootId, verifier, res.sessionId, res.contextUsage?.used);
      answer = res.reply ?? res.text;
    },
  }));
  if (answer.trim()) updateTask(app, rootId, seq, {}, { by: verifier, kind: "consult", text: `回答：${truncate(answer.trim(), 1500)}` });
  return reply;
}

// ---- owner questions --------------------------------------------------------------------------------

const SKIP = "不做这一项";

/**
 * One card per task waiting for the owner, in the conversation the work reports to (or the home page).
 * Tasks waiting on the assistant never get one: it is woken for them (wakeAssistantForTasks) and
 * passes on to the owner only what it cannot settle, as a question with options (settleTask).
 */
function ensureOwnerAsks(app: App, rootId: string) {
  const w = workState(app, rootId);
  const asks = { ...(w.asks ?? {}) };
  const last = lastRound(app, rootId);
  const chain = (last.output as { codeChain?: CodeChain }).codeChain;
  let changed = false;
  for (const t of listTasks(app, rootId).filter((x) => x.state === "owner")) {
    const id = asks[String(t.seq)];
    if (id && one(app.db, "select 1 from asks where id = ? and status = 'pending'", id)) continue;
    const ask = createAsk(app, {
      runId: last.id,
      conversationId: chain ? reportConversation(app, chain) : null,
      userId: workOwner(app, rootId),
      question: `「${truncate(getRun(app, rootId).title, 40)}」的 ${taskLabel(t.seq)}「${t.title}」需要你决定：\n\n${ownerQuestionText(app, t)}\n\n其他修改项照常推进；可以在输入框里写你的做法。`,
      options: [...t.options, SKIP].map((label) => ({ label })),
      allowText: true,
      context: { handler: "code-task", workId: rootId, seq: t.seq },
    });
    asks[String(t.seq)] = ask.id;
    changed = true;
  }
  if (changed) setWorkState(app, rootId, { asks });
}

/**
 * The assistant settles a task waiting on it — done again (with what to do differently), not done,
 * or passed on to the owner as a question with options — or relays the owner's answer to one waiting
 * on the owner. What it may do is decided here, not by its instructions:
 * - a task waiting on the owner moves only on the owner's words this turn: once the card is out the
 *   work waits for them (the assistant decided before asking, `toDecide`), it is not answered for them
 *   in a background turn;
 * - one task goes back to be done at most ASSISTANT_RETRIES times by the assistant alone;
 * - a retry starts the next round only within the budget (advanceWork).
 * A card already sent closes, saying who answered it.
 */
export function settleTask(app: App, rootId: string, seq: number, a: { action: "retry" | "skip" | "owner" | "later"; text: string; ownerWords: boolean; question?: string; options?: string[] }, by: string) {
  const t = getTask(app, rootId, seq);
  // A review fix still to do may be set aside or turned down too: the assistant judges it against what the work is for.
  if ((a.action === "later" || a.action === "skip") && t.state === "todo") {
    if (t.kind !== "fix" && !a.ownerWords) throw new HttpError(409, `${taskLabel(seq)} 是需求本身的一项，只有本人能说不做或以后再做`);
    if (a.action === "later") deferTask(app, rootId, seq, a.text, { by, kind: "assistant", text: `以后再做：${a.text}` });
    else {
      updateTask(app, rootId, seq, { state: "wontdo" }, { by, kind: "assistant", text: `不做：${a.text}` });
      rejectFindings(app, t, a.text);
    }
    return advanceWork(app, rootId, { owner: a.ownerWords });
  }
  if (t.state !== "assistant" && t.state !== "owner") throw new HttpError(409, `${taskLabel(seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，不在等处理`);
  if (t.state === "owner") {
    if (a.action === "owner") throw new HttpError(409, `${taskLabel(seq)} 已经在等本人`);
    if (!a.ownerWords) throw new HttpError(403, `${taskLabel(seq)} 在等本人决定（卡片已经发给本人）：本人在这一轮回答了才转达，不替本人作决定，也不替本人说不做；在本人回答之前这一项不动，别的项照常推进`);
  }
  if (a.action === "retry" && t.state === "assistant" && !a.ownerWords && retriesBy(t) >= ASSISTANT_RETRIES)
    throw new HttpError(409, `${taskLabel(seq)} 你已经让它重做过 ${retriesBy(t)} 次还没好：换一种做法要本人定，用 owner 写清问题和两三个选项；做不了的用 skip 写理由`);
  if (a.action === "owner") {
    const options = (a.options ?? []).map((o) => o.trim()).filter(Boolean);
    if (!a.question?.trim() || options.length < 2) throw new HttpError(400, "交给本人要写 question（本人要定什么、为什么只有本人能定）和两三个 options（各自的做法）；没有可选的做法、只是要人去做事的（补字段、等别的团队），用 skip 写明在等什么");
    updateTask(app, rootId, seq, { state: "owner", question: a.question.trim(), options }, { by, kind: "assistant", text: `交给本人：${a.text}` });
    ensureOwnerAsks(app, rootId);
    return null;
  }
  const verb = { skip: "不做", later: "以后再做", retry: "重做" }[a.action];
  const note = { by, kind: "assistant" as const, text: `${verb}：${a.text}` };
  // The owner's words are their decision (taskText shows it); the assistant's stay a note on the task.
  const answer = a.ownerWords ? { answer: a.text } : {};
  if (a.action === "later") deferTask(app, rootId, seq, a.text, note);
  else if (a.action === "skip") {
    updateTask(app, rootId, seq, { state: "wontdo", ...answer }, note);
    if (!a.ownerWords) rejectFindings(app, t, a.text);
  } else updateTask(app, rootId, seq, { state: "todo", attempts: 0, ...answer }, note);
  closeTaskAsk(app, rootId, seq, `已由助手转达你在对话里的回答（${verb}）：${truncate(a.text, 300)}`);
  return advanceWork(app, rootId, { owner: a.ownerWords });
}

/** The findings behind a review fix the assistant turned down: rejected, with its reason, as review-lead's would be. */
function rejectFindings(app: App, t: CodeTask, why: string) {
  for (const id of t.origin.findings ?? []) run(app.db, "update review_findings set state = 'rejected', triage_note = ? where id = ?", `助手驳回：${truncate(why, 900)}`, id);
}

/** Tasks the assistant may add on its own to one delegation (what the requirement asked and nobody did). */
export const ASSISTANT_ADDS = 5;

/**
 * The assistant adds a task the work is missing: something the requirement asked for that no task
 * covers, or a fix the reviews missed. Coded in the next round, within the budget like any retry.
 */
export function addAssistantTask(app: App, rootId: string, a: { title: string; doneWhen: string; ownerWords: boolean }, by: string) {
  const added = listTasks(app, rootId).filter((t) => t.notes[0]?.kind === "assistant" && t.notes[0].text.startsWith("助手新增")).length;
  if (!a.ownerWords && added >= ASSISTANT_ADDS) throw new HttpError(409, `这次交办你已经自己加了 ${added} 项；再加要本人同意（本人说了再在那一轮加），或者用 continue_code_run（when=now）交代给编码 Agent`);
  const task = addTask(app, rootId, { title: a.title.trim(), doneWhen: a.doneWhen.trim(), kind: "build", origin: { note: a.doneWhen.trim() } }, by);
  updateTask(app, rootId, task.seq, {}, { by, kind: "assistant", text: `助手新增：${truncate(a.doneWhen.trim(), 1500)}` });
  return { task: getTask(app, rootId, task.seq), next: advanceWork(app, rootId, { owner: a.ownerWords }) };
}

/** The owner's answer to a task's question: done their way, or not at all. Then the work goes on. */
export function answerTask(app: App, rootId: string, seq: number, a: { choice?: string | null; text?: string | null; skip?: boolean }, by: string) {
  const t = getTask(app, rootId, seq);
  // The owner may also settle a task the assistant holds: their word comes first.
  if (t.state !== "owner" && t.state !== "assistant") throw new HttpError(409, `${taskLabel(seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，不在等你决定`);
  const text = [a.choice && a.choice !== SKIP ? a.choice : "", a.text?.trim() ?? ""].filter(Boolean).join("：");
  if (a.skip || a.choice === SKIP) updateTask(app, rootId, seq, { state: "wontdo", answer: text || "不做" }, { by, kind: "owner", text: `本人决定不做${a.text?.trim() ? `：${a.text.trim()}` : ""}` });
  else {
    if (!text) throw new HttpError(400, "选一个做法，或者写下你要怎么做");
    updateTask(app, rootId, seq, { state: "todo", answer: text, attempts: 0 }, { by, kind: "owner", text: `本人决定：${text}` });
  }
  closeTaskAsk(app, rootId, seq);
  return advanceWork(app, rootId, { owner: true });
}

/**
 * At start: a card left for a task that no longer waits on the owner (it moved on, or now waits on the
 * assistant) closes, and the assistant is woken for tasks waiting on it that no turn is taking.
 */
const durationChecks = new WeakSet<App>();

function watchTaskDurations(app: App) {
  if (durationChecks.has(app)) return;
  durationChecks.add(app);
  const check = () => {
    const coding = all<{ work_id: string; seq: number }>(app.db, `select t.work_id,t.seq from runs r join code_tasks t
      on t.work_id=coalesce(json_extract(r.input,'$.continueFrom'),r.id)
      where r.kind='code' and r.status='running' and (json_extract(r.input,'$.longTaskId') is not null
        or exists (select 1 from long_tasks lt where lt.source_kind='code' and lt.source_id=t.work_id and lt.status='active'))
      and t.state='coding' and json_extract(t.origin,'$.slow') is null`);
    for (const row of coding) {
      const t = getTask(app, row.work_id, row.seq);
      const note = checkTaskDuration(app, t);
      if (!note) continue;
      signalCodeWork(app, t.workId, note, true);
      updateTask(app, t.workId, t.seq, { origin: { ...t.origin, slow: true } });
    }
  };
  const timer = setInterval(check, 60_000);
  timer.unref();
  app.events.once("close", () => clearInterval(timer));
}

export function reconcileWaiting(app: App) {
  watchTaskDurations(app);
  // Confirm cards held back when the process stopped go out, or wait out what is left of their hold.
  void releaseHeldConfirms(app).catch((e) => console.warn("[omem] 确认卡没能发出：", (e as Error).message));
  let closed = 0;
  // “按评审修改？” cards still open on reviews of someone else's branch (sent before such reviews
  // stopped asking): the code is the author's, there is nothing to decide here.
  for (const a of all<{ id: string; run_id: string }>(app.db, "select a.id, a.run_id from asks a join runs r on r.id = a.run_id where a.status = 'pending' and json_extract(a.context, '$.handler') = 'review-done' and json_extract(r.input, '$.branches') is not null")) {
    try {
      if (!othersReviewOf(app, getRun(app, a.run_id))) continue;
      cancelAsk(app, a.id, "这是别人的分支，评审只出结论，问题交给作者改，不用在这里决定。");
      closed++;
    } catch (e) { console.warn(`[omem] 评审 ${a.run_id} 的卡片没能收起：${(e as Error).message}`); }
  }
  let woken = 0;
  let moved = 0;
  const ended = (rootId: string) => all<{ output: string }>(app.db, "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", rootId, rootId)
    .some((r) => { const o = JSON.parse(r.output ?? "{}"); return o.appliedAt || o.discardedAt; });
  for (const a of all<{ id: string; w: string; s: number }>(app.db, "select id, json_extract(context, '$.workId') w, json_extract(context, '$.seq') s from asks where status = 'pending' and json_extract(context, '$.handler') = 'code-task'")) {
    const t = one<{ state: string }>(app.db, "select state from code_tasks where work_id = ? and seq = ?", a.w, a.s);
    // Confirmed (pushed) or discarded since: nothing of it waits on anyone any more.
    const over = !!t && ended(a.w);
    // Never decided: set aside, so the next delegation on the branch asks again.
    if (over) deferTask(app, a.w, a.s, "交办确认时还没定", { by: "host", kind: "host", text: "交办已经确认或丢弃，这一项不再等处理，记成以后再做" });
    if (t?.state === "owner" && !over) continue;
    if (t) closeTaskAsk(app, a.w, a.s);
    cancelAsk(app, a.id);
    closed++;
  }
  for (const { work_id } of all<{ work_id: string }>(app.db, "select distinct work_id from code_tasks where state = 'assistant'")) {
    const rounds = all<{ output: string }>(app.db, "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", work_id, work_id);
    if (rounds.some((r) => { const o = JSON.parse(r.output ?? "{}"); return o.appliedAt || o.discardedAt; })) continue;
    if (hasAssistant(app, work_id)) {
      if (wakeAssistantForTasks(app, work_id)) woken++;
      continue;
    }
    // Started without a conversation (the web, another device): nobody but the owner settles them.
    for (const t of listTasks(app, work_id).filter((x) => x.state === "assistant")) toAssistant(app, work_id, t.seq, t.question ?? "");
    ensureOwnerAsks(app, work_id);
    const last = lastRound(app, work_id);
    if (last.output.verdict === "awaiting-assistant") setRunOutput(app, last.id, { verdict: "awaiting-owner", reviewStop: "owner" });
    moved++;
  }
  return { closed, woken, moved };
}

/**
 * The owner asks for another stage review (one was cut off, or they want a second look): the review
 * marker goes back to checkpoint `from` (default: the one before the latest) and a round with nothing
 * to code runs it on what changed since. Its findings become tasks as usual.
 */
export function reviewAgain(app: App, rootId: string, opts: { from?: number } = {}): Run {
  const latest = listCheckpoints(app, rootId).at(-1)?.seq ?? 0;
  if (!latest) throw new HttpError(409, "还没有可以评审的改动");
  const last = lastRound(app, rootId);
  if (["queued", "running"].includes(last.status)) throw new HttpError(409, `第 ${roundOf(last)} 轮还在进行，结束后会照常评审`);
  const from = Math.max(0, Math.min(opts.from ?? latest - 1, latest - 1));
  setWorkState(app, rootId, { stageAt: from, paused: null });
  renewBudget(app, rootId, roundOf(last));
  // A round that only asks for review: no task to code, no revert, so it is not a revert-only round.
  const next = advanceWork(app, rootId, { owner: true }) ?? queueRound(app, rootId, last, `重新评审（检查点 ${from} → ${latest}）`);
  if (!next) throw new HttpError(409, "这次交办现在不能再开一轮（已确认、丢弃，或工作区已经不在）");
  setRunOutput(app, last.id, { verdict: "continuing", reviewStop: null });
  return next;
}

/** The task's card closes; `how` (who settled it, how) shows on the card instead of a bare “expired”. */
export function closeTaskAsk(app: App, rootId: string, seq: number, how?: string) {
  const w = workState(app, rootId);
  const id = w.asks?.[String(seq)];
  if (!id) return;
  cancelAsk(app, id, how);
  const asks = { ...(w.asks ?? {}) };
  delete asks[String(seq)];
  setWorkState(app, rootId, { asks });
}

registerAskHandler("code-task", async (app: App, ask: Ask, ctx) => {
  const { workId, seq } = ctx as { workId: string; seq: number };
  const t = getTask(app, workId, seq);
  if (t.state !== "owner" && t.state !== "assistant") return;
  const choice = ask.choice !== null ? ask.options[ask.choice]?.label ?? null : null;
  const text = choice && ask.answer?.startsWith(choice) ? ask.answer.slice(choice.length).replace(/^[：:]\s*/, "") : ask.choice === null ? ask.answer : "";
  const w = workState(app, workId);
  const asks = { ...(w.asks ?? {}) };
  delete asks[String(seq)];
  setWorkState(app, workId, { asks });
  answerTask(app, workId, seq, { choice, text, skip: choice === SKIP }, ask.answeredBy ?? ask.userId);
});

/**
 * The owner's words for a task-driven delegation (continue_code_run, the run
 * page): while the coder is coding they reach it at once (code-steer.ts) and null is returned;
 * otherwise, or when `asTask`, they become a task for the current round if it can take the task,
 * or for the next round, which starts now when nothing is running.
 */
export function ownerNote(app: App, runId: string, text: string, by: string, opts: { asTask?: boolean; item?: string } = {}): { task: CodeTask; next: Run | null; handedTo?: Run; current?: boolean } | null {
  const rootId = workRootOf(app, runId);
  const last = latestRound(app, rootId);
  const stage = roundStage(last);
  const coding = stage === "queued" || stage === "coding";
  if (coding && !opts.asTask) return null;
  if (by === OWNER) renewBudget(app, rootId, roundOf(last));
  const current = coding && !last.input.peerCoder && !last.input.syncOnly && !last.input.moveToTarget;
  const first = text.trim().split("\n")[0];
  let task = addTask(app, rootId, { title: truncate(first, 120), doneWhen: text.trim(), kind: by === "supervisor" ? "build" : "owner", origin: { note: text.trim(), ...(opts.item ? { item: opts.item } : {}) } }, by);
  if (current) {
    task = updateTask(app, rootId, task.seq, { state: "coding", coderRun: last.id });
    addCodeNote(app, last.id, `${by === "supervisor" ? "助手" : "本人"}补充修改项 ${taskLabel(task.seq)}：${text}`, by);
    return { task, next: null, current, handedTo: last };
  }
  addRunEvent(app, last.id, "status", { text: `${by === "supervisor" ? "助手" : "本人"}补充记为待做项 ${taskLabel(task.seq)}：${truncate(first, 120)}` });
  if (stage !== "ended") return { task, next: null };
  return { task, next: advanceWork(app, rootId, { owner: true }) };
}

/**
 * The owner switched the AI of a task-driven delegation (continue_code_run's execution or
 * review_execution): the rounds from the next one use it. A round still queued on its start keeps
 * the AI it was given; the reply says so.
 */
export function setWorkAI(app: App, runId: string, ai: { execution?: Execution; reviewExecution?: Execution }): string {
  if (!ai.execution && !ai.reviewExecution) return "";
  const rootId = workRootOf(app, runId);
  setWorkState(app, rootId, { ...(ai.execution ? { execution: ai.execution } : {}), ...(ai.reviewExecution ? { reviewExecution: ai.reviewExecution } : {}) });
  const name = (e: Execution) => [e.profile, e.model, e.effort].filter(Boolean).join(" · ");
  const last = lastRound(app, rootId);
  // A round waiting for a spent quota has not got anywhere on the old AI: it takes the new one and goes on now.
  if (ai.execution && endQuotaWait(app, last.id, ai.execution))
    return `编码改用 ${name(ai.execution)}：${last.id} 这一轮原来在等额度恢复，现在就用它接着做。${ai.reviewExecution ? `评审改用 ${name(ai.reviewExecution)}，从下一轮起。` : ""}`;
  const busy = last.status === "queued" || last.status === "running";
  return `${ai.execution ? `编码改用 ${name(ai.execution)}` : ""}${ai.execution && ai.reviewExecution ? "，" : ""}${ai.reviewExecution ? `评审改用 ${name(ai.reviewExecution)}` : ""}，从${busy ? `下一轮起（${last.id} 正在进行，要现在换就先 stop_code_run 再继续）` : "这一轮起"}。`;
}

/**
 * Words about how a task-driven delegation goes on rather than a change of their own (go on, mind
 * this, the environment works now): they reach the coder as the round's instructions — at once while
 * it codes, else with the next round, which starts now when there are tasks to do. Made a task, such
 * words could never be finished by a commit and would only come back as tries that failed.
 */
export function workNote(app: App, runId: string, text: string, by: string): string {
  const rootId = workRootOf(app, runId);
  const { stage, runId: at } = addCodeNote(app, runId, text, by);
  if (stage === "coding" || stage === "queued") return `已交给第 ${roundOf(getRun(app, at))} 轮 ${at}，跟着它；不用再起一轮，不是卡住。`;
  const next = advanceWork(app, rootId, { owner: true });
  if (next) return `第 ${next.input.round ?? "?"} 轮 ${next.id} 开始做，这段话作为这一轮的交代交给编码 Agent。`;
  const tasks = listTasks(app, rootId);
  const waiting = tasks.filter((t) => t.state === "owner" || t.state === "assistant");
  const w = workState(app, rootId);
  // There is work to do but no round started: a long task's budget refuses it inside queueRound; say so.
  const task = tasks.some((t) => t.state === "todo") ? longTaskForRun(app, rootId) : null;
  const stop = task && workBudgetStop(app, task, rootId);
  return [
    `记下了，下一轮开始时交给编码 Agent。${w.paused ? `交办暂停着（${w.paused}），` : stop ? `${stop}，` : roundOf(lastRound(app, rootId)) >= w.until ? `自动推进的 ${w.until} 轮用完了，` : "现在没有待做的修改项，"}所以没有开新的一轮。`,
    waiting.length ? `在等处理的：${waiting.map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 40)}」${t.state === "assistant" ? "（等你处理）" : "（等本人决定）"}`).join("、")}。等你处理的用 settle_code_task 处理；等本人决定的，本人在这一轮回答了才用 settle_code_task（action=retry）转达。` : "",
    "要加一项新的修改，再调用一次并传 new_item=true。",
  ].filter(Boolean).join("\n");
}
