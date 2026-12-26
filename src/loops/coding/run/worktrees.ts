import { seqMap } from "../../../core/seq.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { defaultBaseRef, git, isGitRepo, resolveRef } from "../../../core/git.ts";
import { businessOf, childSpaces, findSpace, getSpace, type Space } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import type { ReviewMetrics } from "../review/review.ts";
import { getRun, type Run } from "../../../kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { addTree, leaseWorkspace, releaseWorkspace } from "../branch/workspaces.ts";
import { changeBase, withDiffBase } from "../branch/code-branch.ts";
import { gentle, remoteOf } from "../branch/delegation-remote.ts";
import { isSourceFile } from "../../../context/sources/chunk.ts";
import { getItem } from "../../../context/items/store.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import type { Check } from "./checks.ts";

/** `base`: on a work branch, the commit the diff was taken from (changeBase). */
export type RepoResult = { space: string; diffStat: string; diffBytes: number; check: Check | null; ignored?: IgnoredFiles[]; base?: string };
/** Files of the change that .gitignore covers, by the pattern that covers them. */
export type IgnoredFiles = { pattern: string; files: number; example: string };

/** The run's worktrees, including runs from before multi-repository delegation. */
export async function worktreesOf(app: App, runId: string): Promise<WorktreeRef[]> {
  const r = await getRun(app, runId);
  const out = r.output as { worktrees?: WorktreeRef[]; worktree?: string; branch?: string; base?: string };
  if (out.worktrees) return seqMap(out.worktrees, (w) => withDiffBase(app, String(r.input.continueFrom ?? r.id), w));
  return out.worktree && r.spaceId ? [{ space: r.spaceId, path: out.worktree, branch: out.branch ?? "", base: out.base ?? "" }] : [];
}

/**
 * Where a delegation or branch review lives: the space asked for, else the business the work is for
 * (the space of its item's requirement tree, else the item's own space), so that space's runs list
 * shows it; else the first repository's. A repository under a business space files its work there.
 */
export async function homeSpace(app: App, space: string | undefined, itemId: string | undefined, repos: string[]) {
  if (space) return businessOf(app, space);
  if (!itemId) return businessOf(app, repos[0]);
  const tree = await one<{ space_id: string }>(app.db, "select n.space_id from item_materials m join req_nodes n on n.id = m.ref where m.item_id = ? and m.kind = 'req' and n.status = 'active' order by m.id limit 1", itemId);
  return tree?.space_id ?? (await getItem(app, itemId)).spaceId;
}

/** Repository spaces a delegation changes: each one must be a Git repository. */
export async function codeRepos(app: App, spaceId: string, repos?: string[]): Promise<Space[]> {
  const ids = [...new Set(repos?.length ? repos : [spaceId])];
  return seqMap(ids, async (id) => {
    let s = await getSpace(app, id);
    // A business space names its repository when it has just one; with several, which one has to be said.
    if (!s.rootPath) {
      const kids = await childSpaces(app, s.id);
      if (kids.length === 1) s = kids[0];
      else if (kids.length) throw new HttpError(400, `空间 ${id} 下有 ${kids.length} 个仓库（${kids.map((k) => `${k.id}：${k.name}`).join("、")}），说明要改哪个`);
    }
    if (!s.rootPath || !isGitRepo(s.rootPath)) throw new HttpError(400, `空间 ${id} 没有关联 Git 仓库，不能交办编码`);
    return s;
  });
}

/** Rounds share their working trees, but each keeps the diff its reviewers saw. */
export const patchDir = (app: App, runId: string) => join(app.runsDir, runId, "patches");

/**
 * Check out an existing branch for review: a detached worktree at the branch tip whose HEAD is
 * moved back to where it left the base (`reset --soft`), so its changes are staged against HEAD
 * like a delegation's and the diff, metrics, index and file views work unchanged.
 */
export async function checkoutBranch(app: App, repo: Space, runId: string, target: { branch: string; base?: string } | undefined, path: string, fetch: boolean, log: (text: string) => void): Promise<WorktreeRef> {
  if (!target?.branch) throw new HttpError(400, `没有指定 ${repo.id} 要评审的分支`);
  const root = repo.rootPath!;
  const baseRef = target.base || defaultBaseRef(root);
  if (!baseRef) throw new HttpError(400, `${repo.id} 找不到默认分支（main / master），请指定基线分支`);
  if (fetch) {
    const remote = gentle(await remoteOf(app, runId), log);
    for (const name of new Set([target.branch, baseRef])) await remote.fetch(root, name);
  }
  const tip = resolveRef(root, target.branch);
  if (!tip) throw new HttpError(404, `${repo.id} 里没有分支 ${target.branch}`);
  const baseTip = resolveRef(root, baseRef);
  if (!baseTip) throw new HttpError(404, `${repo.id} 里没有基线 ${baseRef}`);
  const mb = git(root, ["merge-base", baseTip.commit, tip.commit]);
  if (!mb.ok) throw new HttpError(400, `${target.branch} 和 ${baseRef} 没有共同的提交`);
  const base = mb.stdout.trim();
  const slot = (await addWorktree(app, repo, runId, path, tip.commit, log))?.path;
  const reset = git(path, ["reset", "-q", "--soft", base]);
  if (!reset.ok) throw new Error(`在 ${repo.id} 准备评审工作区失败：${reset.stderr}`);
  return { space: repo.id, path, branch: "", base, ref: target.branch, tip: tip.commit, baseRef, ...(slot ? { slot } : {}) };
}

/** A worktree for reviewing a branch at `path`, detached at `commit`: a lent slot (returned) or a new one. */
export async function addWorktree(app: App, repo: Space, runId: string, path: string, commit: string, log: (text: string) => void): Promise<{ path: string } | undefined> {
  const slot = await leaseWorkspace(app, repo, runId, path, log);
  if (slot) {
    const moved = git(slot.path, ["checkout", "-q", "--detach", commit]);
    if (moved.ok) return slot;
    releaseWorkspace(runId, { path, slot: slot.path });
    log(`工作区 ${slot.path} 没能切到 ${commit.slice(0, 8)}，改为新建工作区：${moved.stderr.trim().slice(0, 300)}`);
  }
  const r = await addTree(app, repo.rootPath!, runId, path, commit);
  if (!r.ok) throw new Error(`在 ${repo.id} 创建工作区失败：${r.stderr}`);
  return undefined;
}

/** What the reviewers read in place of a coding Agent's summary: the branch and its commits. */
export function branchSummary(worktrees: WorktreeRef[]) {
  return worktrees.map((wt) => {
    const log = git(wt.path, ["log", "--no-color", "--format=- %h %an %ad %s", "--date=short", "-n", "60", `${wt.base}..${wt.tip}`]).stdout.trim();
    return `${worktrees.length > 1 ? `### ${wt.space}\n\n` : ""}这是对已有分支的评审，没有编码这一步：${wt.space} 的分支 ${wt.ref}（${wt.tip!.slice(0, 8)}）相对 ${wt.baseRef}，从分叉点 ${wt.base.slice(0, 8)} 起的改动。工作区的文件就是分支最新的代码；为了让改动显示成 diff，HEAD 特意放在分叉点、分支的改动暂存着（\`git diff --cached\` 能看到），这是正常的检出状态，不要在结论或修改单里要求“确认分支”或“切到正确的提交”。\n\n提交：\n${log || "（没有提交）"}`;
  }).join("\n\n");
}

/** What a worktree's change is measured as: a work branch against where it starts, an older delegation's staged change against HEAD. */
export function changeRange(wt: WorktreeRef) {
  return wt.commits ? [changeBase(wt.path, wt), "HEAD"] : ["--cached", "HEAD"];
}

/**
 * Files the change adds although the repository ignores them: generated code, dependencies or build
 * output someone forced in with `git add -f`. A fresh checkout regenerates them, so they drift.
 */
export function ignoredAdded(wt: WorktreeRef): IgnoredFiles[] {
  const added = git(wt.path, ["diff", "--name-only", "--diff-filter=A", "-z", ...changeRange(wt)]).stdout;
  if (!added) return [];
  // -v gives source, line, pattern and path per file; a `!` pattern is a match that keeps the file.
  const f = git(wt.path, ["check-ignore", "-v", "--no-index", "--stdin", "-z"], added).stdout.split("\0");
  const by = new Map<string, IgnoredFiles>();
  for (let i = 0; i + 3 < f.length; i += 4) {
    if (f[i + 2].startsWith("!")) continue;
    const g = by.get(f[i + 2]) ?? { pattern: f[i + 2], files: 0, example: f[i + 3] };
    g.files++;
    by.set(g.pattern, g);
  }
  return [...by.values()];
}

/** The ignored files of each repository as a list: the pattern, how many, one of them. */
export function ignoredText(repos: { space: string; ignored?: IgnoredFiles[] }[]) {
  const multi = repos.length > 1;
  return repos.flatMap((r) => (r.ignored ?? []).map((g) => `- ${multi ? `${r.space}：` : ""}\`.gitignore\` 的 \`${g.pattern}\`：${g.files} 个文件（如 \`${g.example}\`）`)).join("\n");
}

/** What review tiers are chosen by: the size and place of the change, whether checks passed. */
export async function reviewMetrics(worktrees: WorktreeRef[], results: RepoResult[], task: string, app?: App): Promise<ReviewMetrics> {
  let lines = 0;
  let codeLines = 0;
  const paths: string[] = [];
  for (const [i, r] of results.entries()) {
    if (!r.diffBytes) continue;
    for (const row of git(worktrees[i].path, ["diff", "--numstat", ...changeRange(worktrees[i])]).stdout.split("\n")) {
      const [add, del, file] = row.split("\t");
      if (!file) continue;
      const n = (Number(add) || 0) + (Number(del) || 0);
      lines += n;
      if (isSourceFile(file)) codeLines += n;
      paths.push(results.length > 1 ? `${r.space}/${file}` : file);
    }
  }
  return {
    "change.lines": lines,
    "change.codeLines": codeLines,
    "change.files": paths.length,
    "change.repos": results.filter((r) => r.diffBytes).length,
    "change.paths": paths,
    "change.checksPassed": results.every((r) => !r.check || r.check.code === 0),
    // The modules' facts over the spaces of the repositories changed here (the design module's: one names a design spec, so the interface check may join).
    ...(app ? Object.fromEntries(await seqMap(extensions("reviewFacts"), async (f) => [f.key, await f.compute(app, results.flatMap((r, i) => (r.diffBytes && worktrees[i] ? [worktrees[i].space] : [])))])) : {}),
    "task.text": task,
  };
}

/** Each repository's patch file; runs from before multi-repository delegation have one changes.patch. */
export async function patchFiles(app: App, runId: string): Promise<{ space: string; file: string }[]> {
  const r = await getRun(app, runId);
  const legacy = join(app.runsDir, runId, "changes.patch");
  if (existsSync(legacy)) return r.spaceId ? [{ space: r.spaceId, file: legacy }] : [];
  const repos = (r.output as { repos?: RepoResult[] }).repos ?? [];
  // Older continuations only wrote patches under the first round. Never mix rounds within a set.
  const own = patchDir(app, runId);
  const dir = !r.output.patchesByRound && typeof r.input.continueFrom === "string" && !existsSync(own) ? patchDir(app, r.input.continueFrom) : own;
  return repos.map(({ space }) => ({ space, file: join(dir, `${space}.patch`) })).filter((x) => existsSync(x.file));
}

export async function codePatches(app: App, runId: string, opts: { storedOnly?: boolean } = {}): Promise<{ space: string; patch: string }[]> {
  // Background Git observations read immutable application evidence, never recompute a live diff.
  if (opts.storedOnly) return (await patchFiles(app, runId)).map((p) => ({ space: p.space, patch: readFileSync(p.file, "utf8") })).filter((p) => p.patch.trim());
  return (await codeDiffView(app, runId)).patches;
}

/**
 * A round's patches and diff stat as the run page and reviewers see them. Rounds on a reused
 * branch from before `diffBase` (code-branch.ts withDiffBase) saved a diff from the branch's old
 * local commit, so everything the sync pulled from origin showed as theirs: when the round's end
 * commit is known (its check or checkpoint), the diff is taken again from the corrected base.
 * Nothing is written back.
 */
export async function codeDiffView(app: App, runId: string): Promise<{ output: Run["output"]; patches: { space: string; patch: string }[] }> {
  const run = await getRun(app, runId);
  const patches = (await patchFiles(app, runId))
    .map((p) => ({ space: p.space, patch: readFileSync(p.file, "utf8") }))
    .filter((p) => p.patch.trim());
  const repos = (run.output as { repos?: RepoResult[] }).repos;
  if (run.kind !== "code" || !repos?.some((r) => !r.base)) return { output: run.output, patches };
  const first = String(run.input.continueFrom ?? run.id);
  const worktrees = await worktreesOf(app, first);
  const cp = (await all<{ heads: string }>(app.db, "select heads from code_checkpoints where work_id = ? and by = ? order by seq desc limit 1", first, runId))[0];
  const heads = cp ? (JSON.parse(cp.heads) as Record<string, string>) : {};
  let changed = false;
  const fixed = await seqMap(repos, async (r) => {
    const wt = worktrees.find((w) => w.space === r.space);
    const to = r.check?.commit ?? heads[r.space];
    if (r.base || !wt?.commits || !wt.diffBase || !to) return r;
    const dir = existsSync(wt.path) ? wt.path : (await findSpace(app, wt.space))?.rootPath;
    const from = dir ? changeBase(dir, wt, to) : null;
    if (!dir || !from || from === (wt.start ?? wt.base)) return r;
    const diff = git(dir, ["diff", "--no-color", from, to]);
    if (!diff.ok) return r;
    changed = true;
    const i = patches.findIndex((p) => p.space === r.space);
    if (i >= 0) patches.splice(i, 1);
    if (diff.stdout.trim()) patches.push({ space: r.space, patch: diff.stdout });
    return { ...r, base: from, diffStat: git(dir, ["diff", "--stat", from, to]).stdout.trim(), diffBytes: diff.stdout.length };
  });
  if (!changed) return { output: run.output, patches };
  const multi = fixed.length > 1;
  return {
    output: { ...run.output, repos: fixed, diffStat: fixed.filter((r) => r.diffStat).map((r) => (multi ? `[${r.space}]\n${r.diffStat}` : r.diffStat)).join("\n\n"), diffBytes: fixed.reduce((n, r) => n + r.diffBytes, 0) },
    patches,
  };
}
