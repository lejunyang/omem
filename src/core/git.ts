import { spawnSync } from "node:child_process";
import { execFileAsync, type ExecError } from "../kernel/runs/spawner.ts";
import { existsSync, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { noteSync } from "../kernel/base/diagnostics/loop-monitor.ts";

export type GitResult = { ok: boolean; stdout: string; stderr: string };

/**
 * Git's messages in English whatever the user's language: callers match them (rejected,
 * non-fast-forward…). LC_ALL alone is not enough — gettext still honours LANGUAGE (zh_CN:zh)
 * under C.UTF-8, so it is cleared too.
 */
export const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C.UTF-8", LANGUAGE: "" };

/**
 * No fsmonitor daemon for any git omem (or an agent it starts) runs. With core.fsmonitor on in the
 * user's config, git starts a detached daemon per repository it touches and the daemon stays after
 * the folder is gone — every temporary library, worktree and test repo leaked one (thousands, each
 * holding memory). Set through GIT_CONFIG_COUNT so it reaches every child process; idempotent.
 */
export function disableGitFsmonitor(env: NodeJS.ProcessEnv = process.env) {
  const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  for (let i = 0; i < n; i++) if (env[`GIT_CONFIG_KEY_${i}`] === "core.fsmonitor") return;
  env[`GIT_CONFIG_KEY_${n}`] = "core.fsmonitor";
  env[`GIT_CONFIG_VALUE_${n}`] = "false";
  env.GIT_CONFIG_COUNT = String(n + 1);
}

/**
 * The mark in a worktree's own Git directory (host-owned, never writable in a sandbox): a sandboxed delegation writes it
 * (workspaces.ts handOver). Its lines: the person's id, then the name and email their commits carry, when known.
 */
export const SANDBOXED_TREE = "omem-sandboxed";
/** Nothing of a tree's own runs: hooks a repository keeps in it (`core.hooksPath` .githooks, husky's .husky/_), nested repositories. */
export const TREE_GUARD = ["core.hooksPath=/dev/null", "diff.ignoreSubmodules=dirty", "submodule.recurse=false", "fetch.recurseSubmodules=false"].flatMap((c) => ["-c", c]);

export type GitIdentity = { name: string; email: string };
/** Commit as this person, whatever the repository or the machine is set to. */
export const asIdentity = ({ name, email }: GitIdentity) => ["-c", `user.name=${name}`, "-c", `user.email=${email}`];

/**
 * The arguments of a Git command the host runs in a worktree. Where a sandboxed delegation writes, Git must not run
 * what was written there, outside the sandbox. `add` and `stash push` look into each nested repository the index
 * records whatever the settings say, and its configuration can name a filter command: they leave those paths out.
 */
export function treeArgs(cwd: string, args: string[]): string[] {
  let link: string;
  try { link = readFileSync(join(cwd, ".git"), "utf8"); } catch { return args; } // the repository itself, or not one
  if (!link.startsWith("gitdir: ")) return args;
  let mark: string;
  try { mark = readFileSync(join(resolve(cwd, link.slice(8).trim()), SANDBOXED_TREE), "utf8"); } catch { return args; }
  const [, name, email] = mark.split("\n");
  // What the host commits there is that person's too.
  const guard = [...TREE_GUARD, ...(email ? asIdentity({ name, email }) : [])];
  let at = 0;
  while (args[at]?.startsWith("-")) at += args[at] === "-c" ? 2 : 1;
  if (args[at] !== "add" && !(args[at] === "stash" && args[at + 1] === "push")) return [...guard, ...args];
  const index = spawnSync("git", ["ls-files", "-s", "-z"], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true }).stdout ?? "";
  const nested = index.split("\0").filter((e) => e.startsWith("160000 ")).map((e) => `:(exclude,top,literal)${e.slice(e.indexOf("\t") + 1)}`);
  return [...guard, ...args, ...(nested.length ? [...(args.includes("--") ? [] : ["--", "."]), ...nested] : [])];
}

/** Synchronous: the main thread waits for git (timed, core/loop-monitor.ts). Prefer `gitAsync` on request paths. */
export function git(cwd: string, args: string[], input?: string, env?: Record<string, string>): GitResult {
  const start = performance.now();
  const r = spawnSync("git", treeArgs(cwd, args), {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...GIT_ENV, ...env },
    windowsHide: true,
  });
  noteSync(`git ${args.filter((a) => !a.startsWith("-")).slice(0, 2).join(" ")}`, start);
  return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
}

/**
 * The same, without holding the main thread: for anything that goes over the network (fetch,
 * ls-remote) or may take seconds on a large repository. Every HTTP request, tool call and timer
 * waited while a synchronous `git fetch` ran (up to its two-minute timeout).
 */
export async function gitAsync(cwd: string, args: string[], opts: { timeoutMs?: number; maxBuffer?: number; env?: Record<string, string>; input?: string } = {}): Promise<GitResult> {
  // Started by the resident helper (core/spawner.ts): a fork from the service itself blocks its main
  // thread for 50–120 ms at the sizes it runs at.
  try {
    const r = await execFileAsync("git", treeArgs(cwd, args), { cwd, maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024, timeout: opts.timeoutMs ?? 0, env: { ...process.env, ...GIT_ENV, ...opts.env }, windowsHide: true, ...(opts.input !== undefined ? { input: opts.input } : {}) });
    return { ok: true, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as ExecError;
    return { ok: false, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") || String(err) };
  }
}

let available: boolean | undefined;
export function gitAvailable() {
  if (available === undefined) available = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;
  return available;
}

export function isGitRepo(dir: string) {
  return gitAvailable() && git(dir, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
}

export async function isGitRepoAsync(dir: string) {
  return (await gitAsync(dir, ["rev-parse", "--is-inside-work-tree"])).stdout.trim() === "true";
}

/** The knowledge library is its own Git repository so every page change has history. */
export function ensureLibraryRepo(dir: string) {
  if (!gitAvailable() || existsSync(join(dir, ".git"))) return;
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "omem"]);
  git(dir, ["config", "user.email", "omem@localhost"]);
  git(dir, ["config", "core.quotepath", "false"]);
}

/** 指定文件时，只提交本次写入，保留其他文件已暂存和未暂存的修改。 */
export function commitLibrary(dir: string, message: string, paths?: string[]) {
  if (!gitAvailable() || !existsSync(join(dir, ".git")) || paths?.length === 0) return null;
  const scope = paths ? ["--", ...paths.map(path => `:(literal)${path.split(sep).join("/")}`)] : [];
  if (!git(dir, ["add", "-A", ...(paths ? scope : ["--", "."])]).ok) return null;
  if (git(dir, ["diff", "--cached", "--quiet", ...scope]).ok) return null;
  const r = git(dir, ["commit", "-q", "-m", message, ...scope]);
  if (!r.ok) return null;
  return git(dir, ["rev-parse", "HEAD"]).stdout.trim();
}

export type Commit = { hash: string; at: string; message: string };
export function fileHistory(dir: string, path: string, limit = 50): Commit[] {
  if (!gitAvailable() || !existsSync(join(dir, ".git"))) return [];
  const r = git(dir, ["log", `-n${limit}`, "--follow", "--format=%H%x1f%aI%x1f%s", "--", path]);
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [hash, at, message] = l.split("\x1f");
      return { hash, at, message };
    });
}

export function fileAt(dir: string, hash: string, path: string) {
  const r = git(dir, ["show", `${hash}:${path}`]);
  return r.ok ? r.stdout : null;
}

export function fileDiff(dir: string, hash: string, path: string) {
  return git(dir, ["show", "--format=", hash, "--", path]).stdout;
}

/**
 * Tracked + untracked-not-ignored files of a repository, relative paths. Files of checked-out
 * submodules are listed under their path (`libs/sub/a.ts`); a submodule that is not checked out
 * only has its directory entry, which is left out.
 */
export function listRepoFiles(dir: string, opts: { submodules?: boolean } = {}): string[] | null {
  if (!isGitRepo(dir)) return null;
  // --recurse-submodules only works with --cached, so untracked files are a second call.
  const tracked = git(dir, ["ls-files", "-z", "--cached", ...(opts.submodules === false ? [] : ["--recurse-submodules"])]);
  const untracked = git(dir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (!tracked.ok || !untracked.ok) return null;
  const gitlinks = new Set(submodules(dir).map((s) => s.path));
  return [...new Set([...tracked.stdout.split("\0"), ...untracked.stdout.split("\0")].filter((p) => p && !gitlinks.has(p)))];
}

export type Submodule = { path: string; commit: string; state: "ok" | "missing" | "changed" | "conflict" };

/** Submodules at every depth: checked out (ok/changed) or not (missing). */
export function submodules(dir: string): Submodule[] {
  if (!existsSync(join(dir, ".gitmodules"))) return [];
  const r = git(dir, ["submodule", "status", "--recursive"]);
  if (!r.ok) return [];
  return r.stdout
    .split("\n")
    .map((l) => /^([ +\-U])([0-9a-f]+) (\S+)/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ path: m[3], commit: m[2], state: m[1] === "-" ? "missing" : m[1] === "+" ? "changed" : m[1] === "U" ? "conflict" : "ok" }));
}

export function headCommit(dir: string) {
  const r = git(dir, ["rev-parse", "HEAD"]);
  return r.ok ? r.stdout.trim() : null;
}

/** A branch, tag or commit: the local branch first, then the one on `origin`. */
export function resolveRef(dir: string, name: string): { ref: string; commit: string } | null {
  for (const ref of refCandidates(name)) {
    const r = git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (r.ok && r.stdout.trim()) return { ref, commit: r.stdout.trim() };
  }
  return null;
}

function refCandidates(name: string) {
  const short = name.replace(/^refs\/heads\//, "");
  return [`refs/heads/${short}`, `refs/remotes/origin/${short.replace(/^origin\//, "")}`, `refs/remotes/${short}`, `refs/tags/${short}`, short];
}

/** One process for all commit refs, including the commits behind annotated tags. */
const unpeeledRefs = new WeakMap<Map<string, string>, Set<string>>();
export async function repoRefsAsync(dir: string): Promise<Map<string, string> | null> {
  const r = await gitAsync(dir, ["for-each-ref", "--format=%(refname)%1f%(objecttype)%1f%(objectname)%1f%(*objecttype)%1f%(*objectname)", "refs/heads", "refs/remotes", "refs/tags"]);
  if (!r.ok) return null;
  const refs = new Map<string, string>();
  const unpeeled = new Set<string>();
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const [name, type, object, peeledType, peeled] = line.split("\x1f");
    if (type === "commit") refs.set(name, object);
    else if (peeledType === "commit") refs.set(name, peeled);
    else if (peeledType === "tag") unpeeled.add(name);
  }
  unpeeledRefs.set(refs, unpeeled);
  return refs;
}

/** Same precedence as resolveRef; hashes and revision expressions still use Git's parser. */
export async function resolveRefAsync(dir: string, name: string, refs?: Map<string, string> | null): Promise<{ ref: string; commit: string } | null> {
  if (refs) for (const ref of refCandidates(name)) {
    // for-each-ref peels one tag layer; Git resolves nested tags on the fallback path.
    if (unpeeledRefs.get(refs)?.has(ref)) break;
    const commit = refs.get(ref);
    if (commit) return { ref, commit };
  }
  for (const ref of refCandidates(name)) {
    const r = await gitAsync(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (r.ok && r.stdout.trim()) return { ref, commit: r.stdout.trim() };
  }
  return null;
}

/** Batch output contains byte counts, so decode each blob only after splitting the buffer. */
export async function gitBlobBatchAsync(dir: string, objects: string[]): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  let stdout: Buffer;
  try {
    stdout = (await execFileAsync("git", ["cat-file", "--batch"], { cwd: dir, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...GIT_ENV }, windowsHide: true, input: objects.join("\n") + "\n" })).stdout;
  } catch {
    return blobs;
  }
  let at = 0;
  for (const object of objects) {
    const nl = stdout.indexOf(10, at);
    if (nl < 0) break;
    const [, type, bytes] = stdout.subarray(at, nl).toString("utf8").split(" ");
    at = nl + 1;
    if (!bytes || !/^\d+$/.test(bytes)) continue;
    const size = Number(bytes);
    if (type === "blob") blobs.set(object, stdout.subarray(at, at + size));
    at += size + 1;
  }
  return blobs;
}

/**
 * Bring one branch of `origin` up to date (its remote-tracking ref only; local branches stay as they
 * are). Synchronous: the main thread waits on the network. Only for the CLI and the few delivery
 * steps not yet moved; use `fetchBranchAsync`.
 */
export function fetchBranch(dir: string, name: string, timeoutMs = 120_000): GitResult {
  if (!git(dir, ["remote", "get-url", "origin"]).ok) return { ok: false, stdout: "", stderr: "没有名为 origin 的远端" };
  for (let attempt = 0; ; attempt++) {
    const start = performance.now();
    const r = spawnSync("git", fetchArgs(name), {
      cwd: dir,
      encoding: "utf8",
      timeout: timeoutMs,
      env: { ...process.env, ...GIT_ENV },
      windowsHide: true,
    });
    noteSync("git fetch", start);
    const result = { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr || (r.error ? String(r.error) : "") };
    if (result.ok || attempt === 1 || !result.stderr.includes("cannot lock ref")) return result;
  }
}

/** A branch as origin names it, from any of the ways it is written here. */
export const branchName = (name: string) => name.replace(/^(refs\/remotes\/origin\/|refs\/heads\/|origin\/)/, "");
const fetchArgs = (name: string) => {
  const short = branchName(name);
  return ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--refmap=", "origin", `+refs/heads/${short}:refs/remotes/origin/${short}`];
};

const fetchQueues = new Map<string, Promise<void>>();

/** Worktrees share refs, including when the caller reached the repository through a symlink. */
async function fetchQueueKey(dir: string, timeoutMs: number): Promise<string> {
  const common = await gitAsync(dir, ["rev-parse", "--git-common-dir"], { timeoutMs });
  const path = common.ok ? resolve(dir, common.stdout.trim()) : resolve(dir);
  return realpath(path).catch(() => path);
}

/** `fetchBranch` off the main thread, serialized by shared Git directory within this process. */
export function fetchBranchAsync(dir: string, name: string, timeoutMs = 120_000, before: string[] = []): Promise<GitResult> {
  return queuedFetch(dir, timeoutMs, async () => {
    if (!(await gitAsync(dir, ["remote", "get-url", "origin"], { timeoutMs })).ok) return { ok: false, stdout: "", stderr: "没有名为 origin 的远端" };
    return gitAsync(dir, [...before, ...fetchArgs(name)], { timeoutMs });
  });
}

/** The same for a branch of origin already fetched into another repository on this machine (`from`, its `ref`), on somebody's own login (agent/git/person-git.ts). */
export function importBranchAsync(dir: string, from: string, ref: string, name: string, timeoutMs = 120_000): Promise<GitResult> {
  return queuedFetch(dir, timeoutMs, () => gitAsync(dir, ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", from, `+${ref}:refs/remotes/origin/${branchName(name)}`], { timeoutMs }));
}

async function queuedFetch(dir: string, timeoutMs: number, fetch: () => Promise<GitResult>): Promise<GitResult> {
  const key = await fetchQueueKey(dir, timeoutMs);
  const pending = (fetchQueues.get(key) ?? Promise.resolve()).then(async () => {
    for (let attempt = 0; ; attempt++) {
      const result = await fetch();
      // Another process can still update the same ref while our fetch is running.
      if (result.ok || attempt === 1 || !result.stderr.includes("cannot lock ref")) return result;
    }
  });
  const settled = pending.then(() => {}, () => {});
  fetchQueues.set(key, settled);
  try {
    return await pending;
  } finally {
    if (fetchQueues.get(key) === settled) fetchQueues.delete(key);
  }
}

/** Read origin's advertised default branch; supports arbitrary branch names. */
export async function refreshDefaultBaseRef(dir: string): Promise<string | null> {
  if (!(await gitAsync(dir, ["remote", "get-url", "origin"])).ok) return defaultBaseRef(dir);
  const result = await gitAsync(dir, ["ls-remote", "--symref", "origin", "HEAD"], { timeoutMs: 30_000 });
  if (!result.ok) throw new Error(`读取远端默认分支失败：${result.stderr.trim().slice(0, 300)}`);
  const branch = /^ref: refs\/heads\/(.+)\s+HEAD$/m.exec(result.stdout)?.[1];
  if (!branch) return defaultBaseRef(dir);
  const ref = `refs/remotes/origin/${branch}`;
  git(dir, ["symbolic-ref", "refs/remotes/origin/HEAD", ref]);
  return `origin/${branch}`;
}

/** What a branch is usually compared with: origin's default branch, else main / master. */
export function defaultBaseRef(dir: string): string | null {
  const head = git(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head.ok && head.stdout.trim()) return head.stdout.trim();
  for (const name of ["origin/main", "origin/master", "main", "master"]) if (resolveRef(dir, name)) return name;
  return null;
}

export async function defaultBaseRefAsync(dir: string, refs?: Map<string, string> | null): Promise<string | null> {
  const head = await gitAsync(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head.ok && head.stdout.trim()) return head.stdout.trim();
  for (const name of ["origin/main", "origin/master", "main", "master"]) if (await resolveRefAsync(dir, name, refs)) return name;
  return null;
}

export type Branch = { name: string; commit: string; at: string; subject: string; remote: boolean };

/** Local and `origin` branches, most recently committed first; not the `omem/<run>` branches of delegation worktrees. */
export function listBranches(dir: string, limit = 200): Branch[] {
  const r = git(dir, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)%1f%(objectname)%1f%(committerdate:iso-strict)%1f%(subject)", "refs/heads", "refs/remotes/origin"]);
  if (!r.ok) return [];
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\x1f"))
    .filter(([ref]) => ref !== "refs/remotes/origin/HEAD" && !/^refs\/heads\/omem\/r[0-9a-z]+$/.test(ref))
    .map(([ref, commit, at, subject]) => ({ name: ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, ""), commit, at, subject: subject ?? "", remote: ref.startsWith("refs/remotes/") }))
    .slice(0, limit);
}
