import { execFile } from "node:child_process";
import { setPriority } from "node:os";

/**
 * Running one short command, shared by the spawner helper process (core/spawner-worker.ts) and the
 * service's own fallback (core/spawner.ts). Only Node built-ins here: the helper must stay small.
 */

/** One command, as plain data so it can cross the IPC channel. */
export type RunRequest = {
  file: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  killSignal?: NodeJS.Signals | number;
  windowsHide?: boolean;
  shell?: boolean | string;
  /** Written to the command's stdin, which is then closed. Without it stdin stays an open pipe, as with execFile. */
  input?: string | Uint8Array;
  /** Scheduling priority (os.setPriority) for the started process. */
  priority?: number;
};
/** The fields of execFile's error callers look at (code, killed, signal, cmd, errno…), without the object. */
export type RunError = {
  name: string;
  message: string;
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  cmd?: string;
  errno?: number;
  syscall?: string;
  path?: string;
  spawnargs?: string[];
};
export type RunResult = { stdout: Buffer; stderr: Buffer; error?: RunError };

const FIELDS = ["code", "killed", "signal", "cmd", "errno", "syscall", "path", "spawnargs"] as const;
export function plainError(e: unknown): RunError {
  const source = (e ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { name: e instanceof Error ? e.name : "Error", message: e instanceof Error ? e.message : String(e) };
  for (const k of FIELDS) if (source[k] !== undefined) out[k] = source[k];
  return out as RunError;
}

const buffer = (v: unknown) => (Buffer.isBuffer(v) ? v : Buffer.from(typeof v === "string" ? v : ""));

/**
 * execFile with the output as bytes: the caller decodes it. In the helper that keeps tens of MB of
 * lark-cli output out of its small V8 heap (Buffers live outside it); maxBuffer counts bytes either way.
 */
export function runFile(req: RunRequest, signal: AbortSignal | undefined, done: (r: RunResult) => void) {
  const { file, args, input, priority, ...options } = req;
  let child: ReturnType<typeof execFile>;
  try {
    child = execFile(file, args, { ...options, encoding: "buffer", signal }, (err, stdout, stderr) =>
      done({ stdout: buffer(stdout), stderr: buffer(stderr), error: err ? plainError(err) : undefined }));
  } catch (e) {
    // Invalid arguments throw synchronously; promisify(execFile) turns that into a rejection too.
    done({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: plainError(e) });
    return;
  }
  if (priority !== undefined && child.pid) try { setPriority(child.pid, priority); } catch { /* not permitted here */ }
  if (input !== undefined && child.stdin) {
    // A program that exits without reading its input closes the pipe first (EPIPE): its exit is the result.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  }
}
