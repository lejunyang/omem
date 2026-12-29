import { DEVICE, deviceBinding, deviceGrant, disconnectDevices, expiredInvitation } from "../kernel/identity/login/device-auth.ts";
import { withinTx } from "./db.ts";
import { randomBytes } from "node:crypto";
import type { App } from "./app.ts";
import { all, one, run } from "./db.ts";
import { createSpace, findSpace } from "./spaces.ts";
import { audit, can, findRole, spacesWith } from "../kernel/identity/permissions.ts";
import { configuredChannelIdentityOf } from "../kernel/identity/channel-ids/channel-points.ts";
import { grantLibraryReaders } from "../kernel/proposals/library-target.ts";
import { HttpError, json, now, sameSecret, sha256, slugify, SLUG_MAX_LENGTH } from "./util.ts";

/**
 * People. omem is used by one owner today, but every conversation, item,
 * card and run records whose it is, channel identities map to users, and
 * spaces have members — so adding a colleague later is configuration, not a
 * migration of everything.
 *
 * Access: the owner sees every space unless member personal spaces are private. A member sees their own personal space
 * plus spaces they were added to (reader or editor). Tool tokens, channel
 * turns and API tokens all go through `accessibleSpaces`.
 */
export const OWNER = "owner";
/** `pending`: signed up by logging in, waiting for the owner (src/auth); cannot use anything yet. */
export type UserStatus = "active" | "pending";
/** Per-user switches the owner sets. loginAny: may log in with providers other than auth.primary. */
/**
 * `featuresOff`: connection features the person turned off in omem, by provider (auth/connections.ts).
 * `larkCapture`: which of their Feishu chats omem saves in the background (channels/lark-member-capture.ts);
 * off unless they turn it on: granting “群聊消息 / 单聊消息” only lets the assistant read them when asked.
 */
// An interface so that a channel's code adds its own per-person settings (`larkDocs`, channels/lark/docs/lark-doc-filter.ts).
export interface UserSettings {
  sessionOthers?: import("./config.ts").SessionOthers | null;
  loginAny?: boolean; featuresOff?: Record<string, string[]>;
  /**
   * Connections the person shares with others, by provider (auth/connection-sharing.ts): `members` the
   * ones listed, `all` every member; left out, only themselves. Only platforms whose pack allows it.
   */
  connectionSharing?: Record<string, { scope: "members" | "all"; members: string[] }>;
  /**
   * `docs`, `calendar`, `minutes`: their recently opened documents, calendar and minutes (on when never set, as before
   * the switches existed). `policies`: what their chats of a kind do, over the installation's `lark.capture.policies`.
   */
  larkCapture?: { group?: boolean; p2p?: boolean; docs?: boolean; calendar?: boolean; minutes?: boolean; policies?: Partial<Record<"p2p" | "bot" | "group" | "topic" | "muted", import("./config.ts").CapturePolicy>> };
  /**
   * 成员自己的推送和每日事项卡开关，团队线问进度的免打扰时段、能不能在群里 @ 他（不设就是能），
   * 能不能用他的身份把机器人拉进需求群（不设就是不能）。
   */
  assist?: { push?: boolean; today?: boolean; quietStart?: number; quietEnd?: number; groupAsk?: boolean; joinGroups?: boolean; noticesPerDay?: number };
  memberAi?: import("../kernel/agent/accounts/member-ai.ts").MemberAi;
  /** 成员自己的“有人找你”（kernel/runs/mention-settings.ts）。没有的键跟默认；本人的在 `mentions` 设置里。 */
  mentions?: Partial<import("../kernel/config/setting-levels.ts").MentionPrefs>;
  /** 成员自己的判断门槛（kernel/asks/plans/thresholds.ts），没有的场景跟默认；本人的在 `ai.decision.thresholds` 设置里。 */
  thresholds?: Partial<Record<import("../kernel/asks/decision-scenes.ts").PersonalScene, number>>;
}
export type User = {
  id: string;
  name: string;
  /** Global role id (src/kernel/identity/permissions.ts): owner, admin, member, viewer or a custom role. */
  role: string;
  kind: "person" | "service";
  status: UserStatus;
  email: string | null;
  avatar: string | null;
  settings: UserSettings;
  createdAt: string;
  disabledAt: string | null;
};
type Row = { id: string; name: string; role: string; kind: string; status: string; email: string | null; avatar: string | null; settings: string; created_at: string; disabled_at: string | null };
const toUser = (r: Row): User => ({
  id: r.id,
  name: r.name,
  role: r.role,
  kind: r.kind === "service" ? "service" : "person",
  status: r.status === "pending" ? "pending" : "active",
  email: r.email,
  avatar: r.avatar,
  settings: json<UserSettings>(r.settings, {}),
  createdAt: r.created_at,
  disabledAt: r.disabled_at,
});
/** Can act: not disabled, not waiting for approval. */
export const activeUser = (u: User | null | undefined): u is User => !!u && !u.disabledAt && u.status === "active";

export async function getUser(app: App, id: string): Promise<User> {
  const r = await one<Row>(app.db, "select * from users where id = ?", id);
  if (!r) throw new HttpError(404, `用户不存在：${id}`);
  return toUser(r);
}
export async function findUser(app: App, id: string): Promise<User | null> {
  const r = await one<Row>(app.db, "select * from users where id = ?", id);
  return r ? toUser(r) : null;
}
export async function listUsers(app: App) {
  return (await all<Row>(app.db, "select * from users order by created_at")).map(toUser);
}

/** The personal space of a user: `personal` for the owner, `personal-<id>` for others. */
export function personalSpaceId(userId: string) {
  return userId === OWNER ? "personal" : `personal-${userId}`;
}

/** Emails are kept and compared in lower case (an account made ahead of time is claimed by email). */
export const normalEmail = (e: string | null | undefined) => (e ?? "").trim().toLowerCase() || null;

/** Another person's account (any state) with this email, or null. */
export async function emailHolder(app: App, email: string | null | undefined, except?: string): Promise<User | null> {
  const e = normalEmail(email);
  if (!e) return null;
  const r = await one<Row>(app.db, "select * from users where email = ? and kind = 'person' and id != ? order by created_at limit 1", e, except ?? "");
  return r ? toUser(r) : null;
}

export async function createUser(app: App, input: { name: string; id?: string; role?: string; status?: UserStatus; email?: string | null; avatar?: string | null }) {
  // The email's local part when there is one (it is usually the person's account name elsewhere too), else
  // the name. A name that is mostly not Latin (“用户 u200”) slugs to stray dashes; the personal space's id would not match.
  const fromEmail = normalEmail(input.email)?.split("@")[0].replace(/[._+]+/g, "-");
  const base = slugify(input.id ?? (fromEmail || input.name)).replace(/[^a-z0-9-]/g, "").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "") || `u${Date.now().toString(36)}`;
  // Leave room for the personal space prefix and any disambiguating suffix before createSpace slugs the ID.
  const limit = SLUG_MAX_LENGTH - personalSpaceId("").length;
  if (input.id && base.length > limit) throw new HttpError(400, `用户 id 最多 ${limit} 个字符`);
  return withinTx(app.db, async () => {
    // Reserve both IDs together. An existing space with this name may be an unrelated project.
    let id: string;
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : `-${n}`;
      id = base.slice(0, limit - suffix.length).replace(/-$/, "") + suffix;
      if (await findUser(app, id)) {
        if (input.id) throw new HttpError(409, `用户已存在：${id}`);
      } else if (await findSpace(app, personalSpaceId(id))) {
        if (input.id) throw new HttpError(409, `个人空间 id 已被占用：${personalSpaceId(id)}，请换一个用户 id`);
      } else break;
    }
    await run(app.db, "insert into users(id,name,role,status,email,avatar,created_at) values(?,?,?,?,?,?,?)", id, input.name, input.role ?? "member", input.status ?? "active", normalEmail(input.email), input.avatar ?? null, now());
    const sp = personalSpaceId(id);
    await createSpace(app, { id: sp, name: `${input.name} 的个人空间`, kind: "personal" });
    await run(app.db, "update spaces set owner_id = ? where id = ?", id, sp);
    await addMember(app, sp, id, "manager");
    await grantLibraryReaders(app, id);
    return getUser(app, id);
  });
}

/** Validate space grants before creating accounts or consuming an invitation. */
export async function requireMembershipSpace(app: App, spaceId: string, userId?: string) {
  const space = await one<{ kind: string; owner_id: string }>(app.db, "select kind,owner_id from spaces where id=?", spaceId);
  if (!space) throw new HttpError(404, `空间不存在：${spaceId}`);
  if (space.kind === "personal" && space.owner_id !== userId) throw new HttpError(400, "个人空间不能添加其他成员，请使用共享空间");
}

/** A space role (src/kernel/identity/permissions.ts): reader | contributor | editor | manager, or a custom one. */
export async function addMember(app: App, spaceId: string, userId: string, role = "reader") {
  await getUser(app, userId);
  await requireMembershipSpace(app, spaceId, userId);
  const r = await findRole(app, role === "owner" ? "manager" : role);
  if (!r || r.scope !== "space") throw new HttpError(400, `不是空间角色：${role}`);
  await run(app.db, "insert into space_members(space_id,user_id,role) values(?,?,?) on conflict(space_id,user_id) do update set role = excluded.role", spaceId, userId, r.id);
}
export async function removeMember(app: App, spaceId: string, userId: string) {
  await run(app.db, "delete from space_members where space_id = ? and user_id = ?", spaceId, userId);
}
/** Apply the same role check before creating an account, inviting or updating a member. */
export async function requireAssignableRole(app: App, role: string) {
  const r = await findRole(app, role);
  if (!r || r.scope !== "global" || r.id === "owner") throw new HttpError(400, `不是可以分配的全局角色：${role}`);
  return r.id;
}

/** A user's global role (admin, member, viewer or a custom one); the owner's stays. */
export async function setUserRole(app: App, userId: string, role: string) {
  if (userId === OWNER) throw new HttpError(400, "本人的角色不能改");
  const id = await requireAssignableRole(app, role);
  await getUser(app, userId);
  await run(app.db, "update users set role = ? where id = ?", id, userId);
}

/** Spaces a user may read. Null means unrestricted access. */
export async function accessibleSpaces(app: App, userId: string): Promise<string[] | null> {
  return spacesWith(app, userId, "space.read");
}
/**
 * The space a person's turn runs in. A conversation they take part in may live in a space they cannot
 * read (a group the owner's capture puts in `personal`): what they may see is checked tool by tool
 * against their own spaces, so the conversation's space does not turn them away; their turn works
 * (and keeps what it writes) in their own personal space instead.
 */
export async function turnSpaceFor(app: App, userId: string, spaceId: string): Promise<string> {
  const allowed = await accessibleSpaces(app, userId);
  if (allowed === null || allowed.includes(spaceId)) return spaceId;
  const own = personalSpaceId(userId);
  return allowed.includes(own) || await findSpace(app, own) ? own : (allowed[0] ?? spaceId);
}
/** Owners may inspect other conversations only in the spaces they can still read.
 * A member's own conversation can be attached to a group filed elsewhere. */
export async function canReadConversation(app: App, userId: string, conversation: { user_id: string; space_id: string }) {
  return userId === OWNER ? await can(app, userId, "space.read", conversation.space_id) : conversation.user_id === userId;
}

/** May write memories, items and originals in the space (Wiki pages need `wiki.write`). */
export async function canWrite(app: App, userId: string, spaceId: string) {
  return can(app, userId, "memory.write", spaceId);
}

/** Combine a run's own scope with what its user may see. */
export async function scopeFor(app: App, userId: string, requested: string[] | null): Promise<string[] | null> {
  const allowed = await accessibleSpaces(app, userId);
  if (allowed === null) return requested;
  if (requested === null) return allowed;
  return requested.filter((s) => allowed.includes(s));
}

// ---- channel identities ----------------------------------------------------

/**
 * The owner's ids of live channel instances (and of the channels still read from core settings) count as the
 * owner without a lookup. A channel that registers a configured identity (kernel/identity/channel-ids) has its
 * owner's id recorded in `identities` first (`ensureConfiguredIdentity`).
 */
type ChannelOwner = { app: App; owner: () => string | Promise<string> };
const channelOwners = new Map<string, ChannelOwner>();
/** Plugin channels read their owner's binding from current settings; unloading removes it. */
export function registerChannelOwner(app: App, channel: string, owner: () => string | Promise<string>) {
  const entry: ChannelOwner = { app, owner };
  channelOwners.set(channel, entry);
  return () => { if (channelOwners.get(channel) === entry) channelOwners.delete(channel); };
}
async function configuredOwner(app: App, channel: string, externalId: string) {
  const c = app.config;
  const plugin = channelOwners.get(channel);
  const owner = plugin?.app === app ? await plugin.owner() : "";
  return (
    (!!owner && owner === externalId) ||
    (channel === "telegram" && !!c.telegram.ownerChatId && String(c.telegram.ownerChatId) === externalId) ||
    (channel === "onebot" && !!c.onebot.ownerUserId && String(c.onebot.ownerUserId) === externalId)
  );
}

/**
 * The person a channel's settings name by this exact id (the owner's id written there), recorded as their
 * identity the first time it is seen, so it stays when the settings no longer name it. `undefined`: the
 * settings do not name it. `null`: they do, but that person cannot act (disabled, waiting), and nothing is
 * recorded. A row someone else already holds of the id is left as it is; while the settings name the id, it
 * still resolves to the person they name, as before. Only the row's first write is audited; later calls read.
 */
export async function ensureConfiguredIdentity(app: App, input: { channel: string; externalId: string; ownerUserId: string }): Promise<string | null | undefined> {
  const hit = configuredChannelIdentityOf(input.channel)?.resolve(app, input.externalId, input.ownerUserId);
  if (!hit) return undefined;
  if (!activeUser(await findUser(app, hit.userId))) return null;
  if (await identityOwner(app, input.channel, input.externalId) === null) {
    const appId = hit.appId ?? null;
    const added = (await run(
      app.db,
      `insert into identities(channel,external_id,user_id,created_at,kind,tenant,app_id,display,verified_at) values(?,?,?,?,?,?,?,?,?)
       on conflict(channel,external_id) do nothing`,
      input.channel, input.externalId, hit.userId, now(), hit.kind ?? "login", "", appId, "", now(),
    )).changes;
    if (added) await audit(app, "system", `${input.channel}.identity.configured`, hit.userId, { externalId: input.externalId, appId });
  }
  return hit.userId;
}

/**
 * Who sent a channel message; null for people who are not users. The owner is asked of the channel's
 * settings by the owner's account: while it cannot act, the ids the settings name are nobody's.
 */
export async function resolveIdentity(app: App, channel: string, externalId: string | number | undefined | null): Promise<string | null> {
  if (externalId === undefined || externalId === null || externalId === "") return null;
  const id = String(externalId);
  const owner = await findUser(app, OWNER);
  const ownerUserId = activeUser(owner) ? owner.id : null;
  // Asked with the owner's account also while it cannot act: then the settings' id is nobody's, not whoever else holds a row of it.
  const named = owner ? await ensureConfiguredIdentity(app, { channel, externalId: id, ownerUserId: owner.id }) : undefined;
  if (named !== undefined) return named;
  if (await configuredOwner(app, channel, id)) return ownerUserId;
  const r = await one<{ user_id: string }>(app.db, "select i.user_id from identities i join users u on u.id = i.user_id where i.channel = ? and i.external_id = ? and u.disabled_at is null and u.status = 'active'", channel, id);
  return r?.user_id ?? null;
}

/**
 * `login`: what a provider logs someone in by (Feishu union_id); `alias`: the same person in one app's
 * id space (a Feishu open_id differs per app), so channel messages still resolve to them.
 */
export type IdentityKind = "login" | "alias";
export type Identity = { channel: string; external_id: string; user_id: string; kind: IdentityKind; tenant: string; app_id: string | null; display: string; created_at: string; verified_at: string | null };

export async function linkIdentity(app: App, userId: string, channel: string, externalId: string, opts: { kind?: IdentityKind; tenant?: string; appId?: string | null; display?: string; verified?: boolean } = {}) {
  await withinTx(app.db, async () => {
    await getUser(app, userId);
    const kind = opts.kind ?? (channel.startsWith("lark") && externalId.startsWith("ou_") ? "alias" : "login");
    await run(
      app.db,
      `insert into identities(channel,external_id,user_id,created_at,kind,tenant,app_id,display,verified_at) values(?,?,?,?,?,?,?,?,?)
     on conflict(channel,external_id) do update set user_id = excluded.user_id, kind = excluded.kind,
       tenant = case when excluded.tenant != '' then excluded.tenant else identities.tenant end,
       app_id = coalesce(excluded.app_id, identities.app_id),
       display = case when excluded.display != '' then excluded.display else identities.display end,
       verified_at = coalesce(excluded.verified_at, identities.verified_at)`,
      channel, externalId, userId, now(), kind, opts.tenant ?? "", opts.appId ?? null, opts.display ?? "", opts.verified ? now() : null,
    );
  });
}
export async function identitiesOf(app: App, userId: string) {
  return all<Identity>(app.db, "select * from identities where user_id = ? order by kind, created_at", userId);
}
/** Who an identity belongs to (whatever their status), or null. */
export async function identityOwner(app: App, channel: string, externalId: string): Promise<string | null> {
  return (await one<{ user_id: string }>(app.db, "select user_id from identities where channel = ? and external_id = ?", channel, externalId))?.user_id ?? null;
}
export async function unlinkIdentity(app: App, channel: string, externalId: string) {
  return (await run(app.db, "delete from identities where channel = ? and external_id = ?", channel, externalId)).changes > 0;
}

export async function updateUser(app: App, id: string, patch: { name?: string; status?: UserStatus; email?: string | null; avatar?: string | null; settings?: UserSettings; disabled?: boolean }) {
  const u = await getUser(app, id);
  if (id === OWNER && (patch.disabled || patch.status === "pending")) throw new HttpError(400, "不能停用本人");
  await run(
    app.db,
    "update users set name = ?, status = ?, email = ?, avatar = ?, settings = ?, disabled_at = ? where id = ?",
    patch.name ?? u.name,
    patch.status ?? u.status,
    patch.email === undefined ? u.email : normalEmail(patch.email),
    patch.avatar === undefined ? u.avatar : patch.avatar,
    JSON.stringify(patch.settings ? { ...u.settings, ...patch.settings } : u.settings),
    patch.disabled === undefined ? u.disabledAt : patch.disabled ? (u.disabledAt ?? now()) : null,
    id,
  );
  if (patch.disabled !== undefined || patch.status) {
    // Becoming active by any entry (approved, enabled again) makes them a reader of the library space.
    if (!activeUser(u)) await grantLibraryReaders(app, id);
    await app.events.emit("member-access", id);
  }
  return getUser(app, id);
}

// ---- API tokens --------------------------------------------------------------

export async function createApiToken(app: App, userId: string, label = "", client = "") {
  return withinTx(app.db, async () => {
    await getUser(app, userId);
    const token = "om_" + randomBytes(24).toString("base64url");
    await run(app.db, "insert into api_tokens(token_hash,user_id,label,created_at,client) values(?,?,?,?,?)", sha256(token), userId, label, now(), client);
    return token;
  });
}

/**
 * A person's own API tokens for the account page (`omem login`, `omem user token`): paired devices
 * and other servers (`peer:` / `fed:`) are managed under devices. `id` is the start of the hash.
 */
export async function ownTokens(app: App, userId: string) {
  return (await all<{ token_hash: string; label: string; client: string; created_at: string; last_used_at: string | null }>(
    app.db,
    "select token_hash, label, client, created_at, last_used_at from api_tokens where user_id = ? and label not like 'peer:%' and label not like 'fed:%' order by created_at",
    userId,
  )).map((t) => ({ id: t.token_hash.slice(0, 16), label: t.label, client: t.client, createdAt: t.created_at, lastUsedAt: t.last_used_at }));
}

export async function revokeOwnToken(app: App, userId: string, id: string) {
  if (!/^[0-9a-f]{16}$/.test(id)) return false;
  return (await run(app.db, "delete from api_tokens where user_id = ? and substr(token_hash, 1, 16) = ? and label not like 'peer:%' and label not like 'fed:%'", userId, id)).changes > 0;
}

export async function listApiTokens(app: App, userId?: string) {
  return all<{ user_id: string; label: string; created_at: string; last_used_at: string | null }>(
    app.db,
    `select user_id, label, created_at, last_used_at from api_tokens${userId ? " where user_id = ?" : ""} order by created_at`,
    ...(userId ? [userId] : []),
  );
}

/** Revoke a user's tokens by label (a pairing is `peer:<label>`); returns how many. */
export async function revokeApiTokens(app: App, userId: string, label: string) {
  return withinTx(app.db, async () => {
    const n = (await all(app.db, "select 1 from api_tokens where user_id = ? and label = ?", userId, label)).length;
    await run(app.db, "delete from api_tokens where user_id = ? and label = ?", userId, label);
    if (n) disconnectDevices(app, { user: userId, label });
    return n;
  });
}

/**
 * Devices holding a pairing token of the owner (`omem peer invite`, label `peer:<label>`). `id` is
 * the start of the token's hash: enough to revoke one when several share a label, useless as a token.
 */
export async function pairedTokens(app: App) {
  return (await all<{ token_hash: string; label: string; created_at: string; last_used_at: string | null; client: string }>(
    app.db,
    "select token_hash, label, created_at, last_used_at, client from api_tokens where user_id = ? and label like 'peer:%' order by created_at",
    OWNER,
  )).filter(t => !expiredInvitation(t.client, t.created_at)).map((t) => ({ id: t.token_hash.slice(0, 16), label: t.label.slice(5), state: deviceGrant(t.client), createdAt: t.created_at, lastUsedAt: t.last_used_at }));
}

export async function revokePairedToken(app: App, id: string) {
  if (!/^[0-9a-f]{16}$/.test(id)) return false;
  return withinTx(app.db, async () => {
    const r = await one<{ token_hash: string }>(app.db, "select token_hash from api_tokens where user_id = ? and label like 'peer:%' and substr(token_hash, 1, 16) = ?", OWNER, id);
    if (r) await run(app.db, "delete from api_tokens where token_hash = ?", r.token_hash);
    if (r) disconnectDevices(app, { hash: r.token_hash });
    return !!r;
  });
}

/** Revoke the token itself (a paired device unpairing, `/api/peer/unpair`); true when it existed. */
export async function revokeTokenValue(app: App, token: string) {
  return withinTx(app.db, async () => {
    const n = (await all(app.db, "select 1 from api_tokens where token_hash = ?", sha256(token))).length;
    await run(app.db, "delete from api_tokens where token_hash = ?", sha256(token));
    return n > 0;
  });
}

/**
 * The user a bearer token stands for: the configured token is the owner's.
 * @apart When a token was last used is only shown: each request writes it, and none waits for another over it.
 */
export async function userForToken(app: App, token: string, socket?: object): Promise<string | null> {
  if (!token) return null;
  const binding = deviceBinding(socket);
  const hash = sha256(token);
  if (binding && (binding.home !== app.home || binding.hash !== hash)) return null;
  if (!binding && app.config.token && sameSecret(token, app.config.token)) return OWNER;
  const r = await one<{ user_id: string; client: string }>(app.db, "select t.user_id, t.client from api_tokens t join users u on u.id = t.user_id where t.token_hash = ? and u.disabled_at is null and u.status = 'active'", hash);
  if (r?.client.startsWith(DEVICE) && (!binding || r.client !== DEVICE + binding.pin)) return null;
  if (r) await run(app.db, "update api_tokens set last_used_at = ? where token_hash = ?", now(), hash);
  return r?.user_id ?? null;
}

export async function userName(app: App, userId: string | null | undefined) {
  if (!userId || userId === OWNER) return "本人";
  return (await findUser(app, userId))?.name ?? userId;
}
/**
 * A person as someone else reads the name: the owner by their own name (“本人” is the owner's word for
 * themselves). An owner who never set one in omem goes by the name of their Feishu login, else “主人”.
 */
export async function nameForOthers(app: App, userId: string | null | undefined, knownName?: string) {
  if (userId && userId !== OWNER) return knownName ?? await userName(app, userId);
  const n = (await findUser(app, OWNER))?.name?.trim();
  if (n && n !== "本人") return n;
  return (await one<{ value: string }>(app.db, "select value from kv where key = 'owner_lark_name'"))?.value || "主人";
}
/** Who an item waits for, as shown: `user:<id>` by the person's name, anything else as it was written. */
export const waitingName = async <T extends string | null>(app: App, waitingOn: T): Promise<T | string> =>
  waitingOn?.startsWith("user:") ? await nameForOthers(app, waitingOn.slice(5)) : waitingOn;
/**
 * Host wording as someone other than the owner reads it. The host's own texts call the owner “本人”;
 * only for texts the host wrote (a refusal, a status line), never for what a person or a model wrote,
 * where the word may mean anyone.
 */
export async function wordingForOthers(app: App, text: string) {
  return text.includes("本人") ? text.replaceAll("本人", await nameForOthers(app, OWNER)) : text;
}
/** The owner's name as their lark-cli login knows it (channels/lark-auth.ts, at start): `nameForOthers` falls back to it. */
export async function noteOwnerLarkName(app: App, name: string | null | undefined) {
  const n = name?.trim();
  if (n) await run(app.db, "insert into kv(key,value) values('owner_lark_name', ?) on conflict(key) do update set value = excluded.value", n.slice(0, 80));
}
