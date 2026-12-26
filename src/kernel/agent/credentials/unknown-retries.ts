import type { App } from "../../../core/app.ts";
import { executedCommands } from "../commands/command-record.ts";
import { digest } from "../commands/operation-policy.ts";
import { getRun } from "../run/runs.ts";
import type { Entry, Execution } from "./process.ts";

// The bounded owner-login retries of member command failures, kept per run (credential-execution.ts).
/** Bad arguments in a loop must not flood the owner's login with retries. */
export const UNKNOWN_FALLBACK_LIMIT = 5;
export type UnknownFailure = { execution: Execution; output: string; executionId?: string };
export function currentFailure(runId: string, requester: string, entry: Entry, args: string[], own: UnknownFailure) {
  if (!own.executionId) return;
  const last = executedCommands(runId, entry.command.name, args)[0];
  if (last?.executionId !== own.executionId || last.holder !== requester || last.plugin !== entry.method.kind || last.reported || last.onBehalf) return;
  if (last.reason === "failed" && !last.loginBlocked || last.reason === "denied" && last.sharedReadRetry && last.code !== 0) return last;
}
type BlockedRead = { stoppedAt: number; registration: AbortSignal; resource: string; requester: string; cwd: string };
type UnknownRetries = { tried: Map<string, BlockedRead | null>; pending: Map<string, UnknownFailure> };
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
  if (!state) runs.set(runId, state = { tried: new Map(), pending: new Map() });
  return state;
}

/** A slot stays spent, including while a check or a launch is in flight. Only a refusal whose
 * exact read precheck stopped before launch can be rechecked once, on a later front-desk prompt. */
export async function retrySlot(app: App, runId: string, requester: string, entry: Entry, args: string[], own: UnknownFailure, resource?: string) {
  const state = await retries(app, runId), key = retryKey(entry, args);
  const prior = state.tried.get(key);
  if (prior === null || !prior && state.tried.size >= UNKNOWN_FALLBACK_LIMIT) return;
  const current = () => currentFailure(runId, requester, entry, args, own);
  const failure = current();
  if (!failure) return;
  if (prior) {
    const prompted = Number((await getRun(app, runId)).output.accessRecheckAt);
    if (!failure.sharedReadRetry || prior.registration !== entry.method.signal || !entry.method.precheck ||
        prior.resource !== resource || prior.requester !== requester || prior.cwd !== failure.cwd ||
        !(prior.stoppedAt < prompted && prompted <= failure.at)) return;
  }
  return {
    rechecking: !!prior,
    reserve() {
      if (state.tried.get(key) !== prior || !prior && state.tried.size >= UNKNOWN_FALLBACK_LIMIT || current() !== failure) return false;
      state.tried.set(key, null);
      return true;
    },
    refused() {
      if (!prior && failure.sharedReadRetry && resource && !entry.method.signal.aborted && current() === failure)
        state.tried.set(key, { stoppedAt: Date.now(), registration: entry.method.signal, resource, requester, cwd: failure.cwd });
    },
  };
}
