import { HttpError } from "../../../core/util.ts";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { activeUser, findUser, OWNER } from "../../../core/users.ts";
import { findConnection } from "../../../kernel/identity/vault.ts";
import { accessToken, usableFeatures } from "../../../kernel/identity/connections/connections.ts";
import { doubaoAccessToken, doubaoApps, readDoubaoTokens, type DoubaoCredential } from "./doubao.ts";
import { doubaoAppSource } from "./app-points.ts";

/** Selection is synchronous; refreshing is deferred until the selected backend starts. */
export async function doubaoTokenSource(app: App, userId: string, profile: Pick<AgentProfile, "env">) {
  const user = await findUser(app, userId);
  if (userId !== OWNER && (!activeUser(user) || user.kind !== "person")) return null;
  const wanted = profile.env.DOUBAO_APP_ID;
  if (userId === OWNER) {
    const saved = Object.values(readDoubaoTokens(app.home)).find(t => (!wanted || t.appId === wanted) &&
      !!t.accessToken && (Date.parse(t.expiresAt) > Date.now() || !!t.refreshToken && (!t.refreshExpiresAt || Date.parse(t.refreshExpiresAt) > Date.now())));
    if (saved) return { kind: "owner" as const, appId: saved.appId, scope: saved.scope };
  }
  return connectionSource(app, userId, wanted);
}

async function connectionSource(app: App, userId: string, wanted?: string) {
  // Every run's fallbacks ask this of the built-in Doubao profile: without a Feishu app (or with the Feishu
  // module off, app-points.ts) there is no connection to look at, and the vault is left unopened.
  const appId = doubaoAppSource()?.connectionApp(app);
  if (!appId || wanted && wanted !== appId) return null;
  const c = await findConnection(app, userId, "lark");
  if (!c || c.status !== "active" || !(await usableFeatures(app, c)).includes("doubao")) return null;
  return { kind: "connection" as const, appId, scope: c.scopes.join(" ") };
}

export async function doubaoAuthorizationReason(app: App, userId: string) {
  return `${(await findUser(app, userId))?.name ?? "访客"} 没有授权豆包云端 AI`;
}

/** The cloud always runs as the run's user, including act_as(..., runAsFor: member). */
export async function doubaoRunCredential(app: App, userId: string, profile: Pick<AgentProfile, "env">, signal?: AbortSignal): Promise<DoubaoCredential | null> {
  let source = await doubaoTokenSource(app, userId, profile);
  if (!source) return null;
  if (source.kind === "owner") {
    const { appId } = source;
    const saved = readDoubaoTokens(app.home)[appId];
    const fresh = Date.parse(saved.expiresAt) - Date.now() > 5 * 60_000;
    const da = fresh ? undefined : (await doubaoApps(app)).find(a => a.appId === appId);
    const token = fresh ? saved.accessToken : da ? await doubaoAccessToken(app.home, da, signal) : null;
    if (token) return { token, appId, userId, scope: source.scope };
    // A separate grant may be revoked before its advertised refresh deadline.
    signal?.throwIfAborted();
    source = await connectionSource(app, userId, appId);
    if (!source) return null;
  }
  try {
    const token = await accessToken(app, userId, "lark");
    return token ? { token, appId: source.appId, userId, scope: source.scope } : null;
  } catch (e) {
    if (e instanceof HttpError && e.status === 403) return null;
    throw e;
  }
}
