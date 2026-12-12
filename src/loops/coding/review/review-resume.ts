import { git } from "../../../core/git.ts";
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
