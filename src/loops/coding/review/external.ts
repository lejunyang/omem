import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import type { PeerReviewer } from "../code.ts";
import { missingReview } from "./required.ts";
import { requireCodeUser } from "../review-decisions.ts";
import { checkBrief, FINDING_FORMAT, reviewChecks, reviewFor } from "./review.ts";
import { loadRole } from "../../../kernel/agent/run/runner.ts";
import { requireReviewModel } from "../../../kernel/agent/backends/models.ts";
import { createRun, getRun, runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { readAgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import { type Out, fence, roundOf, reviewContext, SPLIT_BRIEF, currentPoints } from "./context.ts";

// ---- an outside Agent as the reviewer ------------------------------------------------------------

/** The branch review a device's outside Agent reviews, checked against the caller. */
async function peerReview(app: App, codeRunId: string, caller: string, model?: string | null) {
  const run = await getRun(app, codeRunId);
  const peer = run.kind === "code" ? (run.input as { peerReviewer?: PeerReviewer }).peerReviewer : undefined;
  if (!peer) throw new HttpError(400, `运行 ${codeRunId} 不是交给设备外部 Agent 的分支评审`);
  if (peer.caller !== caller) throw new HttpError(403, `这次评审交给的是设备 ${peer.caller}，不是 ${caller}`);
  requireReviewModel(model, app.config.review.excludedModels);
  return { run, peer };
}

async function submitted(app: App, run: Run, check: string) {
  const row = await reviewFor(app, run.id, roundOf(run), check);
  return !!row && row.verdict !== "failed";
}

const DIFF_PAGE = 40_000;

/**
 * What the outside Agent reads to review: the same materials the checks here read, each check's
 * own guide (its role or profile), and how to hand results in. `diff` pages through the full diff.
 */
export async function peerReviewTask(app: App, codeRunId: string, caller: string, opts: { part?: "brief" | "diff"; offset?: number; model?: string | null } = {}) {
  const { run } = await peerReview(app, codeRunId, caller, opts.model);
  const stage = (run.output as { reviewStage?: string }).reviewStage;
  if (!(run.output as Out).reviewPlan) {
    if (run.status === "queued" || run.status === "running") return `运行 ${run.id} 还在准备：检出分支、取改动、建索引。过一两分钟再取。`;
    throw new HttpError(409, `运行 ${run.id} 没有准备好评审（${run.status}${run.error ? `：${run.error}` : ""}）`);
  }
  const { plan, indexed, infos, label, brief, diffText, results, worktrees } = await reviewContext(app, codeRunId);
  if (opts.part === "diff") {
    const at = Math.max(0, opts.offset ?? 0);
    const page = diffText.slice(at, at + DIFF_PAGE);
    const next = at + page.length < diffText.length ? `\n\n（共 ${diffText.length} 字，下一段 offset=${at + page.length}）` : "\n\n（diff 到此为止）";
    return `${fence("diff", page)}${next}`;
  }
  const received = new Set(await seqFilter(plan!.checks, c => submitted(app, run, c)));
  const pending = plan!.checks.filter((c) => !received.has(c));
  const points = (await currentPoints(app, run)).length;
  const guide = (name: string) => {
    const info = infos.get(name);
    if (!info || info.missing) return `## 评审项 ${name}（${label(name)}）\n\n评审档案不存在或未启用，请发起人恢复档案。`;
    const text = info.builtin ? loadRole(name, app).body : readAgentSpec(app, name).prompt;
    return [`## 评审项 ${name}（${label(name)}）${received.has(name) ? "：已提交" : ""}`, info.guide ? `本人对这一项的要求：${info.guide}` : "", text, checkBrief(info, plan!)].filter(Boolean).join("\n\n");
  };
  const stageLine = stage === "incomplete" ? "点名项未完成，等发起人决定是否补交" : stage === "peer" ? `还没提交：${pending.length ? pending.map(label).join("、") : "（无）"}` : `评审已经${stage === "done" ? "结束" : "在汇总"}，不再接收提交`;
  return [
    `# 分支评审 ${run.id}：${run.title}`,
    [
      `这次评审交给你（第 ${roundOf(run)} 轮）。${stageLine}；需求拆分${points ? `已提交 ${points} 个变更点` : "还没提交"}。`,
      "工作区在评审所在的机器上，不在你这台机器上：",
      `- 改过的文件已建索引，空间 ${indexed.length ? indexed.join("、") : "（没有）"}：用 read_source / search / find_symbol 读，space 填这些 id；`,
      `- 没改过的文件在仓库空间 ${results.map((r) => r.space).join("、")}（检出的是它平时的分支，和这次的基线可能有出入）；`,
      "- 完整 diff 用 review_task 的 part=diff 分页取。",
      "提交：先用 submit_change_points（带 run_id）交需求拆分（可选，交了网页“变更”视图才有内容），再每个评审项调用一次 submit_review（带 run_id 和 check）。最后一项交上去，这台机器就汇总结论、通知本人；不用再写文字结论。",
      worktrees.length > 1 ? `涉及 ${worktrees.length} 个仓库：文件路径写成 仓库空间id/路径。` : "",
    ].filter(Boolean).join("\n"),
    brief,
    FINDING_FORMAT,
    `## 需求拆分（可选）\n\n${SPLIT_BRIEF.replace(/^## .*\n/, "")}`,
    ...plan!.checks.map(guide),
  ].join("\n\n");
}

/** Whether the run takes this outside Agent's submissions now (throws why not). */
export async function acceptPeerSubmission(app: App, codeRunId: string, caller: string, check?: string, model?: string | null) {
  const { run } = await peerReview(app, codeRunId, caller, model);
  const out = run.output as Out & { reviewStage?: string };
  if (out.reviewStage !== "peer" || !out.reviewPlan) throw new HttpError(409, out.reviewPlan ? "这次评审已经在汇总或结束了，不再接收提交" : "评审还在准备，先用 review_task 看准备好了没有");
  if (check && !out.reviewPlan.checks.includes(check)) throw new HttpError(400, `这次评审没有评审项 ${check}；有：${out.reviewPlan.checks.join("、")}`);
  if (missingReview(run)) {
    await requireCodeUser(app, run);
    if (!check || await submitted(app, run, check)) throw new HttpError(409, "补审只接收还没完成的评审项");
    if (!reviewChecks(app).some(c => c.name === check && !c.missing)) throw new HttpError(409, "评审档案不存在或未启用");
  }
  return run;
}

/**
 * After each check an outside Agent submits: with every check in, queue the `review` run that
 * rules (reviewRound reads the submissions instead of running the checks). Returns what to tell it.
 */
export async function peerSubmitted(app: App, codeRunId: string) {
  const run = await getRun(app, codeRunId);
  const plan = (run.output as Out).reviewPlan!;
  const pending = await seqFilter(plan.checks, async c => !await submitted(app, run, c));
  if (pending.length) return `还差：${pending.join("、")}。`;
  await setRunOutput(app, run.id, { verdict: null, reviewStage: "queued" });
  const r = await createRun(app, { kind: "review", spaceId: run.spaceId, title: `评审：${truncate(run.title, 60)}`, input: { codeRunId: run.id }, parentId: run.id, userId: await runUser(app, run.id) });
  return `评审项都交齐了，已开始汇总（运行 ${r.id}），结论会通知本人。`;
}
