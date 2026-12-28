import { requireReviewed } from "../review/required.ts";
import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, dbStart, run, withinTx } from "../../../core/db.ts";
import { git, gitAsync, resolveRef } from "../../../core/git.ts";
import { cancelHostAsks, ROUND_ASKS } from "../../../kernel/asks/asks.ts";
import { lapseWorkAsks } from "../../../kernel/asks/ask-expiry.ts";
import { findSpace, getSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { dropWorktreeSpace, worktreeSpacesOf } from "../branch/worktree-index.ts";
import { leasedTo, releaseWorkspace, workDirOf } from "../branch/workspaces.ts";
import { reviewingRounds } from "../branch/worktrees.ts";
import { roundsOf } from "../tasks/code-works.ts";
import { checkedOutAt, confirmBranchRun, isBranchWork, releaseBranchRun, releaseBranchRunAsync } from "../branch/code-branch.ts";
import { latestRound } from "../code-steer.ts";
import { type CodeInput, isBranchReview } from "./request.ts";
import { worktreesOf, patchFiles, type RepoResult } from "./worktrees.ts";
import { workRoundIds } from "./sync.ts";

function branchFromRef(ref: string): string | null {
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  if (ref.startsWith("refs/remotes/")) return ref.slice("refs/remotes/".length).split("/").slice(1).join("/");
  return null;
}

export type AppliedTarget = { space: string; path: string; branch: string | null; base?: string; head?: string };
type ApplyTarget = AppliedTarget & { root: string; file: string; create: boolean; newBranch?: boolean; start?: string; syncHead?: string; startCommit?: string };

/** Resolve the original branch without switching the user's checkout or writing anything. */
async function applyTargets(app: App, runId: string): Promise<ApplyTarget[]> {
  const r = await getRun(app, runId);
  const first = await getRun(app, String(r.input.continueFrom ?? r.id));
  if (r.kind !== "code" || r.status !== "done") throw new HttpError(400, "只能应用已完成的编码运行");
  if (isBranchReview(r)) throw new HttpError(400, "分支评审只给评审意见，没有可应用的改动；要改，基于该分支交办编码（from_branch）");
  requireReviewed(first);
  if (r.output.appliedAt || first.output.appliedAt) throw new HttpError(409, "这次交办已经应用过");
  if (r.output.discardedAt || first.output.discardedAt) throw new HttpError(409, "这次交办已经丢弃");
  // Applying a historical patch would also release the workspace holding the newer changes.
  if ((await latestRound(app, runId)).id !== runId) throw new HttpError(409, "这次交办已经续轮，请核对最新一轮的改动后再应用");
  if ((first.output.syncPending as unknown[] | undefined)?.length) throw new HttpError(409, "还有没处理完的 Git 冲突，先在提醒卡片里继续或放弃这次同步");
  const wts = await worktreesOf(app, first.id);
  const withPatch = (await patchFiles(app, runId)).filter(p => readFileSync(p.file, "utf8").trim());
  const missing = ((r.output.repos ?? []) as RepoResult[]).find(repo => repo.diffBytes > 0 && !withPatch.some(p => p.space === repo.space));
  if (missing) throw new HttpError(409, `${missing.space} 缺少本轮补丁，无法应用。编码工作区已保留`);
  // A space with only sync commits (a merge, a pull) is applied too, by fast-forward.
  const all = [...withPatch, ...wts.filter(w => w.syncHead && !withPatch.some(p => p.space === w.space)).map(w => ({ space: w.space, file: "" }))];
  const targets = await seqMap(all, async (p): Promise<ApplyTarget> => {
    const root = (await getSpace(app, p.space)).rootPath;
    if (!root) throw new HttpError(400, `空间 ${p.space} 没有关联目录`);
    const wt = wts.find(w => w.space === p.space);
    // Worked on in the main directory: the changes are already where they would be applied.
    if (wt?.inPlace) {
      const current = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || null;
      if (wt.targetBranch && current !== wt.targetBranch) throw new HttpError(409, `仓库主目录 ${root} 已不在分支 ${wt.targetBranch} 上（现在是 ${current ?? "游离 HEAD"}），切回去再应用`);
      return { space: p.space, file: "", root, path: root, branch: current, create: false };
    }
    const sync = wt?.syncHead ? { syncHead: wt.syncHead, startCommit: wt.start ?? wt.base } : {};
    const from = (first.input as CodeInput).fromBranches?.[p.space] ?? wt?.baseRef;
    const target = wt?.targetBranch !== undefined ? wt.targetBranch : from ? branchFromRef(resolveRef(root, from)?.ref ?? `refs/heads/${from.replace(/^refs\/heads\//, "").replace(/^origin\//, "")}`) : undefined;
    const current = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || null;
    if (!target) {
      if (target === null && wt?.base && git(root, ["rev-parse", "HEAD"]).stdout.trim() !== wt.base)
        throw new HttpError(409, `空间 ${p.space} 基于指定提交 ${wt.base.slice(0, 12)}，请核对接收版本后重试`);
      return { ...p, ...sync, root, path: root, branch: current, create: false };
    }
    if (!git(root, ["check-ref-format", `refs/heads/${target}`]).ok) throw new HttpError(400, "目标分支名称无效");
    const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
    if (!listed.ok) throw new HttpError(409, `读取 ${p.space} 的分支工作区失败：${listed.stderr}`);
    const checkedOut = listed.stdout.split("\0\0").map(block => block.split("\0")).find(fields => fields.includes(`branch refs/heads/${target}`));
    // Git lists paths with forward slashes on Windows; the native form is what the owner copies and compares.
    const listedPath = checkedOut?.find(f => f.startsWith("worktree "))?.slice(9);
    const path = listedPath ? resolve(listedPath) : undefined;
    if (path) {
      if (!existsSync(path)) throw new HttpError(409, `目标分支「${target}」的工作区不存在：${path}`);
      return { ...p, ...sync, root, path, branch: target, create: false };
    }
    const local = git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${target}`]).ok;
    const start = local ? `refs/heads/${target}` : resolveRef(root, from ?? target)?.ref;
    if (!start) throw new HttpError(409, `目标分支「${target}」不存在，不能应用`);
    return { ...p, ...sync, root, path: join(app.runsDir, first.id, "applied", p.space), branch: target, create: true, newBranch: !local, start };
  });
  // A directory another delegation is coding in (the main directory, lent “直接在主目录里改”): applying
  // there would mix both changes, and discarding that one would wipe this one out.
  for (const t of targets) {
    const by = t.create ? null : leasedTo(app, t.path);
    if (by && by !== first.id) throw new HttpError(409, `${t.path} 正借给交办 ${by}（直接在主目录里改），它还没应用或丢弃；现在应用会把两次的改动混在一起。先应用或丢弃那次交办，再应用这次`);
  }
  return targets;
}

/**
 * Folders an editor can open for a coding run (docs/v2/adapters/ide.md): its worktrees while they exist (a
 * reused slot by its own path), and where the change landed once applied.
 */
export async function codeFolders(app: App, runId: string): Promise<{ space: string; path: string; kind: "work" | "applied"; branch: string | null }[]> {
  const r = await getRun(app, runId);
  if (r.kind !== "code") return [];
  const rootId = String(r.input.continueFrom ?? r.id);
  const applied = ((await getRun(app, rootId)).output.appliedTo ?? r.output.appliedTo) as AppliedTarget[] | undefined;
  if (applied?.length) return applied.filter((t) => existsSync(t.path)).map((t) => ({ space: t.space, path: t.path, kind: "applied", branch: t.branch }));
  return seqFlatMap(await worktreesOf(app, rootId), async (w) => {
    if (existsSync(w.path)) return [{ space: w.space, path: workDirOf(w), kind: "work" as const, branch: w.branch || w.ref || null }];
    // A work branch between rounds: where it is checked out, if anywhere.
    const root = w.commits ? (await findSpace(app, w.space))?.rootPath : null;
    const at = root ? checkedOutAt(root, w.branch) : null;
    return at ? [{ space: w.space, path: at, kind: "work" as const, branch: w.branch }] : [];
  });
}

/**
 * The delegations whose folder (worktree, reused slot or applied target) `folder` is, newest first,
 * with their rounds: how an editor opened on that folder finds its run (docs/v2/adapters/ide.md).
 */
export async function codeRunsAt(app: App, folder: string, userId: string | null) {
  const norm = (p: string) => {
    let r = resolve(p);
    try {
      r = realpathSync(r);
    } catch {}
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const want = norm(folder);
  const roots = await all<{ id: string; user_id: string | null }>(app.db, "select id, user_id from runs where kind = 'code' and json_extract(input, '$.continueFrom') is null order by created_at desc limit 300");
  const out: { id: string; rounds: string[]; title: string; status: string; space: string | null; folder: "work" | "applied" }[] = [];
  for (const root of roots) {
    if (userId && root.user_id !== userId) continue;
    const hit = (await codeFolders(app, root.id)).find((f) => norm(f.path) === want);
    if (!hit) continue;
    const rounds = (await all<{ id: string }>(app.db, "select id from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?) order by created_at", root.id, root.id)).map((x) => x.id);
    const last = await getRun(app, rounds.at(-1)!);
    out.push({ id: last.id, rounds, title: last.title, status: last.status, space: last.spaceId, folder: hit.kind });
  }
  return out;
}

/** Preview for the confirmation dialog; creating branch worktrees happens only on apply. */
export async function codeApplyTargets(app: App, runId: string): Promise<AppliedTarget[]> {
  const wts = await worktreesOf(app, String((await getRun(app, runId)).input.continueFrom ?? runId));
  // A work branch is pushed, not applied: where it is checked out (or the repository), and its name.
  if (isBranchWork(wts)) return seqMap(wts.filter((w) => w.commits), async (w) => {
    const root = (await findSpace(app, w.space))?.rootPath ?? "";
    return { space: w.space, path: (root && checkedOutAt(root, w.branch)) || root, branch: w.branch };
  });
  return (await applyTargets(app, runId)).map(({ space, path, branch }) => ({ space, path, branch }));
}

/** Remove the run's worktrees and branches, and the temporary index of what they changed. */
async function* worktreeRemoval(app: App, leasedBy: string, opts: { applied?: boolean } = {}) {
  for (const wt of await worktreesOf(app, leasedBy)) {
    if (wt.commits) continue;
    const root = (await findSpace(app, wt.space))?.rootPath;
    if (!root || !existsSync(root)) continue;
    // A reusable slot is reset and kept for the next run; the main directory keeps an applied run's changes.
    if (!releaseWorkspace(leasedBy, wt, { keep: opts.applied && wt.inPlace })) {
      if (existsSync(wt.path)) yield { root, args: ["worktree", "remove", "--force", wt.path] };
      else yield { root, args: ["worktree", "prune"] };
    }
    if (wt.branch) yield { root, args: ["branch", "-D", wt.branch] };
  }
  for (const s of await worktreeSpacesOf(app, leasedBy)) { await dbStart(() => dropWorktreeSpace(app, s.id)); }
}

async function removeWorktrees(app: App, runId: string, opts: { applied?: boolean } = {}) {
  for await (const { root, args } of worktreeRemoval(app, runId, opts)) git(root, args);
}

async function removeWorktreesAsync(app: App, runId: string, opts: { applied?: boolean } = {}) {
  for await (const { root, args } of worktreeRemoval(app, runId, opts)) await gitAsync(root, args);
}

/**
 * Apply a finished run's patches to the user's working trees as uncommitted changes, every
 * repository or none (all are checked first). The worktrees are removed afterwards; the
 * patches stay with the run.
 *
 * `keepWorking` (“先应用到原分支，再接着改”): the worktrees stay for the next round. What was
 * applied is committed there and becomes the new start, so later rounds' diffs (and the next
 * apply) hold only what came after.
 */
export async function applyCodeRun(app: App, runId: string, opts: { keepWorking?: boolean; squash?: string; force?: boolean; spaces?: string[] } = {}) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const r = await getRun(app, runId);
  if (isBranchWork(await worktreesOf(app, String(r.input.continueFrom ?? r.id)))) {
    // The commits are on the branch already (and in the main directory when it has the branch).
    if (opts.keepWorking) return { applied: false, spaces: [] as string[], targets: [] as AppliedTarget[] };
    if (r.kind !== "code" || isBranchReview(r)) throw new HttpError(400, "只有编码交办能确认");
    return confirmBranchRun(app, runId, { squash: opts.squash, force: opts.force, spaces: opts.spaces });
  }
  const targets = await applyTargets(app, runId);
  if (!targets.length) throw new HttpError(404, "没有可应用的改动");
  const created: (ApplyTarget & { createdHead: string })[] = [];
  const forwarded: { target: ApplyTarget; before: string }[] = [];
  const applied: string[] = [];
  let applying = false;
  try {
    for (const t of targets.filter(t => t.create)) {
      mkdirSync(dirname(t.path), { recursive: true });
      const made = git(t.root, ["worktree", "add", ...(t.newBranch ? ["-b", t.branch!] : []), t.path, t.newBranch ? t.start! : t.branch!]);
      if (!made.ok) throw new HttpError(409, `为目标分支「${t.branch}」建立工作区失败：${made.stderr}`);
      created.push({ ...t, createdHead: git(t.path, ["rev-parse", "HEAD"]).stdout.trim() });
    }
    for (const t of targets) {
      if (t.branch && git(t.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() !== t.branch)
        throw new HttpError(409, `接收目录 ${t.path} 的分支已变化，请重新应用`);
      // The target may have advanced within the synced history, or already contain it.
      const at = git(t.path, ["rev-parse", "HEAD"]).stdout.trim();
      if (t.syncHead && !git(t.path, ["merge-base", "--is-ancestor", at, t.syncHead]).ok && !git(t.path, ["merge-base", "--is-ancestor", t.syncHead, at]).ok)
        throw new HttpError(409, `${t.branch ?? t.space} 在交办之后有了新提交，同步的结果不能直接快进；点“移到目标分支最新提交”重做一次再应用`);
    }
    // Fast-forward first (the patch is relative to the synced commits), undone if a patch then fails.
    for (const t of targets.filter(t => t.syncHead)) {
      const before = git(t.path, ["rev-parse", "HEAD"]).stdout.trim();
      const ff = git(t.path, ["merge", "--ff-only", t.syncHead!]);
      if (!ff.ok) throw new HttpError(409, `快进 ${t.branch ?? t.space} 失败（接收目录里的修改和同步的提交冲突？）：${ff.stderr.slice(0, 800)}`);
      if (git(t.path, ["rev-parse", "HEAD"]).stdout.trim() !== before) forwarded.push({ target: t, before });
    }
    for (const t of targets.filter(t => t.file)) {
      const check = git(t.path, ["apply", "--check", "--3way", t.file]);
      if (!check.ok) throw new HttpError(409, `${targets.length > 1 ? `${t.space}：` : ""}无法干净应用到 ${t.branch ?? "指定版本"}（${t.path}）：${check.stderr.slice(0, 1000)}；目标分支变了的话，点“移到目标分支最新提交”重做一次`);
    }
    applying = true;
    for (const t of targets.filter(t => t.file)) {
      const res = git(t.path, ["apply", "--3way", t.file]);
      if (!res.ok) throw new HttpError(409, `应用到 ${t.path} 失败${applied.length ? `（${applied.join("、")} 已应用）` : ""}：${res.stderr.slice(0, 1000)}`);
      applied.push(t.space);
    }
  } catch (error) {
    // Preflight failed: remove only the clean worktrees/branches this attempt created.
    // After application starts, retain every destination for recovery, even on failure.
    if (!applying) for (const { target, before } of forwarded.reverse()) git(target.path, ["reset", "-q", "--keep", before]);
    if (!applying) for (const t of created.reverse()) {
      const removed = await gitAsync(t.root, ["worktree", "remove", t.path]);
      if (removed.ok && t.newBranch && git(t.root, ["rev-parse", `refs/heads/${t.branch}`]).stdout.trim() === t.createdHead)
        git(t.root, ["branch", "-D", t.branch!]);
    }
    throw error;
  }
  // The patch is still uncommitted here; preserve its receiving base for later Git observations.
  const appliedTo = await seqMap(targets, async ({ space, path, branch }) => {
    const wt = (await worktreesOf(app, String(r.input.continueFrom ?? r.id))).find((w) => w.space === space);
    return { space, path, branch, base: wt?.inPlace ? wt.start ?? wt.base : git(path, ["rev-parse", "HEAD"]).stdout.trim() };
  });
  const appliedAt = new Date().toISOString();
  const firstId = String(r.input.continueFrom ?? r.id);
  if (opts.keepWorking) {
    const wts = await worktreesOf(app, firstId);
    for (const wt of wts) {
      // The main directory's branch is the owner's: nothing committed there, the work just goes on.
      if (!targets.some((t) => t.space === wt.space) || wt.inPlace) continue;
      git(wt.path, ["add", "-A"]);
      const id = git(wt.path, ["config", "user.email"]).stdout.trim() ? [] : ["-c", "user.name=omem", "-c", "user.email=omem@localhost"];
      const c = git(wt.path, [...id, "commit", "-q", "--no-verify", "--allow-empty", "-m", `omem: 已应用到 ${appliedTo.find((t) => t.space === wt.space)?.branch ?? "原分支"}（第 ${r.input.round ?? 1} 轮）`]);
      if (!c.ok) throw new HttpError(409, `已应用，但没能在工作区 ${wt.path} 记下应用的位置：${c.stderr.slice(0, 400)}`);
      wt.start = git(wt.path, ["rev-parse", "HEAD"]).stdout.trim();
      wt.syncHead = undefined;
    }
    await setRunOutput(app, firstId, { worktrees: wts, partlyAppliedTo: appliedTo, partlyAppliedAt: appliedAt });
    // Shown on the run page like a full apply (where it landed, commit there); the work goes on.
    await setRunOutput(app, runId, { appliedTo, partlyAppliedAt: appliedAt });
    await cancelHostAsks(app, runId, ROUND_ASKS);
    return { applied: true, spaces: applied, targets: appliedTo };
  }
  for (const id of new Set([firstId, runId])) await setRunOutput(app, id, { appliedAt, appliedTo });
  await removeWorktreesAsync(app, firstId, { applied: true });
  for (const id of await workRoundIds(app, firstId)) await cancelHostAsks(app, id, ROUND_ASKS);
  // Questions its agents still had open lapse with it (ask-expiry.ts).
  await lapseWorkAsks(app, firstId);
  return { applied: true, spaces: applied, targets: appliedTo };
}

/** Recheck the cleanup list and close the delegation before releasing its workspaces outside the transaction. */
async function beginDiscard(app: App, runId: string, listed?: ReadonlySet<string>) {
  return withinTx(app.db, async () => {
    const r = await getRun(app, runId);
    const first = String(r.input.continueFrom ?? r.id);
    await (await import("../checks/recheck-guard.ts")).requireRecheckIdle(app, first);
    const root = first === runId ? r : await getRun(app, first);
    if (root.output.appliedAt && (listed || isBranchWork(await worktreesOf(app, first)))) throw new HttpError(409, "这次交办已经确认过");
    const work = await roundsOf(app, [first]);
    const reviewing = listed && await reviewingRounds(app);
    if (work.some(w => ((listed || w.id !== runId) && (w.status === "queued" || w.status === "running")) || reviewing?.has(w.id)))
      throw new HttpError(409, "这次交办还有进行中的编码或评审，不能丢弃");
    if (listed) {
      if (work.at(-1)?.id !== runId || root.output.discardedAt || root.output.supersededBy)
        throw new HttpError(409, "交办状态已变化，请重新核对最新一轮");
      if ((await worktreesOf(app, first)).some(w => !listed.has(w.space)))
        throw new HttpError(409, "清单只列出了部分仓库，不能丢弃整次交办。请列出全部仓库后再确认");
    }
    const discardedAt = new Date().toISOString();
    // Mirror the decision on the lease holder without firing a second code.discarded rule.
    if (first !== runId) await run(app.db, "update runs set output = ? where id = ?", JSON.stringify({ ...root.output, discardedAt }), first);
    await setRunOutput(app, runId, { discardedAt });
    return first;
  });
}

export async function discardCodeRun(app: App, runId: string) {
  const first = await beginDiscard(app, runId);
  await releaseBranchRun(app, first, { discard: true });
  await removeWorktrees(app, first);
  await finishDiscard(app, first);
}

async function finishDiscard(app: App, first: string) {
  for (const id of await workRoundIds(app, first)) await cancelHostAsks(app, id, [...ROUND_ASKS, "code-sync", "work-deliver", "design-confirm"]);
  await lapseWorkAsks(app, first);
}

/** Background cleanup waits for Git without blocking other runs. */
export async function discardCodeRunAsync(app: App, runId: string, listed?: ReadonlySet<string>) {
  const first = await beginDiscard(app, runId, listed);
  await releaseBranchRunAsync(app, first, { discard: true });
  await removeWorktreesAsync(app, first);
  await finishDiscard(app, first);
}
