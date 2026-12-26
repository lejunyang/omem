import { seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser, OWNER, updateUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { all } from "../../../core/db.ts";
import { isExternalHolder } from "./holders.ts";
import { pluginConnection } from "./connections.ts";
import { findConnection, listConnections } from "../vault.ts";
import { audit } from "../permissions.ts";
import { loginProvider } from "./providers.ts";
import { isShareable } from "./shareable-providers.ts";

/**
 * Sharing a connection with members (docs/v2/loops/ui-design.md §9.2): the person who connected a platform
 * may let others use it, everyone or the members they list, the way a credential's holder lends it
 * (docs/v2/kernel/credentials.md, “出借设置”). Only for platforms whose pack says so (`shareable`, the Figma
 * pack): a connection that can write as its owner elsewhere (Feishu) is never shared this way.
 *
 * A member who has not connected the platform gets a shared one through the plugin's
 * `ctx.connection()`, marked `shared` (whose it is, who uses it): what a tool writes with it says who
 * asked for it, and the host's audit row of a write names both (src/kernel/modules/plugins/catalog/objects.ts).
 */
export type ConnectionSharing = { scope: "self" | "members" | "all"; members: string[] };

export async function connectionSharing(app: App, userId: string, provider: string): Promise<ConnectionSharing> {
  const s = (await findUser(app, userId))?.settings.connectionSharing?.[provider];
  return s ? { scope: s.scope, members: [...s.members] } : { scope: "self", members: [] };
}

const isMember = async (app: App, id: string) => {
  const u = await findUser(app, id);
  return !isExternalHolder(id) && activeUser(u) && u.kind === "person";
};

export async function setConnectionSharing(app: App, userId: string, provider: string, body: unknown): Promise<ConnectionSharing> {
  if (!loginProvider(provider)) throw new HttpError(404, `没有这个平台：${provider}`);
  if (!isShareable(provider)) throw new HttpError(400, `${loginProvider(provider)!.label}的连接不能共享给成员`);
  if (!(await listConnections(app, userId)).some((c) => c.provider === provider)) throw new HttpError(404, "还没有这个连接");
  const b = (body ?? {}) as { scope?: unknown; members?: unknown };
  if (b.scope !== "self" && b.scope !== "members" && b.scope !== "all") throw new HttpError(400, "scope 只能是 self、members 或 all");
  const members = b.scope === "members" ? [...new Set(Array.isArray(b.members) ? b.members.filter((m): m is string => typeof m === "string") : [])].slice(0, 200) : [];
  if (b.scope === "members" && !members.length) throw new HttpError(400, "选“指定的成员”时至少选一个人");
  for (const m of members) if (m === userId || !await isMember(app, m)) throw new HttpError(400, `共享对象要是别的启用的成员：${m}`);
  const u = await findUser(app, userId);
  if (!u) throw new HttpError(404, "没有这个用户");
  const all = { ...(u.settings.connectionSharing ?? {}) };
  if (b.scope === "self") delete all[provider];
  else all[provider] = { scope: b.scope, members };
  await updateUser(app, userId, { settings: { connectionSharing: all } });
  await audit(app, userId, "connections.sharing", provider, { scope: b.scope, members });
  return { scope: b.scope, members };
}

/** Whom a connection can be shared with: the other active people (at most 200), for the account page. */
export async function shareCandidates(app: App, userId: string): Promise<{ id: string; name: string }[]> {
  return (await all<{ id: string; name: string }>(app.db, "select id, name from users where status = 'active' and disabled_at is null and kind = 'person' and id <> ? order by id limit 200", userId))
    .filter((u) => !isExternalHolder(u.id));
}

const sharedWith = (s: ConnectionSharing, userId: string) => s.scope === "all" || (s.scope === "members" && s.members.includes(userId));

/** Whether the borrower may use this holder's connection, and it works now: their own, or one shared with them. */
export async function lentConnection(app: App, borrower: string, holder: string, provider: string) {
  if ((await findConnection(app, holder, provider))?.status !== "active") return false;
  return holder === borrower || isShareable(provider) && sharedWith(await connectionSharing(app, holder, provider), borrower);
}

/**
 * Whose connection someone shared with this person, for a platform they have not connected
 * themselves: the owner's first, then the oldest. Null for guests, for platforms that cannot be shared,
 * and when nobody shared one with them.
 */
export async function sharedConnectionOwner(app: App, userId: string, provider: string): Promise<string | null> {
  if (isExternalHolder(userId) || !isShareable(provider)) return null;
  if (!activeUser(await findUser(app, userId))) return null;
  const candidates = (await listConnections(app)).filter((c) => c.provider === provider && c.status === "active" && c.userId !== userId);
  candidates.sort((a, b) => (a.userId === OWNER ? -1 : b.userId === OWNER ? 1 : a.createdAt.localeCompare(b.createdAt)));
  for (const c of candidates) {
    if (!activeUser(await findUser(app, c.userId))) continue;
    if (sharedWith(await connectionSharing(app, c.userId, provider), userId)) return c.userId;
  }
  return null;
}

/** The shareable platforms this person has not connected but can use through someone's shared connection. */
export async function sharedWithMe(app: App, userId: string): Promise<{ provider: string; owner: string; ownerName: string }[]> {
  const mine = new Set((await listConnections(app, userId)).map((c) => c.provider));
  const providers = [...new Set((await listConnections(app)).filter((c) => isShareable(c.provider) && !mine.has(c.provider)).map((c) => c.provider))];
  return seqFlatMap(providers, async (provider) => {
    const owner = await sharedConnectionOwner(app, userId, provider);
    return owner ? [{ provider, owner, ownerName: (await findUser(app, owner))?.name || owner }] : [];
  });
}

/**
 * Who used which shared connection during a tool call (keyed by the call's context object): read by
 * the audit of a plugin's write (src/kernel/modules/plugins/catalog/objects.ts).
 */
const uses = new WeakMap<object, { provider: string; owner: string }[]>();
export function noteSharedUse(call: object, use: { provider: string; owner: string }) {
  const list = uses.get(call) ?? [];
  if (!list.some((u) => u.provider === use.provider && u.owner === use.owner)) list.push(use);
  uses.set(call, list);
}
export const sharedUsesOf = (call: object) => uses.get(call) ?? [];

/** The connection one plugin tool call gets: `ownLogin` calls write in that person's name, so somebody else's shared one is not for them. */
export async function callConnection(app: App, call: { userId: string; ownLogin?: boolean }, provider: string, onShared?: (use: { provider: string; owner: string }) => void) {
  return call.ownLogin ? await pluginConnection(app, call.userId, provider) : pluginConnectionFor(app, call.userId, provider, onShared);
}

/**
 * A plugin's view of a connection for this person: their own when they have one (in any state: an
 * expired one says to authorize again instead of quietly using someone else's), else one shared with
 * them, marked `shared`.
 */
export async function pluginConnectionFor(app: App, userId: string, provider: string, onShared?: (use: { provider: string; owner: string }) => void) {
  const own = await pluginConnection(app, userId, provider);
  if (own || (await listConnections(app, userId)).some((c) => c.provider === provider)) return own;
  const owner = await sharedConnectionOwner(app, userId, provider);
  if (!owner) return null;
  // Use the owner's connection view so their feature switches also apply to borrowers.
  const c = await pluginConnection(app, owner, provider);
  if (!c) return null;
  onShared?.({ provider, owner });
  const name = async (id: string) => (await findUser(app, id))?.name || id;
  return { ...c, shared: { owner, ownerName: await name(owner), for: userId, forName: await name(userId) } };
}
