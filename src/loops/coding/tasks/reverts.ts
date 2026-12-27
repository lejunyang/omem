import type { App } from "../../../core/app.ts";
import { git } from "../../../core/git.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { assertOwnRange } from "../branch/code-branch.ts";
import type { RevertOp } from "./state.ts";
import { taskLabel, workState, setWorkState, listTasks, getTask, addTask, updateTask, gitDirOf, listCheckpoints, tipRef, headsAt } from "./store.ts";

// ---- reverts --------------------------------------------------------------------------------------

/**
 * A task to revert before the next round codes: automatically when its verification found it broke
 * something (once per task), or on the owner's word. The task goes back to do, with the reason.
 */
export async function scheduleRevert(app: App, rootId: string, seq: number, reason: string, by: string, opts: { redo?: boolean } = {}) {
  const t = await getTask(app, rootId, seq);
  if (!Object.values(t.commits).some((l) => l.length)) throw new HttpError(409, `${taskLabel(seq)} 还没有提交，没有可回退的`);
  const w = await workState(app, rootId);
  if ((w.reverts ?? []).some((r) => r.seq === seq)) return t;
  await setWorkState(app, rootId, { reverts: [...(w.reverts ?? []), { seq, reason, by } as RevertOp] });
  const redo = opts.redo ?? true;
  return updateTask(app, rootId, seq, { state: redo ? "todo" : "reverted" }, { by, kind: "revert", text: `${redo ? "回退后重做" : "回退"}：${reason}` });
}

/**
 * The owner takes back a stretch, a file or a hunk (the next round does it first, docs/v2/loops/coding/coding-loop.md §5).
 * Checked now so a mistake is refused at once: the checkpoint exists, the revision is a commit of
 * the repository, the patch is a Git diff of one of the work's repositories.
 */
export async function scheduleWorkRevert(app: App, rootId: string, worktrees: WorktreeRef[], op: Omit<RevertOp, "by" | "reason"> & { reason?: string }, by: string) {
  const reason = op.reason?.trim() || "本人要求回退";
  let entry: RevertOp;
  if (op.checkpoint !== undefined) {
    if (!(await listCheckpoints(app, rootId)).some((c) => c.seq === op.checkpoint) && op.checkpoint !== 0) throw new HttpError(404, `没有检查点 ${op.checkpoint}`);
    await assertCheckpointRevert(app, worktrees, await headsAt(app, rootId, worktrees, op.checkpoint));
    entry = { checkpoint: op.checkpoint, reason, by };
  } else if (op.file) {
    const wt = worktrees.find((w) => w.space === op.file!.space);
    const dir = wt && await gitDirOf(app, wt);
    if (!dir) throw new HttpError(404, `这次交办没有改 ${op.file.space}`);
    if (!/^[0-9a-f]{7,64}$/.test(op.file.rev) || git(dir, ["cat-file", "-t", op.file.rev]).stdout.trim() !== "commit") throw new HttpError(400, `${op.file.rev} 不是这个仓库里的提交`);
    if (op.file.path.split("/").includes("..") || op.file.path.startsWith("/")) throw new HttpError(400, "文件路径不对");
    entry = { file: op.file, reason, by };
  } else if (op.patch) {
    if (!worktrees.some((w) => w.space === op.patch!.space)) throw new HttpError(404, `这次交办没有改 ${op.patch.space}`);
    if (!/^diff --git /.test(op.patch.text) || !/^@@ /m.test(op.patch.text)) throw new HttpError(400, "要回退的不是一段 Git 改动");
    entry = { patch: op.patch, reason, by };
  } else throw new HttpError(400, "要回退什么：检查点、文件或一段改动");
  const w = await workState(app, rootId);
  return setWorkState(app, rootId, { reverts: [...(w.reverts ?? []), entry] });
}

/** How a pending revert reads to people (the run page, the coder). */
export function revertLabel(r: RevertOp) {
  if (r.seq !== undefined) return `回退 ${taskLabel(r.seq)}`;
  if (r.checkpoint !== undefined) return r.checkpoint ? `回到检查点 ${r.checkpoint}` : "回到开始的样子";
  if (r.file) return `把 ${r.file.path} 恢复成 ${r.file.rev.slice(0, 8)} 时的样子`;
  return `回退 ${/^diff --git a\/(\S+)/.exec(r.patch!.text)?.[1] ?? "一段改动"} 里的一段`;
}

function commitsInHistory(dir: string, commits: string[], head: string) {
  return commits.every(commit => git(dir, ["merge-base", "--is-ancestor", commit, head]).ok);
}

/**
 * Whether a task's change can be taken back alone: no later commit of the work touches its files.
 * Otherwise reverting it would take later work with it, so the fix goes forward instead.
 */
export async function revertsCleanly(app: App, rootId: string, worktrees: WorktreeRef[], seq: number): Promise<boolean> {
  const t = await getTask(app, rootId, seq);
  for (const wt of worktrees) {
    const shas = t.commits[wt.space] ?? [];
    if (!shas.length) continue;
    const dir = await gitDirOf(app, wt);
    if (!dir || !commitsInHistory(dir, shas, "HEAD")) return false;
    const files = new Set(shas.flatMap((s) => git(dir, ["show", "--name-only", "--format=", s]).stdout.split("\n").filter(Boolean)));
    const later = git(dir, ["log", "--name-only", "--format=", `${shas.at(-1)}..HEAD`]).stdout.split("\n").filter(Boolean);
    if (later.some((f) => files.has(f))) return false;
  }
  return true;
}

/**
 * Before the coder starts: revert the scheduled tasks' commits in the worktrees, one commit per task
 * (`Omem-Revert: T3`). One that does not apply cleanly is left alone and goes forward as a fix.
 */
export async function applyReverts(app: App, rootId: string, worktrees: WorktreeRef[], log: (text: string) => void, identity: (dir: string) => string[]) {
  const w = await workState(app, rootId);
  const pending = w.reverts ?? [];
  if (!pending.length) return [];
  const done: string[] = [];
  const commit = (dir: string, message: string) => git(dir, [...identity(dir), "commit", "-q", "--no-verify", "-m", message]).ok;
  for (const r of pending) {
    if (r.seq === undefined) {
      const ok = await applyOtherRevert(app, rootId, worktrees, r, commit);
      log(ok ? `已${revertLabel(r)}` : `没能${revertLabel(r)}，改成一个修改项交给编码 Agent`);
      if (ok) done.push(revertLabel(r));
      continue;
    }
    const t = await getTask(app, rootId, r.seq);
    let ok = true;
    let reason = "回退和后来的改动冲突";
    const made: { dir: string; head: string }[] = [];
    for (const wt of worktrees) {
      const shas = t.commits[wt.space] ?? [];
      if (!shas.length) continue;
      const dir = wt.path;
      const head = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
      if (!commitsInHistory(dir, shas, head)) {
        reason = "修改项的旧提交已不在当前分支历史中";
        ok = false;
        break;
      }
      const rev = git(dir, ["revert", "--no-commit", ...[...shas].reverse()]);
      if (!rev.ok) {
        git(dir, ["revert", "--abort"]);
        git(dir, ["reset", "-q", "--hard", head]);
        ok = false;
        break;
      }
      const c = git(dir, [...identity(dir), "commit", "-q", "--no-verify", "--allow-empty", "-m", `回退 ${taskLabel(t.seq)}：${truncate(t.title, 60)}\n\n${truncate(r.reason, 1500)}\n\nOmem-Revert: ${taskLabel(t.seq)}`]);
      if (!c.ok) { git(dir, ["reset", "-q", "--hard", head]); ok = false; break; }
      made.push({ dir, head });
    }
    if (!ok) {
      for (const m of made) git(m.dir, ["reset", "-q", "--hard", m.head]);
      await updateTask(app, rootId, r.seq, {}, { by: "host", kind: "revert", text: `${reason}，没有回退；这一轮在现在的代码上改` });
      log(`${taskLabel(r.seq)}：${reason}，没有回退`);
      continue;
    }
    const kept = Object.fromEntries(Object.keys(t.commits).map((space) => [space, [] as string[]]));
    await updateTask(app, rootId, r.seq, { commits: kept, reverts: t.reverts + 1 }, { by: "host", kind: "revert", text: `已回退之前的提交：${Object.values(t.commits).flat().map((s) => s.slice(0, 8)).join("、")}` });
    log(`已回退 ${taskLabel(r.seq)}「${truncate(t.title, 40)}」`);
    done.push(revertLabel(r));
  }
  await setWorkState(app, rootId, { reverts: [] });
  return done;
}

/** Back to a checkpoint undoes only this delegation's commits (code-branch.ts assertOwnRange). */
async function assertCheckpointRevert(app: App, worktrees: WorktreeRef[], heads: Record<string, string>) {
  for (const wt of worktrees) {
    const dir = wt.commits ? await gitDirOf(app, wt) : null;
    if (dir && heads[wt.space]) assertOwnRange(dir, wt, heads[wt.space], tipRef(wt));
  }
}

/**
 * A checkpoint, a file or a hunk taken back, as one commit (`Omem-Revert: …`). Back to a checkpoint
 * reverses everything after it in one go, and the tasks done after it are marked reverted; a hunk
 * that no longer applies becomes a task for the coder, with the hunk and the reason.
 */
async function applyOtherRevert(app: App, rootId: string, worktrees: WorktreeRef[], r: RevertOp, commit: (dir: string, message: string) => boolean): Promise<boolean> {
  const trailer = `\n\n${truncate(r.reason, 1500)}\n\nOmem-Revert: ${revertLabel(r)}`;
  if (r.checkpoint !== undefined) {
    const heads = await headsAt(app, rootId, worktrees, r.checkpoint);
    try {
      await assertCheckpointRevert(app, worktrees, heads);
    } catch {
      return false;
    }
    let changed = false;
    for (const wt of worktrees) {
      const from = heads[wt.space];
      if (!from) continue;
      const diff = git(wt.path, ["diff", "--binary", from, "HEAD"]).stdout;
      if (!diff.trim()) continue;
      const applied = git(wt.path, ["apply", "-R", "--index", "-"], diff);
      if (!applied.ok || !commit(wt.path, `${revertLabel(r)}${trailer}`)) {
        git(wt.path, ["reset", "-q", "--hard", "HEAD"]);
        return false;
      }
      changed = true;
    }
    if (changed) for (const t of await listTasks(app, rootId)) {
      if ((t.checkpoint ?? 0) > r.checkpoint && ["done", "verify"].includes(t.state)) await updateTask(app, rootId, t.seq, { state: "reverted" }, { by: r.by, kind: "revert", text: `${revertLabel(r)}：${r.reason}` });
    }
    return true;
  }
  if (r.file) {
    const wt = worktrees.find((w) => w.space === r.file!.space);
    if (!wt) return false;
    const there = git(wt.path, ["cat-file", "-e", `${r.file.rev}:${r.file.path}`]).ok;
    const path = `:(literal)${r.file.path}`;
    const restored = there ? git(wt.path, ["checkout", r.file.rev, "--", path]) : git(wt.path, ["rm", "-q", "-f", "--ignore-unmatch", "--", path]);
    if (!restored.ok) return false;
    if (git(wt.path, ["diff", "--cached", "--quiet"]).ok) return true;
    if (!commit(wt.path, `${revertLabel(r)}${trailer}`)) { git(wt.path, ["reset", "-q", "--hard", "HEAD"]); return false; }
    return true;
  }
  const p = r.patch!;
  const wt = worktrees.find((w) => w.space === p.space);
  const text = p.text.endsWith("\n") ? p.text : `${p.text}\n`;
  const applied = wt ? git(wt.path, ["apply", "-R", "--3way", "--index", "-"], text) : null;
  if (wt && applied?.ok && commit(wt.path, `${revertLabel(r)}${trailer}`)) return true;
  if (wt) git(wt.path, ["reset", "-q", "--hard", "HEAD"]);
  // It no longer applies as it is: the coder takes it back by hand.
  await addTask(app, rootId, { title: `按本人的要求回退：${revertLabel(r).replace(/^回退 /, "")}`, doneWhen: `把下面这段改动退回去（代码已经变过，按意思回退，不要整段覆盖）。原因：${r.reason}\n\n\`\`\`diff\n${truncate(text, 6000)}\n\`\`\``, kind: "owner", origin: { note: r.reason } }, r.by);
  return false;
}
