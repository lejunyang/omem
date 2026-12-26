import { seqFilter, seqMap } from "../../../core/seq.ts";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { all, run, dbBegun, dbTurn, dbStart, dbLater, dbAfter, dbEvent } from "../../../core/db.ts";
import { findUser, listUsers, nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { HttpError, now } from "../../../core/util.ts";
import { audit } from "../../identity/permissions.ts";
import { deleteConnection, connectionSecrets, findConnection, listConnections, storeConnection } from "../../identity/vault.ts";
import { loginMethod, loginMethodsFor, type AgentLoginContext, type AgentLoginMethod } from "./agent-logins.ts";
import { accountCatalog } from "../backends/catalog.ts";
import { forgetQuota, quotaKind, quotaView, refreshQuota } from "./quota.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import { stop } from "../host/spawn.ts";
import { credentialMethod } from "../credentials/credential-registry.ts";
import { backendLoginReady } from "../credentials/credential-wait.ts";
import { credentialAccountView, suppliedCredentialKind, checkCredential, heldCredentialDeclarations, retainedCredentialPaths, removeAllCredentials, renewableLogin } from "../credentials/credentials.ts";
import { type AccountEntry, type AccountPolicy, type Stored, type AccountState, KV, TOKEN_PROVIDER, SECRET_PROVIDER, SAFE_ID, accountEntries, accountEntry, requireEntry, accountEntryFor, accountPolicy, loginReminderOn, accountRoot, accountHome, accountStatePaths, ensureAccountHome, accountEnv, accountProfiles, readStored, stored, save, isPlugin, accountToken, loggedIn } from "./state.ts";
import { member, isAiMember, isolationStatus, MY_AI_ACCOUNTS } from "./member.ts";
import { clean, checkFailure, start, runShort, loginQr } from "./native.ts";

export { type AccountEntry, type AccountPolicy, type AccountState, accountEntries, accountEntry, accountEntryFor, accountPolicy, loginReminderOn, accountRoot, accountHome, runBrowserProfilesRoot, accountStatePaths, ensurePrivateDir, ensureAccountHome, expandPath, accountEnv, localAccount, accountRun, accountProfiles, accountState, accountToken, loggedIn } from "./state.ts";
export { isAiMember, isolationStatus, MY_AI_ACCOUNTS, accountBlocked, claimAiLoginReminder, remindOwnAiLogin, unisolatedReason, accountFor, withAccount, memberAccountChoice, MemberOwnerQuotaChanged, type MemberAccountUse, type AccountPlan, memberAccountUseOf, memberAccountPlan, selectedMemberAccount, recordedAccount } from "./member.ts";
export { clean, checkFailure, cliOf } from "./native.ts";

/**
 * Each omem user's own AI accounts (docs/v2/kernel/agent-accounts.md). A member logs in to a backend once
 * here (device code, QR code, a pasted token, or a login method a plugin brings); their runs on it
 * then start in a sandbox whose HOME is their account folder `<data>/accounts/<user>/home`. Not
 * logged in: the owner's rule for that backend (`agents.accounts`) says whether they borrow the
 * owner's login, the run fails, or it moves to another backend. The owner never uses this layer:
 * their runs keep the logins on this machine.
 *
 * omem only makes, points to and removes the folders: what a backend keeps inside is its own. The
 * login state is the last check, kept per user and backend in kv with the method that logged them in;
 * a token goes in the vault, and so does the one secret a plugin's login method keeps per person.
 */

/** A login (the backend's own or a plugin's) is given up after this long. */
const PLUGIN_LOGIN_MS = 11 * 60_000;
const REFRESH_BEFORE_MS = 10 * 60_000;
const REFRESH_GAP_MS = 60_000;

/** The backend's own check (`account.status`, or a pasted token), kept. */
async function checkNative(app: App, userId: string, entry: AccountEntry): Promise<Stored> {
  const backend = entry.id;
  const before = await stored(app, userId, backend);
  const spec = entry.account;
  let next: Stored;
  if (!spec.status) next = { state: spec.tokenEnv && await accountToken(app, userId, backend) ? "logged-in" : before.state };
  else {
    const r = await runShort(app, userId, entry, spec.status.args);
    if (r.code === 0) {
      const user = spec.status.user ? new RegExp(spec.status.user, "i").exec(r.out)?.[1] : undefined;
      next = { state: "logged-in", ...(user ? { user } : {}) };
    } else next = { state: before.state === "logged-in" || before.state === "expired" ? "expired" : "none", ...checkFailure(r.out, r.code) };
  }
  next.method = "native";
  next.checkedAt = now();
  await save(app, userId, backend, next);
  if (next.verifyUrl && !before.verifyUrl) { await dbStart(() => tellVerify(app, userId, entry, next)); }
  if (next.state === "logged-in" && before.state !== "logged-in") await afterLogin(app, userId, backend);
  return next;
}

/** Ask whether this user is still logged in (检查): the backend's own check, or the plugin's refresh for a plugin login. */
export async function checkAccount(app: App, userId: string, backend: string): Promise<Stored> {
  const entry = requireEntry(app, backend);
  const s = await stored(app, userId, backend);
  const supplied = await suppliedCredentialKind(app, userId, backend, s.state !== "none");
  if (supplied) {
    const method = credentialMethod(supplied);
    if (!method) return { state: "none", method: supplied };
    const hold = await checkCredential(app, userId, supplied);
    const { state, user, expiresAt, checkedAt, error, suppliedBackends } = hold;
    if (!method.provides.backends.includes(backend) || !suppliedBackends.includes(backend)) return { state: "none", method: supplied, checkedAt };
    const renewable = renewableLogin(userId, method, hold);
    return { state: state === "missing" ? "none" : (expiresAt ?? Infinity) <= Date.now() ? renewable ? "none" : "expired" : state,
      user, expiresAt: renewable ? undefined : expiresAt, checkedAt, error, method: supplied };
  }
  if (isPlugin(s.method) && s.state !== "none") return refreshPluginLogin(app, userId, backend);
  return checkNative(app, userId, entry);
}

/** Just logged in: what their account offers (models, quota) is read in the background. */
async function afterLogin(app: App, userId: string, backend: string) {
  await backendLoginReady(app, userId, backend);
  void import("../../../loops/improve/probe.ts").then((m) => dbAfter(() => m.probeAccount(app, userId, backend))).catch(() => {});
  for (const p of (await accountProfiles(app, userId, backend)).filter((x) => quotaKind(x)).slice(0, 1)) { void dbTurn(() => refreshQuota(app, p, 0)).catch(() => {}); await dbBegun(); }
}

// ---------------------------------------------------------------- logging in

/** `input`: the login command waits for the code from the authorization page (`sendLoginInput`). */
export type AccountLoginReply = { url?: string; code?: string; qr?: string; done?: boolean; input?: boolean; renewing?: boolean };
type Pending = AccountLoginReply & { stop(): void; startedAt: string; method: string; child?: ChildProcessWithoutNullStreams };
const logins = new Map<string, Pending>();
const starting = new Map<string, Promise<AccountLoginReply>>();
const loginKey = (app: App, userId: string, backend: string) => `${app.home}|${userId}|${backend}`;

/** The link and code also go to the person's Feishu private chat (through the bot), saying it is omem asking. */
async function tell(app: App, userId: string, entry: AccountEntry, how: string, link: { url: string; code?: string }, minutes: number) {
  try {
    const { notify } = await import("../../asks/notify.ts");
    await notify(app, {
      userId,
      title: `omem 正在为你登录 ${entry.name}`,
      body: [
        `这是 omem 为你（${await userName(app, userId)}）发起的 ${entry.name} 登录（${how}）。只有你刚在 ${MY_AI_ACCOUNTS} 点了“登录”时才打开下面的链接；不是你点的就不要理会，也不要把验证码告诉别人。`,
        `链接：${link.url}`,
        ...(link.code ? [`验证码：${link.code}`] : []),
        `${minutes} 分钟内有效。`,
      ].join("\n\n"),
      link: "#/account",
      urgency: "urgent",
    });
  } catch (e) {
    console.warn(`[omem] 把 ${entry.name} 的登录链接发给 ${userId} 失败：${(e as Error).message}`);
  }
}

/** The ways to log in to one backend: its own (when it has a screenless login), then each plugin's. */
export function loginMethods(app: App, entry: AccountEntry) {
  return [
    ...(entry.account.login ? [{ id: "native", label: `${entry.name} 自己的登录` }] : []),
    ...loginMethodsFor(entry.id).map((m) => ({ id: m.key, label: m.label, plugin: m.plugin })),
  ];
}

/**
 * Start a login for this user: the backend's own (`native`, in their sandbox) or a plugin's method
 * (`<plugin>:<id>`, in omem's process). Returns the link and code to show; `done` when it finished
 * without needing one. The link and code also go to their Feishu private chat.
 */
export function startLogin(app: App, userId: string, backend: string, method = "native", notifyPrivate = true): Promise<AccountLoginReply> {
  const key = loginKey(app, userId, backend);
  const already = starting.get(key);
  if (already) return already;
  const pending = dbTurn(() => beginLogin(app, userId, backend, method, notifyPrivate)).finally(() => starting.delete(key));
  starting.set(key, pending);
  return pending;
}

async function beginLogin(app: App, userId: string, backend: string, method: string, notifyPrivate: boolean): Promise<AccountLoginReply> {
  const entry = requireEntry(app, backend);
  const support = sandboxSupport();
  if (!support.ok) throw new HttpError(400, `这台机器不能按人登录 AI 账号：${support.reason}`);
  if (method !== "native") return startPluginLogin(app, userId, entry, method, notifyPrivate);
  const spec = entry.account.login;
  if (!spec) throw new HttpError(400, `${entry.name} 没有无界面登录：${entry.account.tokenEnv ? "粘贴令牌" : loginMethodsFor(entry.id).length ? "选一个插件提供的登录方式" : "这个后端暂时不能按人登录"}`);
  const key = loginKey(app, userId, backend);
  const running = logins.get(key);
  if (running?.method === "native") return Promise.resolve({ url: running.url, code: running.code, qr: running.qr, input: running.input });
  if (running) {
    logins.delete(key);
    running.stop();
  }
  let child: ChildProcessWithoutNullStreams;
  const loginTmp = spec.qrArgs ? mkdtempSync(join(await ensureAccountHome(app, userId, entry), ".login-qr-")) : undefined;
  const cleanTmp = () => { if (loginTmp) rmSync(loginTmp, { recursive: true, force: true }); };
  try {
    child = await start(app, userId, entry, spec.qrArgs ?? spec.args, loginTmp);
  } catch (e) {
    cleanTmp();
    throw new HttpError(500, `启动登录失败：${(e as Error).message}`);
  }
  child.once("close", cleanTmp);
  const pending: Pending = { stop: () => stop(child), startedAt: now(), method: "native", child };
  // Started twice at once: the later one goes on.
  logins.get(key)?.stop();
  logins.set(key, pending);
  const current = () => logins.get(key) === pending;
  const urlRe = new RegExp(spec.url);
  const codeRe = spec.code ? new RegExp(spec.code) : null;
  const inputRe = spec.input ? new RegExp(spec.input, "i") : null;
  let out = "";
  return new Promise((resolve, reject) => {
    let found: AccountLoginReply | null = null;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(firstTimer);
      clearTimeout(codeTimer);
      if (err || !found || !current()) {
        if (current()) logins.delete(key);
        stop(child);
        return reject(err ?? new HttpError(502, "登录已取消"));
      }
      Object.assign(pending, found);
      const overall = setTimeout(() => stop(child), spec.timeoutMs ?? 600_000);
      overall.unref?.();
      child.once("close", (exit) => dbEvent(async () => {
        clearTimeout(overall);
        if (!current()) return;
        logins.delete(key);
        // No status command (Copilot): the login finishing cleanly is the only word on it.
        if (!entry.account.status) {
          const before = await stored(app, userId, backend);
          await save(app, userId, backend, exit === 0 ? { state: "logged-in", method: "native", checkedAt: now() } : { ...before, error: `登录没有完成（退出码 ${exit}）`, checkedAt: now() });
          if (exit === 0) await afterLogin(app, userId, backend);
          return;
        }
        void dbTurn(() => checkNative(app, userId, entry)).catch(() => {}); await dbBegun();
      }));
      const { url, code } = found;
      if (notifyPrivate && url) dbEvent(() => tell(app, userId, entry, entry.name + " 自己的登录", { url, code }, Math.round((spec.timeoutMs ?? 600_000) / 60_000)));
      resolve(found);
    };
    const firstTimer = setTimeout(() => dbEvent(() => finish(new HttpError(504, "登录命令 60 秒内没有给出链接或二维码"))), 60_000);
    let codeTimer: NodeJS.Timeout | undefined;
    const look = (d: Buffer) => {
      out = (out + d.toString()).slice(-20_000);
      const text = clean(out);
      const link = urlRe.exec(text)?.[0];
      const url = link?.startsWith("https://") ? link : undefined;
      const qr = !url && loginTmp ? loginQr(text, loginTmp) : undefined;
      if (qr) { found = { qr }; finish(); return; }
      if (!url) return;
      const code = codeRe?.exec(text.replace(url, ""))?.[0];
      const asks = !!inputRe?.test(text.replace(url, ""));
      found = { url, ...(code ? { code } : {}), ...(asks ? { input: true } : {}) };
      if ((!codeRe || code) && (!inputRe || asks)) finish();
      // The code may come a line after the link.
      else codeTimer ??= setTimeout(() => dbEvent(() => finish()), 3000);
    };
    child.stdout.on("data", look);
    child.stderr.on("data", look);
    child.once("error", (e) => dbEvent(() => finish(new HttpError(500, `启动登录失败：${e.message}`))));
    child.once("close", (code) => {
      if (settled) return;
      if (code === 0 && entry.account.status && current()) {
        settled = true;
        logins.delete(key);
        clearTimeout(firstTimer);
        clearTimeout(codeTimer);
        void dbAfter(() => checkNative(app, userId, entry)).then(state => dbAfter(async () => {
          if (state.state !== "logged-in") throw new HttpError(502, "登录命令已退出，账号仍未登录");
          await backendLoginReady(app, userId, backend);
          resolve({ done: true });
        })).catch(reject);
      } else finish(new HttpError(502, "登录命令没有给出链接或二维码（退出码 " + code + "）"));
    });
  });
}

/**
 * The code the authorization page showed, for a login command that waits for it (`account.login.input`,
 * e.g. Claude Code's `auth login`): written to the command as one line. The command then finishes by
 * itself and the check after it says whether it worked.
 */
export function sendLoginInput(app: App, userId: string, backend: string, text: string) {
  const pending = logins.get(loginKey(app, userId, backend));
  if (!pending?.input || !pending.child) throw new HttpError(409, "没有在等授权码的登录：重新点“登录”");
  const line = text.trim();
  if (!line || line.length > 4000 || /[\r\n]/.test(line)) throw new HttpError(400, "授权码是一行文字");
  pending.child.stdin.write(line + "\n");
  return { ok: true };
}

/** What a plugin's method gets for one person (docs/v2/kernel/agent-accounts.md §6). */
async function pluginContext(app: App, userId: string, entry: AccountEntry, m: AgentLoginMethod, signal: AbortSignal): Promise<AgentLoginContext> {
  const provider = SECRET_PROVIDER(entry.id, m.key);
  return {
    userId,
    home: accountHome(app, userId),
    env: accountEnv(app, userId, entry),
    secret: {
      get: async () => {
        const c = await findConnection(app, userId, provider);
        return c ? (await connectionSecrets(app, c.id))?.accessToken ?? null : null;
      },
      set: async (value) => {
        if (value === null) {
          const c = await findConnection(app, userId, provider);
          if (c) await deleteConnection(app, c.id);
          return;
        }
        if (typeof value !== "string" || !value || value.length > 65_536) throw new Error("秘密要是 1–65536 个字符的字符串");
        await storeConnection(app, { userId, provider, accountId: entry.id, accountName: `${entry.name} · ${m.label}`, scopes: [], accessToken: value });
      },
    },
    settings: await m.settings(),
    signal,
  };
}

const errText = (e: unknown) => ((e as Error)?.message ?? String(e)).slice(0, 300);
const validExpiry = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
/** Ten minutes before it runs out, and never sooner than a minute from now. */
const nextRefresh = (expiresAt: number | undefined, at = Date.now()) => (expiresAt === undefined ? undefined : Math.max(expiresAt - REFRESH_BEFORE_MS, at + REFRESH_GAP_MS));

async function startPluginLogin(app: App, userId: string, entry: AccountEntry, key: string, notifyPrivate: boolean): Promise<AccountLoginReply> {
  const m = loginMethod(key);
  if (!m || m.backend !== entry.id) throw new HttpError(404, `${entry.name} 没有登录方式 ${key}（插件停用或没被信任时它的登录方式不在）`);
  const lk = loginKey(app, userId, entry.id);
  const running = logins.get(lk);
  if (running?.method === key && running.url) return Promise.resolve({ url: running.url, ...(running.code ? { code: running.code } : {}) });
  if (running) {
    logins.delete(lk);
    running.stop();
  }
  await ensureAccountHome(app, userId, entry);
  const ctrl = new AbortController();
  const overall = setTimeout(() => ctrl.abort(new Error("登录超时（11 分钟）")), PLUGIN_LOGIN_MS);
  overall.unref?.();
  const pending: Pending = { stop: () => ctrl.abort(new Error("登录已取消")), url: "", startedAt: now(), method: key };
  logins.get(lk)?.stop();
  logins.set(lk, pending);
  return new Promise((resolve, reject) => {
    let answered = false;
    const answer = (fn: () => void) => {
      if (answered) return;
      answered = true;
      clearTimeout(first);
      fn();
    };
    const first = setTimeout(() => answer(() => {
      ctrl.abort(new Error("60 秒内没有给出链接"));
      reject(new HttpError(504, `${m.label} 60 秒内没有给出登录链接`));
    }), 60_000);
    const show = (link: { url: string; code?: string }) => {
      if (ctrl.signal.aborted || logins.get(lk) !== pending) return;
      const url = typeof link?.url === "string" ? link.url.trim() : "";
      if (!/^https?:\/\/\S+$/i.test(url) || url.length > 2000) return console.warn(`[omem] 登录方式 ${key} 给的链接不是 http(s) 地址，没有显示`);
      const code = typeof link.code === "string" && link.code.trim() ? link.code.trim().slice(0, 64) : undefined;
      if (pending.url === url && pending.code === code) return;
      pending.url = url;
      pending.code = code;
      if (notifyPrivate) dbLater(() => tell(app, userId, entry, m.label, { url, ...(code ? { code } : {}) }, 11));
      answer(() => resolve({ url, ...(code ? { code } : {}) }));
    };
    Promise.resolve()
      .then(() => dbAfter(async () => m.login({ ...await pluginContext(app, userId, entry, m, ctrl.signal), show })))
      .then((r) => dbAfter(async () => {
        if (ctrl.signal.aborted) throw ctrl.signal.reason;
        if (!r || typeof r.user !== "string" || !r.user.trim()) throw new Error("登录方式没有说登录的是哪个账号（user）");
        const expiresAt = validExpiry(r.expiresAt);
        await save(app, userId, entry.id, { state: "logged-in", user: r.user.trim().slice(0, 200), method: key, checkedAt: now(), ...(expiresAt ? { expiresAt, refreshAt: nextRefresh(expiresAt) } : {}) });
        await afterLogin(app, userId, entry.id);
        answer(() => resolve({ done: true }));
      }))
      .catch((e) => dbAfter(async () => {
        const msg = errText(ctrl.signal.aborted ? ctrl.signal.reason ?? e : e);
        const before = await stored(app, userId, entry.id);
        await save(app, userId, entry.id, { ...before, error: `${m.label}没有完成：${msg}`, checkedAt: now() });
        answer(() => reject(new HttpError(502, `${m.label}没有完成：${msg}`)));
      }))
      .finally(() => {
        clearTimeout(overall);
        clearTimeout(first);
        if (logins.get(lk) === pending) logins.delete(lk);
      });
  });
}

const refreshing = new Map<string, Promise<Stored>>();

/**
 * Refresh a plugin login now (its time came, or the person pressed 检查). Null from the plugin, an
 * error, or a login past its `expiresAt` that cannot be refreshed: 登录过期, and the person is told;
 * the folder stays, so logging in again is enough.
 */
export function refreshPluginLogin(app: App, userId: string, backend: string): Promise<Stored> {
  const k = loginKey(app, userId, backend);
  const running = refreshing.get(k);
  if (running) return running;
  const job = dbTurn(async () => {
    const entry = requireEntry(app, backend);
    const s = await stored(app, userId, backend);
    if (!isPlugin(s.method) || s.state === "none") return s;
    const m = loginMethod(s.method!);
    const at = Date.now();
    const pastExpiry = s.expiresAt !== undefined && s.expiresAt <= at;
    const expire = (why: string): Stored => ({ ...s, state: "expired", error: why, checkedAt: now(), refreshAt: undefined });
    let next: Stored;
    if (!m) next = pastExpiry ? expire(`登录过期了，登录方式 ${s.method} 现在不在（插件停用或没被信任）`) : { ...s, error: `登录方式 ${s.method} 现在不在（插件停用或没被信任），到期前续不了`, checkedAt: now() };
    else if (!m.refresh) next = pastExpiry ? expire(`${m.label}的登录到期了，要重新登录`) : { ...s, checkedAt: now(), error: undefined };
    else {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error("续签超时（2 分钟）")), 120_000);
      try {
        const r = await m.refresh(await pluginContext(app, userId, entry, m, ctrl.signal));
        if (r === null) next = expire(`${m.label}说续不了，要重新登录`);
        else {
          const expiresAt = validExpiry(r?.expiresAt);
          next = { ...s, state: "logged-in", error: undefined, checkedAt: now(), expiresAt, refreshAt: nextRefresh(expiresAt) };
        }
      } catch (e) {
        next = expire(`续签失败：${errText(ctrl.signal.aborted ? ctrl.signal.reason ?? e : e)}`);
      } finally {
        clearTimeout(timer);
      }
    }
    // A logout or another login meanwhile wins over what this refresh found.
    const now2 = await stored(app, userId, backend);
    if (now2.method !== s.method || now2.state === "none") return now2;
    await save(app, userId, backend, next);
    if (next.state === "expired" && s.state !== "expired") await tellExpired(app, userId, entry, next.error ?? "");
    return next;
  }).finally(() => refreshing.delete(k));
  refreshing.set(k, job);
  return job;
}

/** A check found the account has to be verified on a page first: the link goes to them, not only to a page they may not have open. */
async function tellVerify(app: App, userId: string, entry: AccountEntry, s: Stored) {
  try {
    const { notify } = await import("../../asks/notify.ts");
    await notify(app, {
      userId,
      title: `${entry.name} 要你先打开一个链接处理`,
      body: [`${entry.name} 的登录检查没通过，它给了一个要你本人打开的链接（常见的是账号提供方要求先验证账号）。用登录时的同一个账号打开，处理完到 ${MY_AI_ACCOUNTS} 点“检查”。`, `它说：${s.error ?? ""}`, `链接：${s.verifyUrl}`].join("\n\n"),
      link: "#/account",
      urgency: "normal",
    });
  } catch (e) {
    console.warn(`[omem] 把 ${entry.name} 的验证链接发给 ${userId} 失败：${(e as Error).message}`);
  }
}

async function tellExpired(app: App, userId: string, entry: AccountEntry, why: string) {
  try {
    const { notify } = await import("../../asks/notify.ts");
    await notify(app, { userId, title: `你在 omem 的 ${entry.name} 登录过期了`, body: `${why}。在 ${MY_AI_ACCOUNTS} 重新登录 ${entry.name}；之前的文件都还在。重新登录前，你的运行${accountPolicy(app, entry.id) === "owner" ? `借用${await nameForOthers(app, OWNER)}的登录` : accountPolicy(app, entry.id) === "own" ? "用不了这个后端" : "换别的后端"}。`, link: "#/account" });
  } catch (e) {
    console.warn(`[omem] 告诉 ${userId} 登录过期失败：${(e as Error).message}`);
  }
}

/**
 * Plugin logins whose refresh is due (10 minutes before `expiresAt`) or that ran out: refreshed or
 * marked expired. Every minute (main.ts); what is due is read from kv, so a restart loses nothing.
 */
export async function tickAgentLogins(app: App, at = Date.now()) {
  let n = 0;
  for (const r of await all<{ key: string; value: string }>(app.db, "select key, value from kv where key like 'agent_account:%'")) {
    let s: Stored;
    try {
      s = JSON.parse(r.value) as Stored;
    } catch {
      continue;
    }
    if (!isPlugin(s.method) || s.state !== "logged-in") continue;
    const due = (s.refreshAt !== undefined && s.refreshAt <= at) || (s.expiresAt !== undefined && s.expiresAt <= at);
    if (!due) continue;
    const [, userId, ...rest] = r.key.split(":");
    const backend = rest.join(":");
    if (!accountEntry(app, backend) || !await findUser(app, userId)) continue;
    try {
      await refreshPluginLogin(app, userId, backend);
      n++;
    } catch (e) {
      console.warn(`[omem] 续签 ${userId} 的 ${backend} 登录失败：${errText(e)}`);
    }
  }
  return n;
}

/** A pasted token (`account.tokenEnv`): kept in the vault for this user, then checked. */
export async function saveToken(app: App, userId: string, backend: string, token: string) {
  const entry = requireEntry(app, backend);
  if (!entry.account.tokenEnv) throw new HttpError(400, `${entry.name} 不能用令牌登录`);
  const t = token.trim();
  if (t.length < 8 || t.length > 4096 || /\s/.test(t)) throw new HttpError(400, "令牌格式不对");
  await ensureAccountHome(app, userId, entry);
  await storeConnection(app, { userId, provider: TOKEN_PROVIDER(backend), accountId: backend, accountName: entry.name, scopes: [], accessToken: t });
  return checkNative(app, userId, entry);
}

/** Remove only this provider's state. Other logins may own the same directory or a subtree. */
export async function clearAccountPaths(app: App, userId: string, rels: string[], except: { kind?: string; backend?: string }) {
  const paths = accountStatePaths(app, userId, rels);
  const credentials = await retainedCredentialPaths(app, userId, except.kind);
  const prefix = KV(userId, "");
  const rows = await all<{ key: string; value: string }>(app.db, "select key,value from kv where key glob ?", prefix + "*");
  const states = new Map(rows.map(row => [row.key.slice(prefix.length), row.value]));
  const providers = new Set((await listConnections(app, userId)).map(c => c.provider));
  const accounts = accountCatalog(app.config.agents.profiles, "declared").filter(e => {
    if (e.id === except.backend) return false;
    const hasToken = providers.has(TOKEN_PROVIDER(e.id));
    return readStored(states.get(e.id)).state !== "none" || hasToken || logins.has(loginKey(app, userId, e.id));
  });
  const home = accountHome(app, userId);
  const keep = [...credentials.flat(), ...accounts.flatMap(e => e.account.owns)].map(rel => join(home, rel));
  function remove(path: string) {
    if (keep.some(p => path === p || path.startsWith(p + sep))) return;
    if (keep.some(p => p.startsWith(path + sep)) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      for (const child of readdirSync(path)) remove(join(path, child));
    } else {
      rmSync(path, { recursive: true, force: true });
    }
  }
  for (const path of new Set(paths)) remove(path);
  return accounts.length === 0 && credentials.length === 0;
}

/**
 * Log this user out of a backend: a plugin login's own `logout`, the backend's logout command (failing
 * is fine), the token and the plugin secrets, the backend's part of the folder — the whole account
 * folder when nothing else is left in it.
 */
export async function removeAccount(app: App, userId: string, backend: string, actor = userId) {
  const sources = [...await heldCredentialDeclarations(app, userId)].filter(([, m]) => m.provision.backends.includes(backend));
  if (sources.length) {
    const base = actor === userId ? "/api/credentials" : `/api/credentials/${userId}`;
    const details = sources.map(([kind, { name, provision }]) => {
      const commands = provision.commands.join("、") || "无";
      return `${name}（${kind}）覆盖后端 ${provision.backends.join("、")}，命令 ${commands}。退出整份凭据请调用 DELETE ${base}/${kind}`;
    });
    throw new HttpError(409, `${accountEntry(app, backend)?.name ?? backend} 的登录由凭据供给，请按凭据管理。\n${details.join("\n")}`);
  }
  const entry = requireEntry(app, backend);
  const key = loginKey(app, userId, backend);
  const pending = logins.get(key);
  if (pending) {
    logins.delete(key);
    pending.stop();
  }
  const home = accountHome(app, userId);
  const s = await stored(app, userId, backend);
  const m = isPlugin(s.method) ? loginMethod(s.method!) : null;
  if (m?.logout && existsSync(home)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("退出超时")), 20_000);
    try {
      await Promise.race([m.logout(await pluginContext(app, userId, entry, m, ctrl.signal)), new Promise((_, no) => ctrl.signal.addEventListener("abort", () => no(ctrl.signal.reason), { once: true }))]);
    } catch (e) {
      console.warn(`[omem] ${m.label}退出时出错（照样删除）：${errText(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  if (entry.account.logout && existsSync(home) && sandboxSupport().ok) await runShort(app, userId, entry, entry.account.logout.args, 20_000).catch(() => {});
  for (const c of await listConnections(app, userId)) if (c.provider === TOKEN_PROVIDER(backend) || c.provider.startsWith(`${TOKEN_PROVIDER(backend)}:`)) await deleteConnection(app, c.id);
  await run(app.db, "delete from kv where key = ?", KV(userId, backend));
  try {
    await forgetQuota(app, userId, backend);
  } catch {}
  if (await clearAccountPaths(app, userId, entry.account.owns, { backend }))
    rmSync(accountRoot(app, userId), { recursive: true, force: true });
}

/**
 * A user was disabled: every login of theirs goes — logins in progress stop, each backend's logout
 * runs in their sandbox (best effort), their tokens and plugin secrets and the whole account folder
 * are deleted, and it is written to audit_events. Enabled again, they log in again.
 */
export async function removeAllAccounts(app: App, userId: string, actor: string) {
  if (!SAFE_ID.test(userId) || userId === OWNER) return { backends: [] as string[] };
  await removeAllCredentials(app, userId);
  const backends: string[] = [];
  for (const e of accountEntries(app)) {
    const has = (await stored(app, userId, e.id)).state !== "none" || logins.has(loginKey(app, userId, e.id)) || (await listConnections(app, userId)).some((c) => c.provider === TOKEN_PROVIDER(e.id) || c.provider.startsWith(`${TOKEN_PROVIDER(e.id)}:`));
    if (!has) continue;
    backends.push(e.id);
    await removeAccount(app, userId, e.id).catch((err) => console.warn(`[omem] 删除 ${userId} 的 ${e.id} 账号时出错：${errText(err)}`));
  }
  // What a backend no longer in the catalog left behind: logins, secrets, states, the folder.
  for (const [k, p] of logins) if (k.startsWith(`${app.home}|${userId}|`)) {
    logins.delete(k);
    p.stop();
  }
  for (const c of await listConnections(app, userId)) if (c.provider.startsWith("agent:")) await deleteConnection(app, c.id);
  const prefix = `agent_account:${userId}:`;
  await run(app.db, "delete from kv where substr(key, 1, ?) = ?", prefix.length, prefix);
  try {
    await forgetQuota(app, userId);
  } catch {}
  rmSync(accountRoot(app, userId), { recursive: true, force: true });
  await audit(app, actor, "agent-accounts.remove-all", userId, { backends });
  return { backends };
}

// ---------------------------------------------------------------- views

export type AccountBackendView = {
  id: string;
  name: string;
  policy: AccountPolicy;
  login: boolean;
  token: boolean;
  /** The ways to log in: the backend's own (`native`) and the plugins'. */
  methods: { id: string; label: string; plugin?: string }[];
  state: AccountState;
  /** How they logged in, and its label. */
  method?: string;
  methodLabel?: string;
  user?: string;
  checkedAt?: string;
  expiresAt?: string;
  error?: string;
  /** The last check failed with a link to open first (checkFailure). */
  verifyUrl?: string;
  url?: string;
  code?: string;
  /** The login waits for the code the authorization page shows (`sendLoginInput`). */
  input?: boolean;
  qr?: string;
  quota?: Awaited<ReturnType<typeof quotaView>>;
};

async function viewOf(app: App, userId: string, e: AccountEntry, withQuota = false): Promise<AccountBackendView> {
  const cred = userId === OWNER ? null : await credentialAccountView(app, userId, e.id);
  const s = cred ? { ...cred, state: "logged-in" as const, method: cred.kind } : userId === OWNER ? ({ state: "none" } as Stored) : await stored(app, userId, e.id);
  const pending = logins.get(loginKey(app, userId, e.id));
  const methods = loginMethods(app, e);
  const gone = s.state === "logged-in" && !existsSync(accountHome(app, userId));
  const ranOut = s.state === "logged-in" && s.expiresAt !== undefined && s.expiresAt <= Date.now();
  const state: AccountState = pending ? "logging-in" : gone ? "none" : ranOut ? "expired" : s.state;
  const label = s.method && s.state !== "none" ? (methods.find((x) => x.id === s.method)?.label ?? (s.method === "native" ? (await accountToken(app, userId, e.id) ? "令牌" : `${e.name} 自己的登录`) : s.method)) : undefined;
  let quota: AccountBackendView["quota"];
  if (withQuota && state === "logged-in") {
    const p = (await accountProfiles(app, userId, e.id)).find((x) => quotaKind(x));
    if (p) {
      quota = await quotaView(app, p);
      // Kept current while the page is looked at (read again when older than two hours; see 读额度 for now).
      void dbTurn(() => refreshQuota(app, p, 2 * 3_600_000)).catch(() => {}); await dbBegun();
    }
  }
  return {
    id: e.id,
    name: e.name,
    policy: accountPolicy(app, e.id),
    login: !!e.account.login,
    token: !!e.account.tokenEnv,
    methods,
    state,
    ...(s.method && s.state !== "none" ? { method: s.method, ...(label ? { methodLabel: label } : {}) } : {}),
    ...(s.user ? { user: s.user } : {}),
    ...(s.checkedAt ? { checkedAt: s.checkedAt } : {}),
    ...(s.expiresAt ? { expiresAt: new Date(s.expiresAt).toISOString() } : {}),
    ...(s.error && state !== "logged-in" ? { error: s.error, ...(s.verifyUrl ? { verifyUrl: s.verifyUrl } : {}) } : {}),
    ...(withQuota && pending?.url ? { url: pending.url, ...(pending.code ? { code: pending.code } : {}), ...(pending.input ? { input: true } : {}) } : {}),
    ...(withQuota && pending?.qr ? { qr: pending.qr } : {}),
    ...(quota ? { quota } : {}),
  };
}

/** Account hints for a member choosing an execution; never expose another person's login details. */
export async function memberBackendAccountView(app: App, userId: string, p: AgentProfile) {
  if (!await isAiMember(app, userId)) return;
  const entry = accountEntryFor(app, p);
  const own = !!entry && await loggedIn(app, userId, entry.id);
  const missing = app.config.agents.members.login === "meanwhile" ? "没登录（会先用别的）" : "没登录（等待授权）";
  return {
    loggedIn: own,
    status: entry ? own ? "你自己登录了" : missing : "共享后端",
    order: app.config.agents.members.order.filter(item => item.profile === p.id).map(item => ({
      use: item.use, model: item.model, effort: item.effort,
      status: item.use === "owner" ? "借本人的（额度充足时）" : item.use === "shared" ? "共享后端" : own ? "你自己登录了" : missing,
    })),
  };
}

/** One person's backends and states (GET /api/me/agent-accounts), with their own plan quota where it can be read. */
export async function myAccounts(app: App, userId: string) {
  const s = sandboxSupport();
  const self = userId !== OWNER && await member(app, userId);
  return {
    isolation: isolationStatus(app),
    supported: s.ok,
    ...(s.ok ? {} : { reason: s.reason }),
    owner: !self,
    backends: s.ok ? await seqMap(accountEntries(app), (e) => viewOf(app, userId, e, self)) : [],
  };
}

/** Read this member's own plan quota of a backend now (读额度 on 我的 AI 账号). */
export async function readMyQuota(app: App, userId: string, backend: string) {
  requireEntry(app, backend);
  if (!await loggedIn(app, userId, backend)) throw new HttpError(400, "先登录这个后端");
  const p = (await accountProfiles(app, userId, backend)).find((x) => quotaKind(x));
  if (!p) throw new HttpError(400, "这个后端读不了套餐额度");
  await refreshQuota(app, p, 0);
  return quotaView(app, p);
}

/** The owner's view: every member and the backends they logged in to (no tokens). */
export async function allAccounts(app: App) {
  const s = sandboxSupport();
  const people = s.ok
    ? await seqMap(await seqFilter(await listUsers(app), (u) => member(app, u.id)), async (u) => ({
          userId: u.id,
          name: await userName(app, u.id),
          backends: await seqFilter(await seqMap(accountEntries(app), (e) => viewOf(app, u.id, e)), async (b) => b.state !== "none" || await accountToken(app, u.id, b.id)),
        }))
    : [];
  return { isolation: isolationStatus(app), supported: s.ok, ...(s.ok ? {} : { reason: s.reason }), bwrap: s.version ?? null, backends: s.ok ? accountEntries(app).map((e) => ({ id: e.id, name: e.name, policy: accountPolicy(app, e.id), reminder: loginReminderOn(app, e.id) })) : [], people };
}

/** Members logged in to a backend whose plan quota can be read, with the profile to read it on (quota.ts startQuotaWatch). */
export async function memberQuotaProfiles(app: App): Promise<{ userId: string; profile: AgentProfile }[]> {
  if (!sandboxSupport().ok) return [];
  const out: { userId: string; profile: AgentProfile }[] = [];
  for (const r of await all<{ key: string }>(app.db, "select key from kv where key like 'agent_account:%'")) {
    const [, userId, ...rest] = r.key.split(":");
    const backend = rest.join(":");
    if (!await member(app, userId) || !await loggedIn(app, userId, backend)) continue;
    const p = (await accountProfiles(app, userId, backend)).find((x) => quotaKind(x));
    if (p) out.push({ userId, profile: p });
  }
  return out;
}

/** Tests: forget logins in progress. */
export function stopAccountLogins() {
  for (const p of logins.values()) p.stop();
  logins.clear();
}
