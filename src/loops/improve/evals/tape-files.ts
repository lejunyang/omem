import * as fs from "node:fs";
import * as paths from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";

const FILE_MAX = 2 * 1024 * 1024;
const FILES_MAX = 8 * 1024 * 1024;
const PATH_MAX = 4000;
const PATHS_MAX = 256;
export type TapeFile = { path: string; encoding: "utf8" | "base64"; data: string };
export type TapeRestore = { root: string; privateTmp: boolean };

export const tapeFilesSchema = z.array(z.object({ path: z.string().min(1).max(PATH_MAX), encoding: z.enum(["utf8", "base64"]), data: z.string().max(Math.ceil(FILE_MAX / 3) * 4) }).strict())
  .max(PATHS_MAX).refine(files => {
    let total = 0;
    return files.every(({ data, encoding }) => {
      const bytes = Buffer.byteLength(data, encoding);
      total += bytes;
      return bytes <= FILE_MAX && total <= FILES_MAX;
    });
  });

// JSON can escape one byte to six characters. Give only the tape callback this larger body limit.
export const TAPE_BODY_LIMIT = FILES_MAX * 6 + 4 * 1024 * 1024;

// This factory also runs in the generated wrapper. All runtime dependencies are passed in.
function tapeFileIO(fs: typeof import("node:fs"), paths: typeof import("node:path"), tmpdir: () => string, limits: number[]) {
  const { closeSync, constants, fstatSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } = fs;
  const { dirname, isAbsolute, relative, resolve, sep } = paths;
  const [FILE_MAX, FILES_MAX, PATH_MAX, PATHS_MAX] = limits;

  /** File-shaped argv values: operands and --option=value, with no knowledge of individual flags. */
  function fileArguments(args: string[]) {
    let options = true;
    const paths = new Set<string>();
    for (let arg of args) {
      if (options && arg === "--") { options = false; continue; }
      if (options && arg.startsWith("-")) {
        const eq = arg.indexOf("=");
        if (eq < 0) continue;
        arg = arg.slice(eq + 1);
      }
      if (arg && arg.length <= PATH_MAX && !arg.includes("\0") && !arg.includes("://")) paths.add(arg);
      if (paths.size >= PATHS_MAX) break;
    }
    return paths;
  }

  function regularStamp(path: string) {
    try {
      const s = lstatSync(path, { bigint: true });
      return s.isFile() ? `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}` : null;
    } catch { return null; }
  }

  function watchTapeFiles(args: string[], cwd: string) {
    return [...fileArguments(args)].map(path => {
      const full = resolve(cwd, path);
      return { path, full, before: regularStamp(full) };
    });
  }

  function captureTapeFiles(watched: ReturnType<typeof watchTapeFiles>): TapeFile[] {
    const files: TapeFile[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const { path, full, before } of watched) {
      const after = regularStamp(full);
      if (!after || before === after || seen.has(full)) continue;
      let fd: number | undefined;
      try {
        fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const s = fstatSync(fd);
        if (!s.isFile() || s.size > FILE_MAX || total + s.size > FILES_MAX) continue;
        const bytes = Buffer.alloc(s.size);
        let n = 0;
        while (n < bytes.length) {
          const got = readSync(fd, bytes, n, bytes.length - n, n);
          if (!got) break;
          n += got;
        }
        if (n !== bytes.length || regularStamp(full) !== after) continue;
        const text = bytes.toString("utf8");
        const utf8 = !text.includes("\0") && bytes.equals(Buffer.from(text));
        files.push({ path, encoding: utf8 ? "utf8" : "base64", data: utf8 ? text : bytes.toString("base64") });
        seen.add(full);
        total += bytes.length;
      } catch { /* inaccessible or not a regular file */ }
      finally { if (fd !== undefined) closeSync(fd); }
    }
    return files;
  }

  function within(root: string, path: string) {
    const rel = relative(root, path);
    return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  }

  function sharedFile(root: string, target: string, bytes: Buffer, noFollow: number) {
    // Publish a whole file at once. Another arm reading the same path can reuse identical bytes.
    const scratch = mkdtempSync(resolve(root, "omem-restore-"));
    try {
      const staged = resolve(scratch, "data");
      writeFileSync(staged, bytes, { mode: 0o600 });
      try { linkSync(staged, target); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(target).isFile()) throw e;
        const fd = openSync(target, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
        try {
          const s = fstatSync(fd);
          if (!s.isFile() || s.size !== bytes.length) throw e;
          const data = Buffer.alloc(bytes.length);
          for (let n = 0; n < data.length;) {
            const got = readSync(fd, data, n, data.length - n, n);
            if (!got) throw e;
            n += got;
          }
          if (!data.equals(bytes)) throw e;
        } finally { closeSync(fd); }
      }
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }

  // Restore only in the arm's scratch directory or its /tmp. Without a sandbox, a shared temporary
  // directory is only safe for new files; never overwrite someone else's files there.
  function restoreTapeFiles(files: TapeFile[], cwd: string, policy?: TapeRestore) {
    for (const file of files) {
      let fd: number | undefined;
      try {
        const full = resolve(cwd, file.path);
        const root = policy && resolve(policy.root);
        const temp = resolve(policy?.privateTmp ? "/tmp" : tmpdir());
        const privateRoot = root && within(root, full) ? root : policy?.privateTmp && within(temp, full) ? temp : null;
        const allowed = privateRoot ?? (policy && within(temp, full) ? temp : null);
        if (!allowed) throw new Error();
        const realRoot = realpathSync(allowed);
        const parts = relative(allowed, dirname(full)).split(sep).filter(Boolean);
        if (!privateRoot && parts.length) throw new Error(); // Shared directories can contain mutable ancestors.
        let parent = realRoot;
        for (const part of parts) {
          parent = resolve(parent, part);
          if (privateRoot && !lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o700 });
          if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw new Error();
        }
        const target = resolve(parent, relative(dirname(full), full));
        if (!within(realRoot, target) || realpathSync(parent) !== parent) throw new Error();
        const noFollow = constants.O_NOFOLLOW ?? 0;
        const bytes = Buffer.from(file.data, file.encoding);
        if (!privateRoot) { sharedFile(realRoot, target, bytes, noFollow); continue; }
        const existing = lstatSync(target, { throwIfNoEntry: false });
        if (existing) {
          if (!existing.isFile() || existing.nlink !== 1) throw new Error();
          fd = openSync(target, constants.O_WRONLY | noFollow | (constants.O_NONBLOCK ?? 0));
          const s = fstatSync(fd);
          if (!s.isFile() || s.nlink !== 1 || s.ino !== existing.ino || s.dev !== existing.dev) throw new Error();
          ftruncateSync(fd, 0);
        } else fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
        writeFileSync(fd, bytes);
      } catch { process.stderr.write("[omem] 跳过录像里的文件，路径不可写或已有文件：" + JSON.stringify(file.path) + "\n"); }
      finally { if (fd !== undefined) closeSync(fd); }
    }
  }

  return { watchTapeFiles, captureTapeFiles, restoreTapeFiles };
}

const limits = [FILE_MAX, FILES_MAX, PATH_MAX, PATHS_MAX];
export const { watchTapeFiles, captureTapeFiles } = tapeFileIO(fs, paths, tmpdir, limits);
export const TAPE_FILE_SCRIPT = `const { watchTapeFiles, captureTapeFiles, restoreTapeFiles } = (${tapeFileIO.toString()})(tapeFs, tapePaths, tmpdir, ${JSON.stringify(limits)});`;
