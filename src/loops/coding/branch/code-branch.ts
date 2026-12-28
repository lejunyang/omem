import { requireRecheckIdle } from "../checks/recheck-guard.ts";
import { requireReviewed } from "../review/required.ts";
import { seqFind, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { renameMemberGit } from "../../../kernel/agent/git/member-git.ts";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, one, dbStart, dbAfter } from "../../../core/db.ts";
import { git, gitAsync } from "../../../core/git.ts";
import { backgroundRows } from "../../../context/search/read-process.ts";
import { findSpace, getSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { cancelHostAsks, ROUND_ASKS } from "../../../kernel/asks/asks.ts";
import { getRun, reviveReviewedRun, runUser, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { dropWorktreeSpace, worktreeSpacesOf, type WorktreeRef } from "./worktree-index.ts";
import { checkCommandOf, requireCheckEvidence } from "../checks/code-check-state.ts";
import { releaseWorkspace, sameWorktree, workDirOf } from "./workspaces.ts";
import { commitAs, ownGit, pushLogins, remoteOf, requirePushLogins, type Remote } from "./delegation-remote.ts";
import { identity, head, tipOf, ancestor, checkedOutAt, changeBase, withDiffBase, assertOwnRange, temporaryWorkBranch, rounds } from "./worktrees.ts";

export {
  identity, isBranchWork, canReborrowWorkspace, checkedOutAt, changeBase, sharedWithOrigin, withDiffBase, assertOwnRange, type BranchPlan, planBranch,
  temporaryWorkBranch, workspaceIdle, branchWorktree, placeOnBranch, type Settled, roundCommitFiles, settleRound, siblingsText,
} from "./worktrees.ts";

/**
 * Delegations on a work branch (docs/v2/adapters/ide.md “工作分支与工作区”): each repository gets a branch
 * the coding Agent commits to, round by round, in a lent workspace. Between rounds the workspace is
 * detached, so the branch can be checked out anywhere (the owner's main directory, to run it); a
 * round on a branch checked out elsewhere commits on a detached HEAD and fast-forwards that
 * checkout at the end. Nothing is applied or committed by hand: the owner confirms, which pushes.
 */

type Target = { first: string; wt: WorktreeRef; root: string; wts: WorktreeRef[] };

async function targetOf(app: App, runId: string, space: string, opts: { idle?: boolean } = {}): Promise<Target> {
  const run = await getRun(app, runId);
  const first = String(run.input.continueFrom ?? run.id);
  await requireRecheckIdle(app, first);
  const wts = await seqMap(((await getRun(app, first)).output.worktrees ?? []) as WorktreeRef[], (w) => withDiffBase(app, first, w));
  const wt = wts.find((w) => w.space === space && w.commits);
  if (!wt) throw new HttpError(404, `这次交办在 ${space} 上没有工作分支`);
  const root = (await findSpace(app, space))?.rootPath;
  if (!root || !existsSync(root)) throw new HttpError(409, `空间 ${space} 的仓库目录不在了`);
  if (opts.idle !== false && (await rounds(app, first)).some((r) => ["queued", "running"].includes(r.status))) throw new HttpError(409, "交办正在进行，等这一轮结束再操作分支");
  return { first, wt, root, wts };
}

const saveWts = (app: App, first: string, wts: WorktreeRef[]) => setRunOutput(app, first, { worktrees: wts });

/** Each repository's work branch for the run page: its commits, where it is checked out, how it stands against origin. */
export async function branchStatus(app: App, runId: string) {
  const run = await getRun(app, runId);
  const first = String(run.input.continueFrom ?? run.id);
  const out = (await getRun(app, first)).output;
  const logins = await pushLogins(app, first);
  return seqMap(await seqMap(((out.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits), (w) => withDiffBase(app, first, w)), async (wt) => {
    const root = (await findSpace(app, wt.space))?.rootPath ?? "";
    const tip = root ? tipOf(root, wt.branch) : null;
    const base = tip ? changeBase(root, wt, tip) : wt.base;
    const log = tip ? git(root, ["log", "--no-color", "--format=%H%x09%an%x09%aI%x09%s", "-n", "50", `${base}..${tip}`]).stdout.split("\n").filter(Boolean).map((l) => {
      const [hash, author, at, ...subject] = l.split("\t");
      return { hash, author, at, subject: subject.join("\t") };
    }) : [];
    const stat = tip ? git(root, ["diff", "--shortstat", base, tip]).stdout.trim() : "";
    const remote = root ? git(root, ["remote", "get-url", "origin"]).ok : false;
    const tracking = root ? git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${wt.branch}`]).stdout.trim() : "";
    const counts = tip && tracking ? git(root, ["rev-list", "--left-right", "--count", `${tip}...${tracking}`]).stdout.trim().split(/\s+/).map(Number) : null;
    const checkedOut = root && tip ? checkedOutAt(root, wt.branch, existsSync(wt.path) ? workDirOf(wt) : undefined) : null;
    return {
      space: wt.space, branch: wt.branch, exists: !!tip, tip, base, cutFrom: wt.cutFrom ?? null, newBranch: !!wt.newBranch,
      commits: log, stat, root, mainBranch: root ? git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || null : null,
      checkedOut, inMain: !!checkedOut && !!root && sameWorktree(checkedOut, root),
      workspace: existsSync(wt.path) ? workDirOf(wt) : null,
      remote, pushed: !!tracking, ahead: counts?.[0] ?? null, behind: counts?.[1] ?? null,
      pushedAt: ((out.pushed ?? []) as { space: string; at: string }[]).find((p) => p.space === wt.space)?.at ?? null,
      // The initiator's own Git login it is pushed with (delegation-remote.ts); null: this machine's.
      login: logins.find((l) => l.space === wt.space) ?? null,
    };
  });
}

/** Called only by the round's lead coder, for the temporary branch assigned by the host. */
export async function nameCodingBranch(app: App, actor: string, space: string, name: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const run = await getRun(app, actor);
  if (run.kind !== "code" || run.status !== "running") throw new HttpError(409, "只能由进行中的主编码命名分支");
  const first = String(run.input.continueFrom ?? actor);
  const trees = run.output.worktrees as WorktreeRef[];
  const wt = trees?.find(w => w.space === space && w.commits);
  const old = `omem/${first}`;
  const named = (await getRun(app, first)).input.branchNames as Record<string, string> | undefined;
  if (!wt || !temporaryWorkBranch(wt, first, named?.[space]))
    throw new HttpError(409, "只能命名这次交办自动分配的临时分支");
  const root = (await getSpace(app, space)).rootPath!;
  if (name === old || name.startsWith("-") || !git(root, ["check-ref-format", "refs/heads/" + name]).ok)
    throw new HttpError(400, "请提供新的有效分支名");
  if (!renameMemberGit(app, actor, space, old, name)) {
    const checkout = checkedOutAt(root, old);
    if (!checkout || !sameWorktree(checkout, workDirOf(wt))) throw new HttpError(409, "工作树未检出分配的临时分支");
    const r = git(root, ["-c", "core.hooksPath=/dev/null", "branch", "-m", "--", old, name]);
    if (!r.ok) throw new HttpError(409, r.stderr.trim());
  }
  wt.branch = wt.targetBranch = name;
  await saveWts(app, actor, trees);
  if (first !== actor) await saveWts(app, first, trees);
  return { branch: name };
}

/** Rename the work branch (everywhere it is checked out too). */
export async function renameWorkBranch(app: App, runId: string, space: string, name: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const t = await targetOf(app, runId, space);
  const next = name.trim().replace(/^refs\/heads\//, "");
  if (!next || !git(t.root, ["check-ref-format", `refs/heads/${next}`]).ok) throw new HttpError(400, `分支名不合法：${name}`);
  if (next === t.wt.branch) return { branch: next };
  if (tipOf(t.root, next)) throw new HttpError(409, `已经有分支 ${next}`);
  const r = git(t.root, ["branch", "-m", t.wt.branch, next]);
  if (!r.ok) throw new HttpError(409, `改名失败：${r.stderr.trim().slice(0, 400)}`);
  t.wt.branch = t.wt.targetBranch = next;
  await saveWts(app, t.first, t.wts);
  return { branch: next };
}

/** Check the work branch out in the repository's own directory, so the owner runs it there; later rounds fast-forward it. */
export async function checkoutInMain(app: App, runId: string, space: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const t = await targetOf(app, runId, space);
  if (!tipOf(t.root, t.wt.branch)) throw new HttpError(404, `分支 ${t.wt.branch} 不在了`);
  const at = git(t.root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
  if (at === t.wt.branch) return { path: t.root, branch: at };
  if (git(t.root, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim()) throw new HttpError(409, `${t.root} 有没提交的改动，先提交或暂存再切到 ${t.wt.branch}`);
  const r = git(t.root, ["checkout", "-q", t.wt.branch]);
  if (!r.ok) throw new HttpError(409, `没能在 ${t.root} 检出 ${t.wt.branch}：${r.stderr.trim().slice(0, 400)}`);
  return { path: t.root, branch: t.wt.branch, from: at || null };
}

/** What squashing would fold into one commit; checked for every repository before any is squashed. */
function squashRange(t: Target) {
  const tip = tipOf(t.root, t.wt.branch);
  if (!tip) throw new HttpError(404, `分支 ${t.wt.branch} 不在了`);
  const base = changeBase(t.root, t.wt, tip);
  if (base === tip) throw new HttpError(400, "分支上没有新提交");
  assertOwnRange(t.root, t.wt, base, tip);
  return { base, tip };
}

/** Squash the work branch into one commit on top of where its changes start. */
export async function squashWorkBranch(app: App, runId: string, space: string, message: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const t = await targetOf(app, runId, space);
  if (!message.trim()) throw new HttpError(400, "填写压缩后的提交信息");
  const { base, tip } = squashRange(t);
  const made = git(t.root, [...identity(t.root), ...await commitAs(app, t.first), "commit-tree", `${tip}^{tree}`, "-p", base, "-F", "-"], message.trim());
  if (!made.ok) throw new HttpError(409, `压缩失败：${made.stderr.trim().slice(0, 400)}`);
  const squashed = made.stdout.trim();
  const elsewhere = checkedOutAt(t.root, t.wt.branch);
  // Same tree: the checkout's files stay as they are, only its HEAD moves.
  const moved = elsewhere ? git(elsewhere, ["reset", "-q", "--soft", squashed]) : git(t.root, ["update-ref", `refs/heads/${t.wt.branch}`, squashed, tip]);
  if (!moved.ok) throw new HttpError(409, `压缩失败：${moved.stderr.trim().slice(0, 400)}`);
  return { branch: t.wt.branch, before: tip, head: squashed, count: Number(git(t.root, ["rev-list", "--count", `${base}..${tip}`]).stdout.trim()) };
}

function releaseWorktree(root: string, first: string, wt: WorktreeRef) {
  if (wt.slot) releaseWorkspace(first, wt);
  else if (existsSync(wt.path)) git(root, ["worktree", "remove", "--force", wt.path]);
  git(root, ["worktree", "prune"]);
}

async function releaseWorktreeAsync(root: string, first: string, wt: WorktreeRef) {
  if (wt.slot) releaseWorkspace(first, wt);
  else if (existsSync(wt.path)) await gitAsync(root, ["worktree", "remove", "--force", wt.path]);
  await gitAsync(root, ["worktree", "prune"]);
}

/**
 * Push one work branch to origin as its upstream; a remote that moved on is refused unless `force` (with a lease).
 * The fetch and the push go over the network (each took over ten seconds on a slow remote): they run without
 * holding the main thread, the quick local checks in between stay synchronous.
 */
async function pushWorkBranch(remote: Remote, root: string, wt: WorktreeRef, force: boolean, before: { branch: string }[], rev?: string, batchBase?: string) {
  const fetched = await remote.fetch(root, wt.branch);
  const tip = rev ?? tipOf(root, wt.branch)!;
  const known = git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${wt.branch}`]).stdout.trim();
  const publishedBase = batchBase && !known && (wt.cutFrom ?? wt.targetBranch)
    ? git(root, ["for-each-ref", "--contains", batchBase, "--format=%(refname)", `refs/remotes/origin/${wt.cutFrom ?? wt.targetBranch}`]).stdout.trim() : "";
  if (batchBase && (fetched.ok ? !known || !ancestor(root, batchBase, known) : !!known || !wt.newBranch || batchBase !== (wt.start ?? wt.base) || !publishedBase))
    throw new HttpError(409, `${wt.space} 的远端分支未包含这批的基线；先确认更早的检查点，或等整份交付`);
  const diverged = !!known && !ancestor(root, known, tip);
  // A branch omem made whose pushed commits were only rewritten here (an amended message, a rebase onto the same changes)
  // goes out over them: every remote-only commit has the same change locally, so nothing on origin is lost.
  const rewritten = diverged && !force && wt.newBranch ? rewrittenOnly(root, tip, known) : 0;
  if (diverged && !force && !rewritten) {
    const extra = git(root, ["log", "--format=%h %s", "-5", `${tip}..${known}`]).stdout.trim().split("\n").filter(Boolean);
    throw new HttpError(409, `origin/${wt.branch} 有本地没有的改动${extra.length ? `（${extra.join("；")}）` : ""}：先在分支面板“合并到”origin/${wt.branch}，或者确认要覆盖时选“强制推送”`);
  }
  const forced = diverged;
  const lease = batchBase || forced ? [`--force-with-lease=refs/heads/${wt.branch}:${known}`] : [];
  const r = await remote.push(root, { space: wt.space, branch: wt.branch, commit: tip, from: rev ?? `refs/heads/${wt.branch}`, lease });
  if (!r.ok) throw new HttpError(409, `${before.length ? `${before.map((p) => p.branch).join("、")} 已推送；` : ""}推送 ${wt.space} 的 ${wt.branch} 失败：${(r.stderr || r.stdout).trim().slice(0, 800)}`);
  git(root, ["branch", `--set-upstream-to=origin/${wt.branch}`, wt.branch]);
  return { space: wt.space, branch: wt.branch, at: new Date().toISOString(), head: tip, ...(forced ? { forced: true } : {}), ...(rewritten ? { rewritten } : {}) };
}

/**
 * How many commits origin has that `tip` lacks, when each of them is only an older copy of a local one (same patch:
 * amended message, author or date, or rebased unchanged); 0 when any carries a change of its own (merges always do).
 */
function rewrittenOnly(root: string, tip: string, known: string) {
  const marks = git(root, ["rev-list", "--right-only", "--cherry-mark", `${tip}...${known}`]);
  const lines = marks.ok ? marks.stdout.split("\n").filter(Boolean) : [];
  return lines.length && lines.every((l) => l.startsWith("=")) ? lines.length : 0;
}

/** The confirmation's line for a push that went out over origin's older copies of the same commits. */
export const rewrittenNote = (p: { space: string; branch: string; rewritten?: number }) =>
  p.rewritten ? `${p.space}：origin/${p.branch} 上的 ${p.rewritten} 个提交是本地提交改写前的旧版本（改动一样，只是提交信息或哈希不同），已用本地版本覆盖` : "";

/**
 * One confirmation or push per delegation at a time: with the network steps awaited, a second click (or a
 * card and the page together) could otherwise start while the first is still pushing.
 */
const pushing = new Set<string>();
export const isPushing = (first: string) => pushing.has(first);
async function onePush<T>(app: App, first: string, work: () => Promise<T>): Promise<T> {
  if (pushing.has(first)) throw new HttpError(409, "这次交办正在推送，等这一次结束");
  pushing.add(first);
  try { await requireRecheckIdle(app, first); return await work(); } finally { pushing.delete(first); }
}

/**
 * Push the work branches and keep going (“先推上去验证，再接着改”): the workspaces and the work stay,
 * later rounds add to the same branches, and the owner confirms at the end as usual. What goes out is
 * `heads` (a checkpoint the loop reached, so a round coding now does not push half a task), else the
 * branch tips when no round is coding.
 */
export async function deliverBranchWork(app: App, runId: string, opts: { force?: boolean; heads?: Record<string, string>; exact?: boolean; bases?: Record<string, string> } = {}) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const first = String((await getRun(app, runId)).input.continueFrom ?? runId);
  return onePush(app, first, () => deliverBranchWorkNow(app, runId, first, opts));
}
async function deliverBranchWorkNow(app: App, runId: string, first: string, opts: { force?: boolean; heads?: Record<string, string>; exact?: boolean; bases?: Record<string, string> }) {
  const firstRun = await getRun(app, first);
  const waived = requireReviewed(firstRun);
  if (firstRun.output.appliedAt || firstRun.output.discardedAt) throw new HttpError(409, "这次交办已经确认或丢弃了");
  const coding = (await rounds(app, first)).some((r) => ["queued", "running"].includes(r.status));
  if (coding && !opts.heads) throw new HttpError(409, "这一轮还在编码，结束后再推送");
  const wts = ((firstRun.output.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits && (!opts.heads || !!opts.heads[w.space]));
  if (!wts.length) throw new HttpError(400, "还没有提交，没有可推送的");
  if (opts.exact) {
    if (firstRun.output.activeBranchSync || wts.length !== Object.keys(opts.heads ?? {}).length || wts.some(wt => !opts.bases?.[wt.space])) throw new HttpError(409, "工作分支在同步或已变化，先核对检查点");
    for (const wt of wts) {
      const { root } = await targetOf(app, runId, wt.space, { idle: false });
      const tip = tipOf(root, wt.branch);
      const checkout = existsSync(wt.path) ? head(workDirOf(wt)) : null;
      const rev = opts.heads![wt.space];
      if (!tip || !(ancestor(root, rev, tip) || checkout && ancestor(root, tip, checkout) && ancestor(root, rev, checkout)))
        throw new HttpError(409, `${wt.space} 的检查点已不在工作分支的历史上，请重新交付`);
      if (!git(root, ["remote", "get-url", "origin"]).ok) throw new HttpError(409, `${wt.space} 没有 origin，不能推送检查点`);
    }
  }
  await requirePushLogins(app, first, wts.map((w) => w.space));
  const remote = await remoteOf(app, first);
  const pushed: Awaited<ReturnType<typeof pushWorkBranch>>[] = [];
  const notes: string[] = [];
  for (const wt of wts) {
    const rev = opts.heads?.[wt.space] ?? waived?.[wt.space];
    if (waived && rev !== waived[wt.space]) throw new HttpError(409, "该检查点和本轮放行的提交不同，请重新评审");
    if (wt.pending && !rev) throw new HttpError(409, `${wt.space} 有一轮的提交没能放回分支 ${wt.branch}（${wt.pending.slice(0, 8)}，在工作区里）：等下一轮合并进来再推送`);
    const t = await targetOf(app, runId, wt.space, { idle: !opts.heads });
    if (!git(t.root, ["remote", "get-url", "origin"]).ok) { notes.push(`${wt.space}：没有 origin，只在本地`); continue; }
    const p = await pushWorkBranch(remote, t.root, wt, !!opts.force, pushed, rev, opts.bases?.[wt.space]);
    pushed.push(p);
    if (p.rewritten) notes.push(rewrittenNote(p));
  }
  return { pushed, notes };
}

/**
 * A repository with no origin (a new one omem made, say): confirming has nowhere to push, so the work
 * branch goes onto the branch it was cut from instead, when that is a fast-forward — through the
 * checkout that has it (`merge --ff-only`, which refuses to touch uncommitted changes in the same
 * files), else by moving the ref. What happened, for the confirmation's notes.
 */
export function landLocally(root: string, wt: WorktreeRef, target = wt.cutFrom): string {
  const tip = tipOf(root, wt.branch);
  if (!target || target === wt.branch || !tip) return "没有 origin，只在本地";
  const base = tipOf(root, target);
  if (!base) return `没有 origin；${target} 不在了，改动留在分支 ${wt.branch}`;
  if (base === tip) return `没有 origin；${target} 已经是这些提交`;
  if (!ancestor(root, base, tip)) return `没有 origin；${target} 上有这次交办之外的新提交，没有合进去，改动留在分支 ${wt.branch}（在分支面板“合并到”${target} 后再确认，或自己合）`;
  const elsewhere = checkedOutAt(root, target);
  if (elsewhere) {
    const ff = git(elsewhere, ["merge", "--ff-only", "-q", tip]);
    if (!ff.ok) return `没有 origin；${elsewhere} 检出的 ${target} 没能快进（${(ff.stderr || ff.stdout).trim().slice(0, 200)}），改动留在分支 ${wt.branch}`;
  } else if (!git(root, ["update-ref", `refs/heads/${target}`, tip, base]).ok) return `没有 origin；${target} 刚被移动过，没能合进去，改动留在分支 ${wt.branch}`;
  return `没有 origin，已快进合进本地的 ${target}`;
}

/**
 * The branch a repository without origin takes the work onto: the one the work branch was cut from.
 * A delegation that carries on a branch an earlier one cut (to land it after that one could not) has
 * no such branch of its own and lands where that one would have.
 */
export async function landingBranch(app: App, first: string, wt: WorktreeRef): Promise<string | undefined> {
  if (wt.cutFrom || wt.newBranch) return wt.cutFrom;
  const spaces = [...new Set([wt.space, (await getRun(app, first)).spaceId].filter((x): x is string => !!x))];
  return (await one<{ cut: string }>(app.db, `select json_extract(w.value, '$.cutFrom') cut from runs r, json_each(r.output, '$.worktrees') w
    where r.kind = 'code' and r.space_id in (${spaces.map(() => "?").join(",")}) and r.id != ?
      and json_extract(w.value, '$.space') = ? and json_extract(w.value, '$.branch') = ?
      and json_extract(w.value, '$.newBranch') and json_extract(w.value, '$.cutFrom') is not null
    order by r.created_at desc limit 1`, ...spaces, first, wt.space, wt.branch))?.cut ?? undefined;
}

/**
 * What confirming does with the work, for the card that asks for it: pushed to origin, or, in a
 * repository without origin, fast-forwarded onto the local branch it lands on (`landLocally`).
 */
export async function confirmDestination(app: App, runId: string): Promise<string> {
  const first = String((await getRun(app, runId)).input.continueFrom ?? runId);
  const wts = (((await getRun(app, first)).output.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits);
  const local = await seqFlatMap(wts, async (wt) => {
    const root = (await findSpace(app, wt.space))?.rootPath;
    if (!root || git(root, ["remote", "get-url", "origin"]).ok) return [];
    const onto = await landingBranch(app, first, wt);
    return [onto && onto !== wt.branch ? `${wt.space} 没有 origin，合进本地的 ${onto}` : `${wt.space} 没有 origin，留在本地分支 ${wt.branch}`];
  });
  const push = `确认后${await ownGit(app, first)}推到 origin`;
  if (!local.length) return push;
  return local.length === wts.length && wts.length === 1 ? `确认后不推送：${local[0]}` : `${push}（${local.join("；")}）`;
}

/**
 * Repositories without origin whose landing branch has commits the work branch does not: confirming
 * now would leave the work beside it, so the branch is synced onto it first (then checked, and the
 * confirmation card comes again: code-loop.ts `confirmAfterSync`).
 */
export async function behindLanding(app: App, runId: string, spaces?: string[]): Promise<{ space: string; onto: string }[]> {
  const first = String((await getRun(app, runId)).input.continueFrom ?? runId);
  const out: { space: string; onto: string }[] = [];
  for (const wt of (((await getRun(app, first)).output.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits && (!spaces || spaces.includes(w.space)))) {
    const root = (await findSpace(app, wt.space))?.rootPath;
    if (!root || git(root, ["remote", "get-url", "origin"]).ok) continue;
    const onto = await landingBranch(app, first, wt);
    const at = onto && onto !== wt.branch ? tipOf(root, onto) : null;
    const tip = tipOf(root, wt.branch);
    if (at && tip && !ancestor(root, at, tip)) out.push({ space: wt.space, onto: onto! });
  }
  return out;
}

/**
 * The owner's confirmation: optionally squash, push each work branch to origin (set as upstream;
 * with a lease when it was squashed or `force`), then give the workspaces back. Branches stay. A
 * repository without origin gets the work on the branch it was cut from (`landLocally`).
 */
/**
 * Confirm a delegation on work branches: squash (when asked) and push each repository's branch, then give the workspaces back.
 * `spaces`: only these repositories are squashed and pushed; the others' branches stay exactly as they are (kept, not pushed).
 */
export async function confirmBranchRun(app: App, runId: string, opts: { squash?: string; force?: boolean; push?: boolean; spaces?: string[] } = {}) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const first = String((await getRun(app, runId)).input.continueFrom ?? runId);
  return onePush(app, first, () => confirmBranchRunNow(app, runId, opts));
}
async function confirmBranchRunNow(app: App, runId: string, opts: { squash?: string; force?: boolean; push?: boolean; spaces?: string[] }) {
  let run = await getRun(app, runId);
  // Failed only because its first review could not run, and reviewed since (a review retried before
  // review-chain revived such rounds itself): finished.
  if (run.status === "failed" && run.output.verdict && run.output.reviewStage === "done" && await reviveReviewedRun(app, run.id)) run = await getRun(app, runId);
  const first = String(run.input.continueFrom ?? run.id);
  const firstRun = await getRun(app, first);
  const waived = requireReviewed(firstRun);
  if (waived && opts.squash?.trim()) throw new HttpError(409, "压缩会改变本轮放行的提交，请先压缩再重新评审");
  if (run.status !== "done") throw new HttpError(400, "只能确认已完成的交办");
  if (firstRun.input.taskMode && (await rounds(app, first)).some(round => round.status === "queued" || round.status === "running")) throw new HttpError(409, "还有编码回合在进行，请等待整份交付或确认单独的中途检查点");
  if (firstRun.output.appliedAt) throw new HttpError(409, "这次交办已经确认过");
  if (firstRun.output.discardedAt) throw new HttpError(409, "这次交办已经丢弃");
  if (firstRun.output.activeBranchSync || (firstRun.output.syncPending as unknown[] | undefined)?.length) throw new HttpError(409, "还有没处理完的 Git 冲突，先在提醒卡片里继续或放弃这次同步");
  const every = ((firstRun.output.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits);
  if (opts.spaces) {
    const unknown = opts.spaces.filter((id) => !every.some((w) => w.space === id));
    if (unknown.length) throw new HttpError(400, `这次交办没有改到 ${unknown.join("、")}`);
    if (!opts.spaces.length) throw new HttpError(400, "至少选一个要推送的仓库");
  }
  const wts = opts.spaces ? every.filter((w) => opts.spaces!.includes(w.space)) : every;
  if (firstRun.input.taskMode) for (const wt of wts) {
    const command = await checkCommandOf(app, run, wt.space);
    const path = (await findSpace(app, wt.space))?.rootPath;
    if (command) {
      if (opts.squash?.trim()) throw new HttpError(409, "确认时压缩会改写已检查的提交；先压缩，再重新评审或直接确认现有提交");
      await requireCheckEvidence(app, first, wt.space, command, path ? tipOf(path, wt.branch) ?? "" : "");
    }
  }
  // Nothing is confirmed (or given back) when the work cannot land: it would stay beside the branch with nothing left to confirm.
  if (opts.push !== false) {
    const behind = await behindLanding(app, runId, wts.map((w) => w.space));
    if (behind.length) throw new HttpError(409, behind.map((b) => `${b.space}：没有 origin，${b.onto} 上有这次交办之外的新提交，现在确认合不进去。先把 ${b.onto} 同步进工作分支，没冲突、检查通过会再发确认卡`).join("\n"));
    await requirePushLogins(app, first, wts.map((w) => w.space));
  }
  const remote = await remoteOf(app, first);
  const pushed: { space: string; branch: string; at: string; head: string; forced?: boolean }[] = [];
  const notes: string[] = every.filter((w) => !wts.includes(w)).map((w) => `${w.space}：没动（分支 ${w.branch} 保留，没有推送）`);
  if (opts.squash?.trim()) for (const wt of wts) squashRange(await targetOf(app, runId, wt.space));
  for (const wt of wts) {
    const t = await targetOf(app, runId, wt.space);
    if (wt.pending) throw new HttpError(409, `${wt.space} 有一轮的提交没能放回分支 ${wt.branch}（${wt.pending.slice(0, 8)}，在工作区里）：续一轮让编码 Agent 合并进来，再确认`);
    let force = !!opts.force;
    if (opts.squash?.trim()) {
      const s = await squashWorkBranch(app, runId, wt.space, opts.squash);
      notes.push(`${wt.space}：${s.count} 个提交压缩成一个`);
      force = true;
    }
    if (opts.push === false) {
      notes.push(`${wt.space}：没有推送`);
      continue;
    }
    if (!git(t.root, ["remote", "get-url", "origin"]).ok) {
      notes.push(`${wt.space}：${landLocally(t.root, wt, await landingBranch(app, first, wt))}`);
      continue;
    }
    const p = await pushWorkBranch(remote, t.root, wt, force, pushed, waived?.[wt.space]);
    pushed.push(p);
    if (p.rewritten) notes.push(rewrittenNote(p));
  }
  // Pushing took a while: a round queued meanwhile (a 续一轮 from the card) would code in a workspace about to go back.
  if ((await rounds(app, first)).some((round) => round.status === "queued" || round.status === "running"))
    throw new HttpError(409, `${pushed.map((p) => p.branch).join("、") || "分支"} 已推送；推送时又开始了一轮编码，这次先不确认，等这一轮结束再确认`);
  if (waived) requireReviewed(await getRun(app, first));
  // Every workspace goes back, the repositories left alone too: their branches stay where they are.
  for (const wt of every) {
    const root = (await getSpace(app, wt.space)).rootPath!;
    await releaseWorktreeAsync(root, first, wt);
  }
  for (const s of await worktreeSpacesOf(app, first)) { await dbStart(() => dropWorktreeSpace(app, s.id)); }
  const appliedAt = new Date().toISOString();
  const appliedTo = await seqMap(wts, async (wt) => {
    const root = (await getSpace(app, wt.space)).rootPath!;
    return { space: wt.space, path: checkedOutAt(root, wt.branch) ?? root, branch: wt.branch, base: changeBase(root, wt, `refs/heads/${wt.branch}`), head: tipOf(root, wt.branch)! };
  });
  for (const id of new Set([first, runId])) await setRunOutput(app, id, { appliedAt, appliedTo, pushed, confirmNotes: notes });
  if (pushed.length) void import("../../flows/delivery.ts").then(({ recordFlowPush }) => dbAfter(() => recordFlowPush(app, runId, "owner"))).catch(err => console.warn("推送后记录流程进展失败", err));
  if (pushed.length) void import("../checks/code-ci.ts").then(({ watchPushLater }) => dbAfter(async () => watchPushLater(app, { userId: await runUser(app, first), runId, pushed }))).catch(err => console.warn("推送后开始盯 CI 失败", err));
  for (const r of await rounds(app, first)) await cancelHostAsks(app, r.id, [...ROUND_ASKS, "work-deliver"]);
  return { applied: true, spaces: wts.map((w) => w.space), targets: appliedTo, pushed, notes };
}

/**
 * Let a delegation go: give its workspaces back; a branch it made, never pushed and checked out
 * nowhere is deleted with it when `discard`; without it only the workspaces go (an item that ended).
 */
export async function releaseBranchRun(app: App, runId: string, opts: { discard?: boolean } = {}) {
  const run = await getRun(app, runId);
  const first = String(run.input.continueFrom ?? run.id);
  const deleted: string[] = [];
  for (const wt of (((await getRun(app, first)).output.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits)) {
    const root = (await findSpace(app, wt.space))?.rootPath;
    if (!root || !existsSync(root)) continue;
    releaseWorktree(root, first, wt);
    if (!opts.discard || !wt.newBranch) continue;
    const pushed = git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${wt.branch}`]).ok;
    if (!pushed && !checkedOutAt(root, wt.branch) && git(root, ["branch", "-D", wt.branch]).ok) deleted.push(wt.branch);
  }
  if (opts.discard) for (const s of await worktreeSpacesOf(app, first)) { await dbStart(() => dropWorktreeSpace(app, s.id)); }
  return { deleted };
}

export async function releaseBranchRunAsync(app: App, runId: string, opts: { discard?: boolean } = {}) {
  const run = await getRun(app, runId);
  const first = String(run.input.continueFrom ?? run.id);
  const deleted: string[] = [];
  for (const wt of (((await getRun(app, first)).output.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits)) {
    const root = (await findSpace(app, wt.space))?.rootPath;
    if (!root || !existsSync(root)) continue;
    await releaseWorktreeAsync(root, first, wt);
    if (!opts.discard || !wt.newBranch) continue;
    const pushed = (await gitAsync(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${wt.branch}`])).ok;
    if (!pushed && !checkedOutAt(root, wt.branch) && (await gitAsync(root, ["branch", "-D", wt.branch])).ok) deleted.push(wt.branch);
  }
  if (opts.discard) for (const s of await worktreeSpacesOf(app, first)) { await dbStart(() => dropWorktreeSpace(app, s.id)); }
  return { deleted };
}

/** An item ended: its delegations that are not running give their workspaces back (branches stay for later). */
export async function releaseItemWorkspaces(app: App, itemId: string) {
  const runs = await all<{ ref: string }>(app.db, "select ref from item_materials where item_id = ? and kind = 'run'", itemId);
  const released: string[] = [];
  for (const { ref } of runs) {
    let first: string;
    try {
      first = String((await getRun(app, ref)).input.continueFrom ?? ref);
    } catch {
      continue;
    }
    const out = (await getRun(app, first)).output;
    if (out.appliedAt || out.discardedAt) continue;
    if ((await rounds(app, first)).some((r) => ["queued", "running"].includes(r.status))) continue;
    const wts = ((out.worktrees ?? []) as WorktreeRef[]).filter((w) => w.commits && existsSync(w.path));
    if (wts.some((w) => w.pending)) continue;
    if (!wts.length) continue;
    await releaseBranchRunAsync(app, first);
    released.push(first);
  }
  return released;
}

const SETTLE_AFTER_MS = 3600_000;
const SETTLE_ASKS = [...ROUND_ASKS, "work-deliver", "code-task", "code-sync"];

/**
 * Work the owner finished elsewhere, settled hourly so it stops waiting on them (docs/v2/loops/coding/coding-work.md):
 * - its branch is on origin with everything it committed, pushed by hand (not by omem's “推送”, which
 *   keeps the work open): it counts as confirmed, and what it left carries on to the next delegation
 *   on the branch, as after a confirm;
 * - a later delegation works on the same branch: it ends there, its open tasks pointing to the newer one.
 * Only work idle for an hour, with no round running and no Git operation stopped half way.
 */
export async function settleCodeWorks(app: App) {
  if (!moduleEnabled("coding")) return { pushed: [], superseded: [] };
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  const roots = await backgroundRows<{ id: string; created_at: string; open: number }>(app, "code-settle", `select id, created_at,
      (json_extract(output, '$.appliedAt') is null and json_extract(output, '$.discardedAt') is null and json_extract(output, '$.supersededBy') is null) open
    from runs where kind = 'code' and json_extract(input, '$.continueFrom') is null and json_extract(input, '$.branches') is null and created_at > ? order by created_at`, [since]);
  const branchesOf = async (id: string) => (((await getRun(app, id)).output.worktrees ?? []) as WorktreeRef[]).map((w) => `${w.space}\0${w.targetBranch ?? w.branch}`);
  const out = { pushed: [] as string[], superseded: [] as string[] };
  for (const r of roots.filter((x) => x.open)) {
    const list = await all<{ id: string; status: string; at: string }>(app.db, "select id, status, coalesce(finished_at, started_at, created_at) at from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?)", r.id, r.id);
    if (list.some((x) => ["queued", "running"].includes(x.status))) continue;
    if ((await all(app.db, "select 1 from runs where kind = 'review' and status in ('queued', 'running') and parent_id in (" + list.map(() => "?").join(",") + ")", ...list.map((x) => x.id))).length) continue;
    const lastAt = list.reduce((t, x) => (x.at > t ? x.at : t), r.created_at);
    if (Date.now() - Date.parse(lastAt) < SETTLE_AFTER_MS) continue;
    const first = await getRun(app, r.id);
    if (first.output.activeBranchSync || (first.output.syncPending as unknown[] | undefined)?.length) continue;
    const wts = (first.output.worktrees ?? []) as WorktreeRef[];
    if (!wts.length) continue;
    const settle = async (patch: Record<string, unknown>) => {
      for (const id of list.map((x) => x.id)) {
        await setRunOutput(app, id, patch);
        await cancelHostAsks(app, id, SETTLE_ASKS);
      }
      await releaseBranchRunAsync(app, r.id);
      for (const s of await worktreeSpacesOf(app, r.id)) { await dbStart(() => dropWorktreeSpace(app, s.id)); }
    };
    const pushed = await pushedOutside(app, await remoteOf(app, r.id), first.output, wts);
    if (pushed) {
      await settle({ appliedAt: new Date().toISOString(), settled: "pushed-outside", pushed: [...((first.output.pushed ?? []) as unknown[]), ...pushed] });
      out.pushed.push(r.id);
      continue;
    }
    const mine = new Set(await branchesOf(r.id));
    const later = await seqFind(roots, async (x) => x.id !== r.id && x.created_at > lastAt && (await branchesOf(x.id)).some((b) => mine.has(b)));
    if (!later) continue;
    const tasks = await import("../tasks/code-tasks.ts");
    for (const t of await tasks.listTasks(app, r.id))
      if (["todo", "coding", "verify", "disputed", "assistant", "owner"].includes(t.state))
        await tasks.updateTask(app, r.id, t.seq, { state: "wontdo" }, { by: "host", kind: "host", text: `同一分支上后来的交办 ${later.id} 接着做了` });
    await settle({ supersededBy: later.id, settled: "superseded" });
    out.superseded.push(r.id);
  }
  return out;
}

/** Each work branch on origin with all it committed, none of it pushed by omem: the branches as pushed, else null. */
async function pushedOutside(app: App, remote: Remote, out: Record<string, unknown>, wts: WorktreeRef[]) {
  const mine = wts.filter((w) => w.commits);
  if (!mine.length || mine.some((w) => w.pending)) return null;
  const delivered = new Set([
    ...((out.pushed ?? []) as { space: string; head?: string }[]).map((p) => `${p.space}\0${p.head}`),
    ...(((out.work as { delivered?: { branches: { space: string; head: string }[] }[] } | undefined)?.delivered ?? []).flatMap((d) => d.branches.map((b) => `${b.space}\0${b.head}`))),
  ]);
  const res: { space: string; branch: string; at: string; head: string; outside: true }[] = [];
  for (const wt of mine) {
    const root = (await findSpace(app, wt.space))?.rootPath;
    const tip = root && existsSync(root) ? tipOf(root, wt.branch) : null;
    if (!root || !tip || delivered.has(`${wt.space}\0${tip}`)) return null;
    await remote.fetch(root, wt.branch);
    const theirs = git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${wt.branch}`]).stdout.trim();
    if (!theirs || !ancestor(root, tip, theirs)) return null;
    res.push({ space: wt.space, branch: wt.branch, at: new Date().toISOString(), head: tip, outside: true });
  }
  return res;
}
