import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { App } from "../../../core/app.ts";
import { launch, stop } from "../host/spawn.ts";
import { type AccountEntry, ensureAccountHome, expandPath, accountRun } from "./state.ts";

// ---------------------------------------------------------------- commands in the user's sandbox

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
export const clean = (s: string) => s.replace(ANSI, "");

/**
 * What a failed status check said, for the page. A CLI that answers in JSON (`--output-format json`)
 * puts its message in `error`; otherwise the output's tail. A https link in the message is something the
 * person has to open before the login counts (the account provider asking to verify the account, say:
 * the login went through but every check fails until then), so it is kept apart as `verifyUrl` and the
 * message is kept from its start, where the reason is.
 */
export function checkFailure(out: string, code: number | null): { error: string; verifyUrl?: string } {
  const text = out.trim();
  let message: string | undefined;
  for (const line of text.split("\n").reverse()) {
    const l = line.trim();
    if (!l.startsWith("{") || !l.endsWith("}")) continue;
    try {
      const e = (JSON.parse(l) as { error?: unknown }).error;
      const m = typeof e === "string" ? e : e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string" ? (e as { message: string }).message : undefined;
      if (m?.trim()) { message = m.trim(); break; }
    } catch { /* not JSON */ }
  }
  const verifyUrl = /https:\/\/[^\s"'<>\\]+/.exec(message ?? text)?.[0];
  if (verifyUrl) {
    const rest = (message ?? text).replace(verifyUrl, " ").replace(/\s+/g, " ").trim();
    return { error: rest.slice(0, 500) || `退出码 ${code}`, verifyUrl };
  }
  const said = (message ?? text).replace(/\s+/g, " ").trim();
  return { error: (message ? said.slice(0, 500) : said.slice(-300)) || `退出码 ${code}` };
}

export function cliOf(entry: AccountEntry) {
  const c = entry.account.cli ?? entry.command;
  return /[~$/]/.test(c) ? expandPath(c) : c;
}

export async function start(app: App, userId: string, entry: AccountEntry, args: string[], loginTmp?: string): Promise<ChildProcessWithoutNullStreams> {
  const home = await ensureAccountHome(app, userId, entry);
  const sandbox = await accountRun(app, userId, entry);
  if (loginTmp) sandbox.env.TMPDIR = loginTmp;
  return launch(cliOf(entry), args, { cwd: home, env: { ...entry.account.cliEnv }, sandbox });
}

/** Run one short command of the backend in the user's sandbox: its exit code and what it printed. */
export async function runShort(app: App, userId: string, entry: AccountEntry, args: string[], timeoutMs = 30_000): Promise<{ code: number | null; out: string }> {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = await start(app, userId, entry, args);
  } catch (e) {
    return { code: null, out: (e as Error).message };
  }
  return new Promise((resolve) => {
    let out = "";
    child.stdin.end();
    child.stdout.on("data", (d: Buffer) => (out = (out + d.toString()).slice(-20_000)));
    child.stderr.on("data", (d: Buffer) => (out = (out + d.toString()).slice(-20_000)));
    const timer = setTimeout(() => stop(child), timeoutMs);
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, out: e.message });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out: clean(out) });
    });
  });
}

export function loginQr(text: string, directory: string) {
  const at = text.lastIndexOf(directory + "/");
  if (at < 0) return;
  const match = /^[^\r\n]*?\.png(?=\s|["']|$)/.exec(text.slice(at));
  if (!match) return;
  const parts = match[0].slice(directory.length + 1).split("/");
  if (parts.length > 8 || parts.some(part => !part || part === "." || part === "..")) return;
  let dirFd: number | undefined;
  let fd: number | undefined;
  try {
    const dirFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
    dirFd = openSync(directory, dirFlags);
    const name = parts.pop()!;
    for (const part of parts) {
      const next = openSync("/proc/self/fd/" + dirFd + "/" + part, dirFlags);
      closeSync(dirFd);
      dirFd = next;
    }
    fd = openSync("/proc/self/fd/" + dirFd + "/" + name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 1024 * 1024) return;
    const png = Buffer.alloc(file.size);
    if (readSync(fd, png) !== png.length) return;
    if (png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "data:image/png;base64," + png.toString("base64");
  } catch { /* The CLI has not finished writing the image. */ }
  finally {
    if (fd !== undefined) closeSync(fd);
    if (dirFd !== undefined) closeSync(dirFd);
  }
}
