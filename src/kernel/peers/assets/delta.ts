import { constants, lstatSync, readdirSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { PullSelection } from "../pull-transfer.ts";
import { destination, digest, fields, fileChunks, gitStream, gitValue, UNIT } from "./io.ts";

export const MAX_HINTS = 65_536, MAX_ROOTS = 256, MAX_TIPS = 128;
export const TOKEN = /^[\w-]{43}$/;
export const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export type Basis = { scope: string; tips: string[] };
export type Offer = { version: 1; blocks: string[]; git: Basis[]; history?: boolean };
export const LIBRARY = digest("omem/library");
export const rootKey = (root: string) => digest("omem/repo/" + root);
// The receiver sends a commitment, not a name, read offset or usable reference.
// To refer to a block the producer has to supply the digest of its actual bytes.
export const hint = (hash: string) => digest("omem/pull/block/1/" + hash);
export class BaseChanged extends Error {
  constructor() { super("本机用于增量同步的文件已改变，需重新取完整内容"); }
}

/** Stage zero blobs changed relative to HEAD, without ever generating a binary patch. */
export async function* stagedObjects(root: string) {
  let path = false;
  for await (const field of fields(gitStream(root, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "-z"]))) {
    if (path) { path = false; continue; }
    path = true;
    const [, mode, , object, status] = field.split(" ");
    if (status === "U") throw new Error("仓库还有未解决的暂存冲突，暂不能同步");
    if (mode !== "160000" && mode !== "000000" && OID.test(object)) yield object;
  }
}

type Block = { root: string; name: string; offset: number; length: number };
type Repo = { root: string; tips: Set<string> };

/** Only selected final trees are candidates. The peer cannot choose a local path.
 * Hints are optional and bounded. Exceeding a budget just transmits more bytes. */
export async function inventory(home: string, selection: PullSelection, full = false) {
  const blocks = new Map<string, Block>(), repos = new Map<string, Repo>();
  async function scanRepo(root: string, library: boolean) {
    if (repos.size >= MAX_ROOTS) return;
    const meta = join(root, ".git");
    if (!lstatSync(meta, { throwIfNoEntry: false })?.isDirectory()) return;
    let scope = LIBRARY;
    if (!library) {
      const marker = join(meta, "omem-pull-source"), stat = lstatSync(marker, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size !== 43) return;
      scope = readFileSync(marker, "ascii");
      if (!TOKEN.test(scope) || repos.has(scope)) return;
    }
    const head = gitValue(root, ["rev-parse", "--verify", "HEAD"], true);
    const tips = new Set<string>();
    if (OID.test(head)) tips.add(head);
    try {
      if (library && head) {
        // The last imported tip may be the second parent of a local merge.
        for await (const id of fields(gitStream(root, ["rev-list", "--max-count=" + MAX_TIPS, "HEAD"]), 10)) if (OID.test(id)) tips.add(id);
      } else if (!library) {
        for await (const id of stagedObjects(root)) {
          tips.add(id);
          if (tips.size >= MAX_TIPS) break;
        }
        if (tips.size < MAX_TIPS) for await (const id of fields(gitStream(root, ["for-each-ref", "--count=" + MAX_TIPS, "--format=%(objectname)"]), 10)) {
          if (OID.test(id)) tips.add(id);
          if (tips.size >= MAX_TIPS) break;
        }
      }
      if (tips.size) repos.set(scope, { root, tips });
    } catch { /* No Git exclusions for an unreadable, incomplete or busy checkout. */ }
  }
  async function scan(root: string, prefix = "", library = false) {
    const dir = prefix ? join(root, prefix) : root;
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    if (!library || !prefix) await scanRepo(dir, library);
    if (blocks.size >= MAX_HINTS) return;
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name.toLowerCase() === ".git" || item.isSymbolicLink()) continue;
      const name = prefix ? prefix + "/" + item.name : item.name;
      if (item.isDirectory()) await scan(root, name, library);
      else if (item.isFile()) {
        let offset = 0;
        try {
          for await (const chunk of fileChunks(destination(root, name))) {
            blocks.set(hint(digest(chunk)), { root, name, offset, length: chunk.length });
            offset += chunk.length;
            if (blocks.size >= MAX_HINTS) return;
          }
        } catch { /* Changed while scanning. Verification below is mandatory on reuse. */ }
      }
      if (blocks.size >= MAX_HINTS) return;
    }
  }
  if (!full && !selection.preview) {
    if (selection.parts.includes("library")) await scan(join(home, "library"), "", true);
    if (selection.parts.includes("runs")) await scan(join(home, "runs"));
    if (selection.own) await scan(join(home, "evals"));
    if (selection.parts.some(p => p === "repos" || p === "runs")) {
      const pulled = join(home, "repos", "pulled");
      if (lstatSync(pulled, { throwIfNoEntry: false })?.isDirectory()) {
        const roots = readdirSync(pulled).filter(n => selection.parts.includes(n.startsWith("work-") ? "runs" : "repos"))
          .map(n => ({ root: join(pulled, n), mtime: lstatSync(join(pulled, n), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
          .sort((a, b) => b.mtime - a.mtime);
        for (const { root } of roots) await scan(root);
      }
    }
  }
  const history = selection.parts.includes("library") && !selection.preview &&
    !!lstatSync(join(home, "library/.git/omem-history"), { throwIfNoEntry: false })?.isFile();
  const offer: Offer = { version: 1, blocks: [...blocks.keys()].sort(), history,
    git: [...repos].map(([scope, { tips }]) => ({ scope, tips: [...tips].sort() })).sort((a, b) => a.scope.localeCompare(b.scope)) };
  async function read(hash: string, length: number) {
    if (!TOKEN.test(hash) || !Number.isSafeInteger(length) || length < 1 || length > UNIT) throw new Error("复用块格式错误");
    const block = blocks.get(hint(hash));
    if (!block || block.length !== length) throw new BaseChanged();
    try {
      const input = await open(destination(block.root, block.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (!(await input.stat()).isFile()) throw new BaseChanged();
        const bytes = Buffer.allocUnsafe(length);
        for (let at = 0; at < length;) {
          const { bytesRead } = await input.read(bytes, at, length - at, block.offset + at);
          if (!bytesRead) throw new BaseChanged();
          at += bytesRead;
        }
        if (digest(bytes) !== hash) throw new BaseChanged();
        return bytes;
      } finally { await input.close(); }
    } catch { throw new BaseChanged(); }
  }
  function basis(scope: string, ids: string[]) {
    const repo = repos.get(scope);
    if (!repo || ids.some(id => !repo.tips.has(id))) throw new BaseChanged();
    return repo.root;
  }
  return { offer, read, basis };
}
export type Inventory = Awaited<ReturnType<typeof inventory>>;
