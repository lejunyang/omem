import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { OWNER } from "../../../core/users.ts";
import { backendCapabilities, backendCloudLevel, runsProtectedCommands } from "./capabilities.ts";
import { runClasses, type RunClass } from "../run/run-classes.ts";
import { doubaoAuthorizationReason, doubaoTokenSource } from "../../../adapters/backends/doubao/doubao-auth.ts";

/** Defaults widen with confirmed capabilities; an explicit list stays authoritative. */
export function doubaoAllowedClasses(profile: Pick<AgentProfile, "allowClasses">, level = 0): string[] {
  return profile.allowClasses ?? ["chat", "writing", "lint", "routine", ...(level >= 2 ? ["watch", "agents"] : []), ...(level >= 3 ? ["coding", "review"] : [])];
}
export function backendAllowedClasses(profile: AgentProfile, app?: App, userId = OWNER) {
  return profile.transport === "doubao" ? doubaoAllowedClasses(profile, app ? backendCloudLevel(app, profile, userId) : 0) : profile.allowClasses;
}
/** Hard constraints apply to explicit picks, automatic choice and every fallback. */
export function backendEligibilityReason(app: App, profile: AgentProfile, o: { userId?: string; classId?: RunClass; cloud?: boolean; guest?: boolean; protectedCommands?: boolean; protectedCommandWrite?: boolean; repositoryCount?: number }) {
  const classes = backendAllowedClasses(profile, app, o.userId);
  const classId = o.classId ?? "agents";
  if (o.cloud === false && backendCapabilities(profile).where === "cloud") return "这个档案设置 cloud: false，只派给本机后端";
  if (profile.transport === "doubao" && (o.guest || !doubaoTokenSource(app, o.userId ?? OWNER, profile))) return doubaoAuthorizationReason(app, o.guest ? "guest" : o.userId ?? OWNER);
  if (profile.transport === "doubao" && o.protectedCommandWrite) return "需要审批的命令写操作只派给本机后端";
  if (profile.transport === "doubao" && o.protectedCommands && !runsProtectedCommands(profile, app, o.userId, true)) return "本次需要只读命令行：请先探测到 L2 并开启 cloudCommands";
  if (profile.transport === "doubao" && ["coding", "review"].includes(classId)) {
    if (backendCloudLevel(app, profile, o.userId ?? OWNER) < 3) return "豆包云端编码和评审需要已确认的 L3";
    if (!app.config.agents.cloudTools.git) return "豆包云端编码和评审需要开启 agents.cloudTools.git";
    if ((o.repositoryCount ?? 0) > 1) return "豆包云端一轮只支持一个仓库，多仓库交办需使用本机后端";
  }
  if (classes && !classes.includes(classId)) return `${profile.id} 不接 ${runClasses[classId].name}；允许类别：${classes.join("、") || "无"}`;
}

/**
 * The repositories a coding run works in: a round's own (`repos`, or the worktrees it made), else
 * those of the round it continues, helps (`helperOf`) or reviews (`codeRunId`).
 */
export function workRepos(app: App, runId: string | null): string[] {
  let id = runId;
  for (let i = 0; id && i < 8; i++) {
    const r = one<{ input: string; output: string }>(app.db, "select input, output from runs where id = ?", id);
    if (!r) break;
    const inp = json<Record<string, unknown>>(r.input, {});
    const out = json<Record<string, unknown>>(r.output, {});
    if (Array.isArray(inp.repos) && inp.repos.length) return inp.repos.filter((x): x is string => typeof x === "string");
    if (Array.isArray(out.worktrees) && out.worktrees.length) return [...new Set((out.worktrees as { space?: string }[]).flatMap((w) => (w.space ? [w.space] : [])))];
    const next = inp.codeRunId ?? inp.helperOf ?? inp.continueFrom;
    id = typeof next === "string" ? next : null;
  }
  return [];
}
