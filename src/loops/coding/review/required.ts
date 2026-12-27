import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import type { RoundReview } from "../code-steer.ts";
import type { ReviewPlan } from "./review.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { reviewInput, sameReviewHeads } from "./review-resume.ts";

/** Both the coding run itself and a separate review run can be writing this round's results. */
export async function reviewBusy(app: App, run: Run) {
  if (run.output.reviewStage && ["queued", "running"].includes(run.status)) return true;
  return !!await one(app.db, "select 1 from runs where parent_id = ? and kind = 'review' and status in ('queued', 'running')", run.id);
}

/** Unfinished checks named by the initiator follow the work, even through a targeted next round. */
type PendingReview = { codeRunId: string; checks: string[] };
export const pendingReview = (root: Run) => root.output.pendingReview as PendingReview | null | undefined;

export function requireReviewed(root: Run) {
  const pending = pendingReview(root);
  if (pending) throw new HttpError(409, `点名的评审项还没完成（${pending.checks.join("、")}），请先在评审卡上处理。`);
  const waived = root.output.waivedReviewHeads as Record<string, string> | undefined;
  if (waived && !sameReviewHeads(waived, reviewInput(root, (root.output.worktrees ?? []) as WorktreeRef[]).versions))
    throw new HttpError(409, "工作分支的提交或补丁已变化，本轮放行已失效，请重新评审。");
  return waived;
}

/** Freeze the choice when the plan is made. Changes made after that apply to later rounds only. */
export function requiredChecks(plan: ReviewPlan, run: Run, first: Run, task: boolean) {
  const named = ((task ? first.input.reviewChecks : run.input.reviewChecks ?? first.input.reviewChecks) ?? []) as string[];
  const owned = (run.input.roundReview as RoundReview | undefined)?.checks;
  const only = run.input.reviewOnly as string[] | undefined;
  const required = plan.required ?? (task ? [...named, ...(owned ?? [])] : owned?.length ? owned
    : named.filter(n => !only?.length || only.includes(n) || plan.checks.includes(n)));
  return [...new Set([...required, ...(pendingReview(first)?.checks ?? [])])];
}

export async function holdReview(app: App, rootId: string, codeRunId: string, checks: string[]) {
  await setRunOutput(app, rootId, { pendingReview: { codeRunId, checks } });
}

export async function finishReview(app: App, rootId: string, codeRunId: string, waived: MissingReview | null) {
  const pending = pendingReview(await getRun(app, rootId));
  if (pending && pending.codeRunId !== codeRunId) throw new HttpError(409, "点名项已经交给另一轮评审");
  await setRunOutput(app, rootId, { pendingReview: null, waivedReviewHeads: waived?.versions });
}

export type MissingReview = {
  failed: { name: string; error: string }[];
  required: string[];
  message: string;
  rows: string[];
  versions: Record<string, string | null>;
};
export type ReviewWaiver = { runId: string; askId: string; by: string; at: string; round: number; checks: string[] };
export const missingReview = (run: Run) => run.output.reviewMissing as MissingReview | null | undefined;

/** A waiver covers one specific set of submitted results. It never turns a failed row into a pass. */
export async function reviewRowIds(app: App, id: string, round: number) {
  return (await all<{ id: string }>(app.db, "select id from reviews where code_run_id = ? and round = ? order by id", id, round)).map(r => r.id);
}

export async function requireCurrentReview(app: App, run: Run, versions: Record<string, string | null>, waiver?: ReviewWaiver) {
  const gap = missingReview(run);
  const plan = run.output.reviewPlan as ReviewPlan | undefined;
  const round = Number(run.input.round ?? 1);
  const rows = await reviewRowIds(app, run.id, round);
  if (!gap?.required.length || !plan || gap.failed.length >= plan.checks.length ||
      !sameReviewHeads(gap.versions, versions) || !sameReviewHeads(run.output.reviewVersions ?? run.output.reviewHeads, versions) ||
      rows.length !== gap.rows.length || rows.some((id, i) => id !== gap.rows[i]) ||
      waiver && (waiver.askId !== run.output.reviewAskId || waiver.round !== round || waiver.by !== await runUser(app, run.id) ||
        waiver.checks.length !== gap.required.length || waiver.checks.some(n => !gap.required.includes(n))))
    throw new HttpError(409, "代码或评审结果已经变化，请重新评审。");
  return gap;
}
