// Where a command really lives, and which install directories it needs beside its own file.
// Nothing here knows a tool manager's directory layout. A manager that puts forwarding programs on PATH is
// asked (`<manager> which <name>`, the subcommand they share); every other install already has the program
// itself, or a link to it, on PATH.
import { execFile, execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { canonical, under } from "../sandbox/mount-plan.ts";

/** A lookup failure, distinct from a rejected call or a child that happens to exit 126/127. */
export class MissingProgram extends Error {}

export type HostProgram = {
  /** The path it is run by: its own name, in a directory without links. */
  path: string;
  /** The file behind it. */
  real: string;
  /** Install directories that hold its interpreter and libraries (an npm prefix with its Node, a virtual environment). */
  roots: string[];
};

const stem = (file: string) => basename(file).replace(/\.(exe|cmd|bat|ps1)$/i, "");

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function header(file: string) {
  try {
    const fd = openSync(file, "r");
    try {
      const bytes = Buffer.alloc(2048);
      return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString();
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function onPath(name: string, path = process.env.PATH ?? "") {
  return path.split(delimiter).filter(isAbsolute).map(dir => join(dir, name)).find(executable) ?? null;
}

/**
 * A forwarding program (a shim) picks the real one from its manager's state under HOME, which a sandbox does
 * not show. Undefined when `file` is the program itself, otherwise the manager to ask (null: not found).
 * Three shapes: a link to `<manager>-shim` or `<manager>-proxy`; a link in a `shims` directory to the manager's
 * own binary; a script in a `shims` directory that runs `<manager> exec …`.
 */
export function shimManager(file: string): string | null | undefined {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return undefined;
  }
  if (stem(real) !== stem(file)) {
    const forwarder = /^(.+)-(?:shim|proxy)$/i.exec(stem(real));
    if (forwarder) {
      const beside = join(dirname(real), forwarder[1] + (/\.exe$/i.test(real) ? ".exe" : ""));
      return executable(beside) ? beside : onPath(forwarder[1]);
    }
  }
  if (basename(dirname(file)) !== "shims") return undefined;
  if (stem(real) !== stem(file)) return real;
  const manager = /^\s*exec\s+["']?([^\s"']+)["']?\s+exec\b/m.exec(header(real))?.[1];
  if (!manager) return undefined;
  return isAbsolute(manager) ? (executable(manager) ? manager : null) : onPath(manager);
}

const answered = new Map<string, { at: number; file: string | null }>();
const ASK = { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true } as const;
const answerOf = (out: string) => out.split(/\r?\n/).map(line => line.trim()).find(isAbsolute) ?? null;

/**
 * What the manager says, asked from HOME (its global selection, not some project's). The first question waits
 * for the answer; a later one gets the last answer while its file is there, and asks again in the background.
 */
function locate(manager: string, name: string): string | null {
  const key = manager + "\0" + name;
  const prior = answered.get(key), age = prior ? Date.now() - prior.at : Infinity;
  if (prior?.file && existsSync(prior.file)) {
    if (age > 60_000) {
      prior.at = Date.now();
      execFile(manager, ["which", name], { ...ASK, cwd: homedir() }, (error, out) => {
        if (!error) answered.set(key, { at: Date.now(), file: answerOf(out) });
      });
    }
    return prior.file;
  }
  if (prior && !prior.file && age < 10_000) return null;
  let file: string | null = null;
  try {
    file = answerOf(execFileSync(manager, ["which", name], { ...ASK, cwd: homedir(), stdio: ["ignore", "pipe", "ignore"] }));
  } catch { /* not installed there, or a manager without `which` */ }
  answered.set(key, { at: Date.now(), file });
  return file;
}

/** `<root>/bin/x`, `<root>/lib/node_modules/…` and `<root>/lib/python3.x/…` all belong to `<root>`. */
function prefixOf(file: string) {
  const lib = /^(.+?)\/lib\/(?:node_modules|python3[\d.]*)\//.exec(file);
  return lib ? lib[1] : basename(dirname(file)) === "bin" ? dirname(dirname(file)) : null;
}

const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64"];

/**
 * The self-contained installs a program runs from: a prefix that brings its own Node or Python (nvm, a tool
 * manager's versioned install, Conda, a virtual environment) and, for a virtual environment, the Python it was
 * made from. A directory that is not one install (HOME, ~/.local, anything above the data directory) never counts.
 */
function installRoots(file: string, writable: string[], keepOut: string[]) {
  const home = canonical(homedir());
  const shared = [home, join(home, ".local"), ...keepOut.map(canonical)];
  const roots: string[] = [];
  const interpreter = /^#!\s*(\/\S+)/.exec(header(file))?.[1];
  const next = [file, ...(interpreter && basename(interpreter) !== "env" && existsSync(interpreter) ? [interpreter] : [])];
  for (let at = next.shift(), hop = 0; at && hop < 6; at = next.shift(), hop++) {
    const root = prefixOf(at);
    if (!root || roots.includes(root) || SYSTEM.some(dir => under(root, dir))) continue;
    if (shared.some(dir => under(dir, root)) || writable.some(dir => under(root, dir) || under(dir, root))) continue;
    const runtime = ["node", "python3", "python"].map(name => join(root, "bin", name)).find(executable);
    if (!runtime) continue;
    roots.push(root);
    next.push(realpathSync(runtime));
  }
  return roots;
}

/** Discovery follows the executor's PATH and trust checks, but never runs a version manager. */
function selectProgram(name: string, path: string, writable: string[], inspect: boolean) {
  if (basename(name) !== name || !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/.test(name)) throw new Error("需要命令名");
  const entry = (file: string) => {
    if (!executable(file)) return null;
    const dir = canonical(dirname(file));
    if (writable.some(root => under(dir, root))) return null;
    return { path: join(dir, basename(file)), real: realpathSync(file) };
  };
  let forwarder: string | undefined;
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    if (basename(dir) === "guarded") continue;
    let found = entry(join(dir, name));
    if (!found) continue;
    const manager = shimManager(join(dir, name));
    if (manager !== undefined) {
      if (inspect) return;
      forwarder ??= manager ? stem(manager) : "";
      const named = manager && !writable.some(root => under(canonical(manager), root)) ? locate(manager, name) : null;
      found = named ? entry(named) : null;
      if (!found || shimManager(found.path) !== undefined || writable.some(root => under(found!.real, root))) continue;
    }
    return found;
  }
  if (inspect) return null;
  throw new MissingProgram("宿主没有安装命令 " + name + (forwarder === undefined ? "" : `：PATH 上只有版本管理器的转发程序，${forwarder ? `${forwarder} which ${name} 没有给出程序位置` : "找不到它的管理器"}`
    + "。升级版本管理器，或把程序本身链接到服务 PATH 里的目录"));
}

/** null = absent, undefined = inconclusive. In particular, neither suggest nor reject a shim. */
export function inspectHostProgram(name: string, writable: string[]) {
  try {
    const found = selectProgram(name, process.env.PATH ?? "", writable, true);
    if (!found) return found;
    return writable.some(root => under(found.real, root)) ? undefined : found.path;
  } catch { return; }
}

/**
 * The program the administrator's PATH selects. PATH order decides; a forwarding program is replaced by what
 * its manager names, and when that gives nothing the rest of PATH is still tried, so linking the real program
 * into any PATH directory always works. `writable` (what the agent can write) never supplies a program.
 */
export function hostProgram(name: string, options: { path?: string; writable?: string[]; keepOut?: string[] } = {}): HostProgram {
  const writable = options.writable ?? [];
  const found = selectProgram(name, options.path ?? process.env.PATH ?? "", writable, false)!;
  return { ...found, roots: installRoots(found.real, writable, options.keepOut ?? []) };
}
