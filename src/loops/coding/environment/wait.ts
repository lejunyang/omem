import type { App } from "../../../core/app.ts";
import { withinTx } from "../../../core/db.ts";
import { HttpError, now, sha256 } from "../../../core/util.ts";
import { addRunEvent, getRun, ResumeRunAt, runUser, setRunOutput, updateQueuedRun, type Run, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { getAsk } from "../../../kernel/asks/asks.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { reviewAddress } from "../review-decisions.ts";
import { EnvironmentBlocked, type EnvironmentWait } from "./issues.ts";

export function waitingForEnvironment(run: Run): EnvironmentWait | undefined {
  return (run.output.environmentWait as EnvironmentWait | undefined) ?? undefined;
}

/** Show actions for a live request only. Keep the saved wait intact for retries and duplicate clicks. */
export async function environmentWaitView(app: App, job: Run) {
  const wait = waitingForEnvironment(job);
  if (!wait || !["queued", "running"].includes(job.status)) return;
  if (wait.requestedAt) return { wait: { ...wait, approval: undefined, message: "已安排原运行继续，正在重新核对环境和执行结果。" } };
  if (!wait.approval) return { wait };
  const ask = await getAsk(app, wait.approval);
  if (ask.status === "pending") return { wait, ask };
  if (ask.status === "cancelled") return { wait: { ...wait, approval: undefined, message: "原安装申请已失效。请从原步骤继续，重新核对安装要求。" } };
}

const manual = Date.UTC(2099, 0, 1);
const retryDelay = [15_000, 60_000];

/** Park the current run. It does not finish, take another coding turn, or settle its tasks. */
export async function withEnvironmentWait<T>(ctx: RunContext, work: () => Promise<T>): Promise<T> {
  const { app, run, signal } = ctx;
  const before = waitingForEnvironment(run);
  try {
    const out = await work();
    if (before) {
      await ctx.output({ environmentWait: null });
      ctx.event("status", { text: "环境已恢复，原运行继续。", phase: "environment" });
    }
    return out;
  } catch (error) {
    if (!(error instanceof EnvironmentBlocked) || signal.aborted) throw error;
    const { phase, issue, space } = error;
    // A restricted task can require a sandbox yet lack general delegation controls. Fail closed as before.
    if (issue.reason === "sandbox" && run.kind === "code" && (await reviewAddress(app, run)).decision.limited)
      throw new HttpError(409, `这次受限交办没进沙箱，已经停止。${issue.message}`);
    if (issue.reason === "sdk" || issue.reason === "program") {
      const { missingSdk } = await import("./requests.ts");
      if (await missingSdk(app, run, space, issue)) issue.automatic = true;
    }
    const key = sha256(JSON.stringify([space, phase, issue.reason, issue.tool, issue.version, issue.approval]));
    const same = before?.key === key;
    const attempts = same ? before.attempts + 1 : 1;
    const delay = issue.automatic && attempts === 1 ? 1000 : issue.reason === "download" ? retryDelay[attempts - 1] : undefined;
    const at = delay ? Date.now() + delay : manual;
    const wait: EnvironmentWait = { ...issue, phase, space, key, since: same ? before.since : now(), attempts,
      ...(before?.repair && { repair: true }), ...(delay && { retryAt: new Date(at).toISOString() }) };
    const text = `${space} 等待环境恢复。${issue.message}` +
      (delay ? ` ${delay / 1000} 秒后重试。` : issue.approval ? " 等待安装决定。" : " 处理好后在原交办继续。");
    await ctx.output({ environmentWait: wait });
    ctx.event("status", { text, phase: "environment", reason: issue.reason });
    if (!same || (!delay && before.retryAt)) {
      await audit(app, "host", "code.environment.wait", run.id, { space, phase, reason: issue.reason });
      if (!delay) {
        const userId = await runUser(app, run.id);
        const approval = issue.approval && await getAsk(app, issue.approval);
        // The recipient already has the actionable question. A different requester still needs the status.
        if (!approval || approval.userId !== userId)
          await notify(app, { userId, title: "交办在等环境恢复", body: text, runId: run.id, link: `#/runs/${run.id}`, tone: "warning" });
      }
    }
    const current = await getRun(app, run.id);
    const pause = new ResumeRunAt(at, { input: current.input, ready: async () => !!waitingForEnvironment(await getRun(app, run.id))?.requestedAt ||
      !!issue.approval && (await getAsk(app, issue.approval)).status === "answered" });
    pause.message = text;
    throw pause;
  }
}

/** Call after revalidating both the actor and this run. A double click cannot start two workers. */
export async function wakeEnvironment(app: App, runId: string, actor: string, opts: { repair?: boolean; key?: string } = {}) {
  return withinTx(app.db, async () => {
    const run = await getRun(app, runId);
    const wait = waitingForEnvironment(run);
    if (!wait || (opts.key && opts.key !== wait.key) || !["queued", "running"].includes(run.status))
      throw new HttpError(409, "这轮已不在等这次环境处理，请刷新。");
    if (wait.requestedAt) return false;
    const requestedAt = now();
    await setRunOutput(app, runId, { environmentWait: { ...wait, requestedAt, repair: !!opts.repair || !!wait.repair } });
    if (run.status === "queued") await updateQueuedRun(app, runId, { notBefore: requestedAt });
    await audit(app, actor, "code.environment.resume", runId, { space: wait.space, phase: wait.phase, repair: !!opts.repair });
    await addRunEvent(app, runId, "status", { phase: "environment", text: opts.repair ? "重新准备环境后继续原运行。" : "重新核对环境，接着原运行。" });
    return true;
  });
}
