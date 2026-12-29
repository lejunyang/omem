import { seqMap } from "../../core/seq.ts";
import { dbTurn, dbEvent } from "../../core/db.ts";
import type { IncomingMessage, Server } from "node:http";
import { connect, type Socket } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { createPreviewKey, issueTicket, listPreviewKeys, previewShare, requireViewPreview, revokePreviewKey } from "./preview-access.ts";
import { adoptDirectPort, getPreview, listPreviews, previewDial, previewRecord, previewTargets, startPreview, stopAllPreviews, stopLeftovers, stopPreview, type PreviewView } from "./previews.ts";
import type { App } from "../../core/app.ts";
import { PREVIEW_TCP, splice } from "../peers/peer-tunnel.ts";
import { OWNER, userForToken } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { bearerToken } from "../identity/http.ts";
import { trustedLocal } from "../http/origin.ts";

/**
 * Previews over HTTP (docs/v2/loops/coding/preview.md): starting, watching and stopping them, and the raw
 * stream to one of a preview's ports that `omem peer open` pipes a browser connection into.
 * Owner only, like web VS Code: the command is the owner's and the server shows the workspace.
 */
export async function registerPreviewRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  await stopLeftovers(app);
  server.addHook("onClose", async () => dbTurn(async () => stopAllPreviews(app)));
  const owner = (req: FastifyRequest) => {
    if (who(req) !== OWNER) throw new HttpError(403, "预览只对本人开放");
  };
  const q = <T>(schema: z.ZodType<T>, v: unknown): T => {
    const r = schema.safeParse(v ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return r.data;
  };
  // `local`: the page is on this machine, so the ports are too (no forwarding needed).
  const isLocal = (req: FastifyRequest) => !bearerToken(req) && /^(127\.|::1$|::ffff:127\.)/.test(req.ip ?? "");
  const reqHost = (req: FastifyRequest) => String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
  /**
   * The address others open (`/pv/<id>/` on the preview port, or the preview's own port), or why there is
   * none; null when neither way is configured (agents/preview-access.ts `previewShare`).
   */
  const shareOf = (req: FastifyRequest, v: PreviewView) => previewShare(app, v.id, reqHost(req));
  /** Where others open the preview, for a ticket or a key link; refused when it cannot be. */
  const openBase = async (req: FastifyRequest, id: string) => {
    if (!await previewRecord(app, id)) throw new HttpError(404, "没有这个预览");
    // Made before the previews' own ports were switched on: it gets one now, so its link exists.
    await adoptDirectPort(app, id);
    const s = await previewShare(app, id, reqHost(req));
    if (!s) throw new HttpError(409, "没有配置预览端口（preview.port）或直通端口（preview.ports），预览只能本人经 omem peer open 打开");
    if (!s.url) throw new HttpError(409, s.reason ?? "这个预览不能经链接打开");
    return { url: s.url, via: s.via };
  };

  server.get("/api/runs/:id/previews", async (req) => {
    owner(req);
    const id = (req.params as { id: string }).id;
    return { local: isLocal(req), targets: await previewTargets(app, id), previews: await seqMap(await listPreviews(app, id), async (v) => ({ ...v, share: await shareOf(req, v) })) };
  });
  server.get("/api/previews", async (req) => {
    owner(req);
    return { local: isLocal(req), previews: await listPreviews(app) };
  });
  server.post("/api/previews", async (req) => {
    owner(req);
    const b = q(z.object({ run: z.string().min(1), space: z.string().min(1), name: z.string().optional() }), req.body);
    return startPreview(app, b);
  });
  // The owner sees everything; whoever may see the preview's space sees its state and the address for others.
  server.get("/api/previews/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const user = who(req);
    if (user !== OWNER) await requireViewPreview(app, user, id);
    const v = getPreview(id, user === OWNER ? 8000 : 0);
    const out = { ...v, share: await shareOf(req, v) };
    return user === OWNER ? out : { ...out, command: "", folder: "", log: "" };
  });
  // Open it on the preview port as oneself: a one-time ticket in the address (60 s).
  server.post("/api/previews/:id/ticket", async (req) => {
    const id = (req.params as { id: string }).id;
    await requireViewPreview(app, who(req), id);
    const base = await openBase(req, id);
    return { url: `${base.url}?t=${await issueTicket(app, id, who(req))}`, via: base.via };
  });
  // Key links for people without an account: made and listed by whoever may see it, revoked by its maker or the owner.
  server.get("/api/previews/:id/keys", async (req) => {
    const id = (req.params as { id: string }).id;
    await requireViewPreview(app, who(req), id);
    return { keys: await listPreviewKeys(app, id) };
  });
  server.post("/api/previews/:id/keys", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ hours: z.number().int().min(1).max(30 * 24).optional(), label: z.string().max(80).optional() }), req.body);
    await requireViewPreview(app, who(req), id);
    const base = await openBase(req, id);
    const k = await createPreviewKey(app, id, who(req), b);
    return { ...k, url: `${base.url}?k=${k.key}`, via: base.via };
  });
  server.delete("/api/previews/:id/keys/:key", async (req) => {
    const { id, key } = req.params as { id: string; key: string };
    await requireViewPreview(app, who(req), id);
    return revokePreviewKey(app, id, key, who(req));
  });
  server.delete("/api/previews/:id", async (req) => {
    owner(req);
    return stopPreview(app, (req.params as { id: string }).id);
  });
  // Answered here only when the page is not behind `omem peer open`, which handles this path itself.
  server.get("/api/local/forwards", async () => ({ forwarder: false }));
}

async function ownerOf(app: App, req: IncomingMessage) {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return await userForToken(app, h.slice(7), req.socket) === OWNER;
  return !app.config.token && trustedLocal(req, req.socket.remoteAddress ?? "", { refuseProxied: app.config.auth.enabled });
}

/** `/api/previews/<id>/tcp?port=<n>` with `Upgrade: omem-tcp`: 101, then the port's bytes both ways. */
export function attachPreviewUpgrade(app: App, server: Server) {
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => dbEvent(async () => {
    const url = req.url ?? "";
    if (!PREVIEW_TCP.test(url)) return;
    if (!await ownerOf(app, req)) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    const id = decodeURIComponent(/^\/api\/previews\/([^/?]+)/.exec(url)![1]);
    const port = Number(new URL(url, "http://x").searchParams.get("port"));
    const dial = previewDial(id, port);
    if (!dial) return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.on("error", () => {});
    const attempt = (i: number) => {
      const up = connect(port, dial.hosts[i]);
      up.once("connect", () => {
        up.removeAllListeners("error");
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: omem-tcp\r\n\r\n");
        if (head.length) up.write(head);
        dial.opened();
        // A dev server that closes after a response (`Connection: close`) must not cut it short.
        splice(up, socket);
      });
      // Bound to one family only (a dev server on "localhost" may listen on ::1 alone): try the next.
      up.once("error", () => (i + 1 < dial.hosts.length ? attempt(i + 1) : socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")));
    };
    attempt(0);
  }));
}
