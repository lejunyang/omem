// The extension points of a delegated coding run (src/loops/coding/code.ts, code-branch.ts, review.ts):
// where a module holds a coding turn to its own limits, adds a fact review checks can be chosen by, or
// keeps a leased workspace from being taken back.
import type { App } from "../../core/app.ts";
import type { Capability } from "../../kernel/identity/capabilities.ts";
import type { WorktreeRef } from "./branch/worktree-index.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import type { PreCheck } from "./checks/pre-check.ts";
import { extensions, type ExtensionPoints } from "../../kernel/modules/extension-points.ts";

export type CodeDesignSummary = {
  id: string; origin: "own" | "external" | "derived";
  status: "drafting" | "review" | "approved" | "assessed" | "recorded"; revision: number;
  counts: { decisions: number; questions: number; concerns: Record<"problem" | "risk" | "improve" | "question", number> };
};
export type CodeDesign = { id: string; text(): string | Promise<string> };

const withoutDesigns: ExtensionPoints["codeDesigns"] = {
  designStage: async () => ({ wait: false }),
  goesBy: () => null,
  designCoderText: () => "",
  ensureDerived: () => ({ origin: "derived" }),
  designDigest: () => "",
  designReviewText: () => "",
  splitText: () => null,
  detail: () => null,
};

/** One provider; absent providers leave coding on the path without a design. */
export function codeDesigns() {
  const handlers = extensions("codeDesigns");
  if (handlers.length > 1) throw new Error("codeDesigns 重复登记：只能有一个方案处理者");
  return handlers[0] ?? withoutDesigns;
}

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** No provider: skip the stage/text/digest, show null detail, split requirements and describe changes. */
    codeDesigns: {
      designStage(app: App, input: { run: Run; task: string; spaces: string[]; cwd: string; signal: AbortSignal; event(type: string, data: unknown): void; pre: PreCheck | null }): Promise<{ wait: boolean }>;
      goesBy(app: App, rootId: string): CodeDesign | null | Promise<CodeDesign | null>;
      designCoderText(app: App, design: CodeDesign): string | Promise<string>;
      ensureDerived(app: App, root: Run): { origin: "own" | "external" | "derived" } | Promise<{ origin: "own" | "external" | "derived" }>;
      designDigest(app: App, rootId: string): string | Promise<string>;
      designReviewText(app: App, rootId: string): string | Promise<string>;
      splitText(app: App, rootId: string): string | null | Promise<string | null>;
      detail(app: App, rootId: string): CodeDesignSummary | null | Promise<CodeDesignSummary | null>;
    };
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
    reviewFacts: { key: string; label: string; help: string; compute(app: App, spaces: string[]): boolean | Promise<boolean> };
    /** Whether a module still uses the workspace leased to this run (a prototype being looked at): then it is not taken back. */
    workspaceHolders: (app: App, runId: string) => boolean | Promise<boolean>;
  }
}
