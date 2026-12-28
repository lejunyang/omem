import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { activeUser, findUser } from "../../../../core/users.ts";
import { audit } from "../../../identity/permissions.ts";
import { addRunEvent } from "../../../agent/run/runs.ts";
import type { LoanCapability, LoanPolicy, LoanRequirement } from "./schema.ts";

export type LoanSubject = { user?: string; guest?: string; space?: string };
type Request = { target: string; texts: readonly string[]; requires?: LoanRequirement[]; incomplete?: boolean };
export type LoanAction = "allow" | "approve" | "deny";
export const loanMessage = "插件的借用权限不允许这次查询，未使用其他人的登录。";

export const defaultPolicy = (caps?: LoanCapability[]): LoanPolicy => ({ fallback: caps?.length ? "deny" : "allow", groups: [], rules: [] });

/** Guests have no member grants, even when their command runs in the instance owner's account. */
async function subjects(app: App, who: LoanSubject) {
  if (who.guest) return new Set(["guests", "guest:" + who.guest]);
  const user = who.user && await findUser(app, who.user);
  if (!user || !activeUser(user)) return null;
  const ids = new Set(["members", "user:" + user.id, "role:" + user.role]);
  if (who.space) {
    const memberships = await all<{role: string}>(app.db, "select role from space_members where user_id=? and space_id=?", user.id, who.space);
    for (const row of memberships) ids.add("spaceRole:" + (row.role === "owner" ? "manager" : row.role));
  }
  return ids;
}

export async function decideLoan(app: App, policy: LoanPolicy, caps: LoanCapability[] | undefined, who: LoanSubject, request: Request) {
  const matched = new Set<number>();
  const result = (action: LoanAction, reason: string) => ({ action, reason, rules: [...matched].map(i => i + 1) });
  if (request.incomplete || caps?.length && !request.requires?.every(req => !!req.capability)) return result("deny", "插件无法核对完整的借用请求");
  const ids = await subjects(app, who);
  if (!ids) return result("deny", "借用人已停用或不存在");
  const groups = new Map(policy.groups.map(g => [g.name, g.values]));
  const texts = request.texts.map(s => s.toLowerCase());
  const rules = policy.rules.flatMap((rule, i) => {
    if (!ids.has(rule.subject) || (rule.space && rule.space !== who.space)) return [];
    const values = [...rule.values, ...groups.get(rule.group ?? "") ?? []];
    if (rule.match === "keyword" && !values.some(v => texts.some(t => t.includes(v.toLowerCase())))) return [];
    return [{ ...rule, values, i }];
  });
  let action: LoanAction = "allow";
  const requirements = request.requires?.length ? request.requires : [{ capability: "" }];
  for (const req of requirements) {
    if (req.capability && !caps?.some(c => c.id === req.capability)) return result("deny", "插件未声明这个借用权限点");
    for (const resource of req.resources ?? [""]) {
      let granted = false;
      for (const rule of rules) {
        if (rule.target !== "*" && rule.target !== request.target && rule.target !== "cap:" + req.capability) continue;
        if (rule.match === "resource" && !rule.values.some(v => v.endsWith(".*") ? resource.startsWith(v.slice(0, -1)) : resource === v)) continue;
        matched.add(rule.i);
        if (rule.action === "deny") return result("deny", "命中拒绝规则");
        if (rule.action === "approve") action = "approve";
        granted = true;
      }
      if (!granted && policy.fallback === "deny") return result("deny", "有权限点或资源未获授权");
    }
  }
  return result(action, action === "approve" ? "需要持有人逐次批准" : matched.size ? "按原有借用条件继续" : "未命中规则，按原有借用条件继续");
}

export async function checkLoan(app: App, plugin: string, caps: LoanCapability[] | undefined, subject: LoanSubject,
  request: Request, event?: { requester: string; runId: string | null }) {
  const policy = app.config.plugins.loans?.[plugin];
  if (!policy && !caps?.length && !request.requires) return "allow";
  const result = await decideLoan(app, policy ?? defaultPolicy(caps), caps, subject, request);
  if (event) {
    const detail = { ...result, target: request.target, guest: subject.guest, runId: event.runId };
    await audit(app, event.requester, "plugins.loan.check", plugin, detail);
    if (event.runId) await addRunEvent(app, event.runId, "status", { ...detail, text: "插件借用权限 · " + result.reason });
  }
  return result.action;
}
