/**
 * A member's style-only delegation (loops/uidesign/fix.ts) runs as that member, who may hold `uidesign.fix`
 * on the repository and nothing of coding (`code.delegate`). Its coding and review runs still need the
 * tools those roles hand in with: these few are theirs inside that delegation only — the runs of a
 * delegation whose first run is marked `uidesignFix`, while the member still has `uidesign.fix` on its
 * repository. Kept apart from fix.ts so the runner and the tool gate read it without loading the rest.
 */
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { OWNER } from "../../core/users.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import type {} from "../../kernel/tools/module-hooks.ts";

/** What a coding round and its review checks hand in with (agents/code.ts, review-chain.ts). */
export const FIX_RUN_TOOLS = ["sync_branch", "attach_artifact", "report_tests", "submit_design", "submit_review", "submit_change_points", "rule_review", "plan_review"];

type RunRow = { kind: string; input: string };

/** The repository of the style-only delegation a run belongs to (a coding round, or a review of one); null for any other run. */
export async function fixRepoOfRun(app: App, runId: string | null | undefined): Promise<string | null> {
  let id = runId ?? null;
  for (let i = 0; id && i < 4; i++) {
    const r = await one<RunRow>(app.db, "select kind, input from runs where id = ?", id);
    if (!r) return null;
    let input: { continueFrom?: string; codeRunId?: string; uidesignFix?: { repo?: string } };
    try {
      input = JSON.parse(r.input || "{}");
    } catch {
      return null;
    }
    if (input.uidesignFix?.repo) return input.uidesignFix.repo;
    id = r.kind === "review" ? input.codeRunId ?? null : r.kind === "code" ? input.continueFrom ?? null : null;
  }
  return null;
}

/** Whether a member's run may use one of FIX_RUN_TOOLS: it is part of a style-only delegation in a repository where they have `uidesign.fix`. */
export async function fixRunTool(app: App, userId: string, runId: string | null | undefined, name: string): Promise<boolean> {
  if (userId === OWNER || !FIX_RUN_TOOLS.includes(name)) return false;
  const repo = await fixRepoOfRun(app, runId);
  return !!repo && await can(app, userId, "uidesign.fix", repo);
}

// A member's style-only delegation keeps the hand-in tools of coding and review: asked synchronously wherever a run's tools are worked out.
extend("uidesign", "runToolGrants", fixRunTool);
