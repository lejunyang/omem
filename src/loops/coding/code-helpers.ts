import { maybe, seqFilter, seqMap } from "../../core/seq.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { commitWorktree, receivedMemberHead, inspectUnreceivedMemberGit } from "../../kernel/agent/git/member-git.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { git, gitAsync } from "../../core/git.ts";
import { all, run as sql, dbTurn, dbLater } from "../../core/db.ts";
import { HttpError, now, truncate } from "../../core/util.ts";
import type { Execution } from "../../kernel/agent/execution.ts";
import { addWorktree, prepareTree } from "./code.ts";
import { unmerged, resolveConflicts } from "./branch/code-sync.ts";
import { identity } from "./branch/code-branch.ts";
import { commitsByTask, commitTaskNumbers, getTask, taskLabel, taskText, updateTask, workRootOf, type CodeTask } from "./tasks/code-tasks.ts";
import { runRole } from "../../kernel/agent/run/runner.ts";
import { addRunEvent, createRun, flushRunText, getRun, isStopping, listRuns, runUser, setRunOutput, type Run, type RunContext } from "../../kernel/agent/run/runs.ts";
import { getSpace, type Space } from "../../core/spaces.ts";
import { replyOf } from "../../kernel/agent/types.ts";
import { retireRecordedSession } from "../../kernel/agent/session/session-cleanup.ts";
import type { WorktreeRef } from "./branch/worktree-index.ts";
import { listWorkspaces, releaseWorkspace, setupCommandFor, setupDone, setupKey } from "./branch/workspaces.ts";

/**
 * Parallel coding inside a round (docs/v2/loops/coding/coding-loop.md §4.2). The round's coder (the lead) hands
 * independent groups of its tasks to helpers (`dispatch_tasks`). Each helper is a coder in a
 * workspace of its own — a pool slot when one is free, so dependencies are already there — checked
 * out where the work branch is when it is dispatched, committing each task (`Omem-Task`); its run is
 * a child of the round's, shown in the run list. When the lead's turn ends the round waits for the
 * helpers and picks their commits onto the work branch in order; conflicts go to the lead to
 * resolve; what still does not merge goes back to do, for the next round on the merged code.
 */

/** What a round tells its helpers about itself while it codes (registered by code.ts). */
export type RoundContext = {
  signal: AbortSignal;
  event: (type: string, data: unknown) => void;
  worktrees: WorktreeRef[];
  repos: Space[];
  execution?: Execution;
  spaces: string[];
  where: (dir: string, wt: WorktreeRef) => string | Promise<string>;
};
type Refusal = { space: string; reason: string; tasks: number[]; unknown: boolean };
type Helper = { runId: string; n: number; tasks: number[]; worktrees: WorktreeRef[]; done: Promise<void> };
const rounds = new Map<string, RoundContext & { helpers: Helper[] }>();
const helperJobs = new Map<string, Promise<void>>();
type HelperContext = Pick<RoundContext, "worktrees" | "execution" | "spaces"> & { heads: Record<string, string>; repos: string[]; n: number };
/** Extra turns a helper gets when it stops with its items open (each must get something done). */
const HELPER_FOLLOW_UPS = 2;

export async function registerRound(app: App, runId: string, ctx: RoundContext) {
  const round = { ...ctx, helpers: [] as Helper[] };
  rounds.set(runId, round);
  const children = (await listRuns(app, { parentId: runId, limit: 100 })).filter(r => r.input.helperOf === runId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const r of children) {
    if (r.output.helperJoined) continue;
    const saved = r.output.helperContext as HelperContext | undefined;
    const h: Helper = { runId: r.id, n: saved?.n ?? round.helpers.length + 1, tasks: r.input.tasks as number[], worktrees: r.output.worktrees as WorktreeRef[] ?? [], done: Promise.resolve() };
    if (["queued", "running"].includes(r.status)) h.done = dbTurn(() => resumeHelper({ app, run: r, signal: ctx.signal, event: ctx.event, output: data => setRunOutput(app, r.id, data) })).then(() => {}).catch(() => {});
    round.helpers.push(h);
  }
}

/** A helper's callback is rebuilt from its saved scope; its own host holds the coding turn. */
export async function resumeHelper(ctx: RunContext) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const r = await getRun(ctx.app, ctx.run.id), parentId = String(r.input.helperOf);
  const saved = r.output.helperContext as HelperContext;
  const parent = await getRun(ctx.app, parentId);
  const worktrees = saved?.worktrees ?? parent.output.worktrees as WorktreeRef[];
  const repos = await seqMap(saved?.repos ?? worktrees.map(w => w.space), id => getSpace(ctx.app, id));
  const round: RoundContext = { worktrees, repos, spaces: saved?.spaces ?? worktrees.map(w => w.space), execution: saved?.execution ?? parent.input.execution as Execution | undefined,
    signal: ctx.signal, event: ctx.event, where: (dir, wt) => `## 工作区\n\n${wt.space}：${dir}（独立的 worktree）` };
  const h: Helper = { runId: r.id, n: saved?.n ?? 1, tasks: r.input.tasks as number[], worktrees: r.output.worktrees as WorktreeRef[] ?? [], done: Promise.resolve() };
  let job = helperJobs.get(r.id);
  if (!job) {
    job = dbTurn(async () => {
      await sql(ctx.app.db, "update runs set status = 'running', started_at = coalesce(started_at,?) where id = ?", now(), r.id);
      const workRoot = await workRootOf(ctx.app, parentId);
      return runHelper(ctx.app, parentId, workRoot, h, saved?.heads ?? Object.fromEntries(worktrees.map(w => [w.space, w.start ?? w.base])), String(r.input.note ?? ""), round);
    })
      .finally(() => helperJobs.delete(r.id));
    helperJobs.set(r.id, job);
  }
  await job;
  const finished = await getRun(ctx.app, r.id);
  if (finished.status === "failed") throw new Error(finished.error!);
  return finished.output;
}
export function roundOpen(runId: string) {
  return rounds.has(runId);
}

/** How many helpers a round may run at once (agents.autoAdvance.parallelCoders; 0: none). */
export const helperLimit = (app: App) => app.config.agents.autoAdvance.parallelCoders;

export function independentTaskGroups(tasks: CodeTask[]) {
  const groups: CodeTask[][] = [];
  const files = (task: CodeTask) => (task.origin.files ?? []).map(file => file.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, ""));
  const linked = (left: CodeTask, right: CodeTask) => left.origin.follows === right.seq || right.origin.follows === left.seq ||
    left.origin.redoOf === right.seq || right.origin.redoOf === left.seq || !!left.origin.decision && left.origin.decision === right.origin.decision ||
    files(left).some(file => files(right).some(other => file === other || file.startsWith(`${other}/`) || other.startsWith(`${file}/`)));
  for (const task of tasks) {
    const overlaps = groups.filter(group => group.some(other => linked(task, other)));
    for (const group of overlaps) groups.splice(groups.indexOf(group), 1);
    groups.push([task, ...overlaps.flat()]);
  }
  return {
    independent: groups.filter(group => group.every(task => files(task).length)),
    unknown: groups.filter(group => group.some(task => !files(task).length)).flat(),
  };
}

export async function parallelTaskHint(app: App, runId: string, tasks: CodeTask[], repos = rounds.get(runId)?.repos ?? []) {
  const limit = helperLimit(app);
  if (!limit || tasks.length < 2) return "";
  const active = (await maybe(rounds.get(runId)?.helpers, (xs) => seqFilter(xs, async helper => ["queued", "running"].includes((await getRun(app, helper.runId)).status))))?.length ?? 0;
  const { independent, unknown } = independentTaskGroups(tasks);
  const free = repos.map(repo => `${repo.id} 空闲 ${listWorkspaces(app, repo).filter(slot => slot.state === "free").length} 个`).join("、");
  return [
    "## 并行编码的事实（按预计路径，不代替依赖判断）",
    `当前有 ${Math.max(0, limit - active)} 个编码助手名额${free ? `；可复用工作区：${free}（不够可新建隔离 worktree）` : ""}。`,
    independent.length >= 2 ? `预计路径不交叠的组：${independent.map(group => group.map(task => taskLabel(task.seq)).join("、")).join(" / ")}。` : "预计路径不足以确认两组独立。",
    unknown.length ? `没有足够路径信息的项：${unknown.map(task => taskLabel(task.seq)).join("、")}，请先核对，不能当成独立。` : "",
  ].filter(Boolean).join("\n");
}

/**
 * Hand groups of the round's own tasks to helpers. Checked: the tasks are this round's and still
 * being coded, the groups do not share a task, and the limit holds. Returns what to tell the lead.
 */
export async function dispatchTasks(app: App, roundRunId: string, groups: { tasks: number[]; note?: string }[]): Promise<string> {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const round = rounds.get(roundRunId);
  if (!round) throw new HttpError(409, "这一轮已经不在编码了，不能再分给编码助手");
  const limit = helperLimit(app);
  if (!limit) throw new HttpError(400, "设置里关掉了并行编码（agents.autoAdvance.parallelCoders = 0），自己做这些项");
  const running = round.helpers.length;
  if (running + groups.length > limit) throw new HttpError(400, `最多同时 ${limit} 个编码助手，已经有 ${running} 个；少分几组，其余自己做`);
  const rootId = await workRootOf(app, roundRunId);
  const seen = new Set<number>();
  for (const g of groups) {
    if (!g.tasks.length) throw new HttpError(400, "每组至少一项");
    for (const seq of g.tasks) {
      if (seen.has(seq)) throw new HttpError(400, `${taskLabel(seq)} 出现在两组里`);
      seen.add(seq);
      const t = await getTask(app, rootId, seq);
      if (t.state !== "coding" || t.coderRun !== roundRunId) throw new HttpError(400, `${taskLabel(seq)} 不是你这一轮在做的项（现在：${t.state}${t.coderRun && t.coderRun !== roundRunId ? "，已经分出去了" : ""}）`);
    }
  }
  // Where the work branch is now: helpers start from here; the lead's uncommitted edits are not in it.
  const heads = Object.fromEntries(round.worktrees.map((w) => [w.space, git(w.path, ["rev-parse", "HEAD"]).stdout.trim()]));
  const out: string[] = [];
  for (const g of groups) {
    const n = round.helpers.length + 1;
    const r = await createRun(app, {
      kind: "agent",
      spaceId: (await getRun(app, roundRunId)).spaceId,
      title: truncate(`编码助手 ${n}：${g.tasks.map(taskLabel).join("、")}`, 80),
      input: { role: "coder", helperOf: roundRunId, tasks: g.tasks, note: g.note ?? "", task: (await seqMap(g.tasks, async (s) => `${taskLabel(s)} ${(await getTask(app, rootId, s)).title}`)).join("；") },
      parentId: roundRunId,
      userId: await runUser(app, roundRunId),
    });
    await sql(app.db, "update runs set status = 'running', started_at = ? where id = ? and status = 'queued'", now(), r.id);
    await app.emit({ type: "run", runId: r.id, status: "running" });
    for (const seq of g.tasks) await updateTask(app, rootId, seq, { coderRun: r.id }, { by: "coder", kind: "coder", text: `分给编码助手 ${n}${g.note?.trim() ? `：${g.note.trim()}` : ""}` });
    const helper: Helper = { runId: r.id, n, tasks: g.tasks, worktrees: [], done: Promise.resolve() };
    await setRunOutput(app, r.id, { helperContext: { n, heads, worktrees: round.worktrees, repos: round.repos.map(repo => repo.id), spaces: round.spaces, execution: round.execution } });
    helper.done = dbTurn(() => runHelper(app, roundRunId, rootId, helper, heads, g.note ?? "", round)).finally(() => helperJobs.delete(r.id));
    helperJobs.set(r.id, helper.done);
    round.helpers.push(helper);
    round.event("status", { text: `编码助手 ${n} 开始：${g.tasks.map(taskLabel).join("、")}` });
    out.push(`编码助手 ${n}（运行 ${r.id}）：${g.tasks.map(taskLabel).join("、")}`);
  }
  return `已分出去：${out.join("；")}。接着做你自己的项，不要改分出去的项涉及的文件；你这一轮结束后宿主把它们的提交合进来。`;
}

const HELPER_BRIEF = [
  "# 你是编码助手",
  "编码负责人把下面几项交给你，在你自己的工作区里做（从工作分支现在的位置切出，和负责人、别的助手同时在改别的项）：",
  "- 只改这几项需要的地方，不要动别的项涉及的文件，不要改名或切分支，不要 push；",
  "- 每项做完提交（提交信息末尾单独一行 `Omem-Task: T<编号>`），再用 `finish_task` 说明做了什么、怎么验证的；提交不了就直接 `finish_task`，宿主替你提交；",
  "- 对评审问题拿不准用 `ask_reviewer` 问提出它的评审项；要本人定的用 `report_task` 交出去，接着做别的项。",
  "- 没有人会回答“是否按这个计划执行”：仓库说明要求先出计划等确认的，这几项已经确认过，计划想好就直接改。",
  "做完后宿主把你的提交合进工作分支。",
].join("\n");

async function inspectHandoff(app: App, actor: string, space: string, reason: string, refused: boolean): Promise<Refusal | null> {
  const view = await inspectUnreceivedMemberGit(app, actor, space);
  if (!refused && (!view || (view.worktree === "clean" && !view.incomplete && !view.messages.length))) return null;
  const byCommit = view?.messages.map(commitTaskNumbers) ?? [];
  const unknown = view?.worktree !== "clean" || !byCommit.length || view.incomplete || byCommit.some(tasks => !tasks.length);
  return { space, reason, tasks: [...new Set(byCommit.flat())], unknown };
}

/** One helper: its own workspaces, the coder there, then what it committed (or left) recorded on its run. */
async function runHelper(app: App, roundRunId: string, rootId: string, h: Helper, heads: Record<string, string>, note: string, round: RoundContext) {
  const log = (text: string) => addRunEvent(app, h.runId, "status", { text });
  const refused = new Map<string, string>();
  try {
    // Where every run's workspaces live (runs/<run>/work/<space>): a pool lease counts only through that link.
    const base = join(app.runsDir, h.runId, "work");
    for (const repo of round.repos) {
      if (h.worktrees.some(w => w.space === repo.id)) continue;
      const path = join(base, repo.id);
      const slot = (await addWorktree(app, repo, h.runId, path, heads[repo.id], (a) => dbLater(() => log(a))))?.path;
      const wt = { ...round.worktrees.find((w) => w.space === repo.id)!, path, start: heads[repo.id], ...(slot ? { slot } : { slot: undefined }), inPlace: undefined };
      h.worktrees.push(wt);
      await setRunOutput(app, h.runId, { worktrees: h.worktrees });
      const dir = slot ?? path;
      const command = setupCommandFor(repo, dir);
      const key = command ? setupKey(dir, command) : null;
      if (command && key) {
        const r = await prepareTree(app, await getRun(app, roundRunId), wt, command, round.signal, h.runId);
        if (r.code === 0) setupDone(dir, key);
        else await log(`准备命令失败，退出码 ${r.code}`);
      }
    }
    await setRunOutput(app, h.runId, { worktrees: h.worktrees });
    const cwd = h.worktrees.length > 1 ? base : h.worktrees[0].slot ?? h.worktrees[0].path;
    const tasks = await seqMap(h.tasks, (s) => getTask(app, rootId, s));
    const where = (await seqMap(h.worktrees, async (w) => await round.where(w.slot ?? w.path, w))).join("\n");
    const turn = async (task: string, stage: string, resumeSessionId?: string) => runRole(app, {
      role: "coder",
      stageKey: stage,
      addTools: ["finish_task", "report_task", "ask_reviewer", "attach_artifact", "report_tests"],
      artifacts: true,
      execution: round.execution,
      spaceId: (await getRun(app, roundRunId)).spaceId!,
      spaces: round.spaces,
      task,
      runId: h.runId,
      cwd,
      worktrees: h.worktrees,
      worktreeAccess: "commit",
      signal: round.signal,
      resumeSessionId,
      persistSession: true,
      onEvent: (e) => dbLater(() => addRunEvent(app, h.runId, e.type, e)),
    });
    let res = await turn([HELPER_BRIEF, note.trim() ? `## 编码负责人的交代\n\n${note.trim()}` : "", `## 这几项\n\n${(await seqMap(tasks, (t) => taskText(app, t))).join("\n\n")}`, where].filter(Boolean).join("\n\n"), "helper/coding/0");
    // A turn that ended with its items untouched (a plan and “shall I go ahead?”, seen 2026-12-03: the
    // items then waited a whole round) goes on in the same session while each turn gets something done.
    const progress = async () => JSON.stringify([await seqMap(h.tasks, async (s) => (await getTask(app, rootId, s)).state), h.worktrees.map((w) => git(w.slot ?? w.path, ["rev-parse", "HEAD"]).stdout + git(w.slot ?? w.path, ["status", "--porcelain"]).stdout)]);
    let mark = await progress();
    let reply = replyOf(res).trim();
    for (let i = 0; i < HELPER_FOLLOW_UPS && !round.signal.aborted && res.sessionId; i++) {
      const open = await seqFilter(h.tasks, async (s) => (await getTask(app, rootId, s)).state === "coding");
      if (!open.length) break;
      await log(`编码助手停下时还有 ${open.map(taskLabel).join("、")} 没做完，让它在同一会话里接着做`);
      res = await turn(`## 接着做\n\n你停下了，但 ${open.map(taskLabel).join("、")} 还没做完（没有 finish_task）。这里没有人回答确认，按你的计划直接改、验证、提交，再逐项 finish_task；做不了的用 report_task 说明原因。`, `helper/coding/${i + 1}`, res.sessionId);
      reply = `${reply}\n\n## 接着做\n\n${replyOf(res).trim()}`;
      const now = await progress();
      if (now === mark) break;
      mark = now;
    }
    if (res.sessionId) await retireRecordedSession(app, res.sessionId, (e) => dbLater(() => addRunEvent(app, h.runId, e.type, e))).catch(() => {});
    await flushRunText(app, h.runId);
    // Left uncommitted: one task still open takes it, else it is merged without a task.
    const open = await seqFilter(h.tasks, async (s) => (await getTask(app, rootId, s)).state === "coding");
    const message = `编码助手 ${h.n} 没提交的改动${open.length === 1 ? `\n\nOmem-Task: ${taskLabel(open[0])}` : ""}`;
    for (const wt of h.worktrees) {
      try {
        await commitWorktree(app, h.runId, wt.space, wt.slot ?? wt.path, message, identity);
      } catch (e) {
        refused.set(wt.space, (e as Error).message);
      }
    }
    if (refused.size) throw new Error([...refused].map(([space, reason]) => `${space}：${reason}`).join("；"));
    await setRunOutput(app, h.runId, { answer: reply, ai: res.ai });
    await sql(app.db, "update runs set status = 'done', profile_id = ?, finished_at = ? where id = ?", res.profileId, now(), h.runId);
    await app.emit({ type: "run", runId: h.runId, status: "done" });
    round.event("status", { text: `编码助手 ${h.n} 做完了：${h.tasks.map(taskLabel).join("、")}` });
  } catch (e) {
    if (isStopping()) return;
    const refusals: Refusal[] = [];
    for (const wt of h.worktrees) {
      if (refused.size && !refused.has(wt.space)) continue;
      const receipt = await inspectHandoff(app, h.runId, wt.space, refused.get(wt.space) ?? (e as Error).message, refused.has(wt.space));
      if (receipt) {
        refusals.push(receipt);
        if (receipt.unknown) await log(`${wt.space}：未交付改动的归属待核对，保留助手工作树`);
      }
    }
    await setRunOutput(app, h.runId, { worktrees: h.worktrees, refusals });
    await flushRunText(app, h.runId);
    await sql(app.db, "update runs set status = 'failed', error = ?, finished_at = ? where id = ?", (e as Error).message, now(), h.runId);
    await addRunEvent(app, h.runId, "error", { message: (e as Error).message });
    await app.emit({ type: "run", runId: h.runId, status: "failed" });
    round.event("status", { text: `编码助手 ${h.n} 没做完：${(e as Error).message}` });
  }
}

/**
 * The lead's turn is over: wait for the helpers, pick their commits onto the work branch in order
 * (conflicts to the lead, through `resolve`), give their workspaces back. Tasks whose commits do not
 * merge go back to do. Returns the helpers' run ids (their tasks settle with the round's).
 */
export async function joinHelpers(app: App, roundRunId: string, resolve: (wt: WorktreeRef, files: string[], label: string) => Promise<void>, syncStopped = false): Promise<string[]> {
  const round = rounds.get(roundRunId);
  if (!round) return [];
  rounds.delete(roundRunId);
  if (!round.helpers.length) return [];
  const rootId = await workRootOf(app, roundRunId);
  round.event("status", { text: `等编码助手做完：${round.helpers.map((h) => `编码助手 ${h.n}`).join("、")}` });
  await Promise.allSettled(round.helpers.map((h) => h.done));
  for (const h of round.helpers) {
    const run = await getRun(app, h.runId);
    h.worktrees = run.output.worktrees as WorktreeRef[] ?? h.worktrees;
    const commits: Record<string, string[]> = {};
    const problems = new Map<number, string>();
    const refusals = (run.output.refusals ?? []) as Refusal[];
    for (const r of refusals) {
      for (const seq of r.tasks) problems.set(seq, `${r.space}：${r.reason}`);
    }
    const landed = new Set<number>();
    let picked = 0;
    const keep = new Set<string>();
    for (const source of h.worktrees) {
      const wt = round.worktrees.find(w => w.space === source.space)!;
      const dir = (await getSpace(app, wt.space)).rootPath!;
      // A failed receipt can mean that the helper's host HEAD was moved externally.
      // Only the last validated member tip is eligible for delivery.
      const tip = receivedMemberHead(app, h.runId, wt.space) ?? git(source.path, ["rev-parse", "HEAD"]).stdout.trim();
      const changes = commitsByTask(dir, source.start!, tip);
      const shas = commits[wt.space] = changes.map(c => c.sha);
      const refusal = refusals.find(r => r.space === wt.space);
      if (refusal?.unknown) {
        for (const c of changes) for (const seq of c.tasks) problems.set(seq, `${wt.space}：${refusal.reason}（未归属改动待核对）`);
      }
      if (!shas.length) continue;
      const merged = !syncStopped && await pick(wt, shas, `合并编码助手 ${h.n} 的提交`, resolve, round.signal);
      if (merged) picked += shas.length;
      else keep.add(wt.space);
      for (const c of changes) {
        for (const seq of c.tasks.length ? c.tasks : h.tasks) {
          if (merged) landed.add(seq);
          else problems.set(seq, syncStopped ? `${wt.space}：工作分支同步尚未完成，未拣选助手提交` : `${wt.space}：助手提交拣选冲突`);
        }
      }
    }
    await setRunOutput(app, h.runId, { commits, helperJoined: true });
    for (const seq of h.tasks) {
      const task = await getTask(app, rootId, seq);
      const reason = problems.get(seq) ?? (run.status === "failed" && (task.state === "coding" || !landed.has(seq)) ? run.error : null);
      if (reason && ["coding", "verify", "done"].includes(task.state)) {
        await updateTask(app, rootId, seq, { state: "todo" }, { by: "host", kind: "host", text: `助手交付未完成：${reason}。工作树保留在助手运行 ${h.runId}。` });
      }
    }
    round.event("status", { text: `已合并编码助手 ${h.n} 的 ${picked} 个提交${run.error ? `；${run.error}` : ""}${keep.size ? `；拣选失败：${[...keep].join("、")}` : ""}` });
    for (const wt of h.worktrees) {
      if (run.status === "failed" || keep.has(wt.space)) continue;
      if (wt.slot) releaseWorkspace(h.runId, { path: wt.path, slot: wt.slot });
      else if (existsSync(wt.path)) await gitAsync((await getSpace(app, wt.space)).rootPath!, ["worktree", "remove", "--force", wt.path]);
    }
  }
  return round.helpers.map((h) => h.runId);
}

/** Cherry-pick commits onto a worktree; a conflict goes to `resolve` once, then the pick goes on or is undone. */
async function pick(wt: WorktreeRef, shas: string[], label: string, resolve: (wt: WorktreeRef, files: string[], label: string) => Promise<void>, signal: AbortSignal) {
  const dir = wt.path;
  const before = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  let r = git(dir, [...identity(dir), "cherry-pick", "--allow-empty", "--keep-redundant-commits", ...shas]);
  for (let i = 0; !r.ok && i < shas.length; i++) {
    const files = unmerged(dir);
    if (!files.length || signal.aborted) break;
    const left = await resolveConflicts(dir, files, label, (paths, reason) => resolve(wt, paths, reason)).catch(() => files);
    if (left.length) break;
    r = git(dir, [...identity(dir), "-c", "core.editor=true", "cherry-pick", "--continue"]);
  }
  if (r.ok) return true;
  git(dir, ["cherry-pick", "--abort"]);
  git(dir, ["reset", "-q", "--hard", before]);
  return false;
}

