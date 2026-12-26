import { randomUUID } from "node:crypto";
import { mkdir, opendir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { one, run, dbTurn } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { gitAsync } from "../../../core/git.ts";
import { HttpError } from "../../../core/util.ts";
import { addRunEvent, getRun, setRunOutput } from "../run/runs.ts";
import { workDirOf } from "../../../loops/coding/branch/workspaces.ts";
import { runGitHookScript } from "./run-git-hook.ts";

export type GitExchange = { runId: string; path: string; workspace: string; space: string; branch: string;
  children: Set<ChildProcess>; stopped: boolean; users: number; probe?: boolean; deferred?: boolean; retainedRef?: string; closing?: Promise<void>; importing?: Promise<void> };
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

async function live(app: App, id: string) {
  if ((await getRun(app, id)).status !== "running") throw new HttpError(401, "这是之前一次运行的凭据，运行已结束");
}

function activeExchanges(app: App) {
  let active = exchanges.get(app);
  if (!active) {
    exchanges.set(app, active = new Map());
    app.events.on("event", event => {
      if (event.type === "run" && ["done", "failed", "cancelled"].includes(event.status))
        void dbTurn(() => closeRunGit(app, event.runId)).catch(error => console.error("Git 交换仓库清理失败", error));
    });
  }
  return active;
}

/** Resolve the same bound workspace for backend selection, exchange opening and restart cleanup. */
export async function runGitWorktrees(app: App, runId: string) {
  const { worktreesOf } = await import("../../../loops/coding/code.ts");
  const run = await getRun(app, runId);
  const worktrees = await worktreesOf(app, runId);
  return worktrees.length ? worktrees : await worktreesOf(app, String(run.input.codeRunId ?? run.input.helperOf ?? run.input.continueFrom ?? runId));
}

/** Opened explicitly by a backend integration; does not change backend selection or prompts. */
export async function openRunGit(app: App, runId: string, options: { probe?: boolean; deferred?: boolean; readOnly?: boolean } = {}): Promise<GitExchange> {
  const { probe = false, deferred = false, readOnly = false } = options;
  if (!app.config.agents.cloudTools.git) throw new HttpError(404, "Git 端点未开启");
  await live(app, runId);
  const active = activeExchanges(app);
  const existing = active.get(runId);
  if (existing) return existing;
  const opening = dbTurn(async () => {
    const run = await getRun(app, runId);
    const trees = await runGitWorktrees(app, runId);
    if (!probe && trees.length !== 1) throw new HttpError(409, "Git 交换端点需要本次运行绑定一个仓库工作区");
    const wt = trees[0];
    const workspace = probe ? join(root(app), `${runId}-probe`) : workDirOf(wt);
    const branch = probe ? "probe/roundtrip" : readOnly ? wt.branch || wt.ref! : wt.branch;
    if (!branch || branch === BASE) throw new HttpError(409, "工作分支未准备好或与交换基线重名");
    const path = join(root(app), `${runId}.git`);
    const exists = !probe && await stat(path).then(() => true, () => false);
    try {
      if (probe) {
        await mkdir(workspace, { recursive: true, mode: 0o700 });
        await exchangeGit(workspace, ["-c", "init.templateDir=", "init", "-b", branch]);
        await exchangeGit(workspace, ["-c", "core.hooksPath=", "-c", "user.name=omem-probe", "-c", "user.email=probe@example.com", "commit", "--allow-empty", "-m", "Git 往返探测基线"]);
      }
      await exchangeGit(workspace, ["check-ref-format", `refs/heads/${branch}`]);
      const head = readOnly && wt.tip ? wt.tip : await exchangeGit(workspace, ["rev-parse", "HEAD"]);
      const base = probe ? head : await exchangeGit(workspace, ["rev-parse", "--verify", `${wt.diffBase ?? wt.base}^{commit}`]);
      const exchange: GitExchange = { runId, path, workspace, branch, space: probe ? run.spaceId ?? "personal" : wt.space, probe, deferred, users: 0, children: new Set(), stopped: false };
      await mkdir(root(app), { recursive: true, mode: 0o700 });
      // Reattach an existing exchange after a restart without replacing its cloud commits.
      if (!exists) {
        // No template hooks, remotes, tags or other workspace refs are copied.
        await exchangeGit(root(app), ["-c", "init.templateDir=", "init", "--bare", path]);
        await exchangeGit(workspace, ["-c", "push.followTags=false", "push", "--no-verify", path, `${head}:refs/heads/${branch}`, `${base}:refs/heads/${BASE}`]);
      }
      for (const [key, value] of Object.entries({ "receive.maxInputSize": String(app.config.agents.cloudTools.gitMaxInputMB * 1024 * 1024),
        "receive.denyDeletes": "true", "receive.denyNonFastForwards": "true", "http.receivepack": "true", "core.hooksPath": join(path, "hooks") }))
        await exchangeGit(path, ["config", key, value]);
      await exchangeGit(path, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
      await mkdir(join(path, "hooks"), { recursive: true });
      await writeFile(join(path, "hooks", "pre-receive.mjs"), runGitHookScript);
      const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
      await writeFile(join(path, "hooks", "pre-receive"), "#!/bin/sh\nexec " + quote(process.execPath.replace(/\\/g, "/")) +
        " " + quote(join(path, "hooks", "pre-receive.mjs").replace(/\\/g, "/")) + " " + quote(`refs/heads/${branch}`) + "\n", { mode: 0o755 });
      await live(app, runId);
      await exchangeOutput(app, exchange, { status: "open" });
      return exchange;
    } catch (error) {
      if (!exists) await rm(path, REMOVE);
      if (probe) await rm(workspace, REMOVE);
      throw error;
    }
  });
  active.set(runId, opening);
  void opening.catch(() => { if (active.get(runId) === opening) active.delete(runId); });
  return opening;
}

export async function runGitExchange(app: App, runId: string) {
  const opening = exchanges.get(app)?.get(runId);
  if (!opening) throw new HttpError(404, "本次运行未开放 Git 交换仓库");
  return opening;
}

export async function gitRunEvent(app: App, id: string, title: string, status: string, output?: string) {
  await addRunEvent(app, id, "tool", { id: randomUUID(), kind: "git", via: "git-http", title, status, ...(output ? { output } : {}) });
}

async function exchangeOutput(app: App, exchange: GitExchange, patch: { status: string; import?: { status: string; head?: string; commits?: number; reason?: string; ref?: string } }) {
  if (exchange.probe) return;
  await setRunOutput(app, exchange.runId, { gitExchange: { ...((await getRun(app, exchange.runId)).output.gitExchange as object),
    branch: exchange.branch, endpoint: `/api/runs/${exchange.runId}/git`, deferred: exchange.deferred, ...patch } });
}

/** Import only a fast-forward into the checkout (pooled workspaces may have a detached HEAD). */
export async function importRunGit(app: App, exchange: GitExchange) {
  if (exchange.importing) { await exchange.importing; return importRunGit(app, exchange); }
  const importing = dbTurn(async () => {
    try {
      if (exchange.stopped) return;
      const { workspace, branch, path } = exchange;
      const ref = `refs/heads/omem-cloud/${exchange.runId}`;
      await exchangeGit(workspace, ["fetch", "--no-tags", path, `+refs/heads/${branch}:${ref}`]);
      exchange.retainedRef = ref;
      const after = await exchangeGit(workspace, ["rev-parse", ref]);
      const current = await exchangeGit(workspace, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
      if (current && current !== branch) throw new Error("工作区已切换分支，保留工作区");
      if (await exchangeGit(workspace, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("工作区有未提交的改动，保留工作区");
      const before = await exchangeGit(workspace, ["rev-parse", "HEAD"]);
      if (before === after) {
        await exchangeGit(workspace, ["update-ref", "-d", ref]);
        exchange.retainedRef = undefined;
        const previous = (await getRun(app, exchange.runId)).output.gitExchange as { import?: { status: string } } | undefined;
        if (previous?.import?.status !== "imported") await exchangeOutput(app, exchange, { status: "open", import: { status: "unchanged", head: after, commits: 0 } });
        return;
      }
      const ff = await gitAsync(workspace, ["merge-base", "--is-ancestor", before, after]);
      if (!ff.ok) throw new Error("工作区不能快进，保留工作区");
      const count = await exchangeGit(workspace, ["rev-list", "--count", `${before}..${after}`]);
      if (await exchangeGit(workspace, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("工作区有未提交的改动，保留工作区");
      await exchangeGit(workspace, ["merge", "--ff-only", after]);
      await exchangeGit(workspace, ["update-ref", "-d", ref]);
      exchange.retainedRef = undefined;
      const previous = (await getRun(app, exchange.runId)).output.gitExchange as { import?: { status: string; commits?: number } } | undefined;
      const earlier = previous?.import?.status === "imported" ? previous.import.commits ?? 0 : 0;
      await exchangeOutput(app, exchange, { status: "open", import: { status: "imported", head: after, commits: earlier + Number(count) } });
      await gitRunEvent(app, exchange.runId, `云端推回 ${count} 个提交`, "completed");
    } catch (error) {
      if (!exchange.stopped) {
        const reason = (error as Error).message.replace(/oct_[\w-]+/g, "[云端凭据]").slice(0, 500);
        await exchangeOutput(app, exchange, { status: "open", import: { status: "retained", reason, ref: exchange.retainedRef } });
        await gitRunEvent(app, exchange.runId, "云端提交未导回工作区", "failed", reason + (exchange.retainedRef ? `；提交保留在 ${exchange.retainedRef}` : "；保留交换仓库"));
      }
    }
  });
  exchange.importing = importing;
  try { await importing; } finally { exchange.importing = undefined; }
}

export async function closeRunGit(app: App, runId: string, preserve = false) {
  const active = exchanges.get(app);
  const opening = active?.get(runId);
  if (!opening) return;
  const exchange = await opening.catch(() => undefined);
  if (exchange) {
    exchange.closing ??= dbTurn(async () => {
      await Promise.all([...exchange.children].map(async child => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const stopped = once(child, "close").catch(() => {});
        child.kill();
        await stopped;
      }));
      await exchange.importing;
      if (!preserve && exchange.deferred && !exchange.probe) await importRunGit(app, exchange);
      exchange.stopped = true;
      const state = (await getRun(app, runId)).output.gitExchange as Record<string, unknown> | undefined;
      // A failed fetch leaves the bare repository as the only copy of the cloud commits.
      const keep = preserve || (state?.import as { status?: string } | undefined)?.status === "retained" && !exchange.retainedRef;
      if (!keep) await rm(exchange.path, REMOVE);
      await exchangeOutput(app, exchange, { status: preserve ? "held" : keep ? "retained" : "closed" });
      if (exchange.probe) await rm(exchange.workspace, REMOVE);
    });
    await exchange.closing;
  }
  if (active?.get(runId) === opening) active.delete(runId);
}

export async function closeAllRunGit(app: App, preserveRunning = false) {
  for (const id of exchanges.get(app)?.keys() ?? []) await closeRunGit(app, id, preserveRunning && ["running", "queued"].includes((await getRun(app, id)).status));
}

/** Read just the exchange directory asynchronously; no scan of runs or run_events. */
export async function cleanStaleRunGit(app: App) {
  await mkdir(root(app), { recursive: true, mode: 0o700 });
  const entries = await opendir(root(app));
  for await (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".git")) continue;
    const path = join(root(app), entry.name);
    const id = entry.name.slice(0, -4);
    if (exchanges.get(app)?.has(id)) continue;
    const state = await one<{ kind: string; status: string; output: string }>(app.db, "select kind,status,output from runs where id=?", id);
    if (state?.kind === "probe") {
      await rm(path, REMOVE);
      await rm(join(root(app), `${id}-probe`), REMOVE);
      if (["running", "queued"].includes(state.status)) {
        await run(app.db, "update runs set status='failed',error=?,finished_at=? where id=?", "重启中断 Git 探测，请重新探测", new Date().toISOString(), id);
        await app.emit({ type: "run", runId: id, status: "failed" });
      }
      continue;
    }
    const saved = state && JSON.parse(state.output).gitExchange as { branch: string; deferred?: boolean; status: string } | undefined;
    if (state && ["queued", "running"].includes(state.status) && saved) {
      const trees = await runGitWorktrees(app, id);
      if (trees.length === 1) activeExchanges(app).set(id, Promise.resolve({ runId: id, path, workspace: workDirOf(trees[0]),
        branch: saved.branch, space: trees[0].space, deferred: saved.deferred, users: 0, children: new Set(), stopped: false }));
      continue;
    }
    if (state && (["queued", "running"].includes(state.status) || saved?.status === "retained")) continue;
    if ((await stat(path)).mtimeMs < Date.now() - 86400_000) await rm(path, REMOVE);
  }
}
