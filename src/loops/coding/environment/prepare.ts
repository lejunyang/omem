import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { HttpError, now, sha256 } from "../../../core/util.ts";
import { getRun, runUser, setRunOutput, type RunContext, type Run } from "../../../kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { repositorySandbox, setupDone, setupKey, workDirOf } from "../branch/workspaces.ts";
import { prepareTree } from "../run/checks.ts";
import { discover, projectAt, savedPlan, type Work } from "./discovery.ts";
import { EnvironmentBlocked, environmentIssue, type EnvironmentPhase, type EnvironmentWait } from "./issues.ts";
import { pathFor, rememberTools, selectedTools } from "./bindings.ts";
import { selectTools, verifyWorkspace, type ActiveTool } from "./preflight.ts";
import { markReady, requestedTools } from "./requests.ts";
import { supplementTools } from "./recipe.ts";
import { installer, type Plan } from "./project.ts";

export type Preparation = {
  app: App; run: Run; job?: Run; worktrees: WorktreeRef[]; event(type: string, data: unknown): void;
  signal: AbortSignal; force?: boolean; phase?: EnvironmentPhase; checkOnly?: boolean;
};
export type EnvironmentState = {
  space: string; at: string; status: "inspecting" | "checking" | "preparing" | "ready" | "waiting";
  key?: string; command?: string; origin?: Plan["origin"]; evidence?: string[]; tools?: ActiveTool[];
};

async function state(work: Work, patch: Partial<EnvironmentState>) {
  const { app, run, tree } = work;
  const previous = ((await getRun(app, run.id)).output.environments ?? []) as EnvironmentState[];
  const keep = patch.status === "inspecting" ? {} : previous.find(e => e.space === tree.space);
  const current = { ...keep, space: tree.space, at: now(), ...patch };
  await setRunOutput(app, run.id, { environments: [...previous.filter(e => e.space !== tree.space), current] });
}

function setupIdentity(plan: Plan, tools: ActiveTool[]) {
  return sha256(JSON.stringify([plan.key, plan.command, tools]));
}

async function prepareOne(work: Work, ctx: Preparation) {
  const { app, run, job, tree, event, phase } = work;
  const dir = workDirOf(tree);
  await state(work, { status: "inspecting" });
  await rememberTools(app, run, tree, []);
  await verifyWorkspace(work);
  const plan = await discover(work, !!ctx.force);
  const extra = requestedTools(job, tree.space, plan.key);
  try { plan.tools = supplementTools(plan.tools, extra.tools); }
  catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw new EnvironmentBlocked(tree.space, phase, { reason: "setup", message: error.message });
  }
  if (extra.repair && !plan.command) throw new EnvironmentBlocked(tree.space, phase,
    { reason: "setup", message: "未找到可重装依赖的入口，请在仓库空间指定准备命令。" });
  const { key, origin, evidence, command } = plan;
  const label = origin === "configured" ? installer(command ?? "")?.name ?? "仓库指定的准备命令" : command ?? undefined;
  await state(work, { status: "checking", key, command: label, origin, evidence });
  const tools = await selectTools(work, plan);
  if (command && (!ctx.checkOnly || ctx.force || extra.repair)) {
    const marker = setupKey(dir, setupIdentity(plan, tools), ctx.force || extra.repair);
    if (marker) {
      await state(work, { status: "preparing", tools });
      const name = ctx.worktrees.length > 1 ? `（${tree.space}）` : "";
      event("status", { text: `准备依赖${name}：${label}` });
      if ((await projectAt(app, tree)).key !== key) throw new EnvironmentBlocked(tree.space, phase, { reason: "repository", message: "仓库的安装要求已变化，请重新准备。" });
      const result = await prepareTree(app, run, tree, command, ctx.signal);
      ctx.signal.throwIfAborted();
      if (result.code !== 0) {
        event("status", { text: `准备命令失败${name}，退出码 ${result.code}` });
        throw new EnvironmentBlocked(tree.space, phase, environmentIssue(result.output, result.code) ??
          { reason: "setup", message: result.code === -1 ? "准备命令没能启动或超时，请核对是否没进沙箱。" : "仓库准备命令失败，请先处理依赖或准备命令。" });
      }
      setupDone(dir, marker);
      event("status", { text: `依赖已准备${name}，用时 ${Math.round(result.ms / 1000)} 秒` });
    }
  }
  await markReady(app, job, tree.space, key);
  await state(work, { status: "ready", tools });
}

export async function prepareRepositories(ctx: Preparation) {
  for (const tree of ctx.worktrees) {
    const work: Work = { ...ctx, job: ctx.job ?? ctx.run, tree, phase: ctx.phase ?? "prepare" };
    try { await prepareOne(work, ctx); }
    catch (error) {
      if (error instanceof EnvironmentBlocked) await state(work, { status: "waiting" });
      throw error;
    }
  }
}

/** A helper (`who`), or a trial of the change, gets the lead's verified setup decision, never a different lockfile fallback. */
export async function prepareHelper(app: App, run: Run, tree: WorktreeRef, helperId: string, signal: AbortSignal, who = "编码助手") {
  const project = await projectAt(app, tree);
  const lead = (run.output.environments as EnvironmentState[] | undefined)?.find(entry => entry.space === tree.space);
  // A resumed older round can have no preparation record. With no tools or setup there is nothing to repeat.
  if (!lead && !project.inspect && !project.tools.length && !project.fallback) return;
  if (!lead || lead.key !== project.key || lead.status !== "ready") throw new Error(`${who}的项目依赖与本轮不一致，请先重新准备。`);
  const plan = await savedPlan(app, run, tree.space, project);
  if (!plan) throw new Error("本轮缺少经过核对的安装方式。");
  if (!plan.command) return;
  const dir = workDirOf(tree);
  const marker = setupKey(dir, setupIdentity(plan, lead.tools ?? []));
  if (!marker) return;
  const result = await prepareTree(app, run, tree, plan.command, signal, helperId);
  if (result.code !== 0) throw new Error(`${who}准备依赖失败，退出码 ${result.code}`);
  setupDone(dir, marker);
}

/** A preview can reuse prepared host tools. It must not substitute a lockfile installer or move a member's scripts onto the host. */
export async function previewPreparation(app: App, root: string, space: string, folder: string) {
  const first = await getRun(app, root);
  if (first.kind !== "code" || first.output.appliedAt) return;
  const { lastRound } = await import("../tasks/store.ts");
  const round = await lastRound(app, root);
  const entry = (round.output.environments as EnvironmentState[] | undefined)?.find(s => s.space === space);
  if (!entry && !existsSync(join(folder, ".git"))) return;
  const tree = { space, path: folder, base: "", branch: "" };
  const project = await projectAt(app, tree);
  if (!entry && (!project.inspect || project.configured)) return;
  if (!entry || entry.status !== "ready" || entry.key !== project.key)
    throw new HttpError(409, "预览所需的工具还没准备好，请先在交办中重新准备环境。");
  const plan = await savedPlan(app, round, space, project);
  if (!plan || plan.command && setupKey(folder, setupIdentity(plan, entry.tools ?? [])))
    throw new HttpError(409, "工作区的准备命令或工具要求已变化，请先在交办里重新准备。");
  const env = await repositorySandbox(app, round.id) ? {} : pathFor(await selectedTools(app, round.id, await runUser(app, round.id), [tree]));
  return { prepared: true, env };
}

/** A waiting stage already has a checkpoint. Do not run the coder or settle its tasks again. */
export async function resumeChecks(ctx: RunContext, rootRunId: string, wait: EnvironmentWait) {
  const { app, run } = ctx;
  const { worktreesOf } = await import("../run/worktrees.ts");
  const loop = await import("../code-loop.ts");
  const rc = { runId: run.id, signal: ctx.signal, event: ctx.event };
  await prepareRepositories({ ...ctx, worktrees: await worktreesOf(app, rootRunId), force: wait.repair, phase: wait.phase, checkOnly: true });
  if (wait.phase === "check") return loop.taskReview(app, run.id, rc);
  const result = await loop.confirmAfterSync(app, run.id, 0, rc);
  return { verdict: result?.verdict ?? "synced" };
}
