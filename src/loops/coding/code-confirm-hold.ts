import { moduleEnabled } from "../../kernel/modules/switch.ts";
import type { App } from "../../core/app.ts";
import { all, one, dbAfter } from "../../core/db.ts";
import { heldAsks, releaseAsk } from "../../kernel/asks/asks.ts";
import { codeAssistantFor } from "./tasks/code-chain.ts";
import { workRuns } from "./review/review-fix.ts";
import { getRun, type Run } from "../../kernel/agent/run/runs.ts";

/**
 * A finished delegation's confirm card (“交办完成”, code-loop.ts) is held back for a moment when
 * someone is about to settle the work without the owner:
 *
 * - `assistant`: the conversation's assistant started the work and takes a turn when it ends. The
 *   owner often told it the whole errand beforehand (“同步到主干，没问题就推”), so it pushes or
 *   starts the next round itself a minute later — and the card, sent at once, was withdrawn again.
 * - `ci`: a fix of the CI that is set to go out again by itself (code-ci.ts afterWorkCompleted).
 *
 * The card goes out as soon as nobody is acting on the work any more and it still waits (the owner
 * then has something to decide), and after HOLD_MS whatever happens. Meanwhile the web shows it.
 */
export const HOLD_MS = 10 * 60_000;

export type HoldReason = "assistant" | "ci";

/** Why the confirm card of this work should wait, or null: it goes out now. */
export async function confirmHold(app: App, rootId: string, run: Run, ci: boolean): Promise<HoldReason | null> {
  if (ci) return "ci";
  return await codeAssistantFor(app, await getRun(app, run.id)) ? "assistant" : null;
}

/** Whether the assistant of the card's conversation is still at this work: a turn of it going or waiting, or a wake-up about the work about to fire. */
async function assistantActing(app: App, ask: { runId: string | null; conversationId: string | null; createdAt: string }): Promise<boolean> {
  if (!ask.runId || !ask.conversationId) return false;
  const round = await one<{ status: string }>(app.db, "select status from runs where id = ?", ask.runId);
  // The round is still ending: the assistant's turn comes after it.
  if (!round || ["queued", "running"].includes(round.status)) return true;
  if (await one(app.db, "select 1 from runs where kind = 'ask' and status in ('queued', 'running') and (lane = ? or json_extract(input, '$.conversationId') = ?) limit 1", ask.conversationId, ask.conversationId)) return true;
  const rounds = new Set(await workRuns(app, ask.runId));
  const until = new Date(Date.parse(ask.createdAt) + HOLD_MS).toISOString();
  return (await all<{ status: string; on: string | null; not_before: string | null }>(app.db,
    `select status, json_extract(input, '$.onRunEnd.runId') "on", not_before from runs where kind = 'wake' and status in ('queued', 'running')
       and json_extract(input, '$.supervisorTimer') is null and json_extract(input, '$.target.conversationId') = ?`, ask.conversationId))
    .some((w) => w.status === "running" || (w.on ? rounds.has(w.on) : !w.not_before || w.not_before <= until));
}

const timers = new WeakMap<App, Set<string>>();

/** Send the held confirm cards nobody is settling any more (called when a run ends, at startup, and when the hold runs out). */
export async function releaseHeldConfirms(app: App): Promise<number> {
  if (!moduleEnabled("coding")) return 0;
  let shown = 0;
  for (const ask of await heldAsks(app)) {
    if (ask.handler !== "review-done") continue;
    const left = Date.parse(ask.createdAt) + HOLD_MS - Date.now();
    // The CI's own push ends the hold itself (code-loop.ts completed); here only its time limit.
    const waiting = left > 0 && (ask.held === "ci" || await assistantActing(app, ask));
    if (!waiting) {
      if (await releaseAsk(app, ask.id)) shown++;
      continue;
    }
    // Nothing may end in time to look again: look when the hold runs out.
    const pending = timers.get(app) ?? new Set<string>();
    timers.set(app, pending);
    if (pending.has(ask.id)) continue;
    pending.add(ask.id);
    setTimeout(() => {
      pending.delete(ask.id);
      void dbAfter(() => releaseHeldConfirms(app)).catch((e) => console.warn(`[omem] 确认卡没能发出：${(e as Error).message}`));
    }, left + 1000).unref();
  }
  return shown;
}
