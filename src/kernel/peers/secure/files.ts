import { createHash, type Hash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { PullManifest } from "../pull-repos.ts";
import type { PullSelection } from "../pull-transfer.ts";
import { FILE_NAME, libraryMetadata, portableLink } from "./file-paths.ts";
import type { RecordWriter } from "./records.ts";
import { digest, fields, fileChunks, gitStream, gitValue as git, UNIT } from "../assets/io.ts";
import { hint, OID, type Offer } from "../assets/delta.ts";
import { exportGit } from "../assets/send-git.ts";

type Repository = PullManifest["repositories"][number];
type Location = Pick<Repository, "target" | "space" | "parent" | "subpath">;

async function file(out: RecordWriter, name: string, mode: number, source: AsyncIterable<Buffer>, hash?: Hash, have?: Set<string>) {
  await out.record("file", name, mode & 0o777);
  for await (const piece of source) {
    hash?.update(piece);
    if (have?.size) {
      const id = digest(piece);
      if (have.has(hint(id))) { await out.record("reuse", id, piece.length); continue; }
    }
    await out.bytes(piece);
  }
  await out.record("end-file");
}

// Large files which exactly match their index entry are already in the Git
// objects. Compare raw bytes, without invoking any working-tree filters.
async function indexed(out: RecordWriter, root: string, source: string, dest: string, size: number, mode: number, hash?: Hash) {
  const path = relative(root, source).split(sep).join("/");
  const id = git(root, ["rev-parse", "--verify", ":" + path], true);
  if (!OID.test(id)) return false;
  const object = createHash(id.length === 40 ? "sha1" : "sha256").update("blob " + size + "\0");
  const content = createHash("sha256");
  for await (const bytes of fileChunks(source)) { object.update(bytes); content.update(bytes); }
  if (object.digest("hex") !== id) return false;
  const sum = content.digest("hex");
  hash?.update("git:" + sum);
  await out.record("indexed", dest, { mode: mode & 0o777, size, id, sum });
  return true;
}

async function tree(out: RecordWriter, source: string, dest: string, hash?: Hash, have?: Set<string>, root?: string) {
  if (!libraryMetadata(dest) || have && dest.split("/").some(p => p.toLowerCase() === ".git")) return;
  const attrs = lstatSync(source);
  if (attrs.isSymbolicLink()) {
    const link = readlinkSync(source);
    if (!portableLink(dest, link)) return;
    hash?.update(link);
    await out.record("link", dest, link);
  } else if (attrs.isFile()) {
    if (root && have && attrs.size >= UNIT && !(dest.startsWith("library/") && dest.endsWith(".md"))
      && await indexed(out, root, source, dest, attrs.size, attrs.mode, hash)) return;
    await file(out, dest, attrs.mode, have ? fileChunks(source) : createReadStream(source), hash, have);
  } else if (attrs.isDirectory() && !hash) {
    if (dest === "library/.git") {
      const format = git(join(source, ".."), ["rev-parse", "--show-object-format"]).trim();
      await out.record("library-git", format);
    } else await out.record("dir", dest);
    for (const name of readdirSync(source)) await tree(out, join(source, name), dest + "/" + name, undefined, have, root);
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

export async function exportFiles(home: string, opts: PullSelection, out: RecordWriter, repos: { id: string; root_path: string }[], offer?: Offer) {
  const have = offer && new Set(offer.blocks);
  const sendGit = (dir: string) => (path: string, data: AsyncIterable<Buffer>, hash?: Hash) =>
    file(out, dir + "/" + path, 0o600, data, hash);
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
    const hash = createHash("sha256");
    let head: string | null, branch: string | null;
    if (offer) {
      ({ head, branch } = await exportGit(root, offer, false, sendGit(dir), hash));
    } else {
      // Encrypted v2 clients predating block negotiation and standalone offline exports.
      head = git(root, ["rev-parse", "--verify", "HEAD"], true) || null;
      branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], true) || null;
      const refs = git(root, ["for-each-ref", "--format=%(refname) %(objectname)"]);
      if (refs || head) await sendGit(dir)("repo.bundle", gitStream(root, ["bundle", "create", "-", "--all", ...(head ? ["HEAD"] : [])]));
      hash.update(head ?? "").update(refs).update(branch ?? "");
      await sendGit(dir)("staged.patch", gitStream(root, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv"]), hash);
    }
    const names = gitStream(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"]);
    for await (const name of fields(names)) {
      const from = repoFile(root, name);
      const attrs = from && lstatSync(from, { throwIfNoEntry: false });
      if (!from || !attrs) continue;
      if (attrs.isDirectory()) {
        // A gitlink needs its empty mount point before the parent checkout
        // can be checked for local edits. The submodule owns its own files.
        await out.record("dir", dir + "/tree/" + name);
        continue;
      }
      hash.update(name).update(String(attrs.mode));
      await tree(out, from, dir + "/tree/" + name, hash, have, root);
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
    const entry: Repository = { key, root, ...where, origin, branch, head, revision: hash.digest("hex").slice(0, 20) };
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
      else await tree(out, from, target, undefined, have);
    }
  }
  for (const dir of [...opts.parts.includes("library") ? ["library"] : [], ...opts.own ? ["evals"] : []])
    if (existsSync(join(home, dir))) {
      const root = dir === "library" && lstatSync(join(home, dir, ".git"), { throwIfNoEntry: false })?.isDirectory() ? join(home, dir) : undefined;
      if (offer && root) await exportGit(root, offer, true, sendGit("library-history"));
      await tree(out, join(home, dir), dir, undefined, have, root);
    }
  return repositories;
}

export async function exportAttachments(home: string, names: string[], out: RecordWriter) {
  for (const name of names) {
    const path = join(home, "files", name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    await tree(out, path, "files/" + name);
  }
}

/** Bind a stable attachment list to this snapshot, including the expected size.
 * The names are already content addresses. No attachment body is read for preview. */
export async function attachmentList(home: string, out: RecordWriter) {
  const dir = join(home, "files");
  await out.record("file", "attachment-list", 0o600);
  let lines = "";
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) for (const name of readdirSync(dir)) {
    if (!FILE_NAME.test(name)) continue;
    const file = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!file?.isFile()) continue;
    lines += name + " " + file.size + "\n";
    if (lines.length >= 65536) {
      await out.bytes(Buffer.from(lines));
      lines = "";
    }
  }
  if (lines) await out.bytes(Buffer.from(lines));
  await out.record("end-file");
}
