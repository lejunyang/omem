import { createReadStream, existsSync, readdirSync } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { q, who } from "../../http/request.ts";
import { deviceBinding } from "../../identity/login/device-auth.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { requireHistoryAware } from "../library-history.ts";
import { FILE_NAME, parseParts } from "../pull-transfer.ts";
import { byteRange, clearHeldSnapshots, closeHeldSnapshots, dropHeldSnapshot, heldSnapshot, holdSnapshot } from "../pull-held.ts";
import { sweepSsh } from "../secure/ssh-held.ts";
import { sweepReceived } from "../secure/resume.ts";
import { MAX_HINTS, MAX_ROOTS, MAX_TIPS, OID, TOKEN } from "../assets/delta.ts";
import { RECIPIENT } from "../secure/blocks.ts";

const upgrade = () => new HttpError(426, "加密快照需要两端更新 omem，并用 omem2. 配对码重新添加设备");
const create = z.object({
  protocol: z.literal(2), publicKey: z.string().regex(RECIPIENT),
  offer: z.object({
    version: z.literal(1), history: z.boolean().optional(), blocks: z.array(z.string().regex(TOKEN)).max(MAX_HINTS),
    git: z.array(z.object({ scope: z.string().regex(TOKEN), tips: z.array(z.string().regex(OID)).max(MAX_TIPS) }).strict()).max(MAX_ROOTS),
  }).strict().optional(),
  parts: z.string().max(200).optional(), strip: z.boolean().optional(), since: z.string().datetime().optional(),
  own: z.boolean().optional(), preview: z.boolean().optional(), history: z.boolean().optional(), files: z.array(z.string().regex(FILE_NAME)).min(1).max(500).optional(),
}).strict();

export function registerSnapshots(server: FastifyInstance, app: App) {
  clearHeldSnapshots(app);
  let sweeping = false;
  const clean = () => {
    if (sweeping) return;
    sweeping = true;
    try { sweepSsh(app.home); } catch { console.warn("[omem] 暂时无法清理 SSH 同步密文"); }
    const homes = new Set([app.home, ...app.config.backups.map(b => b.to)]);
    void Promise.all([...homes].map(home => sweepReceived({ home }).catch(() => console.warn("[omem] 无法清理过期的同步缓存"))))
      .finally(() => { sweeping = false; });
  };
  clean();
  const timer = setInterval(clean, 60_000).unref();
  server.addHook("preClose", async () => {
    clearInterval(timer);
    closeHeldSnapshots(app);
  });
  const owner = async (req: FastifyRequest) => {
    if (who(req) !== (await hostAccount(app)).userId) throw new HttpError(403, "只有本人能拉取设备快照");
  };
  const grant = (req: FastifyRequest) => {
    const binding = deviceBinding(req.raw.socket);
    if (!binding || binding.home !== app.home || binding.user !== who(req)) throw upgrade();
    return sha256("omem/pull/" + binding.hash + "/" + binding.pin);
  };
  const partsOf = (parts?: string) => {
    try { return parseParts(parts); } catch (e) { throw new HttpError(400, (e as Error).message); }
  };

  // Keep the history-rewrite warning for old clients, without generating a plaintext archive.
  server.get("/api/peer/snapshot", async req => {
    await owner(req);
    const args = req.query as { parts?: string; history?: string };
    requireHistoryAware(app, partsOf(args.parts), args.history === "1");
    throw upgrade();
  });
  server.post("/api/peer/snapshot", async req => {
    await owner(req);
    const raw = req.body as { parts?: string; history?: boolean; protocol?: number };
    if (raw?.protocol !== 2) {
      requireHistoryAware(app, partsOf(raw?.parts), raw?.history === true);
      throw upgrade();
    }
    const caller = grant(req);
    const b = q(create, req.body);
    if (b.files) return holdSnapshot(app, caller, b.publicKey, { files: [...new Set(b.files)] });
    const parts = partsOf(b.parts);
    requireHistoryAware(app, parts, !!b.history);
    return holdSnapshot(app, caller, b.publicKey, { selection: { parts, strip: b.strip, since: b.since, own: b.own, preview: b.preview }, offer: b.offer });
  });
  const info = async (req: FastifyRequest) => {
    await owner(req);
    return heldSnapshot(app, grant(req), (req.params as { id: string }).id);
  };
  server.get("/api/peer/snapshot/:id", async req => {
    const { id, state, size, error } = await info(req);
    return { id, state, size, error };
  });
  server.get("/api/peer/snapshot/:id/data", { compress: false }, async (req, reply) => {
    const h = await info(req);
    if (h.state === "failed" || !h.size) throw new HttpError(409, h.error ?? "快照还在生成");
    const range = byteRange(req.headers.range, h.size);
    if (!range) return reply.status(416).header("content-range", "bytes */" + h.size).send("");
    reply.type("application/octet-stream").header("cache-control", "no-store").header("accept-ranges", "bytes").header("content-length", range.end - range.start + 1);
    if (range.partial) reply.status(206).header("content-range", "bytes " + range.start + "-" + range.end + "/" + h.size);
    return reply.send(createReadStream(h.file, { start: range.start, end: range.end }));
  });
  server.delete("/api/peer/snapshot/:id", async req => {
    await owner(req);
    return dropHeldSnapshot(app, grant(req), (req.params as { id: string }).id);
  });
  server.get("/api/peer/files", async req => {
    await owner(req);
    grant(req);
    return { names: existsSync(app.filesDir) ? readdirSync(app.filesDir).filter(n => FILE_NAME.test(n)) : [] };
  });
  server.post("/api/peer/files", async req => {
    await owner(req);
    throw upgrade();
  });
}
