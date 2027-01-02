import { existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { withAgentPath } from "../../../core/tools.ts";
import { keyedHome } from "../ai/ai-keys.ts";
import type { App } from "../../../core/app.ts";
import { all, dbLater, one } from "../../../core/db.ts";
import { listAgentSpecs } from "../prompt/specs.ts";
import { personalSkillsDir } from "../../../context/skills/personal-skills.ts";
import { moduleEnabled } from "../../modules/switch.ts";
import { moduleSecretEnv } from "../../modules/config.ts";
import { OWNER } from "../../../core/users.ts";
import { listRoleStates } from "../prompt/builtin-roles.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { checkBackendCommandState, type CredentialCommand } from "../credentials/credential-registry.ts";
import { credentialStatePaths } from "../credentials/credentials.ts";
import { expandPath } from "../accounts/accounts.ts";
import { acpCatalog, accountCatalog, accountOnlyCatalog, catalogProfile } from "../backends/catalog.ts";
import { sourceOf } from "../backends/capacity.ts";
import { isLocalBackend } from "../backends/capabilities.ts";
import { accountOf, egressRequested, omemInstallDir, sandboxSupport, type WorkspaceMounts } from "../sandbox/sandbox.ts";
import { resolveCommand } from "../host/spawn.ts";
import { doubaoExecutable } from "../../../adapters/backends/doubao/doubao-cli.ts";
import { sandboxData } from "../sandbox/sandbox-data.ts";
import { homeStore, homeLayers, homeSubmounts, overlaySupport, splitHomeNote, throwawayStore } from "../sandbox/sandbox-home.ts";
import { keptFor } from "../sandbox/sandbox-tmp.ts";
import { registeredRunKinds } from "./run-kinds.ts";
import { addRunEvent, runUser } from "./runs.ts";
import { defaultLoginPaths, canonical, normalizeSandbox, ownMounts, sandboxExclusion, shortPath, under, type OwnSandbox } from "../sandbox/own-sandbox.ts";
import { applyGrants, grantCount } from "../sandbox/sandbox-grants.ts";
import { credentialMaskPlan, environmentLoginPaths } from "../sandbox/mount-plan.ts";
import { delegationInSandbox } from "../../identity/permissions.ts";

function backendState(profile: AgentProfile | undefined, profiles: AgentProfile[]) {
  const layout = profile && (profile.stateLayout ?? sourceOf(profile));
  const entry = [...acpCatalog, ...accountOnlyCatalog].find(e => e.id === layout);
  const env = { ...process.env, ...profile?.env };
  const history = profile?.sessionHistory ?? entry?.sessionHistory;
  const account = profile?.account ?? (layout ? accountCatalog(profiles).find(e => e.id === layout)?.account : undefined);
  const owned = entry?.statePaths || history ? [] : account?.owns ?? [];
  const paths = [...(entry?.statePaths ?? owned.filter(p => account?.dirs?.includes(p)).map(p => join("~", p))), ...(entry?.skills ? [entry.skills.write] : [])];
  // A keyed Codex's history is its config directory in the data directory: planRun opens that one itself.
  const keyed = profile && keyedHome(profile);
  const historyDir = history?.env && env[history.env];
  if (history) paths.push(historyDir && !(keyed && resolve(historyDir) === resolve(keyed.dir)) ? historyDir : history.root);
  const optional = [...(entry?.stateFiles ?? []), ...owned.filter(p => !account?.dirs?.includes(p)).map(p => join("~", p))];
  const dirs = [...new Set(paths.map(path => expandPath(path, env)))];
  const files = optional.map(path => expandPath(path, env));
  // Catalog backends can redirect their machine login through the environment. Custom account
  // declarations also apply to profiles sharing the layout, independently of session history.
  const declared = profile?.account ?? (entry && !entry.plugin ? undefined : account);
  return { mounts: entry?.account?.mounts ?? [], dirs, existing: files.filter(existsSync),
    loginState: [...dirs, ...files, ...(declared?.owns ?? []).map(rel => join(homedir(), rel))] };
}

/** Missing directories are created at launch. Their closest existing parent must allow a directory there. */
function checkStateDirectory(path: string) {
  let dir = path;
  while (!lstatSync(dir, { throwIfNoEntry: false })) dir = dirname(dir);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("沙箱状态路径需要目录：" + dir);
}

/**
 * Environment variables a run in the own sandbox never sees, whoever it is for: the secrets every module
 * declares (on or off, kernel/modules/config.ts) and the core's own, today the API embeddings' key. Its provider
 * is `api` once parsed (`openai` is the same input spelled the old way); none or local embeddings leave the
 * variable alone. The `OMEM_*` rule of ownSandboxEnv applies on top.
 */
export function sandboxSecretEnv(app: Pick<App, "config">): string[] {
  const { provider, apiKeyEnv } = app.config.embeddings;
  const core = (provider === "api" || provider === "openai") && apiKeyEnv ? [apiKeyEnv] : [];
  return [...new Set([...moduleSecretEnv(app), ...core])];
}

type MountContext = { observationOnly?: boolean; userId?: string; spaceId?: string | null; restricted?: boolean; workspace?: (readOnly: boolean) => WorkspaceMounts | undefined | Promise<WorkspaceMounts | undefined>; inbox?: string; env?: NodeJS.ProcessEnv; kind?: string | null; credentialState?: Pick<CredentialCommand, "state" | "stateFiles">;
  /** Read-only installations of the host-selected script interpreter. */
  scriptRoots?: string[];
  /** A replay starts from the real HOME, not from what the session it repeats left there. */
  keepNothing?: boolean;
  /** A cleanup process still follows the run's isolation policy, without reopening scratch or artifacts. */
  sessionCleanup?: boolean;
  /** A repository script has a worktree but no Agent login, skill folders or data view. */
  repositoryCommand?: boolean };

/** Where the AI backends keep their logins on this machine. An agent sees its own; a repository's command needs none. */
export const backendLogins = (app: Pick<App, "config">) =>
  [...[...acpCatalog, ...accountOnlyCatalog].map(catalogProfile), ...app.config.agents.profiles].flatMap(p => backendState(p, app.config.agents.profiles).loginState);

/** The folders spaces are linked to on this machine. Those omem keeps are in its data directory, which is hidden as a whole. */
async function linkedFolders(app: App) {
  const data = canonical(app.home);
  const rows = await all<{ root_path: string }>(app.db, "select distinct root_path from spaces where root_path is not null");
  return rows.filter(r => existsSync(r.root_path)).map(r => canonical(r.root_path)).filter(path => !under(path, data));
}

/** In a member's own account sandbox too, a delegation that stays in the sandbox sees a repository only through its worktrees. */
export async function hideLinkedFolders(app: App, runId: string | null, profile: AgentProfile): Promise<AgentProfile> {
  const account = accountOf(profile);
  return account && await delegationInSandbox(app, runId) ? { ...profile, ownAccount: { ...account, hide: [...account.hide, ...await linkedFolders(app)] } } as AgentProfile : profile;
}

/** The command executor shares the run's final workspace, including its approved folders. */
export function ownCommandWorkspace(box: OwnSandbox): WorkspaceMounts {
  const work = box.plan.work;
  // The plan has already applied grants under the workspace's read-only and hidden paths.
  // Keep their records for revalidation without reintroducing any filtered write mounts.
  return { ...work, ro: [...work.ro], rw: [...work.rw], grants: box.grants };
}

/** What a run's HOME is kept with, in its opening note. */
const keptLabel: Record<string, string> = { thread: "本会话", code: "这次交办", item: "这件事项" };

export async function ownRun(app: App, profile: AgentProfile, cwd: string, readOnly: boolean, runId?: string | null, context: MountContext = {}): Promise<{ box?: OwnSandbox; note?: string; reason?: "excluded" | "unavailable" }> {
  const settings = app.config.agents.ownSandbox;
  const local = isLocalBackend(profile);
  // A delegation that stays in the sandbox gets a box whatever the owner chose for his own runs.
  const stays = await delegationInSandbox(app, runId);
  if (settings.mode === "off" && !stays && !context.observationOnly || accountOf(profile)) return {};
  if (!local) return { note: "云端或其他设备上的运行不在这台的沙箱里" };
  // null keeps guest and lending isolation independent of the owner’s rollout filter.
  const note = sandboxExclusion(settings, context.kind);
  if (note) return { note, reason: "excluded" };
  // A lent command has its own declaration even if its credential kind is also a backend id.
  const state = backendState(context.credentialState === undefined ? profile : undefined, app.config.agents.profiles);
  if (process.platform === "linux")
    checkBackendCommandState(profile.id, homedir(), state.loginState);
  const support = sandboxSupport();
  if (!support.ok || stays && !support.bwrap) {
    const note = "这台机器不能隔离本次运行：" + (support.reason ?? "没有 bubblewrap");
    if (settings.mode === "require") throw new Error(note);
    return { note, reason: "unavailable" };
  }
  const box = await planRun(app, profile, cwd, readOnly, runId, context, settings, state);
  const user = context.userId ?? await runUser(app, runId ?? null);
  // A lent login, a guest's turn, a shadow, a call that is no run: programs write caches and logs into HOME all the
  // same, and fail on a read-only one. They get a layer like everyone, dropped at the end instead of kept with the session.
  const passing = !!(context.credentialState || context.restricted);
  const kept = !passing && !context.keepNothing && runId && await one(app.db, "select 1 from runs where id=?", runId) ? await keptFor(app, runId, user) : undefined;
  const store = homeStore(box.data, box.home, JSON.stringify(kept ?? [user]));
  const overlay = overlaySupport(store);
  box.onSandboxStatus = text => dbLater(async () => { if (runId) await addRunEvent(app, runId, "status", { text }); else console.warn(text); });
  if (!passing && !context.repositoryCommand) box.dataView = await sandboxData(app, user);
  if (overlay.ok) box.homeStore = kept ? store : throwawayStore(store);
  // A read-only workspace is bound read-only over HOME's layer too (openHomeLayer leaves out what the plan
  // mounts), and a backend with a sandbox of its own (Codex-based ones) then fails every command creating
  // its mount points there (.git, .codex): a throwaway layer on the workspace alone, with or without HOME's.
  const dir = canonical(cwd), covers = (p: string) => dir === p || under(dir, p);
  const layered = box.plan.ro.some(covers) && !box.plan.rw.some(covers) && !box.plan.hide.includes(dir)
    && !!statSync(dir, { throwIfNoEntry: false })?.isDirectory() && !homeSubmounts(dir).length && overlay.ok;
  if (layered) {
    box.workLayer = dir;
    // An overlay's upper and work dirs must be outside its lower. Otherwise keep the in-memory layer.
    if (overlay.privateWork && box.homeStore && !under(canonical(box.homeStore.root), dir)) box.homeStore.privateWork = true;
  }
  const split = overlay.ok && splitHomeNote(box.home, [...box.plan.hide, ...(box.masked ?? [])]);
  return { box, note: (overlay.ok ? (kept ? `HOME 里写的东西只留在${keptLabel[kept[1]] ?? "本次运行"}，清理后丢弃。` : "HOME 里写的东西本轮结束即丢。") + (split || "") : "HOME 只读：" + overlay.reason + "。") + "在 omem 沙箱里。可写：" + [...box.plan.rw.map(p => shortPath(p, box.home)), "/tmp（本轮临时目录）"].join("、") + "。"
    + (layered ? "工作目录只读：临时改动不写回原目录，结束后丢弃。" : "")
    + (box.grantMissing?.length ? `本轮跳过这台机器上不存在的授权路径。${box.grantMissing.map(p => shortPath(p, box.home)).join("、")}。` : "") };
}

export function sandboxExecutable(profile: AgentProfile) {
  return profile.transport === "doubao-cli" ? doubaoExecutable(profile) : profile.command;
}

async function planRun(app: App, profile: AgentProfile | undefined, cwd: string, readOnly: boolean, runId: string | null | undefined, context: MountContext, settings: App["config"]["agents"]["ownSandbox"], stateLayout = backendState(profile, app.config.agents.profiles)): Promise<OwnSandbox> {
  const home = canonical(homedir());
  const data = canonical(app.home);
  const { dirs, existing, mounts } = stateLayout;
  // A single command on a lent login has its own scratch directory. Neither the
  // holder's regular grants nor the requesting run's workspace belong to it.
  const lent = context.credentialState !== undefined;
  const commandOnly = lent || context.repositoryCommand;
  const stays = commandOnly || await delegationInSandbox(app, runId);
  // Sharing the local backend does not share the owner's writable folders or personal skills.
  const grantee = context.restricted || lent ? undefined : context.userId ?? await runUser(app, runId ?? null);
  const personal = grantee === OWNER;
  const config = normalizeSandbox(stays || !personal ? { ...settings, writable: [] } : settings, home, data);
  const declared = await credentialStatePaths(app);
  // The existing lending executor works in a host-created empty directory and receives only this declaration.
  const grantDirs = (context.credentialState?.state ?? []).map(rel => canonical(join(home, rel))).filter(path => declared.includes(path));
  // Not covered either: on HOME's layer a cover is an empty file, which the command takes for a login.
  const absent: string[] = [];
  const grantFiles = (context.credentialState?.stateFiles ?? []).flatMap(rel => {
    const path = join(home, rel);
    if (canonical(path) !== path) throw new Error("凭据状态文件不能通过符号链接挂载");
    if (!declared.includes(path)) return [];
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) { absent.push(path); return []; } // Optional login: never mkdir it or grant its parent.
    if (!info.isFile()) throw new Error("凭据状态文件需要普通文件");
    return [path];
  });
  const grant = [...grantDirs, ...grantFiles];
  const state = [...dirs, ...grantDirs];
  const env = { ...process.env, ...profile?.env, ...context.env };
  const login = normalizeSandbox({ ...settings, writable: [], hidden: [...(settings.loginPaths ?? defaultLoginPaths),
    ...environmentLoginPaths(env)] }, home, data).hidden;
  const backends = commandOnly ? [...new Set(backendLogins(app).map(canonical))] : [];
  // The CLI and an AI backend may share a state root. A declared child is mounted
  // over an empty parent, so the rest of the backend's files never come with it.
  const parents = backends.filter(path => !grant.includes(path) && grant.some(p => under(p, path)));
  const inPrivateParent = (path: string) => parents.some(parent => under(path, parent)) && !grant.some(root => under(path, root));
  const masked = credentialMaskPlan({ login: [...login, ...backends.filter(p => !parents.includes(p))], declared, granted: [...grant, ...absent], unique: true });
  const checked = normalizeSandbox({ ...config, writable: state }, home, data);
  for (const dir of checked.writable) checkStateDirectory(dir);
  // A keyed Codex / Claude Code points its config directory into the data directory, which the
  // sandbox hides: opened writable as the backend's state, like the run's own scratch folder.
  const keyed = !lent && profile && keyedHome(profile);
  if (keyed) { mkdirSync(keyed.dir, { recursive: true }); checked.writable.push(canonical(keyed.dir)); }
  for (const file of existing) {
    if (!statSync(file).isFile()) throw new Error("沙箱状态文件需要普通文件：" + file);
  }
  // The skill folders for the backend's own skill loading: not while the skills module is off (its catalog is closed).
  const machineSkills = !commandOnly && personal && moduleEnabled("skills")
    ? [join(data, "library", "_skills"), join(data, "agent-skills", "hubs")] : [];
  if (machineSkills.length) {
    const ownSkills = personalSkillsDir(app, OWNER);
    if (existsSync(ownSkills)) machineSkills.push(ownSkills);
  }
  // A member account's install mount (the Doubao CLI's app folder) lies in the backend's own state
  // here, which it writes (its runtime lock): only the executable's folder stays read-only (ownMounts).
  const runtime = [join(data, "bin"), ...machineSkills, omemInstallDir(), dirname(dirname(process.execPath)), ...(context.scriptRoots ?? []),
    ...mounts.map(p => canonical(expandPath(p))).filter(p => !checked.writable.some(dir => under(p, dir)))].map(canonical);
  const isolatedNetwork = context.observationOnly || !!profile && egressRequested(app.config, profile, true);
  const dependencies = join(omemInstallDir(), "node_modules");
  if (isolatedNetwork && existsSync(dependencies)) runtime.push(canonical(dependencies));
  // Do not resolve a granted file's pathname a second time: launch pins this exact source.
  const stateFiles = [...new Set([...normalizeSandbox({ ...settings, writable: existing }, home, data).writable, ...grantFiles])];
  const workspaceRun = lent || context.sessionCleanup ? undefined : runId;
  const box = { home, data, masked, isolatedNetwork, state: checked.writable, stateFiles, ...(stays && { linkedFolders: [...await linkedFolders(app), ...parents] }),
    ...(grantFiles.length ? { credentialFiles: grantFiles } : {}), writable: config.writable, hidden: config.hidden, runtime: runtime.filter(p => !inPrivateParent(p)),
    artifactDir: workspaceRun ? join(data, "artifacts", "inbox", workspaceRun) : undefined,
    runDir: workspaceRun ? join(canonical(app.runsDir), workspaceRun, "scratch") : undefined,
    readOnly, snapshot: workspaceRun ? join(canonical(app.runsDir), workspaceRun, "snap") : undefined,
    secretEnv: sandboxSecretEnv(app) };
  const dir = canonical(cwd);
  if (dir !== data && under(dir, data) && !["library", "workspaces", "runs", "repos"].some(d => dir.startsWith(join(data, d) + "/")))
    throw new Error("工作目录位于 omem 私有数据内，不能挂回沙箱");
  if (!readOnly && ([home, data, "/tmp"].some(p => under(p, dir)) || dir === "/"))
    throw new Error("工作目录范围太大，不能在本人沙箱中授予写权限");
  const exe = profile && sandboxExecutable(profile);
  let program = exe ? resolveCommand(exe, withAgentPath({ ...process.env, ...profile?.env, ...context.env })) : null;
  // Binding the program's entire installation here would undo the empty parent.
  if (program && parents.length && inPrivateParent(canonical(program.file))) {
    box.runtime.push(...new Set([program.file, canonical(program.file)]));
    program = null;
  }
  // Card-approved mounts for this user/space (sandbox-grants.ts): re-checked against the login layout now.
  // The synthetic "example" run of the status page must not count hits.
  // A restricted run (a guest's turn, a shadow, a read-only investigation) gets none: the owner approved them for ordinary runs.
  const grants = grantee === undefined ? { ro: [], rw: [], missing: [], grants: [], skipped: [] } : await applyGrants(app, { userId: grantee, spaceId: context.spaceId ?? null,
    home, masked });
  const workspace = lent ? undefined : await context.workspace?.(readOnly);
  const planned = ownMounts({ ...box, grantRo: grants.ro, grantRw: grants.rw }, dir, workspace, context.inbox, program);
  const minimalPlan = grants.grants.length || box.writable.length
    ? ownMounts({ ...box, writable: [] }, dir, workspace, context.inbox, program) : undefined;
  return { ...box, grantRo: grants.ro, grantRw: grants.rw, grants: grants.grants, grantMissing: grants.missing, plan: planned, minimalPlan };
}

export async function sandboxStatus(app: App, config = app.config) {
  const home = canonical(homedir()), data = canonical(app.home);
  const sample = join(data, "workspaces", "example", "1");
  const profiles = allProfiles(config).filter(isLocalBackend);
  const backends = profiles.map(p => {
    const state = backendState(p, config.agents.profiles);
    return { id: p.id, state: [...state.dirs, ...state.existing] };
  });
  const example = backends.find(p => p.state.length) ?? backends[0];
  // The sandbox's path rules are POSIX. Where paths are not (Windows), no run can enter it and there is no example to work out.
  const writable = sep === "/" ? [...(await planRun(app, profiles.find(p => p.id === example?.id), sample, false, "example",
    { inbox: join(data, "artifacts", "inbox", "example") }, { mode: "off", writable: [], hidden: [] })).plan.rw, "/tmp"] : [];
  const fullAccessGrants = {
    roles: listRoleStates(app).filter(r => r.overlay.fullAccess).map(r => ({ id: r.name, name: r.description })),
    profiles: listAgentSpecs(app, { includeDrafts: true }).filter(p => p.fullAccess).map(p => ({ id: p.name, name: p.name })),
    rules: await all<{ id: string; name: string }>(app.db, `select id,name from rules indexed by rules_full_access
      where instr(json(actions), '"fullAccess":true') > 0 order by id`),
  };
  const store = homeStore(data, home, "owner");
  return { ...config.agents.ownSandbox, runKinds: [...registeredRunKinds()], home, overlay: overlaySupport(store), layers: await homeLayers(store), fullAccessGrants, fullAccess: config.agents.fullAccess, support: sandboxSupport(), backends,
    grants: await grantCount(app),
    defaults: { exampleBackend: example?.id, writable, hidden: [data, ...await credentialStatePaths(app)], loginPaths: defaultLoginPaths },
    visibility: "默认遮住常用登录文件和凭据插件的状态目录，其他 HOME 文件的写入由本机写时复制能力决定，额外隐藏目录可加到 hidden。成员自有账号另行隔离，云端和其他设备不在这台的沙箱里。",
    warning: config.agents.fullAccess === "all" ? "没进沙箱的运行不受任何限制（指后端的沙箱和审批）。omem 工具授权与命令垫片照常检查。" : undefined };
}
