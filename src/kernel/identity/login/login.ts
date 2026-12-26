import { seqMap } from "../../../core/seq.ts";
import { createHash, randomBytes } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx, withinTx } from "../../../core/db.ts";
import { notify, notifyHost } from "../../asks/notify.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError, json, newId, now, sha256 } from "../../../core/util.ts";
import { addMember, requireMembershipSpace, createUser, emailHolder, getUser, identitiesOf, identityOwner, linkIdentity, normalEmail, OWNER, setUserRole, updateUser, userName, type User } from "../../../core/users.ts";
import { findRole, requirePerm } from "../permissions.ts";
import { saveConnection } from "../connections/connections.ts";
import { externalIdOf } from "../connections/holders.ts";
import { findConnection } from "../vault.ts";
import { canLogIn, enabledProviders, loginProvider, type LoginProvider, type ProviderIdentity } from "../connections/providers.ts";

/**
 * Logging in and binding (docs/v2/kernel/multi-user.md, “账号与登录”). A provider's identity maps to a
 * user through `identities`; the first login of someone unknown creates an account — pending until
 * the owner approves (`auth.signup`), or straight in with an invite. Once `auth.primary` is set only
 * that provider logs in: an account without the primary identity gets a restricted session that can
 * only bind it, other providers are for binding. Accounts are never merged: an identity that already
 * belongs to someone else is refused, for the owner to sort out.
 */

const STATE_MS = 10 * 60_000;
const LINK_MS = 5 * 60_000;
const b64 = (n: number) => randomBytes(n).toString("base64url");

/**
 * connect: like bind, asking for a feature's scopes and keeping the tokens (src/kernel/identity/connections/connections.ts).
 * grant: someone who is not an omem user authorizes their own account for a request of theirs (the
 * provider's `grant`, e.g. a colleague's Feishu doc edit); `userId` is `<provider>:<external id>`
 * (connections/holders.ts) and only that person can complete it.
 */
export type Purpose = "login" | "bind" | "connect" | "grant";

function requireProvider(app: App, id: string): LoginProvider {
  const p = loginProvider(id);
  if (!p) throw new HttpError(404, `没有这个登录方式：${id}`);
  const why = p.unavailable(app);
  if (why) throw new HttpError(400, `${p.label}登录暂时不能用：${why}`);
  return p;
}

/** Start a login or a bind: where the browser goes next. */
/** Which of the granted kinds to save into omem (`larkCapture`), from the ticked features: chats and docs only where the feature is asked for. */
export type CaptureChoice = { group?: boolean; p2p?: boolean; docs?: boolean };
export function captureChoice(picked: string, features: string[]): CaptureChoice {
  const on = new Set(picked.split(",").filter(Boolean));
  return {
    ...(features.includes("messages") ? { group: on.has("group") } : {}),
    ...(features.includes("messages-p2p") ? { p2p: on.has("p2p") } : {}),
    ...(features.includes("docs") ? { docs: on.has("docs") } : {}),
  };
}
/** The choice made with this authorization (kv, next to auth_states), taken once. */
export async function pendingCapture(app: App, state: string): Promise<CaptureChoice | null> {
  const key = `auth_capture:${state}`;
  const v = json<CaptureChoice | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value, null);
  if (v) await run(app.db, "delete from kv where key = ?", key);
  return v && Object.keys(v).length ? v : null;
}

export async function beginLogin(app: App, input: { provider: string; purpose: Purpose; redirectUri: string; userId?: string; sessionHash?: string | null; invite?: string | null; returnTo?: string; scopes?: string[]; capture?: CaptureChoice }) {
  const p = requireProvider(app, input.provider);
  if (!p.authorizeUrl) throw new HttpError(400, `${p.label}用填写的密钥连接，不经过授权页`);
  if (input.purpose !== "connect" && !canLogIn(p)) throw new HttpError(400, `${p.label}只用来连接，不能登录或绑定`);
  if (input.purpose === "login" && !app.config.auth.enabled) throw new HttpError(403, "omem 没有打开多人登录");
  if (input.purpose === "login" && !enabledProviders(app).includes(p.id)) throw new HttpError(403, `没有打开${p.label}登录`);
  if (input.purpose !== "login" && !input.userId) throw new HttpError(401, "先登录再绑定");
  if (input.purpose === "connect") await requirePerm(app, input.userId!, "connector.use");
  await run(app.db, "delete from auth_states where created_at < ?", new Date(Date.now() - STATE_MS).toISOString());
  const state = b64(24);
  const verifier = b64(48);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  await run(
    app.db,
    "insert into auth_states(state,provider,verifier,purpose,user_id,session_hash,invite,redirect_uri,return_to,created_at,scopes) values(?,?,?,?,?,?,?,?,?,?,?)",
    state, p.id, verifier, input.purpose, input.userId ?? null, input.sessionHash ?? null, input.invite ?? null, input.redirectUri, safeReturn(input.returnTo), now(), (input.scopes ?? []).join(" "),
  );
  await run(app.db, "delete from kv where key like 'auth_capture:%' and key not in (select 'auth_capture:' || state from auth_states)");
  if (input.capture && Object.keys(input.capture).length) await run(app.db, "insert into kv(key,value) values(?,?)", `auth_capture:${state}`, JSON.stringify(input.capture));
  return p.authorizeUrl(app, { state, challenge, redirectUri: input.redirectUri, scopes: input.scopes ?? [] });
}

/** Only a path inside the page (`/ask/…`), never another site. */
export const safeReturn = (to: string | undefined | null) => (to && /^\/[^/\\]/.test(to) && !/[\r\n]/.test(to) ? to.slice(0, 300) : "");

export type LoginResult =
  | { kind: "session"; userId: string; restricted: boolean; via: string; returnTo: string; created: boolean }
  | { kind: "bound"; userId: string; via: string; returnTo: string; lifted: string | null; connected: boolean }
  | { kind: "granted"; userId: string; name: string };

/** The provider sent the browser back: check the state, ask the provider who this is, find or create the user. */
export async function completeLogin(app: App, input: { provider: string; state: string; code?: string; error?: string }): Promise<LoginResult> {
  const st = await one<{ state: string; provider: string; verifier: string; purpose: Purpose; user_id: string | null; session_hash: string | null; invite: string | null; redirect_uri: string; return_to: string; created_at: string; scopes: string }>(
    app.db,
    "select * from auth_states where state = ?",
    input.state ?? "",
  );
  if (st) await run(app.db, "delete from auth_states where state = ?", st.state);
  if (!st || st.provider !== input.provider || Date.now() - Date.parse(st.created_at) > STATE_MS) throw new HttpError(400, "登录已过期或不是从这里发起的，请重新登录");
  if (input.error) throw new HttpError(400, input.error === "access_denied" ? "你取消了授权" : `授权没有完成：${input.error}`);
  if (!input.code) throw new HttpError(400, "授权没有返回 code");
  const p = requireProvider(app, st.provider);
  if (!p.exchange || !p.whoami) throw new HttpError(400, `${p.label}不经过授权页连接`);
  const tokens = await p.exchange(app, { code: input.code, verifier: st.verifier, redirectUri: st.redirect_uri });
  // Platforms that do not say what they granted granted what was asked for (or refused the whole authorization).
  if (!tokens.scope?.trim() && st.scopes) tokens.scope = st.scopes;
  const who = await p.whoami(app, tokens);
  if (st.purpose === "grant") {
    const externalId = externalIdOf(st.user_id ?? "", p.id);
    if (!externalId || (who.externalId !== externalId && !who.aliases?.some((a) => a.externalId === externalId))) throw new HttpError(403, "这个授权链接是发给别人的：请让助手给你单独发一个");
    await saveConnection(app, st.user_id!, p.id, who, tokens);
    return { kind: "granted", userId: st.user_id!, name: who.name };
  }
  // A capability connector keeps the tokens of whoever started it; it never logs in or records an identity.
  if (!canLogIn(p)) {
    if (st.purpose !== "connect" || !st.user_id) throw new HttpError(400, `${p.label}只用来连接，不能登录或绑定`);
    await saveConnection(app, st.user_id, p.id, who, tokens);
    return { kind: "bound", userId: st.user_id, via: p.id, returnTo: st.return_to, lifted: null, connected: true };
  }
  const r = st.purpose === "login" ? await login(app, p, who, st.invite, st.return_to) : await bind(app, p, who, st.user_id!, st.session_hash, st.return_to);
  // The tokens are kept for a connect, and whenever they bring scopes or there is a connection already:
  // a Feishu token carries every scope granted before, so a later login renews the connection.
  // The scopes every login asks for (the email: identityScopes) are not a reason to keep anything.
  const beyond = (tokens.scope ?? "").split(/\s+/).some((x) => x && ![...(p.identityScopes ?? []), ...(p.optionalIdentityScopes ?? [])].includes(x));
  const keep = st.purpose === "connect" || !!tokens.refreshToken || beyond || !!await findConnection(app, r.userId, p.id);
  if (keep) await saveConnection(app, r.userId, p.id, who, tokens);
  return r.kind === "bound" ? { ...r, connected: keep } : r;
}

/**
 * A provider that signs people in from inside its own client (`appLogin`, the Feishu web app) or opens
 * grant links (`grant`): any other id, registered or not, is no such login.
 */
export function providerWith(id: string, what: "appLogin" | "grant"): LoginProvider {
  const p = loginProvider(id);
  if (!p?.[what]) throw new HttpError(404, `没有这个登录方式：${id}`);
  return p;
}

/**
 * Signing in from a platform's own client (the Feishu web app, `/lark/`): the page got a one-time code
 * from the client (`tt.requestAccess` inside Feishu), with no authorization page in between. The same
 * identities as a login with that provider; with multi-user login off, only the owner.
 */
export async function appLogin(app: App, provider: string, code: string): Promise<LoginResult> {
  providerWith(provider, "appLogin");
  const p = requireProvider(app, provider);
  if (!p.appLogin?.(app)) throw new HttpError(403, `没有打开${p.label}网页应用（设置 → 渠道）`);
  if (!p.exchange || !p.whoami) throw new HttpError(400, `${p.label}登录不可用`);
  const tokens = await p.exchange(app, { code, verifier: "", redirectUri: "" });
  const who = await p.whoami(app, tokens);
  if (!app.config.auth.enabled) {
    if (!p.isOwner?.(app, who)) throw new HttpError(403, `omem 没有打开多人登录，只有它的主人能在${p.label}里打开`);
    return { kind: "session", userId: OWNER, restricted: false, via: `${p.id}-app`, returnTo: "", created: false };
  }
  const r = await login(app, p, who, null, "");
  if (r.kind !== "session") throw new HttpError(400, "登录没有完成");
  if (tokens.refreshToken || await findConnection(app, r.userId, p.id)) await saveConnection(app, r.userId, p.id, who, tokens);
  return r;
}

/** The account has the primary login provider bound (always true while none is set). */
export const hasPrimary = async (app: App, userId: string) => {
  const primary = app.config.auth.primary ? loginProvider(app.config.auth.primary) : null;
  return !primary || (await identitiesOf(app, userId)).some((i) => i.channel === primary.channel && i.kind === "login");
};

/**
 * An account made ahead of time for this person (docs/v2/app/remote-clients.md §7.2): the one active
 * account whose email is one the provider vouches for (best first) and that has no login identity of
 * this channel yet. Two such accounts: none is taken, the owner is told.
 */
export async function claimByEmail(app: App, p: { channel: string; label: string }, who: ProviderIdentity): Promise<string | null> {
  for (const raw of who.verifiedEmails ?? []) {
    const email = normalEmail(raw);
    if (!email) continue;
    const rows = await all<{ id: string }>(
      app.db,
      "select id from users u where email = ? and kind = 'person' and status = 'active' and disabled_at is null and not exists (select 1 from identities i where i.user_id = u.id and i.channel = ? and i.kind = 'login')",
      email,
      p.channel,
    );
    if (rows.length === 1) {
      await notifyHost(app, { title: "预建的账号已认领", body: `${who.name}（${email}）用${p.label}来了，已对应到账号 ${await userName(app, rows[0].id)}（${rows[0].id}）。`, link: "#/settings?tab=members", urgency: "later" });
      return rows[0].id;
    }
    if (rows.length > 1) {
      await notifyHost(app, { title: "邮箱对应了多个账号", body: `${who.name} 用${p.label}来了，邮箱 ${email} 在 ${rows.map((r) => r.id).join("、")} 上都有，没有自动对应：设置 → 成员 改掉重复的邮箱。`, link: "#/settings?tab=members", urgency: "normal" });
      return null;
    }
  }
  return null;
}

/** Record the identity (and its aliases) on the user; aliases someone else holds are left alone. */
async function record(app: App, p: { channel: string }, who: ProviderIdentity, userId: string) {
  await linkIdentity(app, userId, p.channel, who.externalId, { kind: "login", tenant: who.tenant, display: who.name, verified: true });
  for (const a of who.aliases ?? []) {
    const holder = await identityOwner(app, p.channel, a.externalId);
    if (!holder || holder === userId) await linkIdentity(app, userId, p.channel, a.externalId, { kind: "alias", tenant: who.tenant, appId: a.appId ?? null, display: who.name, verified: true });
  }
}

async function login(app: App, p: LoginProvider, who: ProviderIdentity, inviteToken: string | null, returnTo: string): Promise<LoginResult> {
  const primary = app.config.auth.primary;
  let userId = await identityOwner(app, p.channel, who.externalId);
  for (const a of who.aliases ?? []) userId ??= await identityOwner(app, p.channel, a.externalId);
  if (!userId && p.isOwner?.(app, who)) userId = OWNER;
  userId ??= await claimByEmail(app, p, who);
  if (userId) {
    const u = await getUser(app, userId);
    if (u.disabledAt) throw new HttpError(403, "这个账号已停用");
    let restricted = false;
    if (primary && primary !== p.id && !u.settings.loginAny) {
      const label = loginProvider(primary)?.label ?? primary;
      if (await hasPrimary(app, userId)) throw new HttpError(403, `请用${label}登录`);
      restricted = true;
    }
    await record(app, p, who, userId);
    if (!u.email && who.email && !await emailHolder(app, who.email, userId)) await updateUser(app, userId, { email: who.email });
    if (!u.avatar && who.avatar) await updateUser(app, userId, { avatar: who.avatar });
    return { kind: "session", userId, restricted, via: p.id, returnTo, created: false };
  }

  // Someone new.
  const invite = inviteToken ? await validInvite(app, inviteToken) : null;
  if (inviteToken && !invite) throw new HttpError(400, "邀请链接无效、已用过或已过期");
  if (primary && primary !== p.id && !invite?.allowAny) throw new HttpError(403, `请用${loginProvider(primary)?.label ?? primary}登录`);
  const policy = invite ? "invite" : (app.config.auth.signup[p.id] ?? "approve");
  if (policy === "closed") throw new HttpError(403, "这里只接受邀请：请向 omem 的主人要一个邀请链接");
  const status = policy === "approve" ? "pending" : "active";
  const user = await tx(app.db, async () => {
    const u = await createUser(app, { name: who.name, status, email: who.email && !await emailHolder(app, who.email) ? who.email : null, avatar: who.avatar ?? null });
    await record(app, p, who, u.id);
    if (invite) await useInvite(app, invite, u);
    return u;
  });
  if (status === "pending")
    await notifyHost(app, { title: "有人申请使用 omem", body: `${who.name}${who.email ? `（${who.email}）` : ""}用${p.label}登录，等你批准：设置 → 成员。`, link: "#/settings?tab=members", urgency: "normal" });
  return { kind: "session", userId: user.id, restricted: false, via: invite ? "invite" : p.id, returnTo, created: true };
}

async function bind(app: App, p: LoginProvider, who: ProviderIdentity, userId: string, sessionHash: string | null, returnTo: string): Promise<LoginResult> {
  const holder = await identityOwner(app, p.channel, who.externalId) ?? (await seqMap(who.aliases ?? [], (a) => identityOwner(app, p.channel, a.externalId))).find(Boolean) ?? (p.isOwner?.(app, who) ? OWNER : null);
  if (holder && holder !== userId) throw new HttpError(409, `这个${p.label}账号已经对应另一个 omem 账号，请联系 omem 的主人`);
  await record(app, p, who, userId);
  const lifted = sessionHash && app.config.auth.primary === p.id ? sessionHash : null;
  return { kind: "bound", userId, via: p.id, returnTo, lifted, connected: false };
}

/**
 * Someone a bearer credential an authenticator plugin checked stands for (src/kernel/identity/login/authenticators.ts):
 * their account by this identity, else one made ahead of time for their email, else a new one by
 * `auth.signup[<id>]` (default: waiting for approval; the owner is told once). With multi-user login
 * off nobody new gets an account. The caller refuses disabled and waiting accounts.
 */
export async function bearerLogin(app: App, p: { id: string; channel: string; label: string }, who: ProviderIdentity): Promise<string> {
  let userId = await identityOwner(app, p.channel, who.externalId) ?? await claimByEmail(app, p, who);
  if (userId) {
    const u = await getUser(app, userId);
    if (!u.disabledAt) await record(app, p, who, userId);
    if (!u.email && who.email && !await emailHolder(app, who.email, userId)) await updateUser(app, userId, { email: who.email });
    return userId;
  }
  if (!app.config.auth.enabled) throw new HttpError(403, "omem 没有打开多人登录：请 omem 的主人先建好你的账号（设置 → 成员）");
  const policy = app.config.auth.signup[p.id] ?? "approve";
  if (policy === "closed") throw new HttpError(403, "这里只认 omem 的主人建好的账号：请联系 omem 的主人");
  const status = policy === "approve" ? "pending" : "active";
  const user = await tx(app.db, async () => {
    const u = await createUser(app, { name: who.name, status, email: who.email && !await emailHolder(app, who.email) ? who.email : null, avatar: who.avatar ?? null });
    await record(app, p, who, u.id);
    return u;
  });
  if (status === "pending")
    await notifyHost(app, { title: "有人申请使用 omem", body: `${who.name}${who.email ? `（${who.email}）` : ""}用${p.label}从命令行来，等你批准：设置 → 成员。`, link: "#/settings?tab=members", urgency: "normal" });
  userId = user.id;
  return userId;
}

// ---- approving ---------------------------------------------------------------

export async function approveUser(app: App, id: string) {
  const u = await getUser(app, id);
  if (u.status !== "pending") return u;
  const next = await updateUser(app, id, { status: "active" });
  await notify(app, { userId: id, title: "omem：已经可以使用了", body: "omem 的主人批准了你的账号，刷新网页即可使用。", urgency: "normal" });
  return next;
}

// ---- invites -----------------------------------------------------------------

/** A space and the space role the invited person gets in it (reader, contributor, editor, manager or a custom one). */
export type InviteSpace = { space: string; role: string };
export type Invite = { id: string; role: string; spaces: InviteSpace[]; allowAny: boolean; note: string; createdBy: string; createdAt: string; expiresAt: string; usedBy: string | null; usedAt: string | null; revokedAt: string | null };
type InviteRow = { id: string; token_hash: string; role: string; spaces: string; allow_any: number; note: string; created_by: string; created_at: string; expires_at: string; used_by: string | null; used_at: string | null; revoked_at: string | null };
const toInvite = (r: InviteRow): Invite => ({ id: r.id, role: r.role, spaces: json<InviteSpace[]>(r.spaces, []), allowAny: !!r.allow_any, note: r.note, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at, usedBy: r.used_by, usedAt: r.used_at, revokedAt: r.revoked_at });

/** An invite link: whoever logs in with it gets an account at once (no approval), with this global role and these spaces. */
export async function createInvite(app: App, by: string, input: { role?: string; spaces?: InviteSpace[]; allowAny?: boolean; note?: string; days?: number }) {
  return withinTx(app.db, async () => {
    for (const s of input.spaces ?? []) {
      await requireMembershipSpace(app, s.space);
      if ((await findRole(app, s.role))?.scope !== "space") throw new HttpError(400, `不是空间角色：${s.role}`);
    }
    const role = input.role ?? "member";
    const r = await findRole(app, role);
    if (!r || r.scope !== "global" || r.id === "owner") throw new HttpError(400, `不是可以分配的全局角色：${role}`);
    const token = b64(24);
    const id = newId("inv");
    const days = Math.min(Math.max(input.days ?? 7, 1), 90);
    await run(
      app.db,
      "insert into invites(id,token_hash,role,spaces,allow_any,note,created_by,created_at,expires_at) values(?,?,?,?,?,?,?,?,?)",
      id, sha256(token), role, JSON.stringify(input.spaces ?? []), input.allowAny ? 1 : 0, (input.note ?? "").slice(0, 200), by, now(), new Date(Date.now() + days * 86400_000).toISOString(),
    );
    return { id, token };
  });
}
export const listInvites = async (app: App) => (await all<InviteRow>(app.db, "select * from invites order by created_at desc limit 200")).map(toInvite);
export async function revokeInvite(app: App, id: string) {
  if (!(await run(app.db, "update invites set revoked_at = coalesce(revoked_at, ?) where id = ?", now(), id)).changes) throw new HttpError(404, "没有这个邀请");
}
export async function validInvite(app: App, token: string): Promise<Invite | null> {
  const r = await one<InviteRow>(app.db, "select * from invites where token_hash = ?", sha256(token));
  if (!r || r.used_at || r.revoked_at || Date.parse(r.expires_at) <= Date.now()) return null;
  return toInvite(r);
}
async function useInvite(app: App, invite: Invite, user: User) {
  await run(app.db, "update invites set used_by = ?, used_at = ? where id = ? and used_at is null", user.id, now(), invite.id);
  if (invite.role !== "member" && await findRole(app, invite.role)) await setUserRole(app, user.id, invite.role);
  for (const s of invite.spaces) {
    const space = await findSpace(app, s.space);
    // Older invites could include a personal space. Redeem their shared spaces.
    if (space && space.kind !== "personal" && await findRole(app, s.role)) await addMember(app, s.space, user.id, s.role);
  }
  if (invite.allowAny) await updateUser(app, user.id, { settings: { loginAny: true } });
}

// ---- one-time links from a channel ---------------------------------------------

/**
 * A login link the bot sends someone in a private chat: Feishu (or Telegram, QQ) already told us who
 * sent the message. Five minutes, once. Opening it shows a button; only pressing it (a POST) signs in,
 * so a link preview fetching the page does not use it up.
 */
export async function createLoginLink(app: App, userId: string, channel: string) {
  const code = b64(24);
  return withinTx(app.db, async () => {
    await run(app.db, "delete from login_links where expires_at < ?", now());
    await run(app.db, "insert into login_links(code_hash,user_id,channel,created_at,expires_at) values(?,?,?,?,?)", sha256(code), userId, channel, now(), new Date(Date.now() + LINK_MS).toISOString());
    return code;
  });
}
export async function peekLoginLink(app: App, code: string) {
  const r = await one<{ user_id: string; expires_at: string; used_at: string | null }>(app.db, "select user_id, expires_at, used_at from login_links where code_hash = ?", sha256(code));
  return !!r && !r.used_at && Date.parse(r.expires_at) > Date.now();
}
export async function consumeLoginLink(app: App, code: string): Promise<{ userId: string; channel: string } | null> {
  const r = await one<{ code_hash: string; user_id: string; channel: string; expires_at: string; used_at: string | null }>(app.db, "select * from login_links where code_hash = ?", sha256(code));
  if (!r || r.used_at || Date.parse(r.expires_at) <= Date.now()) return null;
  if (!(await run(app.db, "update login_links set used_at = ? where code_hash = ? and used_at is null", now(), r.code_hash)).changes) return null;
  const u = await getUser(app, r.user_id);
  if (u.disabledAt || u.status !== "active") return null;
  return { userId: r.user_id, channel: r.channel };
}
