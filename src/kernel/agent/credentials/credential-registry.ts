import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import { z } from "zod";
import type { CredentialDownload, CredentialDef, CredentialContext, CredentialCommand, CredentialOutcome } from "../../../../packages/plugin-sdk/credential.ts";
import type { LoanCapability } from "../../modules/plugins/loans/schema.ts";
import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError, untilAbort } from "../../../core/util.ts";
import { canonical, normalizeSandbox, under } from "../sandbox/own-sandbox.ts";
import { validDownloadEnv } from "../sandbox/package-env.ts";
import { setBackendStateCheck } from "../sandbox/sandbox.ts";
import { commandNameSchema, configuredCommandsForHome, loginEnvSchema } from "../../base/protected-commands.ts";

export type { CredentialDef, CredentialContext, CredentialCommand, CredentialOutcome };
const ID = /^[a-z][a-z0-9-]{0,31}$/;
const registry = new Map<string, CredentialMethod>();
export type CredentialMethod = Omit<CredentialDef, "provides"> & {
  plugin: string; kind: string; loanCapabilities?: LoanCapability[];
  provides: CredentialDef["provides"] & { backends: string[]; commands: CredentialCommand[] };
  settings(): Record<string, string | number | boolean | string[]> | Promise<Record<string, string | number | boolean | string[]>>;
  /** One person's own values of the plugin's settings (plugin settings are kept per person). */
  userSettings(userId: string): Record<string, string | number | boolean | string[]> | Promise<Record<string, string | number | boolean | string[]>>;
  signal: AbortSignal;
};
/** Stop timed work when the plugin unloads. A host-side preparation step
 * can restart the timer for the actual callback with the same abort signal. */
export async function timed<T>(m: CredentialMethod, ms: number, work: (signal: AbortSignal, next: (limit: number) => void) => Promise<T>) {
  const ctrl = new AbortController();
  const expire = () => ctrl.abort(new DOMException("凭据操作超时", "TimeoutError"));
  let timer = setTimeout(expire, ms);
  const signal = AbortSignal.any([m.signal, ctrl.signal]);
  const next = (limit: number) => {
    signal.throwIfAborted();
    clearTimeout(timer);
    timer = setTimeout(expire, limit);
  };
  try { return await untilAbort(signal, () => work(signal, next)); }
  finally { clearTimeout(timer); ctrl.abort(); }
}

const match = z.object({ subcommand: z.array(z.string().min(1)).min(1).optional(),
  args: z.array(z.string()).optional(), options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional() }).strict();
/** `credential`: the missing login is another credential of the same plugin (checked when a failure names it). */
const otherLogin = z.string().regex(ID).optional();
const outcome = z.union([
  z.object({ json: z.string().startsWith("$."), equals: z.union([z.string(), z.number(), z.boolean(), z.null()]), credential: otherLogin }).strict(),
  z.object({ json: z.string().startsWith("$."), present: z.literal(true), credential: otherLogin }).strict(),
  z.object({ json: z.string().startsWith("$."), contains: z.string().min(4).max(200), credential: otherLogin }).strict(),
]);
const hostPattern = (message: string) => z.string().max(253).regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i, message);
const installer = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  install: z.custom<NonNullable<CredentialDef["provides"]["codingTools"]>[number]["install"]>(v => typeof v === "function"),
}).strict();
const versionedInstaller = installer.extend({
  version: z.string().regex(/^\d{1,5}(?:\.\d{1,5}){0,3}$/),
  uses: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*(?: [a-zA-Z0-9_.+-]+)*$/).max(160)).max(64).optional(),
});
// The plugin may name a tool path selector, never change PATH, loader variables, or the value.
const pathEnv = z.string().regex(/^[A-Z][A-Z0-9_]{1,47}_(?:CLI|TOOL|PACK)_(?:PATH|BINARY)$/);
const providesSchema = z.object({
  commandModules: z.array(versionedInstaller).max(20).refine(entries => new Set(entries.map(t => t.name)).size === entries.length, "模块不能重复声明").optional(),
  commandTool: versionedInstaller.extend({ pathEnv: pathEnv.optional() }).optional(),
  commandRuntimes: z.array(versionedInstaller.extend({ pathEnv })).max(20)
    .refine(entries => new Set(entries.map(t => t.name)).size === entries.length, "子程序不能重复声明").optional(),
  codingTools: z.array(installer).max(20).refine(entries => new Set(entries.map(t => t.name)).size === entries.length, "工具不能重复声明").optional(),
  browser: z.object({
    origin: z.string().url().refine(value => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.protocol === "https:" && !url.port && url.origin === value && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname);
    }, "浏览器登录需要固定的 HTTPS 源"),
    session: z.custom<NonNullable<CredentialDef["provides"]["browser"]>["session"]>(v => typeof v === "function"),
    prepareLogin: z.custom<NonNullable<CredentialDef["provides"]["browser"]>["prepareLogin"]>(v => typeof v === "function").optional(),
  }).strict().optional(),
  downloads: z.array(z.object({
    origin: z.string().url().refine(value => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value;
    }, "下载源需要固定的 HTTPS 源"),
    env: z.record(z.string().min(1).max(64), z.string().max(1024)).refine(validDownloadEnv, "下载源需要受支持的客户端变量和 {url}"),
    accepts: z.custom<CredentialDownload["accepts"]>(v => typeof v === "function"),
    index: z.object({
      accepts: z.custom<NonNullable<CredentialDownload["index"]>["accepts"]>(v => typeof v === "function"),
      rewrite: z.custom<NonNullable<CredentialDownload["index"]>["rewrite"]>(v => typeof v === "function"),
    }).strict().optional(),
    authorization: z.custom<CredentialDownload["authorization"]>(v => typeof v === "function"),
  }).strict()).max(16).optional(),
  backends: z.array(z.string().min(1).max(100)).max(32).default([]),
  commands: z.array(z.object({
    name: commandNameSchema,
    subcommand: z.array(z.string().min(1).max(100)).min(1).max(8).optional(),
    lead: z.array(z.string().max(100).regex(/^--?\w[\w-]*(?:\.[\w-]+)*=?$/, "全局选项要以 - 开头，带值的在末尾加 =")).max(128)
      .refine(list => new Set(list.map(name => name.replace(/=$/, ""))).size === list.length, "全局选项不能重复声明").optional(),
    hosts: z.array(hostPattern("Git 主机写成 git.example.com 或 *.example.com")).min(1).max(16).optional(),
    install: z.array(z.string().min(1).max(1024)).max(32).default([]),
    state: z.array(z.string().min(1).max(1024)).max(32).default([]),
    stateFiles: z.array(z.string().min(1).max(1024)).max(32).default([]),
    loginEnv: loginEnvSchema.optional(),
    requiresTool: z.custom<NonNullable<CredentialCommand["requiresTool"]>>(v => typeof v === "function").optional(),
    memberInstallView: z.custom<NonNullable<CredentialCommand["memberInstallView"]>>(v => typeof v === "function").optional(),
    ownerCommandEnv: z.custom<NonNullable<CredentialCommand["ownerCommandEnv"]>>(v => typeof v === "function").optional(),
    memberCommandEnv: z.custom<NonNullable<CredentialCommand["memberCommandEnv"]>>(v => typeof v === "function").optional(),
    strictDescribe: z.literal(true).optional(),
    describe: z.custom<NonNullable<CredentialCommand["describe"]>>(v => typeof v === "function").optional(),
    judge: z.custom<NonNullable<CredentialCommand["judge"]>>(v => typeof v === "function").optional(),
    readOnly: z.array(match).max(256).optional(),
    inputs: z.custom<NonNullable<CredentialCommand["inputs"]>>(v => typeof v === "function").optional(),
    queries: z.custom<NonNullable<CredentialCommand["queries"]>>(v => typeof v === "function").optional(),
    replay: z.object({
      ignoreOptions: z.array(z.string().regex(/^--?[\w][\w-]*$/).max(100)).max(128).optional(),
      live: z.array(z.object({ match, days: z.number().positive().finite() }).strict()).max(128).optional(),
    }).strict().optional(),
    readOnlyCall: z.custom<NonNullable<CredentialCommand["readOnlyCall"]>>(v => typeof v === "function").optional(),
    resource: z.array(z.object({ match, key: z.string().min(1).max(1024) }).strict()).max(64).optional(),
    outcome: z.custom<NonNullable<CredentialCommand["outcome"]>>(v => typeof v === "function").optional(),
    outcomes: z.object({ unauthenticated: z.array(outcome).optional(), expired: z.array(outcome).optional(),
      denied: z.array(outcome.refine(o => !o.credential, "只有 unauthenticated 和 expired 可以指向另一个凭据")).optional(), applyUrl: z.union([z.string().startsWith("$."), z.array(z.string().startsWith("$.")).min(1).max(8)]).optional(),
      applyHosts: z.array(hostPattern("申请链接的域名写成 example.com 或 *.example.com")).min(1).max(16).optional() }).strict().optional(),
  }).strict().refine(cmd => !cmd.strictDescribe || !!cmd.describe, "严格判定需要 describe 回调")).max(128).default([]),
}).strict();
/** A command's login state, folders and files: what is masked, mounted and cleared as its login. */
export const commandStateRels = (c: Pick<CredentialCommand, "state" | "stateFiles">) => [...(c.state ?? []), ...(c.stateFiles ?? [])];

/** Declarations use the same canonical path restrictions as the machine-login sandbox. */
function stateRel(path: string) {
  if (isAbsolute(path) || win32.isAbsolute(path) || path.includes("\\") || path.split("/").includes("..") || /[\x00-\x1f]/.test(path) || !path || path === "." || path.startsWith("~"))
    throw new Error("凭据状态目录必须相对 HOME，不能有 ..、反斜线或控制字符");
  return path;
}
/**
 * Everyday tool caches. A sandbox writes them into its HOME layer; a login path declared over one of them
 * would hide the cache from every run, so declarations may not cover these.
 */
const cachePaths = [".cache", ".npm", ".local/share/pnpm/store"];
function containsDirectory(parent: string, child: string) {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}
export function declaredPaths(app: App, commands: CredentialCommand[]) {
  const home = process.platform === "win32" ? homedir() : canonical(homedir());
  const state = commands.flatMap(c => commandStateRels(c).map(p => join(home, stateRel(p))));
  const caches = cachePaths.map(rel => join(home, rel));
  for (const path of state) {
    const login = canonical(path);
    if (caches.some(cache => containsDirectory(path, cache) || containsDirectory(login, canonical(cache)))) throw new Error("登录路径不能覆盖缓存目录：" + path);
  }
  // Windows starts no sandbox. The POSIX mount checks below would reject every path there.
  if (process.platform === "win32") {
    const install = commands.flatMap(c => c.install ?? []).map(p => {
      if (p.split("/").includes("..")) throw new Error("安装目录不能包含 ..");
      if (!(isAbsolute(p) || p.startsWith("~/"))) throw new Error("凭据安装目录需要绝对路径或 ~/ 开头");
      return { declared: p, path: p.startsWith("~/") ? join(home, p.slice(2)) : p };
    });
    return { state, install };
  }
  const data = canonical(app.home);
  const writable = normalizeSandbox({ mode: "off", writable: state, hidden: [] }, home, data).writable;
  if (writable.some(p => !under(p, home))) throw new Error("凭据状态目录必须位于 HOME 内");
  const install = commands.flatMap(c => c.install ?? []).map(p => {
    if (p.split("/").includes("..")) throw new Error("安装目录不能包含 ..");
    if (!(isAbsolute(p) || p.startsWith("~/"))) throw new Error("凭据安装目录需要绝对路径或 ~/ 开头");
    const path = canonical(p.startsWith("~/") ? join(home, p.slice(2)) : p);
    if (p.startsWith("~/") && !under(path, home)) throw new Error("HOME 中的安装目录不能指向 HOME 外");
    normalizeSandbox({ mode: "off", writable: [], hidden: [path] }, home, data);
    if (under(path, data)) throw new Error("凭据安装目录不能位于 omem 数据目录");
    return { declared: p, path };
  });
  return { state: writable, install };
}

/** Owner declarations protect commands without creating a credential provider or lending login. */
export function commandDeclarations(configured: CredentialCommand[] = []): CredentialCommand[] {
  return [...credentialMethods().flatMap(method => method.provides.commands), ...configured];
}

/**
 * The commands the gate protects, plugins' and the owner's, as a run is told about them: a name declared
 * only for some subcommands (a plugin's remote `git`) shows those, since the rest of it runs as usual.
 */
export function protectedCommandLabels(configured: CredentialCommand[] = [], visible?: (command: CredentialCommand) => boolean): string[] {
  const subs = new Map<string, Set<string> | null>();
  for (const c of commandDeclarations(configured)) {
    if (visible && !visible(c)) continue;
    const known = subs.get(c.name);
    if (known === null) continue;
    if (!c.subcommand?.length) { subs.set(c.name, null); continue; }
    subs.set(c.name, (known ?? new Set()).add(c.subcommand.join(" ")));
  }
  return [...subs].map(([name, only]) => only ? `${name} 的 ${[...only].join("、")}` : name);
}

/** The backend starts its own tools in the same mount namespace. Check only when starting a sandbox. */
export function checkBackendCommandState(backend: string, home: string, backendPaths: string[]) {
  const paths = [...new Set(backendPaths.map(canonical))];
  for (const command of commandDeclarations(configuredCommandsForHome(home))) {
    for (const rel of commandStateRels(command)) {
      const login = canonical(join(home, rel));
      const conflict = paths.find(path => under(path, login) || under(login, path));
      if (conflict) throw new Error(
        `后端 ${backend} 的状态路径 ${conflict} 与命令 ${command.name} 的登录路径 ~/${rel} 重合。后端和工具共用文件视图，已拒绝启动沙箱。请为后端和命令分别供给独立凭据并分开目录，或改用其他后端。`,
      );
    }
  }
}

setBackendStateCheck(checkBackendCommandState);

export const defaultSharingScope = (id: string) => id === OWNER ? "all" : "self";

type Values = Record<string, string | number | boolean | string[]>;
export async function registerCredential(plugin: string, def: CredentialDef, settings: () => Values | Promise<Values> = () => ({}), app?: App, userSettings: (userId: string) => Values | Promise<Values> = async (userId) => (userId === OWNER ? await settings() : {}), loanCapabilities?: LoanCapability[]) {
  if (!ID.test(def.id) || !def.name?.trim() || typeof def.login !== "function") throw new Error("凭据需要有效的 id、name 和 login");
  for (const name of ["ownerLogin", "refresh", "check", "logout", "provide", "precheck"] as const)
    if (def[name] !== undefined && typeof def[name] !== "function") throw new Error(`凭据 ${name} 需要回调函数`);
  if (def.modelSource) {
    const m = def.modelSource;
    if (!ID.test(m.id) || !m.name?.trim() || !ID.test(m.runtimes?.codex) || !ID.test(m.runtimes?.claude) || m.runtimes.codex === m.runtimes.claude ||
        typeof m.catalog !== "function" || typeof m.forward !== "function" || credentialMethods().some(c => c.plugin === plugin && c.modelSource?.id === m.id))
      throw new Error("模型来源声明无效或重复");
  }
  const provides = providesSchema.parse(def.provides);
  if (provides.downloads?.length) {
    const claimed = new Set(credentialMethods().flatMap(m => m.provides.downloads?.flatMap(d => Object.keys(d.env)) ?? []));
    for (const source of provides.downloads) for (const key of Object.keys(source.env)) {
      if (claimed.has(key)) throw new Error("下载源重复设置客户端变量：" + key);
      claimed.add(key);
    }
  }
  for (const [i, c] of provides.commands.entries()) {
    for (const p of [...c.state, ...c.stateFiles]) stateRel(p);
    // Zod objects enumerate fields in schema order. Outcome precedence belongs to the declaration.
    if (c.outcomes) {
      const validated = c.outcomes;
      const keys = Object.keys(def.provides.commands![i]!.outcomes!) as (keyof typeof validated)[];
      c.outcomes = Object.fromEntries(keys.map(key => [key, validated[key]]));
    }
  }
  const kind = `${plugin}:${def.id}`;
  if (registry.has(kind)) throw new Error("凭据重复注册：" + kind);
  const lifetime = new AbortController();
  const m = { ...def, provides, kind, plugin, loanCapabilities, settings, userSettings, signal: lifetime.signal };
  if (app) {
    declaredPaths(app, m.provides.commands);
    await run(app.db, "insert into credential_kinds(kind,plugin,declaration) values(?,?,?) on conflict(kind) do update set declaration=excluded.declaration",
      kind, plugin, JSON.stringify({ id: def.id, name: def.name, describe: def.describe, required: !!def.required, provides }));
    await run(app.db, "delete from kv where key=?", RETIRED + plugin);
    // Registered again (new code, trust given again): the owner's last check is stale, check on the next tick.
    await run(app.db, `insert into credential_holds(user_id,kind,sharing) values(?,?,?)
      on conflict(user_id,kind) do update set check_day=''`, OWNER, kind, JSON.stringify({ scope: defaultSharingScope(OWNER), members: [] }));
  }
  registry.set(kind, m);
  return () => { lifetime.abort(); if (registry.get(kind) === m) registry.delete(kind); };
}
export const credentialMethods = () => [...registry.values()];

const RETIRED = "credential-retired:";
/**
 * The owner removed a plugin (uninstalled it or dropped its link): the login paths its credentials
 * declared before stop being held hidden. Registering one of its credentials again takes this back.
 */
export async function retireCredentialPlugin(app: App, plugin: string) {
  await run(app.db, "delete from kv where key=?", RETIRED + plugin);
  await run(app.db, "insert into kv(key,value) values(?,?)", RETIRED + plugin, new Date().toISOString());
}

/**
 * The commands of credential kinds a plugin registered before but that are not registered now: its code
 * failed to load after a change, waits for trust again, or the plugin is turned off. Their login paths
 * stay hidden from sandboxes, so a plugin that broke does not hand its holder's login to every run
 * (the gate that lent it is gone with the plugin). Only the login paths are kept; a plugin the owner
 * removed is let go (retireCredentialPlugin).
 */
export async function rememberedCredentialCommands(app: App): Promise<CredentialCommand[]> {
  const retired = new Set((await all<{ key: string }>(app.db, "select key from kv where key like ?", RETIRED + "%")).map(r => r.key.slice(RETIRED.length)));
  const out: CredentialCommand[] = [];
  for (const row of await all<{ kind: string; plugin: string; declaration: string }>(app.db, "select kind,plugin,declaration from credential_kinds")) {
    if (registry.has(row.kind) || retired.has(row.plugin)) continue;
    let commands: unknown;
    try { commands = (JSON.parse(row.declaration) as { provides?: { commands?: unknown } }).provides?.commands; } catch { continue; }
    if (!Array.isArray(commands)) continue;
    for (const c of commands as Partial<CredentialCommand>[]) {
      const strings = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      const command = { name: String(c?.name ?? ""), state: strings(c?.state), stateFiles: strings(c?.stateFiles), install: [] } as CredentialCommand;
      if (!command.state!.length && !command.stateFiles!.length) continue;
      try { declaredPaths(app, [command]); } catch { continue; }
      out.push(command);
    }
  }
  return out;
}
export const credentialMethod = (kind: string) => registry.get(kind) ?? null;
export const credentialKindsForBackend = (backend: string) => credentialMethods().filter(m => m.provides.backends.includes(backend));
export function requireCredential(kind: string) {
  const m = credentialMethod(kind);
  if (!m) throw new HttpError(404, "凭据不可用：插件未启用或未信任，请在插件设置中选择在 omem 里运行");
  return m;
}

export function credentialInstallDirs(app: App) {
  return [...new Set(credentialMethods().flatMap(m => declaredPaths(app, m.provides.commands).install.map(d => d.path)).filter(path => statSync(path, { throwIfNoEntry: false })?.isDirectory()))];
}
export async function credentialStatePaths(app: App) {
  return declaredPaths(app, [...commandDeclarations(app.config.security.protectedCommands), ...await rememberedCredentialCommands(app)]).state;
}
/** Every declared login path, folders and files, relative to HOME. */
export async function credentialStateRels(app: App) {
  const { dirs, files } = await credentialStateLayout(app);
  return [...new Set([...dirs, ...files])];
}
/** The declared login folders and login files apart: a member's account HOME gets the folders made, and only the files' folders. */
export async function credentialStateLayout(app: App) {
  await credentialStatePaths(app);
  const commands = [...commandDeclarations(app.config.security.protectedCommands), ...await rememberedCredentialCommands(app)];
  return { dirs: [...new Set(commands.flatMap(c => c.state ?? []))], files: [...new Set(commands.flatMap(c => c.stateFiles ?? []))] };
}
