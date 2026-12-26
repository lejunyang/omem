// Module handlers invoked by tool delivery and by the runtime's tool permission gates.
import type { App } from "../../core/app.ts";
import type { WorktreeRef } from "../../loops/coding/branch/worktree-index.ts";

export type FinishCheckResult =
  | { hold: true; text: string }
  | { hold: false; note: string | null; reply: string | null };

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    finishChecks: (app: App, at: { rootId: string; runId: string; seq: number; worktrees: WorktreeRef[]; userId: string }) => Promise<FinishCheckResult>;
    runToolGrants: (app: App, userId: string, runId: string | null | undefined, tool: string) => boolean | Promise<boolean>;
  }
}
