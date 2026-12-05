import type { App } from "../core/app.ts";
import type { AgentProfile } from "../core/config.ts";
import { OWNER } from "../core/users.ts";
import { backendCapabilities } from "./capabilities.ts";
import { runClasses, type RunClass } from "./run-classes.ts";
import { doubaoAuthorizationReason, doubaoTokenSource } from "./doubao-auth.ts";

/** Phase one defaults; later identity levels can widen this in one place. */
export function doubaoAllowedClasses(profile: Pick<AgentProfile, "allowClasses">): string[] {
  return profile.allowClasses ?? ["chat", "writing", "lint", "routine"];
}
export function backendAllowedClasses(profile: Pick<AgentProfile, "transport" | "allowClasses">) {
  return profile.transport === "doubao" ? doubaoAllowedClasses(profile) : profile.allowClasses;
}
/** Hard constraints apply to explicit picks, automatic choice and every fallback. */
export function backendEligibilityReason(app: App, profile: AgentProfile, o: { userId?: string; classId?: RunClass; cloud?: boolean; guest?: boolean }) {
  const classes = backendAllowedClasses(profile);
  const classId = o.classId ?? "agents";
  if (o.cloud === false && backendCapabilities(profile).where === "cloud") return "这个档案设置 cloud: false，只派给本机后端";
  if (profile.transport === "doubao" && (o.guest || !doubaoTokenSource(app, o.userId ?? OWNER, profile))) return doubaoAuthorizationReason(app, o.guest ? "guest" : o.userId ?? OWNER);
  if (classes && !classes.includes(classId)) return `${profile.id} 不接 ${runClasses[classId].name}；允许类别：${classes.join("、") || "无"}`;
}
