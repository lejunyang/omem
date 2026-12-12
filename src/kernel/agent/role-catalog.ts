import { modules, onModuleSync } from "../modules/sync.ts";
import { HttpError } from "../../core/util.ts";

// 角色的登记顺序不随目录调整。这里只定位常驻角色，可关闭模块的角色仍由清单提供。
const coreRoles = [
  ["supervisor", "loops/supervise"],
  ["commit-claim", "loops/flows"],
  ["item-follow", "loops/flows"],
  ["flow-reconcile", "loops/flows"],
  ["assistant", "loops/chat"],
  ["researcher", "loops/chat"],
  ["ingest", "context/sources"],
  ["archivist", "context/sources"],
  ["archive-rule-writer", "context/sources"],
  ["ai-policy-writer", "kernel/agent"],
  ["wiki-planner", "context/wiki"],
  ["wiki-writer", "context/wiki"],
  ["wiki-linter", "context/wiki"],
  ["wiki-organizer", "context/wiki"],
  ["wiki-checker", "context/wiki"],
  ["heartbeat", "loops/supervise"],
  ["dreamer", "context/memory"],
  ["coder", "loops/coding"],
  ["reviewer", "loops/coding"],
  ["tutor", "loops/learn"],
  ["brief", "loops/supervise"],
  ["curator", "loops/intake"],
  ["triager", "context/sources"],
  ["distiller", "context/wiki"],
  ["distill-scout", "context/wiki"],
  ["file-scout", "context/wiki"],
  ["miss-scout", "context/wiki"],
  ["asks-writer", "context/search"],
  ["summarizer", "loops/chat"],
  ["memory-reviewer", "context/memory"],
  ["note-reviewer", "context/memory"],
  ["memory-organizer", "context/memory"],
  ["skill-organizer", "context/skills"],
  ["coach", "loops/improve"],
  ["gatekeeper", "loops/chat"],
  ["front-desk", "loops/chat"],
  ["pair-scout", "loops/chat"],
  ["pair-checker", "loops/chat"],
  ["pair-watcher", "loops/chat"],
  ["guest", "loops/chat"],
  ["review-business", "loops/coding"],
  ["review-arch", "loops/coding"],
  ["review-style", "loops/coding"],
  ["review-history", "loops/coding"],
  ["review-simplify", "loops/coding"],
  ["review-lead", "loops/coding"],
  ["replay-judge", "loops/improve"],
  ["eval-judge", "loops/improve"],
  ["kb-scout", "adapters/channels/lark"],
  ["req-splitter", "loops/coding"],
  ["business-analyst", "loops/coding"],
  ["tech-designer", "loops/designs"],
  ["mention-triage", "loops/mentions"],
  ["work-state", "context/work"],
  ["listen-coach", "loops/intake"],
  ["outcome-reviewer", "loops/improve"],
  ["first-look", "loops/rules"],
  ["tab-organizer", "adapters/remote"],
  ["listen-triage", "loops/intake"],
] as const;
const coreNames = coreRoles.map(([name]) => name);
const coreFiles = new Map<string, URL>(coreRoles.map(([name, dir]) => [name, new URL(`../../${dir}/roles/${name}.md`, import.meta.url)]));
coreFiles.set("_common", new URL("./roles/_common.md", import.meta.url));
export interface ModuleRoles {}
export type RoleName = (typeof coreNames)[number] | keyof ModuleRoles;
export const roleNames: RoleName[] = [...coreNames];

/**
 * The built-in roles by what they are for, in the order the Agent page lists them. Every role is in
 * exactly one group (test/kernel/agent/role-groups.test.ts); a new role goes into the group of its use.
 */
const coreGroups: readonly { id: string; title: string; roles: readonly RoleName[] }[] = [
  { id: "research", title: "调研", roles: ["researcher"] },
  { id: "chat", title: "对话与代答", roles: ["assistant", "front-desk", "pair-scout", "pair-checker", "pair-watcher", "gatekeeper", "guest", "first-look", "mention-triage", "listen-triage", "summarizer", "tab-organizer"] },
  { id: "work", title: "事项与流程", roles: ["heartbeat", "brief", "item-follow", "flow-reconcile", "commit-claim", "work-state", "supervisor"] },
  { id: "code", title: "编码与评审", roles: ["req-splitter", "business-analyst", "tech-designer", "coder", "reviewer", "review-lead", "review-business", "review-arch", "review-history", "review-simplify", "review-style"] },
  { id: "intake", title: "采集与归档", roles: ["ingest", "archivist", "archive-rule-writer", "triager", "curator", "kb-scout", "note-reviewer"] },
  { id: "wiki", title: "Wiki", roles: ["wiki-planner", "wiki-writer", "wiki-checker", "wiki-linter", "wiki-organizer", "distiller", "distill-scout", "file-scout", "miss-scout", "asks-writer", "tutor"] },
  { id: "memory", title: "记忆与技能", roles: ["dreamer", "memory-reviewer", "memory-organizer", "skill-organizer"] },
  { id: "improve", title: "复盘与改进", roles: ["coach", "listen-coach", "replay-judge", "eval-judge", "outcome-reviewer", "ai-policy-writer"] },
];

export const roleGroupOf = (name: string) => roleGroups.find((g) => (g.roles as readonly string[]).includes(name));

/**
 * Roles whose job is keeping the knowledge in order (taking material in, writing and checking pages,
 * reviewing and filing memories). When they look memories up it is to avoid writing one twice, not to
 * answer with it, so recall accounting keeps them apart (memory/recall-stats.ts) and their runs are
 * not handed memories unasked (runner.ts).
 */
const coreUpkeep: ReadonlySet<string> = new Set<RoleName>([
  "ingest", "archivist", "archive-rule-writer", "wiki-planner", "wiki-writer", "wiki-linter", "wiki-organizer", "wiki-checker",
  "asks-writer", "dreamer", "curator", "triager", "distiller", "summarizer", "memory-reviewer", "note-reviewer", "memory-organizer", "skill-organizer", "item-follow", "coach",
  "replay-judge", "eval-judge", "kb-scout", "req-splitter", "tutor", "work-state", "pair-scout", "pair-checker", "pair-watcher",
]);


export const roleGroups = coreGroups.map(g => ({ ...g, roles: [...g.roles] }));
export const upkeepRoles = new Set(coreUpkeep);
const files = new Map<string, URL>();
const disabled = new Map<string, string>();
export const declaredRole = (name: string) => disabled.has(name) || roleNames.includes(name as RoleName);

export function moduleRoleFile(name: string) {
  const id = disabled.get(name);
  if (id) throw new HttpError(404, `模块 ${id} 已关闭，不能使用角色 ${name}`);
  return files.get(name);
}

export function roleFile(name: string) {
  const file = moduleRoleFile(name) ?? coreFiles.get(name);
  if (!file) throw new HttpError(400, `未知角色：${name}`);
  return file;
}

onModuleSync(enabled => {
  const owners = new Map<string, string>();
  for (const m of modules()) {
    for (const name of m.adopts?.roles ?? []) {
      if (coreNames.some(n => n === name)) throw new Error(`模块 ${m.id} 接管的角色仍在核心清单里：${name}`);
      if (!m.roles?.some(r => r.name === name)) throw new Error(`模块 ${m.id} 接管的角色未声明：${name}`);
    }
    for (const { name, group } of m.roles ?? []) {
      if (!coreGroups.some(g => g.id === group) || (!name.startsWith(m.id + "-") && !m.adopts?.roles?.includes(name)) || !/^[a-z0-9-]+$/.test(name) || coreNames.some(n => n === name))
        throw new Error(`模块 ${m.id} 的角色或分组有误：${name} / ${group}`);
      const owner = owners.get(name);
      if (owner) throw new Error(`模块 ${m.id} 与模块 ${owner} 的角色重复：${name}`);
      owners.set(name, m.id);
    }
  }
  disabled.clear();
  files.clear();
  roleNames.splice(coreNames.length);
  roleGroups.forEach((g, i) => g.roles.splice(coreGroups[i].roles.length));
  upkeepRoles.clear();
  for (const name of coreUpkeep) upkeepRoles.add(name);
  for (const m of modules()) for (const { name, file, group, upkeep } of m.roles ?? []) {
    const g = roleGroups.find(g => g.id === group);
    if (!enabled.includes(m)) { disabled.set(name, m.id); continue; }
    roleNames.push(name as RoleName);
    files.set(name, file);
    g!.roles.push(name as RoleName);
    if (upkeep) upkeepRoles.add(name);
  }
});
