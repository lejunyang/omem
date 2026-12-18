import { isDeepStrictEqual } from "node:util";
import type { Config } from "../../core/config.ts";
import { HttpError } from "../../core/util.ts";
import { moduleConfig } from "../modules/config.ts";
import { modules, onModuleSync } from "../modules/sync.ts";
import type { ModuleManifest } from "../modules/manifest.ts";
import { moduleEnabled } from "../modules/switch.ts";

export const sectionNames = {
  knowledge: "知识", assistant: "助手", ai: "AI", channels: "渠道与协作",
  members: "成员", security: "安全", system: "系统",
} as const;
export type Section = keyof typeof sectionNames;
export const sections = Object.keys(sectionNames) as Section[];
export const settingSections = {
  host: "system", port: "system", database: "system", token: "security", webUrl: "channels", https: "system",
  browserBridge: "channels", plugins: "ai", remoteGrants: "channels", shares: "channels", auth: "members", timezone: "assistant",
  language: "system", concurrency: "ai", interactiveConcurrency: "ai", dream: "assistant", sessions: "ai",
  agents: "ai", review: "assistant", approvals: "security", asks: "assistant", archive: "knowledge",
  security: "security", credentials: "security", ide: "system", preview: "system", node: "channels", backups: "channels",
  wiki: "knowledge", replies: "assistant", notes: "knowledge", citations: "knowledge", memory: "knowledge", embeddings: "knowledge",
  web: "ai", search: "knowledge", rerank: "knowledge", documents: "knowledge", ai: "ai", guard: "security",
  lark: "channels", telegram: "channels", mentions: "assistant", notify: "assistant", mcp: "ai",
  quality: "assistant", heartbeat: "assistant", feedback: "assistant", agentSkills: "ai",
  replay: "assistant", items: "assistant", studies: "assistant", flows: "assistant", workLines: "assistant",
  workState: "assistant", media: "knowledge", diag: "system", onebot: "channels", ingest: "knowledge",
  firstLook: "assistant", longTasks: "assistant", workHours: "assistant", commands: "ai",
  pairing: "assistant", members: "members", modules: "system", context: "system",
} satisfies Record<keyof Config, Section>;
export const sectionByPath: Record<string, Section> = {
  ...settingSections, "longTasks.auto": "assistant", "agents.accounts": "members", "agents.accountReminders": "members", "agents.members": "members", "agents.accountsDefault": "security", "agents.accountIsolation": "members",
  "agents.progress": "assistant", "agents.design": "assistant", "agents.autoAdvance": "assistant", "agents.codeCi": "assistant",
  "agents.workBoard": "assistant", "agents.skillPromote": settingSections.agents, "lark.capture": "knowledge", "lark.knowledge": "knowledge",
  "lark.commands": "assistant", "lark.guests": "assistant", "lark.invite": "assistant", "sessions.others": "assistant",
  "agents.cloudTools": "security", "agents.ownSandbox": "security", "agents.fullAccess": "security", "agents.backendFullAccess": "security",
};

// A module whose section the core tables here still split by field (Feishu's, until L1d gives the module its
// `fields`: docs/v2/restructure/channels-config.md 3.5) stays on the core settings path: saved field by field and
// kept while the module is off. Its config declaration only names its secrets meanwhile (kernel/modules/config.ts).
const splitInCore = (id: string) => Object.keys(sectionByPath).some(p => p.startsWith(id + "."));
const moduleSettings = new Map<string, NonNullable<ModuleManifest["config"]>>();
onModuleSync((enabled) => {
  for (const id of moduleSettings.keys()) delete sectionByPath[id];
  moduleSettings.clear();
  for (const m of enabled) {
    if (!m.config || splitInCore(m.id)) continue;
    moduleSettings.set(m.id, m.config);
    sectionByPath[m.id] = m.config.section;
  }
});

// Identity, credentials, command execution and network destinations stay under the owner's control.
export const ownerControls: Record<string, string[]> = {
  "database": [],
  "web": ["GET /api/web/settings", "PUT /api/web/settings", "PUT /api/web/providers/:id/key", "POST /api/web/providers/:id/test"],
  "plugins.telemetry": ["PUT /api/plugins/:id/telemetry"],
  "workHours": ["PUT /api/work-hours", "POST /api/work-hours/refresh"],
  "mentions.reply": [
    "GET /api/lark/doubao-send",
    "POST /api/lark/doubao-send/test",
  ],
  "browserBridge": [],
  "lark.commands": [],
  "lark.invite": [],
  "lark.guests": [],
  "sessions.others": [],
  "lark.bots": [],
  "lark.ownerOpenId": [],
  "lark.appSecretEnv": [],
  "lark.appId": [],
  "lark.capture": [],
  "lark.defaultSpace": [],
  "telegram": [],
  "onebot": [],
  "security": [
    "GET /api/security/protected-commands",
    "PUT /api/security/protected-commands",
    "GET /api/security/egress",
    "PUT /api/security/egress",
    "GET /api/security/operation-rules",
    "GET /api/security/rule-packs",
    "POST /api/security/rule-packs/:id/enable",
    "POST /api/security/rule-packs/:id/disable",
    "PUT /api/security/operation-rules",
    "GET /api/security/command-rules",
    "PUT /api/security/command-rules",
  ],
  "approvals": [],
  "agents.accounts": [
    "GET /api/agent-accounts",
    "PUT /api/agent-accounts/:backend/policy",
    "DELETE /api/agent-accounts/:user/:backend",
  ],
  "credentials": ["GET /api/credentials/all", "DELETE /api/credentials/:user/:kind"],
  "agents.members": [
    "GET /api/agent-accounts/members",
    "PUT /api/agent-accounts/members",
  ],
  "agents.accountsDefault": [],
  "agents.accountReminders": ["PUT /api/agent-accounts/:backend/reminder"],
  "agents.accountIsolation": [],
  "agents.networkPolicies": [
    "GET /api/agents/network-policies",
    "PUT /api/agents/network-policies",
    "POST /api/agents/network-policies/:id/check",
  ],
  "agents.profiles": [
    "POST /api/agent-registry/:id",
    "POST /api/agents/:id/adapter/upgrade",
    "POST /api/agents/:id/install",
  ],
  "agents.cloudTools": [
    "POST /api/cloud-tools/revoke",
    "GET /api/cloud-tools",
    "POST /api/cloud-tools/probe",
    "POST /api/cloud-tools/probe/confirm",
    "GET /api/cloud-tools/members",
    "POST /api/cloud-tools/members/ask",
  ],
  "agents.ownSandbox": [
    "GET /api/security/sandbox",
    "PUT /api/security/sandbox",
    "POST /api/security/sandbox/conformance",
    "GET /api/security/sandbox/grants",
    "DELETE /api/security/sandbox/grants/:id",
  ],
  "agents.fullAccess": [],
  "agents.backendFullAccess": [],
  "ai.providers": [
    "PUT /api/ai/keys/:id",
    "POST /api/ai/providers/:id/test",
  ],
  "host": [],
  "port": [],
  "token": [],
  "https": [],
  "webUrl": [],
  "remoteGrants": [],
  "shares.expiryDays": [],
  "auth": [
    "PUT /api/auth/providers/:id/app",
    "POST /api/lark/user-permissions",
  ],
  "node": [
    "GET /api/diag",
    "GET /api/peer/commands",
    "POST /api/peer/exec",
    "GET /api/peer/tools",
    "POST /api/peer/tool",
    "GET /api/peer/snapshot",
    "POST /api/peer/snapshot",
    "GET /api/peer/snapshot/:id",
    "GET /api/peer/snapshot/:id/data",
    "DELETE /api/peer/snapshot/:id",
    "GET /api/peer/files",
    "POST /api/peer/files",
    "POST /api/peer/agents",
    "POST /api/peer/unpair",
    "DELETE /api/peer/paired/:id",
    "GET /api/peer/outbox",
    "POST /api/peer/outbox/flush",
    "DELETE /api/peer/outbox/:id",
    "POST /api/peer/shares",
    "PUT /api/peer/shares/:user",
    "DELETE /api/peer/shares/:user",
    "POST /api/peer/subscriptions",
    "DELETE /api/peer/subscriptions/:id",
    "POST /api/peer/subscriptions/:id/sync",
    "GET /api/peers",
    "POST /api/peer/invite",
    "POST /api/peer/add",
    "PATCH /api/peers/:id",
    "POST /api/peers/:id/back",
    "DELETE /api/peers/:id",
    "GET /api/peers/:id/status",
    "GET /api/peers/:id/api/ide/open",
    "* /api/peers/:id/*",
    "* /api/peers/:id/ide",
    "* /api/peers/:id/ide/*",
    "* /api/peers/:id/remote/*",
    "GET /api/peer/shares",
    "PUT /api/peer/grants/:user",
    "GET /api/peer/cards",
    "GET /api/peer/subscriptions",
    "GET /api/peer/offers/:peer",
  ],
  "backups": [
    "GET /api/peer/backups",
    "PUT /api/peer/backups",
    "DELETE /api/peer/backups/:peer",
    "POST /api/peer/backups/:peer/run",
  ],
  "studies.envs": [],
  "ide": [],
  // The preview port opens agent-written pages to members and key links (server/preview-open.ts).
  "preview.port": [],
  "preview.host": [],
  "preview.url": [],
  // Each preview's own port (server/preview-direct.ts): which ports of this machine open agent-written pages.
  "preview.ports": [],
  "notify.outlets": [],
  "notify.outletAskGrants": [],
  "notify.itemPush": [],
  // What the owner turns on for the members' assistants (core/member-assist.ts); a member's own switches are /api/me/assist.
  "members.ownerSeesPersonal": [],
  "members.assist": [
    "GET /api/members/assist",
    "PUT /api/members/assist",
    "GET /api/members/:id/assist",
  ],
  "documents.converter": [],
  "embeddings": ["POST /api/search/embeddings/test"],
  "rerank": ["POST /api/search/rerank/test"],
  "rerank.api": [],
  "embeddings.keyRef": [],
  "embeddings.url": [],
  "embeddings.apiKeyEnv": [],
  "mcp": [
    "GET /api/library-files/agent/:name",
    "PUT /api/library-files/agent/:name",
    "GET /api/mcp",
    "PUT /api/mcp/:name",
    "DELETE /api/mcp/:name",
    "POST /api/mcp/:name/test",
    "PUT /api/roles/:name/mcp",
  ],
  "agentSkills": [],
  "plugins": [
    "POST /api/plugins/install",
    "POST /api/plugins/:id/update",
    "DELETE /api/plugins/:id",
    "POST /api/plugins/:id/trust",
    "DELETE /api/plugins/:id/trust",
    "PUT /api/plugins/:id/enabled",
    "POST /api/plugins/:id/hooks/:name/secret",
    "DELETE /api/plugins/:id/hooks/:name/secret",
    "POST /api/plugins/:id/services/:name/start",
    "POST /api/plugins/:id/services/:name/stop",
  ],
  "guard.modelDir": [],
  "guard.url": [],
  "documents.doclingArtifacts": [],
  "embeddings.model": [],
  "rerank.model": [],
  "lark.knowledge": [],
};
export const ownerSettings = Object.keys(ownerControls);
const publicOwnerFields = new Set(["workHours", "shares.expiryDays", "lark.defaultSpace", "port", "agents.accountIsolation", "auth", "mentions.reply", "lark.guests", "lark.commands", "lark.invite"]);
const splitRoots = new Set([...Object.keys(sectionByPath), ...ownerSettings].filter(p => p.includes(".")).map(p => p.split(".")[0]));
type Values = Record<string, unknown>;
const object = (v: unknown): v is Values => !!v && typeof v === "object" && !Array.isArray(v);
const sectionOf = (path: string) => sectionByPath[path] ?? sectionByPath[path.split(".")[0]];
function entries(config: Config): [string, unknown][] {
  const values: Values = { ...config };
  for (const [id, setting] of moduleSettings) values[id] = moduleConfig({ config }, id, setting.schema);
  return Object.entries(values).flatMap(([key, val]): [string, unknown][] => splitRoots.has(key) && object(val)
    ? Object.entries(val).map(([child, v]) => [key + "." + child, v]) : [[key, val]]);
}
function assign(values: Values, path: string, value: unknown) {
  const [key, child] = path.split(".");
  if (!child) values[key] = value;
  else values[key] = { ...(values[key] as Values), [child]: value };
}
export function settingsView(config: Config, visible: (s: Section) => boolean, owner: boolean, credentialPolicy = visible("security")) {
  const result: Values = {};
  if (!owner && credentialPolicy) {
    result.credentials = { lending: config.credentials.lending, ownerFallback: config.credentials.ownerFallback, confirm: { inviteAsOwner: config.credentials.confirm.inviteAsOwner } };
    assign(result, "agents.accountsDefault", config.agents.accountsDefault);
  }
  for (const [path, value] of entries(config)) {
    const section = sectionOf(path);
    if (section && visible(section) && path !== "token" && (owner || !ownerSettings.includes(path) || publicOwnerFields.has(path))) assign(result, path, value);
  }
  return result;
}
export function settingsPatch(config: Config, body: unknown): Values {
  if (!object(body)) throw new HttpError(400, "设置必须是对象");
  const result = { ...config };
  for (const [key, val] of Object.entries(body)) {
    if (modules().some(m => m.id === key && m.config && !splitInCore(m.id)) && !moduleEnabled(key)) throw new HttpError(400, `模块已关闭：${key}`);
    if (!Object.hasOwn(settingSections, key) && !moduleSettings.has(key)) throw new HttpError(400, `不认识的设置：${key}`);
    const setting = moduleSettings.get(key);
    if (setting) {
      const parsed = setting.schema.safeParse(val);
      if (!parsed.success) throw new HttpError(400, parsed.error.message);
      Object.assign(result, { [key]: parsed.data });
      continue;
    }
    if (key === "pairing" && object(val)) {
      const merged: Values = { ...config.pairing, ...val };
      for (const part of ["scout", "check", "watch", "double"] as const) {
        if (object(val[part])) merged[part] = { ...config.pairing[part], ...val[part] };
      }
      // Old clients echo fixed presets; an explicit custom preset keeps its independent switches.
      const switchesChanged = (["scout", "check", "watch", "double"] as const).some(p => object(val[p]) && typeof val[p].enabled === "boolean" && val[p].enabled !== config.pairing[p].enabled);
      if ((!Object.hasOwn(val, "preset") || (val.preset !== "custom" && val.preset === config.pairing.preset)) && switchesChanged) delete merged.preset;
      Object.assign(result, { pairing: merged });
      continue;
    }
    if ((splitRoots.has(key) || key === "node") && object(val)) {
      const merged = { ...(config[key as keyof Config] as Values), ...val };
      if (key === "longTasks" && object(val.auto)) merged.auto = { ...config.longTasks.auto, ...val.auto };
      if (key === "embeddings") {
        for (const field of ["keyRef", "url", "dimensions"]) if (merged[field] === null) delete merged[field];
      }
      // A preview way turned off from the settings card: null or an empty value takes it out.
      if (key === "preview") {
        for (const field of ["port", "host", "url", "ports"]) if (merged[field] === null || merged[field] === "") delete merged[field];
      }
      if (key === "ai" && Array.isArray(val.providers)) {
        // Older settings clients omit limits when they save the provider list. Null explicitly clears it.
        const limits = new Map(config.ai.providers.map(p => [p.id, p.limits]));
        merged.providers = val.providers.map((provider: unknown) => {
          if (!object(provider) || typeof provider.id !== "string") return provider;
          const { limits: supplied, ...fields } = provider;
          const saved = supplied === undefined ? limits.get(provider.id) : supplied;
          return saved == null ? fields : { ...fields, limits: saved };
        });
      }
      Object.assign(result, { [key]: merged });
    }
    else Object.assign(result, { [key]: val });
  }
  return result;
}
export function changedSettings(before: Config, after: Config, editable: (s: Section) => boolean, owner: boolean) {
  const old = new Map(entries(before)), next = new Map(entries(after));
  const changes: Partial<Record<Section, string[]>> = {};
  for (const path of new Set([...old.keys(), ...next.keys()])) {
    if (isDeepStrictEqual(old.get(path), next.get(path))) continue;
    const section = sectionOf(path);
    if (!section) continue;
    if (!owner && (!editable(section) || (ownerSettings.includes(path) || ownerSettings.includes(path.split(".")[0])))) throw new HttpError(403, `没有修改设置 ${path} 的权限`);
    (changes[section] ??= []).push(path);
  }
  return changes;
}
