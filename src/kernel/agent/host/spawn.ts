import { dbEvent } from "../../../core/db.ts";
import type { Writable } from "node:stream";
import { sandboxGitConfig } from "../sandbox/sandbox-gitconfig.ts";
import { sandboxNpmrc } from "../sandbox/sandbox-npmrc.ts";
import { openDataView } from "../sandbox/sandbox-view.ts";
import { openHomeLayer } from "../sandbox/sandbox-home.ts";
import { withPinnedBinds } from "../sandbox/bwrap-spawn.ts";
import { commandMounts, mountTargets } from "../commands/command-mounts.ts";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { withAgentPath } from "../../../core/tools.ts";
import { canonical, ownSandboxEnv, under, type OwnSandbox } from "../sandbox/own-sandbox.ts";
import { SandboxStartError, bwrapArgs, privateTmpAlias, sandboxSupport, sandboxCommand, type SandboxAccount, type WorkspaceMounts } from "../sandbox/sandbox.ts";
import { HostedChild, prepareHostedSandbox, startHosted, type HostLaunch } from "./hosted.ts";
import { commandPath, shownIn } from "../sandbox/mount-plan.ts";
import { MissingProgram } from "../commands/program-path.ts";

/**
 * Find an executable on PATH. On Windows npm installs `.cmd` shims, which
 * cannot be spawned without a shell; we run them through cmd.exe explicitly.
 */
export function resolveCommand(command: string, env: NodeJS.ProcessEnv = process.env): { file: string; prefix: string[] } | null {
  const isWin = process.platform === "win32";
  const exts = isWin ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").map((e) => e.toLowerCase()) : [""];
  const path = env.PATH ?? env.Path ?? (isWin ? Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] : undefined);
  const candidates = isAbsolute(command) || command.includes("/") || command.includes("\\") ? [command] : (path ?? "").split(delimiter).filter(Boolean).map((d) => join(d, command));
  for (const base of candidates) {
    for (const ext of extname(base) ? [""] : exts) {
      const file = base + ext;
      try {
        accessSync(file, isWin ? constants.F_OK : constants.X_OK);
        // A searchable directory is not an executable and must not hide a later PATH hit.
        if (!statSync(file).isFile()) continue;
        if (isWin && /\.(cmd|bat)$/i.test(file)) {
          // npm shims just run `node <script>`: call node directly so arguments
          // (JSON, quotes) are not re-parsed by cmd.exe.
          const target = npmShimTarget(file);
          if (target) return /\.exe$/i.test(target) ? { file: target, prefix: [] } : { file: process.execPath, prefix: [target] };
          return { file: env.ComSpec ?? "cmd.exe", prefix: ["/d", "/s", "/c", file] };
        }
        return { file, prefix: [] };
      } catch {}
    }
  }
  return null;
}

/**
 * The project may pin a much older Node. Resolve the backend in the service's search path and
 * use this service's interpreter for a Node entry point. The environment of the child (and thus
 * its project commands) stays unchanged. An explicit absolute interpreter is always respected.
 */
export function resolveBackendCommand(command: string, env: NodeJS.ProcessEnv, backendPath?: string) {
  if (backendPath === undefined) return resolveCommand(command, env);
  const resolved = resolveCommand(command, { ...env, PATH: backendPath });
  if (!resolved || resolved.prefix.length) return resolved;
  if (/^(?:node|nodejs)(?:\.exe)?$/i.test(command)) return { file: process.execPath, prefix: [] };
  if (process.platform === "win32") return resolved;
  try {
    const fd = openSync(resolved.file, "r");
    try {
      const bytes = Buffer.alloc(160);
      const line = bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0)).split("\n", 1)[0].trimEnd();
      if (/^#!\s*\/(?:usr\/)?bin\/env\s+(?:-S\s+)?node(?:js)?$/.test(line))
        return { file: process.execPath, prefix: [resolved.file] };
    } finally { closeSync(fd); }
  } catch { /* A native command can be executable but not readable. */ }
  return resolved;
}

/** Extract what an npm-generated .cmd shim runs: a JavaScript entry, or a native .exe (newer packages ship one). */
export function npmShimTarget(cmdFile: string): string | null {
  try {
    const text = readFileSync(cmdFile, "utf8");
    // A script wins over an .exe: pnpm shims name node.exe before the script they run.
    const m = /"%(?:~)?dp0%?\\([^"]+?\.(?:c|m)?js)"/i.exec(text) ?? /"%(?:~)?dp0%?\\(node_modules\\[^"]+?\.exe)"/i.exec(text);
    if (!m) return null;
    const script = join(dirname(cmdFile), m[1].replace(/\\/g, "/"));
    return existsSync(script) ? script : null;
  } catch {
    return null;
  }
}

export function commandExists(command: string) {
  return resolveCommand(command) !== null;
}

/** `sandbox`: run for one user's own account, inside bubblewrap (agents/sandbox.ts); the profile carries it (`accountOf`). */
/** `host`: start it under an agent host that keeps it running through a restart of omem (agents/hosted.ts). */
type LaunchOptions = { backendPath?: string; commandLogin?: Record<string, string>; scriptInputs?: NodeJS.ProcessEnv; cwd: string; baseEnv?: NodeJS.ProcessEnv; directOnly?: boolean; env?: NodeJS.ProcessEnv; ownSandbox?: OwnSandbox; sandbox?: SandboxAccount; workspace?: WorkspaceMounts; host?: HostLaunch; sandboxProbe?: boolean };
export function launch(command: string, args: string[], opts: LaunchOptions & { stdin: "ignore" | number }): Omit<ChildProcessWithoutNullStreams, "stdin"> & { stdin: null };
export function launch(command: string, args: string[], opts: LaunchOptions & { stdin?: "pipe" }): ChildProcessWithoutNullStreams;
export function launch(command: string, args: string[], opts: LaunchOptions & { stdin?: "pipe" | "ignore" | number }) {
  // Agents get tools osdk installed (desktop control) on PATH without the owner putting osdk shims there.
  const base = opts.baseEnv ?? process.env;
  const guarded = opts.ownSandbox?.guarded ?? opts.sandbox?.guarded;
  const runEnv = guarded ? { ...opts.env, OMEM_COMMAND_GATE: guarded } : opts.env;
  const env = withAgentPath({ ...base, ...runEnv });
  if (guarded) env.PATH = commandPath(env.PATH, { gate: guarded });
  const resolved = resolveBackendCommand(command, env, opts.backendPath);
  if (!resolved) throw new MissingProgram(`找不到命令 ${command}。请安装对应 Agent CLI 或在设置中修改命令。`);
  if (opts.directOnly && resolved.prefix.includes("/c")) throw new Error("命令需要经过 shell 才能启动");
  const account = opts.ownSandbox ?? opts.sandbox;
  const configFiles = account && !opts.sandbox?.borrowed
    ? [".npmrc", ".gitconfig", ".config/git/config"].map(rel => join(canonical(account.home), rel))
      .filter(path => !opts.ownSandbox?.hidden.some(hidden => under(path, hidden)))
    : [];
  const runtime = base.XDG_RUNTIME_DIR;
  const desktopPrivate = account && guarded ? [
    ...[".ai-auto-desktop", ".aad-request-gates", ".Xauthority", ".omem/remote/profiles"].map(name => join(canonical(account.home), name)),
    ...(base.XAUTHORITY && isAbsolute(base.XAUTHORITY) ? [base.XAUTHORITY] : []),
    ...(runtime && isAbsolute(runtime) ? [join(runtime, "at-spi"), join(runtime, "bus"),
      ...(base.WAYLAND_DISPLAY ? [isAbsolute(base.WAYLAND_DISPLAY) ? base.WAYLAND_DISPLAY : join(runtime, base.WAYLAND_DISPLAY)] : [])] : []),
  ] : [];
  let homeView: ReturnType<typeof openDataView> | undefined;
  let view: ReturnType<typeof openDataView> | undefined;
  let layer: ReturnType<typeof openHomeLayer> | undefined;
  const host = opts.host;
  const resources = host && (opts.ownSandbox?.homeStore || opts.ownSandbox?.dataView) ? prepareHostedSandbox(host) : undefined;
  try {
    let boxed;
    if (opts.ownSandbox) {
      const box = opts.ownSandbox;
      if (box.dataView && "load" in box.dataView) throw new SandboxStartError("沙箱的只读视图还没有准备好");
      const cwd = canonical(opts.cwd);
      const plan = box.plan;
      for (const dir of [box.runDir, ...box.state]) {
        if (!dir || !plan.rw.includes(dir)) continue;
        if (canonical(dir) !== dir) throw new Error("沙箱状态目录在启动前改变：" + dir);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      if (box.homeStore && !plan.ro.includes(box.home)) {
        try {
          if (box.isolatedNetwork) homeView = openDataView({ data: box.home, socketsHidden: true }, [], undefined, resources && join(resources.dir, "home-view"));
          // The desktop's private files too: a split layer copies HOME's small files, never these.
          layer = openHomeLayer(box.homeStore, [...plan.hide, ...(box.masked ?? []), ...desktopPrivate.filter(existsSync)], [...plan.ro, ...plan.rw], resources?.dir, homeView?.dir);
        } catch (error) { box.onSandboxStatus?.("本轮 HOME 回退到只读挂载：" + (error as Error).message); }
      }
      const commands = commandMounts(runEnv?.OMEM_COMMAND_GATE, env.PATH, shownIn(plan));
      if (box.dataView) {
        // A guarded command installed under the data directory is covered by its wrapper: the view needs a mount point there.
        try { view = openDataView(box.dataView, [...plan.ro, ...plan.rw, ...plan.hide, ...[...(box.masked ?? []), ...desktopPrivate].filter(existsSync), ...(plan.pointers ?? []).map(p => p.path), ...mountTargets(commands), ...[privateTmpAlias(plan.privateTmp)].filter(p => p !== undefined)], plan.links, resources && join(resources.dir, "data-view")); }
        catch (error) { box.onSandboxStatus?.("数据只读视图不可用，保留私有数据遮罩：" + (error as Error).message); }
      }
      boxed = { file: sandboxSupport().bwrap!, env: ownSandboxEnv(base, { ...runEnv, PATH: env.PATH, OMEM_RUN_DIR: box.runDir }, box.secretEnv, opts.scriptInputs),
        ...bwrapArgs({ ...plan, masked: [...(plan.masked ?? []), ...desktopPrivate], dataView: view && { source: view.dir, path: box.data }, overlay: layer?.overlay, workLayer: box.workLayer, commandMounts: commands, network: box.network, cwd, command: box.network ? canonical(resolved.file) : resolved.file, args: [...resolved.prefix, ...args] }, ...configFiles) };
    } else boxed = opts.sandbox ? sandboxCommand(resolved, args, { ...runEnv, PATH: env.PATH }, opts.cwd, { ...opts.sandbox, masked: [...(opts.sandbox.masked ?? []), ...desktopPrivate] }, opts.workspace, base, ...configFiles) : null;
    // Restore only the selected command's declared values after the sandbox has stripped ambient credentials.
    if (opts.commandLogin) {
      if (!opts.directOnly || host || opts.sandbox || opts.sandboxProbe || guarded) throw new Error("命令凭据只能用于直接执行的独立命令");
      Object.assign(boxed?.env ?? env, opts.commandLogin);
    }
    // Read-only config pipes start at fd 3. Pinned mount descriptors follow them.
    if (opts.sandboxProbe) {
      if (!boxed || host || args.length) throw new Error("预检只能在本机沙箱内运行");
      // Keep the exact bind, mask and chdir operations. Never run the backend or
      // egress relay, pass a token, or commit the probe's mount points to HOME.
      const end = boxed.args.lastIndexOf("--");
      if (end < 0) throw new Error("预检缺少沙箱命令边界");
      // Check the selected binaries through the actual mounts. Do not execute any of the tools or shell code.
      const required = opts.workspace?.requiredTools ?? [];
      if (required.some(path => !isAbsolute(path))) throw new Error("沙箱预检只能核对宿主指定的工具路径");
      const test = required.flatMap((path, i) => [...(i ? ["-a"] : []), "-x", path]);
      boxed.args.splice(end + 1, Infinity, ...(test.length ? ["/usr/bin/test", ...test] : ["/bin/true"]));
      boxed.env = { PATH: "/usr/bin:/bin" };
    }
    for (const grant of opts.ownSandbox?.grants ?? opts.workspace?.grants ?? []) boxed?.pinned.add(grant.path);
    // A member's read-only review may have narrowed a grant to writable build directories.
    if (opts.sandbox && opts.workspace?.grants?.length)
      for (const path of opts.workspace.ignored ?? []) if (opts.workspace.rw.includes(path)) boxed?.pinned.add(path);
    // A folder a sandboxed delegation made in its worktree must still be one: a link put in its place would be followed out of it.
    for (const path of opts.ownSandbox?.plan.ignored ?? []) boxed?.pinned.add(path);
    // Recheck a credential file on the descriptor actually mounted: even if replaced between
    // planning and launch, a file grant must never open a directory.
    const credentialFiles = opts.ownSandbox?.credentialFiles && new Set(opts.ownSandbox.credentialFiles);
    for (const file of credentialFiles ?? []) boxed?.pinned.add(file);
    const configs = (boxed?.configs ?? []).map(path => opts.sandboxProbe ? "" : path.endsWith("/.npmrc") ? sandboxNpmrc(path) : sandboxGitConfig(path));
    const start = (argv: string[], fds: number[]) => {
      const feed = (child: { stdio: unknown[] }) => configs.forEach((config, i) => {
        const input = child.stdio[3 + i] as Writable;
        input.on("error", () => {});
        input.end(config);
      });
      if (host) {
        if (opts.stdin !== undefined && opts.stdin !== "pipe") throw new Error("Agent 宿主只接管 stdin 是管道的进程");
        const child = startHosted(boxed?.file ?? resolved.file, argv, { cwd: opts.cwd, env: boxed?.env ?? env, lifecycle: resources?.lifecycle, extra: [...configs.map(() => "pipe" as const), ...fds] }, host);
        if (resources) void child.ready.catch(resources.cancel);
        feed(child);
        return child as unknown as ChildProcess;
      }
      const child = spawn(boxed?.file ?? resolved.file, argv, {
        cwd: opts.cwd, env: boxed?.env ?? env,
        stdio: [opts.stdin ?? "pipe", "pipe", "pipe", ...configs.map(() => "pipe" as const), ...fds],
        shell: false, windowsHide: true, detached: process.platform !== "win32",
      });
      if (homeView) child.once("close", homeView.close);
      if (view) child.once("close", view.close);
      const saveHome = layer?.close;
      if (saveHome) child.once("close", () => {
        try {
          if (saveHome(opts.sandboxProbe)) opts.ownSandbox?.onSandboxStatus?.("同一身份有并发 HOME 修改，重叠路径采用后结束运行的改动。");
        } catch (error) { opts.ownSandbox?.onSandboxStatus?.("保存 HOME 层失败：" + (error as Error).message); }
      });
      feed(child);
      return child;
    };
    const child = boxed?.pinned.size ? withPinnedBinds(boxed.args, boxed.pinned, start, 3 + configs.length, credentialFiles) : start(boxed?.args ?? [...resolved.prefix, ...args], []);
    child.stdin?.on("error", () => {});
    return child;
  } catch (error) {
    if (resources) resources.cancel();
    else {
      homeView?.close();
      view?.close();
      layer?.close(opts.sandboxProbe);
    }
    throw error;
  }
}

export { SandboxStartError };

/** bubblewrap reports mount/namespace setup errors on stderr before starting the backend. */
export function sandboxStartError(account: SandboxAccount | undefined, stderr: string): Error | undefined {
  const reason = account && stderr.match(/^bwrap: (.+)$/m)?.[1];
  if (reason) return new SandboxStartError(`这台机器不能隔离成员的运行：${reason}`);
}

export function stop(child: ChildProcess, mode?: "immediate") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child instanceof HostedChild) return child.hostedStop();
  const kill = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
      else if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
      else child.kill(signal);
    } catch {}
  };
  // A detached command executor whose permission has expired gets no extra time
  // to run, even when the program ignores SIGTERM. Agent shutdown keeps its grace.
  if (mode === "immediate") return kill("SIGKILL");
  kill("SIGTERM");
  setTimeout(() => kill("SIGKILL"), 2000).unref();
}

/**
 * CPU time (clock ticks) used so far by `pid` and everything under it, reaped children included; Linux only,
 * undefined elsewhere or when the process is gone.
 */
export function treeCpuTicks(pid: number | undefined): number | undefined {
  if (!pid || process.platform !== "linux") return undefined;
  const kids = new Map<number, number[]>(), ticks = new Map<number, number>();
  let dirs: string[];
  try { dirs = readdirSync("/proc"); } catch { return undefined; }
  for (const d of dirs) {
    if (!/^\d+$/.test(d)) continue;
    try {
      // The name in parentheses can hold spaces: after the last ")" come "state ppid … utime stime cutime cstime".
      const stat = readFileSync(`/proc/${d}/stat`, "utf8"), f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const n = Number(d), ppid = Number(f[1]);
      ticks.set(n, Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]));
      kids.set(ppid, [...(kids.get(ppid) ?? []), n]);
    } catch { /* gone meanwhile */ }
  }
  if (!ticks.has(pid)) return undefined;
  let sum = 0;
  const todo = [pid], seen = new Set<number>();
  while (todo.length) { const p = todo.pop()!; if (seen.has(p)) continue; seen.add(p); sum += ticks.get(p) ?? 0; todo.push(...(kids.get(p) ?? [])); }
  return sum;
}

/**
 * Keep `watchdog` alive while the process tree under `pid` keeps using CPU: a print-mode agent that only writes
 * its answer at the end may be building or testing for longer than the idle limit. Returns a stop function.
 */
export function touchWhileBusy(pid: number | undefined, watchdog: { touch(): void }, everyMs = 60_000) {
  let last = treeCpuTicks(pid);
  if (last === undefined) return () => {};
  const timer = setInterval(() => {
    const now = treeCpuTicks(pid);
    if (now !== undefined && now > last!) watchdog.touch();
    if (now !== undefined) last = now;
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * How long a backend may stay silent at its effort. At the highest efforts a model can think for over ten
 * minutes without sending anything (Codex at xhigh / max, 2026-11-26..28: six runs stopped by the default
 * limit after a tool result, one just as it answered), so those get a multiple of the profile's idle limit.
 */
export const EFFORT_IDLE_FACTOR: Readonly<Record<string, number>> = { xhigh: 2, max: 3 };
export function idleTimeoutFor(profile: { idleTimeoutMs: number; effort?: string | null }) {
  return Math.round(profile.idleTimeoutMs * (EFFORT_IDLE_FACTOR[String(profile.effort ?? "").toLowerCase()] ?? 1));
}

/**
 * Abort if the agent stays silent for too long; any activity resets the timer. Closed is for good: activity
 * after that (an update that arrives between the end of a session's setup and its first prompt) must not
 * start it again, or it would stop a busy turn a whole timeout later.
 */
export function idleWatchdog(ms: number, onIdle: () => void) {
  let timer = setTimeout(() => dbEvent(() => onIdle()), ms);
  let closed = false;
  return {
    touch() {
      if (closed) return;
      clearTimeout(timer);
      timer = setTimeout(() => dbEvent(() => onIdle()), ms);
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
