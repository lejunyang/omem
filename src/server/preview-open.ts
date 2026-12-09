import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { pipeline, Transform, type Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { cookies } from "../auth/sessions.ts";
import type { App } from "../core/app.ts";
import { splice } from "../core/peer-tunnel.ts";
import { answerByHook, hasHtmlHooks, htmlSnippets, insertAt, type PreviewHookRequest, type PreviewViewer } from "../agents/preview-hooks.ts";
import { previewCookie, previewCookieName, useKey, useTicket, viewerFromCookie, canViewPreview } from "../agents/preview-access.ts";
import { previewRoute, previewSpace, resumePreview, type PreviewRoute } from "../agents/previews.ts";
import { notePreviewListener } from "./origin.ts";

/**
 * The preview port (`preview.port`, docs/v2/preview.md “经 omem 地址打开”): `/pv/<id>/…` goes to the
 * dev server of preview `<id>`, HTTP and WebSocket (hot reload) alike. Nothing else is served here, no
 * `/api` at all: the page is code an agent wrote, and the browser sends it whatever cookies its host
 * has (ports do not separate cookies), so omem's own cookies and the authorization header are taken
 * off before the dev server sees the request, and the dev server's cookies are kept to the preview's path.
 *
 * Who may open it: a signed cookie for `/pv/<id>/` only, got from a one-time ticket (someone logged in
 * to omem who may see the preview's space) or a key link (`?k=`). A preview that stopped for being
 * idle starts again when such a person opens it; a waiting page shows meanwhile.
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
  out["x-forwarded-prefix"] = base.replace(/\/$/, "");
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

function responseHeaders(h: IncomingHttpHeaders, base: string, ports: number[]): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP.has(k)) continue;
    if (k === "set-cookie") {
      const kept = (v as string[]).map((c) => rewriteSetCookie(c, base)).filter((c): c is string => !!c);
      if (kept.length) out[k] = kept;
    } else if (k === "location") out[k] = rewriteLocation(String(v), base, ports);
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

type Target = { id: string; rest: string; query: string; port?: number };
function parse(url: string): Target | "slash" | null {
  const m = PV.exec(url);
  if (!m) return null;
  if (!m[2]) return "slash";
  const sub = SUB_PORT.exec(m[2]);
  return { id: m[1], rest: m[2], query: m[3] ?? "", port: sub ? Number(sub[1]) : undefined };
}

async function forward(app: App, req: IncomingMessage, res: ServerResponse, t: Target, route: Extract<PreviewRoute, { state: "running" }>, viewer: PreviewViewer) {
  route.opened();
  const https = isHttps(app, req);
  const headers = upstreamHeaders(req.headers, route.port, route.base, { https });
  const reader = bodyReader(req);
  const space = previewSpace(app, t.id) ?? "";
  const under = req.url!.slice(route.base.length - 1);
  const hookReq: PreviewHookRequest = { preview: t.id, space, port: route.port, method: req.method ?? "GET", url: req.url!, path: under || "/", headers, viewer, body: reader.body };
  const answer = await answerByHook(hookReq);
  if (answer) {
    if (res.headersSent) return;
    res.writeHead(answer.status, { "cache-control": "no-store", ...(answer.headers ?? {}) });
    return void res.end(answer.body ?? "");
  }
  const wantHtml = hasHtmlHooks() && (req.method === "GET" || req.method === undefined);
  const up = request({ host: route.hosts[0], port: route.port, method: req.method, path: req.url, headers }, (r) => {
    route.opened();
    const out = responseHeaders(r.headers, route.base, route.ports);
    const html = wantHtml && r.statusCode === 200 && /text\/html/i.test(String(r.headers["content-type"] ?? ""));
    const dec = html ? decoder(String(r.headers["content-encoding"] ?? "").trim().toLowerCase()) : null;
    if (!html || !dec) {
      res.writeHead(r.statusCode ?? 502, out);
      return void pipeline(r, res, () => {});
    }
    void htmlSnippets({ ...hookReq, status: 200 }).then((snippet) => {
      if (!snippet) {
        res.writeHead(r.statusCode ?? 502, out);
        return void pipeline(r, res, () => {});
      }
      delete out["content-length"];
      if (dec !== "none") delete out["content-encoding"];
      res.writeHead(200, out);
      const src: Readable = r;
      const steps = dec === "none" ? [src, injector(Buffer.from(snippet)), res] : [src, dec, injector(Buffer.from(snippet)), res];
      pipeline(steps as unknown as [Readable, Transform, ServerResponse], () => {});
    });
  });
  up.on("error", () => page(res, 502, "开发服务没有响应", "预览的开发服务没有回应这个请求，稍后刷新试试。"));
  res.once("close", () => up.destroy());
  if (reader.read) {
    reader.read.then((b) => up.end(b), () => up.destroy());
  } else req.pipe(up);
}

function viewerOf(app: App, id: string, req: IncomingMessage) {
  return viewerFromCookie(app, id, cookies(req)[previewCookieName(id)]);
}

async function handle(app: App, req: IncomingMessage, res: ServerResponse) {
  const t = parse(req.url ?? "/");
  if (t === "slash") {
    const m = PV.exec(req.url!)!;
    res.writeHead(301, { location: `/pv/${m[1]}/${m[3] ?? ""}`, "cache-control": "no-store" });
    return void res.end();
  }
  if (!t) return page(res, 404, "这里只有预览", "这个端口只用来打开 omem 的预览，地址形如 /pv/<预览>/。");
  const known = previewSpace(app, t.id);
  if (!known) return page(res, 404, "没有这个预览", "预览的地址不对，或者它已经被清理了。");

  // A ticket or a key in the address: exchanged for this path's cookie, then the same address without it.
  const q = new URLSearchParams(t.query.slice(1));
  const ticket = q.get("t"), key = q.get("k");
  if (ticket !== null || key !== null) {
    const userId = ticket ? useTicket(app, t.id, ticket) : null;
    const viewer: PreviewViewer | null = userId && canViewPreview(app, userId, t.id) ? { userId } : key ? ((k) => (k ? { keyId: k } : null))(useKey(app, t.id, key)) : null;
    if (!viewer) return page(res, 403, "链接已经失效", ticket ? "从 omem 打开预览的链接只能用一次，一分钟内有效。回到 omem 再点一次。" : "这个链接已经过期或被作废了，请向给你链接的人要一个新的。");
    q.delete("t");
    q.delete("k");
    const rest = q.toString();
    res.writeHead(302, { location: `/pv/${t.id}${t.rest}${rest ? `?${rest}` : ""}`, "set-cookie": previewCookie(app, t.id, viewer, isHttps(app, req)), "cache-control": "no-store", "referrer-policy": "no-referrer" });
    return void res.end();
  }
  const viewer = viewerOf(app, t.id, req);
  if (!viewer) return page(res, 403, "没有权限", "这个预览要从 omem 里打开（能看它所在空间的人），或者用别人给你的带钥匙的链接打开。");

  let route = previewRoute(app, t.id, t.port);
  if (route.state === "ended" && route.resumable) {
    const r = resumePreview(app, t.id);
    if (!r.ok) return page(res, 410, "这个预览已经停了", r.reason);
    route = previewRoute(app, t.id, t.port);
  }
  if (route.state === "unknown") return page(res, 404, "没有这个预览", "预览的地址不对，或者它已经被清理了。");
  if (route.state === "ended") return page(res, 410, "这个预览已经停了", route.reason ? `${route.reason}。请让发起的人重新开一次预览。` : "请让发起的人重新开一次预览。");
  if (route.base === "/") return page(res, 409, "这个预览不能经链接打开", "它的预览命令没有用 OMEM_PREVIEW_BASE 设开发服务的基础路径；请在空间设置的预览命令里加上，再重新开预览。");
  if (route.state === "starting") {
    if (/text\/html/.test(String(req.headers.accept ?? ""))) return page(res, 503, "预览正在启动", "开发服务正在启动（大仓库可能要几分钟），这一页会自己刷新。", { "retry-after": "2" }, true);
    res.writeHead(503, { "retry-after": "2", "cache-control": "no-store" });
    return void res.end();
  }
  await forward(app, req, res, t, route, viewer);
}

/** A WebSocket (hot reload) on the preview's path: the cookie only, then the bytes both ways. */
function upgrade(app: App, req: IncomingMessage, socket: Socket, head: Buffer) {
  socket.on("error", () => {});
  const t = parse(req.url ?? "/");
  if (!t || t === "slash") return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  if (!viewerOf(app, t.id, req)) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  const route = previewRoute(app, t.id, t.port);
  if (route.state !== "running" || route.base === "/") return void socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
  const headers = upstreamHeaders(req.headers, route.port, route.base, { upgrade: true, https: isHttps(app, req) });
  const up = connect(route.port, route.hosts[0]);
  up.once("connect", () => {
    up.removeAllListeners("error");
    route.opened();
    const lines = [`${req.method ?? "GET"} ${req.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) for (const x of [v].flat()) lines.push(`${k}: ${x.replace(/[\r\n]/g, "")}`);
    up.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) up.write(head);
    splice(up, socket);
  });
  up.once("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
}

/**
 * Listen on `preview.port` (same interface as omem itself). Not starting is not fatal: omem runs on,
 * previews open only the owner's way. Returns the server, or null when off or it could not listen.
 */
export async function startPreviewPort(app: App, host: string, quiet = false): Promise<Server | null> {
  const port = app.config.preview?.port;
  if (!port) return null;
  const server = createServer((req, res) => {
    handle(app, req, res).catch((e) => {
      console.error(`[omem] 预览端口出错：${(e as Error).message}`);
      page(res, 500, "预览出错了", (e as Error).message);
    });
  });
  server.on("upgrade", (req, socket, head) => upgrade(app, req, socket as Socket, head));
  server.on("clientError", (_e, socket) => socket.destroy());
  try {
    await new Promise<void>((ok, fail) => server.once("error", fail).listen(port, host, () => {
      server.removeAllListeners("error");
      server.on("error", () => {});
      ok();
    }));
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
  server.closeAllConnections?.();
  await new Promise<void>((ok) => server.close(() => ok()));
}
