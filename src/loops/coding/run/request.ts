import { seqMap } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { createCodeRound } from "../../supervise/supervisor-code.ts";
import { requireReviewModel } from "../../../kernel/agent/backends/models.ts";
import type { BranchSync } from "../branch/code-round-sync.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import type { App } from "../../../core/app.ts";
import { git } from "../../../core/git.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { personIdentity } from "../../../kernel/agent/git/member-git.ts";
import { delegationInSandbox } from "../../../kernel/identity/permissions.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { linkRunToItem, workItem } from "../../../context/items/work/materials.ts";
import { worktreesOf, homeSpace, codeRepos } from "./worktrees.ts";

export type CodeInput = {
  studyFindingId?: string;
  execution?: Execution;
  /** Checks the owner named, always reviewed whatever review-lead picks (docs/v2/loops/coding/review.md). */
  reviewChecks?: string[];
  /** Checks review-lead asked to re-run this round (the others are not affected by the fixes). */
  reviewOnly?: string[];
  reviewExecution?: Execution;
  /** The AI named per review check, `review-lead` or `split` (review.ts namedReviewAI). */
  reviewExecutions?: Record<string, Execution>;
  task: string;
  /** Applies to every repository unless `checks` names one for it. */
  checkCommand?: string;
  /** Repository spaces to change together; defaults to the run's space. */
  repos?: string[];
  checks?: Record<string, string>;
  /**
   * Review existing branches instead of coding (by repository space): each is checked out
   * detached, its changes since it left `base` (default: origin's default branch) are what the
   * review sees, and nothing is applied. `fetch` updates them from origin first.
   */
  branches?: Record<string, { branch: string; base?: string }>;
  fetch?: boolean;
  /**
   * A branch review of someone else's change (a colleague asked the owner to review): it only gives
   * its conclusion — nobody here is asked whether to fix, and nothing here codes on that branch.
   * Said by whoever started the review; unsaid, the branch's commits tell (output.othersWork).
   */
  othersWork?: boolean;
  /** Code on top of an existing branch (by repository space): its work branch (code-branch.ts). */
  fromBranches?: Record<string, string>;
  /** Explicit committed baseline for an owner's study finding; always creates a new branch. */
  startCommits?: Record<string, string>;
  /** A new work branch's name (by repository space); without it the coding Agent names a temporary one. */
  branchNames?: Record<string, string>;
  /** More spaces the coder and reviewers may read: requirement docs, the source of a migration, past cases. */
  readSpaces?: string[];
  /** The item this work is for: the coder and reviewers read its materials (src/context/items/work/materials.ts). */
  itemId?: string;
  /** The item this work was done while working on, in another repository: background only (materials.ts workItem). */
  contextItemId?: string;
  /** The branch review this fixes: its reviewers also respect what the owner decided there. */
  fromReview?: string;
  /**
   * Git work before coding (code-sync.ts): pull the target branch's remote commits and/or merge or
   * rebase onto another branch; conflicts go to the coding Agent first. `syncOnly`:
   * that is the whole task, no coding after it.
   */
  sync?: BranchSync;
  syncOnly?: boolean;
  /** A later round: finish a sync stopped on conflicts, or continue after abandoning it. */
  syncResume?: boolean;
  syncResumeFrom?: string;
  syncAssistantNote?: string;
  skipImplicitSync?: boolean;
  resumeInterruptedCoding?: boolean;
  /** A later round: move the unapplied work onto the target branch's latest commit. */
  moveToTarget?: boolean;
  moveToTargetMode?: "merge" | "rebase";
  /**
   * A branch review an outside Agent on a paired device does itself (peer-agent.ts, review_branch
   * over `--peer`): this machine prepares the worktrees, index and plan, then waits for that Agent's
   * submit_review / submit_change_points; none of this machine's models is asked anything.
   */
  peerReviewer?: PeerReviewer;
  /**
   * Coding an outside Agent on a paired device does itself (peer-code.ts, delegate_code over
   * `--peer`): a round prepares the worktree and stops; the Agent edits through code_workspace, and
   * its `finish` queues a round with `peerFinished` that commits, checks and reviews what it did.
   */
  peerCoder?: PeerReviewer;
  peerFinished?: boolean;
  /**
   * Driven by tasks instead of rounds (docs/v2/loops/coding/coding-loop.md, code-tasks.ts / code-loop.ts): the
   * coder works task by task, each check verifies what it raised, review-lead picks what to review;
   * `maxRounds` is the budget the owner gave (else the coder estimates one, under the cap).
   */
  taskMode?: boolean;
  maxRounds?: number;
  /** Whether to write a design before coding (designs/work.ts wantsDesign); default auto. */
  design?: "auto" | "always" | "never";
  /** Whether the work has a code tour (tour/mode.ts tourMode); left out: its repositories' setting. */
  tour?: import("../tour/mode.ts").TourMode;
  /** A branch review: the design it is reviewed against (the design keeps only the latest review as its work). */
  designId?: string;
  /** A task-driven later round: what the owner or the assistant said for it since the last one (code-steer.ts notesText). */
  roundNotes?: string;
  /** A branch review of branches reviewed before (rereview.ts): the previous review, the owner's note, outside replies, the tips it saw. */
  rereviewOf?: string;
  rereviewNote?: string;
  rereviewInputs?: string;
  previousTips?: Record<string, string>;
};
export type PeerReviewer = { caller: string; session: string; agent?: string; model?: string };

/** Whether a coding run reviews existing branches (no coding round, nothing to apply). */
export const isBranchReview = (r: { input: unknown }) => !!(r.input as CodeInput).branches;
/** Whether a branch review looks at someone else's change: what its starter said, else what the commits' authors say (authoredByOthers). */
export const isOthersReview = (r: { input: unknown; output?: unknown }) =>
  isBranchReview(r) && ((r.input as CodeInput).othersWork ?? (r.output as { othersWork?: boolean } | null | undefined)?.othersWork ?? false);

/**
 * isOthersReview, also for a review from before the branch's authors were looked at when it ran: they
 * are looked at now (the commits are still in the repository) and kept on the run.
 */
export async function othersReviewOf(app: App, run: Run): Promise<boolean> {
  if (!isBranchReview(run)) return false;
  const known = (run.input as CodeInput).othersWork ?? (run.output as { othersWork?: boolean }).othersWork;
  if (known !== undefined) return known;
  const wts = (await worktreesOf(app, run.id)).filter((w) => w.tip);
  if (!wts.length) return false;
  const others = authoredByOthers(await seqMap(wts, async (wt) => ({ ...wt, repo: (await findSpace(app, wt.space))?.rootPath })), await reviewerEmail(app, run));
  await setRunOutput(app, run.id, { othersWork: others });
  return others;
}

/** Whose commits are the reviewer's own when that is not this machine's identity: a member's delegations commit as themselves (member-git.ts). */
export const reviewerEmail = async (app: App, run: Run) => await delegationInSandbox(app, run.id) ? (await personIdentity(app, await runUser(app, run.id)))?.email : undefined;

/**
 * Whether none of the reviewed branches' own commits are the owner's: the repository knows the
 * owner's Git email and no commit since the base carries it. Without an email set, or with nothing
 * committed, it cannot be told and the branch counts as the owner's (the review then asks what to fix).
 * `email`: the reviewer's, when it is not the repository's.
 */
export function authoredByOthers(worktrees: (Pick<WorktreeRef, "path" | "base" | "tip"> & { repo?: string | null })[], email?: string): boolean {
  let others = 0;
  for (const wt of worktrees) {
    // The owner's identity is the repository's own setting; a pooled workspace may not carry it.
    const at = wt.repo || wt.path;
    const mine = (email ?? git(at, ["config", "user.email"]).stdout.trim()).toLowerCase();
    if (!mine || !wt.tip) return false;
    const authors = git(at, ["log", "--no-merges", "--format=%ae", "-n", "500", `${wt.base}..${wt.tip}`]).stdout.split("\n").map((a) => a.trim().toLowerCase()).filter(Boolean);
    // omem's own commits where no identity was set (code-branch.ts) are the owner's work too.
    if (authors.includes(mine) || authors.includes("omem@localhost")) return false;
    others += authors.length;
  }
  return others > 0;
}

export type BranchReviewRequest = {
  space?: string;
  repos: string[];
  branch: string;
  /** Per repository, when the branch is named differently there. */
  branches?: Record<string, string>;
  base?: string;
  task?: string;
  title?: string;
  fetch?: boolean;
  /** Spaces the reviewers may read besides the repositories (already checked against the caller's access). */
  readSpaces?: string[];
} & Pick<CodeInput, "reviewChecks" | "reviewExecution" | "reviewExecutions" | "itemId" | "peerReviewer" | "designId" | "tour" | "rereviewOf" | "rereviewNote" | "rereviewInputs" | "previousTips" | "othersWork">;

/** Queue a review of existing branches: a `code` run without the coding round (runCodeTask). */
export async function createBranchReview(app: App, req: BranchReviewRequest, parentId: string | null | undefined, userId: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  if (req.peerReviewer) requireReviewModel(req.peerReviewer.model, app.config.review.excludedModels);
  const ids = [...new Set(req.repos)];
  const scoped = await workItem(app, req.itemId, ids);
  const home = await homeSpace(app, req.space, scoped.itemId, ids);
  await codeRepos(app, home, ids);
  const branches = Object.fromEntries(ids.map((id) => [id, { branch: req.branches?.[id] ?? req.branch, ...(req.base ? { base: req.base } : {}) }]));
  const r = await createCodeRound(app, {
    kind: "code",
    spaceId: home,
    title: truncate(req.title?.trim() || `评审分支 ${req.branch}`, 80),
    input: {
      task: req.task?.trim() || `评审分支 ${req.branch} 相对基线的全部改动。`,
      reviewExecution: req.reviewExecution,
      reviewExecutions: req.reviewExecutions && Object.keys(req.reviewExecutions).length ? req.reviewExecutions : undefined,
      repos: ids,
      branches,
      fetch: req.fetch !== false,
      reviewChecks: req.reviewChecks,
      readSpaces: req.readSpaces?.length ? [...new Set(req.readSpaces)] : undefined,
      ...scoped,
      peerReviewer: req.peerReviewer,
      designId: req.designId,
      ...(req.tour ? { tour: req.tour } : {}),
      rereviewOf: req.rereviewOf,
      rereviewNote: req.rereviewNote,
      rereviewInputs: req.rereviewInputs,
      previousTips: req.previousTips,
      ...(req.othersWork !== undefined ? { othersWork: req.othersWork } : {}),
    } satisfies CodeInput,
    parentId: parentId ?? undefined,
    userId,
  });
  if (scoped.itemId) await linkRunToItem(app, r, scoped.itemId, userId);
  return r;
}
