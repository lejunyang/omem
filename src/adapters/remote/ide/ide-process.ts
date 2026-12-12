import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandLine, killPid } from "../../../kernel/base/procs.ts";

/**
 * The serve-web behind /ide (ide-web.ts) as a process of its own: started through a launcher that
 * exits at once (ide-launch.ts), so it is not in omem's process tree and a supervisor restarting omem
 * (PM2 stops the whole tree) leaves it running. What the next omem needs to use it again is recorded
 * in `<data dir>/ide/serve-web.json` (0600: it holds the connection token). It is stopped by
 * `omem service stop`, or when a start finds it unusable (gone, not answering, another build).
 */
export type IdeProcess = {
  pid: number;
  port: number;
  /** serve-web's connection token: random per start, only in this file and omem's memory. */
  token: string;
  /** The server build it runs (`--commit-id`), null when serve-web picks its own. */
  commit: string | null;
  /** The VS Code CLI it was started with. */
  cli: string;
  /** What it was given about this omem (address, token, data directory), hashed: when that changes it starts again. */
  env: string;
  startedAt: string;
};

export const ideProcessFile = (home: string) => join(home, "ide", "serve-web.json");

export function readIdeProcess(home: string): IdeProcess | null {
  try {
    const s = JSON.parse(readFileSync(ideProcessFile(home), "utf8")) as IdeProcess;
    return Number.isInteger(s.pid) && s.pid > 1 && Number.isInteger(s.port) && s.port > 0 && typeof s.token === "string" && s.token ? s : null;
  } catch {
    return null;
  }
}

export function writeIdeProcess(home: string, s: IdeProcess) {
  const file = ideProcessFile(home);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(s, null, 2), { mode: 0o600 });
  // An existing file keeps its mode on write.
  try {
    chmodSync(file, 0o600);
  } catch {}
}

export const clearIdeProcess = (home: string) => rmSync(ideProcessFile(home), { force: true });

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // Exists, owned by someone else: not one omem started.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether the recorded process is still that serve-web: alive, and its command line is serve-web on
 * the recorded port (a pid used again by something else is left alone).
 */
export function isRecordedServeWeb(s: Pick<IdeProcess, "pid" | "port">) {
  if (!alive(s.pid)) return false;
  const cmd = commandLine(s.pid);
  return cmd.includes("serve-web") && new RegExp(`--port[= ]${s.port}(\\s|$|")`).test(cmd);
}

const launcher = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./ide-launch.ts" : "./ide-launch.js", import.meta.url));

/**
 * Start `file args` detached from omem through the launcher; resolves to its pid once it runs.
 * Its output goes to `log` (overwritten each start); the environment is passed on as it is given.
 */
export function launchDetached(o: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; log: string }): Promise<number> {
  const spec = Buffer.from(JSON.stringify({ file: o.file, args: o.args, cwd: o.cwd, log: o.log }), "utf8").toString("base64url");
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, [launcher, spec], { cwd: o.cwd, env: o.env, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.once("error", fail);
    child.once("close", (code) => {
      const pid = Number(out.trim());
      if (code === 0 && Number.isInteger(pid) && pid > 1) ok(pid);
      else fail(new Error(err.trim() || `启动器退出（${code}）`));
    });
  });
}

/** Stop the recorded serve-web of a data directory (`omem service stop`); true when one was running. */
export function stopIdeProcess(home: string) {
  const s = readIdeProcess(home);
  const running = !!s && isRecordedServeWeb(s);
  if (running) killPid(s!.pid);
  if (existsSync(ideProcessFile(home))) clearIdeProcess(home);
  return running;
}
