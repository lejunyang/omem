import type { CapabilityDefinition } from "../modules/manifest.ts";
import { modules, onModuleSync } from "../modules/sync.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { GLOBAL_PERMS, listRoles, SPACE_PERMS } from "./permissions.ts";
import { consultationSpaces } from "./consultation.ts";
import type { MemberAssist } from "../../core/config.ts";

import { sectionNames, sections, type Section } from "./settings-sections.ts";

type SettingsCapability = `settings.${Section}.${"view" | "edit"}`;
/** What each settings area holds, in the words of the settings page. */
const sectionContents: Record<Section, string> = {
  knowledge: "材料采集与入库、Wiki、记忆、检索和归档", assistant: "通知与打扰、代你回复、推进工作、自检与复盘、定时任务",
  ai: "后端与模型、并发、AI 规则、外部搜索和插件", channels: "飞书等渠道、设备和分享", members: "成员的助手默认值和登录方式",
  security: "审批、凭据、受保护命令和访问规则", system: "语言、预览、模块开关和数据库",
};
const settingsDefinitions = Object.fromEntries(sections.flatMap(section =>
  (["view", "edit"] as const).map(action => [`settings.${section}.${action}`,
    ["global", `${action === "view" ? "看" : "改"}${sectionNames[section]}设置`,
      action === "view" ? `只能看：${sectionContents[section]}。` : `能改：${sectionContents[section]}。标着只有主人能改的项除外${section === "security" || section === "system" ? "；这一项只有主人能给" : ""}。`]]))) as Record<SettingsCapability, ["global", string, string]>;

/**
 * Name and explanation of every capability: the only copy, shown in the role editor and a member's 能做什么 and
 * quoted by refusals. The name says what it does by itself; the explanation (a tooltip) says where it stops.
 */
const coreDefinitions = {
  ...settingsDefinitions,
  "settings.members.view": ["global", "看成员设置", "只能看成员的助手默认值和登录方式，看不到成员名单。"],
  "settings.members.edit": ["global", "改成员设置", "改主人放开的成员设置。不能管理成员，也不能改登录方式；这一项只有主人能给。"],
  "sources.digest": ["space", "整理已有材料", "让助手整理这个空间里已经采进来的材料。还要有这个空间的“看材料”和“写记忆、事项和方案”，要改材料级别再加“改材料”。", { denyOnMirror: true }],
  "schedules.run": ["global", "手动触发定时任务", "立即执行一次实例的定时任务，不能改时间和参数。", { explicitOnly: true }],
  "work.view": ["space", "看工作线", "看主人放在这个空间里的工作线、变化和下一步。自己的线一直能看。"],
  "items.view": ["space", "看别人的事项", "看空间里别人的事项和进展。自己的事项一直能看。"],
  "items.operate": ["space", "更新事项进展", "改自己事项的状态和进展。", { denyOnMirror: true }],
  "items.edit": ["space", "改事项", "新建事项，改自己事项的内容、材料、业务对象和上级事项。", { denyOnMirror: true }],
  "sources.view": ["space", "看材料", "看空间里的文档、聊天记录、代码等材料原文。"],
  "sources.edit": ["space", "改材料", "导入材料、加标注，改单份材料的关注程度和可编辑的内容。", { denyOnMirror: true }],
  "sources.levels.edit": ["space", "改材料分级规则", "为这个空间设置长期分级规则。重算已有材料还需能改材料。", { explicitOnly: true, denyOnMirror: true }],
  "sources.levels.manage": ["global", "改全局分级规则", "设置影响全实例后续入库的默认分级规则。", { explicitOnly: true }],
  "search.use": ["space", "检索", "在能读的空间里搜索。"],
  "wiki.view": ["space", "看知识页", "看空间的 Wiki 页面。"],
  "memories.view": ["space", "看记忆", "看空间里记下来的事实、偏好和决定。"],
  "requirements.view": ["space", "看需求", "看需求和测试结果。"],
  "designs.view": ["space", "看方案", "看方案和已经定下的决定。"],
  "rules.probes.suggest": ["global", "提议预查脚本", "提交只读查询草稿，完整代码由本机账号持有人确认。不能直接保存或执行。", { explicitOnly: true }],
  "rules.view": ["global", "看所有规则", "看全局规则和能读的空间的规则。"],
  "rules.edit": ["global", "改所有规则", "新建、编辑和删除规则，不限某个空间。只想让人改一个空间的规则，用“改空间规则”。"],
  "flows.view": ["space", "看流程", "看流程定义、进行中的流程和看板。"],
  "flows.operate": ["space", "推进流程", "推进自己事项上的流程。", { denyOnMirror: true }],
  "runs.view": ["space", "看别人的运行", "看空间里别人发起的运行记录，只能看。自己的运行一直能看。"],
  "runs.operate": ["space", "操作自己的运行", "停止、重试自己发起的运行，删除它的产物。要操作别人的，用“管所有人的运行”。"],
  "browser.view": ["global", "连接自己的浏览器", "用自己的扩展令牌连接 Chrome，查看在线设备、允许站点和名单内的标签页。", { explicitOnly: true }],
  "browser.overview": ["global", "查看全部标签页", "读取本人的完整标签页清单并提议整理，扩展也须允许。", { explicitOnly: true }],
  "browser.read": ["global", "读取网页", "读取自己浏览器名单内的页面、字段或截图。", { explicitOnly: true }],
  "browser.act": ["global", "操作网页", "在允许的页面点击、输入、导航或上传本轮可用文件。", { explicitOnly: true }],
  "browser.fetch": ["global", "发起网页查询", "从已允许的网页发送同源请求，使用自己的登录。", { explicitOnly: true }],
  "browser.fetch.write": ["global", "发起网页写请求", "配合网页查询权限提交写请求，仍受操作规则和在场检查。", { explicitOnly: true }],
  "browser.replay": ["global", "回放网页操作", "按可用技能执行固定步骤，还要有网页读取和操作权限。", { explicitOnly: true }],
  "browser.login.view": ["global", "查看浏览器登录档案", "查看自己的档案名称和状态，不含保存的登录值。", { explicitOnly: true }],
  "browser.login.manage": ["global", "管理浏览器登录档案", "提议登录态设定、保存或切换自己的档案，仍需在场或确认。", { explicitOnly: true }],
  "browser.rules.suggest": ["global", "提议网页操作规则", "只能交草稿，由安全设置的决策人决定是否启用。", { explicitOnly: true }],
  "desktop.recordings.bodies": ["global", "查看录制请求正文", "配合录制远程操作权限，查看本人录制的请求和响应正文。", { explicitOnly: true }],
  "code.work.view": ["space", "看编码", "看编码交办、每一轮的过程和修改项。"],
  "code.review.view": ["space", "看评审", "看评审提的问题和代码差异。"],
  "conversations.view": ["global", "看自己的对话", "看自己和助手的对话记录，看不到别人的。"],
  "peers.search": ["space", "检索共享的远端空间", "在这个镜像空间对应的订阅里检索。只能看已授权的材料、页面或记忆。", { explicitOnly: true }],
  "peers.pull": ["space", "取回共享的远端材料", "把已检索的材料取到对应的只读镜像。仅在线引用的空间不能取回。", { explicitOnly: true }],
  "media.images.generate": ["global", "使用图片生成模型", "按张申请使用本机配置的图片模型。计费账号持有人同意后才发送描述。", { explicitOnly: true }],
  "agents.view": ["global", "看技能与助手档案", "看已发布的技能、Agent 档案和可选的 AI 后端。改要用“管理助手”。"],
  "profiles.changes.view": ["global", "查看授权范围内的助手改动", "看自己有权读的改动和提议。涉及别人的档案提议还需要决定权。", { explicitOnly: true }],
  "profiles.proposals.edit": ["global", "修改待定档案提议", "从指定提议打开对话，修改提示词或设置草稿。还需管理助手，生效仍要有人确认。", { explicitOnly: true }],
  "profiles.proposals.decide": ["global", "决定档案改动提议", "复盘提出改 Agent 档案的提示词或设置时收到通知，看改动前后，决定采不采纳。看不到档案的其他正文和学习历史；只有主人能给。", { explicitOnly: true }],
  "ask.send": ["global", "提问", "在自己的对话里向助手提问。"],
  "notifications.view": ["global", "看自己的通知", "看发给自己的通知。"],
  "metrics.view": ["space", "看工作指标", "看空间里项目或业务的指标和变化，不是助手的运行次数和 Token。"],
  "remote.view": ["global", "看远程会话", "看别人授权给他的远程会话。"],
  "remote.operate": ["global", "操作远程会话", "操作别人授权给他的远程会话。"],
  "remote.devices": ["global", "使用插件设备", "从向成员开放的设备池里选设备，操作和归还。不能连服务机上的手机，也不能手填 ADB 地址。"],
  "remote.browser": ["global", "用自己的远程浏览器", "在远程页开自己的浏览器，保存自己的登录。不能连桌面，也打不开运行 omem 的机器上的地址。"],
  "settings.members": ["global", "管理成员", "看成员名单，邀请和停用普通成员，给他们分配自己也有的权限。建角色、改登录身份只有主人能做。"],
  "listen.own": ["global", "观察自己的群", "建自己的关注：看自己采集的群和机器人也在的群，按他自己的身份分诊和处理，回复只出草稿给他确认。"],
  "skills.own": ["global", "建自己的技能", "建只有自己的助手会用的技能（说明文字和参考资料，不带脚本），可以提给团队。别的成员看不到，主人看得到。"],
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

/**
 * What a role gives without its box being ticked: `everyone` is what any member has whatever the role lists,
 * `includedIn` the permissions that bring the capability along. Asked of `presetGrants` itself, so the role
 * editor's locked boxes always agree with what the role really gives.
 */
function impliedBy(key: Capability) {
  const gives = (perms: string[]) => presetGrants("", perms, key) || (key === "settings.members.view" && presetGrants("", perms, "settings.members"));
  const everyone = !assistKey(key) && gives([]);
  return { everyone, includedIn: everyone ? [] : [...new Set([...Object.keys(GLOBAL_PERMS), ...Object.keys(SPACE_PERMS), "settings.members"])].filter(p => p !== key && gives([p])) };
}

export async function capabilityCatalog(app: App) {
  const presets = await listRoles(app, "global");
  const assist = app.config.members.assist.defaults;
  return capabilityKeys.map(key => {
    const [scope, name, description, policy] = definitions[key];
    const split = key.lastIndexOf(".");
    const sw = assistKey(key);
    const granted = sw ? presets.filter(r => r.id === "owner" || (assist[sw] && assistDefaultFor(r.id, "person"))) : presets.filter(r =>
      presetGrants(r.id, r.permissions, key) || (key === "settings.members.view" && presetGrants(r.id, r.permissions, "settings.members")));
    return { key, scope, name, description, assignment: sw ? "member-assist" as const : "role" as const,
      explicitOnly: policy?.explicitOnly === true, ...impliedBy(key), area: key.slice(0, split), action: key === "settings.members" ? "manage" : key.slice(split + 1), presets: granted.map(r => r.id) };
  });
}
export type Override = { capability: Capability; scope_kind: "global" | "space"; scope_id: string; effect: "allow" | "deny" };
export async function memberAccessProfile(app: App, userId: string) {
  const user = await one<{ role: string; kind: string; active: number }>(app.db, "select role, kind, status='active' and disabled_at is null active from users where id=?", userId);
  const active = !!user?.active;
  return { preset: user?.role ?? "", kind: user?.kind, active,
    memberCredentials: active && user.kind === "person" && user.role !== "observer" };
}
/** Instance management and unrestricted space access are separate grants. */
export const ownerSeesAllSpaces = (app: App, role: string) => role === "owner" && app.config.members.ownerSeesPersonal;

/** Request-local snapshot. A null target requests only global capabilities. */
export async function capabilityAccess(app: App, userId: string, targetSpace?: string | null) {
  const profile = await memberAccessProfile(app, userId);
  const roles = new Map((await listRoles(app)).map(r => [r.id, r.permissions]));
  const { preset, active } = profile;
  const allSpaces = ownerSeesAllSpaces(app, preset);
  const consultation = profile.kind === "service" ? await consultationSpaces(app, userId) : null;
  const grants = roles.get(preset) ?? [];
  const overrides = [
    ...(await all<Override>(app.db, "select capability,scope_kind,scope_id,effect from member_capability_overrides where user_id=? and revoked=0", userId)).filter(o => !assistKey(o.capability)),
    ...assistOverrides(app, userId, preset),
  ];
  const spaces = targetSpace === null ? [] : await all<{ id: string; kind: string; owner_id: string; mirror: number; parent_id: string }>(app.db,
    "select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces" + (targetSpace ? " where id=?" : ""), ...(targetSpace ? [targetSpace] : []));
  const memberships = new Map(targetSpace === null ? [] : (await all<{ space_id: string; role: string }>(app.db, "select space_id,role from space_members where user_id=?", userId)).map(r => [r.space_id, roles.get(r.role === "owner" ? "manager" : r.role) ?? []]));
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
export const spacesWithCapability = async (app: App, userId: string, cap: Capability) => (await capabilityAccess(app, userId)).range(cap);
export async function memberCapabilities(app: App, userId: string) {
  const access = await capabilityAccess(app, userId);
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
