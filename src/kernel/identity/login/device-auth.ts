import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { now, sha256 } from "../../../core/util.ts";

// api_tokens keeps the existing per-account grants, revocation UI and stable work-pair IDs.
// A device grant is never a bearer credential. It also requires the TLS peer that redeemed it.
export const DEVICE = "omem2:";
const INVITATION = DEVICE + "invite";
const LIFETIME = 10 * 60_000;
const cutoff = () => new Date(Date.now() - LIFETIME).toISOString();
export const validPin = (pin: unknown): pin is string => typeof pin === "string" && /^[a-f0-9]{64}$/.test(pin);

export async function deviceInvitation(app: App, user: string, label: string) {
  const secret = randomBytes(32).toString("base64url");
  await run(app.db, "delete from api_tokens where client = ? and created_at <= ?", INVITATION, cutoff());
  await run(app.db, "insert into api_tokens(token_hash, user_id, label, created_at, client) values(?,?,?,?,?)", sha256(secret), user, label, now(), INVITATION);
  return { secret, expires: Date.now() + LIFETIME };
}

/** Keep the pairing ID (and work permissions) when upgrading the same device. The old
 * bearer alone then stops working. Only the public 16-character ID goes into the handshake.
 */
export async function redeemDevice(app: App, secret: string, pin: string, previous?: string) {
  if (!validPin(pin) || !/^[\w-]{43}$/.test(secret)) return null;
  return withinTx(app.db, async () => {
    const hash = sha256(secret);
    const invitation = await one<{ user_id: string; label: string }>(app.db,
      `select t.user_id, t.label from api_tokens t join users u on u.id = t.user_id
       where t.token_hash = ? and t.client = ? and t.created_at > ? and u.disabled_at is null and u.status = 'active'`,
      hash, INVITATION, cutoff());
    if (!invitation) return null;
    // Exactly one claimant can consume the invitation, including across server processes.
    if (!(await run(app.db, "delete from api_tokens where token_hash = ? and client = ? and created_at > ?", hash, INVITATION, cutoff())).changes) return null;
    if (previous) {
      const scope = invitation.label.startsWith("peer:") ? "peer:%" : "fed:%";
      const grants = await all<{ token_hash: string }>(app.db,
        "select token_hash from api_tokens where user_id = ? and label like ? and (client = '' or client = ?)",
        invitation.user_id, scope, DEVICE + pin);
      const matching = grants.filter(g => g.token_hash.slice(0, 16) === previous);
      if (matching.length === 1 && (await run(app.db, "update api_tokens set client = ?, label = ? where token_hash = ? and (client = '' or client = ?)",
        DEVICE + pin, invitation.label, matching[0].token_hash, DEVICE + pin)).changes) return "BOUND " + matching[0].token_hash;
    }
    const handle = "om_" + randomBytes(24).toString("base64url");
    await run(app.db, "insert into api_tokens(token_hash,user_id,label,created_at,client) values(?,?,?,?,?)",
      sha256(handle), invitation.user_id, invitation.label, now(), DEVICE + pin);
    return handle;
  });
}

type Binding = { home: string; hash: string; pin: string; user: string; label: string };
const links = new Map<Duplex, Binding>();
export const deviceBinding = (socket?: object) => socket && links.get(socket as Duplex);
export const deviceGrant = (client: string) => client === INVITATION ? "pending" : client.startsWith(DEVICE) ? "paired" : "legacy";
export const expiredInvitation = (client: string, createdAt: string) => client === INVITATION && createdAt <= cutoff();

/** A CLI revocation in a different process also ends persistent sessions. */
export async function checkDeviceLinks(app: App) {
  const seen = new Set<string>();
  for (const binding of [...links.values()]) {
    if (binding.home !== app.home || seen.has(binding.hash)) continue;
    seen.add(binding.hash);
    if (!await one(app.db, `select 1 from api_tokens t join users u on u.id = t.user_id
      where t.token_hash = ? and t.client = ? and u.disabled_at is null and u.status = 'active'`,
      binding.hash, DEVICE + binding.pin)) disconnectDevices(app, { hash: binding.hash });
  }
}

/** Only called after the TLS handshake has proved possession of the peer's private key. */
export async function bindDevice(app: App, socket: Duplex, handle: string, pin: string) {
  if (!validPin(pin) || !/^om_[\w-]{32}$/.test(handle)) return false;
  const hash = sha256(handle);
  return withinTx(app.db, async () => {
    const row = await one<{ user_id: string; label: string }>(app.db,
      `select t.user_id, t.label from api_tokens t join users u on u.id = t.user_id
       where t.token_hash = ? and t.client = ? and u.disabled_at is null and u.status = 'active'`, hash, DEVICE + pin);
    if (!row || socket.destroyed) return false;
    links.set(socket, { home: app.home, hash, pin, user: row.user_id, label: row.label });
    socket.once("close", () => links.delete(socket));
    return true;
  });
}

export function disconnectDevices(app: App, where: { hash: string } | { user: string; label?: string }) {
  for (const [socket, b] of links) {
    if (b.home !== app.home) continue;
    if ("hash" in where ? where.hash !== b.hash : b.user !== where.user || (where.label !== undefined && b.label !== where.label)) continue;
    links.delete(socket);
    socket.destroy();
  }
}
