import { seqMap } from "../../core/seq.ts";
import { maybeSendCredentialOnboarding } from "../agent/credentials/credentials.ts";
import { mayManageMember, ownerOnlyMemberGrants, requireDelegableChanges, requireMemberSpaceGrant } from "./member-management.ts";
import { capabilityAccess, capabilityCatalog, ASSIST_CAPABILITIES, assistKey, capabilityLabel, declaredCapability, isCapability, memberCapabilities, type Capability, type Override } from "./capabilities.ts";
import { setAssist } from "./member-assist.ts";
import { consumeProbeTicket } from "./login/cloud-probe-ticket.ts";
import { externalHolderId } from "./connections/holders.ts";
import type { TLSSocket } from "node:tls";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, tx, dbTurn } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { HttpError, now } from "../../core/util.ts";
import { accessibleSpaces, addMember, createUser, emailHolder, findUser, getUser, identitiesOf, listUsers, ownTokens, OWNER, removeMember, requireAssignableRole, revokeOwnToken, setUserRole, unlinkIdentity, updateUser, userForToken, type User } from "../../core/users.ts";
import { AUDIT_GROUPS, auditRows } from "./audit-view.ts";
import { audit, auditLog, can, deleteRole, findRole, GLOBAL_PERMS, listRoles, PERM_HINTS, requirePerm, ROLE_ID, saveRole, SPACE_PERMS } from "./permissions.ts";
import { connectionsOf, connectWithCredentials, disconnect, scopesToKeep, setChatCapture, setFeatureOff } from "./connections/connections.ts";
import { appView, setAppConfig } from "./login/apps.ts";
import { listWatches, removeWatch, syncWatches } from "../modules/plugins/catalog/platforms.ts";
import { featuresOf, scopesFor, type Feature } from "./features.ts";
import { previewSibling, sameOrigin, trustedLocal } from "../http/origin.ts";
import { approveUser, beginLogin, captureChoice, completeLogin, consumeLoginLink, pendingCapture, createLoginLink, appLogin, providerWith, createInvite, hasPrimary, listInvites, peekLoginLink, revokeInvite, safeReturn, validInvite } from "./login/login.ts";
import { knownBearer } from "./login/authenticators.ts";
import { approveCliLogin, cliLoginInfo, denyCliLogin, normalizeCode, pollCliLogin, startCliLogin } from "./login/cli-login.ts";
import { canLogIn, enabledProviders, loginProvider, loginProviders, offeredConnectors } from "./connections/providers.ts";
import { clearSessionCookie, cookies, createSession, lastSeen, liftRestriction, listSessions, revokeSession, revokeSessionHash, revokeUserSessions, SESSION_COOKIE, sessionCookie, sessionFor } from "./login/sessions.ts";

/**
 * Who a request is (docs/v2/kernel/multi-user.md): a bearer token (CLI, paired devices, outside agents), a
 * login session cookie (a browser on another machine), or this machine itself (the owner, unless a
 * token is configured). With logging in on, a request a reverse proxy forwarded is not this machine.
 */
export type RequestAuth = {
  userId: string;
  via: "token" | "session" | "local";
  restricted: boolean;
  sessionHash: string | null;
  /** A bearer credential an authenticator plugin recognized: its id (absent for API tokens). */
  provider?: string;
};

export function bearerToken(req: FastifyRequest) {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7);
  // In the query only for what the browser loads itself (images, downloads, the event stream).
  return req.method === "GET" || req.method === "HEAD" ? ((req.query as { token?: string })?.token ?? "") : "";
}

export async function resolveAuth(app: App, req: FastifyRequest): Promise<RequestAuth | null> {
  const token = bearerToken(req);
  if (token) {
    const localProbe = req.method === "POST" && req.routeOptions.url === "/api/cloud-tools/probe" && await consumeProbeTicket(app, token);
    const userId = localProbe ? OWNER : await userForToken(app, token, req.raw.socket);
    if (userId) return { userId, via: "token", restricted: false, sessionHash: null };
    // One an authenticator plugin checked before this request was resolved (authenticators.ts checkBearer).
    const b = knownBearer(token, app);
    const u = b ? await findUser(app, b.userId) : null;
    return b && u && !u.disabledAt ? { userId: b.userId, via: "token", restricted: false, sessionHash: null, provider: b.provider } : null;
  }
  // A preview page (server/preview-open.ts) asking omem with its viewer's cookie: no login for it.
  const s = previewSibling(req.raw) ? null : await sessionFor(app, cookies(req.raw)[SESSION_COOKIE]);
  if (s) {
    // The cookie goes along with another site's form too: a write must come from this page.
    if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req.raw)) return null;
    return { userId: s.userId, via: "session", restricted: s.restricted, sessionHash: s.idHash };
  }
  // A public reverse proxy may look identical to a local client, even down to Host.
  if (req.routeOptions.url?.startsWith("/api/cloud-tools")) return null;
  if (!app.config.token && trustedLocal(req.raw, req.ip ?? "", { refuseProxied: app.config.auth.enabled })) return { userId: OWNER, via: "local", restricted: false, sessionHash: null };
  return null;
}

const AUTH_OPEN = /^\/api\/auth\/(session|logout|cli\/(start|poll)|[a-z][a-z0-9-]*\/(start|callback)|link\/[A-Za-z0-9_-]{20,64})(\?.*)?$/;
/** Signing in from a platform's client and opening a grant link: public only for a provider that offers it. */
const AUTH_APP = /^\/api\/auth\/([a-z][a-z0-9-]*)\/app(\?.*)?$/;
const AUTH_GRANT = /^\/api\/auth\/([a-z][a-z0-9-]*)\/grant\/[A-Za-z0-9_-]{1,64}(\?.*)?$/;
/** Routes that find out who is asking themselves (logging in has to work before there is anyone). */
export const AUTH_PUBLIC = {
  test(url: string) {
    if (AUTH_OPEN.test(url)) return true;
    const app = AUTH_APP.exec(url)?.[1];
    if (app) return !!loginProvider(app)?.appLogin;
    const grant = AUTH_GRANT.exec(url)?.[1];
    return !!grant && !!loginProvider(grant)?.grant;
  },
};
/** What a pending user or a restricted session may still reach: who am I, my account, binding, signing out. */
export const AUTH_LIMITED = /^\/api\/(me|auth\/[^?]*)(\?.*)?$/;

/** Where this page is reached: `webUrl`, else the address the browser used. */
function baseUrl(app: App, req: FastifyRequest) {
  const configured = app.config.webUrl?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || ((req.raw.socket as TLSSocket).encrypted ? "https" : "http");
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost");
  return `${proto}://${host}`;
}
export const callbackUrl = (base: string, provider: string) => `${base}/api/auth/${provider}/callback`;

const userView = (u: User) => ({ id: u.id, name: u.name, role: u.role, status: u.status, email: u.email, avatar: u.avatar });
const providerView = (app: App, id: string) => {
  const p = loginProvider(id);
  return p ? { id: p.id, label: p.label, unavailable: p.unavailable(app) } : null;
};
type Lacks = (f: Feature) => string[];
/**
 * The scopes each feature cannot run without that the provider's app has not enabled (Feishu: the app's
 * enabled scopes, cached for minutes): the page shows such a feature as not available instead of letting
 * the authorization fail. Nothing is marked when the app's scopes cannot be read in a few seconds.
 */
async function appLacks(app: App, id: string): Promise<Lacks> {
  const p = loginProvider(id);
  const late = new Promise<null>((r) => setTimeout(() => r(null), 3000).unref());
  const enabled = p?.grantedScopes ? await Promise.race([p.grantedScopes(app).catch(() => null), late]) : null;
  return (f) => (enabled ? (f.requiredScopes ?? f.scopes).filter((s) => s !== "offline_access" && !enabled.has(s)) : []);
}
const featureView = (f: Feature, lacks?: Lacks) => {
  const lacking = lacks?.(f) ?? [];
  return { id: f.id, label: f.label, description: f.description, ...(lacking.length ? { lacking } : {}) };
};
/** A provider on the login page, with what can be turned on in the same authorization (background access comes with any). */
const loginView = (app: App, id: string, lacks?: Lacks) => {
  const p = providerView(app, id);
  return p ? { ...p, features: featuresOf(id).filter((f) => f.id !== "offline").map((f) => featureView(f, lacks)) } : null;
};
const identityView = (i: Awaited<ReturnType<typeof identitiesOf>>[number]) => ({
  channel: i.channel,
  externalId: i.external_id,
  kind: i.kind,
  display: i.display,
  appId: i.app_id,
  provider: loginProviders().find((p) => p.channel === i.channel)?.label ?? i.channel,
  createdAt: i.created_at,
  verifiedAt: i.verified_at,
});

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function page(title: string, body: string) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6f4;color:#222}main{max-width:360px;padding:32px 24px;text-align:center}button{font:inherit;padding:10px 28px;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}p{color:#555}@media(prefers-color-scheme:dark){body{background:#161616;color:#eee}button{background:#eee;color:#111}p{color:#aaa}}</style></head><body><main>${body}</main></body></html>`;
}

export function registerAuthRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string, authOf: (req: FastifyRequest) => RequestAuth | null) {
  server.get("/api/capabilities", async () => capabilityCatalog(app));
  server.get("/api/members/:id/capabilities", async req => memberCapabilities(app, (await getUser(app, (req.params as { id: string }).id)).id));
  server.put("/api/members/:id/capabilities", async req => {
    const id = (req.params as { id: string }).id;
    const actor = who(req);
    const body = z.object({
      preset: z.string(), overrides: z.array(z.object({
        capability: z.string(), scope_kind: z.enum(["global", "space"]), scope_id: z.string().default(""), effect: z.enum(["allow", "deny"]),
      }))
    }).safeParse(req.body);
    if (!body.success) throw new HttpError(400, "成员能力格式有误");
    const { preset } = body.data;
    // 观察自己的群 and 建自己的技能 are the owner's `members.assist` switches for this person (auth/capabilities.ts
    // ASSIST_CAPABILITIES): allow / deny / following the default here set them there, and only the owner changes them.
    const assistPatch: Record<string, boolean | null> = {};
    for (const [capability, key] of Object.entries(ASSIST_CAPABILITIES)) {
      const set = body.data.overrides.filter(o => o.capability === capability);
      if (set.length > 1 || set.some(o => o.scope_kind !== "global" || o.scope_id)) throw new HttpError(400, "能力或作用域有误");
      const wanted = set[0] ? set[0].effect === "allow" : undefined;
      if (id === OWNER || wanted === app.config.members.assist.people[id]?.[key]) continue;
      if (actor !== OWNER) throw new HttpError(403, `只有本人能给成员“${capabilityLabel(capability as Capability)}”`);
      assistPatch[key] = wanted ?? null;
    }
    const overrides = body.data.overrides.filter(o => !assistKey(o.capability));
    const keyOf = (o: { capability: string; scope_kind: string; scope_id: string }) => JSON.stringify([o.capability, o.scope_kind, o.scope_id]);
    const next = new Map<string, Override>();
    for (const o of overrides) {
      if (!isCapability(o.capability) && actor !== OWNER && o.effect === "allow" && ownerOnlyMemberGrants.has(o.capability)) throw new HttpError(403, `只有主人能授予 ${o.capability}`);
      const definition = declaredCapability(o.capability);
      if (!definition || (o.scope_kind === "space" ? definition[0] === "global" || !await findSpace(app, o.scope_id) : !!o.scope_id)) throw new HttpError(400, "能力或作用域有误");
      const key = keyOf(o);
      if (next.has(key)) throw new HttpError(400, "同一能力和作用域只能设置一次");
      next.set(key, { ...o, capability: o.capability as Capability });
    }
    await tx(app.db, async () => {
      const current = await capabilityAccess(app, id, null);
      const stored = current.overrides.filter(o => !assistKey(o.capability));
      const before = new Map(stored.map(o => [keyOf(o), o.effect]));
      const added = [...next.values()].filter(o => before.get(keyOf(o)) !== o.effect);
      const removed = stored.filter(o => !next.has(keyOf(o)));
      await requireDelegableChanges(app, actor, current.preset, preset, added, removed);
      await setUserRole(app, id, preset);
      const at = now();
      for (const o of removed) await run(app.db, "update member_capability_overrides set revoked=1,updated_at=? where user_id=? and capability=? and scope_kind=? and scope_id=?", at, id, o.capability, o.scope_kind, o.scope_id);
      for (const o of added) await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?) on conflict(user_id,capability,scope_kind,scope_id) do update set effect=excluded.effect,created_at=excluded.created_at,created_by=excluded.created_by,updated_at=excluded.updated_at,revoked=0", id, o.capability, o.scope_kind, o.scope_id, o.effect, at, actor, at);
      await audit(app, actor, "member.capabilities", id, { preset, overrides: body.data.overrides });
    });
    if (Object.keys(assistPatch).length) await setAssist(app, { people: { [id]: assistPatch } });
    await app.events.emit("member-access", id);
    return memberCapabilities(app, id);
  });
  const parse = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> => {
    const r = schema.safeParse(value ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return r.data;
  };
  const secure = (base: string) => base.startsWith("https:");
  // A path into the Feishu web app (`/lark/#/ui/…`) goes back there, not into the main site's routes.
  const back = (reply: FastifyReply, base: string, path: string) => reply.header("cache-control", "no-store").redirect(path.startsWith("/lark/#/") || path.startsWith("/lark/?") ? `${base}${path}` : `${base}/#${path}`);
  const startSession = async (req: FastifyRequest, reply: FastifyReply, base: string, userId: string, via: string, restricted: boolean) => {
    const s = await createSession(app, userId, { via, restricted, ip: req.ip ?? "", userAgent: String(req.headers["user-agent"] ?? "") });
    if (!restricted) await maybeSendCredentialOnboarding(app, userId);
    reply.header("set-cookie", sessionCookie(s.token, s.maxAge, secure(base)));
  };

  // ------------------------------------------------------------ public routes
  server.get("/api/auth/session", async (req) => dbTurn(async () => {
    const a = await resolveAuth(app, req);
    // `lacking`: the login page asks which features the app cannot offer (a read of the app's scopes, so not on every page load).
    const { invite, lacking } = parse(z.object({ invite: z.string().max(80).optional(), lacking: z.string().max(4).optional() }), req.query);
    const inv = invite ? await validInvite(app, invite) : null;
    const ids = [...new Set([...(app.config.auth.primary ? [app.config.auth.primary] : []), ...enabledProviders(app)])];
    const lacks = lacking ? new Map(await Promise.all(ids.map(async (id) => [id, await appLacks(app, id)] as const))) : null;
    const u = a ? await findUser(app, a.userId) : null;
    return {
      user: u && !u.disabledAt ? userView(u) : null,
      via: u ? a!.via : null,
      restricted: !!a?.restricted,
      // A platform's own client (the Feishu web app, /lark/) asks it for a sign-in code with this app id: only those turned on.
      appLogin: Object.fromEntries(loginProviders().flatMap((p) => {
        const id = p.appLogin?.(app);
        return id ? [[p.id, id] as const] : [];
      })),
      login: {
        enabled: app.config.auth.enabled,
        primary: app.config.auth.primary ? loginView(app, app.config.auth.primary, lacks?.get(app.config.auth.primary)) : null,
        providers: enabledProviders(app).map((id) => loginView(app, id, lacks?.get(id))).filter((p) => !!p),
        invite: invite ? (inv ? { note: inv.note, allowAny: inv.allowAny } : { invalid: true }) : null,
      },
    };
  }));

  server.get("/api/auth/:provider/start", async (req, reply) => dbTurn(async () => {
    const { provider } = req.params as { provider: string };
    const o = parse(z.object({ purpose: z.enum(["login", "bind", "connect"]).default("login"), features: z.string().max(300).optional(), capture: z.string().regex(/^[a-z0-9,-]*$/).max(60).optional(), scopes: z.string().regex(/^[\w:., -]*$/).max(1000).optional(), invite: z.string().max(80).optional(), return: z.string().max(300).optional(), why: z.string().max(300).optional() }), req.query);
    const base = baseUrl(app, req);
    // The Feishu web app fell back to this page because the in-app sign-in was refused (LarkApp.vue).
    if (o.why) console.warn(`[omem] 飞书网页应用免登失败，改走授权页：${o.why.replace(/\s+/g, " ")}`);
    try {
      const a = await resolveAuth(app, req);
      if (o.purpose !== "login" && !a) throw new HttpError(401, "先登录再绑定");
      if (o.purpose === "connect" && !offeredConnectors(app).includes(provider)) throw new HttpError(403, "omem 的主人没有打开这个平台的连接");
      // Connecting asks for just the scopes of the features being turned on (incremental authorization).
      // A missing scope a call ran into (lark-user.ts larkAs) is asked for by name, with background access.
      const named = (o.scopes ?? "").split(/[\s,]+/).filter(Boolean).slice(0, 30);
      const features = (o.features ?? "").split(",").filter(Boolean);
      // Logging in and binding also ask for what recognizes an account made ahead of time (the email).
      const lp = loginProvider(provider);
      const namedLark = provider === "lark" && o.purpose !== "bind" && named.length > 0;
      const requested = o.purpose === "connect" || namedLark ? named : [];
      const featureScopes = o.purpose === "bind" ? [] : scopesFor(provider, features);
      const enabled = lp?.optionalIdentityScopes?.length || namedLark ? await lp?.grantedScopes?.(app).catch(() => null) : null;
      // Feishu refuses the whole authorization when one scope is not enabled for the app. A feature's extra
      // scopes the app lacks are left out (it runs without them, e.g. Doubao's model list); a scope it cannot
      // run without, or one a call asked for by name, stops here with what the owner has to enable.
      const lacking = (s: string) => provider === "lark" && !!enabled && s !== "offline_access" && !enabled.has(s);
      if (provider === "lark" && enabled) {
        const missing = [...new Set(requested)].filter(lacking);
        if (missing.length) throw new HttpError(403, `当前飞书应用未开通 ${missing.join("、")}。请让助手重新检查缺少的权限并发新链接。`);
        const blocked = featuresOf(provider).filter((f) => f.id !== "offline" && features.includes(f.id) && (f.requiredScopes ?? f.scopes).some(lacking));
        if (blocked.length) {
          const names = blocked.map((f) => `“${f.label}”`).join("、");
          const scopes = [...new Set(blocked.flatMap((f) => (f.requiredScopes ?? f.scopes).filter(lacking)))].join("、");
          throw new HttpError(403, `omem 的飞书应用还没开通${names}要用的权限（${scopes}），请 omem 的主人在开发者后台开通并发布新版本${o.purpose === "login" ? "；也可以先不勾它登录" : ""}。`);
        }
      }
      const identity = [...(lp?.identityScopes ?? []), ...(lp?.optionalIdentityScopes ?? []).filter((s) => enabled?.has(s))];
      const scopes = [...new Set([
        ...(o.purpose === "connect" ? [] : identity),
        // Outside Feishu the new authorization replaces the old one: what is already on is asked for again.
        ...(o.purpose === "connect" && a ? await scopesToKeep(app, a.userId, provider) : []),
        ...featureScopes,
        ...requested, ...(requested.length ? scopesFor(provider, ["offline"]) : []),
      ])].filter((s) => !lacking(s) || !!lp?.identityScopes?.includes(s));
      const url = await beginLogin(app, { provider, purpose: o.purpose, redirectUri: callbackUrl(base, provider), userId: a?.userId, sessionHash: a?.sessionHash, invite: o.invite, returnTo: o.return, scopes,
        // What to save into omem, chosen next to the features (Login.vue): applied once the authorization comes back.
        capture: provider === "lark" && o.capture !== undefined ? captureChoice(o.capture, features) : undefined });
      return reply.header("cache-control", "no-store").redirect(url);
    } catch (e) {
      return back(reply, base, `${o.purpose === "login" ? "/login" : "/account"}?error=${encodeURIComponent((e as Error).message)}`);
    }
  }));

  // Someone who is not a user authorizing omem for a request of theirs (a provider's `grant`, e.g. a colleague's
  // Feishu doc edit): the link the assistant sent them. Only a provider that opens such links answers here.
  server.get("/api/auth/:provider/grant/:ticket", async (req, reply) => dbTurn(async () => {
    const { provider, ticket } = req.params as { provider: string; ticket: string };
    const p = providerWith(provider, "grant");
    const t = await p.grant!.read(app, ticket);
    if (!t) return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(page("链接已失效", `<h2>链接已失效</h2><p>授权链接半小时内有效。回到${esc(p.label)}，请助手再发一个。</p>`));
    const url = await beginLogin(app, { provider: p.id, purpose: "grant", redirectUri: callbackUrl(baseUrl(app, req), p.id), userId: externalHolderId(p.id, t.externalId), scopes: p.grant!.scopes() });
    return reply.header("cache-control", "no-store").redirect(url);
  }));

  server.get("/api/auth/:provider/callback", async (req, reply) => dbTurn(async () => {
    const { provider } = req.params as { provider: string };
    const o = parse(z.object({ code: z.string().max(512).optional(), state: z.string().max(128).default(""), error: z.string().max(200).optional() }).passthrough(), req.query);
    const base = baseUrl(app, req);
    // Connecting or binding started on the account page: a failure goes back there, not to the login page.
    const purpose = (await one<{ purpose: string }>(app.db, "select purpose from auth_states where state = ?", o.state))?.purpose;
    const failPage = purpose === "connect" || purpose === "bind" ? "/account" : "/login";
    try {
      const capture = await pendingCapture(app, o.state);
      const r = await completeLogin(app, { provider, state: o.state, code: o.code, error: o.error });
      if (capture && r.kind !== "granted" && r.userId !== OWNER) await setChatCapture(app, r.userId, capture);
      // A colleague's grant: no omem account to go back to, just say it worked.
      if (r.kind === "granted") return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(page("已授权", `<h2>已授权</h2><p>${esc(r.name)}，omem 会把它的机器人加为你请它改的那篇文档的可编辑协作者，由机器人来改。回到飞书，让它接着做就行。</p><p>不想再用时，在飞书的“账号与安全 → 授权管理”里取消这个应用的授权。</p>`));
      if (r.kind === "bound") {
        if (r.lifted) await liftRestriction(app, r.lifted);
        return back(reply, base, r.returnTo || `/account?${r.connected ? "connected" : "bound"}=${encodeURIComponent(provider)}`);
      }
      await startSession(req, reply, base, r.userId, r.via, r.restricted);
      return back(reply, base, r.returnTo || "/");
    } catch (e) {
      const msg = (e as Error).message;
      if (!(e instanceof HttpError)) console.warn(`[omem] 登录失败（${provider}）：${msg}`);
      return back(reply, base, `${failPage}?error=${encodeURIComponent(msg)}`);
    }
  }));

  // A platform's own client (the Feishu web app, `/lark/`): a code from it (tt.requestAccess) signs this browser in, without a login page.
  server.post("/api/auth/:provider/app", async (req, reply) => {
    const { provider } = req.params as { provider: string };
    providerWith(provider, "appLogin");
    const { code } = parse(z.object({ code: z.string().min(1).max(512) }), req.body);
    const base = baseUrl(app, req);
    const r = await appLogin(app, provider, code);
    if (r.kind === "session") await startSession(req, reply, base, r.userId, r.via, r.restricted);
    reply.header("cache-control", "no-store");
    return { ok: true, userId: r.userId, restricted: r.kind === "session" ? r.restricted : false };
  });

  // A one-time link from the bot (`/login` in a private chat): opening it shows a button, pressing it signs in.
  server.get("/api/auth/link/:code", async (req, reply) => {
    const { code } = req.params as { code: string };
    reply.type("text/html; charset=utf-8").header("cache-control", "no-store").header("x-robots-tag", "noindex");
    if (!await peekLoginLink(app, code)) return page("链接已失效", `<h2>链接已失效</h2><p>登录链接 5 分钟内有效，只能用一次。在私聊里再发一次 /login，或在命令行里再执行 omem open。</p>`);
    return page("登录 omem", `<h2>登录 omem</h2><p>这个链接只能用一次，5 分钟内有效。</p><form method="post"><button type="submit">登录</button></form>`);
  });
  server.post("/api/auth/link/:code", async (req, reply) => {
    const { code } = req.params as { code: string };
    const base = baseUrl(app, req);
    const r = await consumeLoginLink(app, code);
    if (!r) return reply.type("text/html; charset=utf-8").send(page("链接已失效", `<h2>链接已失效</h2><p>在私聊里再发一次 /login，或在命令行里再执行 omem open。</p>`));
    const u = await getUser(app, r.userId);
    const restricted = !!app.config.auth.primary && !u.settings.loginAny && !await hasPrimary(app, r.userId);
    await startSession(req, reply, base, r.userId, r.channel === "cli" ? "cli" : "link", restricted);
    // `omem open <页面>` comes back to that page.
    const back = safeReturn((req.query as { return?: string } | null)?.return);
    return reply.code(303).header("cache-control", "no-store").header("location", `${base}/#${back || "/"}`).send();
  });

  server.post("/api/auth/logout", async (req, reply) => {
    const s = await sessionFor(app, cookies(req.raw)[SESSION_COOKIE]);
    if (s && sameOrigin(req.raw)) await revokeSessionHash(app, s.idHash);
    reply.header("set-cookie", clearSessionCookie(baseUrl(app, req).startsWith("https:")));
    return { ok: true };
  });

  // --------------------------------------------------------------- one's own
  server.get("/api/auth/account", async (req) => {
    const id = who(req);
    const a = authOf(req);
    const primary = app.config.auth.primary;
    const u = await getUser(app, id);
    return {
      user: { ...userView(u), loginAny: !!u.settings.loginAny },
      via: a?.via ?? "local",
      restricted: !!a?.restricted,
      identities: (await identitiesOf(app, id)).map(identityView),
      sessions: await listSessions(app, id, a?.sessionHash),
      // Binding is open for every provider that can log in.
      providers: enabledProviders(app).map((p) => ({ ...providerView(app, p)!, primary: p === primary })),
      ownerSeesPersonal: id !== OWNER && app.config.members.ownerSeesPersonal,
    };
  });
  // Connected platforms (src/kernel/identity/connections/connections.ts): what is on, whether it works in the background; disconnecting.
  server.get("/api/auth/connections", async (req) => dbTurn(async () => {
    const offered = offeredConnectors(app).map((id) => loginProvider(id)!).filter((p) => p.credentials || featuresOf(p.id).length);
    // What the app cannot offer is marked on `available` (the page shows it only for features not granted yet).
    const lacks = new Map(await Promise.all(offered.filter((p) => p.grantedScopes).map(async (p) => [p.id, await appLacks(app, p.id)] as const)));
    return {
    connections: await connectionsOf(app, who(req)),
    // Every provider with something to turn on, logging in with it or not (a plugin's may be for connecting only).
    // The platforms offered here (Feishu, the login ones, those the owner turned on): each with what can be
    // turned on, or for a key connection the fields to fill in.
    available: offered
      .map((p) => ({ ...providerView(app, p.id)!, group: p.group ?? "", docs: p.docs ?? "", identity: canLogIn(p), credentials: p.credentials?.fields.map((f) => ({ key: f.key, label: f.label, secret: !!f.secret, optional: !!f.optional, hint: f.hint ?? "" })) ?? null, features: featuresOf(p.id).map((f) => featureView(f, lacks.get(p.id))) })),
    may: await can(app, who(req), "connector.use"),
    ...(await (async () => {
      // Sharing a connection with members (auth/connection-sharing.ts): whom it can go to, and what others share with them.
      const { shareCandidates, sharedWithMe } = await import("./connections/connection-sharing.ts");
      const mine = await connectionsOf(app, who(req));
      return { shareWith: mine.some((c) => c.sharing) ? await shareCandidates(app, who(req)) : [], sharedWithMe: await sharedWithMe(app, who(req)) };
    })()),
    };
  }));
  // Connect a platform by filling in a key (an API key, a user name and password).
  server.post("/api/auth/connections/:provider/credentials", async (req) => {
    const { provider } = req.params as { provider: string };
    await requirePerm(app, who(req), "connector.use");
    if (!offeredConnectors(app).includes(provider)) throw new HttpError(403, "omem 的主人没有打开这个平台的连接");
    const { values } = parse(z.object({ values: z.record(z.string(), z.string().max(4000)) }), req.body);
    await connectWithCredentials(app, who(req), provider, values);
    await audit(app, who(req), "connection.add", who(req), { provider });
    return { connections: await connectionsOf(app, who(req)) };
  });
  // What this person keeps in sync from connected platforms (src/kernel/modules/plugins/catalog/platforms.ts); set up by asking an agent.
  server.get("/api/auth/watches", async (req) => ({ watches: await listWatches(app, who(req)) }));
  server.delete("/api/auth/watches/:id", async (req) => {
    if (!await removeWatch(app, who(req), (req.params as { id: string }).id)) throw new HttpError(404, "没有这项");
    return { watches: await listWatches(app, who(req)) };
  });
  server.post("/api/auth/watches/:id/sync", async (req) => {
    const id = (req.params as { id: string }).id;
    if (!(await listWatches(app, who(req))).some((w) => w.id === id)) throw new HttpError(404, "没有这项");
    const report = await syncWatches(app, { id });
    return { report, watches: await listWatches(app, who(req)) };
  });
  // Turn a feature off in omem or back on (the platform's grant stays).
  server.put("/api/auth/connections/:provider/features/:feature", async (req) => {
    const { provider, feature } = req.params as { provider: string; feature: string };
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    await setFeatureOff(app, who(req), provider, feature, !on);
    await audit(app, who(req), on ? "connection.feature.on" : "connection.feature.off", who(req), { provider, feature });
    return { connections: await connectionsOf(app, who(req)) };
  });
  // Share their connection with members (only platforms whose pack allows it: auth/connection-sharing.ts).
  server.put("/api/auth/connections/:provider/sharing", async (req) => {
    const { provider } = req.params as { provider: string };
    const { setConnectionSharing } = await import("./connections/connection-sharing.ts");
    await setConnectionSharing(app, who(req), provider, req.body);
    return { connections: await connectionsOf(app, who(req)) };
  });
  // What of their Feishu omem saves (granting the messages features alone saves nothing).
  server.put("/api/auth/connections/lark/capture", async (req) => {
    const patch = parse(z.object({ group: z.boolean().optional(), p2p: z.boolean().optional(), docs: z.boolean().optional(), calendar: z.boolean().optional(), minutes: z.boolean().optional() }), req.body);
    await setChatCapture(app, who(req), patch);
    await audit(app, who(req), "connection.capture", who(req), patch);
    return { connections: await connectionsOf(app, who(req)) };
  });
  server.delete("/api/auth/connections/:provider", async (req) => {
    const { provider } = req.params as { provider: string };
    await disconnect(app, who(req), provider);
    await audit(app, who(req), "connection.remove", who(req), { provider });
    return { ok: true };
  });
  // ---------------------------------------------- the command line (docs/v2/app/remote-clients.md)
  // `omem login <地址>`: a code for the browser to allow; the command line polls with its secret.
  server.post("/api/auth/cli/start", async (req) => {
    const { client } = parse(z.object({ client: z.string().max(80).default("") }), req.body);
    const r = await startCliLogin(app, client);
    return { ...r, url: `${baseUrl(app, req)}/#/cli-login?code=${encodeURIComponent(r.code)}` };
  });
  server.post("/api/auth/cli/poll", async (req, reply) => {
    const { code, secret } = parse(z.object({ code: z.string().min(1).max(20), secret: z.string().min(1).max(100) }), req.body);
    reply.header("cache-control", "no-store");
    return pollCliLogin(app, code, secret);
  });
  server.get("/api/auth/cli/info", async (req) => {
    const { code } = parse(z.object({ code: z.string().min(1).max(20) }), req.query);
    const info = await cliLoginInfo(app, code);
    if (!info) throw new HttpError(410, "这个确认码已失效：在命令行里重新 omem login");
    const u = await getUser(app, who(req));
    return { ...info, code: normalizeCode(code), user: { id: u.id, name: u.name }, may: u.id === OWNER || await can(app, u.id, "tools.external") };
  });
  server.post("/api/auth/cli/approve", async (req) => {
    const { code } = parse(z.object({ code: z.string().min(1).max(20) }), req.body);
    const a = authOf(req);
    if (a?.restricted) throw new HttpError(403, "请先绑定主要登录方");
    const id = who(req);
    if (id !== OWNER && !await can(app, id, "tools.external")) throw new HttpError(403, "你的角色不能在自己的电脑上用 omem 工具，请联系 omem 的主人");
    await approveCliLogin(app, code, id);
    await audit(app, id, "token.cli", id, { code: normalizeCode(code) });
    return { ok: true };
  });
  server.post("/api/auth/cli/deny", async (req) => {
    const { code } = parse(z.object({ code: z.string().min(1).max(20) }), req.body);
    await denyCliLogin(app, code);
    return { ok: true };
  });
  // `omem open`: a one-time link that signs this browser in as whoever the command line is.
  server.post("/api/auth/open", async (req) => {
    const a = authOf(req);
    if (a?.via !== "token") throw new HttpError(400, "只给命令行用（带着令牌或凭据）");
    const { path } = parse(z.object({ path: z.string().max(300).optional() }), req.body);
    const code = await createLoginLink(app, who(req), "cli");
    const back = safeReturn(path);
    return { url: `${baseUrl(app, req)}/api/auth/link/${code}${back ? `?return=${encodeURIComponent(back)}` : ""}` };
  });
  // One's own API tokens (paired devices and other servers are under devices).
  server.get("/api/auth/tokens", async (req) => ({ tokens: await ownTokens(app, who(req)) }));
  server.delete("/api/auth/tokens/:id", async (req) => {
    if (!await revokeOwnToken(app, who(req), (req.params as { id: string }).id)) throw new HttpError(404, "没有这个令牌");
    await audit(app, who(req), "token.revoke", who(req), {});
    return { tokens: await ownTokens(app, who(req)) };
  });

  server.delete("/api/auth/sessions/:id", async (req) => {
    await revokeSession(app, who(req), (req.params as { id: string }).id);
    return { ok: true };
  });
  server.delete("/api/auth/identities", async (req) => {
    const b = parse(z.object({ channel: z.string(), externalId: z.string() }), req.body);
    const id = who(req);
    const mine = (await identitiesOf(app, id)).find((i) => i.channel === b.channel && i.external_id === b.externalId);
    if (!mine) throw new HttpError(404, "没有这个绑定");
    if (mine.kind === "alias") throw new HttpError(400, "这是渠道里的身份（机器人靠它认人），不能自己解绑");
    const primary = app.config.auth.primary ? loginProvider(app.config.auth.primary) : null;
    if (primary && primary.channel === b.channel && id !== OWNER) throw new HttpError(400, `${primary.label}是主要登录方，要解绑请联系 omem 的主人`);
    await unlinkIdentity(app, b.channel, b.externalId);
    return { ok: true };
  });

  // --------------------------------------------- managing people and roles
  // `users.manage` (the owner, or a custom role); roles themselves and who has which global role are
  // the owner's alone, so nobody can hand themselves more than they have.
  const manager = (req: FastifyRequest) => requirePerm(app, who(req), "users.manage");
  const ownerOnly = (req: FastifyRequest, what: string) => {
    if (who(req) !== OWNER) throw new HttpError(403, `只有 omem 的主人能${what}`);
  };
  const notOwner = (id: string) => {
    if (id === OWNER) throw new HttpError(400, "本人的账号不用这样设置");
  };
  server.get("/api/users", async (req) => {
    const actor = who(req);
    const visible = await accessibleSpaces(app, actor);
    const allowed = visible && new Set(visible);
    const members = await all<{ space_id: string; user_id: string; role: string }>(app.db, "select space_id, user_id, role from space_members");
    type SpaceInfo = { space: string; name: string; kind?: string };
    const users = await seqMap((await listUsers(app)).filter(u => u.kind === "person"), async u => ({
      ...userView(u),
      loginAny: !!u.settings.loginAny,
      disabledAt: u.disabledAt,
      createdAt: u.createdAt,
      lastSeenAt: await lastSeen(app, u.id),
      identities: (await identitiesOf(app, u.id)).map(identityView),
      canEditMemberships: mayManageMember(actor, u),
      spaces: [] as (SpaceInfo & { role: string })[],
    }));
    // A team shares the same projects. Resolve each visible space just once per request, keeping each person's own role.
    const byUser = new Map(users.map(u => [u.id, u]));
    const spaces = new Map<string, SpaceInfo>();
    for (const m of members) {
      const user = byUser.get(m.user_id);
      if (!user || (allowed && !allowed.has(m.space_id))) continue;
      let info = spaces.get(m.space_id);
      if (!info) {
        const space = await findSpace(app, m.space_id);
        info = { space: m.space_id, name: space?.name ?? m.space_id, kind: space?.kind };
        spaces.set(m.space_id, info);
      }
      user.spaces.push({ ...info, role: m.role });
    }
    return users.sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
  });
  // An account made ahead of time by email (docs/v2/app/remote-clients.md §7.1): whoever later comes with
  // that email (Feishu, an authenticator plugin) gets it, with the spaces and role set here.
  server.post("/api/users", async (req) => {
    const b = parse(
      z.object({
        name: z.string().trim().min(1).max(60),
        email: z.string().trim().email().max(200),
        role: z.string().default("member"),
        spaces: z.array(z.object({ space: z.string(), role: z.string() })).max(50).default([]),
        loginAny: z.boolean().default(false),
      }),
      req.body,
    );
    if (b.loginAny) ownerOnly(req, "修改登录方式");
    if (b.role !== "member") ownerOnly(req, "分配成员以外的全局角色");
    const holder = await emailHolder(app, b.email);
    if (holder) throw new HttpError(409, `邮箱 ${b.email.toLowerCase()} 已经在账号 ${holder.name}（${holder.id}${holder.status === "pending" ? "，等待批准" : holder.disabledAt ? "，已停用" : ""}）上`);
    for (const s of b.spaces) {
      await requireMemberSpaceGrant(app, who(req), s.space, s.role);
      if ((await findRole(app, s.role))?.scope !== "space") throw new HttpError(400, `不是空间角色：${s.role}`);
    }
    const role = await requireAssignableRole(app, b.role);
    const u = await createUser(app, { name: b.name, email: b.email, role, status: "active" });
    if (b.loginAny) await updateUser(app, u.id, { settings: { loginAny: true } });
    for (const s of b.spaces) await setMembership(req, s.space, u.id, s.role);
    await audit(app, who(req), "user.create", u.id, { email: u.email, role: b.role, spaces: b.spaces });
    return userView(u);
  });
  server.patch("/api/users/:id", async (req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ approve: z.boolean().optional(), role: z.string().min(1).optional(), disabled: z.boolean().optional(), loginAny: z.boolean().optional(), name: z.string().min(1).max(60).optional(), email: z.string().trim().email().max(200).nullable().optional().or(z.literal("")) }), req.body);
    if (b.email !== undefined || b.loginAny !== undefined) ownerOnly(req, "修改登录身份");
    if (b.role) ownerOnly(req, "分配全局角色");
    if (b.disabled !== undefined || b.loginAny !== undefined || b.role) notOwner(id);
    if (b.email !== undefined) {
      const holder = b.email ? await emailHolder(app, b.email, id) : null;
      if (holder) throw new HttpError(409, `邮箱 ${b.email!.toLowerCase()} 已经在账号 ${holder.name}（${holder.id}）上`);
    }
    if (b.role) {
      await setUserRole(app, id, b.role);
      await app.events.emit("member-access", id);
      await audit(app, who(req), "user.role", id, { role: b.role });
    }
    if (b.approve) {
      await approveUser(app, id);
      await audit(app, who(req), "user.approve", id);
    }
    const u = await updateUser(app, id, { name: b.name, email: b.email === "" ? null : b.email, disabled: b.disabled, settings: b.loginAny === undefined ? undefined : { loginAny: b.loginAny } });
    if (b.email !== undefined) await audit(app, who(req), "user.email", id, { email: u.email });
    if (b.disabled !== undefined) await audit(app, who(req), b.disabled ? "user.disable" : "user.enable", id);
    if (b.loginAny !== undefined) await audit(app, who(req), "user.login-any", id, { on: b.loginAny });
    if (b.disabled) await revokeUserSessions(app, id);
    // Their own AI accounts go too (agents/accounts.ts): enabled again, they log in again.
    if (b.disabled) await (await import("../agent/accounts/accounts.ts")).removeAllAccounts(app, id, who(req));
    return userView(u);
  });
  server.delete("/api/users/:id/sessions", async (req) => {
    const { id } = req.params as { id: string };
    await audit(app, who(req), "user.sign-out", id);
    return { revoked: await revokeUserSessions(app, id) };
  });
  server.delete("/api/users/:id/identities", async (req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ channel: z.string(), externalId: z.string() }), req.body);
    if (!(await identitiesOf(app, id)).some((i) => i.channel === b.channel && i.external_id === b.externalId)) throw new HttpError(404, "没有这个绑定");
    await unlinkIdentity(app, b.channel, b.externalId);
    await audit(app, who(req), "identity.unlink", id, b);
    return { ok: true };
  });
  /** Add, change or remove someone in a space; a personal space stays its owner's alone. */
  const setMembership = async (req: FastifyRequest, space: string, userId: string, role: string | null) => {
    const s = await findSpace(app, space);
    if (!s) throw new HttpError(404, `空间不存在：${space}`);
    if (s.kind === "personal") throw new HttpError(400, "个人空间不能加人或移出");
    const u = await getUser(app, userId);
    if (u.kind !== "person" && role) throw new HttpError(400, "设备的账号在“设备与共享”里设置");
    if (role) await addMember(app, space, userId, role);
    else await removeMember(app, space, userId);
    await app.events.emit("member-access", userId);
    await audit(app, who(req), role ? "space.member" : "space.remove", space, { user: userId, role });
  };
  server.put("/api/users/:id/spaces", async (req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ space: z.string(), role: z.string().nullable() }), req.body);
    await requireMemberSpaceGrant(app, who(req), b.space, b.role);
    await setMembership(req, b.space, id, b.role);
    return { ok: true };
  });

  // A space's own manager (space.manage, checked by the route) looks after its members.
  server.get("/api/spaces/:id/members", async (req) => {
    const { id } = req.params as { id: string };
    const rows = await all<{ user_id: string; role: string }>(app.db, "select user_id, role from space_members where space_id = ?", id);
    return seqMap(rows, async (r) => ({ ...userView(await getUser(app, r.user_id)), spaceRole: r.role === "owner" ? "manager" : r.role }));
  });
  server.put("/api/spaces/:id/members/:user", async (req) => {
    const { id, user } = req.params as { id: string; user: string };
    const b = parse(z.object({ role: z.string().nullable() }), req.body);
    if (user === who(req) && who(req) !== OWNER) throw new HttpError(400, "不能改自己在这个空间的角色");
    await setMembership(req, id, user, b.role);
    return { ok: true };
  });

  server.get("/api/access/roles", async () => ({ roles: await listRoles(app), global: GLOBAL_PERMS, space: SPACE_PERMS, hints: PERM_HINTS }));
  // Bound transport bytes, not the number of grants: saveRole accepts only the finite set of
  // declared keys for this scope. A growing module catalog must not make an ordinary role unsavable.
  const roleRequest = { bodyLimit: 128 * 1024 };
  const permissions = z.array(z.string());
  server.post("/api/access/roles", roleRequest, async (req) => {
    ownerOnly(req, "建角色");
    const b = parse(z.object({ id: z.string().regex(ROLE_ID).optional(), name: z.string().min(1).max(40), scope: z.enum(["global", "space"]), description: z.string().max(200).optional(), permissions }), req.body);
    const r = await saveRole(app, b, { createOnly: true });
    await audit(app, who(req), "role.save", r.id, { permissions: r.permissions });
    return r;
  });
  server.put("/api/access/roles/:id", roleRequest, async (req) => {
    ownerOnly(req, "改角色");
    const { id } = req.params as { id: string };
    const old = await findRole(app, id);
    if (!old) throw new HttpError(404, "没有这个角色");
    const b = parse(z.object({ name: z.string().min(1).max(40).optional(), description: z.string().max(200).optional(), permissions: permissions.optional() }), req.body);
    const r = await saveRole(app, { id, name: b.name ?? old.name, scope: old.scope, description: b.description ?? old.description, permissions: b.permissions ?? old.permissions });
    await audit(app, who(req), "role.save", id, { permissions: r.permissions });
    return r;
  });
  server.delete("/api/access/roles/:id", async (req) => {
    ownerOnly(req, "删角色");
    const { id } = req.params as { id: string };
    await deleteRole(app, id);
    await audit(app, who(req), "role.delete", id);
    return { ok: true };
  });
  server.get("/api/access/audit", async (req) => {
    await manager(req);
    return auditLog(app);
  });
  // The same trail as a page shows it (设置 → 安全 → 记录): in plain words, by name, grouped and paged.
  server.get("/api/security/audit", async (req) => {
    await manager(req);
    const o = parse(z.object({ group: z.enum(AUDIT_GROUPS).optional(), before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }), req.query ?? {});
    return auditRows(app, who(req), o);
  });

  server.get("/api/invites", async () => {
    return listInvites(app);
  });
  server.post("/api/invites", async (req) => {
    const b = parse(
      z.object({ role: z.string().default("member"), spaces: z.array(z.object({ space: z.string(), role: z.string() })).max(50).default([]), allowAny: z.boolean().default(false), note: z.string().max(200).default(""), days: z.number().int().min(1).max(90).default(7) }),
      req.body,
    );
    if (b.role !== "member") ownerOnly(req, "邀请成员以外的角色");
    if (b.allowAny) ownerOnly(req, "修改登录方式");
    for (const s of b.spaces) await requireMemberSpaceGrant(app, who(req), s.space, s.role);
    const r = await createInvite(app, who(req), b);
    await audit(app, who(req), "invite.create", r.id, { role: b.role, spaces: b.spaces });
    return { id: r.id, url: `${baseUrl(app, req)}/#/login?invite=${r.token}` };
  });
  server.delete("/api/invites/:id", async (req) => {
    const { id } = req.params as { id: string };
    await revokeInvite(app, id);
    await audit(app, who(req), "invite.revoke", id);
    return { ok: true };
  });
  // What to register in the provider's console (the redirect URL) and whether it can be used now.
  server.get("/api/auth/providers", async (req) => {
    const base = baseUrl(app, req);
    const offered = new Set(app.config.auth.connectors);
    return loginProviders().map((p) => ({
      id: p.id,
      label: p.label,
      unavailable: who(req) === OWNER ? p.unavailable(app) : undefined,
      callback: p.authorizeUrl ? callbackUrl(base, p.id) : null,
      identity: canLogIn(p),
      group: p.group ?? "",
      docs: p.docs ?? "",
      credentials: !!p.credentials,
      offered: p.id === "lark" || offered.has(p.id),
      app: who(req) === OWNER ? appView(app, p) : undefined,
    }));
  });
  // What the owner fills in for a platform's app (client id and secret…): kept in secrets/, never sent back whole.
  server.put("/api/auth/providers/:id/app", async (req) => {
    await manager(req);
    const { id } = req.params as { id: string };
    const { values } = parse(z.object({ values: z.record(z.string(), z.string().max(4000).nullable()) }), req.body);
    const fields = setAppConfig(app, id, values);
    await audit(app, who(req), "connector.app", id, { fields: Object.keys(values) });
    const p = loginProvider(id)!;
    return { unavailable: p.unavailable(app), app: fields };
  });
}
