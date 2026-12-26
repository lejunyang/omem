import { seqSome } from "../../../core/seq.ts";
import { disabledPluginModule, pluginSpecSource } from "../../agent/plugin-specs.ts";
import { modules, onModuleSync } from "../sync.ts";
import { describeTelemetry, telemetrySubscriptions } from "./telemetry/telemetry.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { hostProgram } from "../../agent/commands/program-path.ts";
import { authFetch, loginProvider, registerLoginProvider } from "../../identity/connections/providers.ts";
import { registerAuthenticator } from "../../identity/login/authenticators.ts";
import { registerAgentLogin } from "../../agent/accounts/agent-logins.ts";
import { registerCredential } from "../../agent/credentials/credential-registry.ts";
import { loginEnvSchema } from "../../base/protected-commands.ts";
import { pluginLogins } from "../../agent/credentials/credential-hooks.ts";
import { accountCatalog, declarePluginBackends, registerPluginBackends } from "../../agent/backends/catalog.ts";
import { replaceSubscriptions } from "./hooks/event-store.ts";
import { registerProcessHooks, rememberGateScopes, stopDeviceProviders, subscriptions } from "./hooks/process-hooks.ts";
import { registerFeatures } from "../../identity/features.ts";
import { appConfig } from "../../identity/login/apps.ts";
import { listConnections } from "../../identity/vault.ts";
import { noteSharedUse, sharedConnectionOwner } from "../../identity/connections/connection-sharing.ts";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { saveConfig } from "../../../core/config.ts";
import { run } from "../../../core/db.ts";
import { OWNER } from "../../../core/users.ts";
import { asActing } from "../../../loops/rules/acting.ts";
import { HttpError } from "../../../core/util.ts";
import { setPluginSpecSource } from "../../agent/prompt/specs.ts";
import { CORE_TOOLS, TOOL_GROUPS } from "../../../agents/tool-help.ts";
import { registerTool, saveSourceFor, unregisterTools, watchesFor } from "../../../agents/tools.ts";
import type { ToolContext } from "../../tools/context.ts";
import { platformList, registerPlatform } from "./catalog/platforms.ts";
import { pluginObjectKinds, registerObject, withObjectActions } from "./catalog/objects.ts";
import { describeHooks, registerHook } from "./hooks/hooks.ts";
import { htmlToMarkdown } from "../../../context/sources/html.ts";
import { blockTool, materialSpaceScope, pluginContext, type PluginEnv } from "./catalog/blocks.ts";
import { ensureService, stopPluginServices } from "./services/services.ts";
import { ownerSettings, pluginSettings, savePluginSettings } from "./settings.ts";
import { acceptCredentialDeclarations, checkTelemetryTrust, codeHash, setTrust, setTrustPermanent, trustMode, trustPermanent, trustState, type RunMode } from "./trust.ts";
import { startSandbox } from "./services/sandbox.ts";
import { forgetPluginToolCapabilities, setPluginToolCapabilities } from "../../identity/tools.ts"; import { materialWords } from "../../config/materials.ts"; import { pluginWrites } from "./tool-writes.ts";
import { audit } from "../../identity/permissions.ts";
import { importFresh } from "./fresh-import.ts";
import { installInfo } from "./install.ts";
import { broughtBy, seedContributions } from "./catalog/contributions.ts";
import { ensurePluginSpaces, describeSpaces } from "./catalog/spaces.ts";
import { registerPluginChannel } from "./catalog/channels.ts";
import { checkSlot } from "./catalog/slots.ts";
import { readLinks } from "./catalog/links.ts";
import { needConnection, needOutsideAccess } from "../../identity/connections/connect-wait.ts";
import type { AccessNeed, PluginApi, PluginBlock, PluginRegister, PluginSourceInput, PluginTool } from "./types.ts";
import { manifestSchema, type PluginManifest, type LoadedPlugin } from "./manifest.ts";
import { readSpecs, seedSkills } from "./profiles.ts";

export { manifestSchema, type PluginManifest, type LoadedPlugin, PLUGIN_TOOLS } from "./manifest.ts";

const plugins = new Map<string, LoadedPlugin>();

const here = dirname(fileURLToPath(import.meta.url));
/** Standalone builtins live in the package’s plugins/ for both source and compiled runs. */
function packageRoot() {
  for (const c of [resolve(here, "../../../.."), resolve(here, "../../../../..")]) if (existsSync(join(c, "plugins")) && existsSync(join(c, "package.json"))) return c;
  return resolve(here, "../../../..");
}
const built = import.meta.url.endsWith(".js");
export const builtinPluginsDir = () => join(packageRoot(), "plugins");
export const dataPluginsDir = (app: App) => join(app.home, "plugins");

export const listPlugins = () => [...plugins.values()];
export const findPlugin = (id: string) => plugins.get(id) ?? null;
export function getPlugin(id: string) {
  const p = plugins.get(id);
  if (!p) throw new HttpError(404, `没有插件 ${id}`);
  return p;
}

/** Only source-reading tools receive this per-user grant. */
export async function pluginSourceSpaces(app: App, id: string, userId: string): Promise<string[] | undefined> {
  const p = findPlugin(id);
  if (p?.env.sourceSetting) return materialSpaceScope(p.env, await p.env.settings(app, userId));
}

/**
 * A plugin's `whenConnected` tools: for people with a working connection to one of its connectors, or
 * to a platform one of its packs builds on (`providers`: the Figma pack's tools follow `connect-figma`),
 * including one someone shared with them (auth/connection-sharing.ts).
 */
export const connectedTo = (plugin: string, providers: () => string[] = () => []) => async (app: App, userId: string) => {
  const packs = providers();
  const own = await listConnections(app, userId);
  if (own.some((c) => c.status === "active" && (c.provider.startsWith(`${plugin}-`) || packs.includes(c.provider)))) return true;
  return seqSome(packs, async (p) => !own.some((c) => c.provider === p) && !!await sharedConnectionOwner(app, userId, p));
};

/** The ToolContext of a plugin tool's call, narrowed to what server.ts may see. */
async function asPlugin(env: PluginEnv, call: ToolContext) {
  // After act_as in a rule run, plugin code sees the member the run works for (rules/acting.ts).
  const ctx = asActing(call);
  const userId = ctx.userId;
  return {
    ...await pluginContext(ctx.app, env, { userId, spaceId: ctx.spaceId, runId: ctx.runId, actor: ctx.actor, sourceSpaces: ctx.sourceSpaces ?? ctx.spaces }),
    // A connection shared with them is noted on the call, so the audit of a write names its owner too (objects.ts).
    connection: async (provider: string) => (await import("../../identity/connections/connection-sharing.ts")).callConnection(ctx.app, ctx, provider, (use) => noteSharedUse(call, use)),
    saveSource: (input: PluginSourceInput) => saveSourceFor(ctx, input), watches: watchesFor(ctx), needAccess: (need: AccessNeed) => needAccessFor(ctx.app, userId, ctx.actor === "agent" ? ctx.runId : null, need) };
}

/**
 * A plugin tool ran into missing access (PluginContext.needAccess): the person is told, and for what
 * authorizing again fixes, the conversation waits for it (src/kernel/identity/connections/connect-wait.ts).
 */
async function needAccessFor(app: App, userId: string, runId: string | null, need: AccessNeed) {
  if (!need || typeof need.provider !== "string" || !loginProvider(need.provider)) throw new Error(`needAccess：没有这个平台 ${need?.provider}`);
  const reason = String(need.reason ?? "").trim().slice(0, 300) || "这一步缺少权限";
  if (need.link) {
    if (!/^https:\/\//.test(need.link)) throw new Error("needAccess 的 link 要是 https 链接");
    return needOutsideAccess(app, userId, { provider: need.provider, reason, link: need.link.slice(0, 500) });
  }
  const clean = (list: unknown) => Array.isArray(list) ? list.filter((s): s is string => typeof s === "string" && /^[\w:.\-/]{1,80}$/.test(s)).slice(0, 20) : [];
  return needConnection(app, userId, runId, { provider: need.provider, features: clean(need.features), scopes: clean(need.scopes), reason });
}

async function importServer(dir: string, m: PluginManifest, source: LoadedPlugin["source"]): Promise<PluginRegister | null> {
  const id = m.id;
  const file = source === "builtin" ? (built ? join(packageRoot(), "dist", "plugins", id, "server.js") : join(dir, "server.ts")) : serverFile(dir, m);
  if (!file || !existsSync(file)) return null;
  // A changed file must load anew after trust is withdrawn and given again, and so must the files
  // it imports from the plugin's folder (fresh-import.ts); a built-in's are next to its server file.
  const mod = (await importFresh(file, source === "builtin" ? dirname(file) : dir)) as { default?: PluginRegister };
  if (typeof mod.default !== "function") throw new Error(`插件 ${id} 的 server 没有默认导出 register(api)`);
  return mod.default;
}

const SERVER_FILES = ["server.ts", "server.js", "server.mjs"];
/** A data plugin's server file: the one its manifest names, else server.ts / .js / .mjs at the top. */
export const serverFile = (dir: string, m: PluginManifest) => (m.server ? join(dir, m.server) : SERVER_FILES.map((f) => join(dir, f)).find((f) => existsSync(f)));
/** A data plugin brings code when it has a server file or services. */
export const hasCode = (dir: string, m: PluginManifest) => m.backends.length > 0 || m.services.length > 0 || Object.values(m.mcp).some((s) => !!s.command) || !!m.server || SERVER_FILES.some((f) => existsSync(join(dir, f)));

/** Tools and blocks are process-wide (like the host's own tools); register a plugin once. */
async function register(app: App, dir: string, manifest: PluginManifest, source: LoadedPlugin["source"], linked = false): Promise<LoadedPlugin> {
  declarePluginBackends(manifest.id, manifest.name, manifest.backends.map(({env, ...e}) => ({...e, envNames: env})));
  await checkTelemetryTrust(app, manifest.id, manifest.name, manifest.permissions.telemetry);
  const own: LoadedPlugin["tools"] = [];
  const blocks = new Map<string, PluginBlock>();
  for (const st of manifest.streams) if (!manifest.services.some((x) => x.name === st.service)) throw new Error(`流 ${st.name} 用的服务 ${st.service} 没有在 services 里声明`);
  const p: LoadedPlugin = {
    manifest,
    dir,
    source,
    trust: source === "builtin" ? "builtin" : hasCode(dir, manifest) ? trustState(app, manifest.id, dir, linked, manifest.permissions.notify, manifest.permissions.embedder, manifest.backends, manifest.permissions.flow, manifest.permissions.credential, manifest.permissions.telemetry, manifest.permissions.material) : "none",
    linked,
    enabled: !app.config.plugins.disabled.includes(manifest.id),
    specs: [],
    tools: own,
    groups: [],
    providers: [],
    platforms: [],
    logins: [],
    blocks,
    slots: [],
    connectors: [],
    channels: [],
    env: {
      id: manifest.id,
      title: manifest.page?.title ?? manifest.name,
      spaceId: manifest.space?.id,
      sourceSetting: manifest.settings.find(f => f.type === "source-spaces")?.key,
      def: (kind) => blocks.get(kind),
      settings: (app, userId) => pluginSettings(app, manifest.id, manifest.settings, userId),
      saveSettings: (app, userId, patch) => savePluginSettings(app, manifest.id, manifest.settings, userId, manifest.space?.id ?? "personal", patch, manifest),
      sessionFor: (spec) => {
        const s = p.specs.find((x) => x.name === spec) ?? p.specs[0];
        return s ? { agent: s.name, spaceId: s.space ?? manifest.space?.id ?? "personal" } : null;
      },
    },
  };
  try {
    if (p.enabled && (p.trust === "builtin" || p.trust === "trusted")) await loadCode(app, p);
    else if (p.enabled && p.trust !== "none") console.warn(`[omem] 插件 ${manifest.id} 需要信任：在设置 → 插件里看过代码和 MCP 命令、确认后才会运行；档案、技能和页面照常可用`);
    p.specs = readSpecs(p);
    return p;
  } catch (e) {
    unloadCode(p);
    throw e;
  }
}

/** Run the plugin's server code: its tools and blocks register. Data plugins only once trusted. */
export async function loadCode(app: App, p: LoadedPlugin) {
  p.connectors.push(registerPluginBackends(p.manifest.id));
  await loadPluginCode(app, p);
  if (p.trust === "changed") return;
  await replaceSubscriptions(app, p.manifest.id, [...subscriptions.values()].filter(s => s.plugin === p.manifest.id).map(s => s.def));
  for (const [key, entry] of telemetrySubscriptions) if (entry.plugin === p.manifest.id)
    for (const type of entry.types) await run(app.db, "insert into plugin_subscriptions(plugin,subscriber,type) values(?,?,?)", entry.plugin, key, type);
  await rememberGateScopes(app, p.manifest.id);
}
async function loadPluginCode(app: App, p: LoadedPlugin) {
  const { manifest } = p;
  const prefix = `${manifest.id}_`;
  if (p.source === "data" && trustMode(app, manifest.id) === "isolated") return loadIsolated(app, p);
  const credentials: Parameters<PluginApi["credential"]>[0][] = [];
  const api: PluginApi = {
    ...processApi(p),
    answerAsk: outletAnswerFor(app, p),
    id: manifest.id,
    dataDir: join(app.home, "plugin-data", manifest.id),
    object(def) { p.connectors.push(registerObject(manifest.id, def)); },
    hook(def) { p.connectors.push(registerHook(manifest.id, def)); },
    z,
    channel(def) {
      const channel = registerPluginChannel(app, p, def);
      p.channels = p.channels.filter((c) => c.id !== channel.state.id);
      p.channels.push(channel.state);
      p.connectors.push(channel.stop);
      return { receive: channel.receive };
    },
    tool(t: PluginTool<any>) {
      if (!t.name.startsWith(prefix)) throw new Error(`插件 ${manifest.id} 的工具名要以 ${prefix} 开头：${t.name}`);
      if (p.source === "data" && t.write && !manifest.permissions.write) throw new Error(`插件 ${manifest.id} 的工具 ${t.name} 会写入，但清单没有声明 permissions.write`);
      checkToolGroup(p, t.name, t.group);
      if (t.rung !== undefined && t.rung !== "ask" && t.rung !== "report") throw new Error(`插件 ${manifest.id} 的工具 ${t.name}：rung 只能是 ask 或 report`);
      // A built-in plugin's write tools are audited by the host, once for all of them (objects.ts).
      const audited = p.source === "builtin" && !!t.write;
      // A credential plugin's tool may act with the caller's login of its own credential (an access request, say).
      const withLogin = async (ctx: ToolContext) => manifest.permissions.credential
        ? { ...await asPlugin(p.env, ctx), credential: await pluginLogins(ctx.app, asActing(ctx).userId, manifest.id) }
        : await asPlugin(p.env, ctx);
      registerTool({ name: t.name, description: t.description, schema: t.schema, write: t.write, writes: pluginWrites(manifest.id, t, t.schema.shape), available: t.whenConnected ? connectedTo(manifest.id, () => p.platforms) : undefined, handler: withObjectActions(manifest.id, t.name, async (ctx, args) => t.handler(await withLogin(ctx), args), audited) }, { approval: t.approval });
      p.tools.push({ name: t.name, page: !!t.page, write: !!t.write, approval: !!t.approval, members: !!t.members, ...(t.group ? { group: t.group } : {}), ...(t.rung ? { rung: t.rung } : {}) });
    },
    block(b: PluginBlock<any>) {
      if (!/^[a-z][a-z0-9_]{0,23}$/.test(b.kind)) throw new Error(`内容块类型不合法：${b.kind}`);
      if (!b.display && !b.grade) throw new Error(`内容块 ${b.kind} 要么只展示（display），要么能提交（grade）`);
      const name = `${prefix}${b.kind}`;
      registerTool(blockTool(name, b, () => p.env));
      // Handing in a block is what the plugin's agent is there for: offered directly, like a role's submit tool.
      CORE_TOOLS.add(name);
      p.blocks.set(b.kind, b);
      p.tools.push({ name, page: false, write: true, approval: false });
    },
    slot(at, def) {
      p.slots.push(checkSlot(manifest.id, p.blocks, p.slots, at, def));
    },
    connector(def) {
      if (!def.id.startsWith(`${manifest.id}-`)) throw new Error(`插件 ${manifest.id} 的连接器 id 要以 ${manifest.id}- 开头：${def.id}`);
      if (loginProvider(def.id)) throw new Error(`已经有连接器 ${def.id}`);
      if (p.source === "data" && !manifest.permissions.connectors.includes(def.id)) throw new Error(`插件 ${manifest.id} 注册的连接器 ${def.id} 没有在 permissions.connectors 里声明`);
      const { features, ...provider } = def;
      p.connectors.push(registerLoginProvider(provider));
      p.providers.push(def.id);
      if (typeof features === "function" || features?.length) p.connectors.push(registerFeatures(def.id, features));
    },
    authenticator(def) {
      if (!def.id.startsWith(`${manifest.id}-`)) throw new Error(`插件 ${manifest.id} 的鉴权方式 id 要以 ${manifest.id}- 开头：${def.id}`);
      if (p.source === "data" && !manifest.permissions.authenticators.includes(def.id)) throw new Error(`插件 ${manifest.id} 注册的鉴权方式 ${def.id} 没有在 permissions.authenticators 里声明`);
      p.connectors.push(registerAuthenticator(def));
    },
    agentLogin(def) {
      // Only code running inside omem gets here (an isolated plugin's api refuses it: sandbox-runner.ts).
      if (p.source === "data" && !manifest.permissions.agentLogin.includes(def.backend)) throw new Error(`插件 ${manifest.id} 给 ${def.backend} 注册的登录方式没有在 permissions.agentLogin 里声明`);
      if (!accountCatalog(app.config.agents.profiles).some((e) => e.id === def.backend)) throw new Error(`插件 ${manifest.id} 的登录方式 ${def.id}：后端 ${def.backend} 不能按人登录`);
      p.connectors.push(registerAgentLogin(manifest.id, def, () => pluginSettings(app, manifest.id, manifest.settings, OWNER)));
      p.logins.push(`${def.backend}:${def.id}`);
    },
    supportsMemberModelSources: true, supportsMemberCommandEnv: true, supportsOwnerCommandEnv: true, supportsMemberInstallView: true,
    supportsDynamicCommandDescription: true, supportsDynamicGroup: true, supportsCommandInputs: true, supportsCommandDescribe: true, supportsCommandQueries: true, supportsCommandLead: true,
    supportsDownloads: true, supportsOutcomeCredential: true, supportsBrowserLogin: true, supportsGitHosts: true,
    acceptsCommandLoginEnv: key => loginEnvSchema.safeParse([key]).success,
    credential(def) {
      if (!manifest.permissions.credential) throw new Error(`插件 ${manifest.id} 没有声明 permissions.credential`);
      credentials.push(def);
    },
    settings: await ownerSettings(app, manifest.id, manifest.settings),
    resolveCommand: name => hostProgram(name, { keepOut: [app.home] }),
    fetch: authFetch,
    platform(def) {
      if (p.source === "data" && !manifest.permissions.platforms.includes(def.provider)) throw new Error(`插件 ${manifest.id} 的平台包 ${def.provider} 没有在 permissions.platforms 里声明`);
      p.connectors.push(registerPlatform(manifest.id, def));
      p.platforms.push(def.provider);
    },
    platforms: () => platformList(),
    text: { html: htmlToMarkdown },
    appConfig(provider) {
      if (!provider.startsWith(`${manifest.id}-`)) throw new Error(`插件 ${manifest.id} 只能读自己连接器的配置：${provider}`);
      return appConfig(app, provider);
    },
    service(name: string) {
      const spec = manifest.services.find((s) => s.name === name);
      if (!spec) throw new Error(`插件 ${manifest.id} 没有声明服务 ${name}`);
      return {
        ensure: async () => {
          const { port, token } = await ensureService(app, { id: manifest.id, dir: p.dir }, spec);
          return { url: `http://127.0.0.1:${port}`, token };
        },
      };
    },
  };
  const reg = await importServer(p.dir, manifest, p.source);
  if (reg) await reg(api);
  if (manifest.permissions.credential) {
    const declarations = credentials.map(({ id, provides }) => ({ id, provides })).sort((a, b) => a.id.localeCompare(b.id));
    if (p.source === "data" && !acceptCredentialDeclarations(app, manifest.id, declarations)) {
      unloadCode(p);
      p.trust = "changed";
      return;
    }
    for (const def of credentials) p.connectors.push(await registerCredential(manifest.id, def, () => pluginSettings(app, manifest.id, manifest.settings, OWNER), app,
      (userId) => pluginSettings(app, manifest.id, manifest.settings, userId)));
  }
  await actionRungs(app, p);
  groupTools(p);
}

/**
 * A tool's `group`: the plugin's own id or `<id>-<purpose>`, and not a group another part of omem
 * already fills (a plugin named like a host area cannot take over that area's group).
 */
function checkToolGroup(p: LoadedPlugin, tool: string, group: string | undefined) {
  if (group === undefined) return;
  const plugin = p.manifest.id;
  if (group !== plugin && !new RegExp(`^${plugin}-[a-z][a-z0-9-]{0,30}$`).test(group)) throw new Error(`插件 ${plugin} 的工具 ${tool}：group 要写 ${plugin} 或 ${plugin}-<用途>：${group}`);
  const own = new Set(p.tools.map((t) => t.name));
  const taken = TOOL_GROUPS.find((g) => g.id === group)?.tools.some((n) => !own.has(n));
  if (taken) throw new Error(`插件 ${plugin} 的工具 ${tool}：分组 ${group} 已经有别的工具`);
}

/**
 * A plugin's tools go into its own group (or the groups they name, `<id>-<purpose>`); those its object kinds name as actions go into the shared
 * `object-actions` group instead, which the main assistant has: an agent in a flow stage can then use
 * the same tool as the button (under the tool's approval rung), whichever plugin brings it.
 */
const ACTIONS_GROUP = "object-actions";
function outletAnswerFor(app: App, p: LoadedPlugin): PluginApi["answerAsk"] {
  const lifetime = new AbortController();
  p.connectors.push(() => lifetime.abort());
  return async input => {
    const { answerFromOutlet } = await import("./services/notifier.ts");
    lifetime.signal.throwIfAborted();
    await answerFromOutlet(app, p.manifest.id, input);
  };
}
function processApi(p: LoadedPlugin) {
  const version = p.manifest.permissions.sourceParser
    ? installInfo(p.dir)?.version || p.manifest.version || codeHash(p.dir)
    : p.manifest.version;
  return registerProcessHooks(p.manifest, p.connectors, version);
}

function groupTools(p: LoadedPlugin) {
  const names = p.tools.map((t) => t.name);
  const actions = new Set(pluginObjectKinds().filter((d) => d.plugin === p.manifest.id).flatMap((d) => (d.actions ?? []).map((a) => a.tool)).filter((t) => names.includes(t)));
  const shared = TOOL_GROUPS.find((g) => g.id === ACTIONS_GROUP);
  if (shared) shared.tools = [...new Set([...shared.tools, ...actions])];
  const own = names.filter((n) => !shared || !actions.has(n));
  if (p.source === "builtin") setPluginToolCapabilities(p.tools.filter((t) => own.includes(t.name)));
  // A tool marked `members` in a data plugin, or behind an object button: anyone who may use the assistant, as
  // themselves. An unmarked button's tool stays with the owner (the object-actions group).
  setPluginToolCapabilities(p.tools.filter((t) => t.members && !(p.source === "builtin" && own.includes(t.name))).map((t) => ({ ...t, capability: "ask.send" as const })));
  const byGroup = new Map<string, string[]>([[p.manifest.id, []]]);
  for (const t of p.tools) if (own.includes(t.name)) {
    const id = t.group ?? p.manifest.id;
    byGroup.set(id, [...(byGroup.get(id) ?? []), t.name]);
  }
  releaseGroups(p);
  for (const [id, tools] of byGroup) {
    const group = TOOL_GROUPS.find((g) => g.id === id);
    // A plugin without tools of its own named like a host group (the built-in `uidesign`) leaves that group's tools alone.
    if (group && !tools.length && group.tools.some((t) => !names.includes(t))) continue;
    if (group) group.tools = tools;
    else if (tools.length) TOOL_GROUPS.push({ capability: "owner", id, label: id === p.manifest.id ? p.manifest.name : `${p.manifest.name}（${id.slice(p.manifest.id.length + 1)}）`, tools });
    if (group || tools.length) p.groups.push(id);
  }
}

/** The groups a plugin filled: a reserved one (with a reference page) is emptied, one it brought goes away. */
function releaseGroups(p: LoadedPlugin) {
  for (const id of p.groups.splice(0)) {
    const i = TOOL_GROUPS.findIndex((g) => g.id === id);
    if (i < 0) continue;
    if (TOOL_GROUPS[i].doc) TOOL_GROUPS[i].tools = [];
    else TOOL_GROUPS.splice(i, 1);
  }
}

/**
 * A data plugin's code in its own process (sandbox.ts): its tools and platform readers register as
 * stand-ins. It cannot add content blocks or connectors (they need code inside omem); its declared
 * permissions are checked the same way.
 */
async function loadIsolated(app: App, p: LoadedPlugin) {
  const { manifest } = p;
  const server = serverFile(p.dir, manifest);
  if (!server || !existsSync(server)) return;
  const sb = await startSandbox(app, { id: manifest.id, dir: p.dir, server, services: manifest.services }, {
    ...processApi(p),
    answerAsk: outletAnswerFor(app, p),
    prefix: `${manifest.id}_`,
    packageRoot: packageRoot(),
    connected: connectedTo(manifest.id, () => p.platforms),
    settings: (userId) => pluginSettings(app, manifest.id, manifest.settings, userId),
    saveSettings: async (userId, patch) => {
      const values = await savePluginSettings(app, manifest.id, manifest.settings, userId, manifest.space?.id ?? "personal", patch, manifest);
      await app.emit({ type: "plugin", plugin: manifest.id, conversationId: "", settings: true });
      return values;
    },
    services: (name) => manifest.services.find((s) => s.name === name),
  });
  p.connectors.push(() => sb.stop());
  for (const t of sb.tools) {
    try {
      checkToolGroup(p, t.name, t.group);
      if (t.rung !== undefined && t.rung !== "ask" && t.rung !== "report") throw new Error(`插件 ${manifest.id} 的工具 ${t.name}：rung 只能是 ask 或 report`);
    } catch (e) {
      unloadCode(p);
      throw e;
    }
    p.tools.push({ name: t.name, page: t.page, write: t.write, approval: t.approval, members: t.members, ...(t.group ? { group: t.group } : {}), ...(t.rung ? { rung: t.rung } : {}) });
  }
  p.platforms.push(...sb.platforms);
  const extra = [...sb.tools.filter((t) => t.write && !manifest.permissions.write).map((t) => `会写入的工具 ${t.name}（permissions.write）`), ...sb.platforms.filter((x) => !manifest.permissions.platforms.includes(x)).map((x) => `平台包 ${x}（permissions.platforms）`)];
  if (extra.length) {
    unloadCode(p);
    throw new Error(`插件 ${manifest.id} 做了清单没有声明的事：${extra.join("、")}`);
  }
  await actionRungs(app, p);
  groupTools(p);
}

/**
 * A tool's first rung, the first time omem sees it: what the tool declares (`rung`), and “ask every
 * time” for an object action's tool that declares none (src/loops/flows/object-actions.ts).
 */
async function actionRungs(app: App, p: LoadedPlugin) {
  await (await import("../../../loops/flows/object-actions.ts")).seedActionRungs(app, p.manifest.id, p.tools.filter((t) => t.rung).map((t) => ({ name: t.name, rung: t.rung! })));
}

/** The owner confirms a data plugin's code (as it is now): it runs from here on, no restart. */
/** `permanent`: trust it for good (later code changes load without asking); undefined keeps the earlier choice. */
export async function trustPlugin(app: App, id: string, mode: RunMode = "isolated", permanent?: boolean) {
  const p = getPlugin(id);
  if (p.source !== "data" || !hasCode(p.dir, p.manifest)) throw new HttpError(400, `插件 ${id} 不需要信任`);
  const before = trustMode(app, id);
  if (p.trust === "trusted" && before === mode && permanent !== undefined && permanent !== trustPermanent(app, id)) {
    setTrustPermanent(app, id, permanent);
    await audit(app, OWNER, permanent ? "plugins.trust.permanent" : "plugins.trust.permanent.off", id, { mode });
  }
  if (p.trust !== "trusted" || before !== mode) {
    if (p.trust === "trusted") await stopDeviceProviders(app, id);
    setTrust(app, id, p.dir, mode, p.linked, p.manifest.permissions.notify, p.manifest.permissions.embedder, p.manifest.backends, p.manifest.permissions.flow, p.manifest.permissions.credential, permanent, p.manifest.permissions.telemetry, p.manifest.permissions.material);
    if (permanent !== undefined) await audit(app, OWNER, permanent ? "plugins.trust.permanent" : "plugins.trust.permanent.off", id, { mode });
    unloadCode(p);
    p.trust = "trusted";
    try {
      if (p.enabled) await loadCode(app, p);
      if (p.enabled) await seedContributions(app, p);
      if (p.enabled) await retryContributions(app, p);
    } catch (e) {
      // Code that does not load (or does more than it declares) is not trusted after all.
      unloadCode(p);
      setTrust(app, id, null);
      p.trust = "required";
      throw e;
    }
    p.specs = readSpecs(p);
  }
  return describePlugin(p);
}

/** Trust withdrawn: its tools and blocks go away and its services stop at once. */
export async function untrustPlugin(app: App, id: string) {
  const p = getPlugin(id);
  if (p.source !== "data") throw new HttpError(400, `插件 ${id} 是内置的`);
  setTrust(app, id, null);
  unloadCode(p);
  await replaceSubscriptions(app, id, []);
  p.trust = hasCode(p.dir, p.manifest) ? "required" : "none";
  p.specs = readSpecs(p);
  return describePlugin(p);
}

export function unloadCode(p: LoadedPlugin) {
  const names = p.tools.map((t) => t.name);
  unregisterTools(names);
  forgetPluginToolCapabilities(names);
  const shared = TOOL_GROUPS.find((g) => g.id === ACTIONS_GROUP);
  if (shared) shared.tools = shared.tools.filter((t) => !names.includes(t));
  p.tools.splice(0);
  for (const undo of p.connectors.splice(0)) undo();
  p.providers.splice(0);
  p.platforms.splice(0);
  p.logins.splice(0);
  p.blocks.clear();
  p.slots.splice(0);
  stopPluginServices(p.manifest.id);
  releaseGroups(p);
  // The plugin's own group, also when an earlier load filled it before groups were recorded.
  // A host group of the same name (the built-in plugin `uidesign` and the host's `uidesign` tools) is not the plugin's to empty.
  const group = TOOL_GROUPS.findIndex((g) => g.id === p.manifest.id);
  if (group >= 0 && TOOL_GROUPS[group].tools.every((t) => names.includes(t))) {
    if (TOOL_GROUPS[group].doc) TOOL_GROUPS[group].tools = [];
    else TOOL_GROUPS.splice(group, 1);
  }
}

/** Its services and streams are usable only when its code may run. */
export const codeRuns = (p: LoadedPlugin) => p.enabled && (p.trust === "builtin" || p.trust === "trusted");

/** Turn a plugin on or off (config plugins.disabled): its code loads or unloads at once, no restart. */
export async function setPluginEnabled(app: App, id: string, on: boolean) {
  const p = getPlugin(id);
  const disabled = new Set(app.config.plugins.disabled);
  if (on) disabled.delete(id);
  else disabled.add(id);
  app.config.plugins = { ...app.config.plugins, disabled: [...disabled] };
  await saveConfig(app.config, app.home);
  if (p.enabled !== on) {
    if (!on) await stopDeviceProviders(app, id);
    unloadCode(p);
    p.enabled = on;
    try {
      if (on && (p.trust === "builtin" || p.trust === "trusted")) await loadCode(app, p);
      p.specs = readSpecs(p);
      if (on) {
        await seedSkills(app, p);
        await ensurePluginSpaces(app, p.manifest.id, p.manifest);
        await seedContributions(app, p);
        await retryContributions(app, p);
      }
    } catch (e) {
      unloadCode(p);
      p.specs = readSpecs(p);
      throw e;
    }
  }
  return describePlugin(p);
}

/** A plugin just installed or updated in the data directory (install.ts): (re)read it; its code waits for trust. */
export async function reloadPlugin(app: App, id: string) {
  await retirePlugin(app, id);
  await loadPlugins(app, [{ dir: dataPluginsDir(app), source: "data" }]);
  return describePlugin(getPlugin(id));
}

/** Close sessions from this plugin before its code is replaced or removed. */
export async function retirePlugin(app: App, id: string) {
  const p = plugins.get(id);
  if (!p) return;
  if (p.source === "builtin") throw new HttpError(400, `插件 ${id} 是内置的`);
  await stopDeviceProviders(app, id);
  if (plugins.get(id) === p) dropPlugin(id, p);
}

/** Drop a plugin from this process (before its directory is removed). */
export function forgetPlugin(id: string) {
  const p = plugins.get(id);
  if (!p) return;
  if (p.source === "builtin") throw new HttpError(400, `插件 ${id} 是内置的`);
  dropPlugin(id, p);
}

function dropPlugin(id: string, p: LoadedPlugin) {
  unloadCode(p);
  declarePluginBackends(id, p.manifest.name, []);
  plugins.delete(id);
}

onModuleSync(() => {
  for (const [id, p] of plugins) if (disabledPluginModule(id)) dropPlugin(id, p);
});

setPluginSpecSource(pluginSpecSource(plugins));

/**
 * Load (once per process) and set up for this library: space, skills. Built-in plugins first; a
 * plugin in the data directory with the same id is skipped. A broken plugin is skipped with a warning.
 */
let host: App | null = null;

/** The icon the nav shows: the owner's choice (settings → 插件), else the manifest's; an .svg becomes its URL. */
export function pluginIcon(p: LoadedPlugin) {
  const icon = host?.config.plugins.icons[p.manifest.id] || p.manifest.icon;
  return icon.endsWith(".svg") ? `/plugins/${p.manifest.id}/${icon.replace(/^\.?\//, "")}` : icon;
}

/** The owner picks another nav icon for a plugin (a built-in name; empty: back to the manifest's). */
export async function setPluginIcon(app: App, id: string, icon: string) {
  const p = getPlugin(id);
  if (icon && !/^[a-z][a-z0-9-]*$/.test(icon)) throw new HttpError(400, "图标名不对");
  const icons = { ...app.config.plugins.icons };
  if (icon) icons[p.manifest.id] = icon;
  else delete icons[p.manifest.id];
  app.config.plugins = { ...app.config.plugins, icons };
  await saveConfig(app.config, app.home);
  return describePlugin(p);
}

/** The id stays reserved when its module is disabled. Re-read the list after a module sync. */
export function modulePluginDirs() {
  const dirs = new Map<string, string>();
  for (const m of modules()) if (m.plugin && m.pluginDir) dirs.set(m.plugin, resolve(fileURLToPath(m.pluginDir)));
  return dirs;
}

export const isBuiltinPlugin = (id: string) => modulePluginDirs().has(id) || existsSync(join(builtinPluginsDir(), id));

function* pluginDirectories(app: App, roots?: { dir: string; source: LoadedPlugin["source"] }[]) {
  const bundled = roots ? new Map<string, string>() : modulePluginDirs();
  for (const root of roots ?? [{ dir: builtinPluginsDir(), source: "builtin" }, { dir: dataPluginsDir(app), source: "data" }]) {
    if (existsSync(root.dir)) for (const entry of readdirSync(root.dir, { withFileTypes: true })) {
      if (bundled.has(entry.name)) continue;
      const dir = join(root.dir, entry.name);
      if (!entry.isDirectory() || !existsSync(join(dir, "plugin.yaml"))) continue;
      yield { dir, source: root.source, name: entry.name, linked: false };
    }
    if (root.source === "builtin") for (const [name, dir] of bundled) {
      yield { dir, source: root.source, name, linked: false };
    }
  }
  if (!roots) for (const [id, link] of Object.entries(readLinks(app))) {
    if (bundled.has(id)) continue;
    yield { dir: link.dir, source: "data" as const, name: id, linked: true };
  }
}

function readPluginManifest(dir: string, name: string, linked: boolean) {
  const manifest = manifestSchema.parse(YAML.parse(readFileSync(join(dir, "plugin.yaml"), "utf8")));
  if (manifest.id !== name) throw new Error(linked ? `链接时它是 ${name}，现在 plugin.yaml 写的是 ${manifest.id}：重新 omem plugin link` : `目录名 ${name} 与插件 id ${manifest.id} 不一致`);
  return manifest;
}

/** The same installed and linked directories as loading, without running code or seeding anything. */
export function readPluginManifests(app: App) {
  const manifests = new Map<string, PluginManifest>();
  for (const { dir, name, linked } of pluginDirectories(app)) {
    try {
      const manifest = readPluginManifest(dir, name, linked);
      if (manifests.has(manifest.id)) throw new Error("已有同名插件");
      manifests.set(manifest.id, manifest);
    } catch (e) { console.warn(`[omem] 跳过插件 ${name}：${(e as Error).message}`); }
  }
  return [...manifests.values()];
}

/** Without roots: the built-in plugins, the data directory's, then the ones linked on this device (links.ts). */
export async function loadPlugins(app: App, roots?: { dir: string; source: LoadedPlugin["source"] }[], include?: (m: PluginManifest) => boolean) {
  host = app;
  const loaded: { p: LoadedPlugin; name: string }[] = [];
  for (const { dir, source, name, linked } of pluginDirectories(app, roots)) {
    const p = await loadDir(app, dir, source, name, linked, include);
    if (p) loaded.push({ p, name });
  }
  // What they bring goes in once every plugin's code has run: a pack's flow may name another plugin's object kind.
  for (const { p, name } of loaded) await seedLoaded(app, p, name);
  return listPlugins();
}

/** One plugin directory: `name` is the id it must have (its directory's name, or what it was linked as). Its code runs; what it brings is seedLoaded's. */
async function loadDir(app: App, dir: string, source: LoadedPlugin["source"], name: string, linked = false, include?: (m: PluginManifest) => boolean): Promise<LoadedPlugin | null> {
  try {
    if (disabledPluginModule(name) || (source === "data" && modulePluginDirs().has(name))) return null;
    if (linked && !existsSync(join(dir, "plugin.yaml"))) throw new Error(`链接的目录 ${dir} 不在了或没有 plugin.yaml`);
    const manifest = readPluginManifest(dir, name, linked);
    if (include && !include(manifest)) return null;
    let p = plugins.get(manifest.id);
    if (p && p.dir !== dir) throw new Error(`已有同名插件（${p.source === "builtin" ? "内置" : p.dir}）`);
    if (!p) {
      p = await register(app, dir, manifest, source, linked);
      plugins.set(manifest.id, p);
    }
    return p;
  } catch (e) {
    console.warn(`[omem] 跳过插件 ${name}：${(e as Error).message}`);
    return null;
  }
}
async function seedLoaded(app: App, p: LoadedPlugin, name: string) {
  if (!p.enabled) return;
  try {
    await seedSkills(app, p);
    await ensurePluginSpaces(app, p.manifest.id, p.manifest);
    await seedContributions(app, p);
  } catch (e) {
    console.warn(`[omem] 跳过插件 ${name}：${(e as Error).message}`);
  }
}

/**
 * A linked plugin changed (its files, or its link): read it again the way an installed one is after an
 * update. Trusted by directory, so its code runs again without asking; null once it is unlinked.
 */
export async function reloadLinked(app: App, id: string) {
  host = app;
  const p = plugins.get(id);
  if (p && !p.linked) throw new HttpError(400, `插件 ${id} 不是链接的`);
  if (p) await retirePlugin(app, id);
  const link = readLinks(app)[id];
  const again = link ? await loadDir(app, link.dir, "data", id, true) : null;
  if (again) {
    await seedLoaded(app, again, id);
    if (again.enabled) await retryContributions(app, again);
  }
  const now = plugins.get(id);
  return now ? await describePlugin(now) : null;
}

/**
 * A plugin's code came in (turned on, trusted): the flows and rules other packs could not add for want
 * of its object kinds get another try (what was added before, or deleted by the owner, is left alone).
 */
async function retryContributions(app: App, except: LoadedPlugin) {
  for (const other of plugins.values()) {
    if (other === except || !other.enabled || (!other.manifest.flows.length && !other.manifest.rules.length)) continue;
    try { await seedContributions(app, other); } catch (e) { console.warn(`[omem] 插件 ${other.manifest.id} 带来的配置没有补上：${(e as Error).message}`); }
  }
}

/** The plugin brings a page of its own (web/index.html); without one the shell shows its default page. */
export const hasOwnPage = (p: LoadedPlugin) => existsSync(join(p.dir, "web", "index.html"));

/**
 * The built page, looked up each time so a fresh build is picked up: built-in pages are built to
 * web/dist/plugins/<id>; a data-directory plugin's web/ is served as it is (already built).
 */
export function pluginWebDir(p: LoadedPlugin) {
  const web = p.source === "builtin" ? join(packageRoot(), "web", "dist", "plugins", p.manifest.id) : join(p.dir, "web");
  return existsSync(join(web, "index.html")) ? web : null;
}

/** Under scripts/dev.ts the Vite dev server serves built-in pages from source (web/vite-plugin-pages.ts). */
const devPages = (p: LoadedPlugin) => p.source === "builtin" && process.env.OMEM_DEV_PAGES === "1";

/** For the nav and the plugin list: what each one offers. */
export async function describePlugin(p: LoadedPlugin) {
  return {
    id: p.manifest.id,
    name: p.manifest.name,
    description: p.manifest.description,
    icon: pluginIcon(p),
    iconChosen: !!host?.config.plugins.icons[p.manifest.id],
    source: p.source,
    backends: p.manifest.backends.map(e => ({ id: `${p.manifest.id}:${e.id}`, name: e.name, command: e.command, args: e.args ?? [] })),
    // Linked for development (omem plugin link): the page marks it 开发中.
    linked: p.linked,
    slots: p.slots.map((s) => ({ at: s.at, block: s.block })),
    // Callbacks from outside (hooks.ts): the address without its secret, and whether one is set.
    hooks: await describeHooks(host ?? null, p.manifest.id),
    space: p.manifest.space?.id ?? null,
    spaces: await describeSpaces(host, p.manifest.id, p.manifest),
    agents: p.manifest.agents.map((n) => ({ name: `${p.manifest.id}-${n}`, description: p.specs.find((s) => s.name === `${p.manifest.id}-${n}`)?.description ?? "" })),
    skills: p.manifest.skills,
    ...(host ? await broughtBy(host, p) : { flows: [], rules: [], mcp: [], answers: [], outlines: [] }),
    channels: p.channels,
    // own: the plugin's page in a sandboxed frame (built or not yet); otherwise the shell's default page.
    page: p.enabled && p.manifest.page ? { title: p.manifest.page.title, own: hasOwnPage(p), built: !!pluginWebDir(p) || devPages(p) } : null,
    enabled: p.enabled,
    runMode: p.source === "data" && p.trust !== "none" ? (host ? trustMode(host, p.manifest.id) : "isolated") : null,
    // Trusted for good: later code changes load without asking again (trust.ts).
    permanentTrust: p.source === "data" && !!host && trustPermanent(host, p.manifest.id),
    version: installInfo(p.dir)?.version || p.manifest.version || null,
    installed: installInfo(p.dir),
    settings: p.manifest.settings.length > 0,
    trust: p.trust,
    dir: p.source === "data" ? p.dir : null,
    tools: p.tools.map((t) => t.name),
    services: p.manifest.services.map((s) => ({ name: s.name, description: s.description, command: [s.command, ...s.args].join(" ") })),
    streams: p.manifest.streams.map((s) => ({ name: s.name, description: s.description, service: s.service })),
    connectors: p.manifest.connectors,
    // Its page may hold voice conversations (the shell takes the microphone).
    voice: p.manifest.voice,
    // What it may do, for the owner deciding to trust or keep it.
    // Before its code runs, what the manifest declares.
    telemetry: host ? await describeTelemetry(host, p.manifest) : null,
    permissions: {
      telemetry: p.manifest.permissions.telemetry,
      tools: p.tools.filter((t) => !t.name.startsWith("plugin_")).map((t) => ({ name: t.name, write: t.write, approval: t.approval })),
      writes: p.tools.some((t) => t.write) || (!codeRuns(p) && p.manifest.permissions.write),
      flow: p.manifest.permissions.flow,
      notify: p.manifest.permissions.notify,
      material: p.manifest.permissions.material ? materialWords(p.manifest.permissions.material) : null,
      embedder: p.manifest.permissions.embedder,
      embeddingNotice: p.manifest.permissions.embedder ? "要算向量的正文（材料分块、记忆、查询）会交给这个插件，插件可能把它发到外部服务。" : null,
      hostTools: p.manifest.tools,
      providers: codeRuns(p) ? p.providers : p.manifest.permissions.connectors,
      platforms: codeRuns(p) ? p.platforms : p.manifest.permissions.platforms,
      // Backends it logs members in to (writes credentials into their account folders).
      agentLogin: codeRuns(p) ? [...new Set(p.logins.map((l) => l.split(":")[0]))] : p.manifest.permissions.agentLogin,
      // Credentials it registers for members (agents/credentials.ts): a linked folder's code is re-confirmed on every change.
      credential: p.manifest.permissions.credential,
      uses: p.manifest.connectors.map((c) => c.provider),
      services: [...p.manifest.services.map((s) => [s.command, ...s.args].join(" ")), ...Object.values(p.manifest.mcp).filter((s) => s.command).map((s) => [s.command, ...s.args].join(" "))],
      space: p.manifest.space?.id ?? null,
    },
  };
}
