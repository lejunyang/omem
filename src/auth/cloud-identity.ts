import type { App } from "../core/app.ts";
import { activeUser, findUser } from "../core/users.ts";
import { HttpError } from "../core/util.ts";
import { audit } from "./permissions.ts";
import { checkBearer, knownBearer, type BearerIdentity } from "./authenticators.ts";

type Challenge = { app: App; authenticator: string; expires: number; receive: (identity: BearerIdentity) => void };
const challenges = new Map<string, Challenge>();

/** Each source has one one-time id, valid only while its probe is running. */
export function cloudIdentityChallenge(id: string, challenge: Challenge) {
  challenges.set(id, challenge);
  return () => challenges.delete(id);
}

export async function cloudWhoami(app: App, token: string, probe?: string) {
  const challenge = probe ? challenges.get(probe) : undefined;
  if (probe && (!challenge || challenge.app !== app || challenge.expires <= Date.now())) throw new HttpError(404, "身份探测已结束或已使用");
  await checkBearer(app, token);
  const identity = knownBearer(token, app);
  if (!identity || !activeUser(findUser(app, identity.userId))) throw new HttpError(401, "需要 authenticator 识别的有效身份凭据");
  if (challenge && identity.provider !== challenge.authenticator) throw new HttpError(403, "身份来源与这次探测不匹配");
  if (challenge) {
    challenges.delete(probe!);
    challenge.receive(identity);
  }
  const result = { authenticator: identity.provider, userId: identity.userId, name: findUser(app, identity.userId)!.name,
    expiresAt: identity.expiresAt === null ? null : new Date(identity.expiresAt).toISOString(), probe: probe ?? null };
  audit(app, identity.userId, "cloud-identity.whoami", probe ?? identity.userId, result);
  return result;
}
