import type { App } from "../../../../core/app.ts";
import { listSpaces } from "../../../../core/spaces.ts";
import { activeUser, listUsers } from "../../../../core/users.ts";
import { HttpError } from "../../../../core/util.ts";
import { listRoles } from "../../../identity/permissions.ts";
import { credentialMethods } from "../../../agent/credentials/credential-registry.ts";
import { listAgentSpecs } from "../../../agent/prompt/specs.ts";
import type { LoadedPlugin } from "../manifest.ts";
import { defaultPolicy } from "./policy.ts";
import type { LoanPolicy } from "./schema.ts";

/** The editor and preview use the same catalog. IDs only have meaning within this plugin. */
export async function loanOptions(app: App, p: LoadedPlugin) {
  const { id, loanCapabilities: caps } = p.manifest;
  const methods = credentialMethods().filter(m => m.plugin === id);
  const commands = [...new Set(methods.flatMap(m => m.provides.commands.map(c => c.name)))];
  const targets = [
    { value: "*", label: "全部命令和工具" },
    ...(caps ?? []).map(c => ({ value: "cap:" + c.id, label: c.label + " · " + c.id })),
    ...commands.map(name => ({ value: "command:" + name, label: "命令 · " + name })),
    ...p.tools.filter(t => !t.write).map(t => ({ value: "tool:" + t.name, label: "工具 · " + t.name })),
  ];
  const subjects = [
    { value: "guests", label: "所有访客" }, { value: "members", label: "所有成员" },
    ...listAgentSpecs(app).filter(s => s.guest).map(s => ({ value: "guest:" + s.name, label: "访客档案 · " + s.name })),
    ...(await listRoles(app)).map(r => r.scope === "global"
      ? { value: "role:" + r.id, label: "全局角色 · " + r.name }
      : { value: "spaceRole:" + r.id, label: "空间角色 · " + r.name }),
    ...(await listUsers(app)).filter(u => activeUser(u) && u.kind === "person").map(u => ({ value: "user:" + u.id, label: "成员 · " + u.name })),
  ];
  const spaces = (await listSpaces(app)).filter(s => s.kind !== "personal").map(s => ({ value: s.id, label: s.name }));
  const policy = app.config.plugins.loans?.[id] ?? defaultPolicy(caps);
  return { policy, targets, subjects, spaces };
}

export async function validateLoanPolicy(app: App, p: LoadedPlugin, policy: LoanPolicy) {
  const { targets, subjects, spaces } = await loanOptions(app, p);
  for (const [i, rule] of policy.rules.entries()) {
    if (!targets.some(t => t.value === rule.target) || !subjects.some(s => s.value === rule.subject) ||
        rule.space && !spaces.some(s => s.value === rule.space))
      throw new HttpError(400, "第 " + (i + 1) + " 条规则的对象、空间或权限点已不可用，请重新选择");
  }
}
