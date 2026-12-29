import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Asset, StagedFiles } from "./store.ts";

export const GIT_LIMITS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0",
  "-c", "core.bigFileThreshold=4m", "-c", "pack.windowMemory=16m", "-c", "pack.threads=1",
  "-c", "core.deltaBaseCacheLimit=16m", "-c", "core.packedGitLimit=64m", "-c", "core.packedGitWindowSize=8m"];
const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" };

/** Only for small scalar results. File bodies, paths, refs and index entries use pipes. */
export function gitValue(root: string, args: string[], optional = false) {
  const r = spawnSync("git", [...GIT_LIMITS, "--literal-pathspecs", ...args], { cwd: root, timeout: 30000, encoding: "utf8", maxBuffer: 1024 * 1024, env, windowsHide: true });
  if (r.status !== 0 && !optional) throw new Error("无法读取仓库 " + args[0]);
  return r.status === 0 ? r.stdout.trim() : "";
}

/** Keep both pipes flowing, including when git consumes a large index before
 * producing any output. Neither end writes a local bundle, patch or archive. */
export async function* gitStream(root: string, args: string[], input?: AsyncIterable<Buffer> | string) {
  const child = spawn("git", [...GIT_LIMITS, "--literal-pathspecs", ...args], {
    cwd: root, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  const status = new Promise<number | null>(resolve => {
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
  const writing = pipeline(typeof input === "string" ? [Buffer.from(input)] : input ?? [], child.stdin);
  void writing.catch(() => { child.kill(); });
  try {
    for await (const data of child.stdout) yield data as Buffer;
    await writing;
    if (await status !== 0) throw new Error("同步 Git 数据失败：" + args[0]);
  } finally {
    if (child.exitCode === null) child.kill();
    await writing.catch(() => {});
  }
}

export async function gitWrite(root: string, args: string[], input?: AsyncIterable<Buffer> | string) {
  for await (const _ of gitStream(root, args, input)) { /* drain stdout */ }
}

/** A path, ref or history line has a bounded length even if the listing has millions of entries. */
export async function* fields(source: AsyncIterable<Buffer>, end = 0) {
  let pending: Buffer = Buffer.alloc(0);
  for await (const data of source) {
    const bytes = pending.length ? Buffer.concat([pending, data]) : data;
    let at = 0, cut: number;
    while ((cut = bytes.indexOf(end, at)) >= 0) {
      if (cut - at > 64 * 1024) throw new Error("同步文件清单里的条目过长");
      yield bytes.subarray(at, cut).toString("utf8");
      at = cut + 1;
    }
    pending = bytes.subarray(at);
    if (pending.length > 64 * 1024) throw new Error("同步文件清单里的条目过长");
  }
  if (pending.length) throw new Error("同步文件清单不完整");
}

export const UNIT = 1024 * 1024;
export function digest(bytes: Uint8Array | string) { return createHash("sha256").update(bytes).digest("base64url"); }

/** Each chunk is consumed before the next read. Never follow an unlisted symlink. */
export async function* fileChunks(file: string) {
  const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await input.stat();
    if (!stat.isFile()) throw new Error("同步来源不是普通文件");
    const bytes = Buffer.allocUnsafe(Math.min(UNIT, stat.size));
    for (let offset = 0; offset < stat.size;) {
      const n = Math.min(bytes.length, stat.size - offset);
      for (let used = 0; used < n;) {
        const part = await input.read(bytes, used, n - used, null);
        if (!part.bytesRead) throw new Error("同步期间源文件已改变，请重试");
        used += part.bytesRead;
      }
      yield bytes.subarray(0, n);
      offset += n;
    }
    const after = await input.stat();
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) throw new Error("同步期间源文件已改变，请重试");
  } finally { await input.close(); }
}

export async function fileHash(file: string) {
  const hash = createHash("sha256");
  for await (const bytes of fileChunks(file)) hash.update(bytes);
  return hash.digest("hex");
}

export function destination(root: string, name: string) {
  const to = resolve(root, name);
  if (!to.startsWith(resolve(root) + sep) || name.split(/[\\/]/).some(p => !p || p === "." || p === ".." || /[:\0]/.test(p)))
    throw new Error("同步文件超出目标范围");
  for (let cursor = dirname(to); ; cursor = dirname(cursor)) {
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("导入目录不能经过符号链接");
    if (cursor === resolve(root)) return to;
    if (dirname(cursor) === cursor) throw new Error("同步文件超出目标范围");
  }
}

/** Exclusive creation at the final name. Never stage a second cleartext copy.
 * A partially written new file is removed on any ordinary read/write error. */
export async function writeFinal(to: string, stream: AsyncIterable<Buffer>, mode = 0o600) {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  const file = await open(to, "wx", 0o600 | (mode & 0o111));
  try {
    for await (const data of stream) {
      for (let at = 0; at < data.length;) {
        const { bytesWritten } = await file.write(data, at, data.length - at);
        if (!bytesWritten) throw new Error("写入同步文件失败");
        at += bytesWritten;
      }
    }
    await file.close();
  } catch (e) {
    await file.close().catch(() => {});
    rmSync(to, { force: true });
    throw e;
  }
}

/** A peer can reference only a blob for which it provided an exact length and
 * content hash, even if our own object store happens to have additional objects. */
export async function* indexedBytes(root: string, file: Asset) {
  const hash = createHash("sha256");
  let count = 0;
  for await (const bytes of gitStream(root, ["cat-file", "blob", file.link!])) {
    count += bytes.length;
    hash.update(bytes);
    if (count > file.size) throw new Error("Git 文件大小不符");
    yield bytes;
  }
  if (count !== file.size || hash.digest("hex") !== file.digest) throw new Error("Git 文件校验失败");
}

export async function installFile(files: StagedFiles, entry: Asset, to: string) {
  if (entry.kind === "indexed") throw new Error("Git 文件缺少仓库");
  if (entry.kind === "file") return writeFinal(to, files.read(entry), entry.mode);
  if (entry.kind === "dir") {
    const current = lstatSync(to, { throwIfNoEntry: false });
    if (current && !current.isDirectory()) throw new Error("导入目录被其他文件占用");
    mkdirSync(to, { recursive: true, mode: 0o700 });
  } else {
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    try { symlinkSync(entry.link!, to); }
    catch (e) { if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e; }
  }
}

export async function installTree(files: StagedFiles, prefix: string, root: string) {
  if (await files.get(prefix)) mkdirSync(root, { recursive: true, mode: 0o700 });
  for await (const file of files.entries(prefix)) {
    const to = destination(root, file.name.slice(prefix.length + 1));
    if (file.kind === "indexed") {
      const id = gitValue(root, ["rev-parse", "--verify", ":" + file.name.slice(prefix.length + 1)]);
      if (id !== file.link) throw new Error("Git 文件与暂存记录不符");
      await writeFinal(to, indexedBytes(root, file), file.mode);
    } else await installFile(files, file, to);
  }
}
