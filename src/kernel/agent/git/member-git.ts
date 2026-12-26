import { promisify } from "node:util";
import { execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, createReadStream, readSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { App } from "../../../core/app.ts";
import { git, type GitIdentity } from "../../../core/git.ts";
import { delegationInSandbox } from "../../identity/permissions.ts";
import { runUser } from "../../identity/run-subjects.ts";
import { findUser } from "../../../core/users.ts";
import { accountHome } from "../accounts/home.ts";
import { readSandboxConfig } from "../sandbox/sandbox-config-file.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";

type State = { tree: string; admin: string; common: string; ref: string; base: string; format: string; renameTo?: string; pending?: string };

// The host may reach its data through a linked HOME. Mounts and gitfiles must use
// the same physical path, since the alias's parent can be hidden in the namespace.
const location = (app: App, actor: string, space: string) => join(realpathSync(app.runsDir), actor, "member-git", space);
function assertPhysicalDirectory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error("成员 Git 目录不是宿主登记的真实目录");
}
const hooksOff = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--no-replace-objects"];
function readState(app: App, actor: string, space: string): { root: string; file: string; state: State } | null {
  const root = location(app, actor, space);
  const file = join(root, "state");
  if (!existsSync(file)) return null;
  assertPhysicalDirectory(root);
  if (!lstatSync(file).isFile()) throw new Error("成员 Git 接收登记不是普通文件");
  return { root, file, state: JSON.parse(readFileSync(file, "utf8")) as State };
}

function checked(dir: string, args: string[]) {
  const r = git(dir, [...hooksOff, ...args]);
  if (!r.ok) throw new Error(r.stderr.trim() || "Git 操作失败");
  return r.stdout.trim();
}
function save(file: string, state: State) {
  writeFileSync(file + ".new", JSON.stringify(state));
  renameSync(file + ".new", file);
}

/**
 * Who a member's commits are by: what their Git login set in their account folder, else their omem account's
 * email. Null: neither is known. Read as the sandbox reads it, a link planted there names no other file.
 */
export async function personIdentity(app: App, userId: string): Promise<GitIdentity | null> {
  const user = await findUser(app, userId);
  const config = process.platform === "linux" ? readSandboxConfig(join(accountHome(app, userId), ".gitconfig")).toString() : "";
  const set = (key: string) => config && git(app.home, ["config", "--file", "-", "--no-includes", "--get", key], config).stdout.trim();
  const email = set("user.email") || user?.email;
  return email ? { name: set("user.name") || user!.name, email } : null;
}

/** Who commits made here are by: in a delegation that stays in the sandbox the person who started it, when known; else omem. */
async function committer(app: App, actor: string): Promise<GitIdentity> {
  const [runId] = actor.split(/[\\/]/);
  return (await delegationInSandbox(app, runId) && await personIdentity(app, await runUser(app, runId))) || { name: "omem", email: "omem@localhost" };
}

/** Check the worktree's pointer in both directions before using the host-owned directory. */
export function worktreeAdmin(tree: string, common: string) {
  const dot = join(tree, ".git");
  if (!lstatSync(dot).isFile()) throw new Error("成员提交需要独立的 Git 工作树");
  const line = readFileSync(dot, "utf8").trim();
  if (!line.startsWith("gitdir: ")) throw new Error("Git 工作树与登记仓库不一致");
  const namedAdmin = resolve(tree, line.slice("gitdir: ".length));
  const admin = join(realpathSync(dirname(namedAdmin)), basename(namedAdmin));
  if (dirname(admin) !== join(common, "worktrees") || !lstatSync(admin).isDirectory() || realpathSync(admin) !== admin) throw new Error("Git 工作树与登记仓库不一致");
  const registeredTree = readFileSync(join(admin, "gitdir"), "utf8").trim();
  if (realpathSync(resolve(admin, registeredTree)) !== dot) throw new Error("Git 工作树与登记仓库不一致");
  return admin;
}

/** Only the gitdir is writable in the agent namespace. The pointer and receipt stay host-owned. */
export async function memberGitMount(app: App, actor: string, space: string, tree: string, common: string, branch?: string, review?: { base: string; tip: string }) {
  const root = location(app, actor, space);
  const dir = join(root, "git");
  const pointer = join(root, "pointer");
  const stateFile = join(root, "state");
  if (!existsSync(stateFile)) {
    const admin = worktreeAdmin(tree, common);
    const args = ["--git-dir", admin];
    const ref = git(common, [...args, "symbolic-ref", "-q", "HEAD"]).stdout.trim();
    if (ref && ref !== "refs/heads/" + branch) throw new Error("工作树已切换到其他分支");
    const base = checked(common, [...args, "rev-parse", "HEAD"]);
    if (review && (review.base !== base || review.tip.length !== base.length || !/^[0-9a-f]+$/.test(review.tip)))
      throw new Error("评审工作树基点已改变或待评审的提交号无效");
    const format = checked(common, [...args, "rev-parse", "--show-object-format"]);
    mkdirSync(dirname(root), { recursive: true });
    assertPhysicalDirectory(dirname(root));
    const tmp = mkdtempSync(join(dirname(root), ".prepare-"));
    try {
      const repo = join(tmp, "git");
      checked(tmp, ["init", "-q", "--bare", "--template=", "--object-format=" + format, repo]);
      writeFileSync(join(repo, "objects/info/alternates"), join(common, "objects") + "\n");
      const local = ["--git-dir", repo, "--work-tree", tree];
      checked(tmp, [...local, "config", "core.bare", "false"]);
      const { name, email } = await committer(app, actor);
      checked(tmp, [...local, "config", "user.name", name]);
      checked(tmp, [...local, "config", "user.email", email]);
      checked(tmp, [...local, "symbolic-ref", "HEAD", ref || "refs/heads/work"]);
      checked(tmp, [...local, "update-ref", "HEAD", base]);
      // Branch reviews use reset --soft: keep HEAD at the base, with the reviewed tip
      // staged. Rebuild from the pinned commit, without copying the host's index or refs.
      checked(tmp, [...local, "read-tree", review ? review.tip + "^{commit}" : base]);
      writeFileSync(join(tmp, "pointer"), "gitdir: " + dir + "\n");
      save(join(tmp, "state"), { tree, admin, common, ref, base, format });
      renameSync(tmp, root);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  assertPhysicalDirectory(root);
  assertPhysicalDirectory(dir);
  if (!lstatSync(pointer).isFile() || !lstatSync(stateFile).isFile()) throw new Error("成员 Git 指针或接收登记不是普通文件");
  // Do not reset the member's branch, index or receipt on a resumed turn. Only the
  // host-owned gitfile (mounted read-only over the real worktree's .git) needs repair.
  const expected = "gitdir: " + dir + "\n";
  const old = readFileSync(pointer, "utf8");
  if (old !== expected) {
    const legacy = "gitdir: " + join(app.runsDir, actor, "member-git", space, "git") + "\n";
    if (old !== legacy) throw new Error("成员 Git 指针与登记目录不一致");
    const tmp = mkdtempSync(join(root, ".pointer-"));
    try {
      const next = join(tmp, "pointer");
      writeFileSync(next, expected, { flag: "wx" });
      renameSync(next, pointer);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  return { dir, pointer };
}

// Export with a fresh Git configuration. Only the assigned branch and its reachable objects
// cross the namespace as a pack. Git never opens the member's config or installs its refs.
const exportScript = `
set -eu
git init -q --template= --bare --object-format="$4" /view
export GIT_DIR=/view GIT_WORK_TREE=/work GIT_OBJECT_DIRECTORY=/member/objects
export GIT_ALTERNATE_OBJECT_DIRECTORIES=/base GIT_NO_REPLACE_OBJECTS=1
rm -r /view/refs
ln -s /member/refs /view/refs
ln -s /member/packed-refs /view/packed-refs
test "$(cat /member/HEAD)" = "ref: $1" || { echo '成员工作区已切换分支' >&2; exit 1; }
git symbolic-ref HEAD "$1"
git config core.bare false
git config core.hooksPath /dev/null
git config core.fsmonitor false
git config user.name "$6"
git config user.email "$7"
git merge-base --is-ancestor "$2" HEAD || { echo '成员提交没有从预期基点快进' >&2; exit 1; }
if test "$5" != committed; then
  git read-tree HEAD
  git add -A -- .
  if ! git diff --cached --quiet --; then
    git -c gc.auto=0 commit -qm "$3"
    cp /view/index /member/index.next
    mv -fT /member/index.next /member/index
  fi
fi
tip=$(git rev-parse --verify 'HEAD^{commit}')
if test "$tip" != "$2"; then
  echo "$tip"
  printf '%s\\n' "$tip" "^$2" | git pack-objects --revs --stdout
fi
`;

function gitNamespace(state: State, root: string, readOnly = false, extra: string[] = []) {
  const support = sandboxSupport();
  if (!support.ok || !support.bwrap) throw new Error("接收成员提交需要可用的 bubblewrap");
  // The trusted binary and runtime libraries, the worktree, and the base objects are read-only.
  // Even a symlink/alternate supplied in the private object database resolves inside this view.
  const args = ["--die-with-parent", "--unshare-all", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
    "--setenv", "GIT_CONFIG_NOSYSTEM", "1", "--setenv", "HOME", "/empty", "--dir", "/empty",
    ...["/usr", "/bin", "/lib", "/lib64"].flatMap(p => ["--ro-bind-try", p, p]), "--dev", "/dev", "--tmpfs", "/view",
    readOnly ? "--ro-bind" : "--bind", join(root, "git"), "/member", "--ro-bind", state.tree, "/work", "--ro-bind", join(state.common, "objects"), "/base",
    "--ro-bind", join(state.common, "objects"), join(state.common, "objects"),
    ...extra, "--chdir", "/work", "--"];
  return { file: support.bwrap, args };
}

async function exportPack(state: State, root: string, message: string, file: string, committedOnly: boolean, by: GitIdentity) {
  const ns = gitNamespace(state, root, committedOnly);
  const args = [...ns.args, "/bin/sh", "-c", exportScript, "git-export", state.ref || "refs/heads/work", state.base, message, state.format, committedOnly ? "committed" : "all", by.name, by.email];
  const fd = openSync(file, "wx", 0o600);
  try {
    await new Promise<void>((ok, fail) => {
      const proc = spawn(ns.file, args, { stdio: ["ignore", fd, "pipe"], timeout: 120_000 });
      let error = "";
      proc.stderr!.on("data", chunk => { error = (error + chunk).slice(-2048); });
      proc.on("error", fail);
      proc.on("close", code => code === 0 ? ok() : fail(new Error(error.trim() || "导出成员提交失败")));
    });
  } finally { closeSync(fd); }
}

/** A receipt records the requested name before either namespace moves, so the same request can resume. */
export function renameMemberGit(app: App, actor: string, space: string, old: string, next: string) {
  const receipt = readState(app, actor, space);
  if (!receipt) return false;
  const { root, file, state } = receipt;
  if (receiving.has(root)) throw new Error("正在接收此工作树的提交");
  const ref = "refs/heads/" + next;
  const previous = "refs/heads/" + old;
  const host = (...args: string[]) => checked(state.common, ["--git-dir", state.admin, ...args]);
  const current = host("symbolic-ref", "HEAD");
  if (state.ref === ref && current === ref) return true;
  if (state.ref !== previous || state.pending || (state.renameTo && state.renameTo !== ref) || host("rev-parse", "HEAD") !== state.base)
    throw new Error("工作树的接收登记或预期基点已变化");
  if (current !== previous && !(state.renameTo === ref && current === ref)) throw new Error("宿主工作树已切换分支");
  if (current === previous && git(state.common, ["show-ref", "--verify", "--quiet", ref]).ok) throw new Error(`已经有分支 ${next}`);
  const ns = gitNamespace(state, root);
  const script = `
set -eu
export GIT_DIR=/member GIT_WORK_TREE=/work
current=$(git symbolic-ref HEAD)
if test "$current" = "refs/heads/$1"; then
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false branch -m -- "$1" "$2"
elif test "$3" != resume || test "$current" != "refs/heads/$2"; then
  echo '成员工作区已切换分支' >&2; exit 1
fi
`;
  save(file, { ...state, renameTo: ref });
  const r = spawnSync(ns.file, [...ns.args, "/bin/sh", "-c", script, "rename", old, next, state.renameTo ? "resume" : "start"], { encoding: "utf8", timeout: 10000 });
  if (r.status !== 0) {
    if (!state.renameTo && r.status !== null) save(file, state);
    throw new Error(r.stderr?.trim() || "成员分支改名没有完成");
  }
  if (current === previous) host("branch", "-m", "--", old, next);
  save(file, { ...state, ref, renameTo: undefined });
  return true;
}

/** Validate the pack in Git's indexer before changing a reference. No remote, tags or FETCH_HEAD. */
async function importPack(state: State, file: string) {
  const header = Buffer.alloc(state.format === "sha256" ? 65 : 41);
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, header) !== header.length || header.at(-1) !== 10) throw new Error("成员交付的提交号不完整");
  } finally { closeSync(fd); }
  const tip = header.subarray(0, -1).toString("ascii");
  if (!/^[a-f0-9]+$/.test(tip)) throw new Error("成员交付的提交号无效");
  const proc = spawn("git", [...hooksOff, "--git-dir", state.admin, "index-pack", "--stdin", "--strict", "--fix-thin"], {
    cwd: state.common, stdio: ["pipe", "ignore", "pipe"], timeout: 120_000,
  });
  let error = "";
  proc.stderr.on("data", chunk => { error = (error + chunk).slice(-2048); });
  // index-pack stops at the pack's trailing checksum without waiting for EOF on stdin, and Node
  // destroys a child's stdin when it exits. If the file stream has not yet seen its end (a delayed
  // EOF read on a busy threadpool), the copy then fails with a premature close although the pack
  // was fully read and verified. The exit status is the verdict: a short or broken input cannot
  // pass the checksum, so a copy error only matters when index-pack itself failed.
  const [indexed] = await Promise.allSettled([
    new Promise<void>((ok, fail) => {
      proc.on("error", fail);
      proc.on("close", code => code === 0 ? ok() : fail(new Error(error.trim() || "成员提交的对象校验失败")));
    }),
    pipeline(createReadStream(file, { start: header.length }), proc.stdin),
  ]);
  if (indexed.status === "rejected") throw indexed.reason;
  return tip;
}

/** Last commit accepted into the host object store, even if a later handoff was refused. */
export function receivedMemberHead(app: App, actor: string, space: string): string | undefined {
  return readState(app, actor, space)?.state.base;
}

/** Inspect an interrupted handoff in a read-only namespace. Only an accepted tip can be picked. */
export async function inspectUnreceivedMemberGit(app: App, actor: string, space: string) {
  try {
    const receipt = readState(app, actor, space);
    if (!receipt) return null;
    const { state, root } = receipt;
    const ns = gitNamespace(state, root, true);
    const read = (...args: string[]) => promisify(execFile)(ns.file, [...ns.args, "git", ...hooksOff,
      "--no-optional-locks", "--git-dir=/member", "--work-tree=/work", ...args],
      { encoding: "utf8", timeout: 5000, maxBuffer: 65536 });
    const commitLimit = 100;
    const log = (ref: string) => read("log", `--max-count=${commitLimit + 1}`, "-z", "--format=%H%x00%B", state.base + ".." + ref, "--");
    const [status, ...logs] = await Promise.allSettled([
      read("status", "--porcelain", "--untracked-files=normal"),
      log("HEAD"),
      log(state.ref || "refs/heads/work"),
    ]);
    const commits = new Map<string, string>();
    for (const result of logs) {
      if (result.status !== "fulfilled") continue;
      const fields = result.value.stdout.split("\0");
      for (let i = 0; i + 1 < fields.length; i += 2) commits.set(fields[i], fields[i + 1]);
    }
    const worktree = status.status === "rejected" ? "unknown" : status.value.stdout ? "dirty" : "clean";
    const incomplete = commits.size > commitLimit || logs.some(result => result.status === "rejected");
    return { messages: [...commits.values()], worktree, incomplete } as const;
  } catch {
    return { messages: [], worktree: "unknown", incomplete: true } as const;
  }
}

const receiving = new Set<string>();

export function projectMemberSync(app: App, actor: string, space: string, tree: string, phase: "start" | "conflict" | "done" | "abort") {
  const receipt = readState(app, actor, space);
  if (!receipt) return;
  const { root, file, state } = receipt;
  if (realpathSync(tree) !== state.tree || state.renameTo || state.pending) throw new Error("成员工作树或分支正在交接，不能同步");
  const args = ["--git-dir", state.admin, "--work-tree", state.tree];
  const tip = checked(state.common, [...args, "rev-parse", "HEAD"]);
  const ref = git(state.common, [...args, "symbolic-ref", "-q", "HEAD"]).stdout.trim();
  if ((phase !== "conflict" || ref) && ref !== state.ref) throw new Error("同步没有停在交办自己的分支上");
  const ns = gitNamespace(state, root, false, ["--ro-bind", join(state.admin, "index"), "/host-index"]);
  const script = `
set -eu
test "$(cat /member/HEAD)" = "ref: $1" || { echo '成员工作区已切换分支' >&2; exit 1; }
if test "$4" = start; then
  rm -f /member/omem-sync-index
  cp /member/index /member/omem-sync-index
  exit
fi
git init -q --template= --bare --object-format="$3" /view
export GIT_DIR=/view GIT_OBJECT_DIRECTORY=/member/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=/base GIT_NO_REPLACE_OBJECTS=1
rm -r /view/refs
ln -s /member/refs /view/refs
ln -s /member/packed-refs /view/packed-refs
git update-ref --no-deref "$1" "$2"
index=/host-index
if test "$4" = abort && test -f /member/omem-sync-index; then index=/member/omem-sync-index; fi
rm -f /member/index.next
cp "$index" /member/index.next
mv -fT /member/index.next /member/index
if test "$4" != conflict; then rm -f /member/omem-sync-index; fi
`;
  const result = spawnSync(ns.file, [...ns.args, "/bin/sh", "-c", script, "git-sync", state.ref || "refs/heads/work", tip, state.format, phase], { encoding: "utf8", timeout: 10000 });
  if (result.status !== 0) throw new Error(result.stderr?.trim() || "成员工作树没有接到同步结果");
  if (phase === "done" || phase === "abort") save(file, { ...state, base: tip });
}

/** Only host-authored reasons may be shown to a command caller. Git's stderr can include paths or private configuration. */
export class MemberGitConflict extends Error {}

/** A repository command's private Git directory disappears after this call. Import and validate
 * its committed tip before checking for concurrent host changes, so the caller can report an
 * object ID for recovery. The object stays subject to normal Git garbage collection. */
export async function receiveMemberGit(app: App, actor: string, space: string, tree: string, message: string,
  committedOnly: boolean | { onCommandTip: (tip: string) => void } = false) {
  const receipt = readState(app, actor, space);
  if (!receipt) return false;
  const { root, file, state } = receipt;
  if (receiving.has(root)) throw new Error("正在接收此工作树的提交");
  receiving.add(root);
  const pack = join(root, "incoming.pack");
  try {
    if (state.renameTo) throw new Error("工作分支正在改名，请先完成改名");
    if (realpathSync(tree) !== state.tree) throw new Error("交办工作树已变化");
    const args = ["--git-dir", state.admin, "--work-tree", state.tree];
    const host = (...cmd: string[]) => checked(state.common, [...args, ...cmd]);
    const conflict = (reason: string) => new MemberGitConflict(reason + (typeof committedOnly === "boolean" ? "，保留成员提交" : ""));
    const verify = () => {
      const ref = git(state.common, [...args, "symbolic-ref", "-q", "HEAD"]).stdout.trim();
      const head = host("rev-parse", "HEAD");
      if (ref !== state.ref || (head !== state.base && head !== state.pending)) throw conflict("宿主工作树分支或预期基点已变化");
      const stagedAt = (commit: string) => git(state.common, [...hooksOff, ...args, "diff-index", "--cached", "--quiet", commit, "--"]).ok;
      if (!stagedAt(state.base) && !(state.pending === head && stagedAt(head))) throw conflict("宿主暂存区已变化");
      return head;
    };
    if (typeof committedOnly === "boolean") verify();
    rmSync(pack, { force: true });
    await exportPack(state, root, message, pack, !!committedOnly, await committer(app, actor));
    if (!statSync(pack).size) {
      if (verify() !== state.base) throw new Error("成员分支与待接收的提交不一致");
      return true;
    }
    const tip = await importPack(state, pack);
    if (host("cat-file", "-t", tip) !== "commit") throw new Error("交付对象必须是提交");
    host("merge-base", "--is-ancestor", state.base, tip);
    if (typeof committedOnly === "object") committedOnly.onCommandTip(tip);
    // Reserve Git's index lock as checkout/add would. Prepare the replacement before moving
    // the ref, and keep the expected tip in the receipt until both updates are durable.
    const index = join(state.admin, "index");
    const lock = index + ".lock";
    closeSync(openSync(lock, "wx"));
    let ownsLock = true;
    try {
      const head = verify();
      const nextIndex = join(root, "next-index");
      const prepared = git(state.common, [...hooksOff, ...args, "read-tree", tip], undefined, { GIT_INDEX_FILE: nextIndex });
      if (!prepared.ok) throw new Error(prepared.stderr);
      copyFileSync(nextIndex, lock);
      if (head !== tip) {
        host("merge-base", "--is-ancestor", head, tip);
        save(file, { ...state, pending: tip });
        host("update-ref", "--no-deref", state.ref || "HEAD", tip, head);
      }
      renameSync(lock, index);
      ownsLock = false;
      save(file, { ...state, base: tip, pending: undefined });
    } finally { if (ownsLock) rmSync(lock, { force: true }); }
    return true;
  } finally { receiving.delete(root); rmSync(pack, { force: true }); }
}

/** Returns true when the host created a local fallback commit. */
export async function commitWorktree(app: App, actor: string, space: string, dir: string, message: string, identity: (dir: string) => string[]): Promise<boolean> {
  if (await receiveMemberGit(app, actor, space, dir, message)) return false;
  if (!existsSync(dir) || !git(dir, ["status", "--porcelain"]).stdout.trim()) return false;
  return git(dir, ["add", "-A"]).ok && git(dir, [...identity(dir), "commit", "-q", "--no-verify", "-m", message]).ok;
}
