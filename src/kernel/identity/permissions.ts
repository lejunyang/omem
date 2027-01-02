import { seqEvery, seqSome } from "../../core/seq.ts";
import { emitTelemetry } from "../modules/plugins/telemetry/telemetry.ts";
import { runPredicate, type RunAudience } from "./run-scope.ts";
import { sourceVisible } from "./visibility.ts";
import { seesPrivateIn } from "./visibility/private.ts";
import { consultationSpaces } from "./consultation.ts";
import { capabilityAccess, ownerSeesAllSpaces, assistKey, declaredCapability, isCapability, disabledModuleCapability, type Capability } from "./capabilities.ts";
import { sandboxSupport } from "../agent/sandbox/sandbox.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, json, newId, now, slugify } from "../../core/util.ts";

/**
 * Roles and permissions (docs/v2/kernel/multi-user.md, “角色与权限”). A permission is an action; global
 * ones do not depend on a space, space ones apply to one space. Every user has one global role, and
 * one space role in each space they are a member of. A user may do P in space S when their global
 * role grants `P@*` (every space but other people's personal ones) or their role in S grants P. The
 * owner has every permission within the instance's personal space policy.
 *
 * `code.delegate` is both: a space role gives it for that space and the repositories under it, a global
 * role in every space its holder can read. Asked without a space it means the global one, which picking
 * directories on this machine still takes.
 *
 * A name says what the permission does by itself; where it stops is in `PERM_HINTS`, shown as a tooltip.
 */
export const GLOBAL_PERMS = {
  "users.manage": "管理成员和看改动记录",
  "settings.manage": "管理设置",
  "agents.manage": "管理助手",
  "spaces.create": "新建空间",
  "runs.read.all": "管所有人的运行",
  "code.delegate": "交办编码（在本机跑）",
  "desktop.control": "录制远程操作",
  "share.external": "生成对外分享链接",
  "connector.use": "连接飞书等平台",
  "tools.external": "在自己的电脑上用 omem 工具",
} as const;
export const SPACE_PERMS = {
  "space.read": "阅读空间",
  "source.write": "导入和整理材料",
  "memory.write": "写记忆、事项和方案",
  "wiki.write": "写知识页",
  "capture.route": "把采集归到空间",
  "code.delegate": "交办编码（在沙箱里跑）",
  "space.manage": "管理空间",
} as const;
export type GlobalPerm = keyof typeof GLOBAL_PERMS;
export type SpacePerm = keyof typeof SPACE_PERMS;
export type Perm = GlobalPerm | SpacePerm;
/** 交办编码 differs by where it is held, so each scope has its own words. */
export const PERM_HINTS: { global: Record<GlobalPerm, string>; space: Record<SpacePerm, string> } = {
  global: {
    "users.manage": "除了管理成员，还能看谁改了角色、成员、身份、邀请和分享。",
    "settings.manage": "看和改 AI、渠道、知识、系统四个区域的设置，管理飞书知识库的采集。登录、密钥、设备配对等只有主人能改。",
    "agents.manage": "改 Agent 档案、技能、所有规则和定时任务，决定别人提的技能改动。",
    "spaces.create": "新建空间，建好后自己是这个空间的“管理”。",
    "runs.read.all": "在“看别人的运行”之上，还能停止、重试别人的运行，删除它的产物，并且看得到不属于任何空间的运行。",
    "code.delegate": "在能进的所有空间里交办编码和评审，命令直接在运行 omem 的机器上跑；还能把本机目录或仓库关联到空间。",
    "desktop.control": "录自己的远程浏览器会话，让助手整理成技能；开自己的远程浏览器也包括在内。桌面只有主人能开。",
    "share.external": "把内容做成链接，发给没有账号的人看。",
    "connector.use": "用自己的账号连接第三方平台，助手以他的身份读写那边的内容，事项可以和平台同步。",
    "tools.external": "在自己的电脑上登录 omem 命令行，或让别的 AI 工具连过来（omem tool、omem mcp）。",
  },
  space: {
    "space.read": "检索和阅读空间里的内容，其他空间权限都要先有它。别人的事项、工作线和运行不在内，要另外给。",
    "source.write": "导入、移动、定级和标注材料。",
    "memory.write": "记下和更正记忆，新建和更新自己的事项，写需求和方案，推进自己的流程，维护工作指标。",
    "wiki.write": "新建、修改和整理 Wiki 页面，处理待核对的问题。",
    "capture.route": "把自己采集的聊天和文档归到这个空间。",
    "code.delegate": "让 AI 在这个空间和它下面的仓库里写代码、评审，全程在沙箱里跑。",
    "space.manage": "改空间的成员、设置和关联的空间，决定谁能看受限材料。",
  },
};
const SPACE_LIST = Object.keys(SPACE_PERMS) as SpacePerm[];
const everySpace = (perms: SpacePerm[]) => perms.map((p) => `${p}@*`);

export const ROLE_ID = /^[a-z][a-z0-9-]{1,31}$/;
export type RoleScope = "global" | "space";
export type Role = { id: string; name: string; scope: RoleScope; description: string; permissions: string[]; builtin: boolean };

/** Built in, not editable (copy one to make a custom role). `owner` is everything and needs no list. */
export const BUILTIN_ROLES: Role[] = [
  { id: "owner", name: "主人", scope: "global", builtin: true, description: "omem 的主人：全部权限", permissions: ["*"] },
  {
    id: "admin",
    name: "管理员",
    scope: "global",
    builtin: true,
    description: "管理共享空间和普通成员，能改 Agent 和规则。默认不能改系统设置、管理设备或交办编码。",
    permissions: ["agents.manage", "spaces.create", "runs.read.all", "share.external", "connector.use", "tools.external", ...everySpace(SPACE_LIST.filter((p) => p !== "code.delegate"))],
  },
  { id: "member", name: "成员", scope: "global", builtin: true, description: "能新建空间、连接飞书、生成分享链接；只能用被加入的空间", permissions: ["spaces.create", "connector.use", "share.external", "tools.external"] },
  { id: "viewer", name: "访客", scope: "global", builtin: true, description: "可以提问，能否写入取决于空间角色。只想让他看时，空间角色选“只读”。", permissions: ["tools.external"] },
  { id: "observer", name: "网页只读观察者", scope: "global", builtin: true, description: "阅读获准空间的工作并提问", permissions: ["tools.external"] },
  { id: "reader", name: "只读", scope: "space", builtin: true, description: "检索和阅读", permissions: ["space.read"] },
  { id: "contributor", name: "贡献者", scope: "space", builtin: true, description: "只读 + 导入材料、写记忆和事项", permissions: ["space.read", "source.write", "memory.write"] },
  { id: "editor", name: "编辑", scope: "space", builtin: true, description: "贡献者 + 写 Wiki、采集进来、看别人的运行、交办编码", permissions: ["space.read", "source.write", "memory.write", "wiki.write", "capture.route", "runs.view", "code.delegate"] },
  { id: "manager", name: "管理", scope: "space", builtin: true, description: "编辑 + 成员和空间设置", permissions: [...SPACE_LIST, "runs.view"] },
];
const BUILTIN = new Map(BUILTIN_ROLES.map((r) => [r.id, r]));

type RoleRow = { id: string; name: string; scope: string; description: string; permissions: string; created_at: string; updated_at: string };
const toRole = (r: RoleRow): Role => ({ id: r.id, name: r.name, scope: r.scope === "space" ? "space" : "global", description: r.description, permissions: json<string[]>(r.permissions, []), builtin: false });

export async function listRoles(app: App, scope?: RoleScope): Promise<Role[]> {
  const custom = (await all<RoleRow>(app.db, "select * from roles order by created_at")).map(toRole);
  return [...BUILTIN_ROLES, ...custom].filter((r) => !scope || r.scope === scope);
}
export async function findRole(app: App, id: string): Promise<Role | null> {
  if (BUILTIN.has(id)) return BUILTIN.get(id)!;
  const r = await one<RoleRow>(app.db, "select * from roles where id = ?", id);
  return r ? toRole(r) : null;
}

/**
 * A role holds the coarse permissions above and, since 2026-11-25, the fine-grained capabilities of
 * auth/capabilities.ts too (what a member's 能做什么 sheet sets one by one): a global role any of them,
 * a space role those that apply within a space.
 */
function validPermissions(scope: RoleScope, perms: string[], saved: string[]) {
  const ok = new Set<string>(scope === "space" ? SPACE_LIST : [...Object.keys(GLOBAL_PERMS), ...everySpace(SPACE_LIST)]);
  const unique = new Set<string>();
  for (const p of perms) {
    if (unique.has(p)) continue;
    const definition = declaredCapability(p);
    if (!ok.has(p) && !(definition && (scope === "global" || definition[0] === "space")))
      throw new HttpError(400, `不认识的权限或作用域不符：${p.slice(0, 100)}`);
    // Older clients could save these names. Retain them on edits; they never grant access through a role.
    if (assistKey(p) && !saved.includes(p)) throw new HttpError(400, `请在成员助手设置里分配：${p}`);
    unique.add(p);
  }
  return [...unique];
}

export async function saveRole(app: App, input: { id?: string; name: string; scope: RoleScope; description?: string; permissions: string[] }, options: { createOnly?: boolean } = {}) {
  // The UI sends only a name when creating a role. Distinct names can have the same slug.
  const slug = slugify(input.name);
  let id = input.id ?? (ROLE_ID.test(slug) ? slug : newId("role-"));
  let old = await findRole(app, id);
  while (old && !input.id) {
    id = newId("role-");
    old = await findRole(app, id);
  }
  if (old?.builtin) throw new HttpError(400, "内置角色不能改，复制一份再改");
  if (old && options.createOnly) throw new HttpError(409, `角色已存在：${id}，请换一个角色 ID`);
  const perms = validPermissions(input.scope, input.permissions, old?.permissions ?? []);
  if (old && old.scope !== input.scope) throw new HttpError(400, "角色的类型不能改");
  await run(
    app.db,
    "insert into roles(id,name,scope,description,permissions,created_at,updated_at) values(?,?,?,?,?,?,?) on conflict(id) do update set name = excluded.name, description = excluded.description, permissions = excluded.permissions, updated_at = excluded.updated_at",
    id, input.name, input.scope, input.description ?? "", JSON.stringify(perms), now(), now(),
  );
  // Recheck active remote sessions when a shared role changes, even on a silent connection.
  if (old) {
    const users = input.scope === "global"
      ? await all<{ id: string }>(app.db, "select id from users where role = ?", id)
      : await all<{ id: string }>(app.db, "select distinct user_id as id from space_members where role = ?", id);
    for (const user of users) await app.events.emit("member-access", user.id);
  }
  return (await findRole(app, id))!;
}
export async function deleteRole(app: App, id: string) {
  if (BUILTIN.has(id)) throw new HttpError(400, "内置角色不能删");
  const used = (await one<{ n: number }>(app.db, "select (select count(*) from users where role = ?) + (select count(*) from space_members where role = ?) n", id, id))!.n;
  if (used) throw new HttpError(409, `还有 ${used} 处在用这个角色，先换成别的角色`);
  await run(app.db, "delete from roles where id = ?", id);
}

// ---- checking ----------------------------------------------------------------

type Who = { id: string; role: string; active: boolean };
async function who(app: App, userId: string): Promise<Who | null> {
  const r = await one<{ id: string; role: string; status: string; disabled_at: string | null }>(app.db, "select id, role, status, disabled_at from users where id = ?", userId);
  return r ? { id: r.id, role: r.role, active: r.status === "active" && !r.disabled_at } : null;
}
const grants = async (app: App, roleId: string) => new Set((await findRole(app, roleId))?.permissions ?? []);
/** Someone else's personal space: `@*` grants never reach it. */
export const othersPersonal = async (app: App, spaceId: string, userId: string) => {
  const s = await one<{ kind: string; owner_id: string }>(app.db, "select kind, owner_id from spaces where id = ?", spaceId);
  return !!s && s.kind === "personal" && s.owner_id !== userId;
};

export const isOwner = async (app: App, userId: string) => (await who(app, userId))?.role === "owner";
/** Additional display filter for navigation and the memory page. Never used to grant access. */
export async function hideOtherPersonalSpaces(app: App, userId: string) {
  return (app.config.members.hideMemberPersonalSpaces || !app.config.members.ownerSeesPersonal) && await isOwner(app, userId);
}

export async function navigationScope(app: App, userId: string) {
  if (!await hideOtherPersonalSpaces(app, userId)) return null;
  return (await all<{ id: string }>(app.db, "select id from spaces where kind != 'personal' or owner_id = ?", userId)).map(s => s.id);
}

export async function hasAllSpaces(app: App, userId: string) {
  const u = await who(app, userId);
  return !!u?.active && ownerSeesAllSpaces(app, u.role);
}

/** For lists that must apply permissions before counting or limiting. Empty means no rows. */
export function spacePredicate(ids: readonly string[] | null, column: "space_id" | "p.space_id" | "sources.space_id" | "m.space_id" = "space_id") {
  if (!ids) return { sql: "1=1", params: [] };
  return { sql: ids.length ? `${column} in (${ids.map(() => "?").join(",")})` : "1=0", params: [...ids] };
}

/** Whether the user may do this; space permissions need the space. */
/** Space permissions that change its content: none in another server's mirror (src/kernel/peers/federation.ts), whoever asks. */
const WRITES = new Set<Perm>(["source.write", "memory.write", "wiki.write", "capture.route"]);
const mirrored = async (app: App, spaceId: string) => !!(await one<{ m: string | null }>(app.db, "select json_extract(settings, '$.mirror') m from spaces where id = ?", spaceId))?.m;

/** Resolve object locations through the same lookups for capability and HTTP checks. */
export async function resourceSpace(app: App, kind: "source" | "item" | "design" | "memory" | "requirement", id: string) {
  type Row = { space_id: string };
  switch (kind) {
    case "source": return (await one<Row>(app.db, "select space_id from sources where id = ?", id))?.space_id;
    case "item": return (await one<Row>(app.db, "select space_id from items where id = ?", id))?.space_id;
    case "design": return (await one<Row>(app.db, "select space_id from designs where id = ?", id))?.space_id;
    case "memory": return (await one<Row>(app.db, "select space_id from memories where id = ?", id))?.space_id;
    case "requirement": return (await one<Row>(app.db, "select space_id from req_nodes where id = ?", id))?.space_id;
  }
}

type Target = { kind: "run" | "item" | "source" | "design"; id: string } | { spaceId: string; userId: string; status?: string; visibility?: string };
/** What decides who may see an item: whose it is, where, and whether it was kept to themselves. */
export const itemTargets = async (app: App, ids: readonly string[]) => new Map(ids.length ? (await all<{ id: string; spaceId: string; userId: string; status: string; visibility: string }>(app.db,
  "select id,space_id spaceId,coalesce(user_id,'owner') userId,status,visibility from items where id in (select value from json_each(?))", JSON.stringify(ids))).map(r => [r.id, r] as const) : []);
export async function can(app: App, userId: string, perm: Perm | Capability, target?: string | Target | null, access?: Awaited<ReturnType<typeof capabilityAccess>>): Promise<boolean> {
  if (disabledModuleCapability(perm)) return false;
  if (target && typeof target === "object") {
    if (!isCapability(perm)) return false;
    if ("spaceId" in target) {
      const own = target.userId === userId;
      if (!own && (perm !== "items.view" || target.status === "candidate") && !await isOwner(app, userId)) return false;
      if (target.visibility === "private" && !await seesPrivateIn(app, userId, target.spaceId)) return false;
      return !!(access ?? await capabilityAccess(app, userId, target.spaceId)).source(perm, target.spaceId, own);
    }
    if (target.kind === "run") return canAccessRun(app, userId, target.id, perm);
    if (target.kind === "item") {
      const item = (await itemTargets(app, [target.id])).get(target.id);
      return !!item && await can(app, userId, perm, item, access);
    }
    const space = await resourceSpace(app, target.kind, target.id);
    if (!space || (target.kind === "source" && await sourceVisible(app, userId, target.id) !== true)) return false;
    return can(app, userId, perm, space);
  }
  const spaceId = target;
  if (isCapability(perm)) return !!(await capabilityAccess(app, userId, spaceId ?? undefined)).source(perm, spaceId ?? undefined);
  const u = await who(app, userId);
  if (!u?.active) return false;
  const consultation = await consultationSpaces(app, userId);
  if (consultation) return perm === "space.read" && !!spaceId && consultation.includes(spaceId);
  if (u.role === "observer" && perm !== "space.read" && perm !== "tools.external") return false;
  if (spaceId && WRITES.has(perm) && await mirrored(app, spaceId)) return false;
  if (u.role === "owner") return !spaceId || ownerSeesAllSpaces(app, u.role) || !await othersPersonal(app, spaceId, userId);
  const g = await grants(app, u.role);
  if (perm in GLOBAL_PERMS && !(spaceId && perm in SPACE_PERMS)) return g.has(perm);
  if (!spaceId || await othersPersonal(app, spaceId, userId)) return false;
  if (g.has(`${perm}@*`) || (perm in GLOBAL_PERMS && g.has(perm) && await can(app, userId, "space.read", spaceId))) return true;
  // A repository under a business space also goes by the business space's members.
  const parent = (await one<{ parent_id: string | null }>(app.db, "select parent_id from spaces where id = ?", spaceId))?.parent_id ?? spaceId;
  return seqSome(await all<{ role: string }>(app.db, "select role from space_members where space_id in (?, ?) and user_id = ?", spaceId, parent, userId), async (m) => (await grants(app, spaceRole(m.role))).has(perm));
}
/** Old memberships said `owner` for the space's manager. */
const spaceRole = (role: string) => (role === "owner" ? "manager" : role);

/** Spaces where the user has this permission. Null means unrestricted access. */
export async function spacesWith(app: App, userId: string, perm: SpacePerm): Promise<string[] | null> {
  const u = await who(app, userId);
  if (!u?.active) return [];
  const consultation = await consultationSpaces(app, userId);
  if (consultation) return perm === "space.read" ? consultation : [];
  if (u.role === "owner") {
    if (ownerSeesAllSpaces(app, u.role)) return null;
    return (await all<{ id: string }>(app.db, "select id from spaces where kind != 'personal' or owner_id = ?", userId)).map(s => s.id);
  }
  if (u.role === "observer" && perm !== "space.read") return [];
  const out = new Set<string>();
  // A permission held globally that spaces give too (`code.delegate`): every space they can read.
  if (perm in GLOBAL_PERMS && (await grants(app, u.role)).has(perm)) for (const id of await spacesWith(app, userId, "space.read") ?? []) out.add(id);
  if ((await grants(app, u.role)).has(`${perm}@*`))
    for (const s of await all<{ id: string; kind: string; owner_id: string }>(app.db, "select id, kind, owner_id from spaces")) if (s.kind !== "personal" || s.owner_id === userId) out.add(s.id);
  for (const m of await all<{ space_id: string; role: string }>(app.db, "select space_id, role from space_members where user_id = ?", userId)) if ((await grants(app, spaceRole(m.role))).has(perm)) out.add(m.space_id);
  // A business space's repositories go with it: they are not granted on their own.
  for (const c of await all<{ id: string; parent_id: string }>(app.db, "select id, parent_id from spaces where parent_id is not null")) if (out.has(c.parent_id)) out.add(c.id);
  for (const s of await all<{ id: string }>(app.db, "select id from spaces where kind='personal' and owner_id!=?", userId)) out.delete(s.id);
  return [...out];
}

/** The global permissions the user has (the page shows what they can use). */
export async function globalPerms(app: App, userId: string): Promise<GlobalPerm[]> {
  const u = await who(app, userId);
  if (!u?.active) return [];
  const all = Object.keys(GLOBAL_PERMS) as GlobalPerm[];
  if (u.role === "owner") return all;
  const g = await grants(app, u.role);
  return all.filter((p) => g.has(p));
}

export async function requirePerm(app: App, userId: string, perm: Perm | Capability, spaceId?: string | null) {
  if (await can(app, userId, perm, spaceId)) return;
  const [first, second]: Record<string, string>[] = spaceId ? [SPACE_PERMS, GLOBAL_PERMS] : [GLOBAL_PERMS, SPACE_PERMS];
  const label = first[perm] ?? second[perm] ?? perm;
  throw new HttpError(403, spaceId ? `在空间 ${spaceId} 没有权限：${label}` : `没有权限：${label}`);
}

// ---- 交办编码 (docs/v2/loops/team-tracking.md 3.3) --------------------------------

/** The spaces with a repository, or holding one, this person may delegate coding in. Null: every space. */
export async function delegateSpaces(app: App, userId: string): Promise<string[] | null> {
  const ids = await spacesWith(app, userId, "code.delegate");
  if (!ids?.length) return ids;
  const repos = new Set((await all<{ id: string }>(app.db, `select id from spaces s where s.root_path is not null
    or exists (select 1 from spaces c where c.parent_id = s.id and c.root_path is not null)`)).map((s) => s.id));
  return ids.filter((id) => repos.has(id));
}
/** Whether to offer delegating at all; each delegation is checked against its own repositories. */
export const mayDelegateSomewhere = async (app: App, userId: string) =>
  await can(app, userId, "code.delegate") || (await delegateSpaces(app, userId))?.length !== 0;

/** The repositories a run's delegation changes or reviews: a later round goes by the first, a review by its coding run. */
async function delegatedRepos(app: App, runId: string): Promise<string[]> {
  const row = await one<{ space_id: string | null; input: string }>(app.db, "select space_id, input from runs where id = ?", runId);
  if (!row) return [];
  const input = json<{ continueFrom?: string; codeRunId?: string; helperOf?: string; repos?: string[] }>(row.input, {});
  const work = input.continueFrom ?? input.codeRunId ?? input.helperOf;
  if (work) return delegatedRepos(app, work);
  return input.repos?.length ? input.repos : row.space_id ? [row.space_id] : [];
}
/** Whether this person may delegate in every repository of the run's delegation; a run of no space takes the global permission. */
export async function canDelegateRun(app: App, userId: string, runId: string) {
  const repos = await delegatedRepos(app, runId);
  return repos.length ? await seqEvery(repos, (repo) => can(app, userId, "code.delegate", repo)) : await can(app, userId, "code.delegate");
}
/** The same as a check: a run they cannot see does not exist (the global permission never looked), and the refusal names the space that is missing. */
export async function requireDelegateRun(app: App, userId: string, runId: string) {
  if (!await can(app, userId, "code.delegate") && !await canReadRun(app, userId, runId)) throw new HttpError(404, "运行不存在");
  if (await canDelegateRun(app, userId, runId)) return;
  const repos = await delegatedRepos(app, runId);
  for (const repo of repos.length ? repos : [null]) await requirePerm(app, userId, "code.delegate", repo);
}

/**
 * Where this person's delegations run (docs/v2/kernel/multi-user.md “交办在哪跑”). The owner and whoever
 * holds the global permission: on this host, as that permission says. A space role gives coding in the space,
 * not this machine: the agents, preparing dependencies and the checks all stay in the sandbox.
 */
export const delegatesInSandbox = async (app: App, userId: string) => !await can(app, userId, "code.delegate");

/** Why this person cannot start a delegation here: it may only run in the sandbox, and this machine cannot start one. Null: they can. */
export async function delegationBlocked(app: App, userId: string): Promise<string | null> {
  if (!await delegatesInSandbox(app, userId)) return null;
  const { ok, reason } = sandboxSupport();
  return ok ? null : `你的“交办编码”来自空间角色，只能在沙箱里跑，这台机器现在起不了沙箱（${reason ?? "没有可用的沙箱"}）。两种办法：请 omem 的主人在这台机器上装好沙箱，或者请他给你全局的“交办编码”`;
}

/**
 * Whether a run belongs to a delegation that stays in the sandbox: settled when the work was started
 * (`input.executor`, supervisor-code.ts createCodeRound), and the same for its later rounds, its reviews, the
 * coding helpers and second looks beside them and the questions they ask. One from before the mark runs as it did.
 */
export async function delegationInSandbox(app: App, runId: string | null | undefined): Promise<boolean> {
  const row = runId ? await one<{ input: string }>(app.db, "select input from runs where id = ?", runId) : undefined;
  if (!row) return false;
  const input = json<{ executor?: string; continueFrom?: string; codeRunId?: string; helperOf?: string; secondLookOf?: string; consultOf?: string | null }>(row.input, {});
  if (input.executor) return input.executor === "sandbox";
  return delegationInSandbox(app, input.continueFrom ?? input.codeRunId ?? input.helperOf ?? input.secondLookOf ?? input.consultOf);
}

/**
 * Who may read a run: its user; or someone with `runs.view` in every space the run could read
 * (its events may quote any of them), or `runs.read.all` (still not into other people's personal spaces).
 */
export async function canReadRun(app: App, userId: string, runId: string): Promise<boolean> {
  return canAccessRun(app, userId, runId, "runs.view");
}

export async function runAudience(app: App, userId: string, cap: Capability = "runs.view"): Promise<RunAudience | undefined> {
  if (await hasAllSpaces(app, userId)) return undefined;
  const access = await capabilityAccess(app, userId);
  const has = (space: string, own: boolean) => access.source("runs.view", space, own) && access.source(cap, space, own);
  const range = (own: boolean) => access.spaces.filter(s => has(s.id, own)).map(s => s.id);
  const unscoped = access.active && !access.overrides.some(o => o.effect === "deny" && (o.capability === cap || o.capability === "runs.view"));
  const ownUnscoped = unscoped && (cap === "runs.view" || cap === "runs.operate" && access.preset !== "observer");
  const empty = unscoped && await can(app, userId, "runs.read.all") && (cap === "runs.view" || cap === "runs.operate");
  // Before the switch, a null scope allowed the owner to quote any personal space.
  // An explicit empty list is different: no space content was granted.
  return { userId, spaces: range(false), ownSpaces: range(true), empty, ownUnscoped: ownUnscoped && access.preset !== "owner", ownEmpty: ownUnscoped };
}

/** As in runAudience, an unrestricted reader contributes no extra condition. */
export async function runAudienceFor(app: App, readers: readonly string[], cap: Capability, spaces?: string[] | null) {
  if (!readers.length) throw new HttpError(403, "缺少运行记录的读取人");
  // A joint read must also cover every space the target run could quote, including on child runs.
  let visible: RunAudience | undefined = readers.length > 1 && spaces
    ? { userId: readers[0], spaces, ownUnscoped: false, empty: true } : undefined;
  for (const user of readers) {
    const reader = await runAudience(app, user, cap);
    if (reader) visible = visible ? { ...reader, also: visible } : reader;
  }
  return visible;
}

export async function canAccessRun(app: App, userId: string, id: string, cap: Capability, viewerGiven?: Awaited<ReturnType<typeof runAudience>>) {
  const viewer = viewerGiven === undefined ? await runAudience(app, userId, cap) : viewerGiven;
  if (!viewer) return true;
  const filter = runPredicate(viewer);
  const row = await one<{ user_id: string }>(app.db, `select user_id from runs where id=? and ${filter.sql}`, id, ...filter.params);
  return !!row && (cap !== "runs.operate" || row.user_id === userId || await can(app, userId, "runs.read.all"));
}

export const runReadableSpaces = async (app: App, userId: string) => (await runAudience(app, userId))?.spaces ?? null;

// ---- audit -------------------------------------------------------------------

/** Who changed roles, members, identities, invites, connections or shares (设置 → 成员). */
export async function audit(app: App, actor: string, action: string, target: string, detail: Record<string, unknown> = {}) {
  await run(app.db, "insert into audit_events(at,actor,action,target,detail) values(?,?,?,?,?)", now(), actor, action, target, JSON.stringify(detail));
  emitTelemetry(app, "audit.recorded", () => ({ userId: actor, fields: { metrics: { action }, meta: { target } } }));
}
export async function auditLog(app: App, limit = 200) {
  return (await all<{ id: number; at: string; actor: string; action: string; target: string; detail: string }>(app.db, "select * from audit_events order by id desc limit ?", limit)).map((r) => ({ ...r, detail: json<Record<string, unknown>>(r.detail, {}) }));
}
