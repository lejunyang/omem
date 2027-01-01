import { seqMap } from "../../../core/seq.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { App } from "../../../core/app.ts";
import { git, gitAsync, SANDBOXED_TREE, TREE_GUARD } from "../../../core/git.ts";
import { getSpace, type Space } from "../../../core/spaces.ts";
import { now, sha256 } from "../../../core/util.ts";
import type { WorkspaceMounts } from "../../../kernel/agent/sandbox/sandbox.ts";
import { sandboxExclusion } from "../../../kernel/agent/sandbox/own-sandbox.ts";
import { memberGitMount, personIdentity, worktreeAdmin } from "../../../kernel/agent/git/member-git.ts";
import { getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { delegationInSandbox } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import type { WorktreeRef } from "./worktree-index.ts";

/**
 * Workspaces for delegated coding (docs/v2/adapters/ide.md). A new worktree per delegation has no
 * dependencies installed, so omem keeps a few long-lived worktrees per repository under
 * `<data>/workspaces/<space>/<n>` and lends them to runs: made on first need, up to MAX_POOL, and
 * when all are taken an idle one (its run not running, clean, its HEAD on some branch) is taken
 * back. Nothing to configure but the setup command, which defaults by the lockfile.
 *
 * A lease is a file in the worktree's own git directory naming the run; the run reaches the slot
 * through a link at its usual place (`runs/<id>/work/<space>`), so a lease is held exactly while
 * that link exists. Releasing resets the slot (tracked and untracked files, not ignored ones) and
 * removes the link. The setup command runs in any worktree whose lockfiles changed since it last ran.
 *
 * Older settings (`pool`, `workspaces`: the owner's own worktrees, `inPlace`: the main directory)
 * no longer lend anything; runs that hold such a slot still give it back the same way.
 */
export type WorkspaceSettings = { setupCommand?: string };

type Lease = { run: string; space: string; prev: string | null; at: string };
export type WorkspaceSlot = { path: string; state: "free" | "leased" | "invalid" | "dirty"; run?: string; branch?: string | null; reason?: string };

export const MAX_POOL = 4;
const LEASE = "omem-lease.json";
const SETUP = "omem-setup";
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "go.sum", "poetry.lock", "uv.lock", "Pipfile.lock", "requirements*.txt", "Gemfile.lock", "composer.lock", "pubspec.lock", "Podfile.lock", "gradle.lockfile"];
/** What prepares dependencies when the space names no command: by the lockfile at the top. */
const AUTO_SETUP: [string, string][] = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile --prefer-offline"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["bun.lock", "bun install --frozen-lockfile"],
  ["bun.lockb", "bun install --frozen-lockfile"],
  ["package-lock.json", "npm ci"],
];

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
// Git lists physical paths even when the service reached the same checkout through a linked home.
export const sameWorktree = (a: string, b: string) => {
  const left = real(a), right = real(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
};
const gitDir = (dir: string) => {
  const r = git(dir, ["rev-parse", "--absolute-git-dir"]);
  return r.ok ? r.stdout.trim() : null;
};
const commonDir = (dir: string) => {
  const r = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return r.ok ? real(r.stdout.trim()) : null;
};
const isLink = (p: string) => !!lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink();
const dirty = (path: string) => git(path, ["status", "--porcelain"]).stdout.trim() !== "";

/** Whether a path in a worktree leads out of it: what a link there points to is this host's, not the work's. */
export function leavesTree(dir: string, file: string) {
  const inside = relative(real(dir), real(file));
  return inside.startsWith("..") || isAbsolute(inside);
}

/** Where processes for a worktree run: the slot itself for a leased one (tools resolve links differently). */
export function workDirOf(wt: { path: string }) {
  return isLink(wt.path) ? real(wt.path) : wt.path;
}

/** The review entry point grants read access to its original trees, including inline checkouts. */
export function reviewWorkspace(app: App, root: string, worktrees: WorktreeRef[], cwd?: string) {
  return { cwd: cwd ?? (worktrees.length > 1 ? join(app.runsDir, root, "work") : worktrees[0] && workDirOf(worktrees[0])),
    worktrees, worktreeAccess: "read" as const };
}

/**
 * Mount only host-assigned trees. The checkout being edited cannot choose its Git mount via .git. `within`: for a
 * delegation that stays in the sandbox, nothing its own files choose is mounted either (a link out of the tree), and
 * where it has no Git directory of its own the pointer the host's Git follows is read-only.
 */
export async function workspaceMounts(app: App, trees: (Pick<WorktreeRef, "space" | "path" | "slot"> & Partial<Pick<WorktreeRef, "branch" | "commits">>)[], runId?: string, access: "read" | "write" = "write", within = false): Promise<WorkspaceMounts> {
  const ro = new Set<string>();
  const links: NonNullable<WorkspaceMounts["links"]> = [];
  const pointers: NonNullable<WorkspaceMounts["pointers"]> = [];
  const metadata: string[] = [];
  const workdirs = await seqMap(trees, async tree => {
    const root = (await getSpace(app, tree.space)).rootPath;
    const common = root && commonDir(root);
    if (!common) throw new Error(`找不到 ${tree.space} 的 Git 公共目录`);
    ro.add(common);
    const dir = tree.slot ?? tree.path;
    if (isLink(dir)) throw new Error(`工作树目录变成了符号链接：${dir}`);
    const target = realpathSync(dir);
    if (access === "write" && runId && tree.commits) {
      const mount = await memberGitMount(app, runId, tree.space, target, common, tree.branch);
      metadata.push(mount.dir);
      pointers.push({ source: mount.pointer, path: join(target, ".git") });
    } else if (within) ro.add(join(target, ".git"));
    // Recreate this run's links in the hidden data directory without exposing the host parent.
    if (trees.length > 1 && tree.slot) links.push({ path: join(realpathSync(dirname(tree.path)), basename(tree.path)), target });
    return target;
  });
  if (access === "read") {
    const roots = [...ro, ...workdirs];
    return { ro: roots, rw: [], links, ignored: workdirs.flatMap(dir => ignoredDirs(dir, !within, roots)) };
  }
  return { ro: [...ro], rw: [...workdirs, ...metadata], links, ...(pointers.length ? { pointers } : {}) };
}

/**
 * The folders Git ignores in a worktree (dependencies, caches, build output), a linked one by the folder it
 * leads to (a worktree's node_modules linked to the main checkout's): what a read-only review may still
 * write, as running its tests does (vitest's `node_modules/.vite-temp`). Tracked files stay read-only.
 * `links`: false leaves the linked ones out.
 */
export function ignoredDirs(dir: string, links = true, readOnly: readonly string[] = [real(dir)]): string[] {
  const r = git(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"]);
  if (!r.ok) return [];
  const out: string[] = [];
  for (const entry of r.stdout.split("\n").filter(Boolean).slice(0, 200)) {
    const path = join(dir, entry.replace(/\/$/, ""));
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        if (!links) continue;
        const target = realpathSync(path);
        // Git ignored the link, not its target. Each assigned tree reports its own real
        // caches, so a link must never open its sources, submodules or Git metadata.
        if (readOnly.some(root => target === root || target.startsWith(root + sep))) continue;
        if (statSync(target).isDirectory()) out.push(target);
      } else if (st.isDirectory()) out.push(path);
    } catch { /* gone meanwhile, or a link leading nowhere */ }
  }
  return [...new Set(out)];
}

export function managedSlot(app: App, repoId: string, n: number) {
  return join(app.home, "workspaces", repoId, String(n));
}

/** Back to the repository's own commit with nothing ignored left either: a tree another person's sandboxed delegation wrote. */
const cleared = (head: string) => [["reset", "-q", "--hard"], ["checkout", "-q", "--detach", head], ["clean", "-ffdqx"]];

/** The delegation decides which Git login can fetch or push. The owner can additionally
 * require isolation of repository scripts, including on a delegation started before the change. */
export async function repositorySandbox(app: App, runId: string) {
  if (await delegationInSandbox(app, runId)) return { userId: await runUser(app, runId), member: true };
  const settings = app.config.agents.ownSandbox;
  if (settings.mode !== "require") return;
  const run = await getRun(app, runId);
  // A coding helper prepares its round's dependencies, and a trial of the change (tour/trial.ts) runs its checks. Other users of the shared
  // workspace pool, such as the prototype quick check, follow their own run kind.
  if (sandboxExclusion(settings, run.input.helperOf || run.kind === "coding-trial" ? "code" : run.kind)) return;
  const userId = await runUser(app, runId);
  if (userId === (await hostAccount(app)).userId) return { userId, member: false };
}

/** A lease can predate the owner's switch to require. Mark it before the next operation
 * without cleaning the user's existing changes, or writing to a checkout it points at. */
function guardExisting(wt: WorktreeRef, common: string, userId: string) {
  if (wt.inPlace) throw new Error("旧交办使用原仓库目录，沙箱需要独立的 Git 工作树。请保留原目录里的改动，重新发起交办。");
  const dir = wt.slot ?? wt.path;
  if (isLink(dir)) throw new Error(`工作树目录变成了符号链接：${dir}`);
  const tree = realpathSync(dir);
  const mark = join(worktreeAdmin(tree, common), SANDBOXED_TREE);
  if (wt.slot && realpathSync(wt.path) !== tree) throw new Error("工作树链接与登记的工作区不一致");
  if (!existsSync(mark)) writeFileSync(mark, userId, { flag: "wx" });
  return tree;
}

export async function guardResumedTree(app: App, root: string, runId: string, wt: WorktreeRef) {
  const scope = await repositorySandbox(app, runId);
  if (!scope) return;
  const common = commonDir(root);
  if (!common) throw new Error(`找不到 ${wt.space} 的 Git 公共目录`);
  guardExisting(wt, common, scope.userId);
}

/** No repository script needs the original config or remotes, including those in a
 * review or a prototype that can read Git but cannot commit back to the branch. */
export async function repositoryMounts(app: App, actor: string, userId: string, wt: WorktreeRef): Promise<WorkspaceMounts> {
  const root = (await getSpace(app, wt.space)).rootPath;
  const common = root && commonDir(root);
  if (!common) throw new Error(`找不到 ${wt.space} 的 Git 公共目录`);
  const target = guardExisting(wt, common, userId);
  const review = !wt.commits && wt.tip !== undefined ? { base: wt.base, tip: wt.tip } : undefined;
  const mount = await memberGitMount(app, actor, wt.space, target, common, wt.branch, review);
  const ro = [join(common, "objects")], rw = [target];
  (wt.commits ? rw : ro).push(mount.dir);
  return { ro, rw, pointers: [{ source: mount.pointer, path: join(target, ".git") }] };
}

/**
 * A slot's next run takes over what Git ignores there (dependencies, build output), and runs it. What a sandboxed
 * delegation left is only for that person's next sandboxed one: anyone else gets the tree without it. The mark also
 * keeps the host's own Git from running anything out of the tree, and commits there in that person's name (core/git.ts treeArgs).
 */
async function handOver(app: App, root: string, runId: string, dir: string) {
  const admin = gitDir(dir)!, mark = join(admin, SANDBOXED_TREE);
  const scope = await repositorySandbox(app, runId);
  const by = scope?.userId ?? "";
  const before = existsSync(mark) ? readFileSync(mark, "utf8").split("\n")[0] : "";
  if (before && before !== by) {
    for (const args of cleared(git(root, ["rev-parse", "HEAD"]).stdout.trim())) {
      const result = git(dir, args);
      if (!result.ok) throw new Error("清理沙箱工作区失败：" + result.stderr.trim());
    }
    rmSync(join(admin, SETUP), { force: true });
  }
  const who = scope?.member && await personIdentity(app, by);
  if (by) writeFileSync(mark, who ? [by, who.name, who.email].join("\n") : by);
  else rmSync(mark, { force: true });
}

/** A worktree of the run's own at `path`, detached at `commit`, where no slot could be lent. */
export async function addTree(app: App, root: string, runId: string, path: string, commit: string) {
  const made = git(root, [...(await repositorySandbox(app, runId) ? TREE_GUARD : []), "worktree", "add", "-q", "--detach", path, commit]);
  if (made.ok) await handOver(app, root, runId, path);
  return made;
}

/** The same leases as coding runs, with timed Git for study request/worker paths. */
export async function leaseWorkspaceAsync(app: App, repo: Space, runId: string, link: string) {
  const call = (dir: string, args: string[]) => gitAsync(dir, args, { timeoutMs: 30_000 });
  const root = repo.rootPath!;
  const common = await call(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common.ok) throw new Error(common.stderr.trim());
  for (const path of slots(app, repo)) {
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      const made = await call(root, ["worktree", "add", "-q", "--detach", path, "HEAD"]);
      if (!made.ok) continue;
    }
    const top = await call(path, ["rev-parse", "--show-toplevel"]);
    const shared = await call(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (!top.ok || real(top.stdout.trim()) !== real(path) || !shared.ok || real(shared.stdout.trim()) !== real(common.stdout.trim())) continue;
    const dir = await call(path, ["rev-parse", "--absolute-git-dir"]);
    if (!dir.ok) continue;
    const file = join(dir.stdout.trim(), LEASE);
    if (holder(app, path, file)) continue;
    rmSync(file, { force: true });
    try { writeFileSync(file, JSON.stringify({ run: runId, space: repo.id, prev: null, at: now() } satisfies Lease), { flag: "wx" }); }
    catch { continue; }
    try {
      const mark = join(dir.stdout.trim(), SANDBOXED_TREE);
      if (existsSync(mark)) {
        for (const args of cleared((await call(root, ["rev-parse", "HEAD"])).stdout.trim())) {
          const r = await call(path, args);
          if (!r.ok) throw new Error(r.stderr);
        }
        for (const left of [mark, join(dir.stdout.trim(), SETUP)]) rmSync(left, { force: true });
      }
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(path, link, process.platform === "win32" ? "junction" : "dir");
      return { path };
    } catch (e) { rmSync(file, { force: true }); throw e; }
  }
  return null;
}

/** Release only a lease still held by this run; never reset an owner's checkout. */
export async function releaseWorkspaceAsync(runId: string, wt: { path: string; slot?: string }) {
  if (!wt.slot) return false;
  if (isLink(wt.path)) unlinkSync(wt.path);
  if (!existsSync(wt.slot)) return true;
  const dir = await gitAsync(wt.slot, ["rev-parse", "--absolute-git-dir"], { timeoutMs: 5000 });
  if (!dir.ok) throw new Error(dir.stderr);
  const file = join(dir.stdout.trim(), LEASE);
  if (readLease(file)?.run !== runId) return true;
  for (const args of [["reset", "-q", "--hard"], ["clean", "-ffdqx"], ["checkout", "-q", "--detach"]]) {
    const r = await gitAsync(wt.slot, args, { timeoutMs: 30_000 });
    if (!r.ok) throw new Error(r.stderr);
  }
  rmSync(file, { force: true });
  return true;
}

const slots = (app: App, repo: Space) => Array.from({ length: MAX_POOL }, (_, i) => managedSlot(app, repo.id, i + 1));

/** The setup command for a worktree of `repo`: the space's, else by its lockfile; null for none. */
export function setupCommandFor(repo: Space, dir: string): string | null {
  const named = String((repo.settings as WorkspaceSettings).setupCommand ?? "").trim();
  if (named) return named === "none" ? null : named;
  return AUTO_SETUP.find(([file]) => existsSync(join(dir, file)))?.[1] ?? null;
}

/** Why a slot cannot be lent to runs of `root`'s repository, or null. */
function unusable(root: string, path: string) {
  const top = git(path, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || real(top.stdout.trim()) !== real(path)) return "不是 Git 工作区的根目录";
  if (commonDir(path) !== commonDir(root)) return "不是这个仓库的工作区";
  return null;
}

function readLease(file: string): Lease | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Lease;
  } catch {
    return null;
  }
}

/** The run holding a slot: its link still points there. A lease whose link is gone is stale. */
function holder(app: App, slot: string, file: string) {
  const lease = readLease(file);
  if (!lease) return null;
  const link = join(app.runsDir, lease.run, "work", lease.space);
  return isLink(link) && real(link) === real(slot) ? lease.run : null;
}

/** The run a worktree (the main directory included) is lent to right now, or null. */
export function leasedTo(app: App, path: string) {
  const dir = existsSync(path) ? gitDir(path) : null;
  return dir ? holder(app, path, join(dir, LEASE)) : null;
}

/** The repository's workspaces made so far and their state (settings page). */
export function listWorkspaces(app: App, repo: Space): WorkspaceSlot[] {
  const root = repo.rootPath;
  return slots(app, repo).filter((p) => existsSync(p)).map((path) => {
    const reason = root ? unusable(root, path) : "空间没有关联仓库";
    if (reason) return { path, state: "invalid" as const, reason };
    const branch = git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || null;
    const run = holder(app, path, join(gitDir(path)!, LEASE));
    if (run) return { path, state: "leased" as const, run, branch };
    return dirty(path) ? { path, state: "dirty" as const, branch, reason: "有上次留下的改动，下次借出时清掉" } : { path, state: "free" as const, branch };
  });
}

/** HEAD is on some branch, so moving the slot elsewhere loses nothing. */
const parked = (path: string) => !!git(path, ["for-each-ref", "--count=1", "--contains", "HEAD", "refs/heads"]).stdout.trim();

/**
 * Lend run `runId` a slot of `repo` and link it at `link`: a free one, else a new one (up to
 * MAX_POOL), else one whose run is idle (`idle(run)`) and that is clean with its HEAD on a branch,
 * taken back from that run (its link goes; its next round leases again). Null when none: the
 * caller makes a worktree of its own. The slot keeps whatever is checked out; the caller moves it.
 */
export async function leaseWorkspace(app: App, repo: Space, runId: string, link: string, log: (text: string) => void, opts: { idle?: (run: string) => boolean | Promise<boolean> } = {}): Promise<{ path: string } | null> {
  const root = repo.rootPath!;
  const take = async (path: string, from?: string) => {
    const reason = unusable(root, path);
    if (reason) {
      log(`跳过工作区 ${path}：${reason}`);
      return null;
    }
    const file = join(gitDir(path)!, LEASE);
    const held = holder(app, path, file);
    if (held && held !== from) return null;
    if (from) {
      try {
        unlinkSync(join(app.runsDir, from, "work", repo.id));
      } catch {}
    }
    rmSync(file, { force: true });
    try {
      writeFileSync(file, JSON.stringify({ run: runId, space: repo.id, prev: null, at: now() } satisfies Lease), { flag: "wx" });
    } catch {
      return null;
    }
    try { await handOver(app, root, runId, path); }
    catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
    // Leftovers of a run that stopped half way; ignored files (dependencies) stay.
    if (dirty(path)) {
      git(path, ["reset", "-q", "--hard"]);
      git(path, ["clean", "-fdq"]);
    }
    try {
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(path, link, process.platform === "win32" ? "junction" : "dir");
    } catch (e) {
      rmSync(file, { force: true });
      log(`没能链接工作区 ${path}：${(e as Error).message}`);
      return null;
    }
    if (from) log(`收回交办 ${from} 闲着的工作区 ${path}（它的分支和提交都在，下一轮再借）`);
    return { path };
  };
  const all = slots(app, repo);
  for (const path of all.filter((p) => existsSync(p))) {
    const got = await take(path);
    if (got) return got;
  }
  for (const path of all.filter((p) => !existsSync(p))) {
    mkdirSync(dirname(path), { recursive: true });
    git(root, ["worktree", "prune"]);
    const made = git(root, [...(await repositorySandbox(app, runId) ? TREE_GUARD : []), "worktree", "add", "-q", "--detach", path, "HEAD"]);
    if (!made.ok) {
      log(`没能建工作区 ${path}：${made.stderr.trim().slice(0, 300)}`);
      continue;
    }
    const got = await take(path);
    if (got) return got;
  }
  if (!opts.idle) return null;
  for (const path of all.filter((p) => existsSync(p))) {
    const dir = gitDir(path);
    const run = dir ? readLease(join(dir, LEASE))?.run : null;
    if (!run || run === runId || !await opts.idle(run) || dirty(path) || !parked(path)) continue;
    const got = await take(path, run);
    if (got) return got;
  }
  return null;
}

/**
 * Give a leased slot back: drop the run's link, then (if the lease is still this run's) reset the
 * slot's tracked and untracked files and return it to the branch it was on. Ignored files stay.
 * `keep` gives it back as it is: the main directory after an older run was applied there.
 */
export function releaseWorkspace(runId: string, wt: { path: string; slot?: string }, opts: { keep?: boolean } = {}) {
  if (!wt.slot) return false;
  if (isLink(wt.path)) {
    try {
      unlinkSync(wt.path);
    } catch {
      rmSync(wt.path, { force: true });
    }
  }
  const dir = existsSync(wt.slot) ? gitDir(wt.slot) : null;
  if (!dir) return true;
  const file = join(dir, LEASE);
  const lease = readLease(file);
  // Another run has it now, or this record came from another machine.
  if (lease?.run !== runId) return true;
  if (opts.keep) {
    rmSync(file, { force: true });
    return true;
  }
  git(wt.slot, ["reset", "-q", "--hard"]);
  git(wt.slot, ["clean", "-fdq"]);
  const commit = !lease.prev || /^[0-9a-f]{40,64}$/.test(lease.prev);
  if (commit || !git(wt.slot, ["checkout", "-q", lease.prev!]).ok) git(wt.slot, ["checkout", "-q", "--detach", ...(commit && lease.prev ? [lease.prev] : [])]);
  rmSync(file, { force: true });
  return true;
}

/** The key the setup command last ran for in this worktree differs from now: returns the new one. */
export function setupKey(path: string, command: string, force = false): string | null {
  const dir = gitDir(path);
  if (!dir) return null;
  const locks = git(path, ["ls-files", "-s", "--", ...LOCKFILES.map((f) => `:(glob)**/${f}`)]).stdout;
  const key = sha256(`${command}\n${locks}`);
  try {
    if (!force && readFileSync(join(dir, SETUP), "utf8") === key) return null;
    if (force) rmSync(join(dir, SETUP), { force: true });
  } catch {}
  return key;
}

export function setupDone(path: string, key: string) {
  const dir = gitDir(path);
  if (dir) writeFileSync(join(dir, SETUP), key);
}
