import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { LIBRARY, MAX_TIPS, OID, TOKEN, type Inventory } from "./delta.ts";
import { fields, gitStream, gitValue, gitWrite, indexedBytes } from "./io.ts";
import type { StagedFiles } from "./store.ts";
import { one, setKv, type Db } from "../../../core/db.ts";
import { sha256 } from "../../../core/util.ts";
import type { ReceivedSnapshot } from "../pull-transfer.ts";
import type { GitInfo } from "./send-git.ts";

const infoSchema = z.object({
  scope: z.string().regex(TOKEN), format: z.enum(["sha1", "sha256"]),
  head: z.string().regex(OID).nullable(), branch: z.string().min(1).max(1024).nullable(),
  bases: z.array(z.string().regex(OID)).max(MAX_TIPS),
}).strict();

export async function gitInfo(files: StagedFiles, prefix: string, scope: string) {
  const info = infoSchema.parse(JSON.parse(await files.text(prefix + "/info", 32 * 1024) ?? "null"));
  if (info.scope !== scope) throw new Error("Git 快照与本次同步范围不符");
  return info;
}

export async function gitObjects(files: StagedFiles, prefix: string, root: string, info: GitInfo, inventory?: Inventory,
  moved?: { home: string; backup: string }) {
  if (gitValue(root, ["rev-parse", "--show-object-format"]) !== info.format) throw new Error("两端 Git 对象格式不同");
  const index = ["index-pack", "--stdin", "--threads=1"];
  if (info.bases.length) {
    let from = inventory?.basis(info.scope, info.bases);
    if (!from) throw new Error("缺少本机 Git 基准版本");
    if (moved) from = join(moved.backup, relative(moved.home, from));
    // A restored checkout owns its history. Don't borrow objects via alternates
    // or depend on a previous backup surviving after the pull.
    if (from !== root) {
      const prior = gitStream(from, ["pack-objects", "--stdout", "--revs", "--quiet"], info.bases.join("\n") + "\n");
      await gitWrite(root, index, prior);
    }
    files.stats.gitBases += info.bases.length;
  }
  const pack = await files.get(prefix + "/objects.pack");
  if (!pack || pack.kind !== "file") throw new Error("缺少 Git 对象包");
  if (pack.size) await gitWrite(root, index, files.read(pack));
  if (info.head) gitValue(root, ["cat-file", "-e", info.head + "^{commit}"]);
}

async function* refs(files: StagedFiles, prefix: string) {
  for await (const line of fields(files.read(prefix + "/refs"), 10)) {
    const [object, name, more] = line.split(" ");
    if (more !== undefined || !OID.test(object) || !name?.startsWith("refs/") || /[\s\0]/.test(name))
      throw new Error("Git 引用不合法");
    yield Buffer.from("create " + name + " " + object + "\n");
  }
}

export async function initGit(files: StagedFiles, prefix: string, root: string, info: GitInfo, inventory?: Inventory,
  moved?: { home: string; backup: string }) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (existsSync(join(root, ".git"))) throw new Error("目标仓库已有 Git 数据");
  gitValue(root, ["init", "--template=", "--object-format=" + info.format, "-q"]);
  await gitObjects(files, prefix, root, info, inventory, moved);
  await gitWrite(root, ["update-ref", "--stdin"], refs(files, prefix));
  if (info.branch) {
    gitValue(root, ["check-ref-format", "refs/heads/" + info.branch]);
    gitValue(root, ["symbolic-ref", "HEAD", "refs/heads/" + info.branch]);
  }
  if (info.head) gitValue(root, ["update-ref", ...info.branch ? [] : ["--no-deref"], "HEAD", info.head]);
  await gitWrite(root, ["update-index", "-z", "--index-info"], files.read(prefix + "/index"));
  if (info.scope !== LIBRARY) writeFileSync(join(root, ".git/omem-pull-source"), info.scope, { mode: 0o600 });
}

/** The incoming library never needs a checkout. Feed the verified, relocated
 * worktree straight to the destination object store. Fast-import streams blobs
 * with a declared length, so even a single huge blob stays out of the JS heap. */
async function* libraryCommit(root: string, files: StagedFiles, head: string | null, second: string | null) {
  const message = "pull: include snapshot files and relocated citations";
  yield Buffer.from("reset refs/omem/pulled\n\ncommit refs/omem/pulled\ncommitter omem <omem@localhost> "
    + Math.floor(Date.now() / 1000) + " +0000\ndata " + message.length + "\n" + message + "\n" +
    (head ? "from " + head + "\n" : "") + (second ? "merge " + second + "\n" : "") + "deleteall\n");
  for await (const entry of files.entries("library")) {
    if (entry.kind === "dir") continue;
    const path = entry.name.slice("library/".length);
    if (path.split("/").some(p => p.toLowerCase() === ".git") || /[\0-\x1f]/.test(path)) throw new Error("知识库路径不合法");
    const link = entry.kind === "link" ? Buffer.from(entry.link!) : null;
    const mode = link ? "120000" : entry.mode & 0o111 ? "100755" : "100644";
    if (entry.kind === "indexed") {
      for await (const _ of indexedBytes(root, entry)) { /* verify before referring to the object */ }
      yield Buffer.from("M " + mode + " " + entry.link + " " + JSON.stringify(path) + "\n");
      continue;
    }
    yield Buffer.from("M " + mode + " inline " + JSON.stringify(path) + "\ndata " + (link?.length ?? entry.size) + "\n");
    if (link) yield link;
    else yield* files.read(entry);
    yield Buffer.from("\n");
  }
  yield Buffer.from("\ndone\n");
}

// Only the local receipt of a completed merge may be used as its next parent.
// In particular, an uncommitted file on the sender is not a new unrelated
// branch every time. An erased or replaced local history invalidates the receipt.
export async function importLibraryCommit(root: string, db: Db, received: ReceivedSnapshot) {
  if (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Error("本机知识库缺少 Git 历史");
  const { assets: files, inventory } = received;
  const meta = await gitInfo(files, "library-history", LIBRARY);
  const key = "pull_library:" + sha256(JSON.stringify([received.origin, received.manifest.home]));
  const previous = await one<{ value: string }>(db, "select value from kv where key=?", key);
  const [last, base, digest] = (previous?.value ?? "").split(" ");
  const hash = createHash("sha256");
  for await (const f of files.entries("library")) hash.update(JSON.stringify([f.name, f.mode, f.kind, f.link, f.digest]));
  const signature = hash.digest("hex");
  const ancestor = (a: string, b: string) => {
    try { gitValue(root, ["merge-base", "--is-ancestor", a, b]); return true; }
    catch { return false; }
  };
  const present = OID.test(last) && ancestor(last, "HEAD");
  if (present && base === (meta.head ?? "-") && digest === signature) return null;
  await gitObjects(files, "library-history", root, meta, inventory);
  let parent = meta.head, second: string | null = null;
  if (present && last !== base && (base === "-" || meta.head && OID.test(base) && ancestor(base, meta.head))) {
    parent = last;
    if (meta.head && !ancestor(meta.head, last)) second = meta.head;
  }
  await gitWrite(root, ["fast-import", "--quiet", "--force", "--big-file-threshold=4m", "--done"], libraryCommit(root, files, parent, second));
  const tip = "refs/omem/pulled";
  if (parent && !second && gitValue(root, ["rev-parse", tip + "^{tree}"]) === gitValue(root, ["rev-parse", parent + "^{tree}"]))
    gitValue(root, ["update-ref", tip, parent]);
  const id = gitValue(root, ["rev-parse", tip]);
  return () => setKv(db, key, [id, meta.head ?? "-", signature].join(" "));
}
