import { dbTurn } from "../../../core/db.ts";
import { MAX_ATTACHMENT_BYTES } from "../../agent/run/attachments.ts";
import { createReadStream, existsSync, readdirSync } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { allProfiles, saveConfigSections } from "../../../core/config.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { OWNER } from "../../../core/users.ts";
import { bearerToken as bearer } from "../../identity/http.ts";
import { q, who } from "../../http/request.ts";
import type { NodeCard } from "../mesh.ts";

export async function registerPeerRoutes(server: FastifyInstance, app: App) {
  server.get("/api/peer/commands", async () => {
    const { peerCommands } = await import("../peer-exec.ts");
    return Object.fromEntries(Object.entries(peerCommands).map(([k, c]) => [k, c.description]));
  });
  server.post("/api/peer/exec", async (req) => {
    const b = q(z.object({ command: z.string(), args: z.unknown().optional() }), req.body);
    const { runPeerCommand } = await import("../peer-exec.ts");
    return { node: (await import("../peers.ts")).nodeId(app), result: await runPeerCommand(app, b.command, b.args, { user: who(req), token: bearer(req) ?? "" }) };
  });
  // One omem tool call from another device's Agent, as the owner with the tool set `omem mcp`
  // gives minus everything that acts outward (agents/peer-agent.ts); recorded in a run per session.
  const peerScope = z.object({
    caller: z.string().max(80).optional(),
    space: z.string().max(200).optional(),
    spaces: z.array(z.string().max(200)).max(100).optional(),
    readOnly: z.boolean().optional(),
    agent: z.string().max(80).optional(),
    model: z.string().max(120).optional(),
    effort: z.string().max(40).optional(),
  });
  server.get("/api/peer/tools", async (req) => dbTurn(async () => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能使用设备的工具接口");
    const o = q(peerScope.extend({ spaces: z.string().optional(), readOnly: z.string().optional() }), req.query);
    const { peerTools } = await import("../../agent/host/peer-agent.ts");
    return { node: (await import("../peers.ts")).nodeId(app), tools: await peerTools(app, { ...o, userId: who(req), spaces: o.spaces?.split(",").filter(Boolean), readOnly: o.readOnly === "1" || o.readOnly === "true" }) };
  }));
  server.post("/api/peer/tool", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能使用设备的工具接口");
    const b = q(peerScope.extend({ session: z.string().min(1).max(80), name: z.string().max(80), args: z.unknown().optional() }), req.body);
    const { peerToolCall } = await import("../../agent/host/peer-agent.ts");
    const { name, args, ...scope } = b;
    return { node: (await import("../peers.ts")).nodeId(app), ...(await peerToolCall(app, { ...scope, userId: who(req) }, name, args)) };
  });
  // `omem peer pull` (core/pull-transfer.ts): the snapshot with the parts asked for; a newer puller
  // fetches attachments separately (files=separate), only the ones it lacks.
  // None of these archives goes through the response compression (`compress: false`): it takes a stream
  // whose first two bytes read as a zlib header for one compressed already and passes it on under a
  // header that says gzip (core/pull-transfer.ts `readsAsZlib`), and a tar starts with a file name.
  server.get("/api/peer/snapshot", { compress: false }, async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { snapshotStream, parseParts } = await import("../pull.ts");
    // `history`: a puller that knows a library's history can have been rewritten, and does not merge two of them (library-history.ts).
    const q = req.query as { parts?: string; strip?: string; files?: string; since?: string; history?: string; own?: string };
    let parts;
    try { parts = parseParts(q.parts); } catch (e) { throw new HttpError(400, (e as Error).message); }
    (await import("../library-history.ts")).requireHistoryAware(app, parts, q.history === "1");
    reply.type("application/x-tar");
    // The whole database is copied before the first byte goes out (minutes for a large one): a caller
    // that hangs up meanwhile stops the copy instead of leaving it to run for nobody.
    const gone = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) gone.abort(); });
    return reply.send(await snapshotStream(app, q.parts === undefined && q.strip === undefined && q.files === undefined ? undefined : { parts, strip: q.strip === "1", ...(q.since && !Number.isNaN(Date.parse(q.since)) ? { since: q.since } : {}), ...(q.own === "1" ? { own: true } : {}), separateFiles: q.files === "separate" }, gone.signal));
  });
  // The same snapshot kept on disk for a while (core/pull-held.ts): asked for, waited for, taken in
  // pieces with `Range` (a piece that breaks is asked again from where it stopped), then dropped.
  server.post("/api/peer/snapshot", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { parseParts } = await import("../pull.ts");
    const b = q(z.object({ parts: z.string().max(200).optional(), strip: z.boolean().optional(), since: z.string().max(40).optional(), files: z.enum(["separate"]).optional(), history: z.boolean().optional(), own: z.boolean().optional() }), req.body);
    let parts;
    try { parts = parseParts(b.parts); } catch (e) { throw new HttpError(400, (e as Error).message); }
    (await import("../library-history.ts")).requireHistoryAware(app, parts, !!b.history);
    const { holdSnapshot } = await import("../pull-held.ts");
    return holdSnapshot(app, { parts, strip: !!b.strip, ...(b.since && !Number.isNaN(Date.parse(b.since)) ? { since: b.since } : {}), ...(b.own ? { own: true } : {}), separateFiles: b.files === "separate" });
  });
  server.get("/api/peer/snapshot/:id", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { heldSnapshot } = await import("../pull-held.ts");
    const h = heldSnapshot((req.params as { id: string }).id);
    if (!h) throw new HttpError(404, "没有这份快照（放了半小时没人取，或服务重启过）：重新要一份");
    return { id: h.id, state: h.state, size: h.size, error: h.error };
  });
  server.get("/api/peer/snapshot/:id/data", { compress: false }, async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { heldSnapshot, byteRange } = await import("../pull-held.ts");
    const h = heldSnapshot((req.params as { id: string }).id);
    if (!h) throw new HttpError(404, "没有这份快照（放了半小时没人取，或服务重启过）：重新要一份");
    if (h.state !== "ready" || h.size === undefined) throw new HttpError(409, h.state === "failed" ? `快照没有生成出来：${h.error ?? ""}` : "快照还在生成");
    const range = byteRange(typeof req.headers.range === "string" ? req.headers.range : undefined, h.size);
    if (!range) return reply.status(416).header("content-range", `bytes */${h.size}`).send("");
    reply.type("application/x-tar").header("accept-ranges", "bytes").header("content-length", range.end - range.start + 1);
    if (range.partial) reply.status(206).header("content-range", `bytes ${range.start}-${range.end}/${h.size}`);
    return reply.send(createReadStream(h.file, { start: range.start, end: range.end }));
  });
  server.delete("/api/peer/snapshot/:id", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    return (await import("../pull-held.ts")).dropHeldSnapshot((req.params as { id: string }).id);
  });
  server.get("/api/peer/files", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const { FILE_NAME } = await import("../pull-transfer.ts");
    return { names: existsSync(app.filesDir) ? readdirSync(app.filesDir).filter((n) => FILE_NAME.test(n)) : [] };
  });
  server.post("/api/peer/files", { compress: false }, async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能拉取设备快照");
    const names = (req.body as { names?: unknown })?.names;
    if (!Array.isArray(names) || names.length > 1000 || names.some((n) => typeof n !== "string")) throw new HttpError(400, "names 是最多 1000 个文件名");
    const { filesStream } = await import("../pull-transfer.ts");
    reply.type("application/x-tar");
    return reply.send(filesStream(app, names as string[]));
  });
  await registerDeviceRoutes(server, app, false);
}

/** Pairing, reverse connections and forwarding. No local tools, exec or snapshot routes. */
export async function registerDeviceRoutes(server: FastifyInstance, app: App, relay: boolean) {
  // Settings → 设备: the devices this one can reach (tokens never leave), the ones holding a
  // pairing token of this one, pairing both ways, and which of a device's agents to use here.
  const peerView = async () => {
    const { listPeers, localUrls, nodeId } = await import("../peers.ts");
    const { pairedTokens } = await import("../../../core/users.ts");
    const { backState } = await import("../peer-back.ts");
    const agents = relay ? [] : app.config.agents.profiles.filter((p) => p.peer).map((p) => ({ id: p.id, name: p.name ?? p.id, peer: p.peer!.id, agent: p.peer!.agent }));
    return {
      node: nodeId(app),
      urls: localUrls(app),
      peers: listPeers(app).map((p) => ({ id: p.id, encrypted: !!p.pin, url: p.url, urls: p.urls ?? (p.url ? [p.url] : []), via: p.via ?? null, addedAt: p.addedAt, name: p.back?.name ?? null, ...backState(app, p.id) })),
      paired: await pairedTokens(app),
      agents,
    };
  };
  server.get("/api/peers", async () => peerView());
  server.post("/api/peer/invite", async (req) => {
    const b = q(z.object({ label: z.string().trim().regex(/^[\w.-]{1,40}$/, "名字只用字母、数字、点、短横线").default("device"), url: z.string().url().optional() }), req.body);
    const { invite } = await import("../peers.ts");
    return invite(app, { ...b, userId: who(req) });
  });
  server.post("/api/peer/add", async (req) => {
    const b = q(z.object({ code: z.string().trim().min(8), via: z.string().optional(), url: z.string().url().optional() }), req.body);
    const { addPeer, probePeer } = await import("../peers.ts");
    let p;
    try {
      p = await addPeer(app, b.code, { via: b.via || undefined, url: b.url });
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const error = await probePeer(app, p.id, 20_000).then(() => null, (e: Error) => e.message);
    return { id: p.id, online: !error, error, ...(await peerView()) };
  });
  server.patch("/api/peers/:id", async (req) => {
    const b = q(z.object({ url: z.string().url() }), req.body);
    const { setPeerUrl } = await import("../peers.ts");
    try {
      setPeerUrl(app, (req.params as { id: string }).id, b.url);
    } catch (e) {
      throw new HttpError(404, (e as Error).message);
    }
    return peerView();
  });
  // Calling back (core/peer-back.ts): this machine keeps a connection open to the device so it can reach this one.
  server.post("/api/peers/:id/back", async (req) => {
    const b = q(z.object({ on: z.boolean() }), req.body);
    const { setServeBack } = await import("../peer-back.ts");
    try {
      await setServeBack(app, (req.params as { id: string }).id, b.on);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    return peerView();
  });
  server.delete("/api/peers/:id", async (req) => {
    const { removePeer } = await import("../peers.ts");
    const r = await removePeer(app, (req.params as { id: string }).id);
    return { ...r, ...(await peerView()) };
  });
  // Is it there, which version, which ACP agents it could lend (its own, installed).
  server.get("/api/peers/:id/status", async (req) => {
    const id = (req.params as { id: string }).id;
    const { peerJson, probePeer } = await import("../peers.ts");
    const started = Date.now();
    try {
      const d = await probePeer(app, id, 15_000);
      const s = d.card ? { agents: [] } : await peerJson<{ agents?: { id: string; name?: string; transport: string; installed?: boolean; peer?: unknown }[] }>(app, id, "/api/settings", undefined, 15_000).catch(() => ({ agents: [] }));
      let agents = (s.agents ?? []).filter((a) => a.transport === "acp" && a.installed && !a.peer).map((a) => ({ id: a.id, name: a.name ?? a.id }));
      // Another person's server does not show its settings: what it lends is on its card (core/mesh.ts).
      if (!agents.length) {
        const card = d.card ?? await peerJson<NodeCard>(app, id, "/api/fed/card", undefined, 15_000).catch(() => null);
        agents = (card?.ai ?? []).map((a) => ({ id: a.id, name: a.model ? `${a.id} · ${a.model}` : a.id }));
      }
      return { online: true, ms: Date.now() - started, version: d.version ?? null, agents };
    } catch (e) {
      return { online: false, error: (e as Error).message, agents: [] };
    }
  });
  if (!relay) server.post("/api/peer/agents", async (req) => {
    const b = q(z.object({ peer: z.string().min(1), agent: z.string().min(1), name: z.string().optional(), use: z.boolean() }), req.body);
    const { dropPeerAgents, findPeer } = await import("../peers.ts");
    if (!findPeer(app, b.peer)) throw new HttpError(404, `没有名为 ${b.peer} 的设备`);
    if (!b.use) {
      await dropPeerAgents(app, (p) => p.id === b.peer && p.agent === b.agent);
      return peerView();
    }
    const id = `${b.peer}-${b.agent}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    if (allProfiles(app.config).some((p) => p.id === id && !(p.peer?.id === b.peer && p.peer.agent === b.agent))) throw new HttpError(409, `已经有名为 ${id} 的 Agent 配置`);
    const profiles = app.config.agents.profiles.filter((p) => !(p.peer?.id === b.peer && p.peer.agent === b.agent));
    const name = `${(b.name ?? b.agent).replace(/\s*\(ACP\)$/, "")}（${b.peer}）`;
    profiles.push({ id, name, transport: "acp", command: "omem", args: [], env: {}, idleTimeoutMs: 600_000, peer: { id: b.peer, agent: b.agent } });
    await saveConfigSections(app, { agents: { ...app.config.agents, profiles } });
    return peerView();
  });
  // A device paired with us asks to forget it: the token it holds stops working.
  server.post("/api/peer/unpair", async (req, reply) => {
    const { revokeTokenValue } = await import("../../../core/users.ts");
    const token = bearer(req);
    const revoked = !!token && /^om_/.test(token) && await revokeTokenValue(app, token);
    if (revoked) {
      const { disconnectDevices } = await import("../../identity/login/device-auth.ts");
      reply.raw.once("finish", () => disconnectDevices(app, { hash: sha256(token) }));
    }
    return { revoked };
  });
  server.delete("/api/peer/paired/:id", async (req) => {
    const { revokePairedToken } = await import("../../../core/users.ts");
    if (!await revokePairedToken(app, (req.params as { id: string }).id)) throw new HttpError(404, "没有这个配对令牌");
    return peerView();
  });
  // Forwarding to a device reached through this one. JSON bodies are parsed and sent on as JSON, as
  // they always were; anything else (an upload's multipart form, raw bytes) is read whole here and
  // passed on as it came, under its own content type (the multipart boundary is in it). The default
  // multipart parser leaves the stream for the route to read, so it is replaced in this scope only.
  const relayBodyLimit = MAX_ATTACHMENT_BYTES + 1024 * 1024; // one attachment at the limit, plus the form around it
  await server.register(async (peers) => {
    for (const type of ["multipart/form-data", "application/x-omem-stdin"]) if (peers.hasContentTypeParser(type)) peers.removeContentTypeParser(type);
    peers.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: relayBodyLimit }, (_req, body, done) => done(null, body));
    peers.addHook("onRequest", async (req) => {
      if (Number(req.headers["content-length"] ?? 0) > relayBodyLimit) throw new HttpError(413, `经另一台设备转发的请求不能超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`);
    });
    peers.all("/api/peers/:id/*", relayToPeer);
  });
  async function relayToPeer(req: FastifyRequest, reply: FastifyReply) {
    const { peerFetch } = await import("../peers.ts");
    const hops = Number(req.headers["x-omem-hops"] ?? 0);
    if (hops > 3) throw new HttpError(508, "设备转发层数过多");
    const { id } = req.params as { id: string };
    const rest = req.url.slice(`/api/peers/${encodeURIComponent(id)}`.length) || "/";
    // The web UI's own files (GET) are forwarded too, so `omem peer open` can show a peer's
    // UI through a middle node; anything that changes state must be an API call.
    if (!rest.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD") throw new HttpError(400, "只能转发 /api/ 下的请求和网页文件");
    const read = req.method === "GET" || req.method === "HEAD";
    const raw = !read && Buffer.isBuffer(req.body) ? (req.body as Buffer<ArrayBuffer>) : undefined;
    const body = read ? undefined : raw ?? (typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));
    const sent = req.headers["content-type"];
    const headers: Record<string, string> = raw ? (sent ? { "content-type": sent } : {}) : body ? { "content-type": "application/json" } : {};
    for (const h of ["accept", "if-none-match", "if-modified-since", "range"]) {
      const v = req.headers[h];
      if (typeof v === "string") headers[h] = v;
    }
    const res = await peerFetch(app, id, rest, { method: req.method, body, headers, timeoutMs: 15 * 60_000 }, hops + 1);
    reply.status(res.status);
    const type = res.headers.get("content-type");
    if (type) reply.type(type);
    // Keep the peer's caching headers so the browser behind `omem peer open` can cache its UI,
    // and its CORS header: plugin pages run in a sandboxed iframe and load their modules in CORS mode.
    // Files (stored originals, run artifacts): seeking a video, and a page's sandbox, which must not be lost on the way.
    for (const h of ["cache-control", "etag", "last-modified", "access-control-allow-origin", "content-range", "accept-ranges", "content-disposition", "content-security-policy", "x-content-type-options", "referrer-policy"]) {
      const v = res.headers.get(h);
      if (v) reply.header(h, v);
    }
    // Archives, images and other files are passed on as they come: the response compression would
    // take one whose first bytes read as a zlib header for compressed already (see /api/peer/snapshot).
    if (type && !/^text\/|json|javascript|xml/.test(type)) req.headers["x-no-compression"] = "1";
    return reply.send(res.body ? (await import("node:stream")).Readable.fromWeb(res.body as never) : "");
  }
}
