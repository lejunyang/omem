import { LINK, PROTOCOL, linkListener } from "../secure/link.ts";
import { dbLater, dbEvent } from "../../../core/db.ts";
import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";
import { relayOnly } from "../../base/node-mode.ts";
import { trustedLocal } from "../../http/origin.ts";
import { ACP_PATH, serveAcp } from "../peer-acp.ts";
import { OWNER, userForToken } from "../../../core/users.ts";

export async function attachPeerStreams(server: FastifyInstance, app: App) {
  // Devices that dial in so this one can call them back, and the streams they open for it (core/peer-back.ts).
  const peerBack = await import("../peer-back.ts");
  peerBack.attachPeerBack(app, server.server);
  const links = linkListener(app, server.server);
  server.addHook("preClose", async () => links.close());
  server.server.on("upgrade", (req, socket, head) => {
    if (req.url !== LINK) return;
    if (req.method !== "GET" || req.headers.upgrade !== PROTOCOL) return void socket.destroy();
    void links.take(socket, head);
  });
  // Before the server waits for its connections: the ones this keeps open would hold it.
  server.addHook("preClose", async () => peerBack.stopPeerBack(app));
  // Its WebSocket: upgrades skip the hooks, so the owner's token is checked here.
  const relay = relayOnly(app);
  server.server.on("upgrade", async (req, socket, head) => dbEvent(async () => {
    const m = /^\/api\/peers\/([^/?]+)(\/.*)$/.exec(req.url ?? "");
    if (relay && !m && req.url !== LINK && !peerBack.BACK_PATH.test(req.url ?? ""))
      return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    // Another device runs one of this device's agents (core/peer-acp.ts): the owner's token.
    if (ACP_PATH.test(req.url ?? "")) {
      const h = req.headers.authorization;
      const user = h?.startsWith("Bearer ") ? await userForToken(app, h.slice(7), req.socket) : null;
      const owner = h?.startsWith("Bearer ") ? user === OWNER : !app.config.token && trustedLocal(req, req.socket.remoteAddress ?? "", { refuseProxied: app.config.auth.enabled });
      if (!owner) {
        // Another person's server borrowing a backend it was lent (core/mesh.ts): within the grant's uses a day.
        const lend = user ? await (await import("../mesh.ts")).lendAllowed(app, user, new URL(req.url ?? "/", "http://x").searchParams.get("agent") ?? "") : { ok: false as const, reason: undefined };
        if (!lend.ok) return void socket.end(lend.reason ? `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${lend.reason}` : "HTTP/1.1 401 Unauthorized\r\n\r\n");
      }
      return dbLater(() => serveAcp(app, req, socket, head, user ?? OWNER));
    }
    if (!m) return;
    // A middle node passes on any upgrade of its owner, whatever the path: the device at the end
    // checks the token and the path itself, so a new tunnel there (a preview's port, …) needs no
    // newer omem on the nodes in between.
    const { tunnelUpgrade } = await import("../peer-tunnel.ts");
    const h = req.headers.authorization;
    const hops = Number(req.headers["x-omem-hops"] ?? 0);
    if (!h?.startsWith("Bearer ") || await userForToken(app, h.slice(7), req.socket) !== OWNER) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    if (hops > 3) return void socket.end("HTTP/1.1 508 Loop Detected\r\n\r\n");
    tunnelUpgrade(app, decodeURIComponent(m[1]), m[2], req, socket, head, hops + 1);
  }));
}
