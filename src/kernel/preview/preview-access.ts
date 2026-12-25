import { createHmac, randomBytes } from "node:crypto";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { accessibleSpaces, activeUser, findUser, OWNER } from "../../core/users.ts";
import { HttpError, now, sameSecret, sha256 } from "../../core/util.ts";
import type { PreviewViewer } from "./preview-hooks.ts";
import { directRange, getPreview, previewBasePath, previewRecord, previewSpace, usesPreviewBase, type PreviewView } from "./previews.ts";

/**
 * Who may open a preview on the preview port (docs/v2/loops/coding/preview.md, “给别人看”), and the
 * credentials for it. Nothing here is an omem login: the preview port never sees one.
 *
 * - **ticket**: a person logged in to omem who may see the preview's space asks for one (60 s, used
 *   once); the preview port turns it into a cookie that only `/pv/<id>/` gets.
 * - **key link** (`?k=`): for someone without an account. Made by someone who may see the preview,
 *   valid for that one preview, until it expires or is revoked. Only its hash is stored.
 * - **cookie**: signed (HMAC, the secret in kv), names the preview and the person or key. Each request
 *   checks again that the person still sees the space and the key still holds.
 */

const COOKIE_PREFIX = "omem_pv_";
export const previewCookieName = (id: string) => `${COOKIE_PREFIX}${id}`;
const COOKIE_HOURS = 12;
const TICKET_MS = 60_000;

type Ticket = { preview: string; userId: string; until: number };
const tickets = new WeakMap<App, Map<string, Ticket>>();

/** May this person see the preview: the owner, or someone who may read its space. */
export async function canViewPreview(app: App, userId: string, id: string): Promise<boolean> {
  const space = await previewSpace(app, id);
  if (!space) return false;
  if (userId === OWNER) return true;
  if (!activeUser(await findUser(app, userId))) return false;
  const spaces = await accessibleSpaces(app, userId);
  return spaces === null || spaces.includes(space);
}

export async function requireViewPreview(app: App, userId: string, id: string) {
  if (!await previewSpace(app, id)) throw new HttpError(404, "没有这个预览");
  if (!await canViewPreview(app, userId, id)) throw new HttpError(403, "你看不了这个预览所在的空间");
}

/**
 * The address in front of `/pv/<id>/` that others open: `preview.url`, else this scheme-less host
 * on `preview.port` (`preview.host`, else the host name the omem page was reached by). Null when off.
 */
export function previewOrigin(app: App, reqHost?: string): string | null {
  const c = app.config.preview;
  if (!c?.port) return null;
  if (c.url) return c.url.replace(/\/+$/, "");
  return `http://${previewHost(app, reqHost)}:${c.port}`;
}

/**
 * The host name in links to previews: `preview.host`, else the one in `reqHost` (a `Host` header, its
 * port taken off), else localhost. Only host-name characters pass (it is written into pages).
 */
export function previewHost(app: App, reqHost?: string): string {
  const raw = (reqHost ?? "").split(",")[0].trim();
  const fromReq = raw.startsWith("[") ? (/^\[[0-9a-fA-F:.]+\]/.exec(raw)?.[0] ?? "") : raw.replace(/:\d+$/, "");
  const host = app.config.preview?.host ?? (/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:.]+\]$/.test(fromReq) ? fromReq : "");
  return host || "localhost";
}

/** A preview's own port (`preview.ports`): plain http on the host the links name. */
export const directOrigin = (app: App, port: number, reqHost?: string) => `http://${previewHost(app, reqHost)}:${port}`;

/** `url` is `origin` + `base` (the preview's root there: `/pv/<id>/` or `/`) when there is one. */
export type PreviewShare = { url: string | null; reason: string | null; via: "path" | "direct" | null; origin?: string; base?: string };

/**
 * The address others open preview `id` at (no ticket or key in it), or why there is none: by path on
 * the preview port when its command sets the base path, else on its own port (`preview.ports`). Null
 * when neither way is on (previews are the owner's alone, as before).
 */
export async function previewShare(app: App, id: string, reqHost?: string): Promise<PreviewShare | null> {
  const origin = previewOrigin(app, reqHost);
  const range = directRange(app);
  if (!origin && !range) return null;
  const r = await previewRecord(app, id);
  if (!r) return { url: null, reason: "没有这个预览", via: null };
  if (r.base && origin) return { url: `${origin}${r.base}`, reason: null, via: "path", origin, base: r.base };
  let live: PreviewView | null = null;
  try {
    live = getPreview(id, 0);
  } catch {}
  if (r.direct_port && range) {
    const at = directOrigin(app, r.direct_port, reqHost);
    return { url: `${at}/`, reason: live?.direct?.reason ?? null, via: "direct", origin: at, base: "/" };
  }
  if (live?.direct?.reason) return { url: null, reason: live.direct.reason, via: null };
  if (range) return { url: null, reason: "这个预览是在开直通端口（preview.ports）之前开的，重新开一次就能经链接打开", via: null };
  if (live && !usesPreviewBase(live.command)) return { url: null, reason: "预览命令没有用 OMEM_PREVIEW_BASE 设开发服务的基础路径，不能经链接打开；开发服务认不了基础路径时，在设置里开直通端口（preview.ports）", via: null };
  return { url: null, reason: "这个预览是在配置预览端口之前开的，重新开一次就能经链接打开", via: null };
}

export async function issueTicket(app: App, id: string, userId: string): Promise<string> {
  await requireViewPreview(app, userId, id);
  let issued = tickets.get(app);
  if (!issued) tickets.set(app, (issued = new Map()));
  const t = Date.now();
  for (const [k, v] of issued) if (v.until < t) issued.delete(k);
  const ticket = randomBytes(24).toString("base64url");
  issued.set(ticket, { preview: id, userId, until: t + TICKET_MS });
  return ticket;
}

/** The person a ticket was issued to, once: a second use, another preview or a late one gets null. */
export function useTicket(app: App, id: string, ticket: string): string | null {
  const issued = tickets.get(app);
  const t = issued?.get(ticket);
  if (!t) return null;
  issued!.delete(ticket);
  return t.preview === id && t.until >= Date.now() ? t.userId : null;
}

// ---- key links ----------------------------------------------------------------------------------

export type PreviewKeyView = { id: string; preview: string; label: string; createdBy: string; createdAt: string; expiresAt: string; revokedAt: string | null; active: boolean };
type KeyRow = { id: string; preview_id: string; key_hash: string; label: string; created_by: string; created_at: string; expires_at: string; revoked_at: string | null };
const keyView = (r: KeyRow): PreviewKeyView => ({
  id: r.id, preview: r.preview_id, label: r.label, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at, revokedAt: r.revoked_at,
  active: !r.revoked_at && r.expires_at > now(),
});

export async function listPreviewKeys(app: App, id: string): Promise<PreviewKeyView[]> {
  return (await all<KeyRow>(app.db, "select * from preview_keys where preview_id = ? order by created_at desc limit 200", id)).map(keyView);
}

/** A key link for one preview; the key itself is returned only now. `hours`: 1 h to 30 days, 3 days unless given. */
export async function createPreviewKey(app: App, id: string, userId: string, input: { hours?: number; label?: string } = {}): Promise<PreviewKeyView & { key: string }> {
  await requireViewPreview(app, userId, id);
  if (!await previewRecord(app, id)) throw new HttpError(404, "没有这个预览");
  const hours = Math.min(30 * 24, Math.max(1, input.hours ?? 72));
  const key = randomBytes(24).toString("base64url");
  const row: KeyRow = {
    id: `pk${randomBytes(6).toString("hex")}`, preview_id: id, key_hash: sha256(key), label: (input.label ?? "").slice(0, 80),
    created_by: userId, created_at: now(), expires_at: new Date(Date.now() + hours * 3600_000).toISOString(), revoked_at: null,
  };
  await run(app.db, "insert into preview_keys(id, preview_id, key_hash, label, created_by, created_at, expires_at) values(?,?,?,?,?,?,?)",
    row.id, row.preview_id, row.key_hash, row.label, row.created_by, row.created_at, row.expires_at);
  return { ...keyView(row), key };
}

/** Revoked by whoever made it, or the owner. Cookies made from it stop working at their next request. */
export async function revokePreviewKey(app: App, id: string, keyId: string, userId: string): Promise<PreviewKeyView> {
  const r = await one<KeyRow>(app.db, "select * from preview_keys where id = ? and preview_id = ?", keyId, id);
  if (!r) throw new HttpError(404, "没有这个链接");
  if (userId !== OWNER && r.created_by !== userId) throw new HttpError(403, "只有生成这个链接的人或本人能作废它");
  if (!r.revoked_at) await run(app.db, "update preview_keys set revoked_at = ?, revoked_by = ? where id = ?", (r.revoked_at = now()), userId, keyId);
  forgetPreviewChecks(app);
  return keyView(r);
}

/** The key's id when `key` opens this preview now. */
export async function useKey(app: App, id: string, key: string): Promise<string | null> {
  if (!key || key.length > 100) return null;
  const r = await one<KeyRow>(app.db, "select * from preview_keys where key_hash = ?", sha256(key));
  return r && r.preview_id === id && !r.revoked_at && r.expires_at > now() ? r.id : null;
}

const keyHolds = async (app: App, id: string, keyId: string) => {
  const r = await one<{ preview_id: string; expires_at: string; revoked_at: string | null }>(app.db, "select preview_id, expires_at, revoked_at from preview_keys where id = ?", keyId);
  return !!r && r.preview_id === id && !r.revoked_at && r.expires_at > now();
};

// ---- the cookie ---------------------------------------------------------------------------------

const SECRET_KEY = "preview-cookie-secret";
const secrets = new WeakMap<App, string>();
/** Kept in kv so cookies outlive a restart (a key-link viewer has no key in the address any more). */
async function secret(app: App): Promise<string> {
  const cached = secrets.get(app);
  if (cached) return cached;
  const stored = async () => (await one<{ value: string }>(app.db, "select value from kv where key = ?", SECRET_KEY))?.value;
  let value = await stored();
  if (!value) {
    // Two pages opened at once may both find none: the one that is written counts for both.
    await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do nothing", SECRET_KEY, randomBytes(32).toString("base64url"));
    value = (await stored())!;
  }
  secrets.set(app, value);
  return value;
}
const sign = async (app: App, body: string) => createHmac("sha256", await secret(app)).update(body).digest("base64url");

type Claim = { p: string; u?: string; k?: string; e: number };

/**
 * `Set-Cookie` for this preview only: HttpOnly, SameSite=Lax, Secure when served over https. `path`: the
 * preview's path on the preview port; `/` on its own port, where only its name (with the preview's id)
 * tells it from another preview's (cookies do not tell ports apart).
 */
export async function previewCookie(app: App, id: string, viewer: PreviewViewer, secure: boolean, path = previewBasePath(id)): Promise<string> {
  const claim: Claim = { p: id, ...("userId" in viewer ? { u: viewer.userId } : { k: viewer.keyId }), e: Date.now() + COOKIE_HOURS * 3600_000 };
  const body = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${previewCookieName(id)}=${body}.${await sign(app, body)}; Path=${path}; Max-Age=${COOKIE_HOURS * 3600}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Recent answers, so a page's dozens of asset requests do not each ask the database. */
const recent = new WeakMap<App, Map<string, { ok: boolean; at: number }>>();
const RECHECK_MS = 5_000;

/** Who the cookie stands for, when it is this preview's, unforged, unexpired and its holder may still open it. */
export async function viewerFromCookie(app: App, id: string, value: string | undefined): Promise<PreviewViewer | null> {
  if (!value) return null;
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = value.slice(0, dot);
  if (!sameSecret(value.slice(dot + 1), await sign(app, body))) return null;
  let c: Claim;
  try {
    c = JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
  if (c.p !== id || !(c.e > Date.now())) return null;
  const viewer: PreviewViewer | null = c.u ? { userId: c.u } : c.k ? { keyId: c.k } : null;
  if (!viewer) return null;
  let cache = recent.get(app);
  if (!cache) recent.set(app, (cache = new Map()));
  const at = `${id}|${c.u ?? ""}|${c.k ?? ""}`;
  const hit = cache.get(at);
  if (hit && Date.now() - hit.at < RECHECK_MS) return hit.ok ? viewer : null;
  const ok = "userId" in viewer ? await canViewPreview(app, viewer.userId, id) : await keyHolds(app, id, viewer.keyId);
  if (cache.size > 2000) cache.clear();
  cache.set(at, { ok, at: Date.now() });
  return ok ? viewer : null;
}

/** Forget the recent answers (a key was revoked, a member lost a space): the next request asks again. */
export function forgetPreviewChecks(app: App) {
  recent.get(app)?.clear();
}
