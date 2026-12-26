import type { App } from "../../../core/app.ts";
import { digest } from "../commands/operation-policy.ts";
import { getRun } from "../run/runs.ts";
import type { Entry, Execution } from "./process.ts";

// The owner-login retries of unrecognized member command failures, kept per run (credential-execution.ts).
/** Bad arguments in a loop must not flood the owner's login with retries. */
export const UNKNOWN_FALLBACK_LIMIT = 5;
export type UnknownFailure = { execution: Execution; output: string; unrecognized?: boolean };
type UnknownRetries = { tried: Set<string>; pending: Map<string, UnknownFailure> };
const unknownRetries = new WeakMap<App, Map<string, UnknownRetries>>();
export const retryKey = (entry: Entry, args: string[]) => `${entry.method.kind}\n${entry.command.name}\n${digest(args)}`;
// Executor notices describe the environment, not the command's failure.
export const withoutNotices = (text: string) => text.replace(/\[omem\][^\n]*/g, "");
export async function retries(app: App, runId: string) {
  let runs = unknownRetries.get(app);
  if (!runs) unknownRetries.set(app, runs = new Map());
  for (const id of runs.keys()) if (id !== runId) {
    try { if (["done", "failed", "cancelled"].includes((await getRun(app, id)).status)) runs.delete(id); }
    catch { runs.delete(id); } // Run history may have been deleted since the last retry.
  }
  let state = runs.get(runId);
  if (!state) runs.set(runId, state = { tried: new Set(), pending: new Map() });
  return state;
}
