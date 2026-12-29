import { dbTurn, dbTurnAtFirstQuery, dbEvent } from "../../core/db.ts";
import { randomBytes } from "node:crypto";
import { request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Transform, pipeline } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { cookies, SESSION_COOKIE } from "../../kernel/identity/login/sessions.ts";
import type { App } from "../../core/app.ts";
import { OWNER, userForToken } from "../../core/users.ts";
import { sameOrigin, trustedLocal } from "../../kernel/http/origin.ts";
import { getSession, startAssist, stopAssist, viewerAccess } from "./sessions.ts";
import { grantEndReason } from "./grants.ts";

export const REMOTE_BASE = "/remote";
const VIEWER_COOKIE = "omem_remote_session";
type Access = Awaited<ReturnType<typeof viewerAccess>>;
type Ticket = Access & { id: string; userId: string };
const tickets = new WeakMap<App, Map<string, Ticket>>();

export function viewerCookie(app: App, id: string, userId: string, access: Access) {
  const key = randomBytes(24).toString("hex");
  let issued = tickets.get(app);
  if (!issued) {
    const entries = new Map<string, Ticket>();
    tickets.set(app, entries);
    issued = entries;
    app.events.on("remote-access", (session: string, grant?: string, mode?: Access["mode"]) => {
      for (const [key, t] of entries) {
        if (t.id === session && (!grant || (t.grantId === grant && t.mode !== mode))) entries.delete(key);
      }
    });
  }
  issued.set(key, { ...access, id, userId });
  if (issued.size > 1000) issued.delete(issued.keys().next().value!);
  return `${VIEWER_COOKIE}=${key}; Path=/remote/${id}; HttpOnly; SameSite=Lax`;
}

// Control and clipboard file IDs are local to an assist process. Each operating
// member connects to the same browser or device with a separate controller.
type Assist = Awaited<ReturnType<typeof startAssist>>;
type Operator = { ready: Promise<Assist>; assist?: Assist; sockets: number };
const operators = new WeakMap<Assist, Map<string, Operator>>();

function operatingViewer(primary: Assist, grant: string) {
  let group = operators.get(primary);
  if (!group) {
    group = new Map();
    operators.set(primary, group);
  }
  let entry = group.get(grant);
  if (!entry) {
    const ready = startAssist(primary.args, primary.viewer, primary.program);
    const created: Operator = { ready, sockets: 0 };
    group.set(grant, created);
    entry = created;
    void ready.then(assist => {
      created.assist = assist;
      if (!created.sockets) void stopAssist(assist);
    }, () => {});
  }
  const operator = entry;
  operator.sockets++;
  return { ready: operator.ready, release() {
    if (--operator.sockets === 0) {
      group.delete(grant);
      if (operator.assist) void stopAssist(operator.assist);
    }
  } };
}

async function route(app: App, req: IncomingMessage) {
  const match = /^\/remote\/([\w-]+)([/?].*)?$/.exec(req.url ?? "");
  if (!match || !sameOrigin(req)) return 401 as const;
  const [, id, path = "/"] = match;
  const jar = cookies(req);
  const ticket = tickets.get(app)?.get(jar[VIEWER_COOKIE]);
  let userId: string;
  if (VIEWER_COOKIE in jar || "omem_remote" in jar) {
    if (!ticket || ticket.id !== id) return 401 as const;
    userId = ticket.userId;
  } else if (req.headers.authorization) {
    if (!req.headers.authorization.startsWith("Bearer ") || await userForToken(app, req.headers.authorization.slice(7), req.socket) !== OWNER) return 401 as const;
    userId = OWNER;
  } else {
    if (jar[SESSION_COOKIE] || app.config.token || !trustedLocal(req, req.socket.remoteAddress ?? "", { refuseProxied: app.config.auth.enabled })) return 401 as const;
    userId = OWNER;
  }
  const current = async () => {
    try {
      const access = await viewerAccess(app, getSession(id), userId);
      if (ticket && (access.mode !== ticket.mode || access.grantId !== ticket.grantId)) return null;
      return access;
    } catch { return null; }
  };
  const access = await current();
  if (!access) return 404 as const;
  const session = getSession(id);
  let upstreamPath = path;
  let assist = session.assist;
  if (assist.viewer?.signal.aborted) return 404 as const;
  if (access.grantId || access.masked) {
    // The assist secret stays on loopback. Construct the upstream URL from known fields only.
    const url = new URL("http://local/" + path.replace(/^\//, ""));
    if (req.method !== "GET" || !["/", "/ws"].includes(url.pathname) &&
        !(access.mode === "operate" && /^\/clipboard\/[\w-]+$/.test(url.pathname))) return 401 as const;
    if (url.searchParams.get("token") !== "viewer") return 401 as const;
    if (url.pathname.startsWith("/clipboard/")) {
      if (!access.grantId) return 401 as const;
      const operator = operators.get(assist)?.get(access.grantId)?.assist;
      if (!operator) return 404 as const;
      assist = operator;
    }
    const query = new URLSearchParams({ token: assist.token, lang: "zh" });
    upstreamPath = url.pathname + "?" + query;
  }
  return { id, userId, path, upstreamPath, assist, session, access, current };
}

type Route = Exclude<Awaited<ReturnType<typeof route>>, number>;
/** Wake even a silent connection when a grant ends, changes mode, or its member is disabled. */
async function watch(app: App, r: Route, close: () => unknown) {
  let timer: NodeJS.Timeout | undefined;
  const check = async () => {
    clearTimeout(timer);
    const access = await r.current();
    if (!access) return await close();
    if (access.expiresAt) timer = setTimeout(() => dbEvent(check), Math.min(2_147_483_647, Math.max(1, Date.parse(access.expiresAt) - Date.now())));
  };
  const session = (id: string) => dbTurnAtFirstQuery(async () => { if (id === r.id) await check(); });
  const member = (id: string) => dbTurnAtFirstQuery(async () => { if (id === r.userId) await check(); });
  app.events.on("remote-access", session).on("member-access", member);
  await check();
  return () => {
    clearTimeout(timer);
    app.events.off("remote-access", session).off("member-access", member);
  };
}

export async function proxyHttp(app: App, req: IncomingMessage, res: ServerResponse) {
  const r = await route(app, req);
  if (typeof r === "number") { res.writeHead(r); res.end(); return; }
  if (r.path.startsWith("?")) {
    res.writeHead(302, { location: `/remote/${r.id}/${r.path}` });
    res.end();
    return;
  }
  const port = r.assist.port;
  const up = request({ hostname: "127.0.0.1", port, socketPath: r.assist.socketPath, path: r.upstreamPath, method: req.method,
    headers: { accept: req.headers.accept ?? "*/*" } }, async response => {
    if (!await r.current()) { response.destroy(); res.destroy(); return; }
    res.writeHead(response.statusCode ?? 502, { ...response.headers, "cache-control": "no-store", "referrer-policy": "no-referrer" });
    pipeline(response, new Transform({ async transform(chunk, _, cb) {
      if (await r.current()) cb(null, chunk);
      else cb(new Error("授权已结束"));
    } }), res, () => {});
  });
  const unwatch = await watch(app, r, () => { up.destroy(); res.destroy(); });
  res.once("close", () => { unwatch(); up.destroy(); });
  up.on("error", () => { if (res.headersSent) res.destroy(); else { res.writeHead(502); res.end(); } });
  up.end();
}

/** Only viewer-local codec negotiation and keyframe requests. Re-encode to discard unknown fields. */
function pictureRequest(data: RawData) {
  if (!(data instanceof Buffer) || data.length > 1024) return;
  try {
    const msg = JSON.parse(data.toString());
    if (msg?.type === "keyframe") return '{"type":"keyframe"}';
    if (msg?.type === "hello" && Array.isArray(msg.accept) && msg.accept.every((c: unknown) => typeof c === "string"))
      return JSON.stringify({ type: "hello", accept: msg.accept });
  } catch { /* Unknown messages are input. */ }
}

/** The messages of one connection, one after another; not in a turn: a frame or a key press waits for nobody's writes. */
function inOrder(failed: () => unknown) {
  let last: Promise<unknown> = Promise.resolve();
  return (work: () => Promise<unknown>) => { last = last.then(work).catch(failed); };
}

export function attachRemoteUpgrade(app: App, server: Server) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => dbEvent(async () => {
    if (!req.url?.startsWith("/remote/")) return;
    const r = await route(app, req);
    if (typeof r === "number" || r.upstreamPath.split("?")[0] !== "/ws") return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    wss.handleUpgrade(req, socket, head, async client => {
      client.pause();
      const primary = r.assist;
      const operator = r.access.grantId && r.access.mode === "operate"
        ? operatingViewer(primary, r.access.grantId) : null;
      let up: WebSocket | undefined;
      const connection = { userId: r.userId, mode: r.access.mode };
      const close = () => dbTurn(async () => {
        if (client.readyState !== WebSocket.OPEN) return;
        const reason = r.access.grantId && await grantEndReason(app, r.access.grantId);
        if (reason) {
          client.resume();
          client.close(1008, reason);
        } else client.terminate();
        up?.terminate();
      });
      const unwatch = await watch(app, r, close);
      primary.proc.once("exit", close);
      client.on("error", close).once("close", () => {
        primary.proc.off("exit", close);
        unwatch();
        r.session.connections.delete(connection);
        r.session.idleSince = Date.now();
        up?.terminate();
        operator?.release();
      });
      let endpoint = primary;
      if (operator) {
        try { endpoint = await operator.ready; } catch { return close(); }
        if (client.readyState !== WebSocket.OPEN || !await r.current()) return close();
      }
      const path = operator ? `/ws?token=${encodeURIComponent(endpoint.token)}` : r.upstreamPath;
      const upstream = new WebSocket(endpoint.socketPath ? `ws+unix://${endpoint.socketPath}:${path}` : `ws://127.0.0.1:${endpoint.port}${path}`, { perMessageDeflate: false });
      up = upstream;
      upstream.on("error", close).once("close", close);
      upstream.once("open", () => dbEvent(async () => {
        if (!await r.current()) return close();
        // A read-only viewer may have connected to the primary process first.
        if (r.session.kind !== "desktop" && connection.mode === "operate") upstream.send('{"type":"take"}');
        r.session.connections.add(connection);
        r.session.device?.refreshLease?.();
        client.resume();
      }));
      const input = inOrder(close);
      client.on("message", (data, binary) => input(async () => {
        if (!await r.current()) return close();
        const allowed = connection.mode === "operate" ? data : !binary && pictureRequest(data);
        if (allowed && upstream.readyState === WebSocket.OPEN) upstream.send(allowed, { binary });
      }));
      // A reservation watches permission and login changes, including on silent connections.
      // Avoid reloading all memberships on every video frame. Inputs still check on each message.
      let checkedUntil = 0;
      const frames = inOrder(close);
      upstream.on("message", (data, binary) => frames(async () => {
        const lease = r.session.device?.lease;
        if (lease?.expired) return close();
        if (!lease || r.access.grantId || Date.now() >= checkedUntil) {
          if (!await r.current()) return close();
          checkedUntil = Date.now() + 1000;
        }
        if (client.readyState !== WebSocket.OPEN) return;
        upstream.pause();
        client.send(data, { binary }, async error => { if (error) await close(); else upstream.resume(); });
      }));
    });
  }));
}
