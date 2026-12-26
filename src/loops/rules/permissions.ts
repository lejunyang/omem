import type { App } from "../../core/app.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { RULE_CHANNEL } from "./actions.ts";
import { permissionCheck, type RulePermissionInput } from "./channel-points.ts";

/**
 * What a rule needs from its channel, checked right after it is saved: each gap comes with where to fix
 * it (a console page, a login link); what cannot be read from outside is listed as notes.
 */
export type PermissionIssue = { who: string; problem: string; scopes?: string[]; link?: string; linkText?: string };
export type PermissionReport = { issues: PermissionIssue[]; notes: string[]; ok: string[] };

/**
 * The check is the channel's (Feishu registers it, hooks/rules-actions.ts). It reads Feishu as whoever is
 * calling now, as before: the page asks with lark-cli's own login, save_rule with that tool call's identity.
 * With the Feishu module off there is nothing to check.
 */
export async function rulePermissions(app: App, rule: RulePermissionInput): Promise<PermissionReport> {
  const check = permissionCheck(RULE_CHANNEL);
  if (!check) return { issues: [], notes: [], ok: [] };
  // Rules belong to this installation's account (account.ts).
  const { userId } = await hostAccount(app);
  return check.check(app, { userId, loginUserId: userId, decisionUserId: userId }, rule);
}

/** The report as text for the assistant to pass on. */
export function permissionText(p: PermissionReport) {
  return [
    p.issues.length ? `权限检查：还缺 ${p.issues.length} 项` : "权限检查：需要的权限都在",
    ...p.issues.map((i) => `- ${i.who}：${i.problem}${i.scopes?.length ? `（${i.scopes.join("、")}）` : ""}${i.link ? ` ${i.linkText ?? "链接"}：${i.link}` : ""}`),
    ...p.notes.map((n) => `- 注意：${n}`),
  ].join("\n");
}
