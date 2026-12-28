import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { addRunEvent, getRun, setRunOutput, type Run, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { SandboxStartError } from "../../../kernel/agent/sandbox/sandbox.ts";
import { listTasks } from "../tasks/store.ts";
import { EnvironmentBlocked, environmentIssue, type EnvironmentIssue } from "./issues.ts";
import { interruptForRequests } from "./requests.ts";

type Obstacle = { space: string; issue: EnvironmentIssue };
const repository = (run: Run) => {
  const repos = run.output.worktrees as { space: string }[] | undefined;
  return repos?.length === 1 ? repos[0].space : undefined;
};

/** Legacy coders can still hand a command failure in through report_task. Do not hand the task away or count it as abandoned. */
export async function holdBlockedTask(app: App, run: Run, reason: string) {
  const space = repository(run);
  const issue = environmentIssue(reason, 1);
  if (!space || !issue) return false;
  await setRunOutput(app, run.id, { codingObstacle: { space, issue } });
  await addRunEvent(app, run.id, "status", { phase: "environment", text: `${space} 的修改项保留在本轮。${issue.message}` });
  return true;
}

type Trouble = { reason?: string; program?: string };
async function recentTrouble(app: App, id: string, after: number): Promise<EnvironmentIssue | undefined> {
  const rows = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and seq>? and type='status' order by seq desc", id, after);
  for (const row of rows) {
    const d = json<{ commandTrouble?: Trouble }>(row.data, {}).commandTrouble;
    if (!d?.program || !/^[a-z0-9][a-z0-9.+_-]{0,48}$/i.test(d.program)) continue;
    const tool = d.program;
    if (d.reason === "sandbox") return { reason: "sandbox", tool, message: `编码时 ${tool} 被沙箱挡住，请核对工作区挂载和权限。` };
    if (d.reason === "missing_tool") return { reason: "program", tool, message: `编码环境找不到 ${tool}。` };
    if (d.reason === "no_login" || d.reason === "expired" || d.reason === "denied")
      return { reason: "login", tool, message: `编码时 ${tool} 需要登录或授权，请核对本轮使用的账号。` };
  }
}

/** Only an unfinished task can turn a reported command obstacle into a stop. Completed tasks and past attempts are left alone. */
export async function coderTurn<T>(ctx: RunContext, work: () => Promise<T>) {
  const { app, run, signal } = ctx;
  const last = await one<{ seq: number }>(app.db, "select seq from run_events where run_id=? order by seq desc limit 1", run.id);
  let result: T;
  try { result = await work(); }
  catch (error) {
    if (!signal.aborted && error instanceof SandboxStartError) throw new EnvironmentBlocked(repository(run) ?? run.spaceId!, "coding", {
      reason: "sandbox", message: "编码沙箱启动失败，请修复挂载和运行权限后继续。",
    });
    throw error;
  }
  signal.throwIfAborted();
  await interruptForRequests(app, run.id);
  const current = await getRun(app, run.id);
  const obstacle = current.output.codingObstacle as Obstacle | null;
  if (obstacle) await setRunOutput(app, run.id, { codingObstacle: null });
  const space = repository(current);
  if (!space) return result;
  const issue = obstacle?.issue ?? await recentTrouble(app, run.id, last?.seq ?? 0);
  if (!issue) return result;
  const tasks = await listTasks(app, String(run.input.continueFrom ?? run.id));
  if (tasks.some(t => t.state === "coding" && t.coderRun === run.id)) throw new EnvironmentBlocked(space, "coding", issue);
  return result;
}
