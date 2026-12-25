import { dbTurn, dbTurnAtFirstQuery, oneAtATime, dbEvent } from "../../../core/db.ts";
import { createReadStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebSocketServer } from "ws";
import type { App } from "../../../core/app.ts";
import { sameOrigin } from "../../../kernel/http/origin.ts";
import { cookies } from "../../../kernel/identity/login/sessions.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { grant } from "./access.ts";
import { asset, range } from "./bundle.ts";
import { phoneClient } from "./client.ts";
import { relay } from "./network.ts";
import { image } from "./release.ts";
import { allowed, attachControl, base, cookie, phones, stop, type Phone } from "./sessions.ts";

export function isolation(reply: FastifyReply) {
  return reply.header("Cross-Origin-Opener-Policy", "same-origin")
    .header("Cross-Origin-Embedder-Policy", "require-corp")
    .header("Cross-Origin-Resource-Policy", "same-origin");
}

function samePage(req: IncomingMessage) {
  if (!sameOrigin(req)) return false;
  const { origin, host } = req.headers;
  if (!origin) return true;
  const url = new URL(origin);
  return (url.protocol === "https:" || url.protocol === "http:") && url.host === (req.headers["x-forwarded-host"] ?? host);
}

export function registerTransport(server: FastifyInstance, app: App) {
  const sessions = phones(app);
  async function authorize(req: FastifyRequest, reply: FastifyReply) {
    const { id } = req.params as { id: string };
    const phone = sessions.get(id);
    if (!phone || !samePage(req.raw) || !await allowed(app, phone.userId, phone.mode === "host", phone.network)) return;
    if (phone.ticket && req.url === base(phone) + "?launch=" + phone.ticket) {
      phone.ticket = undefined;
      reply.header("set-cookie", cookie(phone));
    } else if (cookies(req.raw).omem_phone !== phone.clientKey) return;
    isolation(reply).header("Cache-Control", "private, no-store").header("Referrer-Policy", "no-referrer").header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; connect-src 'self' blob:; worker-src 'self' blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    return phone;
  }
  server.post("/phone/:id/session", async (req, reply) => {
    if (!await authorize(req, reply)) return reply.code(404).send();
    return reply.header("x-wasmdroid", "1").send({ ok: true });
  });
  // Register HEAD explicitly. Fastify's automatic HEAD handler replaces the disk length with zero.
  const serve = async (req: FastifyRequest, reply: FastifyReply) => {
    const p = await authorize(req, reply);
    if (!p) return reply.code(404).send();
    const name = (req.params as { "*": string })["*"] || "index.html";
    if (name === "files/distros/" + image.name) {
      const part = range(req.headers.range, image.bytes);
      reply.header("Accept-Ranges", "bytes").header("x-wasmdroid", "1").type("application/octet-stream");
      if (!part) return reply.code(416).header("Content-Range", `bytes */${image.bytes}`).send();
      if (req.headers.range) reply.code(206).header("Content-Range", `bytes ${part.start}-${part.end}/${image.bytes}`);
      reply.header("Content-Length", part.end - part.start + 1);
      if (req.method === "HEAD") return reply.send();
      return reply.send(createReadStream(p.release.disk, part));
    }
    const file = await asset(p.release.files, name, {
      base: base(p), scope: p.scope, memory: p.memory,
      client: name === "index.html" ? `(${phoneClient.toString()})(${p.mode === "host"},${p.network},${p.memory},${p.adb});` : "",
    });
    if (!file) return reply.code(404).send();
    return reply.type(file.type).send(file.data);
  };
  server.head("/phone/:id/*", { compress: false }, serve);
  server.get("/phone/:id/*", { compress: false, exposeHeadRoute: false }, serve);

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 9 * 1024 * 1024, perMessageDeflate: false });
  server.server.on("upgrade", (req, socket, head) => dbEvent(async () => {
    if (!req.url?.startsWith("/phone/")) return;
    const m = /^\/phone\/([a-f0-9]{32})\/(control|wisp|adb\/([a-f0-9]{32}))$/.exec(req.url);
    const p = m ? sessions.get(m[1]) : undefined;
    if (!m || !p || !req.headers.origin || !samePage(req) || cookies(req).omem_phone !== p.clientKey ||
      !await allowed(app, p.userId, p.mode === "host", p.network) || p.ws.size >= 18 ||
      (m[2] === "wisp" && (!p.network || p.relay)) || (m[3] && (!p.bridge || p.mode !== "host"))) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.on("error", () => ws.terminate());
      p.ws.add(ws);
      ws.once("close", () => p.ws.delete(ws));
      if (m[2] === "control") attachControl(app, p, ws);
      else if (m[2] === "wisp") {
        p.relay = ws;
        ws.once("close", () => { p.relay = undefined; });
        relay(ws);
      } else p.bridge!.attach(m[3], ws);
    });
  }));
  const check = async (p: Phone) => {
    if (!await allowed(app, p.userId, p.mode === "host", p.network)) await stop(app, p);
    else if (p.access !== "off" && !await can(app, p.userId, "ask.send")) await grant(app, p, "off");
  };
  const recheck = (user: string) => dbTurnAtFirstQuery(async () => {
    for (const p of sessions.values()) if (p.userId === user) await check(p);
  });
  app.events.on("member-access", recheck);
  const sweep = setInterval(oneAtATime(async () => {
    for (const p of sessions.values()) {
      if (Date.now() - p.lastSeen > (p.socket ? 45000 : 60000)) await stop(app, p);
      else {
        await check(p);
        if (sessions.has(p.id)) p.socket?.ping();
      }
    }
  }), 10000).unref();
  server.addHook("preClose", async () => dbTurn(async () => {
    app.events.off("member-access", recheck);
    clearInterval(sweep);
    for (const p of sessions.values()) await stop(app, p);
    sockets.close();
  }));
}
