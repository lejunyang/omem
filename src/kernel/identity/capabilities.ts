import type { CapabilityDefinition } from "../modules/manifest.ts";
import { modules, onModuleSync } from "../modules/sync.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { listRoles } from "./permissions.ts";
import { consultationSpaces } from "./consultation.ts";
import type { MemberAssist } from "../../core/config.ts";

import { sectionNames, sections, type Section } from "./settings-sections.ts";

type SettingsCapability = `settings.${Section}.${"view" | "edit"}`;
const settingsDefinitions = Object.fromEntries(sections.flatMap(section =>
  (["view", "edit"] as const).map(action => [`settings.${section}.${action}`,
    ["global", `${action === "view" ? "查看" : "修改"}${sectionNames[section]}设置`, `${sectionNames[section]}区域的配置`]]))) as Record<SettingsCapability, ["global", string, string]>;

const coreDefinitions = {
  ...settingsDefinitions,
  "settings.members.view": ["global", "查看成员设置", "查看成员配置和登录方式；不开放成员名单、邀请和权限管理"],
  "settings.members.edit": ["global", "修改成员设置", "修改可委派的成员配置；不能借此管理成员、修改登录方式或主人专属设置"],
  "sources.digest": ["space", "整理已有材料", "在获准的空间内整理已经采集的材料，不含导入和修改其他空间；还要这个空间的看材料和空间角色里的写记忆和事项，分级另要改材料", { denyOnMirror: true }],
  "schedules.run": ["global", "立即执行实例定时任务", "手动触发实例的定时任务；不同于运行自己的任务", { explicitOnly: true }],
  "work.view": ["space", "看工作线", "看本人的工作线、变化和下一步"],
  "items.view": ["space", "看事项", "看共享空间里其他人的事项和进展"],
  "items.operate": ["space", "更新进展", "更新自己事项的状态和进展", { denyOnMirror: true }],
  "items.edit": ["space", "改事项", "新建事项，编辑自己的事项内容、材料、业务对象和上级事项", { denyOnMirror: true }],
  "sources.view": ["space", "看材料", "阅读有权访问的文档和其他材料"],
  "sources.edit": ["space", "改材料", "导入、标注、调整单份材料的关注程度及编辑可读材料", { denyOnMirror: true }],
  "search.use": ["space", "检索", "在可读空间里搜索"],
  "wiki.view": ["space", "看知识页", "阅读空间的知识页"],
  "memories.view": ["space", "看记忆", "查看空间的记忆"],
  "requirements.view": ["space", "看需求", "阅读需求和测试结果"],
  "designs.view": ["space", "看方案", "阅读方案和决定"],
  "rules.view": ["global", "看规则", "查看全局规则和可读空间的规则"],
  "rules.edit": ["global", "改规则", "新建、编辑和删除规则"],
  "flows.view": ["space", "看流程", "查看流程定义、实例和看板"],
  "flows.operate": ["space", "推进流程", "推进自己的流程实例", { denyOnMirror: true }],
  "runs.view": ["space", "看运行", "阅读可见范围内的运行记录"],
  "runs.operate": ["space", "操作运行", "停止或重试获准操作的运行，删除相应运行的产物"],
  "code.work.view": ["space", "看编码", "查看编码交办、各轮和修改项"],
  "code.review.view": ["space", "看评审", "查看评审问题和代码差异"],
  "conversations.view": ["global", "看自己的对话", "查看自己的对话记录"],
  "agents.view": ["global", "查看技能与助手档案", "列出和读取技能，查看 Agent 档案和 AI 后端选项"],
  "profiles.proposals.decide": ["global", "决定档案改动提议", "收到复盘提的提示词和设置改动及到期提醒，在提议详情里看这一条的前后差异、提议人和理由，采纳或不采纳；档案的其他正文和学习历史仍只给本人；默认仅本人，其他成员须单独授权", { explicitOnly: true }],
  "ask.send": ["global", "提问", "在自己的对话里向助手提问"],
  "notifications.view": ["global", "看通知", "阅读发给自己的通知"],
  "metrics.view": ["space", "看指标", "查看项目或业务指标和变化；不是助手运行次数和 Token 统计"],
  "remote.view": ["global", "看远程会话", "看授权给他的远程会话"],
  "remote.operate": ["global", "操作远程会话", "操作授权给他的远程会话"],
  "remote.devices": ["global", "使用插件设备", "在远程页从向成员开放的设备池里选设备、操作和归还。不能连接服务机上的手机或手填 ADB 地址"],
  "remote.browser": ["global", "用自己的远程浏览器", "在远程页开自己的浏览器、保存自己的登录配置；不能连桌面，也访问不了运行 omem 的机器上的地址"],
  "settings.members": ["global", "管理成员权限", "查看成员名单和邀请，管理普通成员及自己有权分配的能力；创建角色和修改登录身份仍限主人"],
  "listen.own":["global", "观察自己的群", "建自己的关注：看自己采集的群和机器人也在的群，按他自己的身份和本人给的 AI 账号来源分诊和处理，回复只出草稿给他确认"],
  "skills.own": ["global", "建自己的技能", "建只进他自己运行的个人技能（说明文字和参考资料，不带脚本），可以提给团队；别的成员看不到，本人看得到"],
} as const;
/** Modules augment this interface with their declared capability keys. */
export interface ModuleCapabilities {}
export type Capability = keyof typeof coreDefinitions | keyof ModuleCapabilities;
const definitions: Record<string, CapabilityDefinition> = { ...coreDefinitions };
const declaredDefinitions = new Map<string, CapabilityDefinition>(Object.entries(coreDefinitions));
export const capabilityKeys = Object.keys(definitions) as Capability[];
const moduleKeys = new Set<string>();
export const isCapability = (key: string): key is Capability => Object.hasOwn(definitions, key);
/**
 * Who decides the prompt and settings changes reviews propose for the owner's profiles (src/context/profiles/proposals/deciders.ts):
 * an independent grant, held by the owner and explicitly authorized people, not implied by `agents.manage`. It shows the proposal's
 * diff only; the rest of a profile and its learning history stay the owner's.
 */
export const PROFILE_PROPOSALS_DECIDE = "profiles.proposals.decide" satisfies Capability;
/** The definition used to validate saved grants, including modules that are off. */
export const declaredCapability = (key: string) => declaredDefinitions.get(key);
/** A declared module capability that the current enabled set has removed. */
export const disabledModuleCapability = (key: string) => !isCapability(key) && !!declaredCapability(key);
export const globalCapability = (key: Capability) => definitions[key]?.[0] === "global";
const coreLegacy: Record<string, Capability[]> = {
  "space.read": ["sources.view", "search.use", "wiki.view", "memories.view", "requirements.view", "designs.view", "flows.view", "metrics.view"],
  "source.write": ["sources.edit"],
  "memory.write": ["items.edit", "items.operate", "flows.operate"],
  "agents.manage": ["sources.digest", "schedules.run", "rules.view", "rules.edit", "settings.assistant.view", "settings.assistant.edit", "settings.ai.view", "settings.ai.edit"],
  "settings.manage": ["settings.ai.view", "settings.ai.edit", "settings.channels.view", "settings.channels.edit",
    "settings.knowledge.view", "settings.knowledge.edit", "settings.system.view", "settings.system.edit"],
  "code.delegate": ["code.work.view", "code.review.view"],
  "runs.read": ["runs.view"],
  "runs.read.all": ["runs.view", "runs.operate"],
  "desktop.control": ["settings.channels.view"],
  "users.manage": ["settings.members"],
};
export const legacyCapabilities: Record<string, Capability[]> = { ...coreLegacy };
onModuleSync((enabled) => {
  declaredDefinitions.clear();
  for (const [key, value] of Object.entries(coreDefinitions)) declaredDefinitions.set(key, value);
  for (const m of modules()) for (const [key, value] of Object.entries(m.capabilities ?? {})) {
    if (!key.startsWith(`${m.id}.`)) throw new Error(`模块 ${m.id} 的权限项必须以 ${m.id}. 开头：${key}`);
    if (declaredDefinitions.has(key)) throw new Error(`权限项重复：${key}`);
    const [scope, , , policy] = value;
    if ((policy?.legacySpacePermission || policy?.denyOnMirror) && scope !== "space")
      throw new Error(`权限 ${key} 的空间策略只能用于空间能力`);
    declaredDefinitions.set(key, value);
  }
  for (const key of moduleKeys) delete definitions[key];
  moduleKeys.clear();
  for (const p of Object.keys(legacyCapabilities)) delete legacyCapabilities[p];
  Object.assign(legacyCapabilities, coreLegacy);
  for (const m of enabled) for (const [key, value] of Object.entries(m.capabilities ?? {})) {
    definitions[key] = value;
    moduleKeys.add(key);
    const legacy = value[3]?.legacySpacePermission;
    if (legacy) legacyCapabilities[legacy] = [...(legacyCapabilities[legacy] ?? []), key as Capability];
  }
  capabilityKeys.splice(0, capabilityKeys.length, ...Object.keys(definitions) as Capability[]);
});
const personal: Capability[] = ["ask.send", "conversations.view", "notifications.view", "runs.operate"];
function presetGrants(role: string, permissions: string[], cap: Capability) {
  if (role === "owner") return true;
  // 成员的观察 and 自己的技能: kept with the owner's other switches for members (`members.assist`), not in roles.
  if (assistKey(cap)) return false;
  // A role that lists the capability itself (a custom role, permissions.ts validPermissions).
  if (permissions.includes(cap)) return true;
  const policy = definitions[cap]?.[3];
  if (role === "observer" && (policy?.explicitOnly || policy?.observerDefault === false)) return false;
  // Only capabilities named by an actually held legacy permission, never inferred from the preset.
  if (policy?.explicitOnly) return permissions.some(p => legacyCapabilities[p.replace(/@\*$/, "")]?.includes(cap));
  if (cap === "agents.view") return role !== "observer";
  if (cap === "settings.members" && role === "admin") return true;
  if (cap === "remote.view" || cap === "remote.operate" || cap === "remote.browser") return permissions.includes(cap);
  if (cap.startsWith("settings.") && cap !== "settings.members") return (cap === "settings.members.view" && (role === "admin" || permissions.includes("users.manage")))
    || permissions.some(p => legacyCapabilities[p]?.includes(cap));
  if (role === "observer") return cap.endsWith(".view") || cap === "ask.send" || cap === "search.use";
  return personal.includes(cap) || permissions.some(p => legacyCapabilities[p.replace(/@\*$/, "")]?.includes(cap));
}
/**
 * Capabilities that are switches the owner keeps in `members.assist` (a default for every member, an
 * override per member; core/member-assist.ts) rather than grants of a role: 成员的观察 (`listen`,
 * docs/v2/context/team-work.md 第 3 节) and 自己的技能 (`skills`, docs/v2/context/personal-skills.md 第 2 节). The capability
 * reads the setting and the capability table writes it (auth/http.ts): one setting, shown in both places.
 * The default reaches ordinary people, not read-only observers; an override the owner set for someone
 * holds whatever their preset.
 */
export const LISTEN_OWN = "listen.own" satisfies Capability;
export const SKILLS_OWN = "skills.own" satisfies Capability;
export const ASSIST_CAPABILITIES = { [LISTEN_OWN]: "listen", [SKILLS_OWN]: "skills" } as const satisfies Partial<Record<Capability, keyof MemberAssist>>;
type AssistCapability = keyof typeof ASSIST_CAPABILITIES;
/** The `members.assist` switch behind a capability, or null for an ordinary one. */
export const assistKey = (cap: string) => (Object.hasOwn(ASSIST_CAPABILITIES, cap) ? ASSIST_CAPABILITIES[cap as AssistCapability] : null);
export const capabilityLabel = (cap: Capability) => definitions[cap][1];
const assistDefaultFor = (role: string, kind: string | undefined) => kind === "person" && role !== "observer" && role !== "owner";
function assistOverrides(app: App, userId: string, role: string): Override[] {
  const own = role === "owner" ? undefined : app.config.members.assist.people[userId];
  return (Object.keys(ASSIST_CAPABILITIES) as AssistCapability[]).flatMap((capability): Override[] => {
    const v = own?.[ASSIST_CAPABILITIES[capability]];
    return typeof v === "boolean" ? [{ capability, scope_kind: "global", scope_id: "", effect: v ? "allow" : "deny" }] : [];
  });
}

export function capabilityCatalog(app: App) {
  const presets = listRoles(app, "global");
  const assist = app.config.members.assist.defaults;
  return capabilityKeys.map(key => {
    const [scope, name, description, policy] = definitions[key];
    const split = key.lastIndexOf(".");
    const sw = assistKey(key);
    const granted = sw ? presets.filter(r => r.id === "owner" || (assist[sw] && assistDefaultFor(r.id, "person"))) : presets.filter(r =>
      presetGrants(r.id, r.permissions, key) || (key === "settings.members.view" && presetGrants(r.id, r.permissions, "settings.members")));
    return { key, scope, name, description, assignment: sw ? "member-assist" as const : "role" as const,
      explicitOnly: policy?.explicitOnly === true, area: key.slice(0, split), action: key === "settings.members" ? "manage" : key.slice(split + 1), presets: granted.map(r => r.id) };
  });
}
export type Override = { capability: Capability; scope_kind: "global" | "space"; scope_id: string; effect: "allow" | "deny" };
export function memberAccessProfile(app: App, userId: string) {
  const user = one<{ role: string; kind: string; active: number }>(app.db, "select role, kind, status='active' and disabled_at is null active from users where id=?", userId);
  const active = !!user?.active;
  return { preset: user?.role ?? "", kind: user?.kind, active,
    memberCredentials: active && user.kind === "person" && user.role !== "observer" };
}
/** Instance management and unrestricted space access are separate grants. */
export const ownerSeesAllSpaces = (app: App, role: string) => role === "owner" && app.config.members.ownerSeesPersonal;

/** Request-local snapshot. A null target requests only global capabilities. */
export function capabilityAccess(app: App, userId: string, targetSpace?: string | null) {
  const profile = memberAccessProfile(app, userId);
  const roles = new Map(listRoles(app).map(r => [r.id, r.permissions]));
  const { preset, active } = profile;
  const allSpaces = ownerSeesAllSpaces(app, preset);
  const consultation = profile.kind === "service" ? consultationSpaces(app, userId) : null;
  const grants = roles.get(preset) ?? [];
  const overrides = [
    ...all<Override>(app.db, "select capability,scope_kind,scope_id,effect from member_capability_overrides where user_id=? and revoked=0", userId).filter(o => !assistKey(o.capability)),
    ...assistOverrides(app, userId, preset),
  ];
  const spaces = targetSpace === null ? [] : all<{ id: string; kind: string; owner_id: string; mirror: number; parent_id: string }>(app.db,
    "select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces" + (targetSpace ? " where id=?" : ""), ...(targetSpace ? [targetSpace] : []));
  const memberships = new Map(targetSpace === null ? [] : all<{ space_id: string; role: string }>(app.db, "select space_id,role from space_members where user_id=?", userId).map(r => [r.space_id, roles.get(r.role === "owner" ? "manager" : r.role) ?? []]));
  const byId = new Map(spaces.map(s => [s.id, s]));
  const effects = new Map(overrides.map(o => [JSON.stringify([o.capability, o.scope_kind, o.scope_id]), o.effect]));
  const presetCaps = new Set(capabilityKeys.filter(c => presetGrants(preset, grants, c)));
  function source(cap: Capability, space?: string, own = false): string | null {
    if (!active || !isCapability(cap)) return null;
    if (consultation) {
      const shared = space && byId.get(space);
      return shared && shared.kind !== "personal" && consultation.includes(shared.id) && legacyCapabilities["space.read"].includes(cap)
        ? "spaceRole" : null;
    }
    const policy = definitions[cap][3];
    if (policy?.denyOnMirror && byId.get(space ?? "")?.mirror) return null;
    if (preset === "owner") {
      const s = space && byId.get(space);
      if (!allSpaces && space && (!s || (s.kind === "personal" && s.owner_id !== userId))) return null;
      return "preset";
    }
    const local: string[] = [];
    if (!globalCapability(cap)) {
      const s = byId.get(space ?? "");
      if (!s || (s.kind === "personal" && s.owner_id !== userId)) return null;
      // Everyone manages their own personal space: the 交办编码 of that role shows their coding there (work on
      // an item kept in it) only to someone who may delegate in another space.
      const role = memberships.get(s.id) ?? [];
      const codes = s.kind !== "personal" || [...memberships].some(([id, perms]) => id !== s.id && perms.includes("code.delegate"));
      local.push(...(codes ? role : role.filter(p => p !== "code.delegate")), ...memberships.get(s.parent_id) ?? []);
      if (!grants.includes("space.read@*") && !local.includes("space.read")) return null;
    }
    const global = effects.get(JSON.stringify([cap, "global", ""]));
    const localEffect = space && effects.get(JSON.stringify([cap, "space", space]));
    if (global === "deny" || localEffect === "deny") return null;
    if (global === "allow" || localEffect === "allow") return "override";
    if (cap === "settings.members.view") {
      const manage = source("settings.members");
      if (manage) return manage;
    }
    const sw = assistKey(cap);
    if (sw) return app.config.members.assist.defaults[sw] && assistDefaultFor(preset, profile.kind) ? "preset" : null;
    if (presetCaps.has(cap) || (own && ["items.view", "runs.view"].includes(cap))) return "preset";
    // Personal spaces have an automatic manager membership, including for read-only observers.
    if (preset === "observer" && byId.get(space ?? "")?.kind === "personal") return null;
    const legacyAllowed = preset !== "observer" || !(policy?.explicitOnly || policy?.observerDefault === false);
    if (local.some(p => p === cap || (legacyAllowed && legacyCapabilities[p]?.includes(cap)))) return "spaceRole";
    return null;
  }
  const hasMirror = spaces.some(s => s.mirror);
  const range = (cap: Capability, own = false) => active && isCapability(cap) && allSpaces && !(hasMirror && definitions[cap][3]?.denyOnMirror)
    ? null : spaces.filter(s => source(cap, s.id, own)).map(s => s.id);
  return { ...profile, overrides, source, range, spaces };
}
export const spacesWithCapability = (app: App, userId: string, cap: Capability) => capabilityAccess(app, userId).range(cap);
export function memberCapabilities(app: App, userId: string) {
  const access = capabilityAccess(app, userId);
  const caps = capabilityKeys.filter(c => globalCapability(c) && access.source(c));
  const scoped = capabilityKeys.filter(c => !globalCapability(c));
  const spaceCaps = Object.fromEntries(scoped.map(c => [c, access.range(c) ?? "*"]));
  const ownSpaceCaps = Object.fromEntries((["items.view", "runs.view"] as const).map(c => [c, access.range(c, true) ?? "*"]));
  const effective = Object.fromEntries(capabilityKeys.map(c => [c, globalCapability(c) ? access.source(c) : Object.fromEntries(access.spaces.flatMap(s => {
    const from = access.source(c, s.id);
    return from ? [[s.id, from]] : [];
  }))]));
  return { preset: access.preset, spaceRoleGrants: access.preset === "observer" ? "catalogOnly" : "legacyAndCatalog", overrides: access.overrides, caps, spaceCaps, ownSpaceCaps, effective };
}
