import { randomBytes } from "node:crypto";
import { createReadStream, rmSync } from "node:fs";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { App } from "../../../core/app.ts";
import { dbBackend } from "../../../core/db.ts";
import { pairedTokenBinding } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { authOf, q, who } from "../../http/request.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { nodeId } from "../peers.ts";
import { readManifest } from "../pull-repos.ts";
import { buildSnapshot } from "../pull-transfer.ts";
import { canonicalDatabaseScope, DATABASE_PATH, DB_CONTENT_TYPE, getSchema, MAX_CONTROL_BYTES,
  PREPARE_PATH, PROOF_HEADER, prepareSchema, proofSchema, sameDatabaseScope, type PreparedOffer } from "./http-protocol.ts";

const OFFER_MS = 60_000;
const MAX_PENDING = 32;
const MAX_ACTIVE = 2;
const denied = () => new HttpError(403, "需要本机仍有效的直连 HTTPS 设备配对");

function livePairing(app: App, req: FastifyRequest) {
  // Never accept a proxy's claim that its HTTP request originally used TLS, a relay hop, an
  // owner's browser/CLI token or role, or a bearer provided via URL. This is a DB-wide export.
  if (!(req.raw.socket as TLSSocket).encrypted || req.headers["x-omem-hops"] !== undefined
    || authOf(req)?.via !== "token" || !app.config.members.ownerSeesPersonal) throw denied();
  const userId = who(req), bearer = req.headers.authorization;
  if (userId !== hostAccount(app).userId || !bearer?.startsWith("Bearer ")) throw denied();
  const binding = pairedTokenBinding(app, userId, bearer.slice(7));
  if (!binding) throw denied();
  return binding;
}

export function registerPortableSource(server: FastifyInstance, app: App) {
  const pending = new Map<string, { offer: PreparedOffer; authority: string | undefined; expires: number }>();
  const active = new Set<string>();
  server.post(PREPARE_PATH, { bodyLimit: MAX_CONTROL_BYTES }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const binding = livePairing(app, req);
    const input = q(prepareSchema, req.body);
    if (dbBackend(app.db) !== "sqlite" || input.node !== nodeId(app) || !canonicalDatabaseScope(input.scope))
      throw new HttpError(409, "当前设备不支持此 v2 数据库范围");
    const now = performance.now();
    for (const [key, value] of pending) if (value.expires <= now) pending.delete(key);
    if (!pending.has(binding) && pending.size >= MAX_PENDING) throw new HttpError(429, "快照协商繁忙");
    const offer = { ...input, offer: randomBytes(24).toString("hex") };
    pending.set(binding, { offer, authority: req.headers.host, expires: now + OFFER_MS });
    // No DB file, packer or download until the paired client confirms this fresh offer.
    return offer;
  });

  server.post(DATABASE_PATH, { bodyLimit: MAX_CONTROL_BYTES, compress: false }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const binding = livePairing(app, req);
    const input = q(getSchema, req.body);
    const found = pending.get(binding);
    if (!found || found.expires <= performance.now() || found.authority !== req.headers.host || found.offer.node !== nodeId(app)
      || found.offer.nonce !== input.nonce || found.offer.offer !== input.offer) throw new HttpError(409, "快照协商已失效");
    if (active.size >= MAX_ACTIVE || active.has(binding)) throw new HttpError(429, "快照生成繁忙");
    pending.delete(binding);
    active.add(binding);
    const gone = new AbortController();
    const abort = () => { if (!reply.raw.writableFinished) gone.abort(); };
    reply.raw.once("close", abort);
    let dir: string | undefined;
    const cleanup = () => {
      active.delete(binding);
      reply.raw.off("close", abort);
      if (dir) rmSync(dir, { recursive: true, force: true });
    };
    try {
      if (reply.raw.destroyed) gone.abort();
      gone.signal.throwIfAborted();
      const { scope } = found.offer;
      dir = (await buildSnapshot(app, { parts: [], strip: scope.strip, since: scope.since ?? undefined,
        dryRun: scope.dryRun, portableV2: true }, undefined, gone.signal)).dir;
      gone.signal.throwIfAborted();
      // A revocation while SQLite was busy stops the send, not just subsequent requests.
      if (livePairing(app, req) !== binding || found.offer.node !== nodeId(app)) throw denied();
      const manifest = readManifest(dir);
      const proof = proofSchema.safeParse({ ...found.offer, takenAt: manifest?.takenAt, marker: manifest?.portableV2 });
      if (manifest?.version !== 2 || !proof.success || !sameDatabaseScope(proof.data.marker.scope, scope))
        throw new HttpError(409, "源设备没有生成已协商的数据库");
      reply.type(DB_CONTENT_TYPE).header(PROOF_HEADER, JSON.stringify(proof.data))
        .header("content-length", proof.data.marker.size);
      return reply.send(createReadStream(join(dir, "omem.db"), { signal: gone.signal }).once("close", cleanup));
    } catch (e) {
      cleanup();
      if (gone.signal.aborted) return reply;
      if (e instanceof HttpError) throw e;
      throw new HttpError(409, "无法生成已协商的数据库");
    }
  });
}
