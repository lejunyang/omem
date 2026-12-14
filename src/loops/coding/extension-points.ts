// The extension points of a delegated coding run (src/loops/coding/code.ts, code-branch.ts, review.ts):
// where a module holds a coding turn to its own limits, adds a fact review checks can be chosen by, or
// keeps a leased workspace from being taken back.
import type { App } from "../../core/app.ts";
import type { Capability } from "../../kernel/identity/capabilities.ts";
import type { WorktreeRef } from "./branch/worktree-index.ts";

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /**
     * A coding turn of a delegation whose root run's input has `inputKey`: `start` before each turn
     * notes what `after` compares with once the turn is over. `after` returns null when the turn may
     * stand; otherwise it has undone the turn, `status` is the line shown, and either `retry` goes back
     * to the coding Agent in the same session or `stop` ends the round with that error.
     * `memberSandbox`: a member's turns edit files only inside a sandbox. `reviewOnce`: only the
     * functional check (and the checks the owner named) reviews, without review-lead choosing, once for
     * the whole batch; the text is the reason the plan shows.
     */
    codeTurnGuards: {
      inputKey: string;
      /** A constrained delegation may have its own permission on one specific repository.
       * The module must recognize the original host marker and its owner. A mismatch stops the run. */
      decisionScope?(mark: unknown, ownerId: string): { capability: Capability; repo: string } | null;
      memberSandbox?: boolean;
      reviewOnce?: string;
      start(worktrees: WorktreeRef[]): Promise<unknown>;
      after(app: App, rootRunId: string, start: unknown): Promise<{ status: string; retry: string } | { status: string; stop: string } | null>;
    };
    /**
     * A fact a check's `when` condition may name (a hint review-lead gets when it picks the checks): `key` is the condition's
     * field, `label` and `help` what the review settings show, `compute` its value for the spaces of the
     * repositories this change touched.
     */
    reviewFacts: { key: string; label: string; help: string; compute(app: App, spaces: string[]): boolean };
    /** Whether a module still uses the workspace leased to this run (a prototype being looked at): then it is not taken back. */
    workspaceHolders: (app: App, runId: string) => boolean;
  }
}
