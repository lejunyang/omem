import type { IncomingMessage } from "node:http";

/**
 * Checks for requests that are trusted because they come from this machine (no token configured).
 *
 * A web page the owner opens elsewhere can still reach 127.0.0.1: a form or an image posts to it
 * (CSRF), a WebSocket opens to it (no CORS for upgrades), or its own host name is pointed at
 * 127.0.0.1 (DNS rebinding) so the browser treats omem as that site. Loopback trust therefore
 * needs a loopback `Host` and, when the browser sends one, an `Origin` of the same host.
 */
const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|[a-z0-9-]+\.localhost)(:\d+)?$/i;

export const loopbackIp = (ip: string) => /^(127\.|::1$|::ffff:127\.)/.test(ip);

function header(req: Pick<IncomingMessage, "headers">, name: string) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The preview port (server/preview-open.ts) serves pages agents wrote, on the same host as omem or a
 * sibling one: the same site, so the browser sends omem's SameSite=Lax login cookie along with what
 * they ask of omem, and a loopback origin would pass the loopback check below. Its origin is never
 * omem's own, and (while it listens) a same-site request that is not a navigation gets no login.
 */
let preview: { port: number | null; origin: string | null } = { port: null, origin: null };
export function notePreviewListener(port: number | null, url?: string) {
  let origin: string | null = null;
  try {
    origin = url ? new URL(url).origin : null;
  } catch {}
  preview = { port, origin };
}
/**
 * The previews' own ports (`preview.ports`, server/preview-direct.ts): pages agents wrote, each on its
 * own port of the same host. Treated like the preview port, the whole range while it is configured.
 */
let direct: { from: number; to: number } | null = null;
export function noteDirectPorts(range: { from: number; to: number } | null) {
  direct = range;
}
function fromPreview(o: URL) {
  const port = Number(o.port || (o.protocol === "https:" ? 443 : 80));
  if (direct && o.protocol === "http:" && port >= direct.from && port <= direct.to) return true;
  if (preview.origin) return o.origin === preview.origin;
  return preview.port !== null && port === preview.port;
}
/**
 * A request a page on a sibling origin of the same site made (fetch, an image, a form), not a
 * navigation, while the preview port or the previews' own ports listen: such a page is a preview's,
 * never omem's own (omem's page asks its own origin). Sec-Fetch-* cannot be set by the page's script.
 */
export function previewSibling(req: Pick<IncomingMessage, "headers">) {
  if (preview.port === null && direct === null) return false;
  return header(req, "sec-fetch-site") === "same-site" && header(req, "sec-fetch-mode") !== "navigate";
}

/** The browser's Origin, when present, names the host the request went to. */
export function sameOrigin(req: Pick<IncomingMessage, "headers">) {
  const origin = header(req, "origin");
  if (!origin || origin === "null") return !origin;
  try {
    const o = new URL(origin);
    if (fromPreview(o)) return false;
    const host = header(req, "x-forwarded-host") ?? header(req, "host") ?? "";
    // A dev server or `omem peer open` in front: both ends on this machine.
    return o.host === host || (LOOPBACK_HOST.test(o.host) && LOOPBACK_HOST.test(host));
  } catch {
    return false;
  }
}

/**
 * Came through a reverse proxy on this machine: the proxy connects from loopback for whoever is outside.
 * `omem peer open` and the dev server only add X-Forwarded-Host, so they are not counted.
 */
export const viaProxy = (req: Pick<IncomingMessage, "headers">) => !!(header(req, "x-forwarded-for") || header(req, "forwarded") || header(req, "x-real-ip"));

/**
 * Loopback trust: from this machine, addressed by a loopback name, not sent by another site. With
 * logging in on (`auth.enabled`, `refuseProxied`), a request a reverse proxy forwarded is not this machine.
 */
export function trustedLocal(req: Pick<IncomingMessage, "headers">, ip: string, opts: { refuseProxied?: boolean } = {}) {
  if (opts.refuseProxied && viaProxy(req)) return false;
  if (previewSibling(req)) return false;
  return loopbackIp(ip) && LOOPBACK_HOST.test(header(req, "host") ?? "") && sameOrigin(req);
}
