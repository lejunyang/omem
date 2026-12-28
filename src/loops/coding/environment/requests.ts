import type { App } from "../../../core/app.ts";
import { withinTx } from "../../../core/db.ts";
import { HttpError, now } from "../../../core/util.ts";
import { addRunEvent, getRun, runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { jobTree, projectAt, savedPlan } from "./discovery.ts";
import { EnvironmentBlocked, type EnvironmentIssue } from "./issues.ts";
import { specOf, lockId, needSchema, programs, sdkNames, supplementTools, type Need } from "./recipe.ts";

type Requested = { space: string; tool: Need | "dependencies"; project: string; at: string; ready?: string };
const requests = (run: Run) => (run.output.installRequests ?? []) as Requested[];
const key = (r: Requested["tool"]) => r === "dependencies" ? r : lockId(r);

/** A coder may describe a missing prerequisite, not perform a host installation or choose an account. */
export async function requestInstall(ctx: ToolContext, input: Pick<Requested, "space" | "tool">) {
  const { app, userId, runId, spaces } = ctx;
  if (!runId || ctx.role !== "coder" || ctx.peer || ctx.shadow || ctx.view || (spaces && !spaces.includes(input.space)))
    throw new HttpError(403, "仅允许本轮编码 Agent 给交办内的仓库申请工具。");
  const job = await getRun(app, runId);
  if (job.kind !== "code" || job.status !== "running" || await runUser(app, runId) !== userId || job.input.branches || job.input.peerCoder)
    throw new HttpError(403, "只允许当前正在执行的编码交办申请安装。");
  const { tree } = await jobTree(app, job, input.space, userId);
  const project = await projectAt(app, tree);
  const tool = input.tool === "dependencies" ? input.tool : needSchema.parse(input.tool);
  if (tool === "dependencies" && project.configured === "none") throw new HttpError(409, "仓库设置已明确禁用依赖准备。");
  const planned = tool === "dependencies" ? [] : (await savedPlan(app, job, input.space, project))?.tools ?? project.tools;
  return withinTx(app.db, async () => {
    const current = await getRun(app, runId), list = requests(current);
    if (current.status !== "running") throw new HttpError(409, "这轮已结束。");
    const same = list.find(r => r.space === input.space && r.project === project.key && key(r.tool) === key(tool));
    if (same?.ready) throw new HttpError(409, "这项已处理过，仍不可用时请核对版本和命令输出，不重复申请。");
    if (same) return "已收到同一申请，请结束这次回答。";
    if (tool !== "dependencies") supplementTools(planned, [...requestedTools(current, input.space, project.key).tools, tool]);
    if (list.length >= 12) throw new HttpError(409, "本轮申请的工具太多，请核对项目的准备命令。");
    const item = { space: input.space, tool, project: project.key, at: now() };
    await setRunOutput(app, runId, { installRequests: [...list, item] });
    await audit(app, userId, "code.install.report", runId, item);
    await addRunEvent(app, runId, "status", { phase: "environment", text: `编码中申请为 ${item.space} 准备 ${tool === "dependencies" ? "项目依赖" : specOf(tool)}。` });
    return "已记下。现在结束这次回答，不改修改项状态。宿主会核对来源、处理审批并接回这一轮。";
  });
}

/** A strong signal in a real setup/check result goes through the same typed request as a coder's report. */
export async function missingSdk(app: App, job: Run, space: string, issue: EnvironmentIssue) {
  if (!issue.tool || (issue.reason !== "sdk" && issue.reason !== "program")) return false;
  const name = sdkNames.find(n => n === issue.tool || programs[n] === issue.tool);
  if (!name) return false;
  const tool = needSchema.safeParse({ kind: "sdk", name, ...(issue.version && { version: issue.version }) });
  if (!tool.success) return false;
  const person = await runUser(app, job.id);
  const { tree, code } = await jobTree(app, job, space, person);
  const project = await projectAt(app, tree);
  const list = requests(await getRun(app, job.id));
  if (list.length >= 12 || list.some(r => r.space === space && r.project === project.key && r.tool !== "dependencies" && r.tool.name === name)) return false;
  const existing = (code.output.environments as { space: string; tools?: { need: Need }[] }[] | undefined)?.find(s => s.space === space);
  if (existing?.tools?.some(entry => entry.need.name === name)) return false;
  const item = { space, tool: tool.data, project: project.key, at: now() };
  await setRunOutput(app, job.id, { installRequests: [...list, item] });
  await audit(app, "host", "code.install.report", job.id, item);
  return true;
}

export async function interruptForRequests(app: App, job: string) {
  const item = requests(await getRun(app, job)).find(r => !r.ready);
  if (item) throw new EnvironmentBlocked(item.space, "coding", { reason: "install", automatic: true,
    message: "编码时需要补工具，保留工作区，重新核对环境。" });
}

export function requestedTools(job: Run, space: string, project: string) {
  const entries = requests(job).filter(r => r.space === space && r.project === project);
  return { repair: entries.some(r => !r.ready && r.tool === "dependencies"),
    tools: entries.flatMap(r => r.tool === "dependencies" ? [] : [needSchema.parse(r.tool)]) };
}

export async function markReady(app: App, job: Run, space: string, project: string) {
  if (!requests(job).some(r => !r.ready && r.space === space)) return;
  const current = await getRun(app, job.id);
  const items = requests(current).map(r => r.ready || r.space !== space ? r : { ...r, ready: r.project === project ? now() : "expired" });
  await setRunOutput(app, job.id, { installRequests: items });
}
