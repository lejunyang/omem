import { spawn, spawnSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { PullManifest } from "../pull-repos.ts";
import type { PullSelection } from "../pull-transfer.ts";
import { libraryMetadata, portableLink } from "./file-paths.ts";
import type { RecordWriter } from "./records.ts";

type Repository = PullManifest["repositories"][number];
type Location = Pick<Repository, "target" | "space" | "parent" | "subpath">;

async function file(out: RecordWriter, name: string, mode: number, source: AsyncIterable<Buffer>, hash?: Hash) {
  await out.record("file", name, mode & 0o777);
  for await (const piece of source) {
    hash?.update(piece);
    await out.bytes(piece);
  }
  await out.record("end-file");
}

async function tree(out: RecordWriter, source: string, dest: string, hash?: Hash) {
  if (!libraryMetadata(dest)) return;
  const attrs = lstatSync(source);
  if (attrs.isSymbolicLink()) {
    const link = readlinkSync(source);
    if (!portableLink(dest, link)) return;
    hash?.update(link);
    await out.record("link", dest, link);
  } else if (attrs.isFile()) {
    await file(out, dest, attrs.mode, createReadStream(source), hash);
  } else if (attrs.isDirectory() && !hash) {
    if (dest === "library/.git") {
      const format = git(join(source, ".."), ["rev-parse", "--show-object-format"]).trim();
      await out.record("library-git", format);
    } else await out.record("dir", dest);
    for (const name of readdirSync(source)) await tree(out, join(source, name), dest + "/" + name);
  }
}

const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "false", GIT_OPTIONAL_LOCKS: "0" };

function git(root: string, args: string[], optional = false) {
  const r = spawnSync("git", ["--literal-pathspecs", "-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 ** 2, env: gitEnv });
  if (r.status !== 0 && !optional) throw new Error("无法读取仓库 " + args[0]);
  return r.status === 0 ? r.stdout : "";
}

/** Bundle and index patch go straight to stdout. No checkout, patch file or Git archive on the sender. */
async function gitFile(root: string, args: string[], dest: string, out: RecordWriter, hash?: Hash) {
  const proc = spawn("git", ["--literal-pathspecs", "-C", root, ...args], { env: gitEnv, stdio: ["ignore", "pipe", "ignore"] });
  const status = new Promise<number | null>(resolve => {
    proc.on("error", () => resolve(null));
    proc.on("close", resolve);
  });
  try {
    await file(out, dest, 0o600, proc.stdout, hash);
    if (await status !== 0) throw new Error("无法导出仓库 " + args[0]);
  } finally {
    if (proc.exitCode === null) proc.kill();
  }
}

function repoFile(root: string, name: string) {
  const parts = name.split(/[\\/]/);
  if (isAbsolute(name) || parts.some(p => !p || p === ".." || p === "." || p.toLowerCase() === ".git")) throw new Error("仓库文件路径不合法");
  let from = root;
  for (const part of parts.slice(0, -1)) {
    from = join(from, part);
    if (lstatSync(from, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  }
  return join(root, name);
}

export async function exportFiles(home: string, opts: PullSelection, out: RecordWriter, repos: { id: string; root_path: string }[]) {
  const homePath = realpathSync(home);
  const inside = (dir: string, path: string) => {
    const rel = relative(dir, path);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  };
  const seen = new Map<string, Repository>();
  const repositories: Repository[] = [];
  async function save(root: string, where: Location) {
    if (!root || !existsSync(root)) return;
    const real = realpathSync(root);
    // A checkout containing the data directory could include secrets or the
    // growing encrypted file itself in its set of untracked files.
    if (inside(real, homePath) || ["secrets", "tmp"].some(d => inside(join(homePath, d), real))) return;
    const known = seen.get(real);
    if (known) {
      repositories.push({ ...known, ...where });
      return;
    }
    if (git(root, ["rev-parse", "--is-inside-work-tree"], true).trim() !== "true") return;
    const key = String(seen.size);
    const dir = "repositories/" + key;
    await out.record("dir", dir + "/tree");
    const head = git(root, ["rev-parse", "--verify", "HEAD"], true);
    const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], true).trim() || null;
    const refs = git(root, ["for-each-ref", "--format=%(refname) %(objectname)"]).trim();
    if (refs || head) await gitFile(root, ["bundle", "create", "-", "--all", ...(head ? ["HEAD"] : [])], dir + "/repo.bundle", out);
    const hash = createHash("sha256").update(head).update(refs).update(branch ?? "");
    await gitFile(root, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv"], dir + "/staged.patch", out, hash);
    const names = git(root, ["ls-files", "-z", "--cached", "--recurse-submodules"]) + git(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
    for (const name of [...new Set(names.split("\0").filter(Boolean))].sort()) {
      const from = repoFile(root, name);
      const attrs = from && lstatSync(from, { throwIfNoEntry: false });
      if (!from || !attrs || attrs.isDirectory()) continue;
      hash.update(name).update(String(attrs.mode));
      await tree(out, from, dir + "/tree/" + name, hash);
    }
    let origin = git(root, ["remote", "get-url", "origin"], true).trim() || null;
    if (origin && /^(https?|ssh|git):\/\//.test(origin)) {
      const url = new URL(origin);
      if (url.protocol !== "ssh:") url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      origin = url.href;
    }
    if (origin && !/^(https?:\/\/|ssh:\/\/|git:\/\/|[^@\s]+@[^:\s]+:)/.test(origin)) origin = null;
    const entry: Repository = { key, root, ...where, origin, branch, head: head.trim() || null, revision: hash.digest("hex").slice(0, 20) };
    repositories.push(entry);
    seen.set(real, entry);
    if (!existsSync(join(root, ".gitmodules"))) return;
    const modules = git(root, ["config", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], true);
    for (const item of modules.trim().split("\n").filter(Boolean)) {
      const subpath = item.slice(item.indexOf(" ") + 1);
      const sub = repoFile(root, subpath);
      if (sub && !lstatSync(sub, { throwIfNoEntry: false })?.isSymbolicLink() && existsSync(join(sub, ".git")))
        await save(sub, { parent: key, subpath, space: null, target: null });
    }
  }

  for (const repo of repos) await save(repo.root_path, { target: null, space: repo.id });
  const runs = join(home, "runs");
  if (opts.parts.includes("runs") && existsSync(runs)) for (const run of readdirSync(runs)) {
    const root = join(runs, run);
    if (!lstatSync(root).isDirectory()) continue;
    for (const name of readdirSync(root)) {
      const from = join(root, name), target = "runs/" + run + "/" + name;
      if (name === "work") {
        if (lstatSync(from).isDirectory()) for (const space of readdirSync(from)) {
          const checkout = join(from, space);
          if (lstatSync(checkout).isDirectory()) await save(checkout, { target: target + "/" + space, space: null });
        }
      } else if (lstatSync(from).isDirectory() && existsSync(join(from, ".git"))) await save(from, { target, space: null });
      else await tree(out, from, target);
    }
  }
  for (const dir of [...opts.parts.includes("library") ? ["library"] : [], ...opts.own ? ["evals"] : []])
    if (existsSync(join(home, dir))) await tree(out, join(home, dir), dir);
  return repositories;
}

export async function exportAttachments(home: string, names: string[], out: RecordWriter) {
  for (const name of names) {
    const path = join(home, "files", name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    await tree(out, path, "files/" + name);
  }
}
