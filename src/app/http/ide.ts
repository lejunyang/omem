import { dbTurn } from "../../core/db.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { IDE_BASE, IdeNotReady, attachIdeUpgrade, ensureIdeWeb, ideCli, ideFolder, newIdeSession, proxyIde } from "../../adapters/remote/ide/ide-web.ts";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { OWNER } from "../../core/users.ts";
import { q, who } from "../../kernel/http/request.ts";

export async function registerIdeRoutes(server: FastifyInstance, app: App) {
  // Web VS Code (src/adapters/remote/ide/ide-web.ts): an ordinary link (the token as a query, like downloads)
  // starts serve-web, gives the owner's browser the session cookie that opens /ide and redirects
  // there; /ide itself is proxied raw, body unread.
  // Which VS Code CLI web VS Code would run here (the gear menu shows it next to the command field).
  server.get("/api/ide/cli", async () => {
    const found = ideCli(app);
    return { command: app.config.ide.web.command ?? null, found: found?.path ?? null };
  });
  server.get("/api/ide/open", async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "网页版 VS Code 只对本人开放");
    const { folder } = q(z.object({ folder: z.string().optional(), token: z.string().optional() }), req.query);
    // Opened in a new tab: a readable sentence, not JSON.
    // Still downloading a server build: the page under /ide shows how far it is.
    const failed = await ensureIdeWeb(app).then(() => null, (e: Error) => (e instanceof IdeNotReady ? null : e.message));
    if (failed) return reply.code(503).type("text/plain; charset=utf-8").send(failed);
    reply.header("set-cookie", newIdeSession()).header("cache-control", "no-store");
    return reply.redirect(`${IDE_BASE}/${folder ? `?folder=${encodeURIComponent(ideFolder(folder))}` : ""}`);
  });
  await server.register(async (ide) => {
    ide.removeAllContentTypeParsers();
    ide.addContentTypeParser("*", (_req, _payload, done) => done(null));
    const pass = async (req: FastifyRequest, reply: FastifyReply) => {
      reply.hijack();
      await proxyIde(app, req.raw, reply.raw);
    };
    ide.all(IDE_BASE, (a, b) => dbTurn(() => pass(a, b)));
    ide.all(`${IDE_BASE}/*`, (a, b) => dbTurn(() => pass(a, b)));
  });
  attachIdeUpgrade(app, server.server);
  await registerIdeRelay(server, app);
}

export async function registerIdeRelay(server: FastifyInstance, app: App) {
  await server.register(async (ide) => {
    ide.removeAllContentTypeParsers();
    ide.addContentTypeParser("*", (_req, _payload, done) => done(null));
    // A peer's web VS Code through this node (`omem peer open` of a peer reached via this one):
    // forwarded raw like /ide itself; the auth hook above already let only the owner in.
    const relay = async (req: FastifyRequest, reply: FastifyReply) => {
      const { tunnelHttp } = await import("../../kernel/peers/peer-tunnel.ts");
      const hops = Number(req.headers["x-omem-hops"] ?? 0);
      if (hops > 3) throw new HttpError(508, "设备转发层数过多");
      const { id } = req.params as { id: string };
      reply.hijack();
      tunnelHttp(app, id, req.url.slice(`/api/peers/${encodeURIComponent(id)}`.length), req.raw, reply.raw, hops + 1);
    };
    ide.all("/api/peers/:id/ide", relay);
    ide.all("/api/peers/:id/ide/*", relay);
    ide.all("/api/peers/:id/remote/*", relay);
    ide.get("/api/peers/:id/api/ide/open", relay);
  });
}
