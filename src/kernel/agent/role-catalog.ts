import { modules, onModuleSync } from "../modules/sync.ts";
import { HttpError } from "../../core/util.ts";

const coreNames = [
  "supervisor",
  "commit-claim",
  "item-follow",
  "flow-reconcile",
  "assistant",
  "researcher",
  "ingest",
  "archivist",
  "archive-rule-writer",
  "ai-policy-writer",
  "wiki-planner",
  "wiki-writer",
  "wiki-linter",
  "wiki-organizer",
  "wiki-checker",
  "heartbeat",
  "dreamer",
  "coder",
  "reviewer",
  "tutor",
  "brief",
  "curator",
  "triager",
  "distiller",
  "distill-scout",
  "file-scout",
  "miss-scout",
  "asks-writer",
  "summarizer",
  "memory-reviewer",
  "note-reviewer",
  "memory-organizer",
  "skill-organizer",
  "coach",
  "gatekeeper",
  "front-desk",
  "pair-scout",
  "pair-checker", "pair-watcher",
  "guest",
  "review-business",
  "review-arch",
  "review-style",
  "review-history",
  "review-simplify",
  "review-lead",
  "replay-judge",
  "eval-judge",
  "kb-scout",
  "req-splitter",
  "business-analyst",
  "tech-designer",
  "mention-triage",
  "work-state",
  "listen-coach",
  "outcome-reviewer",
  "first-look",
  "tab-organizer",
  "listen-triage",
] as const;
export interface ModuleRoles {}
export type RoleName = (typeof coreNames)[number] | keyof ModuleRoles;
export const roleNames: RoleName[] = [...coreNames];

/**
 * The built-in roles by what they are for, in the order the Agent page lists them. Every role is in
 * exactly one group (test/role-groups.test.ts); a new role goes into the group of its use.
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

onModuleSync(enabled => {
  disabled.clear();
  files.clear();
  roleNames.splice(coreNames.length);
  roleGroups.forEach((g, i) => g.roles.splice(coreGroups[i].roles.length));
  upkeepRoles.clear();
  for (const name of coreUpkeep) upkeepRoles.add(name);
  for (const m of modules()) for (const { name, file, group, upkeep } of m.roles ?? []) {
    const g = roleGroups.find(g => g.id === group);
    if (!g || !name.startsWith(m.id + "-") || !/^[a-z0-9-]+$/.test(name) || declaredRole(name))
      throw new Error(`模块 ${m.id} 的角色或分组有误：${name} / ${group}`);
    if (!enabled.includes(m)) { disabled.set(name, m.id); continue; }
    roleNames.push(name as RoleName);
    files.set(name, file);
    g.roles.push(name as RoleName);
    if (upkeep) upkeepRoles.add(name);
  }
});
