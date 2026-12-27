import { openSqliteFile, one, all, run } from "../../core/db.ts";
import { exec } from "../db/sync.ts";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { newId, now, sha256 } from "../../core/util.ts";
import { markSecretsChanged } from "../base/secret-revision.ts";

/**
 * Connections and their tokens (docs/v2/kernel/multi-user.md, “令牌保管”): who connected which platform,
 * with what scopes, and the tokens — encrypted with AES-256-GCM under `secrets/vault.key`. Both live
 * in `secrets/vault.db`, outside the main database: they never go into a snapshot or a pull, so a
 * connection exists only on the machine where it was made, and only that machine acts with it.
 */
export type ConnectionStatus = "active" | "expired" | "error";
export type Connection = {
  id: string;
  userId: string;
  provider: string;
  accountId: string;
  accountName: string;
  scopes: string[];
  status: ConnectionStatus;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};
export type Secrets = { accessToken: string; refreshToken: string | null };

const handles = new Map<string, DatabaseSync>();

function keyOf(home: string) {
  const dir = join(home, "secrets");
  const file = join(dir, "vault.key");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(32).toString("base64"), { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {}
  }
  const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  if (key.length !== 32) throw new Error("secrets/vault.key 不是 32 字节的密钥");
  return key;
}

function db(app: App) {
  let d = handles.get(app.home);
  if (d) return d;
  mkdirSync(join(app.home, "secrets"), { recursive: true, mode: 0o700 });
  const file = join(app.home, "secrets", "vault.db");
  d = openSqliteFile(file);
  try {
    chmodSync(file, 0o600);
  } catch {}
  exec(d, `pragma journal_mode = wal; pragma busy_timeout = 5000;
    create table if not exists connections (
      id text primary key,
      user_id text not null,
      provider text not null,
      account_id text not null,
      account_name text not null default '',
      scopes text not null default '[]',
      status text not null default 'active',
      expires_at text,
      refresh_expires_at text,
      last_error text,
      secret text not null,
      created_at text not null,
      updated_at text not null,
      unique (user_id, provider)
    );`);
  handles.set(app.home, d);
  return d;
}

/** Tests: close the vault of a data directory. */
export function closeVault(home: string) {
  handles.get(home)?.close();
  handles.delete(home);
}

// 有的平台没有返回账号编号。仅在重新授权时更换分页标记，刷新令牌不影响订阅进度。
type StoredSecrets = Secrets & { watchGrant?: string };
const anonymous = (accountId: string) => !accountId || accountId === "default";
const tokens = ({ accessToken, refreshToken }: StoredSecrets): Secrets => ({ accessToken, refreshToken });

function seal(app: App, s: StoredSecrets) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(app.home), iv);
  const body = Buffer.concat([c.update(JSON.stringify(s), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
}
function open(app: App, sealed: string): StoredSecrets {
  const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64"));
  const d = createDecipheriv("aes-256-gcm", keyOf(app.home), iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(body), d.final()]).toString("utf8"));
}

type Row = { id: string; user_id: string; provider: string; account_id: string; account_name: string; scopes: string; status: string; expires_at: string | null; refresh_expires_at: string | null; last_error: string | null; secret: string; created_at: string; updated_at: string };
const toConnection = (r: Row): Connection => ({
  id: r.id,
  userId: r.user_id,
  provider: r.provider,
  accountId: r.account_id,
  accountName: r.account_name,
  scopes: JSON.parse(r.scopes),
  status: r.status as ConnectionStatus,
  expiresAt: r.expires_at,
  refreshExpiresAt: r.refresh_expires_at,
  lastError: r.last_error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function findConnection(app: App, userId: string, provider: string): Promise<Connection | null> {
  const r = await one(db(app), "select * from connections where user_id = ? and provider = ?", userId, provider) as Row | undefined;
  return r ? toConnection(r) : null;
}
export async function getConnection(app: App, id: string): Promise<Connection | null> {
  const r = await one(db(app), "select * from connections where id = ?", id) as Row | undefined;
  return r ? toConnection(r) : null;
}
export async function listConnections(app: App, userId?: string): Promise<Connection[]> {
  const rows = (userId ? await all(db(app), "select * from connections where user_id = ? order by created_at", userId) : await all(db(app), "select * from connections order by created_at")) as Row[];
  return rows.map(toConnection);
}
export async function connectionSecrets(app: App, id: string): Promise<Secrets | null> {
  const r = await one(db(app), "select secret from connections where id = ?", id) as { secret: string } | undefined;
  return r ? tokens(open(app, r.secret)) : null;
}

/** 只供宿主绑定同步进度。旧授权没有分页标记时继续认原连接，下一次重新授权才换。 */
export async function watchAccount(app: App, userId: string, provider: string) {
  const row = await one<Row>(db(app), "select * from connections where user_id = ? and provider = ?", userId, provider);
  if (!row) return null;
  const grant = anonymous(row.account_id) ? open(app, row.secret).watchGrant : undefined;
  return { key: sha256(JSON.stringify([row.id, row.account_id, grant])), active: row.status === "active" };
}

/** Secret values for outbound telemetry redaction, read together without per-connection queries. */
export async function telemetrySecrets(app: App): Promise<Secrets[]> {
  if (!existsSync(join(app.home, "secrets", "vault.db"))) return [];
  const rows = await all(db(app), "select secret from connections limit 20001") as { secret: string }[];
  if (rows.length > 20000) throw new Error("连接密钥超过上报遮盖上限");
  return rows.map(row => tokens(open(app, row.secret)));
}

const at = (seconds: number | undefined) => (seconds ? new Date(Date.now() + seconds * 1000).toISOString() : null);

/** One connection per person and provider: a new authorization replaces the tokens and adds its scopes. */
export async function storeConnection(
  app: App,
  input: { userId: string; provider: string; accountId: string; accountName: string; scopes: string[]; accessToken: string; refreshToken?: string | null; expiresIn?: number; refreshExpiresIn?: number },
): Promise<Connection> {
  const old = await findConnection(app, input.userId, input.provider);
  const keepRefresh = !input.refreshToken && old && old.accountId === input.accountId ? (await connectionSecrets(app, old.id))?.refreshToken ?? null : null;
  const secret = seal(app, { accessToken: input.accessToken, refreshToken: input.refreshToken ?? keepRefresh, watchGrant: anonymous(input.accountId) ? newId("wg") : undefined });
  const scopes = [...new Set([...(old && old.accountId === input.accountId ? old.scopes : []), ...input.scopes])].sort();
  const t = now();
  const refreshExpires = input.refreshToken ? at(input.refreshExpiresIn) : keepRefresh ? old!.refreshExpiresAt : null;
  await run(db(app), `insert into connections(id,user_id,provider,account_id,account_name,scopes,status,expires_at,refresh_expires_at,last_error,secret,created_at,updated_at) values(?,?,?,?,?,?,'active',?,?,null,?,?,?)
       on conflict(user_id, provider) do update set account_id = excluded.account_id, account_name = excluded.account_name, scopes = excluded.scopes, status = 'active',
         expires_at = excluded.expires_at, refresh_expires_at = excluded.refresh_expires_at, last_error = null, secret = excluded.secret, updated_at = excluded.updated_at`, old?.id ?? newId("cn"), input.userId, input.provider, input.accountId, input.accountName, JSON.stringify(scopes), at(input.expiresIn), refreshExpires, secret, old?.createdAt ?? t, t);
  markSecretsChanged(app.home);
  return (await findConnection(app, input.userId, input.provider))!;
}

type Renewal = { accessToken: string; refreshToken?: string | null; expiresIn?: number; refreshExpiresIn?: number; scope?: string };

/** 等平台续期时用户可能已重新授权。连接 id 不会变，成功和拒绝都只能写回原来那份授权。 */
export async function refreshAuthorization(app: App, id: string) {
  const row = await one<Row>(db(app), "select * from connections where id = ?", id);
  if (!row) return null;
  const old = open(app, row.secret);
  return {
    refreshToken: old.refreshToken,
    async replace(t: Renewal) {
      const secret = seal(app, { accessToken: t.accessToken, refreshToken: t.refreshToken ?? old.refreshToken, watchGrant: old.watchGrant });
      const scopes = t.scope ? JSON.stringify([...new Set([...toConnection(row).scopes, ...t.scope.split(/\s+/).filter(Boolean)])].sort()) : null;
      const result = await run(db(app), `update connections set secret = ?, expires_at = ?, refresh_expires_at = coalesce(?, refresh_expires_at),
        scopes = coalesce(?, scopes), status = 'active', last_error = null, updated_at = ? where id = ? and secret = ?`,
        secret, at(t.expiresIn), t.refreshToken ? at(t.refreshExpiresIn) : null, scopes, now(), id, row.secret);
      if (result.changes) markSecretsChanged(app.home);
      return result.changes > 0;
    },
    async expire(why: string) {
      const result = await run(db(app), "update connections set status = 'expired', last_error = ?, updated_at = ? where id = ? and secret = ? and status <> 'expired'",
        why.slice(0, 500), now(), id, row.secret);
      return result.changes > 0;
    },
  };
}

export async function replaceTokens(app: App, id: string, t: Renewal) {
  await (await refreshAuthorization(app, id))?.replace(t);
}

/** The access token was turned down before its time: the next use refreshes it (connections.ts). */
export async function expireAccessToken(app: App, id: string) {
  await run(db(app), "update connections set expires_at = ?, updated_at = ? where id = ?", now(), now(), id);
}

export async function markConnection(app: App, id: string, status: ConnectionStatus, error: string | null) {
  await run(db(app), "update connections set status = ?, last_error = ?, updated_at = ? where id = ?", status, error?.slice(0, 500) ?? null, now(), id);
}
export async function deleteConnection(app: App, id: string) {
  const deleted = Number((await run(db(app), "delete from connections where id = ?", id)).changes) > 0;
  if (deleted) markSecretsChanged(app.home);
  return deleted;
}
