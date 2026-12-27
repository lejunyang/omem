import { seqSome } from "../../../core/seq.ts";
import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { git, gitAsync, resolveRef } from "../../../core/git.ts";
import { findSpace, type Space } from "../../../core/spaces.ts";
import { HttpError, json } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { hasSyncStash, syncInProgress } from "./code-sync.ts";
import type { Remote } from "./delegation-remote.ts";
import type { WorktreeRef } from "./worktree-index.ts";
import { addTree, guardResumedTree, leaseWorkspace, workDirOf } from "./workspaces.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";

const ID = ["-c", "user.name=omem", "-c", "user.email=omem@localhost"];
export const identity = (path: string) => (git(path, ["config", "user.email"]).stdout.trim() ? [] : ID);
export const head = (path: string) => git(path, ["rev-parse", "HEAD"]).stdout.trim();
export const tipOf = (root: string, branch: string) => git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]).stdout.trim() || null;
export const ancestor = (dir: string, a: string, b: string) => git(dir, ["merge-base", "--is-ancestor", a, b]).ok;
export const same = (a: string, b: string) => {
  const n = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return n(a) === n(b);
};

export const isBranchWork = (wts: WorktreeRef[]) => wts.some((w) => w.commits);

/** A pooled checkout can be rebuilt from its local work branch after the lease ends. */
export async function canReborrowWorkspace(app: App, wt: WorktreeRef) {
  if (!wt.commits || !wt.slot || wt.inPlace) return false;
  const root = (await findSpace(app, wt.space))?.rootPath;
  return !!root && !!tipOf(root, wt.branch);
}

/** Where `branch` is checked out among the repository's worktrees, other than `except`; null when nowhere. */
export function checkedOutAt(root: string, branch: string, except?: string): string | null {
  const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
  for (const block of listed.stdout.split("\0\0")) {
    const fields = block.split("\0");
    if (!fields.includes(`branch refs/heads/${branch}`)) continue;
    const path = fields.find((f) => f.startsWith("worktree "))?.slice(9);
    if (path && !(except && same(path, except))) return resolve(path);
  }
  return null;
}

/**
 * The commit the branch's changes at `at` are measured from: where it left the branch it was cut
 * from; on a reused existing branch, the latest commit of its origin copy the work contains
 * (`diffBase`, merge-base for an older `at`); else where the work began.
 */
export function changeBase(dir: string, wt: WorktreeRef, at = "HEAD") {
  if (wt.cutFrom) {
    const baseRef = resolveRef(dir, `refs/remotes/origin/${wt.cutFrom}`) ? `refs/remotes/origin/${wt.cutFrom}` : `refs/heads/${wt.cutFrom}`;
    const mb = git(dir, ["merge-base", at, baseRef]);
    if (mb.ok && ancestor(dir, wt.base, mb.stdout.trim())) return mb.stdout.trim();
  }
  if (wt.diffBase) {
    // A checkpoint from before a later sync does not contain the newer diffBase: the origin commit it
    // did contain is their merge-base.
    const mb = git(dir, ["merge-base", wt.diffBase, at]);
    if (mb.ok && mb.stdout.trim()) return mb.stdout.trim();
  }
  return wt.start ?? wt.base;
}

/** Where a reused branch's comparison starts: the newest commit both it and its origin copy have. */
export function sharedWithOrigin(root: string, branch: string, at: string): string {
  const remote = resolveRef(root, `refs/remotes/origin/${branch}`);
  const mb = remote ? git(root, ["merge-base", at, remote.commit]) : null;
  return mb?.ok && mb.stdout.trim() ? mb.stdout.trim() : at;
}

/**
 * A delegation on a reused branch from before `diffBase` was recorded compared with the commit
 * the branch was at when it was picked, so everything the first sync pulled from origin showed as
 * its change. Its comparison starts where the branch and its origin copy meet now — unless origin
 * already has one of the delegation's coding rounds (it was pushed): then that is not known and
 * the recorded start stays. In memory only; the next round saves it with the worktrees.
 */
export async function withDiffBase(app: App, rootId: string, wt: WorktreeRef): Promise<WorktreeRef> {
  if (!wt.commits || wt.newBranch || wt.cutFrom || wt.diffBase || !wt.targetBranch) return wt;
  const root = (await findSpace(app, wt.space))?.rootPath;
  if (!root || !resolveRef(root, `refs/remotes/origin/${wt.targetBranch}`)) return wt;
  const tip = wt.pending ?? tipOf(root, wt.branch);
  const start = wt.start ?? wt.base;
  if (!tip) return wt;
  const shared = sharedWithOrigin(root, wt.targetBranch, tip);
  if (shared === start || shared === tip || !ancestor(root, start, shared)) return wt;
  const rounds = new Set((await all<{ id: string }>(app.db, "select id from runs where id = ? or json_extract(input, '$.continueFrom') = ?", rootId, rootId)).map((r) => r.id));
  const coded = (await all<{ heads: string; by: string }>(app.db, "select heads, by from code_checkpoints where work_id = ?", rootId))
    .filter((c) => rounds.has(c.by)).map((c) => (JSON.parse(c.heads) as Record<string, string>)[wt.space]).filter(Boolean);
  if (coded.some((h) => ancestor(root, h, shared))) return wt;
  return { ...wt, diffBase: shared };
}

/**
 * Squashing or reverting everything from `from` rewrites or undoes the commits in from..to; they
 * must all be this delegation's. Refused, so the owner reverts by task instead, when some are on
 * origin already (the branch was pushed, or a sync took in commits after the comparison base), or
 * the branch had them before the delegation began (the owner's commits not yet pushed).
 */
export function assertOwnRange(dir: string, wt: WorktreeRef, from: string, to: string) {
  if (!wt.commits) return;
  const start = wt.start ?? wt.base;
  if (ancestor(dir, start, to) && !ancestor(dir, start, from))
    throw new HttpError(409, `${wt.space} 的这段提交里有交办开始前分支上就有的提交（${start.slice(0, 8)} 及以前，还没推送到 origin），整段压缩或回退会把它们一起撤掉；请按修改项回退`);
  const name = wt.cutFrom ?? wt.targetBranch;
  const remote = name ? resolveRef(dir, `refs/remotes/origin/${name}`) : null;
  if (!remote) return;
  const count = (...args: string[]) => git(dir, ["rev-list", "--count", ...args]).stdout.trim();
  if (count(to, `^${from}`) !== count(to, `^${from}`, `^${remote.commit}`))
    throw new HttpError(409, `${wt.space} 的这段提交里有 origin/${name} 上已有的提交（已推送，或同步进来的公共提交），整段压缩或回退会撤掉它们；请按修改项回退`);
}

export type BranchPlan = { branch: string; base: string; newBranch: boolean; cutFrom?: string; diffBase?: string };

/**
 * The work branch of a new delegation in `repo`: an existing branch (`from`, made local when only
 * origin has it), a new one named `name` (an existing local one is used as it is), or a temporary
 * `omem/<run>` the coding Agent renames. New branches start at the refreshed default branch (local HEAD only without a default).
 */
export async function planBranch(repo: Space, runId: string, opts: { from?: string; name?: string; base?: string }, remote: Remote): Promise<BranchPlan> {
  const root = repo.rootPath!;
  if (opts.base) {
    if (!/^[0-9a-f]{40,64}$/.test(opts.base)) throw new HttpError(400, "起点必须是完整提交");
    const branch = `omem/${runId}`;
    const made = await gitAsync(root, ["branch", branch, opts.base], { timeoutMs: 30_000 });
    if (!made.ok) throw new HttpError(409, `没能从基线建立交办分支：${made.stderr.trim().slice(0, 300)}`);
    return { branch, base: opts.base, newBranch: true };
  }
  const existing = opts.from ?? (opts.name && tipOf(root, opts.name) ? opts.name : undefined);
  if (existing) {
    const start = resolveRef(root, existing);
    if (!start) throw new HttpError(404, `${repo.id} 里没有分支 ${existing}`);
    const name = start.ref.startsWith("refs/heads/") ? start.ref.slice(11) : start.ref.startsWith("refs/remotes/origin/") ? start.ref.slice(20) : null;
    if (!name) throw new HttpError(400, `${existing} 不是分支`);
    if (!tipOf(root, name)) {
      const made = git(root, ["branch", "--track", name, start.ref]);
      if (!made.ok) throw new HttpError(409, `没能建本地分支 ${name}：${made.stderr.trim().slice(0, 300)}`);
    }
    // The local copy may be far behind origin: the comparison starts where the two meet, not at
    // the local tip (the first round's sync pulls origin in and moves it on, code-sync.ts).
    await remote.fetch(root, name);
    const base = tipOf(root, name)!;
    return { branch: name, base, newBranch: false, diffBase: sharedWithOrigin(root, name, base) };
  }
  const name = (opts.name ?? `omem/${runId}`).replace(/^refs\/heads\//, "");
  if (!git(root, ["check-ref-format", `refs/heads/${name}`]).ok) throw new HttpError(400, `分支名不合法：${name}`);
  const baseRef = await remote.defaultBase(root);
  if (baseRef && git(root, ["remote", "get-url", "origin"]).ok) {
    const fetched = await remote.fetch(root, baseRef);
    if (!fetched.ok) throw new HttpError(409, `更新默认分支失败：${fetched.stderr.trim().slice(0, 300)}`);
  }
  const base = (baseRef ? resolveRef(root, baseRef.startsWith("origin/") ? baseRef : `origin/${baseRef}`)?.commit ?? resolveRef(root, baseRef)?.commit : null) ?? head(root);
  if (!base) throw new HttpError(400, `${repo.id} 还没有提交`);
  const made = git(root, ["branch", name, base]);
  if (!made.ok) throw new HttpError(409, `没能建分支 ${name}：${made.stderr.trim().slice(0, 300)}`);
  const cutFrom = baseRef?.replace(/^origin\//, "") ?? (git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || undefined);
  return { branch: name, base, newBranch: true, ...(cutFrom ? { cutFrom } : {}) };
}

/** Only the unnamed branch created by this delegation can be named during coding. */
export function temporaryWorkBranch(wt: Pick<WorktreeRef, "branch" | "newBranch">, first: string, explicit?: string) {
  return !!wt.newBranch && !explicit && wt.branch === `omem/${first}`;
}

/** Reviews may run separately from their coding round, including when retried. */
export async function reviewingRounds(app: App) {
  const reviews = await all<{ input: string; parent_id: string | null }>(app.db, "select input, parent_id from runs where kind = 'review' and status in ('queued','running')");
  return new Set(reviews.map(r => json<{ codeRunId?: string }>(r.input, {}).codeRunId ?? r.parent_id));
}

/**
 * The lease can name any coding round. Protect the workspace while the delegation has coding or
 * review work underway, and keep an outside coder's workspace until confirmation or discard.
 */
export const workspaceIdle = (app: App) => async (id: string) => {
  if (await one(app.db, "select 1 from study_directions where workspace_run_id=?", id)) return false;
  if (await seqSome(extensions("workspaceHolders"), async (holds) => await holds(app, id))) return false; // a module still uses it (a prototype being looked at)
  let rootId = id;
  try {
    const run = await getRun(app, id);
    rootId = String(run.input.continueFrom ?? run.id);
    const root = rootId === id ? run : await getRun(app, rootId);
    if (root.output.activeBranchSync) return false;
    if (root.input.peerCoder && !root.output.appliedAt && !root.output.discardedAt) return false;
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404)) throw error;
  }
  const work = await rounds(app, rootId);
  if (work.some((r) => ["queued", "running"].includes(r.status))) return false;
  return !await one(app.db, `select 1 from runs where kind = 'review' and status in ('queued', 'running')
    and json_extract(input, '$.codeRunId') in (select value from json_each(?)) limit 1`, JSON.stringify(work.map((r) => r.id)));
};

/**
 * The round's worktree of a work branch at `path`: a lent slot when one can be had (taken back
 * from an idle delegation if need be), else a worktree of its own there. Then placed on the branch.
 */
export async function branchWorktree(app: App, repo: Space, runId: string, path: string, wt: WorktreeRef | BranchPlan, log: (text: string) => void, naming?: "tool" | "git"): Promise<{ wt: WorktreeRef; note: string }> {
  const root = repo.rootPath!;
  const ref: WorktreeRef = "space" in wt
    ? { ...wt }
    : { space: repo.id, path, branch: wt.branch, base: wt.base, start: wt.base, targetBranch: wt.branch, commits: true, ...(wt.newBranch ? { newBranch: true } : {}), ...(wt.cutFrom ? { cutFrom: wt.cutFrom } : {}), ...(wt.diffBase ? { diffBase: wt.diffBase } : {}) };
  const fresh = !existsSync(ref.path);
  if (fresh) {
    const tip = tipOf(root, ref.branch);
    if ("space" in wt && !tip) {
      const missing = ref.slot ? "工作区被收回或已移除" : "工作区已缺失";
      throw new HttpError(409, `${repo.id} 的${missing}，分支 ${ref.branch} 也不存在，无法续轮`);
    }
    if (ref.slot) log(`${repo.id} 的工作区被收回或已移除，为分支 ${ref.branch} 重新准备工作区`);
    ref.path = path;
    delete ref.slot;
    delete ref.inPlace;
    const slot = await leaseWorkspace(app, repo, runId, path, log, { idle: workspaceIdle(app) });
    if (slot) ref.slot = slot.path;
    else {
      git(root, ["worktree", "prune"]);
      const made = await addTree(app, root, runId, path, tip ?? ref.base);
      if (!made.ok) throw new Error(`在 ${repo.id} 创建工作区失败：${made.stderr}`);
    }
  } else await guardResumedTree(app, root, runId, ref);
  return { wt: ref, note: placeOnBranch(root, ref, { fresh, naming }) };
}

/**
 * Put the worktree at the branch's latest commit before a round: on the branch itself when it is
 * checked out nowhere else, detached at its tip when it is (the owner runs it there). Commits a
 * previous round could not put back on the branch stay where they are. Returns what the coding
 * Agent should know about it.
 */
export function placeOnBranch(root: string, wt: WorktreeRef, opts: { fresh?: boolean; naming?: "tool" | "git" } = {}): string {
  const dir = workDirOf(wt);
  // Keep interrupted operations (including picks/reverts) in place for the conflict resolver.
  if (syncInProgress(dir) || hasSyncStash(dir)) return `工作区里有一次没做完的同步（${wt.branch}），宿主会先把它做完。`;
  let tip = tipOf(root, wt.branch);
  if (!tip) {
    // Deleted meanwhile: brought back where the worktree is.
    git(root, ["branch", wt.branch, head(dir)]);
    tip = head(dir);
  }
  const at = head(dir);
  if (wt.pending && at === wt.pending && at !== tip && !ancestor(dir, at, tip)) {
    git(dir, ["checkout", "-q", "--detach"]);
    return `工作区里有上一轮没能放回分支 ${wt.branch} 的提交，你在游离 HEAD 上接着做。${ancestor(dir, tip, at) ? "" : `分支 ${wt.branch} 之后又有了新提交（本人在别处提交的）：先 \`git merge ${wt.branch}\` 并解决冲突。`}`;
  }
  const elsewhere = checkedOutAt(root, wt.branch, dir);
  // This run's own workspace already has commits on top of the branch that a round has not put
  // back yet (a peer Agent commits during its round; the host settles them only at the end of the
  // round its `finish` queues). Moving to the tip would leave them behind, so build on them; the
  // end of this round puts them on the branch. A workspace just leased may hold another run's
  // leftovers, so it always starts from the tip.
  if (!opts.fresh && at !== tip && ancestor(dir, tip, at)) {
    if (elsewhere) {
      git(dir, ["checkout", "-q", "--detach", at]);
      return `工作区里有还没放回分支 ${wt.branch} 的提交（${at.slice(0, 8)}），在它们上面接着做；分支 ${wt.branch} 正在 ${elsewhere} 检出，这一轮结束后宿主把提交快进到那里。不要切换分支，也不要改分支名。`;
    }
    const forward = git(dir, ["checkout", "-q", "-B", wt.branch, at]);
    if (!forward.ok) throw new Error(`没能把分支 ${wt.branch} 快进到工作区的提交：${forward.stderr.trim().slice(0, 300)}`);
    return `你在分支 ${wt.branch} 上（已快进到工作区里还没放回分支的提交 ${at.slice(0, 8)}）。`;
  }
  const moved = elsewhere ? git(dir, ["checkout", "-q", "--detach", tip]) : git(dir, ["checkout", "-q", wt.branch]);
  if (!moved.ok) throw new Error(`没能把工作区切到分支 ${wt.branch}：${moved.stderr.trim().slice(0, 300)}`);
  if (elsewhere) return `分支 ${wt.branch} 正在 ${elsewhere} 检出（本人在那里运行和验证），所以工作区停在它最新提交的游离 HEAD 上。照常提交，宿主在这一轮结束后把提交快进到那里；不要切换分支，也不要改分支名。`;
  const note = `你在分支 ${wt.branch} 上。`;
  if (!opts.naming) return note;
  const how = opts.naming === "tool" ? `调用 name_work_branch，space 填 ${wt.space}，name 填新名字。` : `用 git branch -m ${wt.branch} <新名字> 改。`;
  return `${note}这是临时名字，请按仓库惯例和改动用途命名。${how}`;
}

export type Settled = { committed: string | null; branch: string; renamed?: string; followed?: string; followError?: string; left?: string[] };

/** Take the coder's pending paths before checks start, including new tests. */
export function roundCommitFiles(wt: WorktreeRef) {
  const dir = workDirOf(wt);
  const tracked = git(dir, ["diff", "HEAD", "--name-only", "--no-renames", "-z"]).stdout.split("\0").filter(Boolean);
  const untracked = git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0").filter(Boolean);
  return [...new Set([...tracked, ...untracked])].filter(p => !p.split("/").includes(".review-tmp"));
}

/** A staged deletion is already complete. Passing its missing path to add would fail the whole batch. */
function stageRoundFiles(dir: string, files: string[]) {
  const checked = (args: string[]) => {
    const result = git(dir, args);
    if (!result.ok) throw new Error(`没能准备这一轮要提交的文件：${result.stderr.trim().slice(0, 400)}`);
    return result.stdout;
  };
  const wanted = new Set(files);
  const extra: string[] = [];
  const staged = checked(["diff", "--cached", "--name-status", "--no-renames", "-z"]).split("\0");
  for (let i = 0; i + 1 < staged.length; i += 2) {
    const path = staged[i + 1];
    if (!wanted.has(path)) extra.push(path);
    else if (staged[i] === "D" && !lstatSync(join(dir, path), { throwIfNoEntry: false })) wanted.delete(path);
  }
  // Keep the sandbox's own exclusion pathspecs (treeArgs) while treating each selected name literally.
  const literal = (path: string) => `:(literal)${path}`;
  if (extra.length) checked(["restore", "--staged", "--", ...extra.map(literal)]);
  if (wanted.size) checked(["add", "-A", "--", ...[...wanted].map(literal)]);
}

/**
 * End of a round: what the coding Agent (or the checks) left uncommitted becomes a commit, a
 * rename is read back, commits made on a detached HEAD go onto the branch (fast-forwarding the
 * checkout that has it), and the worktree is detached again.
 */
export function settleRound(root: string, wt: WorktreeRef, message: string, opts: { commit?: boolean; files?: string[] } = {}): Settled {
  if (!existsSync(wt.path)) {
    const missing = wt.slot ? "工作区被收回或已移除" : "工作区已缺失";
    throw new Error(`${wt.space} 的${missing}，无法提交剩下的改动；请重试这一轮`);
  }
  const dir = workDirOf(wt);
  if (opts.commit !== false) stageRoundFiles(dir, opts.files ?? roundCommitFiles(wt));
  let committed: string | null = null;
  if (opts.commit !== false && git(dir, ["diff", "--cached", "--quiet"]).ok === false) {
    const c = git(dir, [...identity(dir), "commit", "-q", "--no-verify", "-m", message]);
    if (!c.ok) throw new Error(`没能提交剩下的改动：${c.stderr.trim().slice(0, 400)}`);
    committed = head(dir);
  }
  const left = git(dir, ["status", "--porcelain"]).stdout.trim().split("\n").filter(Boolean);
  const out: Settled = { committed, branch: wt.branch, ...(left.length ? { left } : {}) };
  const on = git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
  if (on && on !== wt.branch && !tipOf(root, wt.branch)) {
    out.renamed = wt.branch;
    wt.branch = wt.targetBranch = out.branch = on;
  }
  const at = head(dir);
  const tip = tipOf(root, wt.branch);
  if (!on && tip !== at) {
    const elsewhere = checkedOutAt(root, wt.branch, dir);
    if (elsewhere) {
      const ff = git(elsewhere, ["merge", "--ff-only", "-q", at]);
      if (ff.ok) out.followed = elsewhere;
      else out.followError = `${elsewhere} 没能快进到这一轮的提交（${(ff.stderr || ff.stdout).trim().slice(0, 300)}）：那里在 ${wt.branch} 上有新提交，或者没提交的改动和这些提交改了同一批文件。提交留在工作区，下一轮会先把分支合并进来`;
    } else if (!git(root, ["update-ref", `refs/heads/${wt.branch}`, at, ...(tip ? [tip] : [])]).ok) out.followError = `分支 ${wt.branch} 在这一轮里被移动过，没能放上这一轮的提交；提交留在工作区`;
  } else if (on && on !== wt.branch) {
    out.followError = `编码 Agent 切到了别的分支 ${on}，这一轮的提交在那条分支上`;
  }
  if (out.followError && !on) wt.pending = at;
  else delete wt.pending;
  git(dir, ["checkout", "-q", "--detach"]);
  return out;
}

/** Other open delegations on the repository's branches, for the coding Agent to know about (and pick from). */
export async function siblingsText(app: App, space: string, rootRunId: string) {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const roots = await all<{ id: string; title: string; status: string }>(app.db, "select id, title, status from runs where kind = 'code' and id != ? and json_extract(input, '$.continueFrom') is null and json_extract(output, '$.appliedAt') is null and json_extract(output, '$.discardedAt') is null and created_at > ? order by created_at desc limit 30", rootRunId, since);
  const lines: string[] = [];
  for (const r of roots) {
    const wt = (((await getRun(app, r.id)).output.worktrees ?? []) as WorktreeRef[]).find((w) => w.space === space && w.commits);
    if (!wt) continue;
    const latest = (await all<{ status: string }>(app.db, "select status from runs where id = ? or json_extract(input, '$.continueFrom') = ? order by created_at desc limit 1", r.id, r.id))[0]?.status ?? r.status;
    lines.push(`- ${wt.branch}：${r.title}（${latest === "running" || latest === "queued" ? "进行中" : "待确认"}）`);
  }
  return lines.length ? `同一仓库里还没确认的其他交办（分支是共享的，需要它们的改动时可以 \`git log <分支>\`、\`git cherry-pick <提交>\`；不要改它们的分支）：\n${lines.join("\n")}` : "";
}

export const rounds = (app: App, first: string) => all<{ id: string; status: string }>(app.db, "select id, status from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?) order by created_at", first, first);
