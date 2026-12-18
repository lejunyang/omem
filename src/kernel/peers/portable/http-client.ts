import { randomBytes } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { App } from "../../../core/app.ts";
import { findPeer } from "../peers.ts";
import { fetchPeer, type Fetched, type PullSelection } from "../pull-transfer.ts";
import { DATABASE_PATH, DB_CONTENT_TYPE, isOffered, MAX_CONTROL_BYTES, PREPARE_PATH, PROOF_HEADER,
  offerSchema, proofSchema, sameDatabaseScope } from "./http-protocol.ts";
import { bindHostVerifiedPortableV2, PortableV2RequiredError, portableScope } from "./source-gate.ts";

function directPairing(app: App, peerId: string) {
  const p = findPeer(app, peerId);
  if (!p || p.via || typeof p.token !== "string" || !/^om_[A-Za-z0-9_-]{32}$/.test(p.token)) return null;
  try {
    const u = new URL(p.url);
    if (u.protocol === "https:" && u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password)
      return { origin: u.origin, token: p.token };
  } catch { /* no fixed direct HTTPS origin */ }
  return null;
}

const unverified = () => new PortableV2RequiredError("unverified-source");
const badDatabase = () => new Error("设备返回的数据库与本次快照协商不符");

/** Fixed HTTPS origin, verified by the existing TLS trust store. Neither its alternative addresses,
 * the generic peer proxy, redirects, environment HTTP transport, nor its HTTP listener are tried. */
async function post(pair: NonNullable<ReturnType<typeof directPairing>>, path: string, data: unknown,
  timeout: number, signal?: AbortSignal): Promise<IncomingMessage> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeout);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const body = Buffer.from(JSON.stringify(data));
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(new URL(path, pair.origin), { method: "POST", agent: false, rejectUnauthorized: true, signal: stop,
      headers: { authorization: `Bearer ${pair.token}`, "content-type": "application/json",
        "content-length": body.length, "cache-control": "no-store" } }, resolve);
    req.once("error", reject);
    req.end(body);
  }).catch(() => {
    signal?.throwIfAborted();
    throw unverified();
  });
  if (res.statusCode !== 200) {
    res.destroy();
    if (res.statusCode === 404 || res.statusCode === 405) throw new PortableV2RequiredError("old-version");
    throw unverified();
  }
  return res;
}

async function json(res: IncomingMessage) {
  let len = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of res) {
      len += (chunk as Buffer).length;
      if (len > MAX_CONTROL_BYTES) throw unverified();
      chunks.push(chunk as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks, len).toString("utf8")) as unknown;
  } catch {
    res.destroy();
    throw unverified();
  }
}

/** Explicit host opt-in; not invoked by existing CLI/backup/settings. Returns only a verified
 * database in private staging. The caller owns cleanup after a successful hand-off. */
export async function fetchPairedPortableSqlite(app: App, peerId: string, opts: {
  selection: PullSelection; dryRun?: boolean; signal?: AbortSignal;
}): Promise<Fetched> {
  const signal = opts.signal;
  signal?.throwIfAborted();
  const scope = portableScope(opts.selection, opts.dryRun);
  if (!scope || scope.parts.length !== 0) throw new PortableV2RequiredError("different-scope");
  const pair = directPairing(app, peerId);
  if (!pair || !/^[a-z0-9-]{1,80}$/.test(peerId)) throw unverified();
  const stillPaired = () => {
    const current = directPairing(app, peerId);
    if (!current || current.origin !== pair.origin || current.token !== pair.token) throw unverified();
  };
  const nonce = randomBytes(24).toString("hex");
  let dir: string | undefined;
  try {
    stillPaired();
    const prepared = offerSchema.safeParse(await json(await post(pair, PREPARE_PATH, { version: 2, node: peerId, nonce, scope }, 10_000, signal)));
    signal?.throwIfAborted();
    if (!prepared.success || prepared.data.node !== peerId || prepared.data.nonce !== nonce
      || !sameDatabaseScope(prepared.data.scope, scope)) throw unverified();
    const offer = prepared.data;
    const selection: PullSelection = { parts: [], strip: scope.strip, since: scope.since ?? undefined };
    const identity = { transport: "http", origin: pair.origin, peerIdentity: peerId } as const;
    const ticket = bindHostVerifiedPortableV2<Fetched>(app, {
      target: { transport: "http", peerId }, identity, selection, dryRun: scope.dryRun, verifiedBy: "http-source-prepared",
      async fetchV2Only(bound, stop) {
        stillPaired();
        const res = await post(pair, DATABASE_PATH, { nonce, offer: offer.offer }, 30 * 60_000, stop);
        try {
          const header = res.headers[PROOF_HEADER];
          if (typeof header !== "string" || header.length > MAX_CONTROL_BYTES || res.headers["content-type"] !== DB_CONTENT_TYPE
            || res.headers["content-encoding"] !== undefined) throw badDatabase();
          const proof = proofSchema.safeParse(JSON.parse(header) as unknown);
          if (!proof.success || !isOffered(proof.data, offer) || !sameDatabaseScope(proof.data.marker.scope, bound.scope)
            || res.headers["content-length"] !== String(proof.data.marker.size)) throw badDatabase();
          const { marker, takenAt } = proof.data;
          dir = mkdtempSync(join(tmpdir(), "omem-portable-http-"));
          let bytes = 0;
          await pipeline(res, async function* (source) {
            for await (const chunk of source) {
              bytes += (chunk as Buffer).length;
              if (bytes > marker.size) throw badDatabase();
              yield chunk;
            }
          }, createWriteStream(join(dir, "omem.db"), { flags: "wx", mode: 0o600 }), { signal: stop });
          if (bytes !== marker.size) throw badDatabase();
          writeFileSync(join(dir, "pull-manifest.json"), JSON.stringify({ version: 2, home: "", repositories: [], parts: [],
            since: marker.scope.since, takenAt, portableV2: marker }), { mode: 0o600 });
          return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: [], parts: [] };
        } finally { res.destroy(); }
      },
    });
    const fetched = await fetchPeer(app, peerId, { selection, dryRun: scope.dryRun, portableV2: { ticket, expectedIdentity: identity, signal } });
    stillPaired();
    signal?.throwIfAborted();
    return fetched;
  } catch (e) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    signal?.throwIfAborted();
    throw e;
  }
}
