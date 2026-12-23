import { can, findRole } from "./permissions.ts";
import type { Capability } from "./capabilities.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { extensions } from "../modules/extension-points.ts";
import { spaceHome } from "./context-ownership.ts";
import { activeUser, findUser, listUsers, type User } from "../../core/users.ts";
import { activeAssignment } from "./run-subjects.ts";

/** The host resolves resource ids and owners. An agent cannot supply a list of approvers. */
export type Decision =
  | { action: "identity.use" | "assistant.bind"; ownerId: string }
  | { action: "settings.ai.edit"; ownerId: string }
  | { action: "tool.approve"; ownerId: string; runId: string | null; grantId?: string }
  /** `spaces`: all it reads; `repos`: those it changes or reviews. A card saved before `repos` was kept has none: every space counts. */
  | { action: "code.delegate"; ownerId: string; spaces: string[]; repos?: string[]; limited?: { capability: Capability; repo: string } }
  | { action: "flow.gate-override"; itemId: string }
  | { action: "space.manage"; spaceId: string }
  | { action: "agents.manage" | "settings.manage" | "users.manage" | "peers.manage" }
  /** Whoever currently holds a capability, on this space or globally. The provider still limits which objects they see. */
  | { action: "capability"; capability: Capability; spaceId: string | null }
  /** Whoever leads this shared line now: its 主人 and its 代理负责人. */
  | { action: "line.lead"; itemId: string }
  /** The resource's owner decides; a disabled owner leaves no one, as for the other owner decisions. */
  | { action: "resource.decide"; ownerId: string };

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    /** Who leads a shared line (context/items/members/people.ts). */
    lineLeaders: (app: App, lineId: string) => string[];
  }
}

function person(user: User | null): user is User {
  return activeUser(user) && user.kind === "person";
}

/** A private resource never falls through to an administrator, even when its owner is disabled. */
export function decisionMakers(app: App, decision: Decision): string[] {
  if ("ownerId" in decision) {
    const id = decision.ownerId;
    const user = findUser(app, id);
    if (!person(user)) return [];
    if (decision.action === "assistant.bind" && user.role === "observer") return [];
    if (decision.action === "resource.decide" && user.role === "observer") return [];
    if (decision.action === "settings.ai.edit" && (!can(app, id, "settings.ai.view") || !can(app, id, "settings.ai.edit"))) return [];
    if (decision.action === "tool.approve" && activeAssignment(decision.runId)?.grantId !== decision.grantId) return [];
    if (decision.action === "code.delegate") {
      if (decision.spaces.some(space => !can(app, id, "space.read", space))) return [];
      const limit = decision.limited;
      if (limit) {
        if (!decision.spaces.includes(limit.repo) || !can(app, id, limit.capability, limit.repo)) return [];
      } else if ((decision.repos ?? decision.spaces).some(repo => !can(app, id, decision.action, repo))) return [];
    }
    return [id];
  }
  const users = listUsers(app).filter(person);
  if (decision.action === "capability") {
    // A read-only observer never decides, whatever its grants say.
    return users.filter(u => u.role !== "observer" && can(app, u.id, decision.capability, decision.spaceId)).map(u => u.id);
  }
  if (decision.action === "line.lead") {
    const leaders = new Set(extensions("lineLeaders").flatMap(of => of(app, decision.itemId)));
    return users.filter(u => u.role !== "observer" && leaders.has(u.id)).map(u => u.id);
  }
  if (decision.action === "flow.gate-override") {
    // An instance-wide check can only be waived by its administrator, and only on a visible item.
    const item = { kind: "item", id: decision.itemId } as const;
    return users.filter(u => u.role === "owner" && can(app, u.id, "items.view", item) && can(app, u.id, "flows.operate", item)).map(u => u.id);
  }
  if (decision.action === "space.manage") {
    const space = spaceHome(app, decision.spaceId);
    if (!space) return [];
    if (space.level === "personal") return users.some(u => u.id === space.userId) ? [space.userId] : [];

    // Use an explicit management role first. A global grant alone does not make someone the team's contact.
    const members = all<{ user_id: string; role: string }>(app.db,
      "select user_id,role from space_members where space_id in (?,?)", space.spaceId, space.parentId ?? space.spaceId);
    const managers = new Set(members.filter(m => m.role === "owner" || findRole(app, m.role)?.permissions.includes("space.manage")).map(m => m.user_id));
    const allowed = users.filter(u => can(app, u.id, "space.manage", space.spaceId));
    const local = allowed.filter(u => managers.has(u.id));
    return (local.length ? local : allowed).map(u => u.id);
  }
  return users.filter(u => can(app, u.id, decision.action)).map(u => u.id);
}
