/**
 * HTTP for omem's Figma plugin (docs/v2/loops/ui-design.md §9.3).
 *
 * Two kinds of routes:
 * - the plugin's own channel (`pair`, `hello`, `poll`, `presence`, `result`): only a plugin token
 *   (`Authorization: Bearer ofp_…`, pairing.ts) counts; a login cookie, an API token or this machine's
 *   address do not. The plugin's page runs in an iframe whose origin is `null`, so these routes (and
 *   only these) answer CORS: `Access-Control-Allow-Origin: *` without credentials, preflight included.
 *   module/http.ts declares the channel routes that accept a plugin token.
 * - the account page's (`codes`, `pairings`): a logged-in person makes a pairing code, lists and revokes
 *   their own pairings. No CORS.
 */
import { dbTurn } from "../../../core/db.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { figmaPluginChannel, helloSchema, presenceSchema, RESULT_LIMIT } from "./channel.ts";
import { createPairingCode, listPairings, notePairingSeen, pairingForToken, redeemPairingCode, revokePairing } from "./pairing.ts";

const BASE = "/api/uidesign/figma-plugin";
/** Wrong pairing codes this server takes in a minute, from everyone together, before it answers 429. */
export const PAIR_MISSES_PER_MINUTE = 20;
/** The plugin's channel: plugin token only, CORS open. */
export const FIGMA_PLUGIN_CHANNEL = new Set([`${BASE}/*`, `${BASE}/pair`, `${BASE}/hello`, `${BASE}/poll`, `${BASE}/presence`, `${BASE}/result`]);
export const isFigmaPluginChannel = (route: string | undefined) => !!route && FIGMA_PLUGIN_CHANNEL.has(route);

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "600",
};

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new HttpError(400, r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "请求"}：${i.message}`).join("；"));
  return r.data;
}

export function registerFigmaPluginRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const channel = figmaPluginChannel(app);
  // Every answer of the channel carries the CORS headers, errors too (a route-level hook runs for them).
  const cors = async (_req: FastifyRequest, reply: FastifyReply) => { reply.headers(CORS_HEADERS); };
  const plugin = async (req: FastifyRequest) => {
    const h = req.headers.authorization;
    const p = h?.startsWith("Bearer ") ? await pairingForToken(app, h.slice(7).trim()) : null;
    if (!p) throw new HttpError(401, h?.startsWith("Bearer ofp_") ? "插件的配对已作废或不存在：在 omem 的账号页重新生成配对码，在插件里重新配对" : "请先在插件里配对：在 omem 的账号页生成配对码，粘到插件里");
    return p;
  };
  const open = { onRequest: cors };

  server.options(`${BASE}/*`, open, async (_req, reply) => reply.status(204).send());
  // Wrong codes are counted across everyone: guessing an open code must stay hopeless at any request rate.
  const misses: number[] = [];
  server.post(`${BASE}/pair`, open, async (req) => {
    const { code } = parse(z.object({ code: z.string().min(4).max(40) }), req.body);
    const since = Date.now() - 60_000;
    while (misses.length && misses[0] < since) misses.shift();
    if (misses.length >= PAIR_MISSES_PER_MINUTE) throw new HttpError(429, "配对码试错太多：过一分钟再试");
    let r;
    try { r = await redeemPairingCode(app, code); }
    catch (e) { misses.push(Date.now()); throw e; }
    const { userName } = await import("../../../core/users.ts");
    return { token: r.token, pairing: r.pairingId, user: await userName(app, r.userId) };
  });
  server.post(`${BASE}/hello`, open, async (req) => {
    const p = await plugin(req);
    const info = parse(helloSchema, req.body);
    await notePairingSeen(app, p.pairingId, { fileKey: info.fileKey ?? null, fileName: info.fileName, page: info.page.name, version: info.version });
    const { userName } = await import("../../../core/users.ts");
    return { ...channel.hello(p, info), user: await userName(app, p.userId) };
  });
  server.get(`${BASE}/poll`, open, async (req, reply) => dbTurn(async () => {
    const p = await plugin(req);
    const { session } = parse(z.object({ session: z.string().uuid() }), req.query);
    await notePairingSeen(app, p.pairingId, {});
    const controller = new AbortController();
    const close = () => controller.abort();
    reply.raw.once("close", close);
    try { return await channel.poll(p, session, controller.signal); }
    finally { reply.raw.off("close", close); }
  }));
  server.post(`${BASE}/presence`, open, async (req) => channel.presence(await plugin(req), parse(presenceSchema, req.body)));
  server.post(`${BASE}/result`, { ...open, bodyLimit: RESULT_LIMIT }, async (req) => {
    const p = await plugin(req);
    const { taskId, ...value } = parse(z.object({
      taskId: z.string().uuid(), ok: z.boolean(), error: z.string().max(20_000).optional(), result: z.record(z.string(), z.unknown()).optional(),
    }), req.body);
    return channel.result(p, taskId, value);
  });

  // The account page: the person's own pairings.
  server.get(`${BASE}/pairings`, async (req) => {
    const userId = who(req);
    const open = channel.open(userId);
    return {
      pairings: (await listPairings(app, userId)).map((x) => {
        const live = open.filter((c) => c.pairingId === x.id);
        return { ...x, open: live.map((c) => ({ fileName: c.fileName, page: c.page.name })) };
      }),
    };
  });
  server.post(`${BASE}/codes`, async (req) => {
    const { label } = parse(z.object({ label: z.string().max(80).optional() }), req.body ?? {});
    return createPairingCode(app, who(req), label);
  });
  server.delete(`${BASE}/pairings/:id`, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(64) }), req.params);
    const r = await revokePairing(app, who(req), id);
    channel.forget(id);
    return r;
  });
}
