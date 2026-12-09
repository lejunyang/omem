import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { plainError, runFile, type RunError, type RunRequest, type RunResult } from "./spawner-run.ts";

/**
 * Short commands (lark-cli, ffprobe, du…) started by a small resident helper process instead of the
 * service itself. fork() copies the page tables of the process that calls it, and the main thread waits
 * for that: measured on Linux, 1.3 ms at 52 MB RSS, 51 ms at 1.7 GB, 119 ms at 4.2 GB. The service runs
 * at 1.7–4 GB and a Feishu crawl starts several hundred lark-cli processes a minute, so starting them
 * here took about a tenth of the main thread. The helper (core/spawner-worker.ts) stays at a few tens of MB.
 *
 * `execFileAsync` answers like `promisify(execFile)`: { stdout, stderr } on success; otherwise an Error
 * whose message starts with "Command failed" (non-zero exit, timeout, maxBuffer kept execFile's own
 * words) carrying code, killed, signal, cmd, stdout and stderr. Long-running processes with streamed
 * stdio (agents, previews, ffmpeg encodes watched for memory) do not go through here.
 */

export type ExecOptions = {
  cwd?: string;
  /**
   * The command's whole environment. Without it the service's `process.env` as it is now is sent along
   * (a few KB per call): the helper's own env is a copy from when it started, and the service changes
   * process.env later (setup, tests' stubEnv), which a direct execFile would have seen.
   */
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  killSignal?: NodeJS.Signals | number;
  windowsHide?: boolean;
  shell?: boolean | string;
  signal?: AbortSignal;
  /** Not in execFile: written to stdin, which is then closed. */
  input?: string | Uint8Array;
  /** Not in execFile: os.setPriority for the started process (a positive value is nicer). */
  priority?: number;
};
type Encoding = BufferEncoding | "buffer" | null | undefined;

export type ExecError = Error & { code?: string | number | null; killed?: boolean; signal?: NodeJS.Signals | null; cmd?: string; stdout: string | Buffer; stderr: string | Buffer };

type Pending = { child: ChildProcess; since: number; finish: (r: RunResult) => void };
const WORKER = new URL(import.meta.url.endsWith(".ts") ? "./spawner-worker.ts" : "./spawner-worker.js", import.meta.url);
/** Crashes this close together send commands back to the service's own execFile for a while. */
const CRASH_WINDOW_MS = 5 * 60_000;
const CRASHES_BEFORE_DIRECT = 3;
const DIRECT_FOR_MS = 10 * 60_000;
/**
 * A helper that stops answering without dying (stuck, stopped) would leave its callers waiting for ever.
 * A command with a timeout that has not come back `grace` after it: the helper is asked for a pong. Any
 * command out longer than `stale`: the same, checked every `checkEvery` while something is out.
 * No pong within `pingWait` and the helper is killed, its commands answered with an error.
 */
const timing = { grace: 15_000, pingWait: 5_000, stale: 10 * 60_000, checkEvery: 60_000 };
/** Tests: shorter waits. */
export function setSpawnerTimingForTests(t: Partial<typeof timing>) { Object.assign(timing, t); }

let helper: ChildProcess | null = null;
let seq = 0;
const pending = new Map<number, Pending>();
let crashTimes: number[] = [];
let directUntil = 0;
/** Tests that mock node:child_process in their own process: commands run there, not in the helper. */
let directForTests = false;
export function setSpawnerDirectForTests(on: boolean) { directForTests = on; }
const counts = { handled: 0, crashes: 0, direct: 0 };
let pings = 0;
const pongs = new Map<number, () => void>();
let watch: ReturnType<typeof setInterval> | null = null;

/** The helper's pid, how many commands it ran, how often it died, and how many ran in the service instead. */
export function spawnerStats() {
  return {
    pid: helper?.connected ? helper.pid ?? null : null,
    handled: counts.handled,
    crashes: counts.crashes,
    direct: counts.direct,
    directUntil: directUntil > Date.now() ? new Date(directUntil).toISOString() : null,
  };
}

function crashed(why: string) {
  counts.crashes++;
  const now = Date.now();
  crashTimes = [...crashTimes.filter((t) => now - t < CRASH_WINDOW_MS), now];
  if (crashTimes.length >= CRASHES_BEFORE_DIRECT) {
    crashTimes = [];
    directUntil = now + DIRECT_FOR_MS;
    console.warn(`[omem] 启动子进程的辅助进程连续退出（${why}），${DIRECT_FOR_MS / 60_000} 分钟内改由服务自己启动`);
  }
}

function start(): ChildProcess | null {
  if (helper?.connected) return helper;
  if (Date.now() < directUntil) return null;
  let child: ChildProcess;
  try {
    // A small heap: it only holds requests and the Buffers of output (kept outside the V8 heap).
    child = fork(fileURLToPath(WORKER), [], { serialization: "advanced", execArgv: ["--max-old-space-size=64"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  } catch (e) {
    crashed((e as Error).message);
    return null;
  }
  helper = child;
  const gone = (why: string) => {
    if (helper !== child) return;
    helper = null;
    crashed(why);
    drop(child, `启动子进程的辅助进程意外退出（${why}），这次命令没有结果`);
  };
  child.on("error", (e) => gone(e.message));
  child.on("exit", (code, signal) => gone(signal ?? `exit ${code}`));
  child.on("message", (m: (RunResult & { id: number }) | { pong: number }) => {
    if ("pong" in m) { pongs.get(m.pong)?.(); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    counts.handled++;
    p.finish(m);
  });
  // Neither the helper nor its channel keeps the service alive; the channel is held while a command is out.
  child.unref();
  child.channel?.unref();
  return child;
}

/** Answer every command out on `child` with an error. Not sent again: the command may already have done its work (a write), and only its caller can tell. */
function drop(child: ChildProcess, message: string) {
  for (const [id, p] of pending) {
    if (p.child !== child) continue;
    pending.delete(id);
    p.finish({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: { name: "Error", message } });
  }
}

/** Whether the helper answers a ping within `pingWait`. */
function alive(child: ChildProcess): Promise<boolean> {
  if (!child.connected) return Promise.resolve(false);
  const n = ++pings;
  return new Promise((resolve) => {
    const settle = (ok: boolean) => { clearTimeout(timer); pongs.delete(n); resolve(ok); };
    const timer = setTimeout(() => settle(false), timing.pingWait);
    timer.unref();
    pongs.set(n, () => settle(true));
    try { child.send({ op: "ping", n }, (e: Error | null) => { if (e) settle(false); }); }
    catch { settle(false); }
  });
}

/** The helper does not answer: killed and counted as a crash (several in a row run commands in the service); the next call starts a new one. */
function wedged(child: ChildProcess, why: string) {
  if (helper === child) helper = null;
  crashed(why);
  drop(child, `启动子进程的辅助进程没有响应（${why}），已停掉它，这次命令没有结果`);
  child.kill("SIGKILL");
}

/** A command out on the helper for a long time: is the helper still there? At most once per `checkEvery`, only while something is out. */
let checking = false;
async function checkStale() {
  if (checking) return;
  const child = helper;
  const now = Date.now();
  if (!child || ![...pending.values()].some((p) => p.child === child && now - p.since > timing.stale)) return;
  checking = true;
  try { if (!(await alive(child))) wedged(child, `有命令等了 ${Math.round(timing.stale / 60_000)} 分钟以上，辅助进程也不回应`); }
  finally { checking = false; }
}

function hold() {
  if (pending.size) {
    helper?.channel?.ref();
    if (!watch) { watch = setInterval(() => void checkStale(), timing.checkEvery); watch.unref(); }
  } else {
    helper?.channel?.unref();
    if (watch) { clearInterval(watch); watch = null; }
  }
}

/** Stop the helper (service shutdown). Commands still out are answered with an error; the next call starts a new one. */
export function stopSpawner() {
  const child = helper;
  helper = null;
  if (child) drop(child, "启动子进程的辅助进程已停止，这次命令没有结果");
  child?.kill();
  hold();
}

function decode(b: Buffer, encoding: Encoding): string | Buffer {
  if (encoding === "buffer" || encoding === null) return b;
  return b.toString(encoding ?? "utf8");
}

function rebuild(e: RunError, stdout: string | Buffer, stderr: string | Buffer): ExecError {
  const { name, message, ...fields } = e;
  const err = Object.assign(new Error(message), fields, { stdout, stderr }) as ExecError;
  if (name !== "Error") err.name = name;
  return err;
}

/** Run a command through the helper, or in the service when the helper is unavailable; `promisify(execFile)` semantics. */
export function execFileAsync(file: string, args: readonly string[], options: ExecOptions & { encoding: "buffer" | null }): Promise<{ stdout: Buffer; stderr: Buffer }>;
export function execFileAsync(file: string, args?: readonly string[], options?: ExecOptions & { encoding?: BufferEncoding }): Promise<{ stdout: string; stderr: string }>;
export function execFileAsync(file: string, args: readonly string[] = [], options: ExecOptions & { encoding?: Encoding } = {}): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const { signal, encoding, env, ...rest } = options;
  return new Promise((resolve, reject) => {
    const finish = (r: RunResult) => {
      signal?.removeEventListener("abort", abort);
      const stdout = decode(r.stdout, encoding), stderr = decode(r.stderr, encoding);
      if (r.error) reject(rebuild(r.error, stdout, stderr));
      else resolve({ stdout, stderr });
    };
    let abort = () => {};
    if (signal?.aborted) {
      // execFile with an already aborted signal answers with an AbortError and starts nothing.
      const e = new Error("The operation was aborted", { cause: signal.reason });
      finish({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: { ...plainError(e), name: "AbortError", code: "ABORT_ERR" } });
      return;
    }
    const req: RunRequest = { ...rest, file, args: [...args], env: env ?? { ...process.env } };
    const child = directForTests ? null : start();
    if (child) {
      const id = ++seq;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      pending.set(id, { child, since: Date.now(), finish: (r) => { clearTimeout(deadline); finish(r); hold(); } });
      hold();
      // execFile has killed the command at its timeout; still no answer well after it: is the helper stuck?
      // A helper that answers keeps running (a command can outlive its kill when something holds its output
      // open, and a direct execFile would wait for it too); one that does not is stopped with its commands.
      if (rest.timeout && rest.timeout > 0) {
        deadline = setTimeout(() => {
          if (!pending.has(id)) return;
          void alive(child).then((ok) => { if (!ok && pending.has(id)) wedged(child, `命令超过时限 ${rest.timeout} ms 后仍未返回`); });
        }, rest.timeout + timing.grace);
        deadline.unref();
      }
      try {
        child.send({ op: "run", id, req }, (e: Error | null) => {
          if (!e || !pending.has(id)) return;
          // Not delivered (the channel closed under it): nothing ran yet, so the service runs it itself.
          pending.delete(id);
          clearTimeout(deadline);
          hold();
          direct();
        });
        abort = () => { if (child.connected) child.send({ op: "abort", id }, () => {}); };
        signal?.addEventListener("abort", abort, { once: true });
        return;
      } catch {
        pending.delete(id);
        clearTimeout(deadline);
        hold();
      }
    }
    direct();
    function direct() {
      counts.direct++;
      runFile(req, signal, finish);
    }
  });
}
