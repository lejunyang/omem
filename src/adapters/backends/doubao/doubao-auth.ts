import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { activeUser, findUser, OWNER } from "../../../core/users.ts";
import { findConnection } from "../../../kernel/identity/vault.ts";
import { accessToken, usableFeatures } from "../../../kernel/identity/connections/connections.ts";
import { doubaoAccessToken, doubaoApps, readDoubaoTokens, type DoubaoCredential } from "./doubao.ts";

/** Selection is synchronous; refreshing is deferred until the selected backend starts. */
export function doubaoTokenSource(app: App, userId: string, profile: Pick<AgentProfile, "env">) {
  const user = findUser(app, userId);
  if (userId !== OWNER && (!activeUser(user) || user.kind !== "person")) return null;
  const wanted = profile.env.DOUBAO_APP_ID;
  if (userId === OWNER) {
    const saved = Object.values(readDoubaoTokens(app.home)).find(t => (!wanted || t.appId === wanted) &&
      !!t.accessToken && (Date.parse(t.expiresAt) > Date.now() || !!t.refreshToken && (!t.refreshExpiresAt || Date.parse(t.refreshExpiresAt) > Date.now())));
    if (saved) return { kind: "owner" as const, appId: saved.appId, scope: saved.scope };
  }
  // Every run's fallbacks ask this of the built-in Doubao profile: without a Feishu app there is no
  // connection to look at, and the vault is left unopened.
  const appId = app.config.lark.appId;
  if (!appId || wanted && wanted !== appId) return null;
  const c = findConnection(app, userId, "lark");
  if (!c || c.status !== "active" || !usableFeatures(app, c).includes("doubao")) return null;
  return { kind: "connection" as const, appId, scope: c.scopes.join(" ") };
}

export function doubaoAuthorizationReason(app: App, userId: string) {
  return `${findUser(app, userId)?.name ?? "访客"} 没有授权豆包云端 AI`;
}

/** The cloud always runs as the run's user, including act_as(..., runAsFor: member). */
export async function doubaoRunCredential(app: App, userId: string, profile: Pick<AgentProfile, "env">, signal?: AbortSignal): Promise<DoubaoCredential | null> {
  const source = doubaoTokenSource(app, userId, profile);
  if (!source) return null;
  let token: string | null;
  if (source.kind === "owner") {
    const saved = readDoubaoTokens(app.home)[source.appId];
    if (Date.parse(saved.expiresAt) - Date.now() > 5 * 60_000) token = saved.accessToken;
    else {
      const da = (await doubaoApps(app.home, app.config)).find(a => a.appId === source.appId);
      token = da ? await doubaoAccessToken(app.home, da, signal) : null;
    }
  } else token = await accessToken(app, userId, "lark");
  return token ? { token, appId: source.appId, userId, scope: source.scope } : null;
}
