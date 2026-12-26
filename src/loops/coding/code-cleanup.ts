import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { git, gitAsync } from "../../core/git.ts";
import { findSpace } from "../../core/spaces.ts";
import { discardCodeRunAsync, worktreesOf } from "./code.ts";
import { getRun, runUser } from "../../kernel/agent/run/runs.ts";
import { json } from "../../core/util.ts";
import { roundsOf, type RoundRow } from "./tasks/code-works.ts";
import { workDirOf } from "./branch/workspaces.ts";
import { changeBase } from "./branch/code-branch.ts";

/**
 * Cleaning up after delegations (the assistant's `clean_code_runs`): what is left on disk and how to
 * let it go.
 *
 * - `discard`: a delegation never applied nor discarded whose worktrees are still there. Discarding
 *   removes them (a reused slot or the main directory is reset), the changes are gone.
 * - `receiver`: where an applied delegation landed when the target branch had no checkout, a
 *   worktree under `runs/<id>/applied/`; removing it drops what was applied and not committed.
 * - `stray`: a worktree under the runs directory whose delegation is gone, applied or discarded
 *   (left by a crash or an older version); removed, and the repository's worktree list pruned.
 */
export type CleanupItem = { kind: "discard" | "receiver" | "stray"; run: string; title: string; space: string; path: string; changed: number; branch?: string | null };

const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
const inside = (dir: string, p: string) => {
  const rel = relative(realOr(dir), realOr(p));
  return !!rel && !rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel);
};
const changedFiles = (path: string) => (existsSync(path) ? git(path, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean).length : 0);

type Chain = { first: RoundRow; rounds: RoundRow[]; busy: boolean };

/** All rounds by delegation, including any review still using its checkout. */
async function chains(app: App): Promise<Map<string, Chain>> {
  const reviews = await all<{ input: string; parent_id: string | null }>(app.db, "select input, parent_id from runs where kind = 'review' and status in ('queued','running')");
  const reviewing = new Set(reviews.map(r => json<{ codeRunId?: string }>(r.input, {}).codeRunId ?? r.parent_id));
  const byFirst = new Map<string, Chain>();
  for (const r of await roundsOf(app, null)) {
    const c: Chain = byFirst.get(r.root) ?? { first: r, rounds: [], busy: false };
    if (r.id === r.root) c.first = r;
    if (r.status === "running" || r.status === "queued" || reviewing.has(r.id)) c.busy = true;
    c.rounds.push(r);
    byFirst.set(r.root, c);
  }
  return byFirst;
}

/**
 * What can be cleaned for `userId` (null: everyone's), limited to `spaces` (null: all) and to the
 * delegations in `runIds` (any round's id) when given. Running delegations are left out.
 */
export async function cleanupCandidates(app: App, opts: { userId: string | null; spaces: Set<string> | null; runIds?: string[]; receivers?: boolean }): Promise<{ items: CleanupItem[]; running: { run: string; title: string }[] }> {
  const items: CleanupItem[] = [];
  const running: { run: string; title: string }[] = [];
  const wanted = opts.runIds?.length ? new Set(opts.runIds) : null;
  const visible = (space: string) => !opts.spaces || opts.spaces.has(space);
  const every = await chains(app);
  for (const c of [...every.values()].reverse()) {
    if (wanted && !c.rounds.some((r) => wanted.has(r.id))) continue;
    const latest = c.rounds.at(-1)!;
    const applied = c.rounds.find((r) => r.applied_at);
    const discarded = c.rounds.some((r) => r.discarded_at);
    const repos = json<string[]>(c.first.repos, c.first.space_id ? [c.first.space_id] : []).filter(visible);
    if (!repos.length) continue;
    if (opts.userId && await runUser(app, c.first.id) !== opts.userId) continue;
    if (c.busy) {
      running.push({ run: latest.id, title: latest.title });
      continue;
    }
    if (!applied && !discarded && !c.first.superseded) {
      for (const wt of (await worktreesOf(app, c.first.id)).filter((w) => repos.includes(w.space) && (existsSync(w.path) || w.commits))) {
        // A work branch's change is its commits; discarding deletes the branch when this delegation made it and never pushed it.
        const root = wt.commits ? (await findSpace(app, wt.space))?.rootPath : null;
        const changed = root ? git(root, ["diff", "--name-only", changeBase(root, wt, `refs/heads/${wt.branch}`), `refs/heads/${wt.branch}`]).stdout.split("\n").filter(Boolean).length : changedFiles(wt.path);
        items.push({ kind: "discard", run: latest.id, title: latest.title, space: wt.space, path: existsSync(wt.path) ? workDirOf(wt) : root ?? wt.path, changed, branch: wt.inPlace ? wt.targetBranch : wt.branch || null });
      }
    }
    if (applied && opts.receivers) {
      const targets = ((await getRun(app, applied.id)).output.appliedTo ?? (await getRun(app, c.first.id)).output.appliedTo ?? []) as { space: string; path: string; branch: string | null }[];
      for (const t of targets.filter((t) => repos.includes(t.space) && existsSync(t.path) && inside(join(app.runsDir, c.first.id, "applied"), t.path)))
        items.push({ kind: "receiver", run: c.first.id, title: c.first.title, space: t.space, path: t.path, changed: changedFiles(t.path), branch: t.branch });
    }
  }
  // Worktrees under the runs directory that no live delegation holds.
  for (const s of (await repoSpaces(app)).filter((s) => visible(s.id))) {
    const listed = git(s.rootPath, ["worktree", "list", "--porcelain", "-z"]);
    if (!listed.ok) continue;
    for (const block of listed.stdout.split("\0\0")) {
      const path = block.split("\0").find((f) => f.startsWith("worktree "))?.slice(9);
      if (!path || !inside(app.runsDir, path)) continue;
      const [run, where] = relative(realOr(app.runsDir), realOr(path)).split(/[\\/]/);
      if ((await all(app.db, "select 1 from study_directions where workspace_run_id=?", run)).length) continue;
      // A trial another device sent here gives its workspace back when its run ends (studies/remote-host.ts).
      if ((await all(app.db, "select 1 from runs where id=? and kind='peer-trial' and status in ('queued','running')", run)).length) continue;
      if (wanted && !wanted.has(run)) continue;
      if (items.some((i) => realOr(i.path) === realOr(path))) continue;
      const c = every.get(run);
      const live = c && (c.busy || !c.rounds.some((r) => r.discarded_at) && (where === "applied" || !c.rounds.some((r) => r.applied_at)));
      if (live) continue;
      if (c && opts.userId && await runUser(app, c.first.id) !== opts.userId) continue;
      items.push({ kind: "stray", run, title: c?.first.title ?? "（交办记录已不在）", space: s.id, path: resolve(path), changed: changedFiles(path) });
    }
  }
  return { items, running };
}

async function repoSpaces(app: App) {
  return (await all<{ id: string; root_path: string }>(app.db, "select id, root_path from spaces where kind = 'repo' and root_path is not null"))
    .filter((s) => existsSync(s.root_path))
    .map((s) => ({ id: s.id, rootPath: s.root_path }));
}

/** Clean exactly these items (from `cleanupCandidates`); returns what happened to each. */
export async function cleanItems(app: App, items: CleanupItem[]) {
  const done: string[] = [];
  const failed: string[] = [];
  for (const run of new Set(items.filter((i) => i.kind === "discard").map((i) => i.run))) {
    try {
      const root = String((await getRun(app, run)).input.continueFrom ?? run);
      const listed = new Set(items.filter(i => i.kind === "discard" && i.run === run).map(i => i.space));
      // A discard returns every workspace, even when the preview was filtered by repository.
      if ((await worktreesOf(app, root)).some(w => !listed.has(w.space))) {
        failed.push(`${run}：清单只列出了部分仓库，不能丢弃整次交办。请列出全部仓库后再确认`);
        continue;
      }
      await discardCodeRunAsync(app, run);
      done.push(`丢弃交办 ${run}`);
    } catch (e) {
      failed.push(`${run}：${(e as Error).message}`);
    }
  }
  for (const i of items.filter((i) => i.kind !== "discard")) {
    const root = (await findSpace(app, i.space))?.rootPath;
    if (!root) continue;
    const r = await gitAsync(root, ["worktree", "remove", "--force", i.path]);
    (r.ok || !existsSync(i.path) ? done : failed).push(r.ok || !existsSync(i.path) ? `删掉${i.kind === "receiver" ? "接收工作区" : "遗留工作区"} ${i.path}` : `${i.path}：${r.stderr.trim().slice(0, 300)}`);
  }
  for (const s of new Set(items.map((i) => i.space))) {
    const root = (await findSpace(app, s))?.rootPath;
    if (root) await gitAsync(root, ["worktree", "prune"]);
  }
  return { done, failed };
}
