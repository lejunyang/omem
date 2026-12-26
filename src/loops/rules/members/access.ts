import type { App } from "../../../core/app.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { memberAccessProfile } from "../../../kernel/identity/capabilities.ts";
import type { Rule } from "../types.ts";
import { ruleVisible } from "../visibility.ts";

type Definition = Pick<Rule, "spaceId" | "actions" | "conditions" | "trigger" | "conversationId" | "origin">;
export async function sharedRuleGrant(app: App, userId: string, spaceId: string | undefined, edit: boolean) {
  if (!spaceId) return false;
  // A read-only observer never maintains rules, even with an explicit grant (routes here are "handler").
  if (edit && (await memberAccessProfile(app, userId)).preset === "observer") return false;
  const s = await findSpace(app, spaceId);
  return !!s && s.kind !== "personal" && s.kind !== "worktree" && await can(app, userId, "space.read", spaceId)
    && (await can(app, userId, "rules.space.edit", spaceId) || (!edit && await can(app, userId, "rules.space.view", spaceId)));
}
// A shared-space grant doesn't allow changing a delivery address, code or a loaned identity.
// Existing owner-only definitions stay readable as summaries, not as executable content.
export function delegatedDefinition(r: Definition) {
  return !!r.spaceId && r.trigger.event !== "meeting" && !r.origin && !r.conversationId && ruleVisible(r, new Set([r.spaceId]))
    && r.actions.every(a => !["script", "probe", "forward", "context", "guest", "invite-bot", "meeting-bot", "wake", "wait-message"].includes(a.type)
      && (a.type !== "agent" || (!a.fullAccess && !a.runAs?.length && !a.runAsAnyone && !a.probes?.length && !a.handover)));
}
export async function ruleAccess(app: App, actor: string, r: Rule, allowed: Set<string> | null) {
  if (!ruleVisible(r, allowed)) return { view: false, edit: false, detail: false };
  const globalEdit = await can(app, actor, "rules.edit");
  const local = !r.temporary && await sharedRuleGrant(app, actor, r.spaceId, false);
  const edit = !r.temporary && (globalEdit || (local && delegatedDefinition(r) && await sharedRuleGrant(app, actor, r.spaceId, true)));
  return { view: !r.temporary && (await can(app, actor, "rules.view") || local), edit, detail: globalEdit };
}
export async function requireRuleEdit(app: App, actor: string, r: Rule, allowed: Set<string> | null) {
  const access = await ruleAccess(app, actor, r, allowed);
  if (access.edit) return;
  if (!access.view) throw new HttpError(404, "没有这条规则");
  throw new HttpError(403, "不能修改这条规则；跨空间、投递目标、身份或脚本由实例规则管理员维护");
}
