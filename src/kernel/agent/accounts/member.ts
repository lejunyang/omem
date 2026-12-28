import { memberBackend,sourceBackendEnabled } from "../credentials/member-models.ts";
import { doubaoAuthorizationReason, doubaoTokenSource } from "../../../adapters/backends/doubao/doubao-auth.ts";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { one, run } from "../../../core/db.ts";
import { activeUser, findUser, nameForOthers, OWNER, wordingForOthers } from "../../../core/users.ts";
import { backendAvailable } from "../backends/availability.ts";
import { outOfQuotaUntil, sourceOf } from "../backends/capacity.ts";
import { quotaless, quotaOf, quotaPressure } from "./quota.ts";
import { accountOf, sandboxSupport } from "../sandbox/sandbox.ts";
import { credentialKindsForBackend } from "../credentials/credential-registry.ts";
import { credentialUse, selectCredential, selectedCredential } from "../credentials/credentials.ts";
import type { RunClass } from "../run/run-classes.ts";
import { type AccountEntry, SAFE_ID, accountEntryFor, accountPolicy, loginReminderOn, accountHome, ensureAccountHome, localAccount, accountRun, loggedIn } from "./state.ts";

// ---------------------------------------------------------------- choosing the account of a run

/** A person who can have accounts here: an active omem user other than the owner (not a guest). */
export async function member(app: App, userId: string) {
  if (userId === OWNER) return false;
  const u = await findUser(app, userId);
  return !!u && u.role !== "owner" && u.kind === "person";
}

export async function isAiMember(app: App, userId: string) {
  if (userId === OWNER) return false;
  const u = await findUser(app, userId);
  return activeUser(u) && u.role !== "owner" && u.kind === "person";
}

/** Where this profile executes and whether it can use a member HOME on this node. */
function isolationCapability(p: AgentProfile) {
  if (p.peer) return { execution: "peer", supported: false, reason: "设备代跑尚未隔离成员账号" };
  if (p.transport === "doubao") return { execution: "cloud", supported: false, reason: "云端后端没有本机进程沙箱" };
  if (p.keyRef) return { execution: "local", supported: false, reason: "这个档案使用共享密钥" };
  const { ok, reason } = sandboxSupport();
  return { execution: "local", supported: ok, reason };
}

export function isolationStatus(app: App) {
  return {
    ...sandboxSupport(),
    mode: app.config.agents.accountIsolation,
    profiles: allProfiles(app.config).map(p => ({ id: p.id, ...isolationCapability(p) })),
  };
}

/** Account selection and fallbacks use the same eligibility check. */
/** Where a person finds 我的 AI 账号: the page has no menu entry, only the person icon at the bottom left. */
export const MY_AI_ACCOUNTS = "omem 网页左下角的人员图标（账号页）里的「我的 AI 账号」";

export async function accountBlocked(app: App, userId: string, p: AgentProfile): Promise<string | null> {
  if (p.transport === "doubao") return null;
  if (!await member(app, userId)) return null;
  const strict = app.config.agents.accountIsolation === "require";
  if (!SAFE_ID.test(userId)) return strict ? "这台机器不能隔离成员的运行：成员 ID 不适合作为账号目录" : null;
  const capability = isolationCapability(p);
  const entry = accountEntryFor(app, p);
  if (entry && capability.supported && await loggedIn(app, userId, entry.id)) return null;
  const policy = accountPolicy(app, sourceOf(p));
  if (entry && policy === "owner") {
    if (await selectCredential(app, userId, entry.id, true, capability.supported)) return null;
    if (credentialKindsForBackend(entry.id).length || app.config.credentials.lending !== "auto")
      return `${entry.name} 没有可用的登录，请先登录自己的账号`;
  }
  if (!capability.supported) {
    if (strict) return `这台机器不能隔离成员的运行：${capability.reason}${app.config.security.egress.mode === "off" ? "" : "；本机出网隔离不可用"}`;
    if (entry && (credentialKindsForBackend(entry.id).length || app.config.credentials.lending !== "auto" || app.config.agents.accountsDefault !== "owner"))
      return `这台机器不能使用成员的 ${entry.name} 登录：${capability.reason}`;
    return null;
  }
  if (!entry) return null;
  if (policy === "own") return `${entry.name} 只能用自己的账号：在 ${MY_AI_ACCOUNTS} 登录 ${entry.name} 后再试`;
  if (policy === "own-or-other") return `${entry.name} 要用自己的账号（没登录时换别的后端）：在 ${MY_AI_ACCOUNTS} 登录 ${entry.name}`;
  return strict ? `这台机器不能隔离成员的运行：借用 ${entry.name} 的本人登录需要本人的 HOME，请先登录自己的账号` : null;
}

/** Once per member/backend and calendar day in the owner's timezone, including background authorization. */
export async function claimAiLoginReminder(app: App, userId: string, backend: string) {
  const key = `ai-login-reminded:${userId}:${backend}`;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: app.config.timezone }).format(new Date());
  if ((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value === today) return false;
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value", key, today);
  return true;
}

/**
 * A member's turn ran on the owner's login of a backend he could log in to himself: once a day he is
 * told how. A plugin credential that feeds this backend starts its own login (the link goes to him);
 * otherwise he is pointed at 账号 → 我的 AI 账号. Only while he waits on the run (runs.ts someoneWaits),
 * and only for a backend whose reminders the owner left on.
 */
export async function remindOwnAiLogin(app: App, userId: string, p: AgentProfile, runId: string) {
  if (!await isAiMember(app, userId) || accountOf(p) || !isolationCapability(p).supported) return;
  const entry = accountEntryFor(app, p);
  if (!entry || !loginReminderOn(app, entry.id) || await loggedIn(app, userId, entry.id)) return;
  const { someoneWaitsOn } = await import("../run/runs.ts");
  if (!await someoneWaitsOn(app, runId) || !await claimAiLoginReminder(app, userId, entry.id)) return;
  const methods = credentialKindsForBackend(entry.id);
  if (methods.length) {
    const { inviteCredential } = await import("../credentials/credentials.ts");
    for (const m of methods) await inviteCredential(app, userId, m, "none", { command: entry.name, applyUrl: null, borrowedAi: true });
    return;
  }
  const { notify } = await import("../../asks/notify.ts");
  await notify(app, { userId, title: `用你自己的 ${entry.name} 账号`,
    body: `你在 omem 里的对话这次借用的是${await nameForOthers(app, OWNER)}的 ${entry.name} 账号。点 ${MY_AI_ACCOUNTS}，登录 ${entry.name}，之后就用你自己的账号和额度。`, link: "#/account" });
}

export async function unisolatedReason(app: App, userId: string, p: AgentProfile): Promise<string | undefined> {
  if (p.transport === "doubao") return;
  if (accountOf(p) || !await member(app, userId)) return;
  return isolationCapability(p).reason ?? (accountEntryFor(app, p) ? "这个后端借用本人的登录" : "这个后端沿用服务进程的环境");
}

export async function accountFor<P extends AgentProfile>(app: App, userId: string | undefined, p: P): Promise<P> {
  if (!userId || !SAFE_ID.test(userId) || accountOf(p) || !await member(app, userId)) return p;
  const entry = accountEntryFor(app, p);
  const sandbox = isolationCapability(p).supported;
  if (entry) {
    const own = sandbox && await loggedIn(app, userId, entry.id);
    const use = await selectCredential(app, userId, entry.id, !own && accountPolicy(app, entry.id) === "owner", sandbox);
    if (use) {
      if (use.holder === OWNER) return { ...p, [credentialUse]: use };
      await ensureAccountHome(app, use.holder, entry);
      const account = await accountRun(app, use.holder, entry, false);
      if (use.holder !== userId) account.borrowed = { state: entry.account.owns, dirs: entry.account.dirs ?? [] };
      return { ...p, [credentialUse]: use, ownAccount: account };
    }
    if (own) return { ...p, ownAccount: await accountRun(app, userId, entry) };
  }
  if (!sandbox) return p;
  if (!entry && app.config.agents.accountIsolation === "require") {
    await ensureAccountHome(app, userId);
    return { ...p, ownAccount: await localAccount(app, userId, p.id) };
  }
  return p;
}

export async function withAccount<P extends AgentProfile>(app: App, userId: string, p: P, others?: () => AgentProfile[] | Promise<AgentProfile[]>): Promise<P> {
  const reason = await accountBlocked(app, userId, p);
  if (!reason) return accountFor(app, userId, p);
  const policy = accountPolicy(app, sourceOf(p));
  if (app.config.agents.accountIsolation === "require" || policy === "own-or-other") {
    for (const q of await others?.() ?? []) {
      if (await accountBlocked(app, userId, q) || !await backendAvailable(q, app.home, app, userId)) continue;
      return accountFor(app, userId, q as P);
    }
    throw new Error(`${reason}；也没有别的符合条件的后端可换`);
  }
  throw new Error(reason);
}

/** On an AI put ahead for a member because the rule for this class of work lends the owner's logins (memberRunOrder): which class. */
export const lentFor = Symbol("lentFor");
/** Read from the settings each time, like the backend's own policy: the owner may have taken it back while the run waited. */
export function isLent(app: App, p: AgentProfile) {
  const cls = (p as AgentProfile & { [lentFor]?: RunClass })[lentFor];
  return !!cls && !!app.config.agents.policy.classes[cls]?.lend;
}

export const memberAccountChoice = Symbol("memberAccountChoice");
export class MemberOwnerQuotaChanged extends Error {}
export type MemberAccountUse = "own" | "owner" | "shared";
type MemberAccountChoice = { holder: string; reason: string; ownerPressure?: string; use?: MemberAccountUse; backgroundShared?: true };
export type AccountPlan<P> = { kind: "ready"; profile: P; reason?: string } | { kind: "blocked"; reason: string; ownerQuota?: true } |
  { kind: "login"; entry: AccountEntry; reason: string };

/**
 * Whose AI a member's run uses, as the owner's “账号来源” name it (`members.assist`, items/member-routine.ts):
 * `own` their own login (or their own Doubao authorization), `shared` a backend nobody logs in to per person,
 * `owner` the owner's login on a backend people log in to. Null: someone else's lent login.
 */
export function memberAccountUseOf(app: App, userId: string, p: AgentProfile): MemberAccountUse | null {
  if (memberBackend(p.source??p.id)) return "own";
  const chosen = selectedMemberAccount(p)?.use;
  if (chosen) return chosen;
  if (p.transport === "doubao") return "own";
  if (!accountEntryFor(app, p)) return "shared";
  const lent = selectedCredential(p);
  if (lent) return lent.holder === OWNER ? "owner" : lent.holder === userId ? "own" : null;
  const account = accountOf(p);
  if (account) return account.userId === userId && !account.borrowed ? "own" : null;
  return "owner";
}

/** Resolve before checking capacity. The owner's spent marks must not hide a member's own account. */
export async function memberAccountPlan<P extends AgentProfile>(app: App, userId: string, p: P, ownLogin: boolean | "prefer" = false, waitForLogin = false, use: MemberAccountUse | undefined = selectedMemberAccount(p)?.use): Promise<AccountPlan<P>> {
  if (memberBackend(p.source??p.id)) return await sourceBackendEnabled(app,p.source??p.id) && (!use || use==="own")
    ? {kind:"ready",profile:p,reason:"仅使用本人的账号授权"} : {kind:"blocked",reason:"此来源未启用或不允许借用账号"};
  if (p.transport === "doubao") return await doubaoTokenSource(app, userId, p)
    ? { kind: "ready", profile: p, reason: "使用自己的豆包云端授权" }
    : { kind: "blocked", reason: await doubaoAuthorizationReason(app, userId) };
  if (!await isAiMember(app, userId)) return { kind: "ready", profile: p };
  const entry = accountEntryFor(app, p);
  const backend = sourceOf(p);
  const policy = isLent(app, p) ? "owner" : accountPolicy(app, backend);
  const supported = SAFE_ID.test(userId) && isolationCapability(p).supported;
  const own = !!entry && supported && await loggedIn(app, userId, entry.id);
  // An explicitly selected source (notably the ones allowed for unattended work) always wins.
  const ownOnly = ownLogin === true;
  if (ownLogin === "prefer" && own && !use && !isLent(app, p)) use = "own";
  const selected = (profile: P, holder: string, reason: string, ownerPressure?: string): AccountPlan<P> => ({
    kind: "ready", reason, profile: { ...profile, [memberAccountChoice]: { holder, reason, ownerPressure, use } },
  });
  if (use) {
    if (ownOnly && use !== "own") return { kind: "blocked", reason: "这次运行只用成员自己的账号" };
    if (use === "own") {
      if (!entry || !supported) return { kind: "blocked", reason: "这个后端无法使用成员自己的登录" };
      if (!own) return { kind: "login", entry, reason: "成员没登录 " + entry.name };
      return selected(await accountFor(app, userId, p), userId, "成员已登录 " + entry.name + "，使用自己的账号");
    }
    if (use === "shared") {
      if (entry) return { kind: "blocked", reason: "这个后端按人登录，请配置 own 或 owner" };
      const blocked = await accountBlocked(app, userId, p);
      return blocked ? { kind: "blocked", reason: blocked } : selected(await accountFor(app, userId, p), OWNER, "使用共享后端");
    }
    if (!entry) return { kind: "blocked", reason: "这个后端不支持按人登录" };
    if (policy !== "owner") return { kind: "blocked", reason: "账号设置不允许借用本人的登录" };
    if (app.config.agents.accountIsolation === "require") return { kind: "blocked", reason: "严格隔离下不能借用本人的登录" };
  }
  if (ownOnly) {
    if (!own) return { kind: "blocked", reason: "这次运行只用成员自己的账号，没有可用的成员登录" };
    return selected(await accountFor(app, userId, p), userId, "使用成员自己的登录");
  }
  // A named model still follows the member's login order. An account we would not borrow
  // cannot be the reason a member uses their own login.
  if (!use && entry && supported) {
    const canBorrow = policy === "owner" && app.config.agents.accountIsolation !== "require" && app.config.credentials.lending === "auto";
    if (own && app.config.agents.members.order.find(item => item.profile === p.id && item.use !== "shared")?.use === "own")
      return selected(await accountFor(app, userId, p), userId, "成员已登录 " + entry.name + "，按成员 AI 顺序先用自己的账号");
    if (own && (!canBorrow || accountOf(p)?.userId === userId))
      return selected(await accountFor(app, userId, p), userId, "按账号设置，使用成员自己的登录");
    if (!own && !canBorrow && waitForLogin) {
      const blocked = await accountBlocked(app, userId, p);
      if (blocked) return { kind: "login", entry, reason: blocked };
    }
  }
  const pressure = await quotaPressure(app, p);
  const spent = await outOfQuotaUntil(app, p);
  const tight = spent ? "额度已用完" : pressure.plan;
  const ownerReason = spent ? "本人的额度已用完" : `本人额度紧张（${tight}）`;
  const ample = quotaless(p) ? "不报额度" : "额度充足";
  if (use === "owner" && entry) {
    if (tight) return { kind: "blocked", ownerQuota: true, reason: ownerReason };
    if (!pressure.known) return { kind: "blocked", reason: "本人额度未知，跳过借用" };
    if (!quotaless(p) && (await quotaOf(app, p))?.error) return { kind: "blocked", reason: "本人额度读取失败，跳过借用" };
    const loan = await selectCredential(app, userId, entry.id, true, supported, true);
    const reason = "本人 " + entry.name + ` ${ample}，借用本人登录` + (p.model ? " · " + p.model : "");
    if (loan) return selected({ ...p, [credentialUse]: loan }, OWNER, reason);
    if (credentialKindsForBackend(entry.id).length || app.config.credentials.lending !== "auto")
      return { kind: "blocked", reason: "凭据出借设置不允许借用本人登录" };
    return selected(p, OWNER, reason);
  }
  if (tight) {
    if (own) {
      const profile = await accountFor(app, userId, p);
      if (credentialKindsForBackend(entry.id).length && !await selectCredential(app, userId, entry.id, true, supported, true))
        return selected(profile, userId, "没有可借用的登录，使用成员自己的登录");
      const why = await wordingForOthers(app, `本人的 ${entry.name} ${spent ? "额度已用完" : "额度紧张"}`);
      return selected(profile, userId, `${why}，使用成员自己的登录`, why);
    }
    return entry && supported
      ? { kind: "login", entry, reason: `${ownerReason}，等待成员登录自己的 ${entry.name}` }
      : { kind: "blocked", reason: `${ownerReason}，没有可用的成员登录`, ownerQuota: true };
  }
  if (entry && pressure.known && policy === "owner" && app.config.agents.accountIsolation !== "require") {
    const use = await selectCredential(app, userId, entry.id, true, supported, true);
    if (use) return selected({ ...p, [credentialUse]: use }, OWNER, `本人${ample}，借用本人登录`);
    if (!credentialKindsForBackend(entry.id).length && app.config.credentials.lending === "auto" && (supported || !await accountBlocked(app, userId, p)))
      return selected(p, OWNER, `本人${ample}，借用本人登录`);
  }
  const blocked = await accountBlocked(app, userId, p);
  if (blocked) {
    if (waitForLogin && entry && supported && !own) return { kind: "login", entry, reason: blocked };
    return { kind: "blocked", reason: blocked };
  }
  const profile = await accountFor(app, userId, p);
  const holder = selectedCredential(profile)?.holder ?? (entry ? accountOf(profile)?.userId : undefined) ?? OWNER;
  const why = policy === "owner" && !pressure.known ? "本人额度未知，按后端设置" : "按后端账号设置";
  return selected(profile, holder, `${why}，${holder === userId ? "用成员自己的登录" : holder === OWNER ? "沿用本机登录" : "借用已开放的成员凭据"}`);
}

export function selectedMemberAccount(p: AgentProfile): MemberAccountChoice | undefined {
  return (p as AgentProfile & { [memberAccountChoice]?: MemberAccountChoice })[memberAccountChoice];
}

/**
 * The same profile with this user's account whether or not they are logged in now: for cleaning up
 * a session their account made earlier (session-cleanup.ts). Null when the account folder is gone.
 */
export async function recordedAccount<P extends AgentProfile>(app: App, userId: string, p: P): Promise<P | null> {
  const entry = accountEntryFor(app, p);
  if (p.peer || p.keyRef || p.transport === "doubao" || !SAFE_ID.test(userId) || userId === OWNER || !existsSync(accountHome(app, userId))) return null;
  return { ...p, ownAccount: entry ? await accountRun(app, userId, entry) : await localAccount(app, userId, p.id) };
}
