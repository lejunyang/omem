import type { App } from "../../../core/app.ts";
import { getSpace } from "../../../core/spaces.ts";
import type { RunContext, Run } from "../../../kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { setupCommandFor, setupDone, setupKey, workDirOf } from "../branch/workspaces.ts";
import { prepareTree } from "../run/checks.ts";
import type { EnvironmentWait } from "./issues.ts";
import { EnvironmentBlocked, environmentIssue, type EnvironmentPhase } from "./issues.ts";

export type Preparation = {
  app: App; run: Run; worktrees: WorktreeRef[]; event(type: string, data: unknown): void;
  signal: AbortSignal; force?: boolean; phase?: EnvironmentPhase;
};

export async function prepareRepositories(ctx: Preparation) {
  const { app, run, signal, worktrees, event } = ctx;
  for (const tree of worktrees) {
    const dir = workDirOf(tree);
    const command = setupCommandFor(await getSpace(app, tree.space), dir);
    if (!command) continue;
    const key = setupKey(dir, command, ctx.force);
    if (!key) continue;
    const name = worktrees.length > 1 ? `（${tree.space}）` : "";
    event("status", { text: `准备依赖${name}：${command}` });
    const result = await prepareTree(app, run, tree, command, signal);
    signal.throwIfAborted();
    if (result.code !== 0) {
      event("status", { text: `准备命令失败${name}，退出码 ${result.code}：\n${result.output.slice(-1500)}` });
      throw new EnvironmentBlocked(tree.space, ctx.phase ?? "prepare", environmentIssue(result.output, result.code) ??
        { reason: "setup", message: result.code === -1 ? "准备命令没能启动或超时，请核对是否没进沙箱。" : "仓库准备命令失败，请先处理依赖或准备命令。" });
    }
    if (key) setupDone(dir, key);
    event("status", { text: `依赖已准备${name}，用时 ${Math.round(result.ms / 1000)} 秒` });
  }
}

/** A waiting stage already has a checkpoint. Do not run the coder or settle its tasks again. */
export async function resumeChecks(ctx: RunContext, rootRunId: string, wait: EnvironmentWait) {
  const { app, run } = ctx;
  const { worktreesOf } = await import("../run/worktrees.ts");
  const loop = await import("../code-loop.ts");
  const rc = { runId: run.id, signal: ctx.signal, event: ctx.event };
  if (wait.repair) await prepareRepositories({ ...ctx, worktrees: await worktreesOf(app, rootRunId), force: true, phase: wait.phase });
  if (wait.phase === "check") return loop.taskReview(app, run.id, rc);
  const result = await loop.confirmAfterSync(app, run.id, 0, rc);
  return { verdict: result?.verdict ?? "synced" };
}
