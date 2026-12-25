import { seqSome } from "../../../core/seq.ts";
import type { DeviceContext } from "../../../../packages/plugin-sdk/server.ts";
import type { App } from "../../../core/app.ts";
import { accessibleSpaces, personalSpaceId } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { credentialMethod } from "../../../kernel/agent/credentials/credential-registry.ts";
import { toolCredentialContext } from "../../../kernel/agent/credentials/credential-hooks.ts";
import { modelLoginLifetime, usableCredential } from "../../../kernel/agent/credentials/credentials.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { deviceProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";

export type ProviderEntry = NonNullable<ReturnType<typeof deviceProviders.get>>;

export async function mayUseProviders(app: App, user: string) {
  const u = await capabilityAccess(app, user, null);
  return u.active && u.kind === "person" && u.preset !== "viewer" && u.preset !== "observer" &&
    !!u.source("remote.devices");
}

/** An older provider may use a machine login. Only an explicit declaration opens it to members. */
export async function providerSpace(app: App, user: string, entry: ProviderEntry) {
  if (entry.stopping || !await mayUseProviders(app, user) || (entry.def.access !== "members" && !await isOwner(app, user))) return;
  const spaces = await accessibleSpaces(app, user);
  if (entry.spaces.length) return entry.spaces.find(id => !spaces || spaces.includes(id));
  const personal = personalSpaceId(user);
  return !spaces || spaces.includes(personal) ? personal : spaces[0];
}

export async function hasDeviceProvider(app: App, user: string) {
  return seqSome([...deviceProviders.values()], async entry => !!await providerSpace(app, user, entry));
}

/** Only the owning plugin can request this login. It stays bound to the same login until return. */
export async function providerAccount(app: App, user: string, entry: ProviderEntry) {
  const id = entry.def.memberCredential;
  if (!id || await isOwner(app, user)) return;
  const kind = entry.plugin + ":" + id;
  const method = credentialMethod(kind);
  if (!method || method.plugin !== entry.plugin) throw new HttpError(409, "设备来源尚未注册所需的登录方式");
  return {
    kind, name: method.name,
    lifetime: AbortSignal.any([method.signal, modelLoginLifetime(app, user, kind)]),
  };
}
export type ProviderAccount = Awaited<ReturnType<typeof providerAccount>>;
export const loginCurrent = async (app: App, user: string, account: ProviderAccount) =>
  !account || (!account.lifetime.aborted && await usableCredential(app, user, account.kind));

/** Check the caller before even looking for an existing reservation by key. */
export async function requireProvider(app: App, user: string, provider: string) {
  const entry = deviceProviders.get(provider);
  const space = entry && await providerSpace(app, user, entry);
  if (!entry || !space) throw new HttpError(404, "找不到这个设备来源");
  const account = await providerAccount(app, user, entry);
  if (account && !await loginCurrent(app, user, account)) throw new HttpError(403, "请先连接自己的" + account.name);
  return { entry, space, account };
}

export async function callContext(app: App, user: string, entry: ProviderEntry, space: string, account: ProviderAccount): Promise<DeviceContext> {
  const timeout = AbortSignal.timeout(30_000);
  const ctx = await entry.context(app, user, space, account ? AbortSignal.any([timeout, account.lifetime]) : timeout);
  if (!account) return ctx;
  const login = !account.lifetime.aborted && await toolCredentialContext(app, user, account.kind);
  if (!login) throw new HttpError(403, "请先连接自己的" + account.name);
  return { ...ctx, login: { ...login, signal: ctx.signal } };
}
