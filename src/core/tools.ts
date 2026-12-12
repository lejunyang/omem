import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { commandExists } from "../kernel/agent/host/spawn.ts";

/**
 * External programs omem calls (uv for Docling and the judge's Python side,
 * llama-server for the judge, aad for desktop and browser control, ffmpeg and
 * ffprobe for compressing stored media). Use the one
 * on PATH when there is one; otherwise run osdk's managed copy through
 * `osdk exec`, so the user never has to put osdk shims on PATH or select a
 * version by hand.
 *
 * uv comes from conda-forge first: a standalone binary that needs no Python.
 * `pypi:uv` installs into a venv and so needs an osdk-managed Python, and on
 * some machines its venv points outside the install dir and osdk refuses it;
 * it stays as a fallback for an existing install.
 */
export const OSDK_TOOLS: Record<string, string[]> = {
  uv: ["conda:uv", "pypi:uv"],
  uvx: ["conda:uv", "pypi:uv"],
  "llama-server": ["conda:llama.cpp"],
  aad: ["github:lejunyang/ai-auto-desktop"],
  aactl: ["github:lejunyang/ai-auto-android"],
  ffmpeg: ["conda:ffmpeg"],
  ffprobe: ["conda:ffmpeg"],
};
/** The package a tool is installed from (the first candidate). */
export const installSpec = (name: string) => OSDK_TOOLS[name]?.[0];

/**
 * Tools that osdk installs as a plain directory of programs (a GitHub release archive): found by
 * looking in the install directory, not through `osdk exec`. Their bundled helpers must stay
 * alongside the executable (aad's platform helpers and aactl's ADB and APK).
 */
const DIR_TOOLS = new Set(["aad", "aactl"]);

/** `-o` options for `osdk install` of a tool on this machine. */
export function installOptions(name: string, platform: string = process.platform, arch: string = process.arch): string[] {
  // osdk cannot choose between the GNU and the musl Linux archives of one release; the static musl one runs on any distribution.
  if (name === "aad" && platform === "linux") return ["-o", `asset-template=aad-{version}-${arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-musl.tar.gz`];
  if (name === "aactl") {
    const asset = platform === "darwin" && arch === "arm64" ? "darwin_arm64.tar.gz"
      : arch === "x64" && platform === "darwin" ? "darwin_amd64.tar.gz"
      : arch === "x64" && platform === "linux" ? "linux_amd64.tar.gz"
      : arch === "x64" && platform === "win32" ? "windows_amd64.zip"
      : null;
    if (asset) return ["-o", `asset-template=aactl_{version}_${asset}`];
  }
  return [];
}

export const installUnavailable = (name: string) => name === "aactl" && !installOptions(name).length
  ? "ai-auto-android 没有为这台机器的系统和架构发布安装包" : null;

/**
 * `osdk use -g` for ffmpeg: it also selects the package, so the `ffmpeg` / `ffprobe` shims on PATH
 * work for the owner's shell too. Their PATH entry is checked by running it, as for directory tools:
 * an unselected install leaves a shim that only says "no backend provides".
 */
const USE_GLOBAL = new Set(["ffmpeg", "ffprobe"]);
/** The osdk arguments that install a tool. */
export function installArgs(name: string, version?: string | null): string[] {
  const spec = installSpec(name)!;
  return [...(USE_GLOBAL.has(name) ? ["use", "-g"] : ["install"]), version ? `${spec}@${version}` : spec, ...installOptions(name)];
}

/**
 * The newest release of a GitHub tool (`osdk list-remote`, oldest first). `osdk install` without a
 * version stops at whatever release is already there, so installing again would never update it.
 */
function latestRelease(spec: string): string | null {
  if (!spec.startsWith("github:")) return null;
  const r = spawnSync("osdk", ["list-remote", spec], { encoding: "utf8", windowsHide: true, timeout: 60_000, shell: process.platform === "win32" });
  if (r.status !== 0) return null;
  const versions = `${r.stdout ?? ""}`.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^v?\d+\.\d+\.\d+[\w.+-]*$/.test(l));
  const parts = (v: string) => v.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map(Number);
  versions.sort((a, b) => {
    const [x, y] = [parts(a), parts(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });
  return versions.at(-1)?.replace(/^v/, "") ?? null;
}
const versionArgs = (name: string) => name === "aactl" ? ["version", "--json"]
  : [name === "ffmpeg" || name === "ffprobe" ? "-version" : "--version"];

let override: ((name: string) => string[] | null) | null = null;
/** Tests: decide how a tool is invoked. */
export function setToolResolverForTests(fn: ((name: string) => string[] | null) | null) {
  override = fn;
}

/** A program named for one tool in the environment (`OMEM_TOOL_AAD=…/aad`), as when developing it. */
const pinned = (name: string) => process.env[`OMEM_TOOL_${name.toUpperCase().replace(/\W/g, "_")}`] || null;

/** argv prefix that runs `name`, or null when neither PATH nor osdk can provide it. */
export function toolCommand(name: string): string[] | null {
  if (override) return override(name);
  const own = pinned(name);
  if (own) return [own];
  if (DIR_TOOLS.has(name) || USE_GLOBAL.has(name) ? pathWorks(name) : commandExists(name)) {
    // A directory tool is spawned without a shell, which on Windows starts only an .exe: run the one
    // on PATH, or look in osdk's install directory when PATH has just a .cmd shim (osdk's own).
    if (!DIR_TOOLS.has(name) || process.platform !== "win32") return [name];
    const exe = exeOnPath(name);
    if (exe) return [exe];
  }
  if (!commandExists("osdk")) return null;
  if (DIR_TOOLS.has(name)) {
    const dir = osdkToolDir(name);
    return dir ? [join(dir, name + (process.platform === "win32" ? ".exe" : ""))] : null;
  }
  const spec = (OSDK_TOOLS[name] ?? []).find(osdkHas);
  return spec ? ["osdk", "exec", "--no-deps", "-t", spec, "--", name] : null;
}

/** osdk's shim: it picks the program from osdk's state under the caller's HOME, which a sandbox does not see. */
export function isOsdkShim(file: string) {
  try {
    return /^osdk-shim(\.exe)?$/i.test(basename(realpathSync(file)));
  } catch {
    return false;
  }
}

/**
 * The program file a sandbox runs for a directory tool (aad): what `toolCommand` names, past osdk's
 * shim, which inside a sandbox only says "no backend provides" (agents/command-executor.ts).
 */
export function toolFile(name: string): string | null {
  const cmd = toolCommand(name);
  if (!cmd || cmd.length !== 1) return null;
  if (isAbsolute(cmd[0])) return cmd[0];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    const file = join(dir, cmd[0]);
    try {
      accessSync(file, constants.X_OK);
    } catch {
      continue;
    }
    if (!isOsdkShim(file)) return file;
  }
  const dir = DIR_TOOLS.has(name) && commandExists("osdk") ? osdkToolDir(name) : null;
  return dir ? join(dir, name + (process.platform === "win32" ? ".exe" : "")) : null;
}

/** The full path of `name.exe` (or `.com`) on PATH, which a spawn without a shell can start; null on other systems or when PATH has only a script. */
export function exeOnPath(name: string, path = process.env.PATH ?? process.env.Path ?? "", platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  for (const dir of path.split(";").filter(Boolean)) {
    for (const ext of [".exe", ".com"]) {
      const file = join(dir.replace(/^"|"$/g, ""), name + ext);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

const works = new Map<string, { at: number; ok: boolean }>();
/**
 * A program on PATH that runs. osdk puts a shim for every tool it has ever installed on PATH, and
 * the shim exits with "no backend provides" while the tool is not the selected one, so presence is no proof.
 */
function pathWorks(name: string) {
  const hit = works.get(name);
  if (hit && Date.now() - hit.at < DIR_TTL_MS) return hit.ok;
  const ok = commandExists(name) && spawnSync(name, versionArgs(name), { windowsHide: true, timeout: 15_000, shell: process.platform === "win32", stdio: "ignore" }).status === 0;
  works.set(name, { at: Date.now(), ok });
  return ok;
}

const known = new Map<string, boolean>();
/** Installed and runnable: `osdk where` alone also answers for half-finished installs. */
function osdkHas(spec: string) {
  if (!known.has(spec)) {
    const opts = { encoding: "utf8" as const, windowsHide: true, shell: process.platform === "win32", timeout: 30_000 };
    const where = spawnSync("osdk", ["where", spec], opts);
    const bin = spec === "conda:llama.cpp" ? "llama-server" : spec.split(":")[1];
    known.set(spec, where.status === 0 && spawnSync("osdk", ["exec", "--no-deps", "-t", spec, "--", bin, ...versionArgs(bin)], opts).status === 0);
  }
  return known.get(spec)!;
}

const dirs = new Map<string, { at: number; dir: string | null }>();
const DIR_TTL_MS = 60_000;
const DIR_MISS_TTL_MS = 600_000;
/**
 * Where osdk keeps the programs of a directory tool: the newest complete install under osdk's install
 * directory. An install made with options (the Linux asset template) has a different key than the
 * package's default selection, so `osdk where` alone cannot be trusted to find it; it is the fallback
 * when the install directory cannot be read.
 */
function osdkToolDir(name: string): string | null {
  const hit = dirs.get(name);
  if (hit && Date.now() - hit.at < (hit.dir ? DIR_TTL_MS : DIR_MISS_TTL_MS)) return hit.dir;
  const exe = name + (process.platform === "win32" ? ".exe" : "");
  const run = (args: string[]) => spawnSync("osdk", args, { encoding: "utf8", windowsHide: true, shell: process.platform === "win32", timeout: 30_000 });
  const spec = installSpec(name)!;
  let dir: string | null = null;
  const root = /install_dir\s*:\s*(.+)/.exec(run(["doctor"]).stdout ?? "")?.[1]?.trim();
  const base = root && join(root, "github", ...spec.slice(spec.indexOf(":") + 1).split("/"));
  if (base && existsSync(base)) {
    const found: { dir: string; version: string }[] = [];
    for (const v of readdirSync(base)) for (const key of existsSync(join(base, v)) ? readdirSync(join(base, v)) : []) if (existsSync(join(base, v, key, exe))) found.push({ dir: join(base, v, key), version: v });
    found.sort((x, y) => x.version.localeCompare(y.version, undefined, { numeric: true }));
    dir = found.at(-1)?.dir ?? null;
  }
  if (!dir) {
    const where = run(["where", spec]);
    const first = where.status === 0 ? (where.stdout ?? "").trim().split("\n").pop()?.trim() : "";
    if (first && existsSync(join(first, exe))) dir = first;
  }
  dirs.set(name, { at: Date.now(), dir });
  return dir;
}

/** Install a tool through osdk (no-op when it is already there). Returns whether it is usable afterwards. */
export function installTool(name: string, opts: { inherit?: boolean } = {}) {
  if (installUnavailable(name)) return false;
  const spec = installSpec(name);
  if (!spec || !commandExists("osdk")) return !!toolCommand(name);
  const r = spawnSync("osdk", installArgs(name, latestRelease(spec)), { stdio: opts.inherit ? "inherit" : "pipe", windowsHide: true, shell: process.platform === "win32" });
  forgetTool(name);
  return r.status === 0 && !!toolCommand(name);
}

/** Drop what is cached about a tool (after installing it some other way). */
export function forgetTool(name: string) {
  for (const s of OSDK_TOOLS[name] ?? []) known.delete(s);
  dirs.delete(name);
  works.delete(name);
}

/** The reported version, or null when the command cannot return one. */
export function toolVersion(name: string): string | null {
  const cmd = toolCommand(name);
  if (!cmd) return null;
  const r = spawnSync(cmd[0], [...cmd.slice(1), ...versionArgs(name)], { encoding: "utf8", windowsHide: true, timeout: 15_000, shell: false });
  if (r.status !== 0) return null;
  if (name === "aactl") {
    try {
      const result = JSON.parse(r.stdout);
      return result?.ok === true && typeof result.data?.version === "string" ? result.data.version : null;
    } catch { return null; }
  }
  return /\d+\.\d+\.\d+[\w.+-]*/.exec(`${r.stdout ?? ""}`)?.[0] ?? null;
}

/** Whether a tool is usable and how it is reached: on PATH, or in osdk's install directory. */
export function toolStatus(name: string): { installed: boolean; version: string | null; via: "path" | "osdk" | null } {
  const cmd = toolCommand(name);
  if (!cmd) return { installed: false, version: null, via: null };
  return { installed: true, version: toolVersion(name), via: override ? "osdk" : cmd.length === 1 && cmd[0] === name ? "path" : "osdk" };
}

/** Desktop and browser control (ai-auto-desktop's `aad`): the one place the rest of omem asks about it. */
export const desktopControl = {
  spec: () => installSpec("aad")!,
  status: () => toolStatus("aad"),
};

export const deviceControl = {
  spec: () => installSpec("aactl")!,
  status: () => {
    const status = toolStatus("aactl");
    const reason = installUnavailable("aactl");
    return { ...status, installed: status.version !== null, installable: !reason, reason };
  },
};

/**
 * Directories put at the front of PATH for agent processes, so an installed tool that is not on the
 * owner's PATH (aad, found through osdk) still works by name from an agent's shell.
 */
export function agentPathDirs(): string[] {
  if (override) return [];
  const out: string[] = [];
  // aactl is for human remote sessions. Agents do not have a device operation contract yet.
  for (const name of ["aad"]) {
    const own = pinned(name);
    if (own) {
      out.push(dirname(own));
      continue;
    }
    if (pathWorks(name) || !commandExists("osdk")) continue;
    const dir = osdkToolDir(name);
    if (dir) out.push(dir);
  }
  return out;
}

/** `env` with the agent tool directories at the front of its PATH (whatever case the platform spells the key in). */
export function withAgentPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Runs answering someone who is not a user (guest) do not get desktop control (runner.ts prepareRun).
  if (env.OMEM_DESKTOP_TOOLS === "off") return env;
  const extra = agentPathDirs();
  if (!extra.length) return env;
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  // The command rules' wrappers (agents/command-gate.ts) stay in front of everything.
  const gate = env.OMEM_COMMAND_GATE;
  const rest = (env[key] ?? "").split(delimiter).filter((d) => d && d !== gate);
  return { ...env, [key]: [...(gate ? [gate] : []), ...extra, ...rest].join(delimiter) };
}
