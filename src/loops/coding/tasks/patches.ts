import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { git, resolveRef } from "../../../core/git.ts";
import { HttpError } from "../../../core/util.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { changeBase } from "../branch/code-branch.ts";
import { remoteOf } from "../branch/delegation-remote.ts";
import { runUser } from "../../../kernel/agent/run/runs.ts";
import { leavesTree, workDirOf } from "../branch/workspaces.ts";
import { taskLabel, workState, getTask, gitDirOf, listCheckpoints, tipRef, headsAt } from "./store.ts";

// ---- diffs ----------------------------------------------------------------------------------------

/** `from` / `to`: the revisions the patch goes between (“恢复成改动前” restores a file to `from`; VS Code shows both sides). */
/** `at`: a checkout whose HEAD is `to` (an editor shows its files as the new side); none when the branch is not checked out. */
export type Patch = { space: string; patch: string; label?: string; from?: string; to?: string; at?: string };

/** The work's own worktree or any other of the repository where `tip` is what is checked out. */
function checkoutAt(dir: string, wt: WorktreeRef, tip: string): string | undefined {
  const list = git(dir, ["worktree", "list", "--porcelain"]).stdout.split(/\n\s*\n/).map((block) => ({ path: /^worktree (.+)$/m.exec(block)?.[1], head: /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1] }));
  const at = list.filter((w) => w.path && w.head === tip);
  return (at.find((w) => w.path === wt.path) ?? at[0])?.path;
}

/** Where an editor finds the files a change ends at: the work's own workspace, or another checkout of that commit. */
export function checkoutOf(dir: string, wt: WorktreeRef, to: string): string | undefined {
  const here = existsSync(wt.path);
  if (to === WORKTREE) return here ? workDirOf(wt) : undefined;
  return here && git(wt.path, ["rev-parse", "HEAD"]).stdout.trim() === to ? workDirOf(wt) : checkoutAt(dir, wt, to);
}

/** One task's change: its commits (one diff when they follow each other, else one per commit). */
function taskPatch(dir: string, shas: string[]): string {
  if (!shas.length) return "";
  const first = shas[0];
  const last = shas.at(-1)!;
  const span = git(dir, ["rev-list", "--count", `${first}^..${last}`]);
  if (span.ok && Number(span.stdout.trim()) === shas.length) return git(dir, ["diff", "--no-color", `${first}^`, last]).stdout;
  return shas.map((s) => git(dir, ["show", "--no-color", "--format=", s]).stdout).join("\n");
}

/** `to` of a patch whose right side is the workspace's files as they are (uncommitted edits included), and the `rev` fileAt reads them by. */
export const WORKTREE = "worktree";

/**
 * A workspace against a commit with what is not committed counted in (new files too), or null when
 * everything is committed. Taken through a copy of the index, so the workspace's own index — and
 * whoever is committing in it — is left alone.
 */
function looseDiff(path: string, from: string): string | null {
  if (!git(path, ["status", "--porcelain"]).stdout.trim()) return null;
  const gitDir = git(path, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  if (!gitDir) return null;
  const index = join(gitDir, `omem-view-index-${process.pid}`);
  try {
    if (existsSync(join(gitDir, "index"))) copyFileSync(join(gitDir, "index"), index);
    const env = { GIT_INDEX_FILE: index };
    if (!git(path, ["add", "-A"], undefined, env).ok) return null;
    const d = git(path, ["diff", "--cached", "--no-color", from], undefined, env);
    return d.ok ? d.stdout : null;
  } finally {
    rmSync(index, { force: true });
    rmSync(`${index}.lock`, { force: true });
  }
}

/**
 * The change a viewer asked for: some tasks, the stretch between two checkpoints, or everything
 * after the checkpoint they last looked at (`since: "viewed"`). Checkpoint 0 is the start.
 * `base`: the whole branch against another one (`origin/main`, fetched first), from where they part:
 * for reviewing everything the branch will bring, not only this work's rounds.
 * `work`: everything the work changed as it stands now — its commits and what sits uncommitted in
 * its workspace (a round still coding, an outside Agent that has not handed in) — for any delegation
 * or branch review, task-driven or not.
 */
export async function workPatches(app: App, rootId: string, worktrees: WorktreeRef[], sel: { tasks?: number[]; from?: number; to?: number; since?: "viewed"; base?: string; work?: boolean; userId: string }): Promise<Patch[]> {
  const out: Patch[] = [];
  if (sel.work) {
    for (const wt of worktrees) {
      const dir = await gitDirOf(app, wt);
      if (!dir) continue;
      // A branch review: the branch against where it left its base.
      if (wt.tip) {
        const patch = git(dir, ["diff", "--no-color", wt.base, wt.tip]).stdout;
        if (patch.trim()) out.push({ space: wt.space, patch, from: wt.base, to: wt.tip });
        continue;
      }
      const here = existsSync(wt.path);
      const tip = git(dir, ["rev-parse", "--verify", "--quiet", `${tipRef(wt)}^{commit}`]).stdout.trim();
      if (!tip) continue;
      const from = wt.commits ? changeBase(dir, wt, tip) : tip;
      const loose = here ? looseDiff(wt.path, from) : null;
      const patch = loose ?? git(dir, ["diff", "--no-color", from, tip]).stdout;
      if (patch.trim()) out.push({ space: wt.space, patch, from, to: loose === null ? tip : WORKTREE, at: here ? workDirOf(wt) : checkoutAt(dir, wt, tip) });
    }
    return out;
  }
  if (sel.base) {
    const lastHeads = await headsAt(app, rootId, worktrees, (await listCheckpoints(app, rootId)).at(-1)?.seq ?? 0);
    for (const wt of worktrees) {
      const dir = await gitDirOf(app, wt);
      if (!dir) continue;
      const remote = await remoteOf(app, rootId);
      // On the initiator's own login only for the initiator: anyone else reads what is here.
      if (sel.base.startsWith("origin/") && (!remote.own || sel.userId === await runUser(app, rootId))) await remote.fetch(dir, sel.base, 60_000);
      const base = resolveRef(dir, sel.base);
      if (!base) throw new HttpError(400, `${wt.space} 里没有分支 ${sel.base}`);
      const own = wt.branch ? git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}^{commit}`]).stdout.trim() : "";
      const tip = own || lastHeads[wt.space];
      const from = tip ? git(dir, ["merge-base", base.commit, tip]).stdout.trim() : "";
      if (!from) throw new HttpError(400, `${wt.space} 的工作分支和 ${sel.base} 没有共同的提交`);
      const patch = git(dir, ["diff", "--no-color", from, tip]).stdout;
      if (patch.trim()) out.push({ space: wt.space, patch, from, to: tip, at: checkoutAt(dir, wt, tip) });
    }
    return out;
  }
  if (sel.tasks?.length) {
    for (const seq of sel.tasks) {
      const t = await getTask(app, rootId, seq);
      for (const wt of worktrees) {
        const dir = await gitDirOf(app, wt);
        const shas = t.commits[wt.space] ?? [];
        const patch = dir ? taskPatch(dir, shas) : "";
        const from = dir && shas.length ? git(dir, ["rev-parse", `${shas[0]}^`]).stdout.trim() : "";
        if (patch.trim()) out.push({ space: wt.space, patch, label: `${taskLabel(seq)} ${t.title}`, ...(from ? { from, to: shas.at(-1)! } : {}) });
      }
    }
    return out;
  }
  const last = (await listCheckpoints(app, rootId)).at(-1)?.seq ?? 0;
  const from = sel.since === "viewed" ? (await workState(app, rootId)).viewed?.[sel.userId] ?? 0 : sel.from ?? 0;
  const to = sel.to ?? last;
  const b = await headsAt(app, rootId, worktrees, to);
  const a = await headsAt(app, rootId, worktrees, from, b);
  for (const wt of worktrees) {
    const dir = await gitDirOf(app, wt);
    if (!dir || !a[wt.space] || !b[wt.space] || a[wt.space] === b[wt.space]) continue;
    const patch = git(dir, ["diff", "--no-color", a[wt.space], b[wt.space]]).stdout;
    if (patch.trim()) out.push({ space: wt.space, patch, from: a[wt.space], to: b[wt.space] });
  }
  return out;
}

/**
 * A file as it was at a commit of one of the work's repositories (VS Code shows both sides of a task's
 * change from these). Missing at that commit: null. `rev` WORKTREE: the file in the work's workspace now.
 */
export async function fileAt(app: App, worktrees: WorktreeRef[], space: string, path: string, rev: string): Promise<Buffer | null> {
  const wt = worktrees.find((w) => w.space === space);
  const dir = wt && await gitDirOf(app, wt);
  if (!dir) throw new HttpError(404, `这次交办没有改 ${space}`);
  if (rev === WORKTREE) {
    if (!existsSync(wt.path)) throw new HttpError(409, "这次交办的工作区已经释放了");
    if (path.split("/").includes("..") || path.startsWith("/") || isAbsolute(path) || /(^|\/)\.git(\/|$)/.test(path)) throw new HttpError(400, "文件路径不对");
    const top = git(wt.path, ["rev-parse", "--show-toplevel"]).stdout.trim() || workDirOf(wt);
    const file = join(top, path);
    if (!existsSync(file) || !statSync(file).isFile()) return null;
    return leavesTree(top, file) ? null : readFileSync(file);
  }
  if (!/^[0-9a-f]{7,64}$/.test(rev) || git(dir, ["cat-file", "-t", rev]).stdout.trim() !== "commit") throw new HttpError(400, `${rev} 不是这个仓库里的提交`);
  if (path.split("/").includes("..") || path.startsWith("/")) throw new HttpError(400, "文件路径不对");
  const shown = spawnSync("git", ["show", `${rev}:${path}`], { cwd: dir, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return shown.status === 0 ? shown.stdout : null;
}
