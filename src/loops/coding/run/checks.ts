import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { killPid } from "../../../kernel/base/procs.ts";
import type { App } from "../../../core/app.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { all } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { HttpError, stripAnsi } from "../../../core/util.ts";
import { MemberGitConflict, receiveMemberGit } from "../../../kernel/agent/git/member-git.ts";
import { addRunEvent, getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import { sandboxSupport } from "../../../kernel/agent/sandbox/sandbox.ts";
import type { StartedCommand } from "../../../kernel/agent/sandbox/sandbox-command.ts";
import { logCleanupError } from "../../../kernel/agent/sandbox/sandbox-tmp.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { repositoryMounts, repositorySandbox, workDirOf } from "../branch/workspaces.ts";
import { bindInstaller, pathFor, selectedTools, type ToolView } from "../environment/bindings.ts";
import { changeBase } from "../branch/code-branch.ts";

/** A round of a delegation that stays in the sandbox stops before anything runs where there is none, as after an update that lost it. */
export async function requireSandboxHere(app: App, runId: string) {
  const { ok, reason } = sandboxSupport();
  if (!ok && await repositorySandbox(app, runId)) throw new HttpError(409, `这次交办只能在沙箱里跑，这台机器现在起不了沙箱（${reason ?? "没有可用的沙箱"}）。请 omem 的主人装好沙箱，再重试这一轮`);
}

type Watch = (child: StartedCommand) => void;
/** The sandbox a delegation's commands run in, for one command: `end` after it, saying what of it did not arrive. */
export type CommandPlace = { start(command: string, cwd: string, env: Record<string, string>, signal: AbortSignal, watch: Watch): Promise<void>; end(): Promise<string> };

/**
 * Where a command over a worktree of a delegation runs. Undefined: on this host, as it always did. A delegation
 * that stays in the sandbox (delegationInSandbox): there, writing its worktree and nothing else of the repository.
 * It commits into a Git directory of its own, whose commits the host takes over afterwards; that directory only
 * borrows the repository's objects, so its configuration and remotes stay outside.
 */
export async function commandPlace(app: App, runId: string, wt: WorktreeRef, view?: ToolView): Promise<CommandPlace | undefined> {
  const scope = await repositorySandbox(app, runId);
  if (!scope) return;
  const actor = join(runId, "commands", randomUUID());
  let mounted = false;
  return {
    async start(command, cwd, env, signal, watch) {
      const workspace = await repositoryMounts(app, actor, scope.userId, wt);
      mounted = true;
      const tools = view ?? await selectedTools(app, runId, scope.userId, [wt]);
      if (tools.bin) {
        workspace.ro = [...new Set([...workspace.ro, ...tools.ro])];
        workspace.toolBin = tools.bin;
        env = { ...env, ...tools.env };
      }
      const { startSandboxed } = await import("../../../kernel/agent/sandbox/sandbox-command.ts");
      await startSandboxed({ app, runId, ...scope, spaceId: wt.space, workspace }, command, cwd, env, signal, watch);
    },
    async end() {
      let tip: string | undefined;
      try {
        if (mounted && wt.commits && !await receiveMemberGit(app, actor, wt.space, wt.path, "", { onCommandTip: id => { tip = id; } }))
          throw new Error("缺少命令的 Git 接收登记");
        return "";
      } catch (e) {
        const why = e instanceof MemberGitConflict ? e.message : "Git 交接未完成";
        const text = `${why}，无法确认命令里的提交已接到工作分支上。` +
          (tip ? `已校验的提交 ${tip} 可在本地仓库用 git show 核对。请在 Git 清理前创建分支保留，先不要重复执行命令。` : "请先检查工作区和暂存区。");
        await addRunEvent(app, runId, "status", { text, space: wt.space, ...(tip && { recoveryCommit: tip }) }).catch(() => {});
        return "\n[omem] " + text;
      } finally {
        await rm(join(app.runsDir, actor), { recursive: true, force: true }).catch(logCleanupError);
      }
    },
  };
}

/** Start a command on this host, or in the sandbox `place` is. */
export async function startCommand(command: string, cwd: string, env: Record<string, string>, signal: AbortSignal, place: CommandPlace | undefined, watch: Watch) {
  signal.throwIfAborted();
  if (place) return place.start(command, cwd, { CI: "1", ...env }, signal, watch);
  const isWin = process.platform === "win32";
  // Verbatim on Windows, as Node's own `shell: true`: quotes inside the command reach cmd unescaped.
  watch(spawn(isWin ? (process.env.ComSpec ?? "cmd.exe") : "sh", isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command], { cwd, windowsHide: true, windowsVerbatimArguments: isWin, detached: !isWin, env: { ...process.env, CI: "1", ...env } }));
}

/** Kill a started command with everything under it (in the sandbox, everything in its process namespace). */
export function killCommand(child: StartedCommand) {
  if (!child.pid) return;
  if (process.platform === "win32") killPid(child.pid);
  else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
}

type CommandStream = { limit: number; update: (output: string) => void };

export function shell(command: string, cwd: string, signal: AbortSignal, timeoutMs = 20 * 60_000, env: Record<string, string> = {}, place?: CommandPlace, stream?: CommandStream): Promise<{ code: number; output: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    let ended = false;
    const limit = stream?.limit ?? 20_000;
    let output = "";
    const end = async (code: number, note: string) => {
      // A failed spawn emits both error and close. Receive and remove the Git directory only once.
      if (ended) return;
      ended = true;
      const ms = Date.now() - started;
      let failure = "";
      try { failure = await place?.end() ?? ""; }
      catch { failure = "\n[omem] 命令工作区交接失败。"; }
      resolve({ code: failure && code === 0 ? 1 : code, output: stripAnsi(output + note + failure).slice(-limit), ms });
    };
    startCommand(command, cwd, env, signal, place, (child) => {
      const add = (d: Buffer) => {
        if (ended) return;
        const chunk = d.toString();
        output = (output + (stream ? stripAnsi(chunk) : chunk)).slice(-limit);
        stream?.update(output);
      };
      child.stdout.on("data", add);
      child.stderr.on("data", add);
      let timedOut = false;
      const abort = () => killCommand(child);
      const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      child.on("close", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        void end(timedOut ? -1 : code ?? -1, timedOut ? "\n命令超时" : "");
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        void end(-1, String(e));
      });
    }).catch((e) => end(-1, String(e)));
  });
}
/**
 * The project's checks, run by the host in the worktree after a coding round: the evidence the
 * reviewers judge instead of running the suite again. `commit`: what they ran on (the round's last
 * commit; absent for a delegation that does not commit). `base`: where the change starts (OMEM_BASE).
 */
export type Check = { command: string; code: number; output: string; ms: number; commit?: string; base?: string; at?: string };

/** Attribute the commands the host starts before launch, including a failed or interrupted invocation, and say where they run. */
async function planHostCommand(app: App, run: Run, wt: WorktreeRef, operation: "setup" | "check", helperRunId?: string) {
  const space = wt.space;
  const userId = await runUser(app, run.id);
  const workId = String(run.input.continueFrom ?? run.id);
  const runId = helperRunId ?? run.id;
  const view = await selectedTools(app, runId, userId, [wt]);
  const place = await commandPlace(app, runId, wt, view);
  const boxed = !!place;
  const detail = { executor: boxed ? "sandbox" : "host", userId, workId, runId, ...(helperRunId && { roundId: run.id }), space, operation };
  await audit(app, "host", `code.${operation}`, runId, detail);
  await addRunEvent(app, runId, "status", { ...detail, text: `宿主${boxed ? "在沙箱里" : ""}为 ${userId} 的交办 ${workId} 在 ${space} ${operation === "setup" ? "准备依赖" : "执行仓库检查"}` });
  return { userId, place, tools: place ? {} : pathFor(view), view };
}

/** Prepare a worktree's dependencies; `helperRunId`: the coding helper whose worktree it is. */
export async function prepareTree(app: App, run: Run, wt: WorktreeRef, command: string, signal: AbortSignal, helperRunId?: string) {
  const { place, tools, view } = await planHostCommand(app, run, wt, "setup", helperRunId);
  return shell(bindInstaller(command, view), workDirOf(wt), signal, undefined, tools, place);
}

/** One execution path for repository checks and improvement measurements, including command rules. */
export async function repositoryCommand(app: App, run: Run, wt: WorktreeRef, command: string, signal: AbortSignal, timeoutMs?: number): Promise<Check> {
  const base = wt.commits ? changeBase(wt.path, wt) : git(wt.path, ["rev-parse", "HEAD"]).stdout.trim();
  const { artifactInbox, collectInbox, takenText } = await import("../../../kernel/agent/run/artifacts.ts");
  const { commandGateDir, withGatePath } = await import("../../../kernel/agent/commands/command-gate.ts");
  const { issueToolToken, revokeToolToken } = await import("../../../agents/tools.ts");
  const { userId, place, tools } = await planHostCommand(app, run, wt, "check");
  const given = { ...(base ? { OMEM_BASE: base } : {}), OMEM_ARTIFACTS: artifactInbox(app, run.id) };
  // The sandbox brings its own gate, token and environment (sandbox-command.ts).
  const gate = place ? null : commandGateDir(app);
  const token = gate ? issueToolToken({ runId: run.id, spaceId: wt.space, spaces: [wt.space], tools: new Set(), actor: "agent", userId }) : null;
  const env = place ? given : withGatePath({ ...process.env, ...tools, ...given, ...(token ? { OMEM_URL: app.baseUrl, OMEM_TOKEN: token } : {}) }, gate);
  try {
    const result = await shell(command, workDirOf(wt), signal, timeoutMs, Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)), place);
    const taken = await collectInbox(app, run.id, { source: "check", by: "host", caption: `检查：${command}` });
    if (taken.made.length || taken.skipped.length) await addRunEvent(app, run.id, "status", { text: takenText(taken) });
    return { command, ...result, output: result.output.slice(-8000), ...(base ? { base } : {}), commit: git(wt.path, ["rev-parse", "HEAD"]).stdout.trim(), at: new Date().toISOString() };
  } finally {
    if (token) await revokeToolToken(token);
  }
}

/** The host's last check of a repository in a delegation (any round), newest first. */
export async function latestCheck(app: App, rootId: string, space: string): Promise<Check | null> {
  const rows = await all<{ id: string }>(app.db, "select id from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) order by created_at desc limit 30", rootId, rootId);
  for (const { id } of rows) {
    const out = (await getRun(app, id)).output as { repos?: { space: string; check: Check | null }[]; improveChecks?: { space: string; check: Check }[] };
    const improved = out.improveChecks?.filter((c) => c.space === space).at(-1)?.check;
    if (improved) return improved;
    const c = out.repos?.find((r) => r.space === space)?.check;
    if (c) return c;
  }
  return null;
}
