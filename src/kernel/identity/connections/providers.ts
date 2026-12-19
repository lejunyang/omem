import { onModuleSync } from "../../modules/sync.ts";
import type { App } from "../../../core/app.ts";

/**
 * Login providers (docs/v2/kernel/multi-user.md): a platform a person proves who they are with. Each is an
 * OAuth 2 authorization-code flow with PKCE; what the provider says about the person comes from a
 * server-side call with the token it gave (`whoami`), never from the browser. Feishu is built in
 * (`lark.ts`); others are registered the same way (later by plugins). Identities live in
 * `identities` under the provider's `channel`.
 */
/**
 * The provider refused a code or refresh token (revoked, expired, already used): only authorizing again
 * helps. Any other failure (network, the provider's own trouble) leaves the connection to retry later.
 */
export class GrantRejected extends Error {
  readonly grantRejected = true;
}
export const grantRejected = (e: unknown) => !!(e as { grantRejected?: boolean } | null)?.grantRejected;

export type ProviderTokens = {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number;
  refreshExpiresIn?: number;
  scope?: string;
  /** The provider's whole token response, for a whoami that reads the account from it (Notion, Slack). */
  raw?: Record<string, unknown>;
};
/** A value someone fills in: the owner for the platform's app (client id, secret, site), or a person connecting with a key. */
export type ProviderField = { key: string; label: string; secret?: boolean; optional?: boolean; hint?: string };
export type ProviderIdentity = {
  /** The id the provider logs people in by (Feishu: union_id). */
  externalId: string;
  tenant?: string;
  name: string;
  email?: string | null;
  avatar?: string | null;
  /** The same person under other ids of this channel (Feishu: the open_id in this app). */
  aliases?: { externalId: string; appId?: string | null }[];
  /**
   * Emails the provider vouches for, best first (docs/v2/app/remote-clients.md §7): someone new whose
   * email is on exactly one account made ahead of time gets that account instead of a new one.
   * Feishu: the enterprise mailbox, then the email the tenant's admin entered.
   */
  verifiedEmails?: string[];
};
export type LoginProvider = {
  id: string;
  label: string;
  /** identities.channel of this provider's ids. */
  channel: string;
  /**
   * false: a capability only (reading, capture). Connecting keeps the tokens, but it never logs anyone
   * in, binds or records an identity: whoami only names the account on the account page.
   */
  identity?: boolean;
  /** For the person choosing among many: what it is for (文档与知识库, 聊天与通讯…) and where its API is described. */
  group?: string;
  docs?: string;
  /** What the owner fills in once for this platform (src/kernel/identity/login/apps.ts): client id and secret, a site, scopes. */
  appFields?: ProviderField[];
  /**
   * Connected by filling these in (an API key, a user name and password) instead of an authorization
   * page. `verify` checks them with one call and names the account; the values are kept as the secret.
   */
  credentials?: { fields: ProviderField[]; verify?(app: App, values: Record<string, string>): Promise<{ accountId: string; accountName: string }> };
  /** Why it cannot be used now (not configured), or null. */
  unavailable(app: App): string | null;
  /**
   * Scopes asked for with every login and bind, beyond who the person is: what `whoami` reads to
   * recognize an account made ahead of time (Feishu: the email fields, docs/v2/app/remote-clients.md §7.4).
   */
  identityScopes?: string[];
  /**
   * Asked for as well, but only when the app has them (`grantedScopes`): a scope a tenant's console does
   * not offer would make the authorization page refuse the whole login (Feishu: the enterprise email).
   */
  optionalIdentityScopes?: string[];
  /** The scopes the app has been granted, or null when they cannot be read (then optional ones are left out). */
  grantedScopes?(app: App): Promise<Set<string> | null>;
  /** The authorization flow; a provider with `credentials` only has none. */
  authorizeUrl?(app: App, p: { state: string; challenge: string; redirectUri: string; scopes: string[] }): string;
  exchange?(app: App, p: { code: string; verifier: string; redirectUri: string }): Promise<ProviderTokens>;
  whoami?(app: App, tokens: ProviderTokens): Promise<ProviderIdentity>;
  /**
   * New tokens for a refresh token (src/kernel/identity/connections/connections.ts); providers without it cannot keep a connection
   * alive. When the provider refuses the refresh token itself, throw an error with `grantRejected: true`
   * (`GrantRejected`): only then does the person have to authorize again.
   */
  refresh?(app: App, refreshToken: string): Promise<ProviderTokens>;
  /**
   * Where a connection's API calls may go (a plugin's ctx.connection().fetch): the token is never sent
   * anywhere else. A function when it depends on the owner's settings (a site's own domain); null: not set up.
   */
  apiBase?: string | ((app: App) => string | null);
  /**
   * Put the connection's secret on a call: the access token, or for a credentials provider the values as
   * JSON. Absent: `authorization: Bearer <token>`.
   */
  sign?(app: App, req: { url: URL; headers: Headers }, secret: string): void;
  /** Reject a persisted credential after changing the endpoint or its approved authentication mode. */
  credentialBinding?(app: App, accountId: string): boolean;
  /** The owner, known from configuration before any login (Feishu: lark.ownerOpenId among the aliases). */
  isOwner?(app: App, identity: ProviderIdentity): boolean;
  /**
   * Signing in from inside the platform's own client, without an authorization page (`POST /api/auth/<id>/app`,
   * login.ts appLogin): the app id the page asks the client for a code with; null while that is not turned on.
   */
  appLogin?(app: App): string | null;
  /**
   * Someone who is not an omem user authorizing omem for a request of their own (`GET /api/auth/<id>/grant/<ticket>`):
   * whom a ticket was made for (null: unknown or expired) and the scopes asked for. Their connection is kept
   * under `<id>:<externalId>` (holders.ts), and only that person can complete it.
   */
  grant?: { read(app: App, ticket: string): { externalId: string } | null; scopes(): string[] };
};

const registry = new Map<string, LoginProvider>();

const moduleProviders = new Map<string, { module: string; provider: LoginProvider }>();
let providerModules: readonly string[] = [];
function syncLoginProviders() {
  const others = [...registry].filter(([id, provider]) => moduleProviders.get(id)?.provider !== provider);
  registry.clear();
  for (const module of providerModules) for (const { module: owner, provider } of moduleProviders.values()) {
    if (owner === module) registry.set(provider.id, provider);
  }
  for (const [id, provider] of others) if (!registry.has(id)) registry.set(id, provider);
}
onModuleSync(enabled => {
  providerModules = enabled.map(m => m.id);
  syncLoginProviders();
});

/** A module may own its provider; module sync removes and restores it without changing plugin registrations. */
export function registerLoginProvider(p: LoginProvider, module?: string) {
  if (module) {
    moduleProviders.set(p.id, { module, provider: p });
    syncLoginProviders();
  } else registry.set(p.id, p);
  return () => {
    if (registry.get(p.id) === p) registry.delete(p.id);
    if (moduleProviders.get(p.id)?.provider === p) moduleProviders.delete(p.id);
  };
}
export const loginProvider = (id: string) => registry.get(id) ?? null;
export const loginProviders = () => [...registry.values()];

/** It can log people in and be bound: an identity with an authorization flow. */
export const canLogIn = (p: LoginProvider) => p.identity !== false && !!p.authorizeUrl && !!p.exchange && !!p.whoami;

/** Providers people may log in with: the listed ones plus the primary one. */
export function enabledProviders(app: App): string[] {
  const { providers, primary } = app.config.auth;
  return [...new Set([...(primary ? [primary] : []), ...providers])].filter((id) => {
    const p = registry.get(id);
    return !!p && canLogIn(p);
  });
}

/** Platforms people may connect: the first registered provider, the ones the owner offers (`auth.connectors`) and the login ones. */
export function offeredConnectors(app: App): string[] {
  return [...new Set([...loginProviders().slice(0, 1).map(p => p.id), ...app.config.auth.connectors, ...enabledProviders(app)])].filter((id) => registry.has(id));
}

export const apiBaseOf = (app: App, p: LoginProvider) => (typeof p.apiBase === "function" ? p.apiBase(app) : (p.apiBase ?? null));

let fetcher: typeof fetch = (...a) => fetch(...a);
/** Tests: answer the providers' HTTP calls without the network. */
export function setAuthFetchForTests(fn: typeof fetch | null) {
  fetcher = fn ?? ((...a) => fetch(...a));
}
/** Failures where the request never left this machine: safe to send again, even a POST. */
const NOT_SENT = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
/** Failures that may have reached the platform: only a read is sent again. */
const BROKEN = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
type Cause = { code?: string; message?: string };
const causeOf = (e: unknown): Cause => ((e as { cause?: Cause })?.cause ?? {});
const resendable = (body: unknown) => body == null || typeof body === "string" || body instanceof URLSearchParams;
/** A reset during the TLS handshake: nothing of the request was sent either. */
const beforeTls = (c: Cause) => c.code === "ECONNRESET" && /before secure TLS connection was established/i.test(c.message ?? "");
const RETRY_PAUSES = [500, 1500];

/**
 * Calls to a platform (token exchange, refresh, a connection's API): a connection that failed before anything
 * was sent is tried again after a short pause, twice at most (a slow TLS handshake to github.com timed out a
 * login once; a machine behind an unsteady link had the handshake reset on one call in three), and so is a
 * read whose connection broke midway. A network failure says which host and why instead of undici's bare
 * "fetch failed".
 */
export const authFetch: typeof fetch = async (input, init) => {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const read = (method === "GET" || method === "HEAD") && init?.body == null;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetcher(input, init);
    } catch (e) {
      if (!(e instanceof TypeError) || init?.signal?.aborted) throw e;
      const c = causeOf(e);
      const notSent = !!c.code && (NOT_SENT.has(c.code) || beforeTls(c)) && resendable(init?.body);
      if (attempt < RETRY_PAUSES.length && (notSent || (read && !!c.code && BROKEN.has(c.code)))) {
        await new Promise((r) => setTimeout(r, RETRY_PAUSES[attempt]));
        continue;
      }
      let host = "";
      try {
        host = new URL(typeof input === "string" || input instanceof URL ? input : input.url).host;
      } catch { /* keep it empty */ }
      const why = [c.code, c.message].filter(Boolean).join(" ") || e.message;
      throw new Error(`连不上 ${host || "平台"}（${why}）。多半是这台机器到那边的网络不稳，稍后再试；一直不行就检查网络或代理。`, { cause: e });
    }
  }
};
