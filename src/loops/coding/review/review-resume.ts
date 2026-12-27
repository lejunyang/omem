import { git } from "../../../core/git.ts";
import { sha256 } from "../../../core/util.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";
import { tipOf } from "../branch/worktrees.ts";
import { workDirOf } from "../branch/workspaces.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";

/** Untracked reviewer scratch files do not change the committed review input. */
export function reviewHeadsOf(worktrees: WorktreeRef[]) {
  return Object.fromEntries(worktrees.map(w => {
    if (w.tip) return [w.space, w.tip];
    const dir = workDirOf(w);
    const status = git(dir, ["status", "--porcelain", "--untracked-files=no"]);
    return [w.space, status.ok && !status.stdout.trim() ? git(dir, ["rev-parse", "HEAD"]).stdout.trim() : null];
  }));
}

export function sameReviewHeads(saved: unknown, heads: Record<string, string | null>): boolean {
  if (!saved || typeof saved !== "object") return false;
  const old = saved as Record<string, unknown>;
  return Object.keys(old).length === Object.keys(heads).length && Object.entries(heads).every(([space, head]) => !!head && old[space] === head);
}

/** Old patch-based delegations have tracked changes but no work-branch commit. Compare their actual
 * diff on retry, keeping the content hash out of the commit column used by inline comments. */
export function reviewInput(run: Run, worktrees: WorktreeRef[]) {
  const heads = reviewHeadsOf(worktrees);
  const versions = { ...heads };
  for (const wt of worktrees) {
    // A detached workspace may still show the reviewed commit after the delivery branch moved.
    if (wt.commits) {
      if (heads[wt.space] && tipOf(workDirOf(wt), wt.branch) !== heads[wt.space]) versions[wt.space] = null;
      continue;
    }
    if (heads[wt.space]) continue;
    const dir = workDirOf(wt);
    const head = git(dir, ["rev-parse", "HEAD"]);
    const patch = git(dir, ["diff", "--binary", "--no-ext-diff", "HEAD"]);
    if (head.ok && patch.ok) versions[wt.space] = sha256(head.stdout + patch.stdout);
  }
  const saved = run.output.reviewVersions ?? run.output.reviewHeads;
  const moved = worktrees.some(w => w.commits && heads[w.space] && !versions[w.space]);
  return { heads, versions, moved, same: sameReviewHeads(saved, versions) };
}
