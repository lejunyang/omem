import { randomUUID } from "node:crypto";
import { mkdir, opendir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { App } from "../core/app.ts";
import { gitAsync } from "../core/git.ts";
import { HttpError } from "../core/util.ts";
import { addRunEvent, getRun } from "./runs.ts";
import { workDirOf } from "./workspaces.ts";
import { runGitHookScript } from "./run-git-hook.ts";

export type GitExchange = { runId: string; path: string; workspace: string; space: string; branch: string;
  children: Set<ChildProcess>; stopped: boolean; probe?: boolean; importing?: Promise<void> };
const exchanges = new WeakMap<App, Map<string, Promise<GitExchange>>>();
const BASE = "omem-exchange-base";
const root = (app: App) => join(app.home, "git-exchange");
/** Windows keeps pack files locked briefly after git exits (and while scanners look at them). */
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 } as const;

export async function exchangeGit(path: string, args: string[]) {
  const result = await gitAsync(path, args, { maxBuffer: 1024 * 1024 });
  if (!result.ok) throw new Error(result.stderr.trim());
  return result.stdout.trim();
}

function live(app: App, id: string) {
  if (getRun(app, id).status !== "running") throw new HttpError(401, "这是之前一次运行的凭据，运行已结束");
}

/** Opened explicitly by a backend integration; does not change backend selection or prompts. */
export function openRunGit(app: App, runId: string, probe = false): Promise<GitExchange> {
  if (!app.config.agents.cloudTools.git) throw new HttpError(404, "Git 端点未开启");
  live(app, runId);
  let active = exchanges.get(app);
  if (!active) {
    exchanges.set(app, active = new Map());
    app.events.on("event", event => {
      if (event.type === "run" && ["done", "failed", "cancelled"].includes(event.status))
        void closeRunGit(app, event.runId).catch(error => console.error("Git 交换仓库清理失败", error));
    });
  }
  const existing = active.get(runId);
  if (existing) return existing;
  const opening = (async () => {
    const { worktreesOf } = await import("./code.ts");
    const run = getRun(app, runId);
    const worktrees = worktreesOf(app, runId);
    const trees = worktrees.length ? worktrees : worktreesOf(app, String(run.input.continueFrom ?? runId));
    if (!probe && trees.length !== 1) throw new HttpError(409, "Git 交换端点需要本次运行绑定一个仓库工作区");
    const wt = trees[0];
    const workspace = probe ? join(root(app), `${runId}-probe`) : workDirOf(wt);
    const branch = probe ? "probe/roundtrip" : wt.branch;
    if (!branch || branch === BASE) throw new HttpError(409, "工作分支未准备好或与交换基线重名");
    const path = join(root(app), `${runId}.git`);
    try {
      if (probe) {
        await mkdir(workspace, { recursive: true, mode: 0o700 });
        await exchangeGit(workspace, ["-c", "init.templateDir=", "init", "-b", branch]);
        await exchangeGit(workspace, ["-c", "core.hooksPath=", "-c", "user.name=omem-probe", "-c", "user.email=probe@example.com", "commit", "--allow-empty", "-m", "Git 往返探测基线"]);
      }
      await exchangeGit(workspace, ["check-ref-format", `refs/heads/${branch}`]);
      const head = await exchangeGit(workspace, ["rev-parse", "HEAD"]);
      const base = probe ? head : await exchangeGit(workspace, ["rev-parse", "--verify", `${wt.diffBase ?? wt.base}^{commit}`]);
      const exchange: GitExchange = { runId, path, workspace, branch, space: probe ? run.spaceId ?? "personal" : wt.space, probe, children: new Set(), stopped: false };
      await mkdir(root(app), { recursive: true, mode: 0o700 });
      // No template hooks, remotes, tags or other workspace refs are copied.
      await exchangeGit(root(app), ["-c", "init.templateDir=", "init", "--bare", path]);
      for (const [key, value] of Object.entries({ "receive.maxInputSize": String(app.config.agents.cloudTools.gitMaxInputMB * 1024 * 1024),
        "receive.denyDeletes": "true", "receive.denyNonFastForwards": "true", "http.receivepack": "true", "core.hooksPath": join(path, "hooks") }))
        await exchangeGit(path, ["config", key, value]);
      await exchangeGit(workspace, ["-c", "push.followTags=false", "push", "--no-verify", path, `${head}:refs/heads/${branch}`, `${base}:refs/heads/${BASE}`]);
      await exchangeGit(path, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
      await mkdir(join(path, "hooks"), { recursive: true });
      await writeFile(join(path, "hooks", "pre-receive.mjs"), runGitHookScript);
      const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
      await writeFile(join(path, "hooks", "pre-receive"), "#!/bin/sh\nexec " + quote(process.execPath.replace(/\\/g, "/")) +
        " " + quote(join(path, "hooks", "pre-receive.mjs").replace(/\\/g, "/")) + " " + quote(`refs/heads/${branch}`) + "\n", { mode: 0o755 });
      live(app, runId);
      return exchange;
    } catch (error) {
      await rm(path, REMOVE);
      if (probe) await rm(workspace, REMOVE);
      throw error;
    }
  })();
  active.set(runId, opening);
  void opening.catch(() => { if (active.get(runId) === opening) active.delete(runId); });
  return opening;
}

export async function runGitExchange(app: App, runId: string) {
  const opening = exchanges.get(app)?.get(runId);
  if (!opening) throw new HttpError(404, "本次运行未开放 Git 交换仓库");
  return opening;
}

export function gitRunEvent(app: App, id: string, title: string, status: string, output?: string) {
  addRunEvent(app, id, "tool", { id: randomUUID(), kind: "git", via: "git-http", title, status, ...(output ? { output } : {}) });
}

/** Import only a fast-forward into the checkout (pooled workspaces may have a detached HEAD). */
export async function importRunGit(app: App, exchange: GitExchange) {
  if (exchange.importing) { await exchange.importing; return importRunGit(app, exchange); }
  const importing = (async () => {
    try {
      if (exchange.stopped) return;
      live(app, exchange.runId);
      const { workspace, branch, path } = exchange;
      const current = await exchangeGit(workspace, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
      if (current && current !== branch) throw new Error("工作区已切换分支，保留工作区");
      if (await exchangeGit(workspace, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("工作区有未提交的改动，保留工作区");
      const before = await exchangeGit(workspace, ["rev-parse", "HEAD"]);
      await exchangeGit(workspace, ["fetch", "--no-tags", path, `refs/heads/${branch}`]);
      const after = await exchangeGit(workspace, ["rev-parse", "FETCH_HEAD"]);
      if (before === after) return;
      const ff = await gitAsync(workspace, ["merge-base", "--is-ancestor", before, after]);
      if (!ff.ok) throw new Error("工作区不能快进，保留工作区");
      const count = await exchangeGit(workspace, ["rev-list", "--count", `${before}..${after}`]);
      live(app, exchange.runId);
      if (await exchangeGit(workspace, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("工作区有未提交的改动，保留工作区");
      await exchangeGit(workspace, ["merge", "--ff-only", after]);
      gitRunEvent(app, exchange.runId, `云端推回 ${count} 个提交`, "completed");
    } catch (error) {
      if (!exchange.stopped) gitRunEvent(app, exchange.runId, "云端提交未导回工作区", "failed", (error as Error).message.replace(/oct_[\w-]+/g, "[云端凭据]").slice(0, 500));
    }
  })();
  exchange.importing = importing;
  try { await importing; } finally { exchange.importing = undefined; }
}

export async function closeRunGit(app: App, runId: string) {
  const active = exchanges.get(app);
  const opening = active?.get(runId);
  if (!opening) return;
  const exchange = await opening.catch(() => undefined);
  if (exchange) {
    exchange.stopped = true;
    await Promise.all([...exchange.children].map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const stopped = once(child, "close").catch(() => {});
      child.kill();
      await stopped;
    }));
    await exchange.importing;
    await rm(exchange.path, REMOVE);
    if (exchange.probe) await rm(exchange.workspace, REMOVE);
  }
  if (active?.get(runId) === opening) active.delete(runId);
}

export async function closeAllRunGit(app: App) {
  for (const id of exchanges.get(app)?.keys() ?? []) await closeRunGit(app, id);
}

/** Read just the exchange directory asynchronously; no scan of runs or run_events. */
export async function cleanStaleRunGit(app: App) {
  await mkdir(root(app), { recursive: true, mode: 0o700 });
  const entries = await opendir(root(app));
  for await (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".git")) continue;
    const path = join(root(app), entry.name);
    if ((await stat(path)).mtimeMs < Date.now() - 86400_000) await rm(path, REMOVE);
  }
}
