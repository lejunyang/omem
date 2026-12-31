import { LoginInstallError, prepareLoginTool } from "../install/command-install.ts";
import { commandToolContext } from "../install/locations.ts";
import { seqFilter, seqFind, seqMap, seqSome } from "../../../core/seq.ts";
import { checkResult, loginResult, refreshResult, stepSchema } from "./credential-schemas.ts";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import type { CredentialBrowser, CredentialContext, CredentialPrompt, CredentialShow, CredentialStep } from "../../../../packages/plugin-sdk/credential.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbBegun, dbTurn, dbStart, dbAfter } from "../../../core/db.ts";
import { activeUser, findUser, nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { HttpError, now, untilAbort, webBase, webLink, zonedParts } from "../../../core/util.ts";
import { notify } from "../../asks/notify.ts";
import { audit } from "../../identity/permissions.ts";
import { memberAccessProfile } from "../../identity/capabilities.ts";
import { connectionSecrets, deleteConnection, findConnection, listConnections, storeConnection } from "../../identity/vault.ts";
import { accountEntry, accountEnv, accountHome, accountStatePaths, clearAccountPaths, ensureAccountHome } from "../accounts/accounts.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import { accountCatalog } from "../backends/catalog.ts";
import { backendLoginReady, credentialReady, credentialWaits } from "./credential-wait.ts";
import { browserLoginView, cancelBrowserRequest, forgetBrowserLogin } from "./browser/grants.ts";

export { registerCredential, timed } from "./credential-registry.ts";
import { timed, commandStateRels, credentialKindsForBackend, credentialMethod, credentialMethods, declaredPaths, defaultSharingScope, requireCredential, type CredentialMethod } from "./credential-registry.ts";
const THREE_DAYS = 3 * 86400_000;
/** A member's login nobody has used (or logged in to) for this long gets no reminders from the background checks. */
const IDLE_REMINDERS = 14 * 86400_000;
const WEEK = 7 * 86400_000;
const MINUTE = 60_000;
const REFRESH_PENDING = "正在重试续签";
const REFRESH_REJECTED = "续签凭据已失效，需要重新授权";
/**
 * The service itself said the login no longer works (a command's outcome). A check that only reads
 * what is on disk (the owner's) cannot see that, so it does not undo it unless the login changed.
 */
const COMMAND_EXPIRED = "命令报告登录已失效，需要重新登录";
const sharingSchema = z.object({ scope: z.enum(["self", "members", "all"]), members: z.array(z.string()).max(200).default([]) }).strict();
export type CredentialSharing = z.infer<typeof sharingSchema>;
type Provision = { backends: string[]; commands: string[]; paths: string[] };
function declarationProvision(app: App, provides: CredentialMethod["provides"]): Provision {
  return { backends: provides.backends, commands: provides.commands.map(c => c.name),
    paths: [...provides.commands.flatMap(commandStateRels),
      ...accountCatalog(app.config.agents.profiles, "declared").filter(e => provides.backends.includes(e.id)).flatMap(e => e.account.owns)] };
}
function mergeProvision(previous: Provision | undefined, next: Provision): Provision {
  if (!previous) return next;
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  return { backends: union(previous.backends, next.backends), commands: union(previous.commands, next.commands), paths: union(previous.paths, next.paths) };
}
export type Hold = {
  state: "none" | "missing" | "logged-in" | "expired"; user?: string; expiresAt?: number; refreshAt?: number;
  checkedAt?: string; checkedDay: string; lastUsedAt?: string; error?: string;
  sharing: CredentialSharing; notified: Record<string, string>; provision?: Provision; suppliedBackends: string[];
};
type Row = { user_id: string; kind: string; state: Hold["state"]; account_name: string | null;
  expires_at: number | null; refresh_at: number | null; checked_at: string | null; check_day: string;
  last_used_at: string | null; error: string | null; sharing: string; notified: string; provision: string | null; supplied_backends: string };
const day = (app: App, at = Date.now()) => zonedParts(at, app.config.timezone).date;
function refreshAt(m: CredentialMethod, expiresAt?: number) {
  if (expiresAt === undefined || !m.refresh) return expiresAt;
  const at = Date.now();
  const lead = Math.min(30 * MINUTE, Math.max(MINUTE, (expiresAt - at) / 2));
  return Math.max(at + MINUTE, Math.floor(expiresAt - lead));
}
export const renewableLogin = (id: string, m: CredentialMethod, hold: Hold) => id !== OWNER && !!m.refresh && hold.state === "logged-in";
export function credentialRefreshPending(id: string, m: CredentialMethod, hold: Hold) {
  return renewableLogin(id, m, hold) &&
    (hold.error?.startsWith(REFRESH_PENDING) === true || (hold.expiresAt ?? Infinity) <= Date.now());
}
/** `access`: the service turned the access token down (`rejected`); someone only said so (`suspect`: renewed at once, usable meanwhile). */
async function retryRefresh(app: App, id: string, m: CredentialMethod, hold: Hold, reason: string, access: "kept" | "rejected" | "suspect" = "kept") {
  const at = Date.now();
  const expiresAt = access === "rejected" ? Math.min(at, hold.expiresAt ?? at) : hold.expiresAt;
  const delay = access !== "kept" ? 0 : (expiresAt ?? Infinity) > at ? 2 * MINUTE : 5 * MINUTE;
  await save(app, id, m.kind, { ...hold, expiresAt, refreshAt: at + delay, checkedAt: now(), error: `${REFRESH_PENDING}：${reason}` });
}
async function member(app: App, id: string) {
  const user = await findUser(app, id);
  return id !== OWNER && activeUser(user) && user.kind === "person";
}
const secretProvider = (kind: string) => `credential:${kind}`;
const keyOf = (app: App, id: string, kind: string) => `${app.home}|${id}|${kind}`;

function fromRow(r: Row): Hold {
  return { state: r.state, user: r.account_name ?? undefined, expiresAt: r.expires_at ?? undefined,
    refreshAt: r.refresh_at ?? undefined, checkedAt: r.checked_at ?? undefined, checkedDay: r.check_day,
    lastUsedAt: r.last_used_at ?? undefined, error: r.error ?? undefined, sharing: JSON.parse(r.sharing), notified: JSON.parse(r.notified),
    provision: r.provision === null ? undefined : JSON.parse(r.provision), suppliedBackends: JSON.parse(r.supplied_backends) };
}
function emptyHold(id: string): Hold {
  return { state: "none", suppliedBackends: [], checkedDay: "", sharing: { scope: defaultSharingScope(id), members: [] }, notified: {} };
}
export async function credentialHold(app: App, userId: string, kind: string): Promise<Hold> {
  const r = await one<Row>(app.db, "select * from credential_holds where user_id=? and kind=?", userId, kind);
  return r ? fromRow(r) : emptyHold(userId);
}
// A fresh login must not resurrect capabilities minted by an earlier login of the same member.
const modelLogins = new WeakMap<App,Map<string,AbortController>>();
export function modelLoginLifetime(app:App,member:string,kind:string) {
  const keys=modelLogins.get(app)??new Map<string,AbortController>(),key=JSON.stringify([member,kind]);
  const current=keys.get(key)??new AbortController();keys.set(key,current);modelLogins.set(app,keys);
  return current.signal;
}
async function revokeModelLogin(app:App,id:string,kind:string) {
  const keys=modelLogins.get(app),key=JSON.stringify([id,kind]);keys?.get(key)?.abort();keys?.delete(key);
  await forgetBrowserLogin(app, id, kind);
}
async function save(app: App, userId: string, kind: string, hold: Hold) {
  if (hold.state!=="logged-in") await revokeModelLogin(app,userId,kind);
  await run(app.db, `insert into credential_holds(user_id,kind,state,account_name,expires_at,refresh_at,check_day,checked_at,sharing,notified,last_used_at,error,provision,supplied_backends)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?) on conflict(user_id,kind) do update set state=excluded.state,account_name=excluded.account_name,
    expires_at=excluded.expires_at,refresh_at=excluded.refresh_at,check_day=excluded.check_day,checked_at=excluded.checked_at,
    sharing=excluded.sharing,notified=excluded.notified,last_used_at=excluded.last_used_at,error=excluded.error,provision=excluded.provision,supplied_backends=excluded.supplied_backends`,
    userId, kind, hold.state, hold.user ?? null, hold.expiresAt ?? null, hold.refreshAt ?? null, hold.checkedDay,
    hold.checkedAt ?? null, JSON.stringify(hold.sharing), JSON.stringify(hold.notified), hold.lastUsedAt ?? null, hold.error ?? null,
    hold.provision ? JSON.stringify(hold.provision) : null, JSON.stringify(hold.suppliedBackends));
}
export async function usableCredential(app: App, id: string, kind: string, sGiven?: Pick<Hold, "state" | "expiresAt">) {
  const s = sGiven === undefined ? await credentialHold(app, id, kind) : sGiven;
  return s.state === "logged-in" && (s.expiresAt === undefined || s.expiresAt > Date.now()) && (id === OWNER || existsSync(accountHome(app, id)));
}
// The owner can still use this machine’s login after a failed or missing check.
// Only an explicit missing or expired result disables it.
export async function availableLogin(app: App, id: string, kind: string, holdGiven?: Awaited<ReturnType<typeof credentialHold>>) {
  const hold = holdGiven === undefined ? await credentialHold(app, id, kind) : holdGiven;
  return (id === OWNER && hold.state === "none") || await usableCredential(app, id, kind, hold);
}
async function backendUsable(app: App, id: string, backend: string, kind: string, holdGiven?: Awaited<ReturnType<typeof credentialHold>>) {
  const hold = holdGiven === undefined ? await credentialHold(app, id, kind) : holdGiven;
  const backends = id === OWNER ? credentialMethod(kind)?.provides.backends : hold.suppliedBackends;
  return !!backends?.includes(backend) && await availableLogin(app, id, kind, hold);
}
export const credentialBackendLogin = (app: App, id: string, backend: string) => seqSome(credentialKindsForBackend(backend), m => backendUsable(app, id, backend, m.kind));
export type CredentialUse = { holder: string; kind: string; requester: string; backend: string };
export const credentialUse = Symbol("credentialUse");
export function selectedCredential(profile: object) {
  return (profile as { [credentialUse]?: CredentialUse })[credentialUse];
}
export async function mayUseCredential(app: App, use: CredentialUse, holdGiven?: Awaited<ReturnType<typeof credentialHold>>) {
  const hold = holdGiven === undefined ? await credentialHold(app, use.holder, use.kind) : holdGiven;
  if (!credentialMethod(use.kind)?.provides.backends.includes(use.backend) || !await backendUsable(app, use.holder, use.backend, use.kind, hold)) return false;
  if (use.holder === use.requester) return true;
  return app.config.credentials.lending === "auto" && (use.holder === OWNER || await member(app, use.holder)) &&
    (hold.sharing.scope === "all" || hold.sharing.scope === "members" && hold.sharing.members.includes(use.requester));
}
export async function selectCredential(app: App, requester: string, backend: string, allowLoan: boolean, sandbox: boolean, ownerOnly = false) {
  const methods = credentialKindsForBackend(backend);
  const own = await seqFind(methods, async m => sandbox && await backendUsable(app, requester, backend, m.kind));
  if (own && !ownerOnly) return { requester, backend, holder: requester, kind: own.kind };
  if (!allowLoan || !methods.length || app.config.credentials.lending !== "auto") return;
  const kinds = methods.map(m => m.kind);
  const rows = await all<Row>(app.db, `select * from credential_holds where kind in (${kinds.map(() => "?").join(",")})
    and (state='logged-in' or user_id=?) order by (user_id=?) desc,coalesce(last_used_at,'') desc,user_id,kind`, ...kinds, OWNER, OWNER);
  for (const row of rows) {
    const holder = row.user_id;
    if (holder === requester || (holder === OWNER ? app.config.agents.accountIsolation === "require" : ownerOnly || !sandbox)) continue;
    const use = { requester, backend, holder, kind: row.kind };
    if (await mayUseCredential(app, use, fromRow(row))) return use;
  }
}
export async function credentialSucceeded(app: App, profile: object) {
  const use = selectedCredential(profile);
  if (!use) return;
  try {
    await run(app.db, "update credential_holds set last_used_at=? where user_id=? and kind=?", now(), use.holder, use.kind);
  } catch {
    // Recency only ranks future loans. Retrying this completed turn could repeat tool actions.
    console.warn("[omem] 更新凭据最近使用时间失败，已保留本轮结果");
  }
}
export async function credentialAccountView(app: App, id: string, backend: string) {
  for (const m of credentialKindsForBackend(backend)) {
    const hold = await credentialHold(app, id, m.kind);
    if (await backendUsable(app, id, backend, m.kind, hold)) return { ...hold, kind: m.kind, name: m.name };
  }
  return null;
}
export function credentialMemberEnv(app: App, id: string, m: CredentialMethod): Record<string, string> {
  return Object.assign({}, ...m.provides.backends.map(b => {
    const e = accountEntry(app, b); return e ? accountEnv(app, id, e) : {};
  }));
}
export { context as credentialContext };
async function context(app: App, id: string, m: CredentialMethod, signal: AbortSignal, mode: "supply" | "check" | "logout"): Promise<CredentialContext> {
  const home = id === OWNER ? homedir() : accountHome(app, id);
  if (id !== OWNER) {
    const provision = declarationProvision(app, m.provides);
    if (mode === "supply") {
      signal.throwIfAborted();
      const hold = await credentialHold(app, id, m.kind);
      const merged = mergeProvision(hold.provision, provision);
      accountStatePaths(app, id, merged.paths);
      await save(app, id, m.kind, { ...hold, state: hold.state === "none" ? "missing" : hold.state, provision: merged });
    } else accountStatePaths(app, id, provision.paths);
  }
  const env = id === OWNER ? process.env : credentialMemberEnv(app, id, m);
  return { userId: id, home, ...(m.provides.commandTool && { commandTool: commandToolContext(app, m, id) }), env: { ...env, HOME: home }, signal, settings: await m.settings(), userSettings: await m.userSettings(id), secret: {
    async get() { signal.throwIfAborted(); const c = await findConnection(app, id, secretProvider(m.kind)); return c ? (await connectionSecrets(app, c.id))?.accessToken ?? null : null; },
    async set(value) {
      signal.throwIfAborted();
      if (mode === "check" || id === OWNER) throw new Error("检查凭据时不能写入秘密");
      const provider = secretProvider(m.kind);
      if (value === null) { const c = await findConnection(app, id, provider); if (c) await deleteConnection(app, c.id); return; }
      if (!value || value.length > 65_536) throw new Error("秘密需要 1–65536 个字符");
      await storeConnection(app, { userId: id, provider, accountId: m.kind, accountName: m.name, scopes: [], accessToken: value });
    },
  } };
}

/** Host-only model callbacks always use the requester, never credential selection/lending. */
export async function ownModelContext(app: App, id: string, m: CredentialMethod, signal: AbortSignal) {
  if (!m.modelSource || m.signal.aborted || !activeUser(await findUser(app,id)) || !await usableCredential(app,id,m.kind)) return null;
  return context(app,id,m,AbortSignal.any([m.signal,signal]),"check");
}

// All lifecycle operations for one hold serialize, including cancellation before logout.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const job = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(() => dbAfter(() => fn()));
  queues.set(key, job);
  void job.finally(() => { if (queues.get(key) === job) queues.delete(key); }).catch(() => {});
  return job;
}
/** Whether omem can start this person's login (a member's in their account sandbox, the owner's through the plugin's ownerLogin). */
export const canStartLogin = async (app: App, id: string, m: CredentialMethod) => id === OWNER ? !!m.ownerLogin : await member(app, id) && sandboxSupport().ok;
export const sharesWith = (hold: Hold, requester: string) =>
  hold.sharing.scope === "all" || hold.sharing.scope === "members" && hold.sharing.members.includes(requester);
/** The owner's login works, and the settings let it run other people's commands on this machine. */
export const ownerLoginServes = async (app: App, kind: string) => await availableLogin(app, OWNER, kind) &&
  app.config.agents.accountIsolation !== "require" && app.config.security.egress.mode !== "all-sandboxed";
/** It serves and is lent to this member as it is, nobody asked. */
export const ownerLends = async (app: App, id: string, kind: string) => app.config.credentials.lending === "auto" &&
  sharesWith(await credentialHold(app, OWNER, kind), id) && await ownerLoginServes(app, kind);
/** The account page, starting this credential's login as it opens. */
export const loginLink = (kind: string) => `#/account?login=${encodeURIComponent(kind)}`;
async function reminder(app: App, id: string, m: CredentialMethod, state: "expired" | "expiring" | "failed") {
  const hold = await credentialHold(app, id, m.kind), today = day(app);
  // A login is under way: its own card says how it ends.
  if (hold.notified[state] === today || state === "expired" && hold.error === REFRESH_REJECTED && hold.notified.expired || logins.has(keyOf(app, id, m.kind))) return;
  const startable = await canStartLogin(app, id, m);
  await notify(app, { userId: id, title: `${m.name} ${state === "expired" ? "登录过期了" : state === "failed" ? "授权或检查失败" : "三天内到期"}`,
    body: startable ? `打开这条通知会开始重新登录 ${m.name}，在官方页面确认即可。${id === OWNER ? "" : "此前的账号文件会保留。"}`
      : id === OWNER ? "用的是这台机器上已有的登录，请在本机重新授权。" : `请重新授权 ${m.name}。此前的账号文件会保留。`,
    link: startable ? loginLink(m.kind) : "#/account" });
  await save(app, id, m.kind, { ...hold, notified: { ...hold.notified, [state]: today } });
}
/** A command can lose access without the holder losing their login. Only call onConfirmed under
 * the holder's lifecycle lock, after a fresh check (when declared), and never for a replaced login.
 * A boolean instead of the callback is for callers that have already established expiry.
 * `suspected`: only the agent read it that way. A login that renews itself is renewed, not taken out of use:
 * one tool that keeps its own sign-in must not cut off everything else on this login. */
export function expireCommandCredential(app: App, id: string, m: CredentialMethod,
  onConfirmed: boolean | ((renews: boolean) => boolean | Promise<boolean>) = true, reported = Date.now(), suspected = false) {
  const key = keyOf(app, id, m.kind), verify = typeof onConfirmed === "function";
  const changed = () => m.signal.aborted || (loginChangedAt.get(key) ?? 0) >= reported || (verify && logins.has(key));
  if (changed()) return Promise.resolve("changed" as const);
  return serial(key, async () => {
    if (changed()) return "changed" as const;
    let hold = await credentialHold(app, id, m.kind);
    const renews = renewableLogin(id, m, hold);
    // A rejected renewal is conclusive. A renewable access token, on the other hand, needs the
    // existing renewal path, not a local-file check or a request to sign in again.
    if (verify && !renews && hold.error !== REFRESH_REJECTED && m.check && canCheck(id, hold.state)) {
      try {
        const fresh = checkResult.parse(await timed(m, 3000, async signal => m.check!(await context(app, id, m, signal, "check"))));
        if (changed()) return "changed" as const;
        if (fresh.state === "ok" && (fresh.expiresAt ?? Infinity) > Date.now()) {
          if (fresh.expiresAt === undefined && (hold.expiresAt ?? Infinity) <= Date.now()) return "unknown" as const;
          return "valid" as const;
        }
      } catch { return "unknown" as const; }
      hold = await credentialHold(app, id, m.kind);
    }
    const remind = verify ? await onConfirmed(renews) : onConfirmed;
    if (!canCheck(id, hold.state) || hold.error === REFRESH_REJECTED) return "confirmed" as const;
    if (renews) {
      if (!credentialRefreshPending(id, m, hold) || (hold.expiresAt ?? Infinity) > Date.now())
        await retryRefresh(app, id, m, hold, "命令报告访问令牌不可用", suspected ? "suspect" : "rejected");
    } else {
      await save(app, id, m.kind, { ...hold, state: "expired", refreshAt: undefined, error: COMMAND_EXPIRED });
      if (remind) await reminder(app, id, m, "expired");
    }
    return "confirmed" as const;
  });
}
/**
 * A member's own login gave nothing and the owner's did not answer for it (credential-execution.ts): ask them
 * once a day to authorize — omem starts the login and sends them its link — or, when the service said no
 * permission, send the application link. Never waits for them. `borrowedAi`: their turn ran on the owner's AI
 * login (accounts/member.ts); a card once a week whose button gets the link.
 */
export async function inviteCredential(app: App, id: string, m: CredentialMethod, reason: "none" | "unauthenticated" | "expired" | "denied",
  detail: { command: string; applyUrl: string | null; ownerDenied?: boolean; loggedIn?: boolean; borrowedAi?: boolean }) {
  if (m.signal.aborted || (id === OWNER ? reason === "denied" || !await canStartLogin(app, id, m) : !await member(app, id)) ||
      (reason === "denied" && !detail.applyUrl)) return;
  const hold = await credentialHold(app, id, m.kind), today = day(app);
  // A stale "no login", or a command that did not start, asks for no login once he has a valid one or omem is renewing it.
  if (reason !== "denied" && (await usableCredential(app, id, m.kind, hold) || credentialRefreshPending(id, m, hold))) return;
  const { borrowedAi } = detail, key = borrowedAi ? "covered" : reason !== "denied" ? "invite" : `denied:${detail.applyUrl!.slice(0, 300)}`;
  if (hold.notified[key] === today || borrowedAi && (hold.notified.invite === today || Date.parse(today) - Date.parse(hold.notified.covered ?? "") < WEEK)) return;
  const kept = Object.entries(hold.notified).filter(([k, v]) => !(k === "invite" || k.startsWith("denied:")) || v === today);
  await save(app, id, m.kind, { ...hold, notified: { ...Object.fromEntries(kept), [key]: today } });
  if (reason === "denied" && detail.ownerDenied) {
    await notify(app, { userId: id, title: `${m.name}：这个资源要申请权限`,
      body: `运行 ${detail.command} 时，用${await nameForOthers(app, OWNER)}的账号也没有这个资源的权限。可前往 ${detail.applyUrl} 用你自己的账号申请` +
        `${detail.loggedIn ? "" : `（申请前先在 omem 授权${m.name}，登录链接另外发给你了）`}；申请下来后 omem 就用你自己的账号查。`, link: "#/account" });
    return;
  }
  if (reason === "denied") {
    await notify(app, { userId: id, title: `${m.name}：你没有这个资源的权限`,
      body: `运行 ${detail.command} 时资源服务说你没有权限。需要以后用你自己的账号查，可前往 ${detail.applyUrl} 申请。`, link: "#/account" });
    return;
  }
  const state = reason === "none" ? `你还没有在 omem 里授权${m.name}` : `你的${m.name}登录${reason === "expired" ? "过期了" : "失效了"}`;
  const why = `运行 ${detail.command} 要用${m.name}，${state}。${borrowedAi ? `这次先借用了${await nameForOthers(app, OWNER)}的登录；授权后就用你自己的账号和额度。` : "授权后 omem 就用你自己的账号查。"}`;
  // Nothing waits for it, and an official link only lives for minutes: the link is made when they press the button.
  if (borrowedAi && await canStartLogin(app, id, m)) {
    await notify(app, { userId: id, title: `${m.name} 可以换成你自己的登录`, body: `${why}不影响这次的结果，方便时再点按钮获取登录链接。`,
      link: loginLink(m.kind), loginKind: m.kind });
    return;
  }
  try {
    dbTurn(() => startCredentialLogin(app, id, m.kind, why)).catch(() => { /* Failure is reported to them by the login itself. */ }); await dbBegun();
  } catch {
    await notify(app, { userId: id, title: `请授权 ${m.name}`, body: why, link: "#/account" });
  }
}
/**
 * Reminders from the daily check, a refresh or a finished login (not from a command that needs the login now):
 * a member hears about a login only while it is in use (used by a command, or logged in, within two weeks). One idle longer stays quiet; when a run needs it
 * again, that run starts the login (inviteCredential, expireCommandCredential). Nor is he told while the
 * owner's login answers his reads (本人的登录兜底); a write that needs his own starts its login.
 */
const quietHold = async (app: App, id: string, m: CredentialMethod, s: Hold) => id !== OWNER && (app.config.credentials.ownerFallback && await ownerLends(app, id, m.kind) ||
  ![s.lastUsedAt, s.notified.login].some(at => at && Date.now() - Date.parse(at) < IDLE_REMINDERS));
async function remindHold(app: App, id: string, m: CredentialMethod) {
  const s = await credentialHold(app, id, m.kind);
  if (m.provides.commandTool || renewableLogin(id, m, s) || await quietHold(app, id, m, s)) return;
  if (s.state === "expired" || s.expiresAt !== undefined && s.expiresAt <= Date.now()) await reminder(app, id, m, "expired");
  else if (s.state === "logged-in" && s.expiresAt !== undefined && s.expiresAt - Date.now() <= THREE_DAYS) await reminder(app, id, m, "expiring");
}
/** `page`: the login goes on on the account page (a step with text or a question): `url` is that page when known. */
type LoginReply = { url?: string; code?: string; done?: boolean; page?: true;
  /** omem is renewing it and will say when it works (renewOrLogin): the person has nothing to do. */
  renewing?: true };
/** What a login asked the person, waiting for their answer (`answerCredentialInput`); `id` names this one question. */
type Question = { id: string; prompt: CredentialPrompt; answer(value: string): void; fail(e: Error): void };
type Pending = { method: CredentialMethod; abort: AbortController; signal?: AbortSignal; reply: Promise<LoginReply>; url?: string; code?: string; text?: string;
  question?: Question; notice?: string; noticeLink?: string; finished: Promise<AbortSignal | null>;
  /** When the official link shown last stops working, if the plugin said. */
  linkUntil?: number };
/** What a person may type into a login's question: one line, at most 8 KB. */
const ANSWER_MAX = 8192;
const logins = new Map<string, Pending>();
/** Last replacement or removal: a failure from an earlier login cannot invalidate its successor. */
const loginChangedAt = new Map<string, number>();
/** A renewal that keeps failing this long after the access token ended is no longer waited for. */
const RENEWAL_GRACE = 15 * MINUTE;
/**
 * A run needs this login. One that renews itself is renewed now, and the person is asked only when the renewal
 * is refused or has been failing for a while: a login left waiting for someone holds the renewal back.
 */
export async function renewOrLogin(app: App, id: string, kind: string, why?: string, notifyPrivate = true): Promise<LoginReply> {
  const m = requireCredential(kind);
  if (renewableLogin(id, m, await credentialHold(app, id, kind)) && !logins.has(keyOf(app, id, kind))) {
    const hold = await refreshCredential(app, id, kind);
    if (await usableCredential(app, id, kind, hold)) return { done: true };
    if (credentialRefreshPending(id, m, hold) && Date.now() - (hold.expiresAt ?? 0) < RENEWAL_GRACE) return { renewing: true };
  }
  return startCredentialLogin(app, id, kind, why, notifyPrivate);
}
/** Its link is already on another card, or being fetched. */
export const credentialLoginPending = (app: App, id: string, kind: string) => logins.has(keyOf(app, id, kind));
export function pendingBrowserAttempt(app: App, id: string, kind: string) {
  const p = logins.get(keyOf(app, id, kind));
  if (!p?.url || p.question || p.code || p.text || p.signal?.aborted || !p.linkUntil || p.linkUntil <= Date.now()) return;
  const url = new URL(p.url);
  if (url.protocol === "https:" && !url.username && !url.password)
    return { url: p.url, until: p.linkUntil, reply: p.reply, finished: p.finished };
}
/** How long the person has, in minutes: the login as a whole ends after 11, an official link often sooner. */
const linkMinutes = (p: Pending) => Math.max(1, Math.min(11, p.linkUntil ? Math.floor((p.linkUntil - Date.now()) / MINUTE + 0.5) : 11));
/** `why`: said before the link when omem starts the login on its own (inviteCredential). `card`: the notification whose button asked for it, which then shows the link. */
export async function startCredentialLogin(app: App, id: string, kind: string, why?: string, notifyPrivate = true, card?: string): Promise<LoginReply> {
  return (await beginLogin(app, id, kind, why, notifyPrivate, card)).reply;
}
export type PreparedLogin = NonNullable<Awaited<ReturnType<NonNullable<CredentialBrowser["prepareLogin"]>>>>;
export async function loginForCommand(app: App, id: string, kind: string, why: string, signal: AbortSignal) {
  const attempt = await beginLogin(app, id, kind, why, true, undefined, undefined, signal);
  await untilAbort(signal, async () => { await attempt.reply; await attempt.finished; });
}
async function beginLogin(app: App, id: string, kind: string, why?: string, notifyPrivate = true, card?: string,
    prepared?: PreparedLogin, cancel?: AbortSignal): Promise<Pending> {
  const m = requireCredential(kind);
  const owner = id === OWNER;
  if (owner && !m.ownerLogin) throw new HttpError(400, "用的是这台机器上已有的登录，请在本机授权");
  if (!owner && !await member(app, id)) throw new HttpError(400, "只有已启用的成员可以登录凭据");
  const support = sandboxSupport();
  if (!owner && !support.ok) throw new HttpError(400, "成员凭据需要账号沙箱：" + support.reason);
  if (!owner) await ensureAccountHome(app, id);
  const key = keyOf(app, id, kind), pending = logins.get(key);
  cancel?.throwIfAborted();
  if (prepared && (owner || pending)) throw new HttpError(409, "请使用当前的登录申请");
  if (pending) return pending;
  const abort = new AbortController();
  let resolve!: (v: LoginReply) => void, reject!: (e: unknown) => void;
  let finish!: (lifetime: AbortSignal | null) => void;
  const p: Pending = { method: m, abort, reply: new Promise((yes, no) => { resolve = yes; reject = no; }), notice: card,
    finished: new Promise(done => { finish = done; }) };
  logins.set(key, p);
  try { await revokeModelLogin(app,id,kind); }
  catch (error) { logins.delete(key); finish(null); reject(error); return p; }
  let replied = false, signedIn = false, showing: Promise<string | undefined> | undefined;
  const answer = (fn: () => void) => { if (!replied) { replied = true; clearTimeout(first); fn(); } };
  const first = setTimeout(() => abort.abort(new Error("60 秒内没有给出登录链接")), 60_000);
  const timeout = AbortSignal.timeout(660_000);
  const signal = AbortSignal.any([abort.signal, m.signal, timeout, ...(cancel ? [cancel] : [])]);
  p.signal = signal;
  // A question still open when the login ends (timed out, cancelled, logged out) is answered by no one.
  signal.addEventListener("abort", () => p.question?.fail(new Error("登录已结束")), { once: true });
  await dbStart(() => serial(key, async () => {
    try {
      const ctx = await context(app, id, m, signal, owner ? "check" : "supply");
      const display = async (step: CredentialStep, notifyStep = notifyPrivate) => {
        signal.throwIfAborted();
        const s = stepSchema.parse(step);
        p.question?.fail(new Error("登录换到了下一步"));
        p.url = s.url; p.code = s.code; p.text = s.text;
        p.linkUntil = s.expiresInSec ? Date.now() + s.expiresInSec * 1000 : undefined;
        // Something to copy or to answer is done on the account page: Feishu gets a link to it, never the question.
        const onPage = !!(s.text || s.input);
        const link = onPage ? loginLink(kind) : s.url!;
        const said = onPage ? link : `${link}\n${s.code ?? ""}`;
        if (notifyStep && p.noticeLink !== said) {
          // The card opens the official page itself: no stop at the account page on the way.
          const body = onPage
            ? `${why ? why + "\n" : ""}打开链接，在 omem 的账号页${s.input ? "按提示填写或选择" : "照页面上的说明操作"}。${linkMinutes(p)} 分钟内完成授权${(await credentialWaits(app, id, kind)).length ? "，完成后助手会接着做刚才的事" : ""}。`
            : `${why ? why + "\n" : ""}打开链接${s.code ? `，验证码 ${s.code}` : ""}，在官方页面确认。链接 ${linkMinutes(p)} 分钟内有效，过期了可以在这张卡片上重新获取${(await credentialWaits(app, id, kind)).length ? "，完成后助手会接着做刚才的事" : ""}。`;
          p.notice = (await notify(app, { userId: id, title: `omem 正在为你登录 ${m.name}`, tone: "warning", body, link, linkText: onPage ? "打开账号页" : "打开官方页面登录", urgency: "urgent",
            ...(p.notice ? { replaces: p.notice } : {}) })).id;
          p.noticeLink = said;
        }
        const page = webBase(app) ? webLink(app, link) : undefined;
        answer(() => resolve(onPage ? { ...(page ? { url: page } : {}), page: true } : { url: s.url!, ...(s.code !== undefined ? { code: s.code } : {}) }));
        if (!s.input) return;
        let ok!: (v: string) => void, no!: (e: Error) => void;
        const asked = new Promise<string>((yes, fail) => { ok = yes; no = fail; });
        // A plugin that stops waiting for it must not leave an unhandled rejection behind.
        asked.catch(() => {});
        const q: Question = { id: randomUUID(), prompt: s.input,
          answer: v => { if (p.question === q) p.question = undefined; ok(v); },
          fail: e => { if (p.question === q) p.question = undefined; no(e); } };
        p.question = q;
        return asked;
      };
      // SDK 的无输入步骤允许插件直接返回。结算前等链接和通知发完，以免完成状态抢先回复。
      const show = ((step: CredentialStep) => step.input ? display(step) : (showing = display(step))) as CredentialShow;
      if (m.provides.commandTool && !ctx.commandTool) {
        await prepareLoginTool(app, m, ctx, step => display(step, false));
        p.text = undefined;
      }
      if (prepared) await show({ url: prepared.url, expiresInSec: prepared.expiresInSec });
      const result = loginResult.parse(await untilAbort(signal, () =>
        prepared ? prepared.complete(ctx) : owner ? m.ownerLogin!(ctx, show) : m.login(ctx, show)));
      await showing;
      signedIn = true;
      if (!owner && m.provide) await untilAbort(signal, () => m.provide!(ctx));
      signal.throwIfAborted();
      await save(app, id, kind, { ...await credentialHold(app, id, kind), ...result, suppliedBackends: m.provides.backends, expiresAt: result.expiresAt, state: "logged-in",
        refreshAt: owner ? undefined : refreshAt(m, result.expiresAt), checkedAt: now(), checkedDay: day(app), error: undefined,
        // The day of this login: its reminders follow for two weeks even before a command uses it (idleHold).
        notified: { ...Object.fromEntries(Object.entries((await credentialHold(app, id, kind)).notified).filter(([key, at]) => at === day(app) && (key === "invite" || key.startsWith("denied:")))), login: day(app) } });
      loginChangedAt.set(key, Date.now());
      await settleLoginCard(app, id, m, p, "done");
      await remindHold(app, id, m);
      await credentialReady(app, id, kind, m.name);
      for (const backend of m.provides.backends) await backendLoginReady(app, id, backend);
      answer(() => resolve({ done: true }));
      finish(m.provides.browser ? modelLoginLifetime(app, id, kind) : null);
    } catch (e) {
      const reason = e instanceof Error ? e.message.replace(/\s+/g, " ").slice(0, 200) : "";
      if (!signal.aborted) console.warn(`[omem] ${m.name} 登录没有完成（${id}）：${reason}`);
      if (!signal.aborted || timeout.aborted || !replied) {
        const hold = await credentialHold(app, id, kind);
        // Only the attempt failed: the owner's login on this machine is what it was, and so is a member's that
        // still works or renews itself. Renewal goes on where the login held it back.
        const renews = renewableLogin(id, m, hold);
        if (e instanceof LoginInstallError) await save(app, id, kind, { ...hold, error: e.message, checkedAt: now() });
        else if (!owner && !signedIn && (renews || await usableCredential(app, id, kind, hold))) {
          if (renews) await retryRefresh(app, id, m, hold, "重新登录没有完成", "suspect");
        } else await save(app, id, kind, { ...hold, ...(owner ? {} : { state: "expired" as const }), error: "授权或供给失败，请重新登录", checkedAt: now() });
        const late = timeout.aborted || abort.signal.aborted || !!p.linkUntil && p.linkUntil <= Date.now();
        if (p.notice) await settleLoginCard(app, id, m, p, late ? "expired" : "failed", late ? "" : reason);
        else if (notifyPrivate && !(e instanceof LoginInstallError) && (!owner || hold.state !== "logged-in")) await reminder(app, id, m, "failed");
      } else if (p.notice) await settleLoginCard(app, id, m, p, "cancelled");
      answer(() => reject(new HttpError(502, signal.aborted ? "登录取消或超时，请重试" : "授权或供给失败，请重新登录")));
    } finally { finish(null); clearTimeout(first); abort.abort(); p.question?.fail(new Error("登录已结束")); if (logins.get(key) === p) logins.delete(key); }
  }));
  return p;
}
/** Follow exactly this attempt, even if the member leaves the page for the provider. */
export function browserCredentialLogin(app: App, id: string, kind: string, cancel: AbortSignal, prepared?: PreparedLogin) {
  return beginLogin(app, id, kind, undefined, false, undefined, prepared, cancel);
}
/**
 * What the person entered for the question their login is waiting on (`show({ input })`), from their own web
 * session (the route checks that). Taken once and handed only to the plugin's login: never stored, logged or
 * echoed. `question` must be the one on the page now; a question the login moved past or that ended is refused.
 */
export function answerCredentialInput(app: App, id: string, kind: string, question: string, value: string) {
  const p = logins.get(keyOf(app, id, kind)), q = p?.question;
  if (!p || !q || q.id !== question || p.signal?.aborted) throw new HttpError(409, "这一步已经过去，或这次登录已经结束：看页面上现在要做什么");
  const v = value.trim();
  if (!v || v.length > ANSWER_MAX || /[\r\n\0]/.test(v)) throw new HttpError(400, `要填一行内容（不超过 ${ANSWER_MAX} 个字符）`);
  if (q.prompt.choices && !q.prompt.choices.some(c => c.value === v)) throw new HttpError(400, "要选页面上给的一项");
  q.answer(v);
  return { ok: true };
}
/**
 * The login card says how this login ended, on the same card (green when done; otherwise its link is
 * gone and its button gets a new one, onto the same card), so an expired link is not left to be tried in
 * Feishu or in the web list.
 */
async function settleLoginCard(app: App, id: string, m: CredentialMethod, p: Pending, end: "done" | "expired" | "failed" | "cancelled", reason = "") {
  const asked = p.notice;
  if (!asked) return;
  p.notice = undefined;
  const again = await canStartLogin(app, id, m);
  const why = end === "expired" ? "授权链接已过期" : end === "failed" ? `授权没有完成${reason ? `（${reason}）` : ""}` : "这次登录已取消";
  try {
    await notify(app, end === "done"
      ? { userId: id, replaces: asked, tone: "done", title: `${m.name} 已登录`, body: "授权完成，之后用到它时直接用这次的登录。", link: null }
      : { userId: id, replaces: asked, tone: "warning", title: `${m.name} 没有登录成功`, body: `${why}，原来的链接不能再用。${again ? "要用的时候点按钮重新获取登录链接。" : "请重新授权。"}`,
        ...(again ? { link: loginLink(m.kind), loginKind: m.kind } : { link: "#/account" }) });
    await run(app.db, "update notifications set link = null where id = ?", asked);
    if (end !== "done") {
      const hold = await credentialHold(app, id, m.kind);
      // It already asks them to log in again: today's 过期 / 失败 reminders are this card.
      await save(app, id, m.kind, { ...hold, notified: { ...hold.notified, failed: day(app), expired: day(app) } });
    }
  } catch (e) { console.warn(`[omem] 更新 ${m.name} 的登录卡片失败：${(e as Error).message}`); }
}

export function refreshCredential(app: App, id: string, kind: string) {
  const m = requireCredential(kind);
  if (id === OWNER) return checkCredential(app, id, kind);
  return serial(keyOf(app, id, kind), async () => {
    const s = await credentialHold(app, id, kind);
    if (s.state !== "logged-in") return s;
    let phase = "刷新访问令牌";
    let recovered = false;
    try {
      if (m.refresh) {
        const result = await timed(m, 120_000, async signal => {
          const ctx = await context(app, id, m, signal, "supply");
          const r = await untilAbort(signal, () => m.refresh!(ctx));
          if (r === null) return null;
          const result = refreshResult.parse(r);
          phase = "向工具供给新令牌";
          if (m.provide) await untilAbort(signal, () => m.provide!(ctx));
          return result;
        });
        const hold = await credentialHold(app, id, kind);
        if (result === null) {
          const notified = { ...hold.notified };
          delete notified.expired;
          await save(app, id, kind, { ...hold, notified, state: "expired", refreshAt: undefined, error: REFRESH_REJECTED, checkedAt: now() });
        } else {
          await save(app, id, kind, { ...hold, ...result, suppliedBackends: m.provides.backends, expiresAt: result.expiresAt, refreshAt: refreshAt(m, result.expiresAt), checkedAt: now(), error: undefined });
          loginChangedAt.set(keyOf(app, id, kind), Date.now());
          recovered = credentialRefreshPending(id, m, hold);
        }
      } else if (s.expiresAt !== undefined && s.expiresAt <= Date.now()) await save(app, id, kind, { ...await credentialHold(app, id, kind), state: "expired", refreshAt: undefined });
      else await save(app, id, kind, { ...await credentialHold(app, id, kind), refreshAt: s.expiresAt });
    } catch (error) {
      if (!m.signal.aborted) {
        const detail = error instanceof z.ZodError ? "返回格式无效" : error instanceof Error && error.name === "TimeoutError" ? "超时" : "失败";
        await retryRefresh(app, id, m, await credentialHold(app, id, kind), phase + detail);
        await audit(app, id, "credentials.refresh.retry", kind, { phase, reason: detail });
      }
    }
    if (recovered) {
      await credentialReady(app, id, kind, m.name);
      for (const backend of m.provides.backends) await backendLoginReady(app, id, backend);
    }
    await remindHold(app, id, m);
    return credentialHold(app, id, kind);
  });
}
function canCheck(id: string, state: Hold["state"]) {
  return id === OWNER || state !== "none";
}
export function checkCredential(app: App, id: string, kind: string,
  opts: { remind?: boolean; timeoutMs?: number; onChecked?: (state: "missing" | "expired" | "logged-in") => void } = {}) {
  const m = requireCredential(kind);
  return serial(keyOf(app, id, kind), async () => {
    const s = await credentialHold(app, id, kind);
    if (!m.check || !canCheck(id, s.state)) return s;
    if (renewableLogin(id, m, s) && s.error?.startsWith(REFRESH_PENDING)) {
      await run(app.db, "update credential_holds set check_day=? where user_id=? and kind=?", day(app), id, kind);
      return { ...s, checkedDay: day(app) };
    }
    try {
      const result = checkResult.parse(await timed(m, opts.timeoutMs ?? 120_000, async signal => m.check!(await context(app, id, m, signal, "check"))));
      const expiresAt = result.state === "missing" || result.expiresAt === null ? undefined : result.expiresAt ?? s.expiresAt;
      let state: Hold["state"] = result.state === "missing" ? "missing" : result.state === "expired" || expiresAt !== undefined && expiresAt <= Date.now() ? "expired" : "logged-in";
      if (state !== "logged-in" && renewableLogin(id, m, s)) {
        // A command needs the check's actual verdict even while the hold stays usable for automatic renewal.
        opts.onChecked?.(state);
        await retryRefresh(app, id, m, { ...s, checkedDay: day(app) }, "检查发现访问令牌不可用", "rejected");
        return await credentialHold(app, id, kind);
      }
      // The same login on disk the service already turned down: still expired until a new login.
      const unchanged = s.state === "expired" && (s.error === REFRESH_REJECTED ||
        s.error === COMMAND_EXPIRED && expiresAt === s.expiresAt && (result.user ?? s.user) === s.user);
      if (unchanged) state = "expired";
      opts.onChecked?.(state);
      await save(app, id, kind, { ...await credentialHold(app, id, kind), state,
        suppliedBackends: id === OWNER ? m.provides.backends : s.suppliedBackends,
        user: result.state === "missing" && !unchanged ? undefined : result.user ?? s.user, expiresAt,
        refreshAt: id === OWNER || state !== "logged-in" ? undefined : (expiresAt === s.expiresAt ? s.refreshAt : undefined) ?? refreshAt(m, expiresAt), checkedAt: now(), checkedDay: day(app),
        error: unchanged ? s.error : undefined });
      if (state === "logged-in" && s.state !== "logged-in") {
        await credentialReady(app, id, kind, m.name);
        for (const backend of s.suppliedBackends) await backendLoginReady(app, id, backend);
      }
    } catch {
      await save(app, id, kind, { ...await credentialHold(app, id, kind), checkedAt: now(), checkedDay: day(app), error: s.error === REFRESH_REJECTED ? s.error : "检查失败，请稍后重试" });
      if (opts.remind !== false && !renewableLogin(id, m, s) && s.error !== REFRESH_REJECTED && !await quietHold(app, id, m, s)) await reminder(app, id, m, "failed");
    }
    if (opts.remind !== false) await remindHold(app, id, m);
    return credentialHold(app, id, kind);
  });
}
/** The files a callback may have written, even if the plugin has since changed or stopped. */
export async function heldCredentialDeclarations(app: App, id: string) {
  const rows = await all<Row & { name: string }>(app.db, `select h.*,json_extract(k.declaration,'$.name') as name from credential_holds h
    join credential_kinds k on k.kind=h.kind where h.user_id=? and h.provision is not null
    order by (h.state='missing'), h.checked_at desc,h.kind`, id);
  const held = new Map<string, { name: string; provision: Provision; hold: Hold; pending?: boolean }>();
  for (const row of rows) {
    const hold = fromRow(row);
    held.set(row.kind, { name: row.name, provision: hold.provision!, hold });
  }
  for (const [key, { method: m }] of logins) {
    if (key !== keyOf(app, id, m.kind)) continue;
    const previous = held.get(m.kind);
    held.set(m.kind, { name: m.name, pending: true, hold: previous?.hold ?? emptyHold(id),
      provision: mergeProvision(previous?.provision, declarationProvision(app, m.provides)) });
  }
  return held;
}

export async function retainedCredentialPaths(app: App, id: string, except?: string) {
  const held = await heldCredentialDeclarations(app, id);
  if (except) held.delete(except);
  return [...held.values()].map(m => m.provision.paths);
}

export async function suppliedCredentialKind(app: App, id: string, backend: string, hasIndependentLogin: boolean) {
  const held = await heldCredentialDeclarations(app, id);
  const sources = [...held].filter(([, h]) => h.provision.backends.includes(backend));
  return (await seqFind(sources, async ([kind, h]) => credentialMethod(kind)?.provides.backends.includes(backend) && await backendUsable(app, id, backend, kind, h.hold)))?.[0]
    ?? sources.find(([, h]) => h.pending)?.[0]
    ?? sources.find(([, h]) => !hasIndependentLogin || h.hold.state !== "missing")?.[0]
    // Checking a newly advertised backend must not turn a shared file into a native login.
    ?? (!hasIndependentLogin ? credentialKindsForBackend(backend).find(m => held.has(m.kind))?.kind : undefined);
}
export async function logoutCredential(app: App, id: string, kind: string, actor = id) {
  const account = credentialMethod(kind);
  const machine = id === OWNER;
  if (machine && (!account || !personalTool(account))) throw new HttpError(400, "用的是这台机器上已有的登录，请在本机退出");
  const key = keyOf(app, id, kind);
  logins.get(key)?.abort.abort();
  await cancelBrowserRequest(app, id, kind);
  await revokeModelLogin(app,id,kind);
  return serial(key, async () => {
    const row = await one(app.db, "select 1 from credential_kinds where kind=?", kind);
    if (!row) throw new HttpError(404, "没有这个凭据种类");
    const hold = await credentialHold(app, id, kind);
    if (hold.state === "none") return;
    const m = credentialMethod(kind);
    if (machine && m !== account) throw new HttpError(409, "插件已变更，请刷新重试");
    if (m?.logout && (machine || existsSync(accountHome(app, id)))) {
      try { await timed(m, 20_000, async signal => m.logout!(await context(app, id, m, signal, "logout"))); }
      catch { throw new HttpError(502, "退出凭据失败，请重试"); }
    }
    if (!machine) await clearAccountPaths(app, id, hold.provision?.paths ?? [], { kind });
    const c = await findConnection(app, id, secretProvider(kind)); if (c) await deleteConnection(app, c.id);
    await save(app, id, kind, { ...await credentialHold(app, id, kind), state: "none", provision: undefined, suppliedBackends: [], user: undefined, expiresAt: undefined, refreshAt: undefined, checkedAt: now(), error: undefined });
    loginChangedAt.set(key, Date.now());
    await audit(app, actor, "credentials.logout", kind, { holder: id });
  });
}
export async function removeAllCredentials(app: App, id: string) {
  for (const kind of (await heldCredentialDeclarations(app, id)).keys()) await logoutCredential(app, id, kind).catch(() => {});
  for (const c of await listConnections(app, id)) if (c.provider.startsWith("credential:")) await deleteConnection(app, c.id);
  await run(app.db, "delete from credential_holds where user_id=?", id);
}
export async function setCredentialSharing(app: App, id: string, kind: string, body: unknown) {
  if (personalTool(requireCredential(kind))) throw new HttpError(400, "这份授权只能由你自己使用");
  const parsed = sharingSchema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, "出借设置无效");
  const sharing = parsed.data;
  sharing.members = sharing.scope === "members" ? [...new Set(sharing.members)] : [];
  if (await seqSome(sharing.members, async id => !await member(app, id))) throw new HttpError(400, "出借对象必须是已启用的成员");
  await save(app, id, kind, { ...await credentialHold(app, id, kind), sharing });
  await audit(app, id, "credentials.sharing", kind, { scope: sharing.scope, members: sharing.members });
  return { kind, sharing };
}
export async function tickCredentialRefreshes(app: App, at = Date.now()) {
  const kinds = credentialMethods().map(m => m.kind);
  if (!kinds.length) return 0;
  const rows = await all<Row>(app.db, `select h.* from credential_holds h indexed by credential_refresh_due
    join users u on u.id=h.user_id where h.state='logged-in' and h.refresh_at<=? and h.user_id!=?
    and h.kind in (${kinds.map(() => "?").join(",")}) and u.disabled_at is null and u.status='active'
    order by h.refresh_at limit 32`, at, OWNER, ...kinds);
  // One waiting for its person to finish logging in must not hold everyone else's renewal back.
  const due = rows.filter(r => !logins.has(keyOf(app, r.user_id, r.kind)));
  for (const r of due) await refreshCredential(app, r.user_id, r.kind);
  return due.length;
}
export async function tickCredentialChecks(app: App, at = Date.now()) {
  const rows = await all<Row>(app.db, "select * from credential_holds indexed by credential_check_due where check_day<? order by check_day limit 32", day(app, at));
  let count = 0;
  for (const r of rows) {
    const m = credentialMethod(r.kind);
    const eligible = canCheck(r.user_id, r.state) && (r.user_id === OWNER || await member(app, r.user_id));
    if (!m?.check || !eligible) {
      if (m && eligible && r.user_id !== OWNER) await remindHold(app, r.user_id, m);
      await run(app.db, "update credential_holds set check_day=? where user_id=? and kind=?", day(app, at), r.user_id, r.kind);
      continue;
    }
    await checkCredential(app, r.user_id, r.kind); count++;
  }
  return count;
}
const installed = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory();
export { credentialInstallDirs, credentialStatePaths, credentialStateRels, credentialStateLayout } from "./credential-registry.ts";
export async function maybeSendCredentialOnboarding(app: App, id: string) {
  if (!await member(app, id)) return false;
  const missing = await seqFilter(credentialMethods(), async m => !await usableCredential(app, id, m.kind));
  if (!missing.length || !(await run(app.db, "insert into credential_onboarding(user_id,notified_at) values(?,?) on conflict(user_id) do nothing", id, now())).changes) return false;
  await notify(app, { userId: id, title: "接入清单", body: missing.map(m => `${m.name}（${m.required ? "必做" : "可选"}）${m.describe ? "：" + m.describe : ""}；覆盖 ${[...m.provides.backends, ...m.provides.commands.map(c => c.name), ...m.provides.commandTool?.uses ?? []].join("、")}`).join("\n"), link: "#/account" });
  return true;
}
export type CredentialState = "unknown" | "none" | "ok" | "expiring" | "expired" | "logging-in";
function personalTool(m: CredentialMethod) {
  return !!m.provides.commandTool && !m.provides.commands.length && !m.provides.backends.length;
}
async function viewOf(app: App, id: string, m: CredentialMethod, s: Hold) {
  const p = logins.get(keyOf(app, id, m.kind));
  const personal = personalTool(m), renewable = renewableLogin(id, m, s);
  const state: CredentialState = p ? "logging-in" : s.state === "expired" || !renewable && (s.expiresAt ?? Infinity) <= Date.now() ? "expired"
    : id === OWNER && !personal && s.state === "none" ? "unknown"
    : !await usableCredential(app, id, m.kind, s) ? "none" : !personal && !renewable && (s.expiresAt ?? Infinity) - Date.now() <= THREE_DAYS ? "expiring" : "ok";
  const missing = declaredPaths(app, m.provides.commands).install.filter(d => !installed(d.path));
  // As canStartLogin, without reading the person again for every row (the caller is an active person).
  const login = id === OWNER ? !!m.ownerLogin : sandboxSupport().ok;
  return { kind: m.kind, plugin: m.plugin, name: m.name, describe: m.describe ?? "", required: !!m.required, state,
    user: personal ? undefined : s.user, expiresAt: renewable ? undefined : s.expiresAt, checkedAt: s.checkedAt, error: p && personal ? undefined : s.error,
    ...(personal ? { personal: true, sharing: { scope: "self" as const, members: [] } } : { sharing: s.sharing }),
    // What the page lists: `git push`, not five times `git` for a login that declares git's remote subcommands one by one.
    backends: m.provides.backends, commands: [...new Set([
      ...m.provides.commands.map(c => [c.name, ...c.subcommand ?? []].join(" ")), ...m.provides.commandTool?.uses ?? [],
    ])], supplied: s.provision !== undefined, login,
    machine: id === OWNER && !personal, url: p?.url, code: p?.code, text: p?.text,
    input: p?.question && { id: p.question.id, label: p.question.prompt.label, hint: p.question.prompt.hint, placeholder: p.question.prompt.placeholder,
      secret: !!p.question.prompt.secret, choices: p.question.prompt.choices },
    reason: id === OWNER ? (login ? undefined : "用的是这台机器上已有的登录") : !login ? "成员账号沙箱不可用" : undefined,
    missingInstall: missing.map(d => d.declared).filter(p => p.startsWith("~/")), missingInstallCount: missing.length };
}
export async function myCredentials(app: App, id: string) {
  const rows = await all<Row>(app.db, "select * from credential_holds where user_id=?", id);
  const holds = new Map(rows.map(r => [r.kind, fromRow(r)]));
  const { memberCredentials } = await memberAccessProfile(app, id);
  const candidates = memberCredentials ? await all<{ id: string; name: string }>(app.db, `select id,name from users
    where status='active' and disabled_at is null and kind='person' and id not in (?,?)
    order by id limit 200`, OWNER, id) : [];
  return { ...(memberCredentials && { lending: app.config.credentials.lending }), candidates,
    credentials: await seqMap(credentialMethods(), async m => ({ ...await viewOf(app, id, m, holds.get(m.kind) ?? emptyHold(id)), browser: await browserLoginView(app, id, m) })) };
}
export async function allCredentials(app: App) {
  const rows = await all<Row & { holder_name: string | null }>(app.db, `select h.*, u.name as holder_name from credential_holds h
    left join users u on u.id=h.user_id order by h.user_id,h.kind limit 2000`);
  const people = new Map<string, { userId: string; name: string; credentials: Omit<Awaited<ReturnType<typeof viewOf>>, "url" | "code" | "text" | "input">[] }>();
  for (const r of rows) {
    const m = credentialMethod(r.kind); if (!m) continue;
    let person = people.get(r.user_id);
    if (!person) { person = { userId: r.user_id, name: r.user_id === OWNER ? "本人" : r.holder_name ?? r.user_id, credentials: [] }; people.set(r.user_id, person); }
    const { url, code, text, input, ...v } = await viewOf(app, r.user_id, m, fromRow(r));
    person.credentials.push(v);
  }
  return { kinds: credentialMethods().map(m => ({ kind: m.kind, name: m.name })), people: [...people.values()], limit: 2000 };
}
export function stopCredentialLogins() { for (const p of logins.values()) p.abort.abort(); }
