// Shared mount planning. Identity-specific permissions stay in the callers; this module composes
// host-selected paths and serializes them with credential masks after all ordinary binds.
import { existsSync, realpathSync, mkdirSync, lstatSync, opendirSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../../../core/config.ts";
import type { OwnMountConfig } from "./own-sandbox.ts";
import type { MountStep, SandboxPlan, SandboxAccount, WorkspaceMounts } from "./sandbox.ts";
import type { AppliedGrants } from "./sandbox-grants.ts";
import type { HomeOverlay } from "./sandbox-home.ts";
import { commandMounts } from "../commands/command-mounts.ts";

export const egressRelayPath = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../egress/egress-relay.ts" : "../egress/egress-relay.js", import.meta.url));
type Program = { file: string; prefix: string[] };

/** Merge only already re-validated grants. Their scope/approval belongs to sandbox-grants.ts. */
export function workspaceMountPlan(workspace?: Pick<WorkspaceMounts, "ro" | "rw">, grants?: { ro?: string[]; rw?: string[] }) {
  return { ro: [...(workspace?.ro ?? []), ...(grants?.ro ?? [])], rw: [...(workspace?.rw ?? []), ...(grants?.rw ?? [])] };
}

/** An ignored link's target can be a build cache, never a read-only tree itself or its parent. */
function ignoredBuildDirs(work?: WorkspaceMounts) {
  return work?.ignored?.filter(dir => !work.ro.some(root => under(root, dir))) ?? [];
}

/** The member's Agent and its executor can have different read-only roots. Apply grants
 * to each workspace separately, keeping their records for revalidation before launch. */
export function memberWorkspaceWithGrants(work: WorkspaceMounts, granted?: Pick<AppliedGrants, "ro" | "rw" | "grants">): WorkspaceMounts {
  if (!granted?.grants.length) return work;
  const ro = [...work.ro, ...granted.ro];
  const ignored = ignoredBuildDirs(work);
  const rw = new Set(work.rw);
  for (const path of granted.rw) {
    if (!work.ro.some(root => under(path, root)) || ignored.some(dir => under(path, dir))) {
      rw.add(path);
      continue;
    }
    // Keep only Git-ignored directories this grant already let the review write.
    // A deeper read-only mount still wins over the original grant.
    for (const dir of ignored)
      if (under(dir, path) && !ro.some(root => root !== path && under(root, path) && under(dir, root))) rw.add(dir);
  }
  return { ...work, ro, rw: [...rw], grants: granted.grants };
}

export type RunDirectories = { runDir?: string; artifactDir?: string };

/** Caller selects the directories; an executor never derives them from the command's environment/cwd. */
export function runDirectoryMountPlan(dirs: RunDirectories, options: { artifactsFirst?: boolean; real?: (path: string) => string; createRun?: boolean } = {}) {
  const rw: string[] = [], env: NodeJS.ProcessEnv = {};
  const entries = options.artifactsFirst ? ["artifactDir", "runDir"] as const : ["runDir", "artifactDir"] as const;
  for (const key of entries) {
    const path = dirs[key];
    if (!path) continue;
    if (key === "runDir" && options.createRun) mkdirSync(path, { recursive: true, mode: 0o700 });
    rw.push(options.real ? options.real(path) : path);
    env[key === "runDir" ? "OMEM_RUN_DIR" : "OMEM_ARTIFACTS"] = path;
  }
  return { rw, env };
}

/** The executor keeps its own scratch inside the shared /tmp, so its temporary files stay private. */
export const EXECUTOR_SCRATCH = "/tmp/.omem-executor-tmp";
export const privateTmpEnv = (executor = false) => ({ TMPDIR: executor ? EXECUTOR_SCRATCH : "/tmp" });

/** Gate first for owner launches. Member launches retain Node first and use wrapper bind mounts too. */
export function commandPath(path: string | undefined, options: { gate?: string | null; nodeBin?: string }) {
  if (options.nodeBin) return [options.nodeBin, ...(path ?? "").split(":").filter(p => p && p !== options.nodeBin)].join(":");
  return options.gate ? options.gate + delimiter + (path ?? "") : path;
}

/** Combine login sources; executor masks only paths exposed by its explicit mounts, except hidden. */
export function credentialMaskPlan(input: { login?: string[]; declared?: string[]; state?: string[]; hidden?: string[];
  granted?: readonly string[]; roots?: string[]; unique?: boolean }) {
  const paths = [...(input.login ?? []), ...(input.declared ?? []), ...(input.state ?? [])];
  const candidates = input.unique ? [...new Set(paths)] : paths;
  return [...(input.hidden ?? []), ...candidates.filter(path => !input.granted?.includes(path)
    && (!input.roots || input.roots.some(root => under(path, root))))];
}

/** Owner login paths can be redirected by these existing variables; do not expand the env policy here. */
export function environmentLoginPaths(env: NodeJS.ProcessEnv) {
  const files = ["SSH_AUTH_SOCK", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "GOOGLE_APPLICATION_CREDENTIALS",
    "CLOUDSDK_CONFIG", "AZURE_CONFIG_DIR", "DOCKER_CONFIG", "GH_CONFIG_DIR", "GIT_CONFIG_GLOBAL", "GNUPGHOME"]
    .flatMap(key => env[key] || []);
  if (env.KUBECONFIG) files.push(...env.KUBECONFIG.split(":").filter(Boolean));
  return files.filter(p => p.startsWith("/") && !p.startsWith("/dev/"));
}

type Settings = Config["agents"]["ownSandbox"];
export const under = (path: string, root: string) => path === root || path.startsWith(root.endsWith("/") ? root : root + "/");

// homeStore() keeps all identities here when the data directory itself is in HOME.
const externalStore = process.platform === "linux" ? "/var/tmp/omem-home-" + process.getuid!() : undefined;
export const inExternalHomeStore = (path: string) => !!externalStore && under(path, externalStore);

// Resolve existing parents too: a directory added later must not turn an alias into a broad grant.
export function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  // A Windows drive path (a member's account folder on a Windows host) splits by its own rules; the sandbox's POSIX paths keep posix's.
  const p = process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(path) ? win32 : posix;
  const parent = p.dirname(path);
  return parent === path ? path : p.join(canonical(parent), p.basename(path));
}

export function normalizeSandbox(settings: Settings, home: string, data: string, real = canonical): Settings {
  function paths(values: string[], writable: boolean) {
    return [...new Set(values.map(value => {
      const raw = value === "~" || value.startsWith("~/") ? posix.join(home, value.slice(1)) : value;
      if (!posix.isAbsolute(raw) || /[\x00-\x1f]/.test(raw)) throw new Error("目录需要绝对路径或 ~/ 开头的路径");
      const path = real(posix.resolve(raw));
      if (path.length > 1024) throw new Error("规范化后的目录过长");
      if ([real(home), real(data), "/tmp"].some(dir => under(dir, path)) ||
          ["/proc", "/sys", "/dev"].some(dir => under(path, dir)) ||
          (writable && (inExternalHomeStore(path) || under(path, real(data)) || ["/usr", "/etc", "/var", "/run", "/opt", "/bin", "/lib", "/sbin", "/boot"].includes(path))))
        throw new Error("不能配置这个沙箱目录：" + path);
      return path;
    }))];
  }
  return { ...settings, writable: paths(settings.writable, true), hidden: paths(settings.hidden, false),
    ...(settings.loginPaths && { loginPaths: paths(settings.loginPaths, false) }) };
}

// Standard logins with an unambiguous CLI owner. Other commands can declare their state through a plugin.
const sshLogin = [".ssh"];
export const standardCommandLogins: ReadonlyMap<string, readonly string[]> = new Map([
  ["ssh", sshLogin], ["scp", sshLogin], ["sftp", sshLogin],
  ["gh", [".config/gh"]], ["glab", [".config/glab-cli"]],
  ["aws", [".aws"]], ["az", [".azure"]], ["gcloud", [".config/gcloud"]], ["kubectl", [".kube"]],
  ["docker", [".docker/config.json"]],
  ["lark-cli", [".lark-cli", ".local/share/lark-cli"]],
]);
export const gitLoginPaths = [".ssh", ".gitconfig", ".config/git/config", ".git-credentials", ".config/git/credentials", ".netrc", ".config/gh"];
export const defaultLoginPaths = [...new Set([
  ...gitLoginPaths, ...[...standardCommandLogins.values()].flat(), ".gnupg", ".authinfo",
  ".config/google-chrome", ".config/chromium", ".config/microsoft-edge", ".mozilla/firefox", ".config/mozilla/firefox",
  ".terraform.d/credentials.tfrc.json", ".npmrc", ".pypirc",
])].map(path => "~/" + path).concat(["/run/docker.sock", "/run/podman/podman.sock", "/run/systemd/private", "/run/dbus/system_bus_socket"]);

/** The folder a program is installed in: the prefix holding its node_modules (or a pnpm store), else its own folder. */
export function installRoot(file: string): string {
  const parts = file.split("/");
  const i = parts.findIndex((p) => p === "node_modules" || p === ".pnpm");
  return i > 1 ? parts.slice(0, i).join("/") : dirname(file);
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The real path, also for a path that does not exist yet (its nearest existing parent is resolved). */
function canonicalPath(p: string): string {
  if (process.platform === "win32") return posix.normalize(p);
  if (existsSync(p)) return realpathSync(p);
  const parent = posix.dirname(p);
  return parent === p ? p : posix.join(canonicalPath(parent), posix.basename(p));
}

/** omem's own install (the folder with its package.json), for the stdio MCP bridge and the `omem` shim. */
export function omemInstallDir() {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    dir = dirname(dir);
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
}

/** Inputs are host-selected canonical paths. Extra hidden directories take precedence over every grant. */
export function ownerMountPlan(box: OwnMountConfig, cwd: string, workspace?: WorkspaceMounts, artifacts?: string, program?: Program | null): WorkspaceMounts & { hide: string[]; masked?: string[]; work: WorkspaceMounts } {
  const linked = box.linkedFolders ?? [];
  const hide = [box.data, ...linked, ...box.hidden, "/tmp"];
  // Owner-approved grants (sandbox-grants.ts) ride alongside the settings' writable list; the bindable
  // filters below drop anything hidden, and credential masks still land last in bwrapArgs.
  const { ro, rw: workRw } = workspaceMountPlan({ ro: workspace?.ro ?? [], rw: box.writable }, { ro: box.grantRo, rw: box.grantRw });
  // An arbitrary artifact path supplied to a launch is not a new write grant.
  const dirs = { runDir: box.runDir, artifactDir: artifacts && canonical(artifacts) === box.artifactDir ? box.artifactDir : undefined };
  workRw.push(...runDirectoryMountPlan(dirs).rw);
  if (workspace) workRw.push(...workspace.rw);
  if (!workspace || box.snapshot && under(cwd, box.snapshot)) {
    const dest = box.readOnly && !(box.snapshot && under(cwd, box.snapshot)) ? ro : workRw;
    if (cwd !== box.data) dest.push(cwd);
  }
  const state = [...box.state, ...(box.stateFiles ?? [])];
  const rw = [...state, ...workRw];
  const roots = [...ro, ...workRw].filter(path => ![box.data, box.home, "/tmp"].some(dir => under(dir, path)));
  const protectedPaths = [...box.hidden, ...(box.masked ?? [])];
  const visible = (path: string) => !protectedPaths.some(h => under(path, h));
  const executable = program && canonical(program.file);
  const runtime = [...box.runtime, ...(program && executable ? [program.file, executable, installRoot(executable), ...program.prefix.filter(isAbsolute)] : [])];
  if (box.isolatedNetwork && runtime.some(path => [box.home, box.data, "/tmp"].some(dir => under(dir, path))))
    throw new Error("后端运行目录过宽，不能挂入出网隔离沙箱");
  ro.push(...(box.isolatedNetwork ? runtime.map(canonical) : runtime.filter(path => [box.data, "/tmp"].some(root => path !== root && under(path, root)) || [...linked, ...rw].some(dir => under(path, dir)))));
  // /tmp itself is private tmpfs, including when it is the working directory.
  const bindable = (path: string) => path !== "/tmp" && visible(path);
  const readOnly = ro.filter(bindable);
  const writable = [...new Set(rw)].filter(p => bindable(p) && !readOnly.some(r => under(p, r)));
  // What Git ignores in a read-only worktree (workspaces.ts ignoredDirs) is the one thing writable inside
  // a read-only folder; never a folder holding HOME, the data folder or the whole root.
  const ignored: string[] = [];
  for (const p of ignoredBuildDirs(workspace)) {
    // An explicit read-only grant also covers any build caches below it.
    if (box.grantRo?.some(root => under(p, root))) continue;
    if (bindable(p) && p !== "/" && ![box.home, box.data].some(dir => under(dir, p)) && !writable.some(w => under(p, w))) { writable.push(p); ignored.push(p); }
  }
  const links = (workspace?.links ?? []).filter(link => visible(link.path) && visible(link.target));
  const pointers = workspace?.pointers?.filter(pointer => visible(pointer.path));
  const workRoots = roots.filter(path => bindable(path) && !state.some(dir => under(path, dir)));
  const shared = (path: string) => workRoots.some(root => under(path, root)) && !state.some(dir => under(path, dir));
  const sharedRo = [...readOnly.filter(shared), ...workRoots.filter(path => readOnly.some(root => under(path, root)))];
  const work = { rw: writable.filter(shared), ro: [...new Set(sharedRo)], links, pointers,
    runDirs: { runDir: dirs.runDir && writable.includes(dirs.runDir) ? dirs.runDir : undefined,
      artifactDir: dirs.artifactDir && writable.includes(dirs.artifactDir) ? dirs.artifactDir : undefined } };
  return { hide, masked: box.masked, ro: readOnly, rw: writable, ...(box.linkedFolders && { ignored }), work, pointers,
    links: box.isolatedNetwork && homedir() !== box.home ? [...links, { path: homedir(), target: box.home }] : links };
}

/** A member uses his own writable account HOME; a borrowed account opens only its shared state. */
export function accountMountPlan(resolved: Program, args: string[], runEnv: NodeJS.ProcessEnv, cwd: string, acct: SandboxAccount, workspace?: WorkspaceMounts) {
  const hide = [...new Set([...acct.hide, homedir(), "/tmp"].filter((p) => isAbsolute(p) && existsSync(p)).map(real))];
  const nodeBin = dirname(process.execPath);
  const ro = new Set(acct.ro);
  for (const p of [resolved.file, ...resolved.prefix.filter((a) => isAbsolute(a))]) {
    ro.add(dirname(p));
    ro.add(installRoot(real(p)));
  }
  ro.add(dirname(nodeBin));
  ro.add(installRoot(real(process.execPath)));
  ro.add(omemInstallDir());
  const dependencies = join(omemInstallDir(), "node_modules");
  if (acct.network && existsSync(dependencies)) ro.add(real(dependencies));
  const absolute = [...ro].filter(p => isAbsolute(p));
  const roList = acct.network ? [...new Set([...absolute, ...absolute.map(real)])] :
    absolute.map(real).filter(p => hide.some(h => inside(p, h)));
  const home = real(acct.home);
  const { ro: workspaceRo, rw: work } = workspaceMountPlan(workspace ?? { ro: [], rw: [real(cwd)] });
  const rw = acct.borrowed ? work.filter(p => !inside(home, p) && !inside(p, home)) : [home, ...(acct.network && home !== acct.home ? [acct.home] : []), ...work];
  const privateDirs: string[] = [];
  if (acct.borrowed) {
    hide.push(home);
    for (const rel of acct.borrowed.state) {
      const path = resolve(home, rel);
      if (!existsSync(path)) continue;
      if (path === home || !inside(path, home) || realpathSync(path) !== path) throw new Error("出借状态目录越过账号目录或含符号链接");
      rw.push(path);
    }
    for (const rel of acct.borrowed.dirs) {
      const path = resolve(home, rel);
      if (!inside(path, home)) throw new Error("出借运行目录越过账号目录");
      if (path !== home && !rw.some(mount => inside(path, mount))) privateDirs.push(path);
    }
  }
  // The run's scratch folder, where omem copies files it hands over during the run (message attachments,
  // tools.ts runVisibleFile): omem's data folder is hidden here, so it is bound on its own.
  // Keep the member's legacy artifacts-before-run ordering (and creation of scratch only).
  rw.push(...runDirectoryMountPlan({ runDir: runEnv.OMEM_RUN_DIR, artifactDir: runEnv.OMEM_ARTIFACTS }, { artifactsFirst: true, real, createRun: true }).rw);
  const plan: SandboxPlan = { privateTmp: workspace?.privateTmp, masked: acct.masked, network: acct.network, hide, privateDirs, installView: acct.borrowed?.installView, ro: [...roList, ...workspaceRo], rw, links: workspace?.links, pointers: workspace?.pointers, cwd: real(cwd), command: resolved.file, args: [...resolved.prefix, ...args] };
  plan.commandMounts = commandMounts(runEnv.OMEM_COMMAND_GATE, runEnv.PATH, shownIn(plan));
  return { plan, hide, nodeBin };
}

const depth = (p: string) => p.split("/").filter(Boolean).length;
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/** Whether a folder is there in a sandbox of this plan: the deepest hidden or mounted folder above it decides (a mount wins a tie, as in bwrapArgs). */
export function shownIn(plan: Pick<SandboxPlan, "hide" | "ro" | "rw">) {
  return (dir: string) => {
    let deepest = -1, shown = true;
    for (const h of plan.hide) if (inside(dir, h) && depth(h) > deepest) { deepest = depth(h); shown = false; }
    for (const m of [...plan.ro, ...plan.rw]) if (inside(dir, m) && depth(m) >= deepest) { deepest = depth(m); shown = true; }
    return shown;
  };
}

/**
 * Build the mount arguments and collect snapshot entries to pin at launch. Mounts go from the shallowest path to the deepest, so a
 * folder inside a hidden one comes back on top of it and a hidden folder inside a read-only one
 * (omem's data folder inside its checkout) stays hidden; at the same path writable wins. /tmp is
 * always private.
 */
/** Where the private /tmp's folder also shows up in the sandbox, unless it lives under /tmp itself. */
export function privateTmpAlias(privateTmp?: string) {
  if (!privateTmp) return undefined;
  const p = posix.normalize(privateTmp).replace(/\/+$/, "");
  return p.startsWith("/") && !inside(p, "/tmp") ? p : undefined;
}

/**
 * The user's runtime directory ($XDG_RUNTIME_DIR), replaced on a full read-only root: through a read-only
 * mount its sockets still connect (the keyring, gpg-agent, editors, the user's systemd), and a desktop the
 * run starts itself cannot create its own there (at-spi, dconf). Networked runs already get an empty /run.
 */
function runtimeDir() {
  const dir = process.env.XDG_RUNTIME_DIR;
  if (!dir || !isAbsolute(dir)) return undefined;
  const p = posix.normalize(dir).replace(/\/+$/, "");
  return p !== "/" && unlessDenied(() => statSync(p, { throwIfNoEntry: false }))?.isDirectory() ? p : undefined;
}

/** What `read` returns, or undefined when this user may not look (EACCES): such a path is out of a run's reach as well. */
function unlessDenied<T>(read: () => T): T | undefined {
  try { return read(); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EACCES") return undefined;
    throw e;
  }
}

/** A direct mount of /var/tmp can have the private store masked inside it. A second
 * name for that parent (including a bind to /tmp) would bypass the mask. */
function homeStoreMask(plan: SandboxPlan) {
  const store = externalStore;
  if (!store) return;
  const reject = (): never => { throw new Error("不能挂载沙箱身份层的存储目录"); };
  const roots = [...plan.ro, ...plan.rw];
  if (plan.workLayer) roots.push(plan.workLayer);
  if (plan.overlay) roots.push(plan.overlay.home);
  const parent = roots.some(path => under(store, posix.normalize(path)));
  let mask: string | undefined;
  // Create the mount point before checking aliases: a dangling link may now resolve to it.
  if (parent || (!plan.network && !plan.minimalRoot)) {
    try {
      mkdirSync(store, { recursive: true, mode: 0o700 });
      const st = lstatSync(store);
      if (st.isDirectory() && st.uid === process.getuid!() && !(st.mode & 0o077)) mask = store;
    } catch { /* A broad mount cannot safely override the fallback. */ }
    if (!mask && parent) reject();
    mask ??= "/var/tmp";
  }
  const source = (raw: string, direct = false) => {
    const path = posix.normalize(raw);
    if (inExternalHomeStore(path)) reject();
    const target = real(path);
    if (inExternalHomeStore(target)) reject();
    if ((under(store, target) || under(store, path)) && !(direct && under(store, path))) reject();
  };
  const mapped = (from: string, path: string) => {
    source(from);
    const dest = posix.normalize(path);
    if (inExternalHomeStore(dest) || under(store, dest)) reject();
  };
  for (const path of roots) source(path, true);
  for (const path of [plan.privateTmp, plan.network?.socket, plan.network?.bundle]) if (path) source(path);
  for (const { source: from, path } of [...(plan.pointers ?? []), ...(plan.binds ?? []), ...(plan.installView ?? [])]) mapped(from, path);
  // A wrapper's installation directory may itself be a link.
  for (const [op, from, dest] of plan.commandMounts ?? []) if (op === "--ro-bind") mapped(from, dest);
  return { mask, mapped };
}

/** Build the view from the final operations, including the masks and wrappers added after ordinary binds.
 * Only the destination is a mount point. Keep sources, symlink values and the program's argv untouched. */
function mountArguments(steps: MountStep[], plan: SandboxPlan, store: ReturnType<typeof homeStoreMask>) {
  const home = homedir();
  const alias = plan.links?.find(link => link.path === home && link.target !== home);
  if (alias && canonical(home) !== alias.target) throw new Error("沙箱启动前 HOME 链接已改变");
  const paths = new Set<string>();
  const links: { path: string; target: string }[] = [];
  const view = plan.dataView;
  let slot: number | undefined;
  for (const [index, step] of steps.entries()) {
    const last = step.length - 1;
    let path = step[last];
    // During setup bubblewrap cannot follow an absolute HOME link into its new root.
    if (alias && path.startsWith(home + "/")) {
      path = alias.target + path.slice(home.length);
      steps[index] = [...step.slice(0, last), path];
    }
    if (view && path === view.path && step[0] === "--tmpfs") slot = index;
    if (!view || !path.startsWith(view.path + "/")) continue;
    if (step[0] === "--symlink") links.push({ path, target: step[1] });
    else paths.add(path);
  }
  if (view && slot !== undefined) {
    const source = typeof view.source === "string" ? view.source : view.source([...paths], links);
    if (source) {
      store?.mapped(source, view.path);
      steps[slot] = ["--ro-bind", source, view.path];
    }
  }
  return steps.flat();
}

export function bwrapArgs(plan: SandboxPlan, ...configFiles: string[]) {
  const pinned = new Set<string>();
  const rank = { dir: 0, tmpfs: 1, runtime: 1, overlay: 2, ro: 3, layer: 4, rw: 5 } as const;
  type Op = { path: string; kind: keyof typeof rank; layer?: Omit<HomeOverlay, "home" | "parts">; source?: string };
  const ops = new Map<string, Op>();
  const add = (path: string, kind: keyof typeof rank) => {
    const p = posix.normalize(path).replace(/\/+$/, "") || "/";
    if (p === "/" || !p.startsWith("/")) return;
    const old = ops.get(p);
    if (!old || rank[kind] > rank[old.kind]) ops.set(p, { path: p, kind });
  };
  for (const p of plan.privateDirs ?? []) add(p, "dir");
  for (const p of [...plan.hide, "/tmp"]) add(p, "tmpfs");
  if (plan.overlay) add(plan.overlay.home, "overlay");
  const store = homeStoreMask(plan);
  if (store?.mask) add(store.mask, "tmpfs");
  if (!plan.network && !plan.minimalRoot && process.platform === "linux") {
    const runtime = runtimeDir();
    if (runtime) add(runtime, "runtime");
  }
  for (const p of plan.ro) add(p, "ro");
  for (const p of plan.rw) add(p, "rw");
  if (plan.workLayer) add(plan.workLayer, "layer");
  // The split HOME layer's entries (sandbox-home.ts): never over what the plan mounts or hides itself.
  const home = plan.overlay && posix.normalize(plan.overlay.home).replace(/\/+$/, "");
  for (const part of plan.overlay?.parts ?? []) {
    const p = posix.normalize(part.path).replace(/\/+$/, "");
    if (!home || !inside(p, home) || p === home || ops.has(p)) continue;
    if ([...ops.values()].some(op => (op.kind === "tmpfs" || op.kind === "dir") && op.path !== home && inside(op.path, home) && inside(p, op.path))) continue;
    ops.set(p, "bind" in part ? { path: p, kind: "ro", source: part.bind } : { path: p, kind: "overlay", layer: part });
  }
  // /proc/self/mountinfo names the folder behind the private /tmp. Codex-based backends (traex, codex)
  // also mask their daemon folder at that name before running a command, so it has to exist there too.
  const tmpAlias = privateTmpAlias(plan.privateTmp);
  if (tmpAlias) add(tmpAlias, "rw");
  // Project the existing names in a read-only parent. Newly created host logins stay
  // outside the run, and no mountpoint has to be created in the real HOME.
  // Real paths only: a login reached through a linked HOME would otherwise snapshot a parent whose
  // entries resolve elsewhere, and the pinned mounts would (rightly) refuse to start.
  const masked = [...new Set((plan.masked ?? []).map(canonicalPath))];
  const credentials = masked.filter(path => !masked.some(parent => parent !== path && inside(path, parent)));
  const snapshots = new Map<string, "ro" | "rw">();
  const snapshotLinks: MountStep[] = [];
  for (const path of credentials) {
    let parent = dirname(path);
    while (!existsSync(parent)) parent = dirname(parent);
    const mount = [...ops.values()].filter(op => inside(parent, op.path)).sort((a, b) => b.path.length - a.path.length)[0];
    if (mount ? mount.kind !== "ro" && mount.kind !== "rw" : plan.network || plan.minimalRoot) continue;
    if (parent === "/") throw new Error("根目录下的隐藏登录路径需要已存在的父目录");
    snapshots.set(parent, mount?.kind === "rw" ? "rw" : "ro");
  }
  for (const [parent, access] of [...snapshots].sort(([a], [b]) => depth(a) - depth(b))) {
    // A parent this user may not list (/run/podman is root's 0700 where podman runs as a system service)
    // cannot be projected; the run is the same user, so it cannot list it either. A login inside it the
    // user can still reach is masked on its own below; one it cannot reach needs no mask.
    const dir = unlessDenied(() => opendirSync(parent));
    if (!dir) continue;
    ops.set(parent, { path: parent, kind: "tmpfs" });
    try {
      let count = 0;
      for (let entry; (entry = dir.readSync());) {
        if (++count > 4096) throw new Error("登录路径父目录条目过多，请指定专用的登录目录");
        const path = join(parent, entry.name);
        if (ops.has(path) || credentials.includes(path)) continue;
        if (entry.isSymbolicLink()) snapshotLinks.push(["--symlink", readlinkSync(path), path]);
        else { add(path, access); pinned.add(path); }
      }
    } finally { dir.closeSync(); }
  }
  const sorted = [...ops.values()].sort((a, b) => depth(a.path) - depth(b.path) || rank[a.kind] - rank[b.kind] || a.path.localeCompare(b.path));
  const mounts = sorted.map<MountStep>(({ kind, path, layer: part, source }) => {
    if (kind === "overlay") {
      const layer = part ?? plan.overlay!;
      return [...layer.sources.flatMap(src => ["--overlay-src", src]), "--overlay", layer.upper, layer.work, path];
    }
    if (kind === "layer") {
      const workspace = plan.overlay?.workspace;
      return workspace ? ["--overlay-src", path, "--overlay", workspace.upper, workspace.work, path]
        : ["--overlay-src", path, "--tmp-overlay", path];
    }
    if (kind === "dir") return ["--perms", "0700", "--dir", path];
    if (kind === "runtime") return ["--perms", "0700", "--tmpfs", path];
    if (kind === "tmpfs" && path === "/tmp" && plan.privateTmp) return ["--bind", plan.privateTmp, path];
    if (kind === "tmpfs") return ["--tmpfs", path];
    return [kind === "ro" ? "--ro-bind-try" : "--bind", source ?? path, path];
  });
  const links = (plan.links ?? []).map<MountStep>(({ path, target }) => ["--symlink", target, path]);
  const pointers = (plan.pointers ?? []).map<MountStep>(p => ["--ro-bind", p.source, p.path]);
  const binds = (plan.binds ?? []).map<MountStep>(p => ["--bind", p.source, p.path]);
  // Apply credential masks last, including inside writable caches or a mounted account HOME.
  const configs = configFiles.filter(path => credentials.includes(path) && unlessDenied(() => statSync(path, { throwIfNoEntry: false }))?.isFile());
  const masks = credentials.filter(path => !configs.includes(path)).flatMap<MountStep>(path => {
    const stat = unlessDenied(() => statSync(path, { throwIfNoEntry: false }));
    if (!stat) return [];
    return [stat.isDirectory() ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path]];
  });
  const installView = (plan.installView ?? []).map<MountStep>(({ source, path }) => {
    if (plan.rw.some(root => under(source, root) || under(root, source)) ||
        (plan.binds ?? []).some(bind => under(source, bind.source) || under(bind.source, source)))
      throw new Error("共享安装文件不能位于命令可写的目录");
    pinned.add(source);
    return ["--ro-bind", source, path];
  });
  const n = plan.network;

  const ca = n?.bundle ? ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO"]
    .flatMap(key => ["--setenv", key, "/tmp/omem-ca.pem"]) : [];
  const relay = n ? [process.execPath, egressRelayPath, String(n.callbackPort ?? 0)] : [];
  // A read-only host root still exposes live filesystem sockets. Networked runs start with
  // the runtime directories and explicit run mounts, leaving host service sockets outside.
  const root: MountStep[] = n || plan.minimalRoot ? ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"].map(p => ["--ro-bind-try", p, p]) : [["--ro-bind", "/", "/"]];
  const steps: MountStep[] = [
    ...root, ["--proc", "/proc"], ["--dev", "/dev"], ...mounts, ...pointers, ...binds, ...installView,
    ...links, ...snapshotLinks, ...masks, ...(plan.commandMounts ?? []),
  ];
  configs.forEach((path, i) => steps.push(["--ro-bind-data", String(3 + i), path]));
  for (const [path, access] of snapshots) if (access === "ro") steps.push(["--remount-ro", path]);
  if (n) {
    steps.push(["--unshare-net", "--tmpfs", "/run"]);
    // The cover must not be listable, including through a separately linked data directory.
    if (n.secrets && existsSync(n.secrets)) steps.push(["--perms", "0000", "--tmpfs", realpathSync(n.secrets)]);
    steps.push(["--ro-bind", n.socket, "/tmp/omem-egress.sock"]);
    if (n.bundle) steps.push(["--ro-bind", n.bundle, "/tmp/omem-ca.pem"]);
  }
  const args = ["--die-with-parent", "--unshare-pid", "--unshare-user", ...mountArguments(steps, plan, store),
    ...ca, "--chdir", plan.cwd, "--", ...relay, plan.command, ...plan.args];
  return { args, pinned, configs };
}
