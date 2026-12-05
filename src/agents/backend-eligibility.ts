import type { App } from "../core/app.ts";
import type { AgentProfile } from "../core/config.ts";
import { OWNER } from "../core/users.ts";
import { backendCapabilities, backendCloudLevel, runsProtectedCommands } from "./capabilities.ts";
import { runClasses, type RunClass } from "./run-classes.ts";
import { doubaoAuthorizationReason, doubaoTokenSource } from "./doubao-auth.ts";

/** Phase one defaults; later identity levels can widen this in one place. */
export function doubaoAllowedClasses(profile: Pick<AgentProfile, "allowClasses">, level = 0): string[] {
  return profile.allowClasses ?? ["chat", "writing", "lint", "routine", ...(level >= 2 ? ["watch", "agents"] : [])];
}
export function backendAllowedClasses(profile: AgentProfile, app?: App, userId = OWNER) {
  return profile.transport === "doubao" ? doubaoAllowedClasses(profile, app ? backendCloudLevel(app, profile, userId) : 0) : profile.allowClasses;
}
/** Hard constraints apply to explicit picks, automatic choice and every fallback. */
export function backendEligibilityReason(app: App, profile: AgentProfile, o: { userId?: string; classId?: RunClass; cloud?: boolean; guest?: boolean; protectedCommands?: boolean; protectedCommandWrite?: boolean }) {
  const classes = backendAllowedClasses(profile, app, o.userId);
  const classId = o.classId ?? "agents";
  if (o.cloud === false && backendCapabilities(profile).where === "cloud") return "这个档案设置 cloud: false，只派给本机后端";
  if (profile.transport === "doubao" && (o.guest || !doubaoTokenSource(app, o.userId ?? OWNER, profile))) return doubaoAuthorizationReason(app, o.guest ? "guest" : o.userId ?? OWNER);
  if (profile.transport === "doubao" && o.protectedCommandWrite) return "需要审批的命令写操作只派给本机后端";
  if (profile.transport === "doubao" && o.protectedCommands && !runsProtectedCommands(profile, app, o.userId, true)) return "本次需要只读命令行：请先探测到 L2 并开启 cloudCommands";
  if (profile.transport === "doubao" && ["coding", "review"].includes(classId)) return "豆包云端编码和评审需要 L3，本期只到 L2";
  if (classes && !classes.includes(classId)) return `${profile.id} 不接 ${runClasses[classId].name}；允许类别：${classes.join("、") || "无"}`;
}
