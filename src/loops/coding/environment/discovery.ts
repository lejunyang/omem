import type { App } from "../../../core/app.ts";
import { one, setKv } from "../../../core/db.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError, json, sha256 } from "../../../core/util.ts";
import { getRun, ResumeRunAt, runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { setupCommandFor, workDirOf } from "../branch/workspaces.ts";
import { requireCodeUser } from "../review-decisions.ts";
import { worktreesOf } from "../run/worktrees.ts";
import { EnvironmentBlocked, type EnvironmentPhase } from "./issues.ts";
import { providers } from "./providers.ts";
import { installer, planFor, readProject, type Project } from "./project.ts";
import { reportSchema, type Report } from "./recipe.ts";

export type Work = {
  app: App; run: Run; job: Run; tree: WorktreeRef; signal: AbortSignal; event(type: string, data: unknown): void;
  phase: EnvironmentPhase;
};

export async function projectAt(app: App, tree: WorktreeRef) {
  const repo = await getSpace(app, tree.space), dir = workDirOf(tree);
  return readProject(dir, String(repo.settings.setupCommand ?? ""), setupCommandFor(repo, dir));
}

export async function codeForJob(app: App, job: Run) {
  if (job.kind === "code") return job;
  if (!["review", "coding-check"].includes(job.kind) || typeof job.input.codeRunId !== "string") throw new HttpError(403, "请选择原交办。");
  const code = await getRun(app, job.input.codeRunId);
  if (await runUser(app, job.id) !== await runUser(app, code.id) ||
      (job.kind === "review" ? code.id : code.input.continueFrom ?? code.id) !== job.parentId) throw new HttpError(403, "交办与检查不匹配。");
  return code;
}

export async function jobTree(app: App, job: Run, space: string, person: string) {
  const code = await codeForJob(app, job);
  await requireCodeUser(app, code, person);
  const root = String(code.input.continueFrom ?? code.id);
  if (root !== code.id) await requireCodeUser(app, await getRun(app, root), person);
  const tree = (await worktreesOf(app, root)).find(t => t.space === space);
  if (!tree) throw new HttpError(403, "仓库不在这次交办中。");
  return { code, tree, root };
}

export async function submitEnvironment(ctx: ToolContext, report: Report) {
  const { app } = ctx;
  if (!ctx.runId || ctx.peer || ctx.shadow || ctx.view || ctx.role !== "coding-environment") throw new HttpError(403, "只允许本次环境检查交结果。");
  const job = await getRun(app, ctx.runId);
  const inspecting = job.output.environmentInspection as { space: string; key: string } | undefined;
  if (job.status !== "running" || !inspecting || report.space !== inspecting.space || (ctx.spaces && !ctx.spaces.includes(report.space)))
    throw new HttpError(409, "当前没有这个仓库的环境检查。");
  const { tree } = await jobTree(app, job, report.space, ctx.userId);
  const project = await projectAt(app, tree);
  if (inspecting.key !== project.key) throw new HttpError(409, "项目说明或依赖已变化，请重新核对。");
  if (report.setup !== "uncertain") planFor(project, report);
  await setRunOutput(app, job.id, { environmentReport: report });
  return "工具和安装方式已交给宿主核对。";
}

async function inspect(work: Work, project: Project) {
  const { app, job, tree, phase, event, signal } = work;
  const { runRole } = await import("../../../kernel/agent/run/runner.ts");
  const space = tree.space;
  event("status", { phase: "environment", text: `查 ${space} 的项目说明、安装入口和工具版本` });
  const configured = installer(project.configured);
  await setRunOutput(app, job.id, { environmentInspection: { space, key: project.key }, environmentReport: null });
  try {
    await runRole(app, {
      role: "coding-environment", preCheck: true, runId: job.id, spaceId: space, spaces: [space],
      hostSlot: `environment-${space}`, cwd: workDirOf(tree), worktrees: [tree], worktreeAccess: "read",
      task: `核对仓库 ${space} 的编码环境，调用 submit_environment。${configured ? `仓库空间已指定用 ${configured.name}，请确认它对应的工具包和版本。` : ""}\n可用的私有工具来源（命令与 source）\n${providers().join("\n") || "无"}\n项目文件\n${project.names.slice(0, 100).join("\n")}`,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]),
      onEvent: e => event(e.type, { ...e, phase: "environment" }),
    });
    const report = reportSchema.safeParse((await getRun(app, job.id)).output.environmentReport);
    if (!report.success || report.data.space !== space || report.data.setup === "uncertain")
      throw new EnvironmentBlocked(space, phase, { reason: "setup", message: "未能确认项目规定的安装入口，请在仓库空间指定准备命令或重新识别。" });
    return report.data;
  } catch (error) {
    if (signal.aborted || error instanceof ResumeRunAt || error instanceof EnvironmentBlocked) throw error;
    throw new EnvironmentBlocked(space, phase, { reason: "model", message: "识别项目环境的 Agent 未能完成，请核对模型或指定仓库的准备命令。" });
  } finally { await setRunOutput(app, job.id, { environmentInspection: null, environmentReport: null }); }
}

/** Cache only a validated report, never PATH, script text or permission. Revalidate the same inputs before each use. */
const cacheKey = async (app: App, job: Run, space: string) =>
  "coding.report." + sha256(JSON.stringify([await runUser(app, job.id), space]));
export async function savedPlan(app: App, job: Run, space: string, project: Project) {
  if (!project.inspect) return planFor(project);
  const previous = await one<{ value: string }>(app.db, "select value from kv where key=?", await cacheKey(app, job, space));
  const cached = previous && json<{ key: string; report: Report } | null>(previous.value, null);
  if (cached && cached.key === project.key && cached.report.space === space) {
    try { return planFor(project, cached.report); } catch { /* Verify again after policy changes. */ }
  }
}
export async function discover(work: Work, force = false) {
  const { app, job, tree, phase } = work;
  const project = await projectAt(app, tree);
  if (!project.inspect) return planFor(project);
  const existing = !force && await savedPlan(app, job, tree.space, project);
  if (existing) return existing;
  const cache = await cacheKey(app, job, tree.space);
  const report = await inspect(work, project);
  if ((await projectAt(app, tree)).key !== project.key)
    throw new EnvironmentBlocked(tree.space, phase, { reason: "repository", message: "识别期间项目文件有变化，请重新核对。" });
  const plan = planFor(project, report);
  await setKv(app.db, cache, JSON.stringify({ key: plan.key, report }));
  return plan;
}
