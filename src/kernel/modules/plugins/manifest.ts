import { telemetryDeclaration } from "./telemetry/telemetry-schema.ts";
import { pluginBackendSchema } from "./catalog/backends.ts";
import { z } from "zod";
import { materialDeclaration } from "../../config/materials.ts";
import type { AgentSpec } from "../../agent/prompt/specs.ts";
import type { PluginEnv } from "./catalog/blocks.ts";
import { serviceSchema, streamSchema } from "./services/services.ts";
import { loanCapabilities } from "./loans/schema.ts";
import { settingFieldSchema } from "./settings.ts";
import { pluginMcpSchema } from "./catalog/contributions.ts";
import { pluginSpaceSchema, pluginSpaces } from "./catalog/spaces.ts";
import type { ChannelState } from "./catalog/channels.ts";
import type { SlotEntry } from "./catalog/slots.ts";
import type { PluginBlock } from "./types.ts";

/**
 * Plugins (docs/v2/plugins.md): a directory with plugin.yaml, agent specs, skills, an optional
 * server.ts (tools and content blocks), services and an optional page. Builtins live in plugins/
 * (pages built to web/dist/plugins/<id>/) or a module's plugin/; local plugins in <data>/plugins/,
 * where code (server.ts, services) runs only once the owner has trusted it (trust.ts), and again
 * after every change to it. The host never branches on a plugin's name: what a plugin may do is
 * what its manifest declares.
 */
const ID = /^[a-z][a-z0-9]{1,23}$/;
const SPEC = /^[a-z0-9][a-z0-9-]{0,30}$/;

export const PRESET_FILE = "preset.json";
export const sceneIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "只接受场景预设和依赖的 ID");
export const sceneIdsSchema = z.array(sceneIdSchema).max(100).transform(values => [...new Set(values)]);
export const scenarioMetadataSchema = z.strictObject({
  preset: z.literal(PRESET_FILE).optional(),
  requires: z.strictObject({ modules: sceneIdsSchema.optional(), context: sceneIdsSchema.optional() }).optional(),
});

export const manifestSchema = z.object({
  id: z.string().regex(ID, "插件 id 只能用小写字母和数字，字母开头，2–24 个字符"),
  name: z.string().min(1),
  description: z.string().default(""),
  /** No capabilities: only reports missing instance dependencies and names a host preset to consider. */
  scenario: scenarioMetadataSchema.optional(),
  /** Shown in settings → 插件; an installed package's own version wins (install.ts). */
  version: z.string().optional(),
  /**
   * The server file when it is not server.ts / .js / .mjs at the top: a build's output (`dist/server.js`).
   * Not under the directories the trust hash leaves out (trust.ts), so a change to it needs trust again.
   */
  server: z
    .string()
    .regex(/^(?![\\/])(?!.*\.\.)[\w./-]+\.(ts|js|mjs)$/, "server 写插件目录里的相对路径（.ts、.js 或 .mjs）")
    .refine((f) => !/^(\.\/)?(web|agents|skills|node_modules|\.git)\//.test(f), "server 不能放在 web/、agents/、skills/、node_modules/ 里（信任不核对这些目录）")
    .optional(),
  /** The nav icon: a name from web/src/lib/icons.ts, or an .svg in the page's directory (web/, or web/public/ for a built page). */
  icon: z.string().regex(/^([a-z][a-z0-9-]*|[\w./-]+\.svg)$/, "图标写图标名，或页面目录里的 .svg 文件").default("box"),
  space: pluginSpaceSchema.optional(),
  spaces: z.array(pluginSpaceSchema).default([]),
  agents: z.array(z.string().regex(SPEC)).default([]),
  skills: z.array(z.string()).default([]),
  cloudIdentity: z.object({
    command: z.string().trim().min(1).max(2000).regex(/^[^\r\n]+$/, "凭据命令须写在一行"),
    authenticator: z.string().regex(/^[a-z][a-z0-9-]{1,80}$/),
    commands: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/)).max(50).optional(),
  }).strict().optional(),
  rules: z.array(z.string().regex(SPEC)).default([]),
  /** Flow definitions (`flows/<id>.yaml`), added to the owner's flows when they have none of that id (contributions.ts). */
  flows: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "流程 id 只能用小写字母、数字和连字符，最长 48 字符")).default([]),
  mcp: z.record(z.string().regex(SPEC), pluginMcpSchema).default({}),
  backends: z.array(pluginBackendSchema).max(20).default([]).refine(v => new Set(v.map(e => e.id)).size === v.length, "后端 id 不能重复"),
  // A separate top-level key keeps older hosts from treating a member-only backend as an ordinary
  // ACP executable. Those hosts ignore this key; capable hosts validate and normalize it below.
  memberBackends: z.array(pluginBackendSchema.required({ memberModelSource: true })).max(20).optional(),
  /** Host tools the plugin's agents may use, besides its own and the plugin tools (plugin_query, ask_user, show…). */
  tools: z.array(z.string()).default([]),
  page: z.object({ title: z.string() }).optional(),
  /**
   * Its page may hold a voice conversation (docs/v2/plugins.md, “语音”): the shell takes the microphone
   * and connects to the voice model (settings → AI → 语音) with the plugin's instructions, no tools.
   */
  voice: z.boolean().default(false),
  loanCapabilities: loanCapabilities.optional(),
  settings: z.array(settingFieldSchema).default([]),
  /** Processes the plugin keeps running (services.ts); code, so a data-directory plugin needs trust. */
  services: z.array(serviceSchema).default([]),
  /** WebSockets to a service that the plugin's page may open (through the shell, as the owner). */
  streams: z.array(streamSchema).default([]),
  /** Platforms its tools act on as the person using them (docs/v2/kernel/multi-user.md, “插件扩展”): the page says when one is not connected. */
  connectors: z.array(z.object({ provider: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/), features: z.array(z.string()).default([]) })).default([]),
  /**
   * What its code will do, shown before the owner trusts it (docs/v2/plugins.md, “第三方插件”): tools that
   * write, connectors and platform packs it registers. Enforced for plugins in the data directory: code that
   * registers more than declared is refused.
   */
  permissions: z
    .object({
      telemetry: telemetryDeclaration.optional(),
      events: z.array(z.enum(["item.status", "item.created", "review.finished", "finding.decision", "finding.resolution", "finding.thread"])).default([]),
      flow: z.object({ gate: z.boolean().optional(), run: z.boolean().optional(), signal: z.boolean().optional() }).strict().optional(),
      notify: z.object({ deliver: z.boolean().default(false), ask: z.boolean().default(false) }).optional(),
      sourceParser: z.boolean().default(false),
      /** It looks at material on its way in (`api.materialFilter`): of which kinds, when, and what its answers may do. */
      material: materialDeclaration.optional(),
      wikiPageKind: z.boolean().default(false),
      reviewProvider: z.boolean().default(false),
      itemProvider: z.boolean().default(false),
      retriever: z.boolean().default(false),
      reranker: z.boolean().default(false),
      embedder: z.boolean().default(false),
      metricProvider: z.boolean().default(false),
      /** CI status of pushed commits (`api.ciProvider`, agents/code-ci.ts). */
      ciProvider: z.boolean().default(false),
      deviceProvider: z.boolean().default(false),
      write: z.boolean().default(false),
      connectors: z.array(z.string()).default([]),
      platforms: z.array(z.string()).default([]),
      authenticators: z.array(z.string()).default([]),
      /** Backends it brings a login method for (`api.agentLogin`, docs/v2/kernel/agent-accounts.md §6): it writes credentials into members' account folders. */
      credential: z.boolean().default(false),
      agentLogin: z.array(z.string()).default([]),
    })
    .default({ events: [], sourceParser: false, wikiPageKind: false, reviewProvider: false, itemProvider: false, metricProvider: false, ciProvider: false, deviceProvider: false, retriever: false, reranker: false, embedder: false, write: false, connectors: [], platforms: [], authenticators: [], credential: false, agentLogin: [] }),
})
  .transform(({ memberBackends, ...manifest }) => ({
    ...manifest, backends: [...manifest.backends, ...(memberBackends ?? [])],
  }))
  .refine(m => m.backends.length <= 20 && new Set(m.backends.map(b => b.id)).size === m.backends.length,
    { message: "最多 20 个后端，后端 id 不能重复", path: ["backends"] })
  .refine((m) => Object.keys(m.mcp).every((n) => /^[a-z][a-z0-9-]{0,39}$/.test(`${m.id}-${n}`)), "MCP 服务加插件前缀后最多 40 个字符")
  .refine((m) => m.agents.every((n) => `${m.id}-${n}`.length <= 48), "档案加插件前缀后最多 48 个字符")
  .superRefine((m, ctx) => {
    if (m.cloudIdentity && (!m.cloudIdentity.authenticator.startsWith(m.id + "-") || !m.permissions.authenticators.includes(m.cloudIdentity.authenticator)))
      ctx.addIssue({ code: "custom", path: ["cloudIdentity", "authenticator"], message: "云端身份须由本插件声明的 authenticator 识别" });
    for (const entry of m.permissions.telemetry?.sendsTo ?? []) {
      if (!entry.startsWith("setting:")) continue;
      const field = m.settings.find(f => f.key === entry.slice(8));
      if (!field || field.secret || !["text", "select"].includes(field.type))
        ctx.addIssue({ code: "custom", path: ["permissions", "telemetry", "sendsTo"], message: `${entry} 须引用本插件的非密钥字符串设置` });
    }
    const spaces = pluginSpaces(m);
    if (new Set(spaces.map((s) => s.id)).size !== spaces.length) ctx.addIssue({ code: "custom", message: "space 和 spaces 的空间 id 不能重复" });
    for (const s of spaces) for (const skill of s.skills ?? [])
      if (!m.skills.includes(skill)) ctx.addIssue({ code: "custom", message: `空间 ${s.id} 的技能 ${skill} 不在本包中` });
  });
export type PluginManifest = z.infer<typeof manifestSchema>;

export type LoadedPlugin = {
  manifest: PluginManifest;
  dir: string;
  /** builtin: ships with omem; data: the owner's, in <data>/plugins, or linked from a directory on this machine (`linked`). */
  source: "builtin" | "data";
  /** `omem plugin link`: read where it is, not copied; trusted by directory; this device only (links.ts). */
  linked: boolean;
  /**
   * Whether its code runs: builtin; none (a data plugin without code); trusted; or, for a data
   * plugin with code the owner has not confirmed (yet, or since it changed), required / changed.
   */
  trust: "builtin" | "none" | "trusted" | "required" | "changed";
  /** The owner turned it off (config plugins.disabled): no code, agents, page or nav entry. */
  enabled: boolean;
  specs: AgentSpec[];
  /** Tools the plugin registered; `page` ones its page may call. */
  tools: { name: string; page: boolean; write: boolean; approval: boolean; members?: boolean; group?: string; rung?: "ask" | "report" }[];
  /** The tool groups its tools went into (groupTools), emptied or dropped when it unloads. */
  groups: string[];
  /** Connectors and platform packs its code registered, for the permissions it shows. */
  providers: string[];
  platforms: string[];
  /** Login methods for members' AI accounts its code registered (`<backend>:<id>`). */
  logins: string[];
  blocks: Map<string, PluginBlock>;
  /** Where its display blocks show on omem's own pages (api.slot, slots.ts). */
  slots: SlotEntry[];
  /** Undo what api.connector registered (providers and their features). */
  connectors: (() => void)[];
  channels: ChannelState[];
  env: PluginEnv;
};

/** Every plugin's agents may use these, whatever the manifest lists (questions and views show on the plugin's page). */
export const PLUGIN_TOOLS = ["plugin_query", "plugin_put", "ask_user", "wait_answer", "show"];
