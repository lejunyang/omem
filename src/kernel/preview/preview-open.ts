import { dbTurn, dbEvent } from "../../core/db.ts";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { pipeline, Transform, type Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { cookies } from "../identity/login/sessions.ts";
import type { App } from "../../core/app.ts";
import { splice } from "../peers/peer-tunnel.ts";
import { answerByHook, hasHtmlHooks, htmlSnippets, insertAt, type PreviewHookRequest, type PreviewViewer } from "./preview-hooks.ts";
import { previewCookie, previewCookieName, previewHost, useKey, useTicket, viewerFromCookie, canViewPreview } from "./preview-access.ts";
import { previewRoute, previewSpace, resumePreview, type PreviewRoute } from "./previews.ts";
import { notePreviewListener } from "../http/origin.ts";
import { directReplacements, hostRewriter, isTextual, rewriteHosts } from "./preview-rewrite.ts";

/**
 * The preview port (`preview.port`, docs/v2/loops/coding/preview.md “给别人看”): `/pv/<id>/…` goes to the
 * dev server of preview `<id>`, HTTP and WebSocket (hot reload) alike. Nothing else is served here, no
 * `/api` at all: the page is code an agent wrote, and the browser sends it whatever cookies its host
 * has (ports do not separate cookies), so omem's own cookies and the authorization header are taken
 * off before the dev server sees the request, and the dev server's cookies are kept to the preview's path.
 *
 * Who may open it: a signed cookie for `/pv/<id>/` only, got from a one-time ticket (someone logged in
 * to omem who may see the preview's space) or a key link (`?k=`). A preview that stopped for being
 * idle starts again when such a person opens it; a waiting page shows meanwhile.
 *
 * The same handling serves a preview's own port (`preview.ports`, server/preview-direct.ts, `Mount`
 * `direct`): there `/` is the dev server's `/`, its other ports are under `/~<port>/`, the cookie is the
 * preview's by name (Path `/`), and text answers have the dev server's own addresses replaced.
 */

const PV = /^\/pv\/([A-Za-z0-9_-]{1,64})(\/[^?#]*)?(\?.*)?$/;
const SUB_PORT = /^\/~(\d{2,5})(?=\/|$)/;
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
const BODY_MAX = 2 * 1024 * 1024;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function page(res: ServerResponse, status: number, title: string, text: string, extra: OutgoingHttpHeaders = {}, refresh = false) {
  const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${refresh ? '<meta http-equiv="refresh" content="2">' : ""}<title>${esc(title)}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6f4;color:#222}main{max-width:420px;padding:32px 24px;text-align:center}p{color:#555}@media(prefers-color-scheme:dark){body{background:#161616;color:#eee}p{color:#aaa}}</style></head><body><main><h1 style="font-size:20px">${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`;
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", ...extra });
  res.end(body);
}

const isHttps = (app: App, req: IncomingMessage) =>
  !!(req.socket as TLSSocket).encrypted || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https" || !!app.config.preview?.url?.startsWith("https:");

/** The request's headers as the dev server gets them: no omem cookies, no authorization, its own host. */
export function upstreamHeaders(h: IncomingHttpHeaders, port: number, base: string, opts: { upgrade?: boolean; https?: boolean } = {}): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    const name = k.toLowerCase();
    if (name === "host" || name === "authorization" || name === "cookie" || name === "origin" || name.startsWith("x-forwarded-") || name === "forwarded") continue;
    if (HOP.has(name) && !(opts.upgrade && (name === "connection" || name === "upgrade"))) continue;
    out[name] = v;
  }
  // Dev servers refuse unknown host names (Vite's allowedHosts) and check a socket's origin: they see their own.
  out.host = `localhost:${port}`;
  if (h.origin) out.origin = `http://localhost:${port}`;
  const kept = String(h.cookie ?? "").split(";").map((c) => c.trim()).filter((c) => c && !/^omem/i.test(c.slice(0, Math.max(0, c.indexOf("=")))));
  if (kept.length) out.cookie = kept.join("; ");
  out["x-forwarded-proto"] = opts.https ? "https" : "http";
  const prefix = base.replace(/\/$/, "");
  if (prefix) out["x-forwarded-prefix"] = prefix;
  return out;
}

/**
 * A cookie the dev server sets stays under the preview's path and this host: `Path` goes under the
 * base, `Domain` is dropped. One named like omem's own is dropped.
 */
export function rewriteSetCookie(value: string, base: string): string | null {
  const parts = value.split(";").map((p) => p.trim());
  const name = parts[0].slice(0, Math.max(0, parts[0].indexOf("=")));
  if (!name || /^omem/i.test(name)) return null;
  let path = base;
  const attrs: string[] = [];
  for (const a of parts.slice(1)) {
    const [k, ...rest] = a.split("=");
    const key = k.trim().toLowerCase();
    if (key === "domain") continue;
    if (key === "path") {
      const v = rest.join("=").trim() || "/";
      path = v.startsWith(base) ? v : base + v.replace(/^\/+/, "");
      continue;
    }
    if (a) attrs.push(a);
  }
  return [parts[0], `Path=${path}`, ...attrs].join("; ");
}

/** A redirect stays on this preview: the dev server's own address becomes a path, a path outside the base goes under it. */
export function rewriteLocation(loc: string, base: string, ports: number[]): string {
  let path = loc;
  const m = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::(\d+))?(\/.*)?$/i.exec(loc);
  if (m && (!m[1] || ports.includes(Number(m[1])))) path = m[2] ?? "/";
  if (path.startsWith("/") && !path.startsWith("//") && !path.startsWith(base) && path !== base.replace(/\/$/, "")) path = base + path.slice(1);
  return path;
}

/**
 * The same on a preview's own port: the preview's addresses become this port's (`rewriteHosts`), and a
 * path from another of its ports (`prefix` `/~<port>/`) stays under that port's prefix.
 */
export function rewriteDirectLocation(loc: string, prefix: string, map: Map<number, string>): string {
  const out = rewriteHosts(loc, map);
  if (prefix !== "/" && out.startsWith("/") && !out.startsWith("//") && !out.startsWith(prefix)) return prefix + out.slice(1);
  return out;
}

function responseHeaders(h: IncomingHttpHeaders, m: Mounted): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP.has(k)) continue;
    if (k === "set-cookie") {
      const kept = (v as string[]).map((c) => rewriteSetCookie(c, m.cookieBase)).filter((c): c is string => !!c);
      if (kept.length) out[k] = kept;
    } else if (k === "location") out[k] = m.map ? rewriteDirectLocation(String(v), m.prefix, m.map) : rewriteLocation(String(v), m.route.base, m.route.ports);
    else out[k] = v;
  }
  return out;
}

/** Inserts `snippet` once, right after `<head>` (preview-hooks.ts insertAt), holding only the page's start. */
function injector(snippet: Buffer) {
  let held: Buffer[] = [];
  let done = false;
  const place = (t: Transform, final: boolean) => {
    const buf = Buffer.concat(held);
    const at = insertAt(buf, final);
    if (at === null) return;
    t.push(buf.subarray(0, at));
    t.push(snippet);
    t.push(buf.subarray(at));
    held = [];
    done = true;
  };
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      if (done) return cb(null, chunk);
      held.push(chunk);
      place(this, false);
      cb();
    },
    flush(cb) {
      if (!done && held.length) place(this, true);
      cb();
    },
  });
}

function decoder(encoding: string): Transform | null | "none" {
  if (!encoding || encoding === "identity") return "none";
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  return null;
}

/** The request body, read once (for a hook) and then given to the dev server as the same bytes. */
function bodyReader(req: IncomingMessage) {
  let read: Promise<Buffer> | null = null;
  return {
    get read() {
      return read;
    },
    body: () =>
      (read ??= new Promise<Buffer>((ok, fail) => {
        const parts: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
          size += c.length;
          if (size > BODY_MAX) return void (req.destroy(), fail(new Error("请求体超过 2 MB")));
          parts.push(c);
        });
        req.once("end", () => ok(Buffer.concat(parts)));
        req.once("error", fail);
      })),
  };
}

/**
 * Which listener a request came in on: the preview port (`/pv/<id>/…`, every preview that opens by
 * path) or one preview's own port (`preview.ports`, server/preview-direct.ts), where `/` is the dev
 * server's `/` and the preview's other ports sit under `/~<port>/`.
 */
export type Mount = { kind: "path" } | { kind: "direct"; id: string; port: number };

/**
 * `rest`: the path under the preview's root (`/…`); `root`: that root as the browser sees it (`/pv/<id>/`
 * or `/`); `prefix`: the root of the port asked (`/~<port>/` under it for another port); `upstream`: the
 * path and query the dev server gets.
 */
type Target = { id: string; rest: string; query: string; port?: number; root: string; prefix: string; upstream: string };
function parse(url: string, mount: Mount): Target | "slash" | null {
  if (mount.kind === "direct") {
    const q = url.indexOf("?");
    const path = (q < 0 ? url : url.slice(0, q)) || "/";
    const query = q < 0 ? "" : url.slice(q);
    if (!path.startsWith("/")) return null;
    const sub = SUB_PORT.exec(path);
    const port = sub ? Number(sub[1]) : undefined;
    const upstream = sub ? `${path.slice(sub[0].length) || "/"}${query}` : `${path}${query}`;
    return { id: mount.id, rest: path, query, port, root: "/", prefix: sub ? `/~${port}/` : "/", upstream };
  }
  const m = PV.exec(url);
  if (!m) return null;
  if (!m[2]) return "slash";
  const sub = SUB_PORT.exec(m[2]);
  const root = `/pv/${m[1]}/`;
  return { id: m[1], rest: m[2], query: m[3] ?? "", port: sub ? Number(sub[1]) : undefined, root, prefix: sub ? `${root}~${sub[1]}/` : root, upstream: url };
}

type Running = Extract<PreviewRoute, { state: "running" }>;
/**
 * A request matched to a running preview. `cookieBase`: where the dev server's cookies are kept;
 * `map`: on a preview's own port, what its addresses become in headers and text (null on the preview port).
 */
type Mounted = { t: Target; route: Running; mount: Mount; cookieBase: string; prefix: string; map: Map<number, string> | null; https: boolean };

function mounted(app: App, req: IncomingMessage, t: Target, route: Running, mount: Mount): Mounted {
  if (mount.kind === "path") return { t, route, mount, cookieBase: route.base, prefix: t.prefix, map: null, https: isHttps(app, req) };
  // http only: a reverse proxy's https address (`preview.url`) is the preview port's, not these.
  const host = previewHost(app, String(req.headers.host ?? ""));
  return { t, route, mount, cookieBase: t.prefix, prefix: t.prefix, map: directReplacements(route.ports, route.main, host, mount.port), https: false };
}

/** `X-Forwarded-Prefix` the dev server gets: the preview's base on the preview port, the port's prefix on its own. */
const fwdBase = (m: Mounted) => (m.mount.kind === "path" ? m.route.base : m.prefix);

async function forward(app: App, req: IncomingMessage, res: ServerResponse, m: Mounted, viewer: PreviewViewer) {
  const { t, route } = m;
  route.opened();
  const headers = upstreamHeaders(req.headers, route.port, fwdBase(m), { https: m.https });
  // The text is rewritten on a preview's own port: the dev server answers uncompressed.
  if (m.map) delete headers["accept-encoding"];
  const reader = bodyReader(req);
  const space = await previewSpace(app, t.id) ?? "";
  const under = m.mount.kind === "path" ? req.url!.slice(t.root.length - 1) : req.url!;
  const hookReq: PreviewHookRequest = {
    preview: t.id, space, port: route.port, method: req.method ?? "GET", url: req.url!, path: under || "/", headers, viewer, body: reader.body,
    base: t.root, ...(m.mount.kind === "direct" ? { direct: m.mount.port } : {}),
  };
  const answer = await answerByHook(hookReq);
  if (answer) {
    if (res.headersSent) return;
    res.writeHead(answer.status, { "cache-control": "no-store", ...(answer.headers ?? {}) });
    return void res.end(answer.body ?? "");
  }
  const wantHtml = hasHtmlHooks() && (req.method === "GET" || req.method === undefined);
  const up = request({ host: route.hosts[0], port: route.port, method: req.method, path: t.upstream, headers }, (r) => {
    route.opened();
    const out = responseHeaders(r.headers, m);
    const type = String(r.headers["content-type"] ?? "");
    const bodyless = req.method === "HEAD" || r.statusCode === 204 || r.statusCode === 304;
    const text = !!m.map && !bodyless && isTextual(type);
    const html = wantHtml && r.statusCode === 200 && /text\/html/i.test(type);
    const dec = text || html ? decoder(String(r.headers["content-encoding"] ?? "").trim().toLowerCase()) : null;
    const plain = () => {
      res.writeHead(r.statusCode ?? 502, out);
      pipeline(r, res, () => {});
    };
    if (!dec) return plain();
    void (html ? htmlSnippets({ ...hookReq, status: 200 }) : Promise.resolve("")).then((snippet) => {
      if (!snippet && !text) return plain();
      // The length changes; a validator of the original bytes would not name these.
      delete out["content-length"];
      if (text) {
        delete out.etag;
        delete out["last-modified"];
      }
      if (dec !== "none") delete out["content-encoding"];
      res.writeHead(r.statusCode ?? 502, out);
      const steps: (Readable | Transform | ServerResponse)[] = [r];
      if (dec !== "none") steps.push(dec);
      if (text) steps.push(hostRewriter(m.map!));
      if (snippet) steps.push(injector(Buffer.from(snippet)));
      steps.push(res);
      pipeline(steps as unknown as [Readable, Transform, ServerResponse], () => {});
    });
  });
  up.on("error", () => page(res, 502, "开发服务没有响应", "预览的开发服务没有回应这个请求，稍后刷新试试。"));
  res.once("close", () => up.destroy());
  if (reader.read) {
    reader.read.then((b) => up.end(b), () => up.destroy());
  } else req.pipe(up);
}

async function viewerOf(app: App, id: string, req: IncomingMessage) {
  return viewerFromCookie(app, id, cookies(req)[previewCookieName(id)]);
}

async function handle(app: App, req: IncomingMessage, res: ServerResponse, mount: Mount) {
  const t = parse(req.url ?? "/", mount);
  if (t === "slash") {
    const m = PV.exec(req.url!)!;
    res.writeHead(301, { location: `/pv/${m[1]}/${m[3] ?? ""}`, "cache-control": "no-store" });
    return void res.end();
  }
  if (!t) return page(res, 404, "这里只有预览", mount.kind === "path" ? "这个端口只用来打开 omem 的预览，地址形如 /pv/<预览>/。" : "这个端口只用来打开 omem 的一个预览。");
  const known = await previewSpace(app, t.id);
  if (!known) return page(res, 404, "没有这个预览", "预览的地址不对，或者它已经被清理了。");
  const cookiePath = mount.kind === "path" ? t.root : "/";
  const browserPath = mount.kind === "path" ? `/pv/${t.id}${t.rest}` : t.rest;

  // A ticket or a key in the address: exchanged for this preview's cookie, then the same address without it.
  const q = new URLSearchParams(t.query.slice(1));
  const ticket = q.get("t"), key = q.get("k");
  if (ticket !== null || key !== null) {
    const userId = ticket ? useTicket(app, t.id, ticket) : null;
    const viewer: PreviewViewer | null = userId && await canViewPreview(app, userId, t.id) ? { userId } : key ? ((k) => (k ? { keyId: k } : null))(await useKey(app, t.id, key)) : null;
    if (!viewer) return page(res, 403, "链接已经失效", ticket ? "从 omem 打开预览的链接只能用一次，一分钟内有效。回到 omem 再点一次。" : "这个链接已经过期或被作废了，请向给你链接的人要一个新的。");
    q.delete("t");
    q.delete("k");
    const rest = q.toString();
    const secure = mount.kind === "path" && isHttps(app, req);
    res.writeHead(302, { location: `${browserPath}${rest ? `?${rest}` : ""}`, "set-cookie": await previewCookie(app, t.id, viewer, secure, cookiePath), "cache-control": "no-store", "referrer-policy": "no-referrer" });
    return void res.end();
  }
  const viewer = await viewerOf(app, t.id, req);
  if (!viewer) return page(res, 403, "没有权限", "这个预览要从 omem 里打开（能看它所在空间的人），或者用别人给你的带钥匙的链接打开。");

  let route = await previewRoute(app, t.id, t.port);
  if (route.state === "ended" && route.resumable) {
    const r = await resumePreview(app, t.id);
    if (!r.ok) return page(res, 410, "这个预览已经停了", r.reason);
    route = await previewRoute(app, t.id, t.port);
  }
  if (route.state === "unknown") return page(res, 404, "没有这个预览", "预览的地址不对，或者它已经被清理了。");
  if (route.state === "ended") return page(res, 410, "这个预览已经停了", route.reason ? `${route.reason}。请让发起的人重新开一次预览。` : "请让发起的人重新开一次预览。");
  if (mount.kind === "path" && route.base === "/") return page(res, 409, "这个预览不能经链接打开", "它的预览命令没有用 OMEM_PREVIEW_BASE 设开发服务的基础路径；请在空间设置的预览命令里加上，再重新开预览。");
  if (mount.kind === "direct" && route.base !== "/") return page(res, 409, "这个预览不在这个端口上", "它的开发服务设了基础路径，要经预览端口的 /pv/ 地址打开。");
  if (route.state === "starting") {
    if (/text\/html/.test(String(req.headers.accept ?? ""))) return page(res, 503, "预览正在启动", "开发服务正在启动（大仓库可能要几分钟），这一页会自己刷新。", { "retry-after": "2" }, true);
    res.writeHead(503, { "retry-after": "2", "cache-control": "no-store" });
    return void res.end();
  }
  await forward(app, req, res, mounted(app, req, t, route, mount), viewer);
}

/** A WebSocket (hot reload) on the preview: the cookie only, then the bytes both ways. */
async function upgrade(app: App, req: IncomingMessage, socket: Socket, head: Buffer, mount: Mount) {
  socket.on("error", () => {});
  const t = parse(req.url ?? "/", mount);
  if (!t || t === "slash") return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  if (!await viewerOf(app, t.id, req)) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  const route = await previewRoute(app, t.id, t.port);
  if (route.state !== "running" || (mount.kind === "path") === (route.base === "/")) return void socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
  const m = mounted(app, req, t, route, mount);
  const headers = upstreamHeaders(req.headers, route.port, fwdBase(m), { upgrade: true, https: m.https });
  const up = connect(route.port, route.hosts[0]);
  up.once("connect", () => {
    up.removeAllListeners("error");
    route.opened();
    const lines = [`${req.method ?? "GET"} ${t.upstream} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) for (const x of [v].flat()) lines.push(`${k}: ${x.replace(/[\r\n]/g, "")}`);
    up.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) up.write(head);
    splice(up, socket);
  });
  up.once("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
}

/** An HTTP server that serves previews on `mount`: requests, WebSockets, nothing of omem's own. */
export function previewServer(app: App, mount: Mount): Server {
  const server = createServer((req, res) => {
    dbTurn(() => handle(app, req, res, mount)).catch((e) => {
      console.error(`[omem] 预览端口出错：${(e as Error).message}`);
      page(res, 500, "预览出错了", (e as Error).message);
    });
  });
  server.on("upgrade", (req, socket, head) => dbEvent(() => upgrade(app, req, socket as Socket, head, mount)));
  server.on("clientError", (_e, socket) => socket.destroy());
  return server;
}

/** Listen, or the error; afterwards a listener error is ignored (the server stays as it is). */
export function listenOn(server: Server, port: number, host: string): Promise<void> {
  return new Promise<void>((ok, fail) => server.once("error", fail).listen(port, host, () => {
    server.removeAllListeners("error");
    server.on("error", () => {});
    ok();
  }));
}

export async function closeServer(server: Server) {
  server.closeAllConnections?.();
  await new Promise<void>((ok) => server.close(() => ok()));
}

/**
 * Listen on `preview.port` (same interface as omem itself). Not starting is not fatal: omem runs on,
 * previews open only the owner's way. Returns the server, or null when off or it could not listen.
 */
export async function startPreviewPort(app: App, host: string, quiet = false): Promise<Server | null> {
  const port = app.config.preview?.port;
  if (!port) return null;
  const server = previewServer(app, { kind: "path" });
  try {
    await listenOn(server, port, host);
  } catch (e) {
    console.error(`[omem] 预览端口 ${port} 没有启动：${(e as Error).message}；预览只能本人经 omem peer open 打开`);
    return null;
  }
  notePreviewListener(port, app.config.preview?.url);
  if (!quiet) console.log(`omem 预览端口：${host}:${port}（/pv/<预览>/）`);
  return server;
}

export async function stopPreviewPort(server: Server | null) {
  if (!server) return;
  notePreviewListener(null);
  await closeServer(server);
}
