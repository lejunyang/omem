import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { activeUser, getUser, listUsers, OWNER, requireAssignableRole, type User } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { capabilityAccess, capabilityCatalog, globalCapability, legacyCapabilities, PROFILE_PROPOSALS_DECIDE, type Capability, type Override } from "./capabilities.ts";
import { can, findRole, listRoles, requirePerm, type GlobalPerm, type SpacePerm } from "./permissions.ts";

const ordinaryRoles = ["member", "viewer", "observer"];
// Deciding changes to the owner's profiles is the owner's to hand out, as a custom role or one person at a time.
export const ownerOnlyMemberGrants = new Set<string>(["settings.members.edit", "settings.security.edit", "settings.system.edit", "listen.own", "skills.own", "lark.recall", "lark.pin", "lark.rename", "lark.reception", PROFILE_PROPOSALS_DECIDE]);

export type MemberAction = "read" | "manage" | "identity" | "revokeInvite";

export const instanceOwner = (actor: string) => actor === OWNER;

/** After checking settings.members, which accounts can this person manage? */
export const mayManageMember = (actor: string, target: User) =>
  instanceOwner(actor) || (target.id !== actor && target.kind === "person" && ordinaryRoles.includes(target.role));

export async function requireMemberAction(app: App, actor: string, action: MemberAction, id?: string) {
  if (!(await capabilityAccess(app, actor, null)).source("settings.members")) throw new HttpError(403, "没有管理成员的权限");
  if (instanceOwner(actor) || action === "read") return;
  if (action === "identity") throw new HttpError(403, "只有主人能管理登录身份和会话");
  if (!id) return;
  if (action === "revokeInvite") {
    const invite = await one<{ role: string }>(app.db, "select role from invites where id=?", id);
    if (invite && !ordinaryRoles.includes(invite.role)) throw new HttpError(403, "只有主人能撤销管理角色的邀请");
    return;
  }
  const target = await getUser(app, id);
  if (!mayManageMember(actor, target)) throw new HttpError(403, "只能管理其他普通成员");
}

/** A whole-form save can grant access by clearing a deny as well as by adding an allow. */
export async function requireDelegableChanges(app: App, actor: string, currentPreset: string, preset: string, added: Override[], removed: Override[]) {
  if (actor === OWNER) return;
  const access = await capabilityAccess(app, actor);
  const requireGrant = (cap: Capability, space?: string) => {
    if (ownerOnlyMemberGrants.has(cap)) throw new HttpError(403, `只有主人能授予 ${cap}`);
    // A global override on a space capability also covers future memberships.
    if (!globalCapability(cap) && !space) throw new HttpError(403, `请按空间授予 ${cap}`);
    if (!access.source(cap, space)) throw new HttpError(403, `不能授予自己没有的能力：${cap}`);
  };
  if (preset !== currentPreset) {
    if (!ordinaryRoles.includes(preset)) throw new HttpError(403, "只有主人能分配管理角色");
    // Leaving the observer preset also reactivates all legacy space-role writes.
    if (currentPreset === "observer") throw new HttpError(403, "只有主人能解除观察者的只读限制");
    const old = (await findRole(app, currentPreset))!;
    for (const p of (await findRole(app, preset))!.permissions)
      if (!old.permissions.includes(p)) await requirePerm(app, actor, p as GlobalPerm);
    for (const c of await capabilityCatalog(app))
      if (c.presets.includes(preset) && !c.presets.includes(currentPreset)) requireGrant(c.key);
  }
  for (const o of added)
    if (o.effect === "allow") requireGrant(o.capability, o.scope_id);
  for (const o of removed)
    if (o.effect === "deny") requireGrant(o.capability, o.scope_id);
}

export async function requireMemberSpaceGrant(app: App, actor: string, space: string, role: string | null) {
  const target = await findSpace(app, space);
  if (!target) throw new HttpError(404, `空间不存在：${space}`);
  if (target.kind === "personal") throw new HttpError(400, "个人空间不能加人或移出");
  if (actor === OWNER) return;
  await requirePerm(app, actor, "space.manage", space);
  if (!role) return;
  const r = await findRole(app, role);
  if (r?.scope !== "space") throw new HttpError(400, "不是空间角色");
  const access = await capabilityAccess(app, actor);
  for (const s of access.spaces.filter(s => s.id === space || s.parent_id === space)) {
    for (const perm of r.permissions) {
      // The built-in 编辑 and 管理 carry 交办编码: whoever manages the space hands them out as before, an
      // administrator too, who does not hold it. A custom role that lists it takes someone who does.
      if (perm === "code.delegate" && r.builtin) continue;
      if (!await can(app, actor, perm as SpacePerm, s.id) || legacyCapabilities[perm]?.some(c => !access.source(c, s.id)))
        throw new HttpError(403, `不能在空间 ${s.id} 授予自己没有的权限：${perm}`);
    }
  }
}

/** Resolve the requested roles before registering anyone. Only direct, shared memberships are transferable. */
export async function memberRolePlan(app: App, actor: string, input: {
  role?: string; copy_from?: string; copy_spaces_as?: "reader"; spaces?: { space: string; role: string }[];
}) {
  if ((input.role || input.copy_from) && !instanceOwner(actor))
    throw new HttpError(403, "只有主人能分配全局角色或参照其他成员授权");
  if (input.copy_spaces_as && (!input.copy_from || input.spaces))
    throw new HttpError(400, "copy_spaces_as 只和 copy_from 一起用，不能同时指定 spaces");
  const roles = await listRoles(app);
  const resolve = (value: string, scope: "space" | "global") => {
    const candidates = roles.filter(r => r.scope === scope);
    const byId = candidates.find(r => r.id === value);
    if (byId) return byId;
    const matches = candidates.filter(r => r.name === value);
    if (matches.length !== 1) throw new HttpError(400, `找不到唯一的${scope === "space" ? "空间" : "全局"}角色「${value}」，请指定角色 ID`);
    return matches[0];
  };
  let source: User | undefined;
  let spaces = input.spaces ?? [];
  if (input.copy_from) {
    const key = input.copy_from.replace(/^@/, "").toLowerCase();
    const people = (await listUsers(app)).filter(u => u.kind === "person" && activeUser(u));
    const matches = people.filter(u => u.id === key || u.name.toLowerCase() === key ||
      u.email?.toLowerCase() === key || u.email?.split("@")[0].toLowerCase() === key);
    if (matches.length !== 1 || instanceOwner(matches[0].id))
      throw new HttpError(400, "请指定唯一的在用成员作为参照，不能复制主人权限。重名时用完整邮箱");
    source = matches[0];
    if (!input.spaces) {
      const memberships = await all<{ space_id: string; role: string }>(app.db,
        "select m.space_id,m.role from space_members m join spaces s on s.id=m.space_id where m.user_id=? and s.kind not in ('personal','worktree') order by m.space_id", source.id);
      spaces = memberships.map(m => ({ space: m.space_id, role: input.copy_spaces_as ?? (m.role === "owner" ? "manager" : m.role) }));
    }
  }
  // Asking for the same spaces read-only must not import a global role that grants writes everywhere.
  const global = input.role ?? (input.copy_spaces_as ? undefined : source?.role);
  const role = global ? await requireAssignableRole(app, resolve(global, "global").id) : undefined;
  const policy = roles.find(r => r.id === role);
  return { role, source: source?.id, globalGrants: policy?.permissions.filter(p => p.endsWith("@*")) ?? [], spaces: spaces.map(s => ({ space: s.space, role: resolve(s.role, "space").id })),
    label: (id: string) => roles.find(r => r.id === id)?.name ?? id };
}
