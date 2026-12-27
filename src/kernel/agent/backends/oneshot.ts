import { dbLater } from "../../../core/db.ts";
import { seqFilter, seqFlatMap } from "../../../core/seq.ts";
import { backendAvailable } from "./availability.ts";
import { runAccess } from "../sandbox/own-sandbox.ts";
import { ownRun } from "../run/own-run.ts";
import type { App } from "../../../core/app.ts";
import { modelTask } from "../../modules/model-tasks.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { accountBlocked, accountFor, memberAccountPlan } from "../accounts/accounts.ts";
import { excluded } from "./capacity.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { runBackend } from "../run/dispatch.ts";
import { agentSend } from "../run/agent-send.ts";
import { ResumeAfterSendBudget } from "../run/runs.ts";
import { profileFor, recordIsolation } from "../run/runner.ts";
import { replyOf } from "../types.ts";

/**
 * One model call with no omem tools, for small judgements and rewrites the host needs (is this
 * notification muted, merge two versions of a role). The assistant's backend first, one other
 * as fallback; null when none answers, and callers fall back to doing nothing.
 */
export async function askModel(app: App, prompt: string, opts: { task: string; timeoutMs?: number; signal?: AbortSignal; userId: string; memberRouting?: boolean }): Promise<string | null> {
  if (opts.signal?.aborted) return null;
  const profiles = allProfiles(app.config);
  let base: AgentProfile | undefined;
  try {
    base = await profileFor(app, "assistant", opts.userId);
  } catch {
    base = profiles[0];
  }
  const chain = base ? [base, ...profiles.filter((p) => p.id !== base!.id)] : profiles;
  const ctrl = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal;
  if (signal.aborted) return null;
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 45_000);
  timer.unref();
  try {
    const available = await seqFilter(chain, p => backendAvailable(p, app.home, app, opts.userId));
    const eligible = opts.memberRouting ? await seqFlatMap(available, async p => {
      const plan = await memberAccountPlan(app, opts.userId, p);
      return plan.kind === "ready" && !await excluded(app, plan.profile) ? [plan.profile] : [];
    }) : await seqFilter(available, async p => !await accountBlocked(app, opts.userId, p));
    for (const candidate of eligible.slice(0, 2)) {
      if (signal.aborted) break;
      const send = agentSend(app, "oneoff", opts.task);
      try {
        const profile = opts.memberRouting ? candidate : await accountFor(app, opts.userId, candidate);
        const cwd = accountOf(profile)?.home ?? app.home;
        const isolation = await ownRun(app, profile, cwd, true, undefined, { userId: opts.userId, kind: opts.userId !== "owner" ? null : undefined });
        const access = runAccess(app.config.agents.fullAccess, { owner: opts.userId === "owner", box: isolation.box, allowWrites: false });
        await recordIsolation(app, null, opts.userId, profile);
        if (signal.aborted) break;
        const r = await send.run(profile, () => runBackend(app, profile, { cwd, userId: opts.userId, ownSandbox: isolation.box, ...access, prompt,
          ...(modelTask(opts.task)?.replayOf && { relay: { replay: true } }), allowWrites: false, modes: ["read-only"], signal }, (a) => dbLater(() => send.event(a))));
        const text = replyOf(r).trim();
        if (text) return text;
      } catch (e) {
        if (e instanceof ResumeAfterSendBudget) return null;
        // next backend
      } finally {
        await send.record();
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The first JSON object in a model's answer. */
export function jsonIn<T>(text: string | null): T | null {
  const m = /\{[\s\S]*\}/.exec(text ?? "");
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as T;
  } catch {
    return null;
  }
}
