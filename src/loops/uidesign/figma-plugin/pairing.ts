/**
 * Pairing omem's Figma plugin with a person (docs/v2/loops/ui-design.md §9.3): on the account page a person
 * makes a short code, pastes it into the plugin, and the plugin trades it for a token of its own. Only
 * hashes are kept (table `uidesign_figma_plugins`): a code lives ten minutes and is good once; a token
 * stands for that person until it is revoked. The plugin's channel (channel.ts) accepts these tokens
 * and nothing else: no login cookie, no API token.
 */
import { randomBytes, randomInt } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { HttpError, newId, now, sha256 } from "../../../core/util.ts";

export const CODE_MINUTES = 10;
/** Pairings (and open codes) one person may have at once. */
const MAX_PER_USER = 20;
export const TOKEN_PREFIX = "ofp_";
/** Letters that do not read as one another (no 0/O, 1/I/L). */
const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export type FigmaPairing = {
  id: string;
  label: string;
  createdAt: string;
  pairedAt: string | null;
  lastSeenAt: string | null;
  fileKey: string | null;
  fileName: string | null;
  page: string | null;
  version: string | null;
};
type Row = {
  id: string; user_id: string; label: string; created_at: string; paired_at: string | null; last_seen_at: string | null;
  file_key: string | null; file_name: string | null; page_name: string | null; version: string | null;
};
const view = (r: Row): FigmaPairing => ({
  id: r.id, label: r.label, createdAt: r.created_at, pairedAt: r.paired_at, lastSeenAt: r.last_seen_at,
  fileKey: r.file_key, fileName: r.file_name, page: r.page_name, version: r.version,
});

/** A code as people read and type it: `ABCD-EFGH`; dashes, spaces and case do not matter. */
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** A new code for this person (the account page shows it once). Earlier codes they did not use yet are dropped. */
export async function createPairingCode(app: App, userId: string, label = ""): Promise<{ code: string; expiresAt: string }> {
  await run(app.db, "delete from uidesign_figma_plugins where user_id = ? and token_hash is null", userId);
  const count = (await one<{ n: number }>(app.db, "select count(*) n from uidesign_figma_plugins where user_id = ? and revoked_at is null", userId))?.n ?? 0;
  if (count >= MAX_PER_USER) throw new HttpError(409, `已经配对了 ${count} 个插件：先在账号页作废不用的，再生成配对码`);
  let raw = "";
  for (let i = 0; i < 8; i++) raw += CODE_LETTERS[randomInt(CODE_LETTERS.length)];
  const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString();
  await run(app.db, "insert into uidesign_figma_plugins(id,user_id,code_hash,code_expires_at,label,created_at) values(?,?,?,?,?,?)",
    newId("fpl"), userId, sha256(raw), expiresAt, label.trim().slice(0, 80), now());
  return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
}

/** The plugin trades a code for its token. A code is good once, for ten minutes. */
export async function redeemPairingCode(app: App, code: string): Promise<{ token: string; pairingId: string; userId: string }> {
  const raw = normalizeCode(code);
  const row = raw.length === 8 ? await one<{ id: string; user_id: string; code_expires_at: string }>(app.db,
    "select id, user_id, code_expires_at from uidesign_figma_plugins where code_hash = ? and token_hash is null and revoked_at is null", sha256(raw)) : undefined;
  if (!row) throw new HttpError(401, "配对码不对或已经用过：在 omem 的账号页重新生成一个");
  if (row.code_expires_at < now()) {
    await run(app.db, "delete from uidesign_figma_plugins where id = ?", row.id);
    throw new HttpError(401, `配对码已过期（${CODE_MINUTES} 分钟内有效）：在 omem 的账号页重新生成一个`);
  }
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  await run(app.db, "update uidesign_figma_plugins set token_hash = ?, code_hash = null, code_expires_at = null, paired_at = ?, last_seen_at = ? where id = ?",
    sha256(token), now(), now(), row.id);
  return { token, pairingId: row.id, userId: row.user_id };
}

/** Whose plugin a token is: `{ pairingId, userId }`, or null (unknown, revoked, or a disabled person). */
export async function pairingForToken(app: App, token: string | undefined): Promise<{ pairingId: string; userId: string } | null> {
  if (!token?.startsWith(TOKEN_PREFIX)) return null;
  const row = await one<{ id: string; user_id: string; status: string | null; disabled_at: string | null }>(app.db,
    "select p.id, p.user_id, u.status, u.disabled_at from uidesign_figma_plugins p join users u on u.id = p.user_id where p.token_hash = ? and p.revoked_at is null", sha256(token));
  if (!row || row.disabled_at || row.status !== "active") return null;
  return { pairingId: row.id, userId: row.user_id };
}

/** What the plugin said about itself last (the account page shows it). */
export async function notePairingSeen(app: App, pairingId: string, info: { fileKey?: string | null; fileName?: string; page?: string; version?: string }) {
  await run(app.db, "update uidesign_figma_plugins set last_seen_at = ?, file_key = coalesce(?, file_key), file_name = coalesce(?, file_name), page_name = coalesce(?, page_name), version = coalesce(?, version) where id = ?",
    now(), info.fileKey ?? null, info.fileName ?? null, info.page ?? null, info.version ?? null, pairingId);
}

/** The person's paired plugins, newest first. */
export async function listPairings(app: App, userId: string): Promise<FigmaPairing[]> {
  return (await all<Row>(app.db, `select id, user_id, label, created_at, paired_at, last_seen_at, file_key, file_name, page_name, version from uidesign_figma_plugins
    where user_id = ? and token_hash is not null and revoked_at is null order by coalesce(last_seen_at, paired_at) desc limit 50`, userId)).map(view);
}

/** Revoke one of the person's pairings: its token stops working at once. */
export async function revokePairing(app: App, userId: string, id: string) {
  return withinTx(app.db, async () => {
    const row = await one<{ id: string }>(app.db, "select id from uidesign_figma_plugins where id = ? and user_id = ? and revoked_at is null", id, userId);
    if (!row) throw new HttpError(404, "没有这个配对");
    await run(app.db, "update uidesign_figma_plugins set revoked_at = ?, token_hash = null where id = ?", now(), id);
    return { ok: true };
  });
}
