import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";

const MAX_FILES = 50;
const MAX_FILE_BYTES = 20 * 1024 ** 2;
const MAX_TOTAL_BYTES = 100 * 1024 ** 2;
const linux = process.platform === "linux";

// Both the command and the receiving agent can write their respective directories. On Linux, open
// each component without following links and use the pinned directory for subsequent operations.
async function inDirectory<T>(dir: string, use: (path: string) => Promise<T>): Promise<T> {
  if (!linux) {
    if (!(await lstat(dir)).isDirectory()) throw new Error("不是目录");
    return use(dir);
  }
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { return await use("/proc/self/fd/" + handle.fd); }
  finally { await handle.close(); }
}

async function* ordinaryFiles(dir: string, signal: AbortSignal, parts: string[] = []): AsyncGenerator<{ source: string; parts: string[] }> {
  // Keep each directory open until its entries have been consumed.
  let handle: FileHandle | undefined;
  try {
    if (linux) handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    if (!handle && !(await lstat(dir)).isDirectory()) return;
    const root = handle ? "/proc/self/fd/" + handle.fd : dir;
    const entries = await readdir(root, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (signal.aborted) return;
      if (!parts.length && entry.name.startsWith(".")) continue;
      const source = join(root, entry.name);
      const path = [...parts, entry.name];
      if (entry.isFile()) yield { source, parts: path };
      else if (entry.isDirectory()) yield* ordinaryFiles(source, signal, path);
    }
  } catch { /* The command may leave an unreadable directory or remove it on exit. */ }
  finally { await handle?.close(); }
}

async function readOutput(path: string, remaining: number) {
  const before = linux ? undefined : await lstat(path);
  if (before && !before.isFile()) return;
  // O_PATH pins a Linux entry without actually opening a device or a pipe if the entry changed.
  const handle = await open(path, linux ? 0x200000 | constants.O_NOFOLLOW : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > Math.min(MAX_FILE_BYTES, remaining)) return;
    if (before && (before.dev !== stat.dev || before.ino !== stat.ino)) return;
    const reader = linux ? await open("/proc/self/fd/" + handle.fd, "r") : handle;
    try {
      const bytes = Buffer.allocUnsafe(stat.size);
      let at = 0;
      while (at < bytes.length) {
        const { bytesRead } = await reader.read(bytes, at, bytes.length - at);
        if (bytesRead === 0) break;
        at += bytesRead;
      }
      return bytes.subarray(0, at);
    } finally { if (reader !== handle) await reader.close(); }
  } finally { await handle.close(); }
}

async function writeOutput(dir: string, parts: string[], data: Buffer, index = 0): Promise<void> {
  const path = join(dir, parts[index]!);
  if (index < parts.length - 1) {
    await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
    return inDirectory(path, root => writeOutput(root, parts, data, index + 1));
  }
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(data); }
  catch (error) {
    await unlink(path).catch(() => {});
    throw error;
  } finally { await file.close(); }
}

type OutputRun = { runsDir: string; runId: string; sandboxed: boolean; privateTmp?: string };

/** The source was empty before the command. Its HOME and state mounts are outside this tree. */
export async function collectLentOutput(source: string, run: OutputRun, signal: AbortSignal) {
  const { runsDir, runId, sandboxed, privateTmp } = run;
  const result = { paths: [] as string[], bytes: 0, skipped: 0 };
  if ((sandboxed && !privateTmp) || !runId || basename(runId) !== runId || runId === "." || runId === "..") return result;
  const batch = randomBytes(5).toString("hex");
  const base = privateTmp ?? runsDir;
  const destination = [...(privateTmp ? [] : [runId, "scratch"]), "lent-output", batch];
  const shown = privateTmp ? posix.join("/tmp", ...destination) : join(runsDir, ...destination);
  // The host's parent directories can have system aliases (e.g. /var on macOS).
  const directory = await realpath(dirname(source)).then(parent => join(parent, basename(source)), () => source);
  for await (const { source: path, parts } of ordinaryFiles(directory, signal)) {
    if (signal.aborted) break;
    try {
      const data = result.paths.length >= MAX_FILES ? undefined : await readOutput(path, MAX_TOTAL_BYTES - result.bytes);
      if (signal.aborted) break;
      if (!data) {
        result.skipped++;
        continue;
      }
      await inDirectory(base, root => writeOutput(root, [...destination, ...parts], data));
      result.paths.push(privateTmp ? posix.join(shown, ...parts) : join(shown, ...parts));
      result.bytes += data.length;
    } catch { result.skipped++; }
  }
  return result;
}
