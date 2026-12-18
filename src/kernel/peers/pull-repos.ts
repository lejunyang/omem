import { stmt, all, one, run } from "../../core/db.ts";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { git } from "../../core/git.ts";

export const PULLED_REPOSITORIES_MIGRATION = `create table pulled_repositories (
  space_id text not null references spaces(id) on delete cascade,
  checkout text not null, primary key(space_id, checkout)
);`;

type PulledRepository = { space: string; checkout: string };

export function registerPulledRepositories(db: DatabaseSync, copies: PulledRepository[]) {
  const insert = stmt(db, "insert into pulled_repositories(space_id, checkout) values(?, ?) on conflict do nothing");
  for (const copy of copies) insert.run(copy.space, copy.checkout);
}

/** Older pulls recorded the remote root on the space only when they adopted its checkout. */
export function backfillPulledRepositories(db: DatabaseSync, home: string) {
  const spaces = all(db, `select id, root_path from spaces where kind='repo' and root_path is not null
    and json_type(settings, '$.remoteRootPath')='text'`) as { id: string; root_path: string }[];
  const pulled = resolve(home, "repos", "pulled");
  registerPulledRepositories(db, spaces.filter(s => dirname(s.root_path) === pulled
    && existsSync(join(s.root_path, ".git", "omem-pull-revision")))
    .map(s => ({ space: s.id, checkout: basename(s.root_path) })));
}

type Repository = { key: string; root: string; target: string | null; space: string | null; parent?: string | null; subpath?: string | null; origin?: string | null; branch: string | null; head: string | null; revision: string };
/** `takenAt`: the other side's clock when the snapshot was taken; `since`: the moment it only holds changes after (null: everything). */
export type PullManifest = { version: number; home: string; repositories: Repository[]; takenAt?: string; since?: string | null; portableV2?: unknown };

export function readManifest(dir: string): PullManifest | null {
  const file = join(dir, "pull-manifest.json");
  if (!existsSync(file)) return null; // Older peers send only the database and library.
  const m = JSON.parse(readFileSync(file, "utf8")) as PullManifest;
  const hasV2 = !!m && Object.hasOwn(m, "portableV2");
  if (!m || !Array.isArray(m.repositories) || (m.version === 1 ? hasV2
    : m.version !== 2 || !hasV2 || m.repositories.length !== 0)) throw new Error("不支持的拉取快照版本");
  return m;
}

function inside(root: string, name: string) {
  const target = resolve(root, name);
  if (isAbsolute(name) || target === resolve(root) || !target.startsWith(resolve(root) + sep)) throw new Error("快照路径超出数据目录");
  let cursor = resolve(root);
  for (const part of relative(root, target).split(sep)) {
    cursor = join(cursor, part);
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("快照目录不能经过符号链接");
  }
  return target;
}

function check(dir: string, args: string[]) {
  const r = git(dir, args);
  if (!r.ok) throw new Error(`同步仓库失败：${r.stderr.trim().slice(-400)}`);
  return r.stdout.trim();
}

/** Restore Git objects, index and non-ignored files without the source machine's .git config. */
function restore(asset: string, target: string, repo: Repository) {
  const complete = join(target, ".git/omem-pull-revision");
  if (existsSync(complete) && readFileSync(complete, "utf8") === repo.revision) return;
  if (existsSync(join(target, ".git"))) rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  check(target, ["init", "-q"]);
  const bundle = join(asset, "repo.bundle");
  // The new repository's HEAD already names a branch (git's default, say master): fetching a branch of
  // that name is refused as "checked out" unless told the head may be updated. Nothing is checked out yet.
  if (existsSync(bundle)) check(target, ["fetch", "-q", "--update-head-ok", bundle, "+refs/*:refs/*"]);
  if (repo.origin && /^(https?:\/\/|ssh:\/\/|git:\/\/|[^@\s]+@[^:\s]+:)/.test(repo.origin)) check(target, ["remote", "add", "origin", repo.origin]);
  if (repo.branch) check(target, ["symbolic-ref", "HEAD", `refs/heads/${repo.branch}`]);
  if (repo.head) {
    if (!repo.branch) check(target, ["update-ref", "--no-deref", "HEAD", repo.head]);
    else check(target, ["update-ref", "HEAD", repo.head]);
    check(target, ["read-tree", repo.head]);
  }
  const patch = join(asset, "staged.patch");
  if (existsSync(patch) && readFileSync(patch).length) check(target, ["apply", "--cached", patch]);
  for (const name of readdirSync(join(asset, "tree"))) cpSync(join(asset, "tree", name), join(target, name), { recursive: true, verbatimSymlinks: true });
  writeFileSync(complete, repo.revision);
}

/** Existing checkouts keep their working files. Remote tips and dirty trees remain accessible. */
export function installRepositories(home: string, db: DatabaseSync, fetchedDir: string, log: (s: string) => void) {
  const manifest = readManifest(fetchedDir);
  const paths = new Map<string, string>();
  const targets = new Map<string, string>();
  const copies: PulledRepository[] = [];
  if (!manifest) return { paths, copies };
  for (const repo of manifest.repositories) {
    if (!/^\d+$/.test(repo.key) || !/^[a-f0-9]{20}$/.test(repo.revision)) throw new Error("仓库快照标识不合法");
    const asset = inside(join(fetchedDir, "repositories"), repo.key);
    const saved = repo.space ? one(db, "select root_path from spaces where id = ?", repo.space) as { root_path: string | null } | undefined : undefined;
    const local = saved?.root_path;
    let target: string;
    if (repo.parent != null) {
      const parent = targets.get(repo.parent);
      if (!parent || !repo.subpath || repo.subpath.split(/[\\/]/).some((p) => p.toLowerCase() === ".git")) throw new Error("子模块快照缺少父仓库或路径不合法");
      target = inside(parent, repo.subpath.replaceAll("\\", "/"));
    } else if (repo.target) {
      if (!repo.target.replaceAll("\\", "/").startsWith("runs/")) throw new Error("工作区快照路径不合法");
      target = inside(home, repo.target.replaceAll("\\", "/"));
      // A matching run may have local work in progress: keep its worktree and save the copy elsewhere.
      if (existsSync(target)) target = inside(home, `repos/pulled/work-${repo.key}-${repo.revision}`);
    } else target = inside(home, `repos/pulled/${encodeURIComponent(repo.space ?? repo.key)}-${repo.revision}`);
    restore(asset, target, repo);
    targets.set(repo.key, target);
    paths.set(repo.root, target);
    if (!repo.space) continue;
    if (repo.parent == null && !repo.target) copies.push({ space: repo.space, checkout: basename(target) });
    if (local && existsSync(join(local, ".git"))) {
      const bundle = join(asset, "repo.bundle");
      if (existsSync(bundle)) {
        const key = encodeURIComponent(repo.space).replaceAll("%", "_");
        check(local, ["fetch", "-q", bundle, `+refs/*:refs/omem/pulled/${key}/*`]);
        check(local, ["fetch", "-q", bundle, `+refs/heads/*:refs/remotes/omem-pull/${key}/*`]);
      }
      // Fast-forward only a clean checkout on the same branch, with a clean remote tree.
      const branch = git(local, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
      const clean = !check(local, ["status", "--porcelain"]);
      const remoteClean = !check(target, ["status", "--porcelain"]);
      const busy = one(db, "select 1 from runs where kind = 'code' and status in ('queued','running') and (space_id = ? or exists(select 1 from json_each(runs.input, '$.repos') where value = ?)) limit 1", repo.space, repo.space);
      if (!busy && repo.head && repo.branch === branch && clean && remoteClean && git(local, ["merge-base", "--is-ancestor", "HEAD", repo.head]).ok)
        check(local, ["merge", "--ff-only", "--no-edit", repo.head]);
      log(`仓库 ${repo.space}：保留本地工作区，远端工作区副本在 ${relative(home, target)}`);
      // Run records must refer to the saved remote checkout, not a different local revision.
    } else {
      run(db, "update spaces set root_path = ?, settings = json_set(settings, '$.remoteRootPath', ?) where id = ?", target, repo.root, repo.space);
      log(`仓库 ${repo.space}：已保存到 ${relative(home, target)}`);
    }
  }
  // Relocate only paths from imported records; callers apply this map to the private snapshot.
  paths.set(manifest.home + (manifest.home.includes("\\") ? "\\runs" : "/runs"), join(home, "runs"));
  return { paths, copies };
}

export function relocate(text: string, paths: Map<string, string>) {
  const variants = new Map<string, string>();
  for (const [from, to] of paths) {
    variants.set(from, to);
    variants.set(from.replaceAll("\\", "\\\\"), to.replaceAll("\\", "\\\\"));
  }
  for (const to of paths.values()) {
    if (!variants.has(to)) variants.set(to, to);
    const encoded = to.replaceAll("\\", "\\\\");
    if (!variants.has(encoded)) variants.set(encoded, encoded);
  }
  if (!variants.size) return text;
  const pattern = [...variants.keys()].sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return text.replace(new RegExp(`(?:${pattern})(?=$|[\\\\/"'\\s?#)])`, "g"), (m) => variants.get(m)!);
}
