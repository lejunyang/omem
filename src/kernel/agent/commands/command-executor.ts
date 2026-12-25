// An approval is consumed by a single streaming connection. Only host-selected programs,
// mounts and environment reach the child. The client supplies stdin, argv and a working directory.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative } from "node:path";
import { runDesktop } from "./desktop-executor.ts";
import { isOsdkShim, toolFile } from "../../../core/tools.ts";
import { audit } from "../../identity/permissions.ts";
import { activeUser, findUser, nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { COMMAND_TIMEOUT_SEC, HttpError } from "../../../core/util.ts";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { accountEntries, accountHome, accountStatePaths } from "../accounts/accounts.ts";
import { borrowedAiLogin, credentialCommand, guestCredential } from "../credentials/credential-outcome.ts";
import { credentialMemberEnv, commandLogin, commandLoginProvider, usableCredential } from "../credentials/credentials.ts";
import { commandStateRels, credentialMethods, declaredPaths, type CredentialCommand, type CredentialMethod } from "../credentials/credential-registry.ts";
import { memberInstallView } from "../credentials/member-install-view.ts";
import { launchRun } from "../egress/egress-run.ts";
import { canonical, gitLoginPaths, standardCommandLogins, under, type OwnSandbox } from "../sandbox/own-sandbox.ts";
import { currentRules, digest, executableName } from "./operation-policy.ts";
import { addRunEvent } from "../run/runs.ts";
import { withPinnedBinds } from "../sandbox/bwrap-spawn.ts";
import { accountOf, bwrapArgs, egressRelayPath, sandboxSupport, type WorkspaceMounts } from "../sandbox/sandbox.ts";
import { remoteGit } from "../git/git-command.ts";
import { stop } from "../host/spawn.ts";
import { onToolTokenRevoked, toolContextForToken } from "../../../agents/tools.ts";
import type { ToolContext } from "../../tools/context.ts";
import { commandMountHandlers } from "./channel-points.ts";
import { actingAs } from "../../../loops/rules/acting.ts";
import { credentialMaskPlan, EXECUTOR_SCRATCH, privateTmpEnv, runDirectoryMountPlan, workspaceMountPlan } from "../sandbox/mount-plan.ts";

export type CommandSandbox = { profile: AgentProfile; workspace: WorkspaceMounts; own?: OwnSandbox };
type Call = { command: string; args: string[]; cwd: string; desktopPort?: number };

const npmLogin = ["NPM_TOKEN", "NODE_AUTH_TOKEN"];
const standardLoginEnv: ReadonlyMap<string, readonly string[]> = new Map([
  ["gh", ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"]],
  ["glab", ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "GITLAB_HOST"]],
  ["aws", ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"]],
  ["az", ["AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_TENANT_ID"]],
  ["gcloud", ["CLOUDSDK_AUTH_ACCESS_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS"]],
  ["lark-cli", ["LARKSUITE_CLI_APP_ID", "LARKSUITE_CLI_APP_SECRET", "LARKSUITE_CLI_USER_ACCESS_TOKEN", "LARKSUITE_CLI_TENANT_ACCESS_TOKEN", "LARKSUITE_CLI_BRAND", "LARKSUITE_CLI_PROFILE"]],
  ["kubectl", ["KUBECONFIG"]], ["docker", ["DOCKER_AUTH_CONFIG"]],
  ["npm", npmLogin], ["pnpm", npmLogin],
]);

type Program = { real: string; path: string; managedRoot?: string };
const sdkLocations = new Map<string, { at: number; root?: string }>();

/** Use the same OneSDK installation as the administrator, never run its shim in a member HOME.
 * The manager's offline location query is bounded and cached; it does not install anything. */
function selectedSdkRoot(manager: string, data: string, tool: "node" | "python", writable: string[]) {
  if (writable.some(dir => under(manager, dir))) return;
  const key = manager + ":" + data + ":" + tool;
  const prior = sdkLocations.get(key);
  if (prior && Date.now() - prior.at < 10_000 && (!prior.root || existsSync(prior.root))) return prior.root;
  let root: string | undefined;
  try {
    accessSync(manager, constants.X_OK);
    if (!statSync(manager).isFile()) return;
    const reported = execFileSync(manager, ["where", tool, "--offline"], { cwd: homedir(), encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 4_096, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (isAbsolute(reported)) {
      const physical = realpathSync(reported);
      if (dirname(physical) === join(data, "installs", tool) && statSync(physical).isDirectory()) root = physical;
    }
  } catch { /* absent or unavailable; leave ordinary error below */ }
  sdkLocations.set(key, { at: Date.now(), root });
  return root;
}

/** A directly selected launcher may also be inside a versioned SDK. Keep its interpreter and
 * libraries together without mounting the manager's entire data directory or any login files. */
function directSdkRoot(name: string, file: string, writable: string[]) {
  const match = /^(.*)\/installs\/(node|python)\/([^/]+)\/(?:bin|lib)\//.exec(file);
  if (!match || !isOsdkShim(join(match[1], "shims", name))) return;
  const root = join(match[1], "installs", match[2], match[3]);
  if (!writable.some(dir => under(root, dir) || under(dir, root))) return root;
}

function program(name: string, writable: string[]): Program {
  if (basename(name) !== name || !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/.test(name)) throw new Error("需要命令名");
  if (name === "aad") {
    const selected = toolFile("aad");
    if (!selected) throw new Error("宿主没有安装 aad");
    const file = realpathSync(selected);
    return { real: file, path: file };
  }
  if (name === "lark-cli") {
    const handler = commandMountHandlers().find(entry => entry.command === name);
    if (!handler) throw new Error("未安装 @larksuite/cli；请重新安装 omem 依赖");
    const file = realpathSync(handler.installation().binary);
    return { real: file, path: file };
  }
  const candidate = (dir: string) => {
    const realDir = canonical(dir);
    if (writable.some(path => under(realDir, path)) || dir.endsWith("/guarded")) return null;
    const file = join(dir, name);
    try { accessSync(file, constants.X_OK); if (!statSync(file).isFile()) return null; } catch { return null; }
    return { real: realpathSync(file), path: join(realDir, name) };
  };
  for (const dir of (process.env.PATH ?? "").split(":").filter(isAbsolute)) {
    const found = candidate(dir);
    if (!found) continue;
    // The executor does not see osdk's state, so its shim cannot pick a program there.
    if (!isOsdkShim(found.path)) return { ...found, managedRoot: directSdkRoot(name, found.real, writable) };
    // A shim on the host's PATH may represent a redirected package-manager global
    // install. Follow the data directory of that very shim, not a hardcoded HOME,
    // Node version or an environment supplied by the requesting agent.
    const shimDir = canonical(dir);
    if (basename(shimDir) !== "shims") continue;
    const data = dirname(shimDir);
    const manager = canonical(join(dirname(found.real), "osdk"));
    const global = join(data, "global");
    // Resolve this entry before advancing to the next PATH directory. Otherwise a later
    // system CLI can incorrectly win over the active OneSDK global install.
    for (const rel of ["npm/bin", "pnpm/bin", "pnpm", "yarn/node_modules/.bin", "bun/bin", "deno/bin"]) {
      const installed = candidate(join(global, rel));
      if (installed && under(installed.real, global) && !isOsdkShim(installed.path) &&
          !writable.some(path => under(installed.real, path))) return installed;
    }
    // Some Python or Node packages are installed into the active SDK itself, not global/npm.
    for (const tool of ["python", "node"] as const) {
      const root = selectedSdkRoot(manager, data, tool, writable);
      if (!root || writable.some(dir => under(root, dir) || under(dir, root))) continue;
      const installed = candidate(join(root, "bin"));
      if (installed && under(installed.real, root) && !isOsdkShim(installed.path)) return { ...installed, managedRoot: root };
    }
  }
  throw new Error("宿主没有安装命令 " + name);
}

function kubeconfigPaths(app: App, user: string, scope: CommandSandbox, value: string) {
  const owner = user === OWNER;
  const identityHome = owner ? homedir() : accountHome(app, user);
  const home = canonical(identityHome);
  const paths = value.split(":").filter(Boolean).map(raw => under(raw, identityHome) ? home + raw.slice(identityHome.length) : raw);
  if (!owner) accountStatePaths(app, user, paths.map(path => relative(home, path)));
  const privatePaths = ["/dev", "/sys", "/proc", ...accountEntries(app).flatMap(entry => entry.account.owns.map(rel => join(home, rel)))];
  if (owner) privatePaths.push(canonical(app.home), ...(scope.own?.hidden ?? []), ...(scope.own?.state ?? []), ...(scope.own?.stateFiles ?? []));
  return paths.map(path => {
    if (!isAbsolute(path) || canonical(path) !== path || privatePaths.some(root => under(path, root)))
      throw new Error("KUBECONFIG 必须指向当前身份可授权的绝对文件路径");
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error("KUBECONFIG 需要普通文件");
    return { path, exists: !!stat };
  });
}

/**
 * ssh reads its config, keys and known_hosts from the passwd home, never $HOME, and inside the executor that is not
 * a member's account home. A member's ssh, scp or sftp therefore names his own ~/.ssh/config (mounted with ~/.ssh),
 * unless the call names one itself. Whatever reaches ssh (any git subcommand, a submodule, an IDL download tool)
 * gets the member's SSH login this way, not only the git calls the gate counts as remote.
 */
export function memberSshArgs(command: string, args: readonly string[], home: string, member: boolean) {
  if (!member || !["ssh", "scp", "sftp"].includes(command) || args.some(arg => /^-[^-o]*F/.test(arg))) return [...args];
  const config = join(home, ".ssh", "config");
  return statSync(config, { throwIfNoEntry: false })?.isFile() && canonical(config) === config ? ["-F", config, ...args] : [...args];
}

export function executorMounts(app: App, user: string, scope: CommandSandbox, call: Call, command: CredentialCommand | undefined, git: boolean, npm: boolean,
  method?: CredentialMethod) {
  if (!isAbsolute(call.cwd)) throw new Error("工作目录必须是绝对路径");
  // cwd is interpreted INSIDE the new namespace. It never authorizes a host bind mount.
  const home = canonical(user === OWNER ? homedir() : accountHome(app, user));
  const { ro, rw } = workspaceMountPlan(scope.workspace);
  const workspacePaths = [...ro, ...rw];
  if (workspacePaths.some(path => canonical(path) !== path)) throw new Error("工作区挂载已改变");
  // Metadata is carried only by this turn's final workspace. The empty workspace of a one-off
  // borrowed login carries none, even when scope.own still describes the agent's sandbox.
  const dirs = scope.workspace.runDirs ?? {};
  for (const path of [dirs.runDir, dirs.artifactDir])
    if (path && canonical(path) !== path) throw new Error("运行目录挂载已改变");
  const runMounts = runDirectoryMountPlan(dirs, { createRun: true });
  for (const path of runMounts.rw) if (!rw.includes(path)) rw.push(path);
  const writable = scope.own?.plan.rw ?? [...rw, home];
  const executable = program(call.command, writable);
  const file = executable.real;
  if (writable.some(path => under(file, path))) throw new Error("执行器程序位于 Agent 可写目录");
  const runtime = dirname(dirname(process.execPath));
  if (writable.some(dir => under(runtime, dir) || under(dir, runtime))) throw new Error("执行器运行库位于 Agent 可写目录");
  ro.push(runtime, file);
  if (executable.managedRoot) ro.push(executable.managedRoot);
  // Standalone pnpm's bin launcher imports its sibling dist tree (outside node_modules).
  if (call.command === "pnpm" && basename(dirname(file)) === "bin") {
    const root = dirname(dirname(file));
    const manifest = join(root, "package.json"), dist = join(root, "dist");
    if (existsSync(join(dist, "pnpm.mjs")) && statSync(manifest, { throwIfNoEntry: false })?.isFile()) {
      if (canonical(manifest) !== manifest || canonical(dist) !== dist || writable.some(dir => under(root, dir) || under(dir, root)))
        throw new Error("pnpm 安装目录与 Agent 可写目录重叠");
      if (JSON.parse(readFileSync(manifest, "utf8")).name === "pnpm") {
        ro.push(dist, manifest);
        for (const name of ["pnpm.cjs", "pnpm.mjs"]) {
          const path = join(dirname(file), name);
          if (canonical(path) === path && existsSync(path)) ro.push(path);
        }
      }
    }
  }
  const dependencies = file.indexOf("/node_modules/");
  if (dependencies > 0 && call.command !== "lark-cli") {
    const modules = file.slice(0, dependencies) + "/node_modules";
    if (writable.some(dir => under(dir, modules) || under(modules, dir))) throw new Error("命令依赖与 Agent 可写目录重叠");
    ro.push(modules);
  }
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: [...(executable.managedRoot ? [join(executable.managedRoot, "bin")] : []), dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"), LANG: process.env.LANG ?? "C", ...privateTmpEnv(true), ...runMounts.env };
  const account = accountOf(scope.profile);
  // A run whose AI account is someone else's (a member's run on the owner's AI login): a declared command
  // takes the requester's own login environment, never the AI account's.
  const memberEnv = account?.userId === user ? account.env : user !== OWNER && method ? credentialMemberEnv(app, user, method) : undefined;
  for (const key of [...(standardLoginEnv.get(call.command) ?? []), ...(command?.loginEnv ?? [])]) {
    const value = user === OWNER ? scope.profile.env[key] ?? process.env[key] : memberEnv?.[key];
    if (value !== undefined) env[key] = value;
  }
  const granted = new Set<string>();
  if (call.command === "kubectl" && env.KUBECONFIG) {
    const configs = kubeconfigPaths(app, user, scope, env.KUBECONFIG);
    env.KUBECONFIG = configs.map(config => config.path).join(":");
    for (const { path, exists } of configs) {
      if (exists) { ro.push(path); granted.add(path); }
    }
  }
  if (command) {
    if (user !== OWNER) accountStatePaths(app, user, commandStateRels(command));
    const declared = declaredPaths(app, [command]);
    if (declared.install.some(p => writable.some(dir => under(p.path, dir) || under(dir, p.path))))
      throw new Error("命令安装目录与 Agent 可写目录重叠");
    ro.push(...declared.install.map(p => p.path));
    const bins = (process.env.PATH ?? "").split(":").filter(dir => isAbsolute(dir) && declared.install.some(p => under(canonical(dir), p.path)));
    env.PATH = [env.PATH, ...bins.map(canonical)].join(":");
    for (const rel of commandStateRels(command)) {
      const path = join(home, rel);
      if (canonical(path) !== path) throw new Error("命令状态目录含有符号链接");
      if (existsSync(path)) { rw.push(path); granted.add(path); }
    }
  }
  const standard = standardCommandLogins.get(call.command) ?? [];
  for (const rel of git ? gitLoginPaths : npm ? [".npmrc"] : standard) {
    const path = join(home, rel);
    if (!granted.has(path) && existsSync(path) && canonical(path) === path) {
      // Cloud CLIs renew sessions within their own declared configuration directories.
      (git || npm || rel === ".ssh" ? ro : rw).push(path);
      granted.add(path);
    }
  }
  if ((git || standard.includes(".ssh")) && user === OWNER && process.env.SSH_AUTH_SOCK && existsSync(process.env.SSH_AUTH_SOCK)) {
    env.SSH_AUTH_SOCK = canonical(process.env.SSH_AUTH_SOCK);
    ro.push(env.SSH_AUTH_SOCK); granted.add(env.SSH_AUTH_SOCK);
  }
  if (git) env.GIT_TERMINAL_PROMPT = "0";
  // The root is empty outside the explicit mounts. A login's parent need not be masked
  // if the only visible directory inside it is the selected login itself.
  const privatePaths = [...(scope.own?.masked ?? account?.masked?.map(canonical) ?? []), ...(scope.own?.state ?? []), ...(scope.own?.stateFiles ?? [])];
  const masked = credentialMaskPlan({ hidden: scope.own?.hidden, state: privatePaths, granted: [...granted], roots: [...ro, ...rw] });
  const links = [...(scope.workspace.links ?? [])];
  if (user === OWNER && home !== homedir() && !links.some(link => link.path === homedir()))
    links.push({ path: homedir(), target: home });
  const system = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"];
  if (executable.path !== file && ![...ro, ...system].some(root => under(executable.path, root)))
    links.push({ path: executable.path, target: file });
  else if (executable.path !== file)
    for (const link of programLinks(executable.path))
      if (!links.some(l => under(link.path, l.path)) && ![...ro, ...rw, home, ...system].some(root => under(link.path, root) || under(root, link.path)))
        links.push(link);
  const installView = memberInstallView(app, user, command, call.args, rw);
  return { home, ro, rw, file: executable.path, env, masked, links, installView };
}

/**
 * A program on PATH that is a link (`~/.local/bin/x -> /home/me/.local/share/…/x`) runs by its own path, so
 * the link must resolve inside the executor too: a linked directory its target passes through (a HOME
 * reached as `/home/me -> /data/home/me`) is recreated there as the same link. Links carry no content.
 */
function programLinks(path: string) {
  const out: { path: string; target: string }[] = [];
  let at = path;
  for (let hop = 0; hop < 40 && lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink(); hop++) {
    const raw = readlinkSync(at), next = isAbsolute(raw) ? posix.normalize(raw) : join(dirname(at), raw);
    const dirs: string[] = [];
    for (let dir = dirname(next); dir !== dirname(dir); dir = dirname(dir)) dirs.unshift(dir);
    const linked = dirs.find(dir => lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink());
    if (linked && !out.some(l => l.path === linked)) out.push({ path: linked, target: canonical(linked) });
    at = next;
  }
  return out;
}

/** The executor's own scratch (its TMPDIR): a private folder below the shared /tmp, hidden from the agent. */
export { EXECUTOR_SCRATCH } from "../sandbox/mount-plan.ts";
export const ISOLATED_CWD_NOTICE = "[omem] 这条命令在隔离目录里运行，看不到你所在的目录；要保存输出请用重定向（> 文件），或先 cd 到本轮的 /tmp 或工作区再运行\n";

/**
 * Where a call runs inside the executor: the agent's directory when the executor shows it too (this
 * turn's /tmp or a workspace folder, on the same path), otherwise its own scratch. Only a directory that
 * exists in both counts; the path is interpreted inside the namespace and never adds a mount.
 */
export function executorCwd(scope: CommandSandbox, cwd: string): { cwd: string; shared: boolean } {
  const dir = isAbsolute(cwd) ? posix.normalize(cwd).replace(/(.)\/+$/, "$1") : "";
  const tmp = scope.workspace.privateTmp;
  const runDirs = runDirectoryMountPlan(scope.workspace.runDirs ?? {}).rw;
  if (dir && [...scope.workspace.rw, ...scope.workspace.ro, ...runDirs].some(root => under(dir, root)) && existsSync(dir)) return { cwd: dir, shared: true };
  if (dir && tmp && under(dir, "/tmp") && !under(dir, EXECUTOR_SCRATCH) && existsSync(join(tmp, relative("/tmp", dir)))) return { cwd: dir, shared: true };
  return { cwd: EXECUTOR_SCRATCH, shared: false };
}

type Mounts = ReturnType<typeof executorMounts>;

export function launchExecutor(ctx: ToolContext, scope: CommandSandbox, mounts: Mounts, call: Call, user: string, git: boolean, signal: AbortSignal, check?: () => void) {
  const { app, runId } = ctx;
  const support = sandboxSupport();
  if (!support.ok || !support.bwrap) throw new Error("命令执行器需要 Linux 沙箱");
  const { home, ro, rw, file, env, masked, links } = mounts;
  return launchRun(scope.profile, { app, ownSandbox: scope.own, runId, source: "executor", context: ctx, signal }, (account, own) => {
    signal.throwIfAborted();
    check?.();
    const network = own?.network ?? account?.network;
    if (network) ro.push(realpathSync(egressRelayPath));
    const pointers = [...(scope.workspace.pointers ?? [])];
    if (network && git && user === OWNER && !account) {
      const proxy = new URL(import.meta.url.endsWith(".ts") ? "../git/git-ssh-proxy.ts" : "../git/git-ssh-proxy.js", import.meta.url);
      pointers.push({ source: realpathSync(fileURLToPath(proxy)), path: "/tmp/.omem-ssh-proxy.mjs" });
      env.GIT_SSH_COMMAND = "ssh -o 'ProxyCommand=node /tmp/.omem-ssh-proxy.mjs %h %p'";
    }
    const { args: argv } = bwrapArgs({ ...scope.workspace, pointers, links, minimalRoot: true, network, privateDirs: [home], hide: [canonical(app.home), EXECUTOR_SCRATCH],
      masked, ro, rw, installView: mounts.installView, cwd: call.cwd, command: file, args: call.args });
    return withPinnedBinds(argv, undefined, (args, fds) => spawn(support.bwrap!, args,
      { env, cwd: "/", stdio: ["pipe", "pipe", "pipe", ...fds], detached: true }) as ChildProcessWithoutNullStreams);
  });
}

/**
 * A declared command on the requester's own login that omem runs and collects (credential-execution.ts
 * runWith), in the same executor as the calls it streams: this turn's /tmp, the workspace, the same
 * working-directory rule. `check` runs right before the process starts.
 */
export async function collectedExecution(ctx: ToolContext, call: Call, command: CredentialCommand, method: CredentialMethod, signal: AbortSignal, check: (cwd: string) => void) {
  const scope = ctx.commandSandbox;
  if (!scope) throw new Error("本轮没有命令执行器");
  const user = ctx.userId;
  const isolatedLogin = !!commandLoginProvider(user, command);
  const executionScope = isolatedLogin ? { ...scope, workspace: { ro: [], rw: [] } } : scope;
  const place = executorCwd(executionScope, call.cwd);
  const run = { ...call, cwd: place.cwd };
  const git = call.command === "git" && remoteGit(call.args), npm = call.command === "npm" || call.command === "pnpm";
  const mounts = executorMounts(ctx.app, user, executionScope, run, command, git, npm, user === OWNER ? undefined : method);
  if (isolatedLogin) Object.assign(mounts.env, await commandLogin(ctx.app, user, method, command, call.args, signal));
  const child = await launchExecutor(ctx, executionScope, mounts, run, user, git, signal, () => check(place.cwd));
  return { child, shared: place.shared };
}

type Pending = { token: string; start(input: IncomingMessage, output: ServerResponse): Promise<void> };
const pending = new Map<string, Pending>();

function commandActor(ctx: ToolContext) {
  return ctx.actor === "agent" && !ctx.shadow && !ctx.view && !ctx.boardAccess && ctx.role !== "guest";
}

export function sameCommandIdentity(ctx: ToolContext) {
  return commandActor(ctx) && ctx.commandHomeUser === ctx.userId;
}

/** `ownerApproved`: the gate held this call for the owner, who approved it (a turn answering a colleague, credential-outcome.ts `guestCredential`). */
export function executionPermit(ctx: ToolContext, token: string, call: Call, ownerApproved = false) {
  const scope = ctx.commandSandbox;
  if (!scope) return;
  const { app, runId } = ctx;
  const entry = credentialCommand(call.command, call.args);
  const git = call.command === "git" && remoteGit(call.args);
  const declared = credentialMethods().some(method => method.provides.commands.some(c => c.name === call.command));
  const registered = app.config.security.protectedCommands;
  const command = entry?.command ?? registered.find(c => executableName(c.name) === executableName(call.command));
  const standard = standardCommandLogins.has(call.command);
  const desktop = call.command === "aad";
  if (desktop && (!ctx.browserProfilesRoot || process.env.OMEM_DESKTOP_TOOLS === "off" || scope.profile.env.OMEM_DESKTOP_TOOLS === "off" ||
      !commandActor(ctx) || !ctx.commandHomeUser))
    throw new HttpError(403, "本轮没有使用桌面或浏览器的权限");
  if (!desktop && !command && !declared && !standard && !git && !currentRules(app).some(r => r.enabled && r.match.kind === "command" && r.match.executable === call.command)) return;
  const npm = call.command === "npm" || call.command === "pnpm";
  const user = ctx.userId;
  // A member's run on the owner's AI login: a declared command runs here as the requester, on his own login.
  const asRequester = !!entry && borrowedAiLogin(ctx) && usableCredential(app, user, entry.method.kind);
  const forGuest = ownerApproved && !!entry && !!guestCredential(ctx, call.command, call.args);
  if ((command || standard || git || npm) && !sameCommandIdentity(ctx) && !asRequester && !forGuest)
    throw new Error(commandActor(ctx) && ctx.commandHomeUser === null
      ? `这一轮在回答不是 omem 用户的同事，${call.command} 不能用${nameForOthers(app, OWNER)}的登录运行`
      : commandActor(ctx) && ctx.commandHomeUser === OWNER && user !== OWNER
      // A member's run on a backend that cannot keep his own login borrows the owner's AI login only. Commands
      // a credential plugin declares never get here (the command gate runs them on his own login); these do.
      ? (entry
        ? `这一轮的 AI 借用的是${nameForOthers(app, OWNER)}的登录；凭据插件登记的命令只用发起人自己的登录，发起人现在没有可用的登录`
        : `这一轮的 AI 借用的是${nameForOthers(app, OWNER)}的登录。凭据插件登记的命令会改用发起人自己的登录运行，${call.command} 不是这类命令，` +
          "在这一轮里没有可用的登录；要用就请发起人接入自己的 AI 账号（账号 → 我的 AI 账号），让运行在自己的账号环境里进行")
      : "本轮没有使用这份命令凭据的权限");
  const rules = app.config.security.operationRules, legacy = app.config.security.commandRules;
  const turn = ctx.commandTurn;
  const id = randomUUID();
  if (pending.size >= 512) throw new Error("待执行命令已满，请稍后再试");
  const dispose = () => { pending.delete(id); clearTimeout(timer); unsubscribe(); };
  const timer = setTimeout(dispose, 15_000).unref();
  const unsubscribe = onToolTokenRevoked(token, dispose);
  pending.set(id, { token, async start(input, output) {
    dispose();
    const live = toolContextForToken(app, token);
    if (!live || (user !== OWNER && !activeUser(findUser(app, user))) || live.runId !== runId || live.commandTurn !== turn || live.commandSandbox !== scope ||
        app.config.security.operationRules !== rules || app.config.security.commandRules !== legacy ||
        registered !== app.config.security.protectedCommands || entry?.method.signal.aborted || (runId && actingAs(runId)) ||
        (asRequester && !(borrowedAiLogin(live) && usableCredential(app, user, entry!.method.kind)))) throw new Error("运行、身份或规则已变化，请重新执行");
    const isolatedLogin = entry && commandLoginProvider(user, entry.command);
    const executionScope = isolatedLogin ? { ...scope, workspace: { ro: [], rw: [] } } : scope;
    const place = desktop ? { cwd: call.cwd, shared: true } : executorCwd(executionScope, call.cwd);
    const mounts = executorMounts(app, user, executionScope, { ...call, cwd: place.cwd }, command, git, npm, asRequester ? entry!.method : undefined);
    const { home, ro, rw, file, env, masked, links } = mounts;
    const run = { ...call, cwd: place.cwd, args: memberSshArgs(call.command, call.args, home, user !== OWNER) };
    // The relay and its runtime are read-only. Do not mount the service checkout in the executor.
    const controller = new AbortController();
    const cancel = () => controller.abort();
    output.once("close", cancel);
    const revoke = onToolTokenRevoked(token, cancel);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000), ...(entry ? [entry.method.signal] : [])]);
    try {
      if (entry && isolatedLogin) {
        Object.assign(env, await commandLogin(app, user, entry.method, entry.command, call.args, signal));
        signal.throwIfAborted();
        const current = toolContextForToken(app, token);
        if (!current || current.runId !== runId || current.commandTurn !== turn || current.commandSandbox !== scope || (runId && actingAs(runId)) ||
            app.config.security.operationRules !== rules || app.config.security.commandRules !== legacy || app.config.security.protectedCommands !== registered)
          throw new Error("运行、身份或规则已变化，请重新执行");
      }
      const support = sandboxSupport();
      if (!support.ok || !support.bwrap) throw new Error("命令执行器需要 Linux 沙箱");
      audit(app, user, "command.execute", call.command, { runId, ...(forGuest && ctx.role === "guest" ? { argsHash: digest(call.args) } : { argv: call.args }), cwd: call.cwd, ...(asRequester && { holder: user }) });
      if (asRequester && runId) addRunEvent(app, runId, "status", { holder: user, command: call.command, reason: "这一轮的 AI 借用本人的登录，命令用发起人自己的登录",
        text: `这一轮的 AI 借用${nameForOthers(app, OWNER)}的登录；${call.command} 用${userName(app, user)}自己的${entry!.method.name}运行。` });
      if (desktop) {
        await runDesktop(ctx, token, { home, ro, rw, file, env, masked, links }, call, (mount, network, args, desktopPointers) => {
          const { args: argv } = bwrapArgs({ minimalRoot: true, privateDirs: [home], network, ro: mount.ro, rw: mount.rw, binds: mount.binds,
            hide: [canonical(app.home)], masked, links, cwd: "/", command: mount.file, args,
            pointers: [...(scope.workspace.pointers ?? []), ...desktopPointers] });
          return withPinnedBinds(argv, undefined, (pinned, fds) => spawn(support.bwrap!, pinned,
            { env, cwd: "/", stdio: ["pipe", "pipe", "pipe", ...fds], detached: true }) as ChildProcessWithoutNullStreams);
        }, input, output, signal);
        return;
      }
      const child = await launchExecutor(ctx, executionScope, mounts, run, user, git, signal);
      const abort = () => stop(child);
      signal.addEventListener("abort", abort, { once: true });
      try {
        if (signal.aborted || output.destroyed) abort();
        const exited = once(child, "close");
        output.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        output.flushHeaders();
        child.stdin.on("error", () => input.unpipe(child.stdin));
        input.pipe(child.stdin);
        // The beginning of what it printed, kept with the run: what a pipe after it (`| jq`) choked on.
        let head = "";
        async function forward(stream: NodeJS.ReadableStream, fd: number) {
          for await (const chunk of stream) {
            if (fd === 1 && !(forGuest && ctx.role === "guest") && head.length < 200) head += Buffer.from(chunk).toString("utf8", 0, 200 - head.length);
            if (!output.write(JSON.stringify([fd, Buffer.from(chunk).toString("base64")]) + "\n"))
              await once(output, "drain", { signal });
          }
        }
        const [[code]] = await Promise.all([exited, forward(child.stdout, 1), forward(child.stderr, 2)]);
        if (!place.shared) output.write(JSON.stringify([2, Buffer.from(ISOLATED_CWD_NOTICE).toString("base64")]) + "\n");
        output.end(JSON.stringify([0, code ?? 1]) + "\n");
        if (runId) addRunEvent(app, runId, "status", { text: "沙箱命令执行结束：" + call.command, exitCode: code, cwd: call.cwd, ...(head && { stdoutHead: head }) });
      } finally { abort(); signal.removeEventListener("abort", abort); input.unpipe(child.stdin); }
    } finally { revoke(); output.off("close", cancel); }
  } });
  return id;
}

export function pendingExecution(token: string, id: string) {
  const permit = pending.get(id);
  return permit?.token === token ? permit.start : undefined;
}
